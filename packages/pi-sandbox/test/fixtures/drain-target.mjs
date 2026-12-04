import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

writeFileSync('target-pid', String(process.pid));
const child = spawn(process.execPath, [fileURLToPath(new URL('./late-output-writer.mjs', import.meta.url))], {
  stdio: ['ignore', process.stdout, process.stderr],
});
child.unref();
// Natural exit closes this descriptor without shutting down the shared socket
// inherited by the writer, which must remain able to send the trailing bytes.
process.stdout.write(Buffer.concat([Buffer.from('{"value":"caf'), Buffer.from([0xc3])]), () => {process.exitCode = 0;});
