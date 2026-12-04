"""Refresh the security repository's declared dependencies and verified build sources."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import io
import tarfile
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def request(url, *, binary=False):
    headers = {'User-Agent': 'pi-packages-maintenance', 'Accept': 'application/json'}
    token = os.environ.get('GITHUB_TOKEN', '')
    if token and url.startswith('https://api.github.com/'):
        headers['Authorization'] = 'Bearer ' + token
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=120) as response:
            data = response.read()
        return data if binary else json.loads(data)
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors='replace')
        raise ValueError(f'{url}: HTTP {error.code} {error.reason}; {detail.replace(token, "[redacted]") if token else detail}') from error
    except (OSError, ValueError) as error:
        raise ValueError(f'Cannot resolve {url}: {error}. Retry the dependency refresh.') from error


def version(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d+\.\d+\.\d+', value):
        raise ValueError(f'Expected a stable npm version, received {value!r}')
    return tuple(map(int, value.split('.')))


def refresh(root=ROOT, *, apply=False, check_lock=False, fetch=request):
    root = Path(root)
    paths = [root / 'package.json', *sorted((root / 'packages').glob('*/package.json'))]
    documents = {path: json.loads(path.read_text()) for path in paths}
    if documents[root / 'package.json'].get('workspaces') != ['packages/*']:
        raise ValueError('Unsupported workspace layout; enumerate its manifests before checking dependency freshness.')
    local = {value['name'] for value in documents.values() if 'name' in value}
    releases, rows = {}, {}

    def latest(name):
        if name not in releases:
            releases[name] = fetch('https://registry.npmjs.org/' + urllib.parse.quote(name, safe='') + '/latest')
            version(releases[name]['version'])
        return releases[name]

    for path, data in documents.items():
        for group in ('dependencies', 'devDependencies', 'optionalDependencies'):
            for name, declared in data.get(group, {}).items():
                if name in local:
                    continue  # npm workspaces resolve this source from this repository.
                package, constraint = name, declared
                alias = re.fullmatch(r'npm:(.+)@([~^]?\d+\.\d+\.\d+)', declared)
                if alias:
                    package, constraint = alias.groups()
                match = re.fullmatch(r'([~^]?)(\d+\.\d+\.\d+)', constraint)
                if not match:
                    raise ValueError(f'{path.relative_to(root)} {name}: unsupported dependency {declared!r}; add its upstream resolver before refreshing.')
                prefix, old = match.groups()
                available = latest(package)['version']
                if version(available) < version(old):
                    raise ValueError(f'{path.relative_to(root)} {name}: selected {old} is newer than the upstream stable release {available}; review withdrawn versions before promotion.')
                newer = version(available) > version(old)
                row = rows.setdefault(package, {'available': available, 'declarations': [], 'changed': False})
                row['declarations'].append({'file': str(path.relative_to(root)), 'group': group, 'current': declared})
                row['changed'] |= newer
                if newer:
                    data[group][name] = ('npm:' + package + '@' if alias else '') + prefix + available

    peers = {str(path.relative_to(root)): data['peerDependencies'] for path, data in documents.items() if data.get('peerDependencies')}
    if peers:
        rows['peer constraints'] = {'role': 'consumer compatibility constraints', 'declarations': peers, 'changed': False}

    package_manager = documents[root / 'package.json'].get('packageManager')
    if package_manager:
        match = re.fullmatch(r'npm@(\d+\.\d+\.\d+)', package_manager)
        if not match:
            raise ValueError(f'Unsupported packageManager {package_manager!r}; add its resolver before refreshing.')
        available = latest('npm')['version']
        if version(available) < version(match[1]):
            raise ValueError(f'Package manager {package_manager} differs from upstream stable npm {available}; review it before promotion.')
        newer = version(available) > version(match[1])
        rows['npm compiler'] = {'current': match[1], 'available': available, 'changed': newer}
        if newer:
            documents[root / 'package.json']['packageManager'] = 'npm@' + available

    sources_path = root / 'scripts/container-sources.json'
    sources = json.loads(sources_path.read_text())
    # Build the seccomp helper from exactly the source of the selected npm release.
    runtime = documents[root / 'package.json']['dependencies']['@anthropic-ai/sandbox-runtime']
    metadata = latest('@anthropic-ai/sandbox-runtime')
    if metadata['version'] != runtime:
        raise ValueError(f'sandbox-runtime selected {runtime} differs from registry release {metadata["version"]}; inspect the published versions.')
    def tag_commit(repository, tag):
        ref = fetch(f'https://api.github.com/repos/{repository}/git/ref/tags/' + urllib.parse.quote(tag, safe=''))['object']
        seen = set()
        while ref['type'] == 'tag':
            if ref['url'] in seen:
                raise ValueError(f'{repository} {tag}: cyclic annotated tag metadata.')
            seen.add(ref['url'])
            ref = fetch(ref['url'])['object']
        if ref['type'] != 'commit' or not re.fullmatch('[a-f0-9]{40}', ref['sha']):
            raise ValueError(f'{repository} {tag}: release does not resolve to an immutable commit.')
        return ref['sha']

    commit = tag_commit('anthropics/sandbox-runtime', 'v' + runtime)
    resolved = {'sandbox-runtime': ('anthropics/sandbox-runtime', commit)}
    release = fetch('https://api.github.com/repos/containers/bubblewrap/releases/latest')
    if release.get('draft') or release.get('prerelease'):
        raise ValueError('Bubblewrap latest release is not stable; inspect the upstream release metadata.')
    tag = release['tag_name']
    version(tag.removeprefix('v'))
    # Resolve the release tag to an immutable commit, including annotated tags.
    resolved['bubblewrap'] = ('containers/bubblewrap', tag_commit('containers/bubblewrap', tag))
    for name, (repository, commit) in resolved.items():
        url = f'https://codeload.github.com/{repository}/tar.gz/{commit}'
        old = sources[name]
        if old.get('url') == url:
            continue
        archive = fetch(url, binary=True)
        if name == 'sandbox-runtime':
            with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as source:
                entries = [entry for entry in source.getmembers() if entry.name.split('/', 1)[-1] == 'package.json' and entry.isfile()]
                if len(entries) != 1 or json.load(source.extractfile(entries[0]))['version'] != runtime:
                    raise ValueError(f'{url}: source package version does not match sandbox-runtime {runtime}.')
        sources[name] = {'url': url, 'sha256': hashlib.sha256(archive).hexdigest()}
        rows[name + ' source'] = {'current': old['url'], 'available': url, 'changed': True}

    changed = {path: json.dumps(data, indent=2) + '\n' for path, data in documents.items()
               if json.loads(path.read_text()) != data}
    text = json.dumps(sources, indent=2) + '\n'
    if json.loads(sources_path.read_text()) != sources:
        changed[sources_path] = text
    if apply or check_lock:
        # Resolve and compile the whole set privately before modifying the checkout.
        with tempfile.TemporaryDirectory(prefix='pi-dependency-lock-') as temporary:
            staged = Path(temporary)
            for path, data in documents.items():
                target = staged / path.relative_to(root)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(json.dumps(data, indent=2) + '\n')
            (staged / 'package-lock.json').write_bytes((root / 'package-lock.json').read_bytes())
            compiler = documents[root / 'package.json'].get('packageManager')
            command = ['npx', '--yes', '--package', compiler, '--', 'npm'] if compiler else ['npm']
            subprocess.run([*command, 'update', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
                            '--registry=https://registry.npmjs.org'], cwd=staged, check=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           env={key: value for key, value in os.environ.items() if key not in ('GH_TOKEN', 'GITHUB_TOKEN')})
            before = (root / 'package-lock.json').read_bytes()
            after = (staged / 'package-lock.json').read_bytes()
            if json.loads(before) != json.loads(after):
                changed[root / 'package-lock.json'] = after.decode()
                rows['npm lock'] = {'available': 'resolved compatible transitive dependencies', 'changed': True}
    if apply:
        for path, content in changed.items():
            temporary = path.with_name(path.name + '.update-tmp')
            temporary.write_text(content)
            temporary.replace(path)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--require-current', action='store_true', help='Fail if newer declared or compatible locked dependencies are available')
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    try:
        result = refresh(args.root, apply=args.apply, check_lock=args.require_current)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError, tarfile.TarError) as error:
        detail = str(error)
        if isinstance(error, subprocess.CalledProcessError):
            detail += '\n' + (error.stderr or b'').decode(errors='replace')
        result = {'error': detail, 'status': 'failed'}
        code = 1
    else:
        code = int(args.require_current and not args.apply and any(row["changed"] for row in result.values()))
    args.output.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result, indent=2))
    return code


if __name__ == '__main__':
    raise SystemExit(main())
