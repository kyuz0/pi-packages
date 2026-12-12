"""Use the existing compatibility workflow for one bot-owned dependency PR."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

BRANCH = 'codex/dependency-refresh'
REPOSITORY = 'kyuz0/pi-packages'
WORKFLOW = 'compat-latest.yml'


def run(*args):
    return subprocess.check_output(list(args), text=True).rstrip("\n")


def api(path):
    return json.loads(run('gh', 'api', f'repos/{REPOSITORY}/' + path))


def allowed(paths):
    for name in paths:
        if name in ('package.json', 'package-lock.json', 'scripts/container-sources.json'):
            continue
        if re.fullmatch(r'packages/[^/]+/package\.json', name):
            continue
        raise ValueError(f'Dependency PR changes {name!r}; code, policy and workflow changes require review.')


def validate_metadata_changes(ref):
    """The write runner parses data only; it never runs candidate npm or code."""
    paths = run('git', 'diff', '--name-only', 'origin/main', *(['--cached'] if ref == ':' else [ref])).splitlines()
    allowed(paths)
    for name in paths:
        original_mode = run('git', 'ls-tree', 'origin/main', '--', name).split()[0]
        selected_mode = run('git', 'ls-files', '--stage', '--', name).split()[0] if ref == ':' else run('git', 'ls-tree', ref, '--', name).split()[0]
        if selected_mode != original_mode or selected_mode not in ('100644', '100755'):
            raise ValueError(f'{name}: changing file type or permissions requires review.')
        before = json.loads(run('git', 'show', 'origin/main:' + name))
        after = json.loads(run('git', 'show', (':' if ref == ':' else ref + ':') + name))
        if name.endswith('package.json'):
            for group in ('dependencies', 'devDependencies', 'optionalDependencies'):
                old, new = before.pop(group, {}), after.pop(group, {})
                if old.keys() != new.keys():
                    raise ValueError(f'{name}: adding or removing dependencies requires review.')
                for dependency, value in new.items():
                    if old[dependency] == value:
                        continue
                    old_alias = re.fullmatch(r'npm:(.+)@([~^]?)(\d+\.\d+\.\d+)', old[dependency])
                    prefix = 'npm:' + old_alias[1] + '@' + old_alias[2] if old_alias else re.match(r'[~^]?', old[dependency])[0]
                    if not re.fullmatch(re.escape(prefix) + r'\d+\.\d+\.\d+', value):
                        raise ValueError(f'{name}: {dependency} changes its source or format; review it manually.')
            if name == 'package.json' and before.get('packageManager') != after.get('packageManager'):
                if not re.fullmatch(r'npm@\d+\.\d+\.\d+', after.get('packageManager', '')):
                    raise ValueError('Changing the package manager requires review.')
                before.pop('packageManager', None); after.pop('packageManager', None)
            if before != after:
                raise ValueError(f'{name}: scripts or package policy changed; review them manually.')
        elif name == 'scripts/container-sources.json':
            if before.keys() != after.keys():
                raise ValueError('Adding a build source requires review.')
            for key, repository in (('sandbox-runtime', 'anthropics/sandbox-runtime'), ('bubblewrap', 'containers/bubblewrap')):
                value = after[key]
                if set(value) != {'url', 'sha256'} or not re.fullmatch(
                        re.escape('https://codeload.github.com/' + repository + '/tar.gz/') + '[a-f0-9]{40}', value['url']) or not re.fullmatch('[a-f0-9]{64}', value['sha256']):
                    raise ValueError(f'{key}: build source changed its owner or format; review it manually.')
        elif name == 'package-lock.json':
            for entry in after.get('packages', {}).values():
                resolved = entry.get('resolved', '')
                if resolved and not (resolved.startswith('https://registry.npmjs.org/') or entry.get('link') and re.fullmatch(r'packages/[^/]+', resolved)):
                    raise ValueError(f'Lock source {resolved!r} requires review; expected npm registry or a local workspace.')
    return paths


def generate_artifact(directory):
    """Run only in the read-only job after trusted main generated its update."""
    directory.mkdir(parents=True, exist_ok=True)
    paths = [line[3:] for line in run('git', 'status', '--porcelain', '--untracked-files=no').splitlines()]
    allowed(paths)
    patch = run('git', 'diff', '--binary', '--no-ext-diff')
    if paths:
        run('git', 'add', '--', *paths)
    receipt = {'base': run('git', 'rev-parse', 'HEAD'), 'tree': run('git', 'write-tree'),
               'candidate': os.environ['GITHUB_SHA'], 'run': os.environ['GITHUB_RUN_ID'],
               'attempt': os.environ['GITHUB_RUN_ATTEMPT']}
    (directory / 'update.patch').write_text(patch + ('\n' if patch else ''))
    (directory / 'receipt.json').write_text(json.dumps(receipt) + '\n')


def restore_artifact(directory, workflow):
    receipt = json.loads((directory / 'receipt.json').read_text())
    if (str(receipt['run']) != str(workflow['id']) or str(receipt['attempt']) != str(workflow['run_attempt'])
            or receipt['candidate'] != workflow['head_sha']):
        raise ValueError('Dependency receipt does not match the completed workflow run, attempt and source SHA.')
    run('git', 'fetch', 'origin', 'main')
    if run('git', 'rev-parse', 'origin/main') != receipt['base'] or run('git', 'rev-parse', 'HEAD') != receipt['base']:
        raise ValueError('Main changed after dependency resolution; refresh the candidate before publication.')
    patch = directory / 'update.patch'
    if patch.read_text():
        run('git', 'apply', '--cached', str(patch))
    if run('git', 'write-tree') != receipt['tree']:
        raise ValueError('The transferred dependency patch differs from its generated tree.')
    validate_metadata_changes(':')
    return receipt


def matching_run(workflow, sha):
    return (workflow.get('head_sha') == sha and workflow.get('head_branch') == BRANCH
            and workflow.get('event') == 'workflow_dispatch'
            and workflow.get('path') == '.github/workflows/' + WORKFLOW
            and workflow.get('head_repository', {}).get('full_name') == REPOSITORY)


def wait_for_checks(sha, *, run_id=None):
    visibility_deadline = None
    if run_id is None:
        runs = api(f'actions/workflows/{WORKFLOW}/runs?head_sha={sha}&event=workflow_dispatch&per_page=100')['workflow_runs']
        candidates = [row for row in runs if matching_run(row, sha)]
        latest = max(candidates, key=lambda row: row['id']) if candidates else None
        if latest and (latest['status'] != 'completed' or latest['conclusion'] == 'success'):
            run_id = latest['id']
        else:
            # This API returns the dispatched run ID; never guess which later
            # run belongs to this request or depend on a completion callback.
            response = json.loads(run('gh', 'api', '--method', 'POST',
                '-H', 'X-GitHub-Api-Version: 2026-03-10',
                f'repos/{REPOSITORY}/actions/workflows/{WORKFLOW}/dispatches',
                '-f', 'ref=' + BRANCH, '-F', 'inputs[model_gate]=false'))
            run_id = response.get('workflow_run_id')
            if type(run_id) is not int or run_id <= 0:
                raise ValueError('GitHub workflow dispatch returned no valid workflow_run_id; the PR was not merged. Inspect the dispatch response before retrying.')
            # The returned ID can precede visibility in the run-read endpoint.
            # Wait only for this new ID; never dispatch a replacement run.
            visibility_deadline = time.monotonic() + 120
    while True:
        try:
            workflow = api(f'actions/runs/{run_id}')
        except subprocess.CalledProcessError as error:
            try:
                missing = json.loads(error.output).get('status') == '404'
            except (ValueError, TypeError, AttributeError):
                missing = False
            if visibility_deadline is None or not missing or time.monotonic() >= visibility_deadline:
                raise
            print(f'Waiting for dispatched compatibility run {run_id} to become visible (HTTP 404).', flush=True)
            time.sleep(10)
            continue
        visibility_deadline = None
        if not matching_run(workflow, sha):
            raise ValueError(f'Compatibility run {run_id} does not match {REPOSITORY} {BRANCH} at {sha}; the PR was not merged.')
        if workflow['status'] == 'completed':
            break
        print(f'Waiting for compatibility run {run_id}: {workflow["status"]}', flush=True)
        time.sleep(10)
    if workflow['conclusion'] != 'success':
        raise ValueError(f'Compatibility run {run_id} attempt {workflow["run_attempt"]} ended {workflow["conclusion"]}; inspect {workflow["html_url"]}. The PR was not merged.')
    jobs = api(f'actions/runs/{run_id}/jobs?filter=latest&per_page=100')['jobs']
    for name in ('Pinned suite', 'Packaged Pi and FrostPi consumer', 'Generate the trusted dependency update'):
        selected = [job for job in jobs if job['name'] == name]
        if (len(selected) != 1 or selected[0]['run_attempt'] != workflow['run_attempt']
                or selected[0]['status'] != 'completed' or selected[0]['conclusion'] != 'success'):
            raise ValueError(f'Compatibility run {run_id} attempt {workflow["run_attempt"]} has no successful {name}; the PR was not merged.')
    return workflow


def merged_candidate(sha):
    closed = api(f'pulls?state=closed&head=kyuz0:{BRANCH}&base=main')
    if any(pull.get('merged_at') and pull['head']['sha'] == sha for pull in closed):
        print('The exact checked dependency candidate is already merged.')
        return True
    return False


def merge_candidate(workflow, pulls):
    if not workflow:
        raise ValueError('Dependency merges require the dispatched update branch checks.')
    # Compare against the full tree from the read-only trusted-main generator.
    # This write runner never executes candidate scripts or lock compilers.
    sha = workflow['head_sha']
    if not pulls or pulls[0]['head']['sha'] != sha:
        raise ValueError('The checked dependency commit no longer matches the open update PR; rerun its current head.')
    run('git', 'fetch', 'origin', 'main', BRANCH)
    run('git', 'merge-base', '--is-ancestor', 'origin/main', sha)
    validate_metadata_changes(sha)
    paths = [line[3:] for line in run('git', 'status', '--porcelain', '--untracked-files=no').splitlines()]
    allowed(paths)
    if run('git', 'write-tree') != run('git', 'rev-parse', sha + '^{tree}'):
        raise ValueError('The candidate differs from the complete update regenerated from trusted main; refresh its branch and run the checks again.')
    # No --admin, direct-main push or protection bypass. GitHub applies the
    # repository's normal review and required-check rules to this exact head.
    run('gh', 'pr', 'merge', str(pulls[0]['number']), '--repo', REPOSITORY,
        '--merge', '--match-head-commit', sha)
    run('gh', 'workflow', 'run', WORKFLOW, '--repo', REPOSITORY, '--ref', 'main')
    return

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--generate', type=Path)
    parser.add_argument('--artifact', type=Path)
    parser.add_argument('--merge', action='store_true')
    args = parser.parse_args()
    if os.environ.get('GITHUB_REPOSITORY') != REPOSITORY:
        raise ValueError('Dependency promotion is configured only for ' + REPOSITORY)
    if args.generate:
        generate_artifact(args.generate)
        return
    workflow = None
    receipt = None
    if args.artifact:
        event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text())
        workflow = event['workflow_run']
        if (os.environ.get('GITHUB_EVENT_NAME') != 'workflow_run' or workflow['conclusion'] != 'success'
                or workflow.get('path') != '.github/workflows/' + WORKFLOW
                or workflow['event'] not in ('schedule', 'workflow_dispatch')
                or workflow['head_repository']['full_name'] != REPOSITORY
                or workflow['head_branch'] not in ('main', BRANCH)):
            raise ValueError('Dependency publication requires a successful trusted-repository maintenance run.')
        args.merge = workflow['head_branch'] == BRANCH
        if args.merge:
            workflow = wait_for_checks(workflow['head_sha'], run_id=workflow['id'])
            if merged_candidate(workflow['head_sha']):
                return
        receipt = restore_artifact(args.artifact, workflow)
    pulls = api(f'pulls?state=open&head=kyuz0:{BRANCH}&base=main')
    if args.merge:
        merge_candidate(workflow, pulls)
        return
    if not workflow:
        raise ValueError('Run publication from the main-defined workflow_run job with its exact generated artifact.')
    paths = run('git', 'status', '--porcelain', '--untracked-files=no').splitlines()
    paths = [line[3:] for line in paths]
    allowed(paths)
    if paths:
        run('git', 'config', 'user.name', 'github-actions[bot]')
        run('git', 'config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com')
        run('gh', 'auth', 'setup-git')
        previous = run('git', 'ls-remote', 'origin', 'refs/heads/' + BRANCH).split()
        if previous:
            run('git', 'fetch', 'origin', BRANCH)
            authors = run('git', 'log', '--format=%ae', 'origin/main..FETCH_HEAD').splitlines()
            if any(author != '41898282+github-actions[bot]@users.noreply.github.com' for author in authors):
                raise ValueError('The dependency branch contains a maintainer commit; preserve it for review.')
        expected = run('git', 'write-tree')
        same_base = previous and run('git', 'merge-base', 'origin/main', 'FETCH_HEAD') == run('git', 'rev-parse', 'origin/main')
        if same_base and expected == run('git', 'rev-parse', 'FETCH_HEAD^{tree}'):
            sha = previous[0]
        else:
            run('git', 'switch', '-C', BRANCH)
            run('git', 'commit', '-m', 'Update verified security dependency candidates')
            old = previous[0] if previous else ''
            run('git', 'push', '--force-with-lease=refs/heads/' + BRANCH + ':' + old, 'origin', 'HEAD:refs/heads/' + BRANCH)
            sha = run('git', 'rev-parse', 'HEAD')
        if not pulls:
            run('gh', 'pr', 'create', '--repo', REPOSITORY, '--base', 'main', '--head', BRANCH,
                '--title', 'Update tested security dependencies',
                '--body', 'Update dependency versions, their lock and matching native source checksums. The compatibility workflow tests the exact update before merging. A failed check keeps the previous release unchanged.')
    elif pulls:
        # Main may already contain the update, or the upstream candidate was
        # withdrawn. Preserve human edits and retire only the owned stale PR.
        run('git', 'fetch', 'origin', BRANCH)
        authors = run('git', 'log', '--format=%ae', 'origin/main..FETCH_HEAD').splitlines()
        if any(author != '41898282+github-actions[bot]@users.noreply.github.com' for author in authors):
            raise ValueError('The dependency branch contains a maintainer commit; preserve it for review.')
        run('gh', 'pr', 'close', str(pulls[0]['number']), '--repo', REPOSITORY,
            '--comment', 'The trusted main refresh no longer produces this update; retaining main and retiring the superseded candidate.')
        return
    else:
        print('Declared dependencies and resolved lock are unchanged.')
        return
    # The bot-created PR may require workflow approval, and a dispatched run
    # need not start a second publisher. This trusted owner finishes the merge.
    workflow = wait_for_checks(sha)
    if merged_candidate(sha):
        return
    run('git', 'fetch', 'origin', 'main')
    # Discard only this ephemeral publisher's generated index/metadata. The
    # candidate is data; never check out its scripts on the write runner.
    run('git', 'reset', '--hard', 'origin/main')
    run('git', 'switch', '--detach', 'origin/main')
    with tempfile.TemporaryDirectory(prefix='checked-dependency-artifact-') as temporary:
        run('gh', 'run', 'download', str(workflow['id']), '--repo', REPOSITORY,
            '--name', 'trusted-dependency-update', '--dir', temporary)
        restore_artifact(Path(temporary), workflow)
        pulls = api(f'pulls?state=open&head=kyuz0:{BRANCH}&base=main')
        merge_candidate(workflow, pulls)


if __name__ == '__main__':
    main()
