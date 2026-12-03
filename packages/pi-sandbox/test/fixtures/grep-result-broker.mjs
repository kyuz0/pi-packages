import { readFileSync } from 'node:fs';
process.once('message', message => {
  if (message?.type !== 'init') throw Error('Expected sandbox initialization');
  const selected = readFileSync('broker-case','utf8');
  if (selected === 'failure') {
    process.stderr.write('Synthetic isolated search failed');
    process.exit(23);
  }
  if (selected === 'malformed') {
    process.stdout.write('not-json');
    process.exit(0);
  }
  if (selected === 'wait') return;
  const result = Buffer.from(JSON.stringify({content:[{type:'text',text:'café 😀'}],filesystem:message.runtimeConfig.filesystem}));
  let index = 0;
  function next() {
    if (index === result.length) return process.exit(0);
    process.stdout.write(result.subarray(index,index+1)); index++;
    setImmediate(next);
  }
  next();
});
