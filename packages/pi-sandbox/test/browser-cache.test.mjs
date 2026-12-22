import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('browser startup seeds the cache named by the installed Betterwright', async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../src/browser/', import.meta.url), root, { recursive: true });
  const module = join(root, 'node_modules/betterwright');
  await mkdir(join(module, 'dist/src'), { recursive: true });
  await writeFile(join(module, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }));
  await writeFile(join(module, 'index.js'), 'export class BetterWright {} export const createLocalCredentialVault = () => ({ dispose() {} });');
  const file = 'ad-blocker-99.1.0.bin';
  await writeFile(join(module, 'dist/src/ad-blocker.js'), 'export const AD_BLOCK_CACHE_FILE = ' + JSON.stringify(file));
  await mkdir(join(root, 'adblock-cache'));
  await writeFile(join(root, 'adblock-cache', file), 'bundled');
  await writeFile(join(root, 'viewer.mjs'), 'export const browserRoot = ' + JSON.stringify(join(root, 'profiles')) + ', viewerLink = null;');
  await writeFile(join(root, 'desktop.mjs'), `
    import { copyFile } from 'node:fs/promises';
    export async function startDesktop(profile) {
      await copyFile(profile + '/browser/runtime/${file}', new URL('./received', import.meta.url));
      throw Error('Reached desktop startup');
    }`);
  const { SandboxBrowser } = await import(pathToFileURL(join(root, 'browser.mjs')));
  const browser = new SandboxBrowser();
  t.after(() => browser.close());
  await assert.rejects(browser.run('return true'), /Reached desktop startup/);
  assert.equal(await readFile(join(root, 'received'), 'utf8'), 'bundled');
});
