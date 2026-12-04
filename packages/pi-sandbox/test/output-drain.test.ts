import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {runSandboxedCommand} from '../src/runner.ts';

function running(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  // A terminated orphan can briefly remain as a zombie until init reaps it.
  const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {encoding: 'utf8'});
  return result.status === 0 && !result.stdout.trim().startsWith('Z');
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    assert(Date.now() < deadline, message);
    await pause(5);
  }
}

for (const mode of ['success', 'failure', 'abort']) {
  test(`sandbox ${mode} waits for trailing Unicode output after broker exit`, {timeout: 30_000}, async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-output-drain-'));
    const chunks: Buffer[] = [];
    let complete = false;
    let pid: number | undefined;
    const controller = new AbortController();
    const operation = runSandboxedCommand({command: 'fixture', cwd: root,
      signal: controller.signal,
      directInvocation: {command: process.execPath, args: []},
      broker: {modulePath: join(dirname(fileURLToPath(import.meta.url)), 'fixtures/late-output-broker.mjs'), execArgv: []},
      env: {...process.env, DRAIN_CASE: mode}, onData() {},
      onStdout(data) { if (mode === 'success') chunks.push(data); },
      onStderr(data) { if (mode === 'failure') chunks.push(data); },
      review: async () => 'deny',
    });
    void operation.then(() => {complete = true;}, () => {complete = true;});
    try {
      const deadline = Date.now() + 20_000;
      for (;;) {
        if (existsSync(join(root, 'broker-pid'))) pid = Number(readFileSync(join(root, 'broker-pid'), 'utf8'));
        let alive = true;
        if (pid) { try { process.kill(pid, 0); } catch { alive = false; } }
        if (!alive && existsSync(join(root, 'writer-ready'))) break;
        assert(Date.now() < deadline, `Broker exit/pipe-holder milestone missing; complete=${complete}, pid=${pid}, writerReady=${existsSync(join(root, 'writer-ready'))}`);
        await pause(5);
      }
      assert.equal(complete, false, 'The operation completed at process exit while its pipe was still open');
      if (mode === 'abort') {
        controller.abort();
        await assert.rejects(operation, /aborted/);
        assert.equal(running(Number(readFileSync(join(root, 'writer-ready'), 'utf8'))), false);
        return;
      }
      writeFileSync(join(root, 'release-output'), 'release');
      const result = await operation;
      assert.equal(result.exitCode, mode === 'failure' ? 23 : 0);
      const text = Buffer.concat(chunks).toString('utf8');
      if (mode === 'success') assert.deepEqual(JSON.parse(text), {value: 'café 😀'});
      else assert.equal(text, 'diagnostic: café 😀');
    } finally {
      writeFileSync(join(root, 'release-output'), 'release');
      if (!complete) controller.abort();
      await operation.catch(() => undefined);
      rmSync(root, {recursive: true, force: true});
    }
  });
}

for (const loseParent of [false, true]) {
  test(`production broker drains output with parent ${loseParent ? 'lost' : 'alive'}`, {timeout: 30_000, skip: process.platform === 'win32'}, async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-broker-owner-'));
    const chunks: Buffer[] = [];
    const parent = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'fixtures/drain-parent.mjs')], {
      cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    parent.stdout.on('data', chunk => chunks.push(chunk));
    let diagnostic = '';
    parent.stderr.on('data', chunk => {diagnostic += chunk;});
    const closed = new Promise<number | null>((resolve, reject) => {
      parent.once('error', reject);
      parent.once('close', resolve);
    });
    let brokerPid: number | undefined;
    let writerPid: number | undefined;
    try {
      await waitFor(() => {
        if (!existsSync(join(root, 'target-pid')) || !existsSync(join(root, 'writer-ready'))) return false;
        brokerPid = Number(readFileSync(join(root, 'broker-pid'), 'utf8'));
        writerPid = Number(readFileSync(join(root, 'writer-ready'), 'utf8'));
        return !running(Number(readFileSync(join(root, 'target-pid'), 'utf8'))) && running(writerPid);
      }, `Direct target did not exit while its descendant held the pipe: ${diagnostic}`);
      assert(running(brokerPid!));
      if (loseParent) {
        parent.kill('SIGKILL');
        await closed;
        await waitFor(() => !running(brokerPid!) && !running(writerPid!), 'Owner loss left the broker or pipe-holding descendant running');
        assert.equal(existsSync(join(root, 'release-output')), false, 'Cleanup must not release the fixture before the ownership assertion');
      } else {
        writeFileSync(join(root, 'release-output'), 'release');
        assert.equal(await closed, 0, diagnostic);
        const output = Buffer.concat(chunks);
        assert.equal(output.toString('utf8'), '{"value":"café 😀"}', `Output bytes: ${output.toString('hex')}; broker diagnostics: ${diagnostic}`);
      }
    } finally {
      writeFileSync(join(root, 'release-output'), 'release');
      if (brokerPid && running(brokerPid)) { try {process.kill(-brokerPid, 'SIGKILL');} catch {} }
      parent.kill('SIGKILL');
      await closed.catch(() => undefined);
      rmSync(root, {recursive: true, force: true});
    }
  });
}
