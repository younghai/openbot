#!/usr/bin/env python3
"""Confine this process and everything it starts with Landlock, then run the command.

    landlock-exec.py --probe                print the kernel's Landlock ABI version
    landlock-exec.py RULES_JSON -- CMD...   RULES_JSON: {"roExec": [...], "ro": [...], "list": [...], "rw": [...]}

Nothing outside the listed paths can be read, written or executed once this returns, and the
kernel holds the children to it too. From ABI 6 on, the process may also signal nothing but its
own descendants. No privilege is needed: a process may always restrict itself.

Start it isolated (`python3 -I -S`): everything Python runs of its own before the first line here
would run before any of this holds.
"""
import ctypes
import json
import os
import stat
import sys

CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446
PR_SET_NO_NEW_PRIVS = 38

EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = (1 << n for n in range(4))
REMOVE_DIR, REMOVE_FILE = 1 << 4, 1 << 5
MAKE_ALL = sum(1 << n for n in range(6, 13))
REFER, TRUNCATE = 1 << 13, 1 << 14
# rights the kernel refuses for a rule on anything but a directory
DIR_ONLY = READ_DIR | REMOVE_DIR | REMOVE_FILE | MAKE_ALL | REFER
# ABI 6: no signal to a process that is not a descendant. SIGUSR1 would open node's debugger in the server.
SCOPE_SIGNAL = 1 << 1

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
num, u64, size, u32, i32 = ctypes.c_long, ctypes.c_uint64, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int32


def fail(step):
    print(f"landlock-exec: {step}: {os.strerror(ctypes.get_errno())}", file=sys.stderr)
    sys.exit(125)


class RulesetAttr(ctypes.Structure):
    _fields_ = [("handled_access_fs", u64), ("handled_access_net", u64), ("scoped", u64)]


class PathBeneath(ctypes.Structure):
    _pack_ = 1
    _layout_ = "ms"
    _fields_ = [("allowed_access", u64), ("parent_fd", i32)]


def main():
    args = sys.argv[1:]
    if not sys.platform.startswith("linux"):
        # these numbers are Landlock's only on Linux; elsewhere they name other syscalls
        print("unsupported")
        return 1
    abi = libc.syscall(num(CREATE_RULESET), None, size(0), u32(1))
    if args == ["--probe"]:
        if abi < 1:
            # why, in words: an old kernel says "Function not implemented", a runtime that blocks
            # the call says "Operation not permitted"
            print(f"unsupported ({os.strerror(ctypes.get_errno())})")
            return 1
        print(abi)
        return 0
    if len(args) < 3 or args[1] != "--":
        print(__doc__.strip(), file=sys.stderr)
        return 2
    if abi < 1:
        fail("Landlock is not available on this kernel")

    handled = EXECUTE | WRITE_FILE | READ_FILE | READ_DIR | REMOVE_DIR | REMOVE_FILE | MAKE_ALL
    if abi >= 2:
        handled |= REFER
    if abi >= 3:
        handled |= TRUNCATE
    # the attribute grew with the ABI: a kernel reads what it knows and wants nothing but zeros after
    attr = RulesetAttr(handled, 0, SCOPE_SIGNAL if abi >= 6 else 0)
    attr_size = 8 if abi < 4 else 16 if abi < 6 else 24
    ruleset = libc.syscall(num(CREATE_RULESET), ctypes.byref(attr), size(attr_size), u32(0))
    if ruleset < 0:
        fail("create ruleset")

    rules = json.loads(args[0])
    # listing a directory is its own right: without it a Python import cannot look into a package
    # and `ls` fails on the command's own workspace (measured on a CI runner)
    read = READ_FILE | READ_DIR
    # REFER is needed to move a file from one directory to another, TRUNCATE to shorten one that exists
    write = read | EXECUTE | WRITE_FILE | REMOVE_DIR | REMOVE_FILE | (handled & (MAKE_ALL | REFER | TRUNCATE))
    wanted = [(p, read | EXECUTE) for p in rules.get("roExec", [])]
    wanted += [(p, read) for p in rules.get("ro", [])]
    wanted += [(p, READ_DIR) for p in rules.get("list", [])]
    wanted += [(p, write) for p in rules.get("rw", [])]
    # /proc/self is the helper's own pid directory, and the command inherits the pid: tools read
    # their memory use from /proc/self/stat (node's process.memoryUsage does, and failed with EACCES)
    wanted.append(("/proc/self", read))
    for path, access in wanted:
        try:
            # no following, except for /proc/self, the one link that is meant: the server resolved
            # every path, and a link put in one of them since must not choose what gets opened
            nofollow = 0 if path == "/proc/self" else os.O_NOFOLLOW
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC | nofollow)
        except OSError:
            continue  # a path that is not there grants nothing
        mode = os.fstat(fd).st_mode
        if stat.S_ISLNK(mode):
            # O_PATH does not refuse a link, it opens the link itself: a rule on it would stand for nothing
            os.close(fd)
            continue
        # the kernel refuses a rule that asks for directory rights on a file
        if not stat.S_ISDIR(mode):
            access &= ~DIR_ONLY
        if access:
            rule = PathBeneath(access & handled, fd)
            if libc.syscall(num(ADD_RULE), i32(ruleset), i32(1), ctypes.byref(rule), u32(0)) < 0:
                fail(f"add rule for {path}")
        os.close(fd)

    if libc.prctl(ctypes.c_int(PR_SET_NO_NEW_PRIVS), u64(1), u64(0), u64(0), u64(0)) != 0:
        fail("no_new_privs")
    if libc.syscall(num(RESTRICT_SELF), i32(ruleset), u32(0)) < 0:
        fail("restrict self")
    os.close(ruleset)
    command = args[2:]
    os.execvp(command[0], command)


if __name__ == "__main__":
    sys.exit(main())
