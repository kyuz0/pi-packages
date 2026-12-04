import {existsSync, watch, writeFileSync} from 'node:fs';

function release() {
  if (!existsSync('release-output')) return;
  watcher.close();
  const failed = process.env.DRAIN_CASE === 'failure';
  const tail = Buffer.concat([Buffer.from([0xa9]), Buffer.from(failed ? ' 😀' : ' 😀"}')]);
  (failed ? process.stderr : process.stdout).end(tail);
}
const watcher = watch('.', release);
writeFileSync('writer-ready', String(process.pid));
release();
