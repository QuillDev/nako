"""Start the shared tool runner inside the private bubblewrap namespaces."""
import ctypes
import os
from pathlib import Path
import resource
import struct
import runpy
import sys


def restrict():
    for key, limit in [(resource.RLIMIT_NOFILE, 4096),
                       (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 1 << 30)]:
        resource.setrlimit(key, (limit, limit))
    sec = ctypes.CDLL('libseccomp.so.2')
    sec.seccomp_init.restype = ctypes.c_void_p
    deny, allow, nosys = 0x00050001, 0x7fff0000, 0x00050026
    ctx = ctypes.c_void_p(sec.seccomp_init(deny))
    if not ctx:
        sys.exit(1)

    # Permit local files and processes. No ptrace, namespaces, keyrings,
    # perf, io_uring, device control, or kernel logs.
    names = b'''read write close close_range lseek pread64 pwrite64 preadv pwritev preadv2 pwritev2 readv writev getdents64
        fstat newfstatat stat lstat statx getcwd chdir fchdir readlink readlinkat access openat2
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
        pselect6 epoll_create1 epoll_ctl epoll_wait epoll_pwait eventfd2 statfs fstatfs uname sysinfo
        shmget shmctl shmat shmdt bind connect listen accept accept4 getsockname getpeername getsockopt setsockopt
        sendto recvfrom sendmsg recvmsg sendmmsg recvmmsg shutdown
        signalfd signalfd4 timerfd_create timerfd_settime timerfd_gettime sched_getparam sched_getscheduler
        getxattr lgetxattr fgetxattr fchmodat2 futimesat utimes utime fallocate fadvise64 getcpu getresuid getresgid
        sched_get_priority_max sched_get_priority_min membarrier getpriority'''.split()
    # Force libc down the inspectable clone path. No CLONE_NEW*, CLONE_PARENT or ptrace.
    clone_flags = struct.pack('IIQQ', 0, 7, 0xffffffff ^ 0x013d4fff, 0)
    for name in names + [b'clone', b'clone3']:
        nr = sec.seccomp_syscall_resolve_name(name)
        action = nosys if name == b'clone3' else allow
        if nr < 0 or sec.seccomp_rule_add_array(ctx, action, nr, int(name == b'clone'), clone_flags):
            sys.exit(1)
    # Only guest loopback and Unix sockets. No netlink, packet or vsock access.
    for family in (1, 2, 10):
        match = struct.pack('IIQQ', 0, 4, family, 0)
        if sec.seccomp_rule_add_array(ctx, allow, sec.seccomp_syscall_resolve_name(b'socket'), 1, match):
            sys.exit(1)
    for name, values in [(b'socketpair', [1]), (b'prctl', [1, 2, 15, 16])]:
        for value in values:
            match = struct.pack('IIQQ', 0, 4, value, 0)
            if sec.seccomp_rule_add_array(ctx, allow, sec.seccomp_syscall_resolve_name(name), 1, match):
                sys.exit(1)
    # libuv needs FIONBIO for pipes, Python needs FIOCLEX for scripts.
    for operation in [0x5421, 0x5451]:
        match = struct.pack('IIQQ', 1, 4, operation, 0)
        if sec.seccomp_rule_add_array(ctx, allow, sec.seccomp_syscall_resolve_name(b'ioctl'), 1, match):
            sys.exit(1)
    if sec.seccomp_load(ctx):
        sys.exit(1)


if os.getpid() != 2 or os.getuid() != 65534 or Path('/proc/1').exists() or Path.cwd() != Path('/work'):
    sys.exit(1)
restrict()
Path('/tmp/hosts').write_text('127.0.0.1 localhost workspace\n')
Path('/work/.gitconfig').write_text('[user]\nname = Workspace\nemail = worker@localhost\n')
runpy.run_path("/proxy.py")["start"]()
os.execv('/usr/bin/bun', ['bun', '/tools/team-runner.ts'])
