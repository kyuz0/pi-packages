import assert from "node:assert/strict";
import test from "node:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { buildToolAskPayload } from "../../../node_modules/@gotgenes/pi-permission-system/src/presentation/tool-ask-payload.ts";

for (const destination of ["reviewer", "terminal"]) {
  test(`partial allow retains managed forwarding facts for the ${destination}`, async (t) => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const fixture = mkdtempSync(join(root, "node_modules", ".forwarded-narrowing-"));
    t.after(() => rmSync(fixture, {recursive: true, force: true}));
    const pkg = join(fixture, "node_modules", "@gotgenes", "pi-permission-system");
    mkdirSync(join(fixture, "node_modules", "@gotgenes"), {recursive: true});
    cpSync(join(root, "node_modules", "@gotgenes", "pi-permission-system"), pkg, {recursive: true});
    const parts = readFileSync(join(root, "scripts/permission-system-subagents.patch"), "utf8").split(/(?=^--- )/m);
    const patch = parts.find(part => part.startsWith("--- a/node_modules/@gotgenes/pi-permission-system/src/authority/ask-narrowing.ts\n"));
    assert.ok(patch, "the shipped patch preserves managed fields during narrowing");
    execFileSync("git", ["apply", "--directory", fixture.slice(root.length)], {cwd: root, input: patch});
    const {composeAuthorizerChain} = await createJiti(import.meta.url, {tryNative: false}).import(join(pkg, "src/authority/authorizer-chain.ts"));
    const first = "cat /mnt/docs/first.txt";
    const second = "cat /mnt/docs/second.txt";
    const command = `${first} && ${second}`;
    const check = {toolName: "bash", state: "ask", source: "config", command, askingUnits: [{command: first}, {command: second}]};
    const details = {
      requestId: "synthetic-forwarded", command, value: command,
      forwarding: {requesterSessionId: "child", requesterAgentName: "worker"},
      payload: buildToolAskPayload({check, agentName: "worker", surface: "bash", input: {command}} as never),
      accessIntent: {surface: "bash", matchValues: [first, second], boundaryValue: null,
        askingUnits: check.askingUnits, requesterCwd: "/workspace/child",
        principal: {sessionId: "child", agentName: "worker"}},
    };
    const controller = new AbortController();
    const cwd = Symbol.for("pi-auto-review:forwarded-cwd");
    const signal = Symbol.for("pi-auto-review:forwarded-signal");
    const unrelated = Symbol("unrelated private state");
    Object.defineProperties(details, {
      [cwd]: {value: "/workspace/child"}, [signal]: {value: controller.signal}, [unrelated]: {value: "private"},
    });
    let observed: any;
    const log = {review() {}};
    const links = [{name: "preceding", authorize: async () => ({kind: "allow_units", units: [first]})},
      {name: "pi-auto-review", authorize: async (request: any) => {
        if (destination === "terminal") return {kind: "defer"};
        observed = request;
        return {kind: "deny", reason: "fixture reviewed remaining command"};
      }}];
    const terminal = {authorize: async (request: any) => {
      assert.equal(destination, "terminal");observed = request;
      return {approved: false, state: "denied", decidedBy: {kind: "user"}};
    }};
    const chain = composeAuthorizerChain(links as never, terminal as never, {} as never, log);
    await chain.authorize(details as never);
    assert.equal(observed.command, second);
    assert.deepEqual(observed.accessIntent.askingUnits.map((unit: any) => unit.command), [second]);
    assert.equal(observed.forwarding.requesterSessionId, "child");
    for (const key of [cwd, signal]) {
      assert.deepEqual(Object.getOwnPropertyDescriptor(observed, key), Object.getOwnPropertyDescriptor(details, key));
      assert.equal(Object.getOwnPropertyDescriptor(observed, key)?.enumerable, false);
    }
    assert.equal(observed[cwd], "/workspace/child");
    assert.equal(observed[signal], controller.signal);
    assert.equal(Object.getOwnPropertyDescriptor(observed, unrelated), undefined);
    controller.abort();assert.equal(observed[signal].aborted, true);
    assert.equal(details.command, command);
  });
}
