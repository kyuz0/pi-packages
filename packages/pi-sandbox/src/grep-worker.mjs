// Run Pi's own grep implementation inside the filesystem boundary. Both rg's
// match stream and Pi's context-line reads must see the same protected files.
import { pathToFileURL } from 'node:url';

try {
  const { createGrepToolDefinition } = await import(pathToFileURL(process.argv[2]).href);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const {cwd, params} = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const result = await createGrepToolDefinition(cwd).execute('protected-grep', params, undefined, undefined, {cwd});
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(`Protected grep: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
