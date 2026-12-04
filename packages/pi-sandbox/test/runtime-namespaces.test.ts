import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {wrapCommandWithSandboxLinux, cleanupBwrapMountPoints} from "../../../node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js";

const supported = process.platform === "linux" && spawnSync("bwrap", ["--version"]).status === 0;
test("runtime namespace filter denies a new user namespace that the host permits", {skip: !supported}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-namespace-filter-"));
  const original = process.cwd();
  const args = ["--user", "--map-root-user", "--", "/bin/true"];
  try {
    const host = spawnSync("unshare", args, {encoding: "utf8"});
    assert.equal(host.status, 0, "This host must permit capability-bearing user namespaces before testing the workload filter: " + host.stderr);
    process.chdir(directory);
    for (const allowed of [true, false]) {
      const command = await wrapCommandWithSandboxLinux({command: "unshare --user --map-root-user -- /bin/true",
        needsNetworkRestriction: false, allowAllUnixSockets: false, allowNestedUserNamespaces: allowed,
        writeConfig: {allowOnly: [directory], denyWithinAllow: []}});
      const result = spawnSync("/bin/bash", ["-c", command], {encoding: "utf8"});
      if (allowed) assert.equal(result.status, 0, result.stderr);
      else {
        assert.notEqual(result.status, 0, "The workload unexpectedly created a nested user namespace");
        assert.match(result.stderr, /[Oo]peration not permitted/, result.stderr);
      }
      cleanupBwrapMountPoints();
    }
  } finally {
    process.chdir(original);
    cleanupBwrapMountPoints();
    rmSync(directory, {recursive: true, force: true});
  }
});
