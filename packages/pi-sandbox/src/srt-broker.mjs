import { closeSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { validatePublicHostname } from "./network-policy.mjs";

const pendingNetwork = new Map();
let target;
let intentionalDisconnect = false;

process.on("message", (message) => {
  if (!isNetworkResponse(message)) return;
  const resolve = pendingNetwork.get(message.id);
  if (!resolve) return;
  pendingNetwork.delete(message.id);
  resolve(message.action === "allow");
});

process.once("disconnect", () => {
  if (intentionalDisconnect) return;
  // The runner makes this broker a process-group leader. On owner loss, stop
  // this live group, including descendants still holding the output pipes.
  try {
    process.kill(-process.pid, "SIGKILL");
    return;
  } catch {
    // Retain direct-child cleanup if invoked without the runner's own group.
  }
  if (target?.pid !== undefined && target.exitCode === null && target.signalCode === null) {
    try {
      process.kill(target.pid, "SIGKILL");
    } catch {
      // The target already exited.
    }
  }
});

function isInitMessage(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    value.type === "init" &&
    Array.isArray(value.invocation) &&
    value.invocation.length > 0 &&
    value.invocation.every((item) => typeof item === "string") &&
    typeof value.runtimeConfig === "object" &&
    value.runtimeConfig !== null
  );
}

function isNetworkResponse(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    value.type === "network-response" &&
    typeof value.id === "string" &&
    (value.action === "allow" || value.action === "deny")
  );
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function askNetwork(hostname, port) {
  if (!process.send || !process.connected) return false;
  const normalized = await validatePublicHostname(hostname);
  if (!normalized) return false;
  const id = randomUUID();
  return new Promise((resolve) => {
    pendingNetwork.set(id, resolve);
    process.send({
      type: "network-request",
      id,
      hostname: normalized,
      port,
    });
  });
}

// Each command has a separate broker. On Linux, planning a bind can see
// another broker's temporary mount point just before that broker removes it.
// Coordinate setup and cleanup on the installed broker inode, outside the
// workspace. The lock descriptor never enters the sandbox.
const coordinateMounts = process.platform === "linux" && process.env.PI_SANDBOX_CONTAINER === "1";
let mountLock;
async function lockMounts() {
  if (!coordinateMounts || mountLock !== undefined) return;
  const fd = openSync(new URL(import.meta.url), "r");
  try {
    const flock = spawn("/usr/bin/flock", ["--exclusive", "3"], {
      stdio: ["ignore", "ignore", "inherit", fd],
    });
    const [code] = await once(flock, "close");
    if (code !== 0) throw new Error("Could not coordinate sandbox mount setup");
    mountLock = fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function unlockMounts() {
  if (mountLock !== undefined) closeSync(mountLock);
  mountLock = undefined;
}

async function main() {
  const [message] = await once(process, "message");
  if (!isInitMessage(message)) {
    throw new Error("received an invalid broker initialization message");
  }

  await SandboxManager.initialize(
    message.runtimeConfig,
    ({ host, port }) => askNetwork(host, port ?? 443),
    false,
  );

  await lockMounts();
  // Signal from inside the mounted namespace before the requested command.
  // Close the private pipe before exec. No application bytes are intercepted.
  const ready = coordinateMounts ? "printf 1 >&3 && exec 3>&- && " : "";
  const command = ready + message.invocation.map(shellQuote).join(" ");
  const wrapped = await SandboxManager.wrapWithSandboxArgv(
    command,
    "/bin/bash",
    undefined,
    undefined,
    process.cwd(),
  );
  const workerTempDir = process.env.PI_SANDBOX_TMPDIR;
  target = spawn(wrapped.argv[0], wrapped.argv.slice(1), {
    cwd: process.cwd(),
    env: workerTempDir
      ? { ...wrapped.env, TMPDIR: workerTempDir, TMP: workerTempDir, TEMP: workerTempDir }
      : wrapped.env,
    stdio: coordinateMounts ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
  });
  if (coordinateMounts) target.stdio[3].once("data", unlockMounts);
  process.stdin.pipe(target.stdin);
  target.stdout.pipe(process.stdout);
  target.stderr.pipe(process.stderr);

  const exitCode = await new Promise((resolve, reject) => {
    target.once("error", reject);
    target.once("close", resolve);
  });
  // If setup failed, we still hold the original lock. Never replay commands.
  await lockMounts();
  SandboxManager.cleanupAfterCommand();
  await SandboxManager.reset();
  unlockMounts();
  process.exitCode = exitCode ?? 1;
  process.stdin.unpipe();
  process.stdin.pause();
  intentionalDisconnect = true;
  if (process.connected) process.disconnect();
}

main().catch(async (error) => {
  process.stderr.write(
    `pi-sandbox: Sandbox Runtime broker failed: ${
      error instanceof Error ? error.message : String(error)
    }\n`,
  );
  try {
    await lockMounts();
    await SandboxManager.reset();
  } catch {
    // Best-effort cleanup after initialization failures.
  } finally {
    unlockMounts();
  }
  process.exitCode = 1;
  process.stdin.unpipe();
  process.stdin.pause();
  intentionalDisconnect = true;
  if (process.connected) process.disconnect();
});
