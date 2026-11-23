import { withRetainedContext, trackReviewBranch } from "./retained-context.ts";
import { completeConversation } from "./conversation.ts";
import {
  ReviewExecutionError,
} from "./types.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildClassifierTranscript,
  commandExpansionLimitExceeded,
  executionText,
  parseDecision,
  type ModelDecision,
} from "../policy.ts";
import type {
  BoundaryRequest,
  BoundaryReview,
  BoundaryReviewerContext,
} from "../broker/index.ts";
import type {
  CompletionMessage,
  Config,
  ReviewAttemptObservation,
  ReviewAttemptStatus,
  ReviewErrorClass,
  ReviewExecutionSummary,
  ReviewResult,
  ReviewerMeta,
  ReviewerRuntime,
  ReviewerTelemetryEvent,
} from "./types.ts";
import { FORMAT_RETRY_INSTRUCTION } from "./consts.ts";
import {
  applyReviewerInputBudget,
  preflightPart,
  reviewPreflight,
  reviewerRequestView,
  sharedReviewContext,
  textFromAssistant,
} from "./input.ts";
import {
  abortableDelay,
  abortableOperation,
  classifyProviderFailure,
  incrementError,
  isFormatError,
  isRetryableError,
  modelCall,
  normalizedStopReason,
  observedUsage,
  parseErrorClass,
  resolveApiKeyAndHeaders,
  resolveReviewerMeta,
  retryDelayMs,
  reviewerSessionId,
  type ProviderAttemptMetadata,
  type ReviewerResolver,
} from "./provider.ts";

export async function complete(
  ctx: ExtensionContext,
  config: Config,
  request: BoundaryRequest,
  reviewerContext?: BoundaryReviewerContext,
  resolve: ReviewerResolver = resolveReviewerMeta,
  observe?: (event: ReviewerTelemetryEvent) => void,
): Promise<ReviewResult> {
  const started = Date.now();
  const sessionSignal = ctx.signal;
  const signal = reviewerContext?.signal && sessionSignal ? AbortSignal.any([reviewerContext.signal, sessionSignal])
    : reviewerContext?.signal ?? sessionSignal;
  const rawBranch = config.retainedContext ? ctx.sessionManager.getBranch() : undefined;
  const branchCurrent = rawBranch && trackReviewBranch(ctx.sessionManager, config.trustedQuestionTools, reviewerContext?.delegated, rawBranch);
  const legacyTranscript = buildClassifierTranscript(
    ctx.sessionManager.buildContextEntries(),
    config,
    {
      ...request,
      trustedRetryOriginalRequestId:
        reviewerContext?.userOverride?.originalRequestId,
    },
  );
  const selectedTranscript = rawBranch ? withRetainedContext(legacyTranscript, rawBranch, config.maxReviewerInputTokens, config.trustedQuestionTools) : legacyTranscript;
  const transcript = applyReviewerInputBudget(
    request,
    selectedTranscript,
    reviewerContext,
    config.maxReviewerInputTokens,
    config.reviewerConversation,
    config.trustedModelEndpoints,
  );
  const sharedContext = sharedReviewContext(
    request,
    transcript,
    reviewerContext,
    config.trustedModelEndpoints,
  );
  const preflight = reviewPreflight(
    request,
    transcript,
    reviewerContext,
    sharedContext,
    config.maxReviewerInputTokens,
    config.reviewerConversation,
  );
  // Hard denies already ran on the raw text plus bounded payloads. An
  // incomplete expansion cannot be reviewed, even with a trusted
  // reviewer-retry override. The older display-truncation fallback can still
  // be lifted by that override.
  const missingRootInstructions = reviewerContext?.delegated &&
    !transcript.retainedContext?.messages.some(message => message.role === "user");
  const deferralReason = missingRootInstructions
    ? "The originating session has no retained user instructions for this delegated action."
    : transcript.retainedContext?.omittedNewestUserMessage
    ? transcript.retainedContext.newestUserOmissionReason === "unsupported-content"
      ? "The newest user message contains unsupported content. Its instructions could not be retained for review."
      : `The newest user message cannot be retained within the reviewer input budget (${config.maxReviewerInputTokens} estimated tokens). Shorten the message or reduce expanded context before retrying.`
    : commandExpansionLimitExceeded(request)
    ? "Nested command expansion exceeds the local scan budget. Split the command into bounded operations before retrying."
    : reviewerRequestView(request).fullCommandTruncated && !reviewerContext?.userOverride
      ? "The complete command exceeds the reviewer input bound. Split the command into bounded operations before retrying."
      : undefined;
  if (deferralReason) {
    const deferredSummary: ReviewExecutionSummary = {
      attempts: [],
      errorCounts: {},
      durationMs: Date.now() - started,
      transcript,
      preflight,
    };
    return {
      decision: {
        outcome: "defer",
        risk_level: "high",
        user_authorization: "unknown",
        rationale: deferralReason,
      },
      attempts: 0,
      retryErrors: [],
      durationMs: deferredSummary.durationMs,
      transcript,
      summary: deferredSummary,
    };
  }
  const deadlineAt = started + config.timeoutMs;
  if (config.reviewerConversation) {
    return completeConversation({ ctx, config, request, transcript, preflight, sharedContext, started, resolve, observe, branchCurrent, signal });
  }
  const controller = new AbortController();
  const onSessionAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onSessionAbort, { once: true });
  let timeoutFired = false;
  const timeout = setTimeout(() => {
    timeoutFired = true;
    controller.abort();
  }, Math.max(0, deadlineAt - Date.now()));
  const attempts: ReviewAttemptObservation[] = [];
  const errorCounts: ReviewExecutionSummary["errorCounts"] = {};

  const summary = (): ReviewExecutionSummary => ({
    attempts,
    errorCounts,
    durationMs: Date.now() - started,
    transcript,
    preflight,
  });

  try {
    // A budget preflight failure is a sizing estimate, not a safety verdict.
    // When a human explicitly authorized this exact retry, their decision
    // must not be vetoed by an estimator: proceed with the truncated
    // evidence and let the reviewer see the override. The failureCode stays
    // on the transcript for observability.
    if (transcript.failureCode && !reviewerContext?.userOverride) {
      incrementError(errorCounts, transcript.failureCode);
      throw new ReviewExecutionError(
        transcript.failureCode,
        summary(),
      );
    }
    if (controller.signal.aborted) {
      incrementError(errorCounts, "abort");
      throw new ReviewExecutionError("abort", summary());
    }
    let meta: ReviewerMeta;
    try {
      meta = await abortableOperation(resolve(ctx, config), controller.signal);
    } catch {
      const errorClass = controller.signal.aborted
        ? timeoutFired ? "timeout" : "abort"
        : "model_resolution";
      incrementError(errorCounts, errorClass);
      throw new ReviewExecutionError(errorClass, summary());
    }
    let lastError: unknown;
    let lastErrorClass: ReviewErrorClass = "unknown";
    const retryErrors: ReviewErrorClass[] = [];
    const maxAttempts = config.retries + 1;
    let formatRetried = false;
    const formatRetryFitsBudget =
      preflight.total.estimatedTokens +
        preflightPart(`\n\n${FORMAT_RETRY_INSTRUCTION}`).estimatedTokens <=
      config.maxReviewerInputTokens;
    let formatRetry = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let runtime: ReviewerRuntime;
      try {
        const auth = await abortableOperation(
          resolveApiKeyAndHeaders(ctx, meta.model),
          controller.signal,
        );
        runtime = {
          ...meta,
          auth,
          sessionId: reviewerSessionId(ctx, config, meta.model, auth),
        };
      } catch (error) {
        lastError = error;
        lastErrorClass = controller.signal.aborted
          ? timeoutFired ? "timeout" : "abort"
          : "authentication";
        retryErrors.push(lastErrorClass);
        incrementError(errorCounts, lastErrorClass);
        break;
      }
      if (controller.signal.aborted) {
        lastErrorClass = timeoutFired ? "timeout" : "abort";
        retryErrors.push(lastErrorClass);
        incrementError(errorCounts, lastErrorClass);
        break;
      }

      const attemptStarted = Date.now();
      let message: CompletionMessage | undefined;
      let status: ReviewAttemptStatus = "transport_failure";
      let errorClass: ReviewErrorClass = "unknown";
      let decision: ModelDecision | undefined;
      const providerMetadata: ProviderAttemptMetadata = {};
      try {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          timeoutFired = true;
          controller.abort();
          throw new Error("review deadline exhausted");
        }
        message = await modelCall(
          runtime,
          config,
          controller,
          sharedContext,
          config.maxTokens,
          remainingMs,
          formatRetry,
          providerMetadata,
        );
        if (message.stopReason !== "stop") {
          if (message.stopReason === "aborted") {
            status = timeoutFired ? "timeout" : "abort";
            errorClass = timeoutFired ? "timeout" : "abort";
          } else {
            status = message.stopReason === "error"
              ? "transport_failure"
              : "non_stop";
            errorClass = message.stopReason === "length"
              ? "output_limit"
              : message.stopReason === "error"
                ? classifyProviderFailure(message, undefined, providerMetadata)
                : "provider_stop";
          }
          throw new Error("reviewer returned a non-stop response");
        }
        const text = textFromAssistant(message);
        if (!text) {
          status = "format_error";
          errorClass = "empty_output";
          throw new Error("reviewer returned empty output");
        }
        try {
          decision = parseDecision(text);
          if (decision.outcome === "allow" && branchCurrent && !branchCurrent()) {
            decision = { outcome: "defer", risk_level: "high", user_authorization: "unknown", rationale: "The session changed during review; review the action again with current instructions." };
          }
        } catch (error) {
          status = "format_error";
          errorClass = parseErrorClass(error);
          throw error;
        }
        status = "success";
        errorClass = "none";
      } catch (error) {
        lastError = error;
        if (controller.signal.aborted) {
          status = timeoutFired ? "timeout" : "abort";
          errorClass = timeoutFired ? "timeout" : "abort";
        } else if (errorClass === "unknown") {
          errorClass = classifyProviderFailure(
            message,
            error,
            providerMetadata,
          );
        }
      }
      const usage = observedUsage(message);
      const delayMs = retryDelayMs(errorClass, providerMetadata, attempt);
      const willRetry =
        !decision &&
        isRetryableError(errorClass) &&
        (!isFormatError(errorClass) || (!formatRetried && formatRetryFitsBudget)) &&
        attempt < maxAttempts &&
        !controller.signal.aborted &&
        deadlineAt - Date.now() > delayMs;
      const observation: ReviewAttemptObservation = {
        attempt: attempts.length + 1,
        model: message?.responseModel || `${meta.model.provider}/${meta.model.id}`,
        status,
        errorClass,
        stopReason: normalizedStopReason(message?.stopReason),
        durationMs: Date.now() - attemptStarted,
        willRetry,
        usageAvailability: usage.availability,
        usage: usage.usage,
      };
      attempts.push(observation);
      observe?.({
        type: "review_attempt",
        requestId: request.id,
        surface: request.surface,
        ...observation,
      });
      if (decision) {
        return {
          decision,
          attempts: attempts.length,
          retryErrors,
          durationMs: Date.now() - started,
          transcript,
          summary: summary(),
        };
      }
      lastErrorClass = errorClass;
      retryErrors.push(errorClass);
      incrementError(errorCounts, errorClass);
      if (controller.signal.aborted) break;
      if (!willRetry) break;
      formatRetry = isFormatError(errorClass);
      if (formatRetry) formatRetried = true;
      try {
        await abortableDelay(delayMs, controller.signal);
      } catch {
        lastErrorClass = timeoutFired ? "timeout" : "abort";
        incrementError(errorCounts, lastErrorClass);
        break;
      }
    }
    void lastError;
    throw new ReviewExecutionError(lastErrorClass, summary());
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onSessionAbort);
  }
}

export function modelDecisionToBoundaryReview(
  decision: ModelDecision,
): BoundaryReview {
  return {
    outcome: decision.outcome,
    riskLevel: decision.risk_level,
    userAuthorization: decision.user_authorization,
    rationale: decision.rationale,
  };
}

export function currentTurnScope(ctx: ExtensionContext): string {
  const userMessages = ctx.sessionManager
    .buildContextEntries()
    .filter((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return false;
      }
      const message = (entry as unknown as Record<string, unknown>).message;
      return (
        Boolean(message) &&
        typeof message === "object" &&
        !Array.isArray(message) &&
        (message as Record<string, unknown>).role === "user"
      );
    }).length;
  return `${ctx.sessionManager.getSessionId()}:${userMessages}`;
}

export function denialLabel(
  denial: {
    request: BoundaryRequest;
    review: BoundaryReview;
  },
  index: number,
): string {
  const target =
    denial.request.resolvedPath ??
    denial.request.path ??
    denial.request.destination ??
    executionText(denial.request) ??
    denial.request.toolName ??
    denial.request.operation;
  const compact = String(target).replace(/\s+/g, " ").slice(0, 90);
  return `${index + 1}. ${denial.request.surface}: ${compact} — ${denial.review.rationale.slice(0, 70)}`;
}
