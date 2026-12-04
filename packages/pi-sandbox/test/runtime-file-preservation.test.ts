import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("runtime mount planning and cleanup preserve existing empty protected files", { skip: process.platform !== "linux" }, () => {
  const root = mkdtempSync(join(tmpdir(), "pi-runtime-preservation-"));
  const runtime = createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime");
  const module = pathToFileURL(join(dirname(runtime), "sandbox/linux-sandbox-utils.js")).href;
  try {
    // Private process/cwd: runtime mount tracking is process-global. Exercise the
    // installed dependency, without altering another test's cwd or cleanup state.
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import {wrapCommandWithSandboxLinux, cleanupBwrapMountPoints} from ${JSON.stringify(module)};
      const names = [".env", ".gitconfig", "kept.txt"];
      for (const name of names) fs.writeFileSync(name, name === "kept.txt" ? "keep this content" : "", {mode: 0o444});
      const original = names.map(name => ({name, data: fs.readFileSync(name), mode: fs.statSync(name).mode, ino: fs.statSync(name).ino}));
      try {
        const command = await wrapCommandWithSandboxLinux({command: "true", needsNetworkRestriction: false,
          allowAllUnixSockets: true, enableWeakerNestedSandbox: true,
          readConfig: {denyOnly: [path.resolve(".env")]},
          writeConfig: {allowOnly: [process.cwd()], denyWithinAllow: [path.resolve(".gitconfig"), path.resolve("kept.txt")]}});
        assert.ok(command.includes("bwrap"));
      } finally {cleanupBwrapMountPoints();}
      for (const item of original) {
        assert.deepEqual(fs.readFileSync(item.name), item.data, item.name);
        assert.equal(fs.statSync(item.name).mode, item.mode, item.name);
        assert.equal(fs.statSync(item.name).ino, item.ino, item.name);
      }
    `], {cwd: root, encoding: "utf8"});
    assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
