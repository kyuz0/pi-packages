import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

test('unknown shell commands can use granted read-only document mounts without granting writes', async t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'mounted-documents-'));
  t.after(() => rmSync(scratch, {recursive: true, force: true}));
  const dependency = join(scratch, 'node_modules/@gotgenes/pi-permission-system');
  cpSync(join(root, 'node_modules/@gotgenes/pi-permission-system'), dependency, {recursive: true});
  symlinkSync(join(root, 'node_modules'), join(dependency, 'node_modules'), 'dir');
  const patch = spawnSync('git', ['apply', join(root, 'scripts/permission-system-read-only-mounts.patch'),
    join(root, 'scripts/permission-system-managed-project.patch')],
    {cwd: scratch, encoding: 'utf8'});
  assert.equal(patch.status, 0, patch.stderr);
  const load = (file: string) => import(pathToFileURL(join(dependency, 'src', file)).href);
  const {selectUncoveredExternalPaths} = await load('handlers/gates/external-directory-policy.ts');
  const {readOnlyDocumentMount} = await load('path/container-read-only-mounts.ts');
  const {FilePolicyLoader} = await load('config/policy-loader.ts');
  const originalContainer = process.env.PI_SANDBOX_CONTAINER;
  const options = {globalConfigPath: join(scratch, 'global.json'), agentsDir: join(scratch, 'agents'),
    projectGlobalConfigPath: join(scratch, 'project.json'), projectAgentsDir: join(scratch, 'project-agents')};
  try {
    process.env.PI_SANDBOX_CONTAINER = '1';
    const managed = new FilePolicyLoader(options).getResolvedPolicyPaths();
    assert.equal(managed.globalConfigPath, options.globalConfigPath);
    assert.equal(managed.projectConfigPath, null);
    assert.equal(managed.projectAgentsDir, null);
    delete process.env.PI_SANDBOX_CONTAINER;
    const ordinary = new FilePolicyLoader(options).getResolvedPolicyPaths();
    assert.equal(ordinary.projectConfigPath, options.projectGlobalConfigPath);
    assert.equal(ordinary.projectAgentsDir, options.projectAgentsDir);
  } finally {
    if (originalContainer === undefined) delete process.env.PI_SANDBOX_CONTAINER;
    else process.env.PI_SANDBOX_CONTAINER = originalContainer;
  }
  const mounts = '10 1 0:1 / / rw - overlay overlay rw\n' +
    '11 10 0:2 / /mnt/docs ro,relatime - fuse docs rw\n' +
    '12 11 0:3 / /mnt/docs/cache rw - tmpfs tmpfs rw\n';
  for (const [path, expected] of [['/mnt/docs', true], ['/mnt/docs/report.pdf', true],
    ['/mnt/docs/cache/file', false], ['/mnt/docs2/report.pdf', false], ['/home/node/auth.json', false]] as const) {
    assert.equal(readOnlyDocumentMount(path, mounts), expected, path);
  }
  assert.equal(readOnlyDocumentMount('/mnt/docs/file', ''), false);
  const writableDuplicate = '13 10 0:4 / /mnt/docs rw - tmpfs tmpfs rw\n';
  assert.equal(readOnlyDocumentMount('/mnt/docs/file', mounts + writableDuplicate), false);
  assert.equal(readOnlyDocumentMount('/mnt/docs/file', writableDuplicate + mounts), false);
  const access = (value: string, canonical = value, effect = 'unproven') => ({
    path: {value: () => value, boundaryValue: () => canonical},
    effect: {effect, source: 'unproven'},
  });
  const resolver = {resolve: ({surface}: {surface: string}) => ({
    state: surface === 'external_directory_read' ? 'allow' : 'deny', source: 'config',
  })};
  const check = (accesses: unknown[], readGranted = true) => selectUncoveredExternalPaths(accesses,
    readGranted ? resolver : {resolve: () => ({state: 'deny', source: 'config'})}, undefined,
    (path: string) => readOnlyDocumentMount(path, mounts));
  assert.equal(check([access('/mnt/docs/report.pdf')]).uncovered.length, 0);
  assert.equal(check([access('/mnt/docs/report.pdf')], false).uncovered.length, 1);
  assert.equal(check([access('/mnt/docs/report.pdf', '/mnt/docs/report.pdf', 'write')]).uncovered.length, 1);
  assert.equal(check([access('/mnt/docs/cache/file')]).uncovered.length, 1);
  assert.equal(check([access('/mnt/docs/private-link', '/home/node/auth.json')]).uncovered.length, 1);
  const plain = selectUncoveredExternalPaths([access('/mnt/docs/report.pdf')], resolver, undefined, () => false);
  assert.equal(plain.uncovered.length, 1);
});
