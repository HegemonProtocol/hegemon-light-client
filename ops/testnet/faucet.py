#!/usr/bin/python3
"""Local root-only operator command for the existing, testnet-only miner wallet."""
import errno
import os
import pty
import select
import sys
import termios
import time
from pathlib import Path

GENESIS = "0x4a815cc3651a6c042e6b088b7aaeba73eb9328792cd8bb242a909e1eab99c279"
HOME = Path("/root/testnet-faucet")
MANIFEST = Path("/opt/hgn-test/testnet.json")


def read_terminal(fd, size):
    try:
        return os.read(fd, size)
    except OSError as error:
        if error.errno != errno.EIO:  # Linux PTY end of file
            raise
        return b""


def run(args):
    if os.geteuid() != 0:
        sys.exit("Run on the testnet host as the wallet owner.")
    if not args or args[0] not in {"sync", "status", "notes", "attempts", "ordinary", "submit", "cancel"}:
        sys.exit("Choose sync, status, notes, attempts, ordinary, submit or cancel.")
    os.umask(0o077)
    os.chdir(HOME)
    for path in (HOME, HOME / "wallet.db", HOME / "unlock"):
        if path.is_symlink() or path.stat().st_uid != 0 or path.stat().st_mode & 0o077:
            sys.exit("Unsafe testnet wallet permissions.")
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["RAYON_NUM_THREADS"] = "1"
        os.execv("./private-spend", [
            "private-spend", "--wallet", "wallet.db", "--manifest", str(MANIFEST),
            "--genesis", GENESIS, "--development-local-candidate",
            "--rpc", "http://127.0.0.1:9944/", *args,
        ])
    # The upstream CLI requires a controlling terminal. Feed a single unlock
    # prompt only after echo is off. No credential in argv, logs or environment.
    try:
        prompt = b""
        while not prompt.endswith(b"Encrypted wallet passphrase: "):
            if len(prompt) > 2048 or not select.select([fd], [], [], 15)[0]:
                sys.exit("Unexpected wallet prompt.")
            part = read_terminal(fd, 2048)
            if not part:
                sys.exit("Wallet exited before unlock. Check that the testnet RPC is ready.")
            prompt += part
        for _ in range(100):
            if not termios.tcgetattr(fd)[3] & termios.ECHO:
                break
            time.sleep(0.01)
        else:
            sys.exit("Wallet did not disable terminal echo.")
        os.write(fd, Path("unlock").read_bytes())
        while True:
            block = read_terminal(fd, 16384)
            if not block:
                break
            sys.stdout.buffer.write(block.replace(b"\r", b""))
            sys.stdout.buffer.flush()
    finally:
        os.close(fd)
        status = os.waitpid(pid, 0)[1]
    return os.waitstatus_to_exitcode(status)


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
