"""Pass only the deployment's fixed gateway connection to the restricted CLI."""
import ctypes as c
import errno
import os
import socket
import sys

gateway = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
gateway.connect(sys.argv[1])
os.dup2(gateway.fileno(), 3)
os.set_inheritable(3, True)

# libseccomp rejects other syscall architectures by default. Children inherit
# the filter across exec. Any setup failure exits before starting the CLI.
lib = c.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
if not ctx:
    sys.exit(1)
for name in (b"socket", b"connect", b"io_uring_setup", b"pidfd_getfd"):
    number = lib.seccomp_syscall_resolve_name(name)
    if number < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, number, 0):
        sys.exit(1)
if lib.seccomp_load(ctx):
    sys.exit(1)
os.execv(sys.argv[2], sys.argv[2:])
