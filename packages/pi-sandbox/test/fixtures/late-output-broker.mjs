import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

process.once('message', message => {
  if (message?.type !== 'init') throw Error('Expected initialization');
  const failed = process.env.DRAIN_CASE === 'failure';
  writeFileSync('broker-pid', String(process.pid));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./late-output-writer.mjs', import.meta.url))],
    {stdio: ['ignore', process.stdout, process.stderr]});
  child.unref();
  const stream = failed ? process.stderr : process.stdout;
  const first = failed ? Buffer.from('diagnostic: caf') : Buffer.from('{"value":"caf');
  stream.write(Buffer.concat([first, Buffer.from([0xc3])]), () => {
    process.exitCode = failed ? 23 : 0;
    process.disconnect();
  });
});
