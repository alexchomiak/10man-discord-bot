"""Local-only, persistent defaults for the browser and relay credentials."""
import os
from pathlib import Path
import runpy
import secrets
import stat
import sys

NAMES = {'admin': 'DOT_ADMIN_KEY', 'api': 'DOT_API_KEY'}


def credential(kind, directory=Path('/profile/.dot-private')):
    override = os.environ.get(NAMES[kind])
    if override:
        return override
    directory.mkdir(mode=0o700, exist_ok=True)
    if not stat.S_ISDIR(directory.lstat().st_mode):
        raise SystemExit('Invalid Dot credential directory.')
    directory.chmod(0o700)
    path = directory / kind
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid():
            raise SystemExit('Dot credential files must be private and owned by the container user.')
        value = path.read_text().strip()
        if len(value) != 64 or any(c not in '0123456789abcdef' for c in value):
            raise SystemExit('Damaged Dot credential file. Restore it or remove it to regenerate.')
        return value
    with os.fdopen(fd, 'w') as out:
        value = secrets.token_hex(32)
        out.write(value + '\n')
    print(f'Created {NAMES[kind]}. Retrieve privately with docker exec <container> python3 keys.py {kind}.',
          file=sys.stderr)
    return value


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['serve']:
            for kind, name in NAMES.items():
                os.environ[name] = credential(kind)
        elif len(sys.argv) == 2 and sys.argv[1] in NAMES:
            print(credential(sys.argv[1]))
            sys.exit()
        else:
            raise SystemExit('Usage: python3 keys.py admin|api|serve')
    except OSError:
        raise SystemExit('Check that /profile is private and writable by uid 1000.')
    # The server removes both variables before spawning Chromium or any helpers.
    runpy.run_path('server.py', run_name='__main__')
