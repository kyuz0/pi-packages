import { dirname, parse } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { createGrepToolDefinition, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadPiSandboxConfig } from "./config.ts";
import { createDefaultPolicy } from "./policy.ts";
import { runSandboxedCommand, type SandboxCommandOptions } from "./runner.ts";
import { resolveBrokerExecPath } from "./runtime.ts";

const worker = fileURLToPath(new URL("./grep-worker.mjs", import.meta.url));
const packageRoot = dirname(dirname(worker));
// The security packages carry their own older SDK for dependency compatibility.
// Managed containers execute the globally installed Pi client, so its native tool
// must also format searches here. Keep this aligned with prepare-container.py.
const sdkEntry = process.env.PI_SANDBOX_CONTAINER === "1"
  ? "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
  : fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
// User-scope npm installs can place the SDK and its dependencies under the
// otherwise hidden home. Grant installed code, not the agent's private state.
function dependenciesRoot(entry: string): string {
  let current = dirname(entry);
  while (current !== parse(current).root) {
    if (current.endsWith("/node_modules")) return current;
    current = dirname(current);
  }
  return dirname(dirname(entry));
}

export async function protectedGrep(cwd: string, sandbox?: Pick<SandboxCommandOptions, "broker" | "platform">, loadConfig = loadPiSandboxConfig): Promise<ReturnType<typeof createGrepToolDefinition>> {
  const {createGrepToolDefinition: createGrep} = await import(pathToFileURL(sdkEntry).href) as {createGrepToolDefinition: typeof createGrepToolDefinition};
  const local = createGrep(cwd);
  const filesystem = loadConfig({cwd}).filesystem;
  return {
    ...local,
    defaultActive: local.defaultActive ?? false,
    async execute(id, params, signal, onUpdate, ctx) {
      const currentCwd = ctx?.cwd ?? cwd;
      if (!filesystem.protectCommonCredentialFiles) {
        return createGrep(currentCwd).execute(id, params, signal, onUpdate, ctx);
      }
      const policy = createDefaultPolicy(currentCwd, filesystem);
      policy.filesystem.allowRead.push(packageRoot, dependenciesRoot(sdkEntry));
      // Grep is read-only even when the surrounding Bash policy permits writes.
      policy.filesystem.allowWrite = ["/dev/null"];
      const output: Buffer[] = [], errors: Buffer[] = [];
      const result = await runSandboxedCommand({
        command: "Pi grep", cwd: currentCwd, signal, policy, ...sandbox,
        directInvocation: {command: resolveBrokerExecPath(), args: [worker, sdkEntry]},
        onStart: stdin => stdin.end(JSON.stringify({cwd: currentCwd, params})),
        onData() {},
        onStdout: data => { output.push(data); },
        onStderr: data => { errors.push(data); },
        review: async () => "deny",
        reviewDomain: async () => "deny",
      });
      const stdout = Buffer.concat(output).toString("utf8"), stderr = Buffer.concat(errors).toString("utf8");
      if (result.exitCode !== 0) throw new Error(`Pi grep could not search ${params.path ?? currentCwd} (exit ${result.exitCode}): ${stderr.trim() || "The isolated search exited without a diagnostic."}`);
      try { return JSON.parse(stdout); }
      catch (error) { throw new Error(`Pi grep returned an unreadable result for ${params.path ?? currentCwd}: ${error instanceof Error ? error.message : String(error)}${stderr ? "; " + stderr.trim() : ""}`); }
    },
  };
}

export async function registerProtectedGrep(pi: ExtensionAPI, sandbox?: Pick<SandboxCommandOptions, "broker" | "platform">, cwd = process.cwd(), loadConfig = loadPiSandboxConfig): Promise<void> {
  // Managed launchers opt in explicitly; unrelated installations keep their
  // existing native grep registration and shell-only policy.
  if (loadConfig({cwd}).filesystem.credentialRoots !== undefined) {
    pi.registerTool(await protectedGrep(cwd, sandbox, loadConfig));
  }
}

// Factory loads this entry when Bash isolation is disabled. File protection
// remains independently configurable and registers no Bash tool.
export default function(pi: ExtensionAPI): Promise<void> { return registerProtectedGrep(pi); }
