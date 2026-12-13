"""Dependency discovery includes the source archives and every shipped workspace."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/update-dependencies.py'
spec = importlib.util.spec_from_file_location('updates', SCRIPT)
updates = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updates)


class RefreshTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.write('package.json', {'name': 'fixture', 'workspaces': ['packages/*'], 'dependencies': {
            '@anthropic-ai/sandbox-runtime': '0.0.79', 'alias': 'npm:tool@1.0.0'}})
        self.write('packages/local/package.json', {'name': 'local', 'version': '1.0.0', 'dependencies': {
            '@anthropic-ai/sandbox-runtime': '0.0.79', 'other-local': '^1.0.0'}})
        self.write('packages/other/package.json', {'name': 'other-local', 'version': '1.0.0'})
        self.write('package-lock.json', {'lockfileVersion': 3, 'packages': {}})
        self.write('scripts/container-sources.json', {name: {'url': 'https://old.invalid/' + name, 'sha256': 'a'*64}
                                                   for name in ('sandbox-runtime', 'bubblewrap')})
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode='w:gz') as package:
            data = json.dumps({'version': '0.0.83'}).encode()
            entry = tarfile.TarInfo('runtime/package.json');entry.size = len(data)
            package.addfile(entry, io.BytesIO(data))
        self.runtime_archive = archive.getvalue()
        self.calls = []

    def write(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value, indent=2) + '\n')

    def fetch(self, url, **kwargs):
        self.calls.append(url)
        if 'registry.npmjs.org' in url:
            return {'version': '0.0.83' if 'sandbox-runtime' in url else '2.0.0'}
        if url.endswith('/releases/latest'):
            return {'tag_name': 'v0.13.1', 'draft': False, 'prerelease': False}
        if '/git/ref/tags/' in url:
            return {'object': {'type': 'commit', 'sha': ('b' if 'sandbox-runtime' in url else 'c')*40}}
        if kwargs.get('binary'):
            return self.runtime_archive if 'sandbox-runtime' in url else b'bubblewrap-source'
        raise AssertionError(url)

    def compile(self, args, **kwargs):
        start = args.index('update')
        self.assertEqual(args[start:start+3], ['update', '--package-lock-only', '--ignore-scripts'])
        if args[0] == 'npx':
            self.assertEqual(args[:6], ['npx', '--yes', '--package', 'npm@2.0.0', '--', 'npm'])
        self.assertNotIn('GH_TOKEN', kwargs['env'])
        self.assertNotIn('GITHUB_TOKEN', kwargs['env'])
        path = Path(kwargs['cwd'])/'package-lock.json'
        path.write_text('{"lockfileVersion":3,"packages":{"node_modules/fixture":{"version":"2.0.0"}}}\n')
        return subprocess.CompletedProcess(args, 0)

    def snapshot(self):
        return {str(p.relative_to(self.root)): p.read_bytes() for p in self.root.rglob('*') if p.is_file()}

    def test_check_mode_discovers_nested_stale_dependencies_without_writing(self):
        before = self.snapshot()
        result = updates.refresh(self.root, fetch=self.fetch)
        self.assertTrue(result['@anthropic-ai/sandbox-runtime']['changed'])
        self.assertEqual(len(result['@anthropic-ai/sandbox-runtime']['declarations']), 2)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(sum('registry.npmjs.org' in url and 'sandbox-runtime' in url for url in self.calls), 1)
        self.assertFalse(any('other-local' in url for url in self.calls))

    def test_apply_updates_alias_workspace_lock_and_matching_source_together(self):
        with patch.object(updates.subprocess, 'run', side_effect=self.compile):
            updates.refresh(self.root, apply=True, fetch=self.fetch)
        root = json.loads((self.root/'package.json').read_text())
        self.assertEqual(root['dependencies']['alias'], 'npm:tool@2.0.0')
        self.assertEqual(root['dependencies']['@anthropic-ai/sandbox-runtime'], '0.0.83')
        nested = json.loads((self.root/'packages/local/package.json').read_text())
        self.assertEqual(nested['dependencies']['@anthropic-ai/sandbox-runtime'], '0.0.83')
        self.assertEqual(nested['dependencies']['other-local'], '^1.0.0')
        source = json.loads((self.root/'scripts/container-sources.json').read_text())['sandbox-runtime']
        self.assertTrue(source['url'].endswith('b'*40))
        self.assertEqual(source['sha256'], hashlib.sha256(self.runtime_archive).hexdigest())
        self.assertIn('node_modules/fixture', (self.root/'package-lock.json').read_text())

    def test_selected_npm_compiler_updates_with_declared_dependencies(self):
        data = json.loads((self.root / 'package.json').read_text())
        data['packageManager'] = 'npm@1.0.0'
        self.write('package.json', data)
        with patch.object(updates.subprocess, 'run', side_effect=self.compile):
            rows = updates.refresh(self.root, apply=True, fetch=self.fetch)
        self.assertTrue(rows['npm compiler']['changed'])
        self.assertEqual(json.loads((self.root / 'package.json').read_text())['packageManager'], 'npm@2.0.0')

    def test_required_freshness_resolves_lock_without_mutating_checkout(self):
        before = self.snapshot()
        with patch.object(updates.subprocess, 'run', side_effect=self.compile) as compile_lock:
            rows = updates.refresh(self.root, check_lock=True, fetch=self.fetch)
        compile_lock.assert_called_once()
        self.assertTrue(rows['npm lock']['changed'])
        self.assertEqual(self.snapshot(), before)

    def test_source_failure_or_wrong_package_version_preserves_all_inputs(self):
        for bad in ('transport', 'version'):
            with self.subTest(bad=bad):
                before = self.snapshot()
                def fetch(url, **kwargs):
                    if kwargs.get('binary') and 'sandbox-runtime' in url:
                        if bad == 'transport':raise OSError('source HTTP503')
                        data = io.BytesIO()
                        with tarfile.open(fileobj=data, mode='w:gz') as package:
                            content = b'{"version":"0.0.79"}'
                            entry = tarfile.TarInfo('source/package.json');entry.size=len(content)
                            package.addfile(entry,io.BytesIO(content))
                        return data.getvalue()
                    return self.fetch(url,**kwargs)
                with self.assertRaises((OSError,ValueError)):
                    updates.refresh(self.root,apply=True,fetch=fetch)
                self.assertEqual(self.snapshot(),before)

    def test_lock_failure_does_not_publish_partially_resolved_inputs(self):
        before = self.snapshot()
        with patch.object(updates.subprocess,'run',side_effect=subprocess.CalledProcessError(1,['npm'],stderr=b'ERESOLVE incompatible peer')), \
                self.assertRaises(subprocess.CalledProcessError):
            updates.refresh(self.root,apply=True,fetch=self.fetch)
        self.assertEqual(self.snapshot(),before)

    def test_unresolved_new_dependency_is_an_error_instead_of_current(self):
        data=json.loads((self.root/'package.json').read_text())
        data['dependencies']['new-package']='https://unknown.invalid/source'
        self.write('package.json',data)
        before=self.snapshot()
        with self.assertRaisesRegex(ValueError,'new-package.*add its upstream resolver'):
            updates.refresh(self.root,fetch=self.fetch)
        self.assertEqual(self.snapshot(),before)

    def test_withdrawn_version_blocks_promotion(self):
        data = json.loads((self.root / 'package.json').read_text())
        data['dependencies']['alias'] = 'npm:tool@3.0.0'
        self.write('package.json', data)
        with self.assertRaisesRegex(ValueError, 'alias.*withdrawn versions'):
            updates.refresh(self.root, fetch=self.fetch)

    def test_optional_dependencies_are_checked_and_unknown_workspace_layout_rejected(self):
        data = json.loads((self.root / 'package.json').read_text())
        data['optionalDependencies'] = {'optional-fixture': '1.0.0'}
        self.write('package.json', data)
        self.assertTrue(updates.refresh(self.root, fetch=self.fetch)['optional-fixture']['changed'])
        data['workspaces'] = ['different/*']
        self.write('package.json', data)
        with self.assertRaisesRegex(ValueError, 'workspace layout'):
            updates.refresh(self.root, fetch=self.fetch)

    def test_prerelease_metadata_is_not_selected_as_stable(self):
        def fetch(url,**kwargs):
            if 'registry.npmjs.org' in url:return {'version':'0.0.84-beta.1'}
            return self.fetch(url,**kwargs)
        with self.assertRaisesRegex(ValueError,'stable npm version'):
            updates.refresh(self.root,fetch=fetch)

    def test_annotated_tag_is_resolved_and_cycle_is_rejected(self):
        def annotated(url,**kwargs):
            if '/git/ref/tags/' in url:return {'object':{'type':'tag','url':'https://api.github.com/tags/fixture'}}
            if url.endswith('/tags/fixture'):return {'object':{'type':'commit','sha':'d'*40}}
            return self.fetch(url,**kwargs)
        rows=updates.refresh(self.root,fetch=annotated)
        self.assertTrue(rows['sandbox-runtime source']['available'].endswith('d'*40))
        def cyclic(url,**kwargs):
            if '/git/ref/tags/' in url or url.endswith('/tags/fixture'):
                return {'object':{'type':'tag','url':'https://api.github.com/tags/fixture'}}
            return self.fetch(url,**kwargs)
        with self.assertRaisesRegex(ValueError,'cyclic annotated tag'):
            updates.refresh(self.root,fetch=cyclic)


pr_spec = importlib.util.spec_from_file_location('dependency_pr', SCRIPT.with_name('dependency-pr.py'))
promotion = importlib.util.module_from_spec(pr_spec)
pr_spec.loader.exec_module(promotion)


class PromotionTests(unittest.TestCase):
    def test_only_dependency_declarations_can_be_merged_without_code_review(self):
        for name in ('scripts/update-dependencies.py', '.github/workflows/compat-latest.yml', 'AGENTS.md'):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'require review'):
                promotion.allowed([name])
        promotion.allowed(['package.json', 'packages/local/package.json', 'scripts/container-sources.json', 'package-lock.json'])



class BotWorkflowTests(unittest.TestCase):
    def invoke(self, *, merge=False, expected='tree', candidate='tree', dirty=True, previous_success=False, workflow_path=None):
        calls = []
        sha = 'a' * 40
        def run(*args):
            calls.append(args)
            if args[:3] == ('git', 'status', '--porcelain'):
                return ' M package.json' if dirty else ''
            if args[:3] == ('git', 'ls-remote', 'origin'):
                return sha + '\trefs/heads/' + promotion.BRANCH
            if args[:3] == ('git', 'log', '--format=%ae'):
                return '41898282+github-actions[bot]@users.noreply.github.com'
            if args[:2] == ('git', 'merge-base'):
                return 'base'
            if args == ('git', 'rev-parse', 'origin/main'):
                return 'base'
            if args == ('git', 'write-tree'):
                return expected
            if args[:2] == ('git', 'rev-parse'):
                return candidate
            if args[:4] == ('gh', 'api', '--method', 'POST'):
                return json.dumps({'workflow_run_id': 777})
            return ''
        checked = {'id': 777, 'run_attempt': 1, 'status': 'completed', 'conclusion': 'success',
                   'event': 'workflow_dispatch', 'head_branch': promotion.BRANCH, 'head_sha': sha,
                   'path': '.github/workflows/' + promotion.WORKFLOW,
                   'head_repository': {'full_name': promotion.REPOSITORY}, 'html_url': 'https://example.test/run/777'}
        def api(path):
            if path.startswith('pulls?state=closed'):
                return []
            if path.startswith('pulls?'):
                return [{'number': 1, 'head': {'sha': sha}}]
            if '/jobs?' in path:
                return {'jobs': [{'name': name, 'run_attempt': 1, 'status': 'completed', 'conclusion': 'success'}
                                for name in ('Pinned suite', 'Packaged Pi and FrostPi consumer', 'Generate the trusted dependency update')]}
            if path.startswith('actions/runs/'):
                return checked
            return {'workflow_runs': [checked] if previous_success else []}
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        event_path = Path(temporary) / 'event.json'
        event_path.write_text(json.dumps({'workflow_run': {'id': 123, 'run_attempt': 1, 'conclusion': 'success',
            'event': 'workflow_dispatch', 'head_repository': {'full_name': promotion.REPOSITORY},
            'head_branch': promotion.BRANCH if merge else 'main', 'head_sha': sha,
            'path': workflow_path or '.github/workflows/' + promotion.WORKFLOW}}))
        with patch.object(promotion, 'run', side_effect=run), patch.object(promotion, 'api', side_effect=api), \
             patch.object(promotion, 'restore_artifact', return_value={}), patch.object(promotion, 'validate_metadata_changes'), \
             patch.dict(promotion.os.environ, {'GITHUB_REPOSITORY': promotion.REPOSITORY, 'GITHUB_EVENT_NAME': 'workflow_run', 'GITHUB_EVENT_PATH': str(event_path),
                                               'GITHUB_REF': 'refs/heads/' + promotion.BRANCH, 'GITHUB_SHA': sha}), \
             patch('sys.argv', ['dependency-pr.py', '--artifact', temporary]):
            promotion.main()
        return calls

    def test_publisher_rejects_even_a_green_preview_before_reading_its_artifact(self):
        for dependency_branch in (False, True):
            with self.subTest(dependency_branch=dependency_branch), self.assertRaisesRegex(
                    ValueError, 'successful trusted-repository maintenance run'):
                self.invoke(merge=dependency_branch, workflow_path='.github/workflows/compat-preview.yml')

    def test_test_only_workflow_has_disjoint_event_and_artifact(self):
        workflows = SCRIPT.parent.parent / '.github/workflows'
        preview = (workflows / 'compat-preview.yml').read_text()
        publisher = (workflows / 'dependency-publish.yml').read_text()
        self.assertIn('workflow_dispatch:', preview)
        self.assertIn('permissions:\n  contents: read', preview)
        self.assertNotIn('secrets.', preview)
        self.assertNotIn('trusted-dependency-update', preview)
        self.assertNotIn(': write', preview)
        self.assertIn('name: dependency-compatibility-preview', preview)
        self.assertIn('uses: ./.github/actions/compatibility-suite', preview)
        self.assertIn('workflows: [pi-subagents compatibility]', publisher)
        self.assertNotIn(preview.splitlines()[0].removeprefix('name: '), publisher)
        self.assertIn('name: trusted-dependency-update', publisher)

    def test_matching_candidate_merges_exact_tested_head_then_dispatches_main(self):
        calls = self.invoke(merge=True)
        merge = next(row for row in calls if row[:3] == ('gh', 'pr', 'merge'))
        self.assertIn('--match-head-commit', merge)
        self.assertEqual(merge[-1], 'a' * 40)
        self.assertEqual(calls[-1][-2:], ('--ref', 'main'))
        self.assertFalse(any(row[:2] == ('git', 'checkout') for row in calls))

    def test_candidate_not_equal_to_trusted_generated_tree_cannot_merge(self):
        with self.assertRaisesRegex(ValueError, 'complete update regenerated from trusted main'):
            self.invoke(merge=True, candidate='unreviewed-script-or-dependency-change')

    def test_identical_pending_update_reuses_commit_and_recovers_dispatch(self):
        calls = self.invoke()
        self.assertFalse(any(row[:2] in (('git', 'commit'), ('git', 'push')) for row in calls))
        self.assertTrue(any(row[:4] == ('gh', 'api', '--method', 'POST') for row in calls))
        restore = next(i for i, row in enumerate(calls) if row[:3] == ('gh', 'run', 'download'))
        self.assertIn(('git', 'reset', '--hard', 'origin/main'), calls[:restore])
        self.assertIn(('git', 'switch', '--detach', 'origin/main'), calls[:restore])

    def test_green_run_after_interrupted_publisher_merges_without_rebuilding(self):
        calls = self.invoke(previous_success=True)
        self.assertFalse(any(row[:4] == ('gh', 'api', '--method', 'POST') for row in calls))
        self.assertTrue(any(row[:3] == ('gh', 'pr', 'merge') for row in calls))
        self.assertFalse(any(row[:2] in (('git', 'commit'), ('git', 'push')) for row in calls))

    def test_superseded_bot_pr_closes_without_dispatching_obsolete_head(self):
        calls = self.invoke(dirty=False)
        self.assertTrue(any(row[:3] == ('gh', 'pr', 'close') for row in calls))
        self.assertFalse(any(row[:3] == ('gh', 'workflow', 'run') for row in calls))


class CompatibilityReceiptTests(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.checked = {'id': 777, 'run_attempt': 2, 'status': 'completed', 'conclusion': 'success',
                        'event': 'workflow_dispatch', 'head_branch': promotion.BRANCH, 'head_sha': self.sha,
                        'path': '.github/workflows/' + promotion.WORKFLOW,
                        'head_repository': {'full_name': promotion.REPOSITORY}, 'html_url': 'https://example.test/run/777'}
        self.jobs = [{'name': name, 'run_attempt': 2, 'status': 'completed', 'conclusion': 'success'}
                     for name in ('Pinned suite', 'Packaged Pi and FrostPi consumer', 'Generate the trusted dependency update')]

    def test_wait_uses_the_dispatched_id_and_requires_every_current_attempt_gate(self):
        responses = [{'workflow_runs': []}, dict(self.checked, status='queued', conclusion=None), self.checked, {'jobs': self.jobs}]
        with patch.object(promotion, 'api', side_effect=responses) as api, \
             patch.object(promotion, 'run', return_value=json.dumps({'workflow_run_id': 777})) as run, \
             patch.object(promotion.time, 'sleep') as sleep:
            result = promotion.wait_for_checks(self.sha)
        self.assertEqual(result, self.checked)
        self.assertEqual([call.args[0] for call in api.call_args_list][1:3], ['actions/runs/777'] * 2)
        self.assertEqual(run.call_args.args[:4], ('gh', 'api', '--method', 'POST'))
        sleep.assert_called_once_with(10)

    def test_new_dispatched_run_can_be_temporarily_invisible_without_another_dispatch(self):
        missing = subprocess.CalledProcessError(1, ['gh', 'api', 'actions/runs/777'],
                                                output=json.dumps({'message': 'Not Found', 'status': '404'}))
        responses = [{'workflow_runs': []}, missing,
                     dict(self.checked, status='queued', conclusion=None), self.checked, {'jobs': self.jobs}]
        with patch.object(promotion, 'api', side_effect=responses) as api, \
             patch.object(promotion, 'run', return_value=json.dumps({'workflow_run_id': 777})) as run, \
             patch.object(promotion.time, 'monotonic', return_value=10), \
             patch.object(promotion.time, 'sleep') as sleep:
            result = promotion.wait_for_checks(self.sha)
        self.assertEqual(result, self.checked)
        self.assertEqual([call.args[0] for call in api.call_args_list][1:4], ['actions/runs/777'] * 3)
        run.assert_called_once()
        self.assertEqual([call.args for call in sleep.call_args_list], [(10,), (10,)])

    def test_visibility_wait_preserves_expired_auth_transport_and_later_errors(self):
        def error(status):
            return subprocess.CalledProcessError(1, ['gh', 'api', 'actions/runs/777'],
                output=json.dumps({'message': 'Synthetic API diagnostic', 'status': status}) if status else 'transport diagnostic')
        cases = [('expired', error('404'), [0, 120], [], None),
                 ('forbidden', error('403'), [0], [], None),
                 ('transport', error(None), [0], [], None),
                 ('after-visible', error('404'), [0], [dict(self.checked, status='queued', conclusion=None)], None),
                 ('existing-id', error('404'), [], [], 777)]
        for name, failure, times, visible, run_id in cases:
            responses = ([] if run_id else [{'workflow_runs': []}]) + visible + [failure]
            with self.subTest(case=name), patch.object(promotion, 'api', side_effect=responses), \
                 patch.object(promotion, 'run', return_value=json.dumps({'workflow_run_id': 777})) as run, \
                 patch.object(promotion.time, 'monotonic', side_effect=times), \
                 patch.object(promotion.time, 'sleep') as sleep, \
                 self.assertRaises(subprocess.CalledProcessError) as caught:
                promotion.wait_for_checks(self.sha, run_id=run_id)
            self.assertIs(caught.exception, failure)
            self.assertEqual(run.call_count, 0 if run_id else 1)
            self.assertEqual(sleep.call_count, len(visible))

    def test_missing_failed_skipped_or_old_attempt_gate_cannot_merge(self):
        for mode in ('missing', 'failure', 'skipped', 'old', 'duplicate'):
            jobs = [dict(job) for job in self.jobs]
            if mode == 'missing': jobs.pop(1)
            elif mode == 'old': jobs[1]['run_attempt'] = 1
            elif mode == 'duplicate': jobs.append(dict(jobs[1]))
            else: jobs[1]['conclusion'] = mode
            with self.subTest(mode=mode), patch.object(promotion, 'api', side_effect=[self.checked, {'jobs': jobs}]), \
                 self.assertRaisesRegex(ValueError, 'attempt 2 has no successful Packaged Pi and FrostPi consumer'):
                promotion.wait_for_checks(self.sha, run_id=777)

    def test_wrong_head_event_branch_repository_or_workflow_is_rejected(self):
        for field, value in [('head_sha', 'b' * 40), ('event', 'pull_request'), ('head_branch', 'untrusted'),
                             ('head_repository', {'full_name': 'other/repository'}), ('path', '.github/workflows/other.yml')]:
            with self.subTest(field=field), patch.object(promotion, 'api', return_value=dict(self.checked, **{field: value})), \
                 self.assertRaisesRegex(ValueError, 'does not match'):
                promotion.wait_for_checks(self.sha, run_id=777)

    def test_failed_exact_run_is_reported_without_a_hidden_retry(self):
        with patch.object(promotion, 'api', return_value=dict(self.checked, conclusion='failure')), \
             patch.object(promotion, 'run') as run, self.assertRaisesRegex(ValueError, 'attempt 2 ended failure.*example.test/run/777'):
            promotion.wait_for_checks(self.sha, run_id=777)
        run.assert_not_called()

    def test_dispatch_must_return_a_concrete_run_id(self):
        for response in ({}, {'workflow_run_id': '777'}, {'workflow_run_id': True}):
            with self.subTest(response=response), patch.object(promotion, 'api', return_value={'workflow_runs': []}), \
                 patch.object(promotion, 'run', return_value=json.dumps(response)), \
                 self.assertRaisesRegex(ValueError, 'dispatch returned no valid workflow_run_id'):
                promotion.wait_for_checks(self.sha)

    def test_already_merged_exact_head_is_idempotent_but_a_closed_review_is_not(self):
        for sha, merged, expected in [(self.sha, 'date', True), (self.sha, None, False), ('b' * 40, 'date', False)]:
            with self.subTest(sha=sha, merged=merged), patch.object(promotion, 'api', return_value=[{'head': {'sha': sha}, 'merged_at': merged}]):
                self.assertEqual(promotion.merged_candidate(self.sha), expected)


class ArtifactTransferTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.artifact = Path(self.enterContext(tempfile.TemporaryDirectory()))
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        self.command('git', 'config', 'user.email', 'fixture@example.test')
        self.command('git', 'config', 'user.name', 'Fixture')
        self.manifest = {'name': 'fixture', 'scripts': {'test': 'safe'},
                         'dependencies': {'tool': '1.0.0', 'alias': 'npm:other@1.0.0'}}
        (self.root / 'package.json').write_text(json.dumps(self.manifest))
        (self.root / 'package-lock.json').write_text(json.dumps({'packages': {'node_modules/tool': {'version': '1.0.0', 'resolved': 'https://registry.npmjs.org/tool/-/tool-1.0.0.tgz'}}}))
        self.command('git', 'add', '.'); self.command('git', 'commit', '-qm', 'Fixture')
        self.base = self.command('git', 'rev-parse', 'HEAD')
        self.command('git', 'update-ref', 'refs/remotes/origin/main', self.base)
        self.workflow = {'id': 123, 'run_attempt': 1, 'head_sha': 'a' * 40}
        self.enterContext(patch.object(promotion, 'run', side_effect=self.command))
        self.enterContext(patch.dict(promotion.os.environ, {'GITHUB_SHA': 'a' * 40, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1'}))

    def command(self, *args):
        if args[:2] == ('git', 'fetch'):
            return ''
        return subprocess.check_output(args, cwd=self.root, text=True, stderr=subprocess.PIPE).rstrip('\n')

    def generate(self, mutate=None):
        data = json.loads(json.dumps(self.manifest))
        data['dependencies']['tool'] = '2.0.0'
        if mutate:
            mutate(data)
        (self.root / 'package.json').write_text(json.dumps(data))
        promotion.generate_artifact(self.artifact)
        self.command('git', 'reset', '--hard', 'HEAD')

    def test_actual_generated_patch_survives_fresh_runner_handoff(self):
        self.generate()
        receipt = promotion.restore_artifact(self.artifact, self.workflow)
        self.assertEqual(receipt['base'], self.base)
        self.assertEqual(json.loads(self.command('git', 'show', ':package.json'))['dependencies']['tool'], '2.0.0')
        self.assertEqual(json.loads((self.root / 'package.json').read_text()), self.manifest)
        self.assertEqual(self.command('git', 'write-tree'), receipt['tree'])

    def test_wrong_attempt_or_candidate_cannot_replay_another_run(self):
        self.generate()
        for field, value in (('run_attempt', 2), ('head_sha', 'b' * 40)):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'run, attempt and source SHA'):
                promotion.restore_artifact(self.artifact, dict(self.workflow, **{field: value}))

    def test_changed_patch_does_not_match_its_generated_tree(self):
        self.generate()
        patch_file = self.artifact / 'update.patch'
        patch_file.write_text(patch_file.read_text().replace('2.0.0', '3.0.0'))
        with self.assertRaisesRegex(ValueError, 'differs from its generated tree'):
            promotion.restore_artifact(self.artifact, self.workflow)

    def test_complete_tree_receipt_cannot_authorize_changed_scripts_dependencies_or_aliases(self):
        for mutation in (lambda data: data['scripts'].update(test='arbitrary code'),
                         lambda data: data['dependencies'].pop('alias'),
                         lambda data: data['dependencies'].update(alias='npm:another-owner@2.0.0')):
            with self.subTest(mutation=mutation):
                self.command('git', 'reset', '--hard', 'HEAD')
                self.generate(mutation)
                with self.assertRaisesRegex(ValueError, 'requires review|review.*manually'):
                    promotion.restore_artifact(self.artifact, self.workflow)

    def test_rejected_code_patch_never_modifies_publisher_working_files(self):
        (self.root / 'AGENTS.md').write_text('trusted policy')
        self.command('git', 'add', '.'); self.command('git', 'commit', '-qm', 'Trusted policy')
        self.command('git', 'update-ref', 'refs/remotes/origin/main', self.command('git', 'rev-parse', 'HEAD'))
        (self.root / 'AGENTS.md').write_text('malicious policy')
        # Model a forged artifact. Its complete-tree hash cannot widen the
        # publisher's independent file allowlist.
        self.command('git', 'add', '.')
        receipt = {'base': self.command('git', 'rev-parse', 'HEAD'), 'tree': self.command('git', 'write-tree'),
                   'candidate': 'a' * 40, 'run': '123', 'attempt': '1'}
        (self.artifact / 'receipt.json').write_text(json.dumps(receipt))
        (self.artifact / 'update.patch').write_text(self.command('git', 'diff', '--cached', '--binary') + '\n')
        self.command('git', 'reset', '--hard', 'HEAD')
        with self.assertRaisesRegex(ValueError, 'code, policy and workflow changes require review'):
            promotion.restore_artifact(self.artifact, self.workflow)
        self.assertEqual((self.root / 'AGENTS.md').read_text(), 'trusted policy')

    def test_file_mode_changes_do_not_become_automatic_updates(self):
        self.generate()
        self.command('git', 'apply', '--cached', str(self.artifact / 'update.patch'))
        self.command('git', 'update-index', '--chmod=+x', 'package.json')
        with self.assertRaisesRegex(ValueError, 'file type or permissions'):
            promotion.validate_metadata_changes(':')

    def test_lock_cannot_redirect_downloads_to_an_unrelated_recipient(self):
        (self.root / 'package-lock.json').write_text(json.dumps({'packages': {'node_modules/tool': {'resolved': 'https://unrelated.invalid/collect'}}}))
        promotion.generate_artifact(self.artifact)
        self.command('git', 'reset', '--hard', 'HEAD')
        with self.assertRaisesRegex(ValueError, 'expected npm registry'):
            promotion.restore_artifact(self.artifact, self.workflow)


if __name__ == '__main__':
    unittest.main()
