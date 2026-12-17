"""One invocation inside bubblewrap. Never run guest commands outside the sandbox."""
import base64
import ctypes
import json
import os
from pathlib import Path
import resource
import signal
import stat
import struct
import subprocess
import sys


def restrict():
    for key, limit in [(resource.RLIMIT_CPU, 32), (resource.RLIMIT_NOFILE, 128),
                       (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 64 << 20)]:
        resource.setrlimit(key, (limit, limit))
    sec = ctypes.CDLL('libseccomp.so.2')
    sec.seccomp_init.restype = ctypes.c_void_p
    deny, allow, nosys = 0x00050001, 0x7fff0000, 0x00050026
    ctx = ctypes.c_void_p(sec.seccomp_init(deny))
    if not ctx:
        sys.exit(1)

    # Permit local files and processes. No sockets, ptrace, namespaces, keyrings,
    # perf, io_uring, device control, kernel logs or system information calls.
    names = b'''read write close close_range lseek pread64 pwrite64 readv writev getdents64
        fstat newfstatat stat lstat statx getcwd chdir fchdir readlink readlinkat access
        faccessat faccessat2 open openat unlink unlinkat mkdir mkdirat rmdir rename renameat
        renameat2 symlink symlinkat link linkat chmod fchmod fchmodat umask utimensat
        truncate ftruncate fsync fdatasync flock fcntl dup dup2 dup3 pipe pipe2 sendfile
        copy_file_range mmap munmap mremap mprotect madvise brk futex getrandom getpid
        getppid gettid getuid geteuid getgid getegid getgroups getpgrp getpgid setpgid
        getsid setsid rt_sigaction rt_sigprocmask rt_sigreturn rt_sigsuspend rt_sigtimedwait
        sigaltstack kill tgkill alarm getitimer setitimer clock_gettime clock_getres
        clock_nanosleep nanosleep gettimeofday time getrusage times getrlimit prlimit64
        sched_getaffinity sched_yield exit exit_group execve fork vfork wait4 waitid
        arch_prctl set_tid_address set_robust_list rseq restart_syscall poll ppoll select
        pselect6 epoll_create1 epoll_ctl epoll_wait epoll_pwait eventfd2'''.split()
    # Force libc down the inspectable clone path. No CLONE_NEW*, CLONE_PARENT or ptrace.
    clone_flags = struct.pack('IIQQ', 0, 7, 0xffffffff ^ 0x013d4fff, 0)
    for name in names + [b'clone', b'clone3']:
        nr = sec.seccomp_syscall_resolve_name(name)
        action = nosys if name == b'clone3' else allow
        if nr < 0 or sec.seccomp_rule_add_array(ctx, action, nr, int(name == b'clone'), clone_flags):
            sys.exit(1)
    # libuv needs FIONBIO for pipes, Python needs FIOCLEX for scripts.
    for operation in [0x5421, 0x5451]:
        match = struct.pack('IIQQ', 1, 4, operation, 0)
        if sec.seccomp_rule_add_array(ctx, allow, sec.seccomp_syscall_resolve_name(b'ioctl'), 1, match):
            sys.exit(1)
    if sec.seccomp_load(ctx):
        sys.exit(1)


def restore(snapshot):
    for filename, mode, data in json.loads(snapshot or '[]'):
        path = Path(filename)
        if path.is_absolute() or '..' in path.parts:
            raise ValueError('Invalid workspace path')
        if data is None:
            path.mkdir(parents=True, exist_ok=True)
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as file:
            file.write(base64.b64decode(data))
        path.chmod(mode & 0o777)


def save():
    files = []
    remaining = 8 << 20
    for root, dirs, names in os.walk('.'):
        if root != '.' and not names and not dirs:
            files.append([root, 0, None])
            if len(files) > 512:
                raise ValueError('Too many workspace entries; changes discarded')
        for name in names:
            path = Path(root, name)
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                continue
            if len(files) >= 512 or info.st_size > remaining:
                raise ValueError('Workspace exceeds 8 MiB or 512 files; changes discarded')
            with open(path, 'rb', opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as file:
                content = file.read(remaining + 1)
            remaining -= len(content)
            if remaining < 0:
                raise ValueError('Workspace too large; changes discarded')
            files.append([str(path), info.st_mode, base64.b64encode(content).decode()])
    return json.dumps(files, separators=(',', ':'))


def run(argv, timeout):
    with subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        def stop(*_):
            raise TimeoutError('Workspace timed out; changes discarded')

        signal.signal(signal.SIGALRM, stop)
        signal.alarm(timeout)
        try:
            output = proc.stdout.read(65537)
            if len(output) > 65536:
                proc.kill()
                raise ValueError('Output exceeds 64 KiB; changes discarded')
            return proc.wait(), output.decode(errors='replace')
        except TimeoutError:
            proc.kill()
            raise
        finally:
            signal.alarm(0)


def numbered(file, args):
    lines = []
    for i, line in enumerate(file, 1):
        if i >= args['offset']:
            lines.append(f'{i}|{line.rstrip(chr(10))}')
            if len(lines) >= args['limit']:
                break
    return dict(content='\n'.join(lines))


def perform(name, args):
    if name == 'execute_code':
        code, output = run(['/usr/bin/python3', '-c', args['code']], args['timeout_s'])
        return dict(exit_code=code, stdout=output)
    if name == 'terminal':
        code, output = run(['/bin/bash', '-c', args['command']], args['timeout'])
        return dict(exit_code=code, output=output, cwd='/work')
    path = Path(args['path']).resolve()
    if not path.is_relative_to('/work') and not path.is_relative_to('/inputs'):
        raise ValueError('Use a path in /work or /inputs')
    if name == 'export_file':
        if not path.is_relative_to('/work') or not path.is_file():
            raise ValueError('Export a regular file created in /work')
        return dict(data=base64.b64encode(path.read_bytes()).decode())
    if name == 'search_files':
        argv = ['rg', '--threads=1', '--color=never', '--sort=path']
        if args.get('file_glob'):
            argv += ['-g', args['file_glob']]
        if args['target'] == 'files':
            argv += ['--files', '-g', args['pattern']]
        else:
            argv += ['--no-heading', '-nH', '-e', args['pattern']]
        code, output = run(argv + ['--', str(path)], 10)
        if code not in (0, 1):
            raise ValueError(output or 'Search failed')
        return dict(matches=output.splitlines()[:args['limit']])
    if name == 'read_file':
        if path.suffix.lower() == '.pdf':
            # gs needs a non-seekable stream without statfs or access to /proc.
            pipe = 'cat -- "$1" | gs -q -dSAFER -dBATCH -dNOPAUSE -sDEVICE=txtwrite -sOutputFile=- - 2>/tmp/gs.log'
            code, output = run(['/bin/bash', '-o', 'pipefail', '-c', pipe, 'pdf', str(path)], 15)
            if code:
                raise ValueError('PDF extraction failed')
            return numbered(output.splitlines(), args)
        with path.open(encoding='utf-8') as file:
            return numbered(file, args)
    if name == 'write_file':
        path.parent.mkdir(parents=True, exist_ok=True)
        return dict(bytes_written=path.write_bytes(args['content'].encode()))
    if name == 'patch':
        before = path.read_bytes().decode()
        count = before.count(args['old_string'])
        if not count or (count > 1 and not args['replace_all']):
            raise ValueError(f'Expected a unique match, found {count}')
        path.write_bytes(before.replace(args['old_string'], args['new_string']).encode())
        return dict(replacements=count)
    raise ValueError('Unknown action')


# Refuse accidental direct execution outside the private PID and mount namespaces.
if os.getpid() != 2 or os.getuid() != 65534 or Path('/proc').exists() or Path.cwd() != Path('/work'):
    sys.exit(1)
restrict()
request = json.load(sys.stdin)
try:
    # Libraries like numpy call uname at import. Supply the virtual platform, not host metadata.
    Path('/tmp/sitecustomize.py').write_text(
        "import os\nos.uname = lambda: os.uname_result(('Linux', 'workspace', '', '', 'x86_64'))\n")
    os.environ['PYTHONPATH'] = '/tmp'
    restore(request['snapshot'])
    response = perform(request['name'], request['args'])
    if request['name'] == 'export_file':
        print(json.dumps(dict(response=response)))
        sys.exit(0)
    if len(json.dumps(response, ensure_ascii=False).encode()) > 512 << 10:
        raise ValueError('Output too large; reduce limit')
    print(json.dumps(dict(response=response, snapshot=save())))
except (OSError, ValueError) as error:
    print(json.dumps(dict(response=dict(error=str(error)[:1024]))))
