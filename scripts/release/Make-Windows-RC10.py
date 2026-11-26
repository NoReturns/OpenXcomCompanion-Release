
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile
import json
import re

UPSTREAM_BASE = '4a4bae5fa2e5a09282928e84943fc84b093e34ff'
ENGINE_FILES = ('CMakeLists.txt', 'LICENSE.txt', 'README.md', 'CHANGELOG.txt')
ENGINE_TREES = ('src', 'res', 'cmake', 'docs', 'deps/include', 'bin/common', 'bin/standard')
PUBLIC_DOCS = (
    'README.md', 'BUILD.md', 'START-HERE.md', 'RELAY-SETUP.md',
    'docs/COMPANION-LIVE-PLAYBOOK.md', 'AGENTS.md',
    'contrib/cursor/rules/tactical-briefing-m1-mandatory-status.mdc',
    'm0-publish/docs/relay-github-setup.md',
    'm0-publish/docs/manual-upload-fallback-m1-p3.md',
)
RELAY_FILES = (
    'package.json', 'package-lock.json', 'companion-on-demand-relay-daemon.cjs',
    'companion-relay-launcher-cli.cjs', 'publish-tactical-once.cjs',
    'publish-tactical-command-once.cjs', 'publish-rules-reference-once.cjs',
    'config/relay.local.example.json',
)
WINDOWS_RELAY_SCRIPTS = (
    'ensure-on-demand-daemon.cjs', 'quarantine-tactical-inbox.cjs',
    'run-startup-helper-once.cjs', 'verify-companion-exe-markers.cjs',
    'verify-deploy-hash-gate.cjs', 'verify-on-demand-daemon-launcher.cjs', 'write-deploy-manifest.cjs',
)
SOURCE_RELEASE_FILES = (
    'Install-Companion.ps1', 'Start-Companion.ps1', 'Make-Windows-RC10.py',
)
BLOCKED_PARTS = {'.git', '.cursor', 'audits', 'incident', 'releases', 'ufo', 'tftd', 'geodata', 'geograph',
                 'ufograph', 'ufointro', 'flop_int', 'anims', 'command-queue', 'saves'}
BLOCKED_SUFFIXES = {'.dll', '.lib', '.pdb', '.obj', '.dmp', '.log', '.sav', '.asav'}

def digest(data):
    return sha256(data).hexdigest()

def json_bytes(value):
    return (json.dumps(value, indent=2) + '\n').encode()

def inventory(files):
    return [{'path': name, 'bytes': len(data), 'sha256': digest(data)} for name, data in sorted(files.items())]

def add(files, name, data):
    p = PurePosixPath(name)
    if name in files or p.is_absolute() or '..' in p.parts or '\\' in name:
        raise ValueError(f'Invalid or duplicate archive path: {name}')
    if BLOCKED_PARTS.intersection(part.lower() for part in p.parts) or p.suffix.lower() in BLOCKED_SUFFIXES:
        raise ValueError(f'Excluded release content: {name}')
    if p.name.lower() == 'relay.local.json' or (p.suffix.lower() == '.exe' and name != 'runtime/m0/bin/openxcom.exe'):
        raise ValueError(f'Excluded release content: {name}')
    files[name] = data

def copy(files, name, path):
    if not path.is_file() or path.is_symlink():
        raise ValueError(f'Required regular file missing: {path}')
    add(files, name, path.read_bytes())

def tree(files, source, destination, include):
    if not source.is_dir():
        raise ValueError(f'Required source directory missing: {source}')
    for path in sorted(source.rglob('*')):
        if path.is_file() and include(path):
            copy(files, f'{destination}/{path.relative_to(source).as_posix()}', path)

def dependency_inputs(data, engine):
    pins = data['dependencies']
    for group in ('win32_import_libraries', 'win32_dlls'):
        for pin in pins[group]:
            filename = pin['name']
            if PurePosixPath(filename).name != filename or '\\' in filename:
                raise ValueError('Invalid Windows dependency filename')
            contents = (engine / 'deps/lib/Win32' / filename).read_bytes()
            if len(contents) != pin['bytes'] or digest(contents) != pin['sha256']:
                raise ValueError(f'Build dependency pin mismatch: {filename}')
    if sum(pin['name'] != 'yaml-cppd.dll' for pin in pins['win32_dlls']) != 16:
        raise ValueError('Expected 16 Windows installer runtime inputs')
    return pins

def emit(destination, label, files):
    entries = dict(files)
    add(entries, 'SHA256-MANIFEST.json', json_bytes(inventory(entries)))
    with ZipFile(destination / (label + '.zip'), 'x', ZIP_DEFLATED, compresslevel=9) as archive:
        for name, data in sorted(entries.items()):
            archive.writestr(f'{label}/{name}', data)

def main():
    parser = ArgumentParser(description='Package an isolated Win32 RC10 build and its public source snapshot.')
    for flag in ('companion', 'engine', 'build', 'dependency-receipt', 'yaml-module', 'output'):
        parser.add_argument(f'--{flag}', type=Path, required=True)
    args = parser.parse_args()
    companion, engine, build = args.companion, args.engine, args.build
    release = companion / 'scripts/release'
    binary = (build / 'bin/Release/openxcom.exe').read_bytes()
    if not binary.startswith(b'MZ'):
        raise ValueError('Expected a Windows executable')
    exe_hash = digest(binary)
    prior = json.loads(args.dependency_receipt.read_text(encoding='utf-8-sig'))
    dependencies = dependency_inputs(prior, engine)
    frozen_inventory = json.loads((build.parent / 'build-input-inventory.json').read_text(encoding='utf-8'))
    actual_inputs = {path.relative_to(engine).as_posix(): path.read_bytes()
                     for path in engine.rglob('*') if path.is_file()}
    if inventory(actual_inputs) != frozen_inventory:
        raise ValueError('Engine inputs changed after the build input inventory was captured')
    metadata = json.loads((build.parent / 'build-toolchain.json').read_text(encoding='utf-8'))
    if metadata['configuration'] != 'Release' or metadata['platform'] != 'Win32':
        raise ValueError('Expected a Win32 Release build')

    source = {}
    for name in ENGINE_FILES:
        copy(source, f'source/engine/{name}', engine / name)
    for name in ENGINE_TREES:
        tree(source, engine / name, f'source/engine/{name}', lambda path: True)
    public_engine = {name.removeprefix('source/engine/'): data for name, data in source.items()}
    source_inventory = json_bytes(inventory(public_engine))
    receipt = {
        'schema_version': 1,
        'release': 'RC10',
        'engine': {'upstream_base': UPSTREAM_BASE},
        'source': {
            'inventory_sha256': digest(source_inventory),
            'inventory_file': 'source-inventory.json',
            'files_count': len(public_engine),
            'frozen_build_inputs_inventory_sha256': digest(json_bytes(frozen_inventory)),
        },
        'toolchain': metadata,
        'dependencies': dependencies,
        'build': {
            'executable_name': 'openxcom.exe', 'executable_bytes': len(binary), 'executable_sha256': exe_hash,
            'generated_version_header_sha256': digest((build / 'git_version.h').read_bytes()),
        },
    }
    add(source, 'source/source-inventory.json', source_inventory)
    add(source, 'source/RC10-build-receipt.json', json_bytes(receipt))

    for name in PUBLIC_DOCS + ('LICENSE', '.gitignore'):
        copy(source, f'companion/{name}', companion / name)
    for name in RELAY_FILES:
        copy(source, f'companion/m0-publish/{name}', companion / 'm0-publish' / name)
    tree(source, companion / 'm0-publish/lib', 'companion/m0-publish/lib', lambda p: p.suffix == '.cjs')
    tree(source, companion / 'm0-publish/scripts', 'companion/m0-publish/scripts', lambda p: p.suffix == '.cjs')
    tree(source, companion / 'm0-publish/test', 'companion/m0-publish/test',
         lambda p: p.suffix in ('.cjs', '.yaml', '.json', '.txt'))
    tree(source, companion / 'scripts/workspace', 'companion/scripts/workspace', lambda p: p.suffix == '.ps1')
    for name in SOURCE_RELEASE_FILES:
        copy(source, f'companion/scripts/release/{name}', release / name)
    copy(source, 'RELEASE-README.md', release / 'RELEASE-README-RC10.md')
    copy(source, 'licenses/THIRD-PARTY-NOTICES.md', release / 'THIRD-PARTY-NOTICES-EXTERNAL-RC10.md')
    copy(source, 'licenses/OpenXcom-LICENSE.txt', engine / 'LICENSE.txt')
    copy(source, 'licenses/yaml-LICENSE', args.yaml_module / 'LICENSE')

    key = 'companion/m0-publish/lib/companion-canonical-runtime.cjs'
    pin = re.search(rb"const VERIFIED_BUILD_SHA256 = '([0-9a-f]{64})';", source[key])
    if not pin or pin.group(1).decode() != exe_hash:
        raise ValueError('Companion snapshot must pin the verified RC10 executable')
    prefix = 'companion/m0-publish/scripts/'
    windows = {name: data for name, data in source.items()
               if not name.startswith(('companion/m0-publish/test/', 'companion/scripts/release/'))
               and (not name.startswith(prefix) or name.removeprefix(prefix) in WINDOWS_RELAY_SCRIPTS)}
    for name in ('Install-Companion.ps1', 'Start-Companion.ps1'):
        copy(windows, name, release / name)
    for folder in ('common', 'standard'):
        tree(windows, engine / 'bin' / folder, f'runtime/m0/bin/{folder}', lambda p: True)
    tree(windows, args.yaml_module, 'companion/m0-publish/node_modules/yaml', lambda p: True)
    add(windows, 'runtime/m0/bin/openxcom.exe', binary)

    args.output.mkdir(parents=True, exist_ok=False)
    emit(args.output, 'OpenXcom-Companion-Windows-RC10', windows)
    emit(args.output, 'OpenXcom-Companion-RC10-source', source)

if __name__ == '__main__':
    main()

