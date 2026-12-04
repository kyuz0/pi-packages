import {fork} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const broker = fork(fileURLToPath(new URL('../../src/srt-broker.mjs', import.meta.url)), [], {
  detached: true,
  execArgv: ['--loader', fileURLToPath(new URL('./drain-runtime-loader.mjs', import.meta.url))],
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
writeFileSync('broker-pid', String(broker.pid));
broker.stdout.pipe(process.stdout);
broker.stderr.pipe(process.stderr);
broker.send({type: 'init', invocation: [process.execPath, fileURLToPath(new URL('./drain-target.mjs', import.meta.url))], runtimeConfig: {}});
broker.once('close', code => {process.exitCode = code ?? 1;});
