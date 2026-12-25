from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo
import json
import re

SUPERVISOR = 'companion/m0-publish/native/win32-x64/transport-supervisor.exe'
SUPERVISOR_MANIFEST = SUPERVISOR.removesuffix('.exe') + '.sha256'
ENGINE_EXECUTABLE = 'runtime/m0/bin/openxcom.exe'
# UX-01: double-click launcher, shipped at the Windows distribution root from UFO-B03 on.
LAUNCHER_BAT = 'Play X-COM Companion.bat'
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
    if p.name.lower() in {'relay.local.json', '.env', 'hosts.yml', 'credentials.json'} or (p.suffix.lower() == '.exe' and name not in {ENGINE_EXECUTABLE, SUPERVISOR}):
        raise ValueError(f'Excluded release content: {name}')
    files[name] = data

def copy(files, name, path):
    if not path.is_file() or path.is_symlink():
        raise ValueError(f'Required regular file missing: {path}')
    add(files, name, path.read_bytes())

def emit(destination, label, files):
    entries = dict(files)
    add(entries, 'SHA256-MANIFEST.json', json_bytes(inventory(entries)))
    with ZipFile(destination / (label + '.zip'), 'x', ZIP_DEFLATED, compresslevel=9) as archive:
        for name, data in sorted(entries.items()):
            entry = ZipInfo(f'{label}/{name}')
            entry.create_system = 0
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)

def require_machine(binary, machine, description):
    offset = int.from_bytes(binary[0x3c:0x40], 'little')
    if (not binary.startswith(b'MZ') or binary[offset:offset + 4] != b'PE\0\0'
            or int.from_bytes(binary[offset + 4:offset + 6], 'little') != machine):
        raise ValueError(f'Unexpected PE architecture: {description}')



def checked(condition, message):
    if not condition:
        raise ValueError(message)


def check_tree(files):
    seen = set()
    for name, data in files.items():
        key = name.casefold()
        checked(key not in seen and ':' not in name, f'Unsafe duplicate or path {name}')
        seen.add(key)
        checked(not re.search(r'(?i)(^|/)(test|tests|xcom2|node_modules/[^/]+/node_modules|local|\.git)(/|$)|\.(map|rmp|pck|mcd|zip|7z|asav|user|pem|key)$', name), name)
        checked(not re.search(rb'gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----', data), name)
        checked(not data.startswith(b'MZ') or name in (ENGINE_EXECUTABLE, SUPERVISOR), name)


def verify_zip(path, expected):
    with ZipFile(path) as z:
        checked(z.testzip() is None, 'CRC failure')
        checked(len(z.namelist()) == len(expected) + 1, 'Unexpected member count')
        prefix = path.stem + '/'
        checked(json.loads(z.read(prefix + 'SHA256-MANIFEST.json')) == inventory(expected), 'Manifest mismatch')
        for name, data in expected.items():
            checked(z.read(prefix + name) == data, f'Archive mismatch {name}')


def assemble(source, game, helper, yaml, output):
    receipt = json.loads(source['source/RC10-build-receipt.json'])
    require_machine(game, 0x14c, 'game')
    require_machine(helper, 0x8664, 'supervisor')
    checked(digest(game) == receipt['build']['executable_sha256'], 'Engine mismatch')
    checked(digest(helper) == receipt['transport_supervisor']['sha256'] ==
            source[SUPERVISOR_MANIFEST].decode().strip(), 'Supervisor mismatch')
    checked(digest(game).encode() in source['companion/m0-publish/lib/companion-canonical-runtime.cjs'], 'Pin mismatch')
    checked(digest(json_bytes(inventory(yaml))) == receipt['node']['tree_sha256'], 'yaml tree mismatch')
    engine = {k[14:]: v for k, v in source.items() if k.startswith('source/engine/')}
    checked(inventory(engine) == json.loads(source['source/source-inventory.json']), 'Engine inventory')
    windows = dict(source)
    for script in ('Install-Companion-RC10.ps1', 'Start-Companion.ps1', LAUNCHER_BAT):
        add(windows, script.replace('-RC10', ''), source['companion/scripts/release/' + script])
    bat = windows[LAUNCHER_BAT]
    # cmd.exe misreads labels in LF-only batch files; a git checkout or blob read can drop the CRs.
    checked(bat.count(b'\r\n') == bat.count(b'\n') > 0 and max(bat) < 0x80, 'Launcher batch file must be ASCII with CRLF')
    for name, data in engine.items():
        if name.startswith('bin/'):
            checked(name.startswith(('bin/common/', 'bin/standard/xcom1/')), name)
            add(windows, 'runtime/m0/' + name, data)
    checked(sum(k.startswith('runtime/') for k in windows) == 124, 'Resource count')
    for name, data in yaml.items():
        add(windows, 'companion/m0-publish/node_modules/yaml/' + name, data)
    add(windows, ENGINE_EXECUTABLE, game)
    add(windows, SUPERVISOR, helper)
    check_tree(windows)
    output.mkdir(parents=True, exist_ok=False)
    sums = []
    release = receipt['release']
    checked(re.fullmatch(r'UFO-B\d\d', release) is not None, 'Release label')
    for label, files in [(f'OpenXcom-Companion-{release}-source', source),
                         (f'OpenXcom-Companion-Windows-{release}', windows)]:
        emit(output, label, files)
        path = output / (label + '.zip')
        verify_zip(path, files)
        sums.append(digest(path.read_bytes()) + '  ' + path.name)
        print(label, len(files) + 1, sums[-1])
    (output / 'SHA256SUMS.txt').write_bytes(('\n'.join(sums) + '\n').encode())


if __name__ == '__main__':
    parser = ArgumentParser()
    for flag in ('game', 'supervisor', 'yaml', 'output'):
        parser.add_argument('--' + flag, type=Path, required=True)
    args = parser.parse_args()
    source = {}
    manifest = json.loads(Path('SHA256-MANIFEST.json').read_bytes())
    for row in manifest:
        copy(source, row['path'], Path(row['path']))
    checked(inventory(source) == manifest, 'Source manifest')
    yaml = {}
    for path in args.yaml.rglob('*'):
        if path.is_file():
            copy(yaml, path.relative_to(args.yaml).as_posix(), path)
    assemble(source, args.game.read_bytes(), args.supervisor.read_bytes(), yaml, args.output)
