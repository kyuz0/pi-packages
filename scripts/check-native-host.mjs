/** Diagnose the installed native helper without weakening the workload sandbox. */
import {spawnSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {getApplySeccompBinaryPath} from '../node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/generate-seccomp-filter.js';
import {wrapCommandWithSandboxLinux, cleanupBwrapMountPoints} from '../node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js';

const helper = getApplySeccompBinaryPath();
if (!helper) throw Error('Native host diagnostic requires the installed apply-seccomp helper');
const directory = mkdtempSync(join(tmpdir(), 'pi-native-host-'));
function observe(name, command, args) {
  const result = spawnSync(command, args, {cwd: directory, encoding: 'utf8'});
  console.log(JSON.stringify({name,
    selectedTrustedHelper: realpathSync(helper) === '/usr/local/lib/pi-security-tests/apply-seccomp',
    exitCode: result.status, signal: result.signal,
    stdout: result.stdout, stderr: result.stderr, error: result.error?.message}));
}
try {
  observe('direct helper', helper, ['/bin/true']);
  observe('helper with no_new_privs', 'setpriv', ['--no-new-privs', helper, '/bin/true']);
  const previous = process.cwd();
  let command;
  try {
    process.chdir(directory);
    command = await wrapCommandWithSandboxLinux({command: '/bin/true', needsNetworkRestriction: false,
      allowAllUnixSockets: false, writeConfig: {allowOnly: [directory], denyWithinAllow: []}});
  } finally {process.chdir(previous);}
  observe('installed runtime bubblewrap chain', '/bin/bash', ['-c', command]);
} finally {
  cleanupBwrapMountPoints();
  rmSync(directory, {recursive: true, force: true});
}
