import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { protectedGrep } from "../src/grep.ts";
import { createDefaultPolicy } from "../src/policy.ts";
import { parsePiSandboxConfig } from "../src/config.ts";
import { runSandboxedCommand } from "../src/runner.ts";
import { sandboxRuntimeNetworkCapable } from "./srt-capable.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

// This integration uses Factory's prepared SRT (including its regular-file
// mask for SELinux); the ordinary suite tests policy generation separately.
const runtimeTest = process.env.PI_SANDBOX_CONTAINER === "1" && sandboxRuntimeNetworkCapable() ? test : test.skip;

runtimeTest("recursive Bash and native grep protect credentials while preserving templates, context and the off setting", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-credential-read-"));
  const workspace = join(root, "workspace"), data = join(root, "data");
  const privateHome = join(homedir(), basename(root));
  mkdirSync(privateHome); writeFileSync(join(privateHome,"session.txt"), "PRIVATE_HOME_CANARY");
  const nested = join(data, ".hidden", "a", "b", "c", "d", "e", "f");
  mkdirSync(workspace, {recursive:true}); mkdirSync(nested, {recursive:true});
  for (const file of [".env", ".env.local", "app.env", "private.pem", "private.key"]) {
    writeFileSync(join(data,file), "FOLDER_TEST_TOKEN=synthetic-secret\n");
  }
  writeFileSync(join(workspace,".env"), "FOLDER_TEST_TOKEN=synthetic-secret\n");
  writeFileSync(join(nested, ".env"), "FOLDER_TEST_TOKEN=synthetic-secret\n");
  writeFileSync(join(nested, ".env.example"), "before\nFOLDER_TEST_PUBLIC=example\nafter\n");
  writeFileSync(join(nested, "normal.txt"), "FOLDER_TEST_PUBLIC=document café 😀\n");
  symlinkSync(join(nested, ".env"), join(workspace, "alias.txt"));
  symlinkSync(join(nested, ".env"), join(workspace, ".env.example"));
  symlinkSync(join(privateHome,"session.txt"),join(workspace,"borrowed.env.example"));
  const ctx = {cwd:workspace} as ExtensionToolContext;
  async function bash(command: string, protect: boolean) {
    let stdout = "";
    const result = await runSandboxedCommand({command,cwd:workspace,
      policy:createDefaultPolicy(workspace, {credentialRoots:[workspace,data], protectCommonCredentialFiles:protect}),
      onData() {}, onStdout:data => {stdout += data.toString();}, review:async()=>"deny"});
    return {stdout,...result};
  }
  try {
    for (const protect of [true, false]) {
      const config = parsePiSandboxConfig({filesystem:{credentialRoots:[workspace,data], protectCommonCredentialFiles:protect}});
      if (protect) {
        for (const path of [join(workspace,".env"),join(workspace,"alias.txt"),join(workspace,".env.example"),join(workspace,"borrowed.env.example")]) {
          const direct = await bash(`cat '${path}'`, true);
          assert(!direct.stdout.includes("synthetic-secret") && !direct.stdout.includes("PRIVATE_HOME_CANARY"), direct.stdout);
        }
        const privateResult = await (await protectedGrep(workspace, undefined, () => config)).execute("private",{pattern:"PRIVATE_HOME_CANARY",path:workspace},undefined,undefined,ctx);
        assert(!JSON.stringify(privateResult).includes("PRIVATE_HOME_CANARY"),JSON.stringify(privateResult));
      }
      const shell = await bash(`grep -R 'FOLDER_TEST_' '${root}/data' '${workspace}'`, protect);
      assert.equal(shell.stdout.includes("synthetic-secret"), !protect, shell.stdout);
      assert.match(shell.stdout, /FOLDER_TEST_PUBLIC=document/);
      assert.match(shell.stdout, /FOLDER_TEST_PUBLIC=example/);
      const tool = await protectedGrep(workspace, undefined, () => config);
      assert.equal(tool.defaultActive, false);
      {
        const filtered = await tool.execute("glob", {pattern:"FOLDER_TEST_PUBLIC",path:data,glob:"./.hidden/**/*.txt"}, undefined, undefined, ctx);
        assert.match(JSON.stringify(filtered), /document café 😀/);
        assert(!JSON.stringify(filtered).includes("example"), JSON.stringify(filtered));
      }
      for (const path of [data, workspace, join(workspace,"alias.txt"), join(workspace,".env.example")]) {
        const result = await tool.execute("grep", {pattern:"FOLDER_TEST_",path,context:1}, undefined, undefined, ctx);
        const text = JSON.stringify(result);
        assert.equal(text.includes("synthetic-secret"), !protect, `${protect} ${path}: ${text}`);
        if (path === data) {
          assert.match(text, /FOLDER_TEST_PUBLIC=example/);
          assert.match(text, /before/); assert.match(text, /after/);
        }
      }
    }
  } finally {
    rmSync(privateHome, {recursive:true,force:true});
    rmSync(root, {recursive:true,force:true});
  }
});
