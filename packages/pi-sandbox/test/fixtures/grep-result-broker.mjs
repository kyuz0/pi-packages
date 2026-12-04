import { readFileSync } from 'node:fs';
function finish(code) {
  process.exitCode = code;
  if (process.connected) process.disconnect();
}
process.once('message', message => {
  if (message?.type !== 'init') throw Error('Expected sandbox initialization');
  const selected = readFileSync('broker-case','utf8');
  if (selected === 'failure') {
    process.stderr.end('Synthetic isolated search failed', () => finish(23));
    return;
  }
  if (selected === 'malformed') {
    process.stdout.end('not-json', () => finish(0));
    return;
  }
  if (selected === 'wait') return;
  const result = Buffer.from(JSON.stringify({content:[{type:'text',text:'café 😀'}],filesystem:message.runtimeConfig.filesystem}));
  let index = 0;
  function next() {
    if (index === result.length) return process.stdout.end(() => finish(0));
    process.stdout.write(result.subarray(index,index+1), () => setImmediate(next)); index++;
  }
  next();
});
