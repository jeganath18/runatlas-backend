"""Pull a daily standalone SQLite snapshot over restricted SSH and encrypt locally."""
import datetime
import gzip
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import fcntl

LIMIT = 64 * 1024 * 1024
PATTERN = r"\d{4}-\d{2}-\d{2}\.sqlite"

def unpack(source, destination):
    with gzip.open(source, "rb") as stream, destination.open("xb") as out:
        size = 0
        while chunk := stream.read(1024 * 1024):
            size += len(chunk)
            if size > LIMIT:
                raise ValueError("Snapshot exceeds the restore limit")
            out.write(chunk)

def pull(folder):
    ssh = ["ssh", "-F", str(folder / "ssh_config"), "-o", "BatchMode=yes",
           "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15", "atlas-offsite"]
    name = subprocess.check_output([*ssh, "latest"], timeout=30, text=True).strip()
    if not re.fullmatch(PATTERN, name):
        raise ValueError("Invalid snapshot name")
    age = datetime.datetime.now(datetime.timezone.utc).date() - datetime.date.fromisoformat(name[:10])
    if not 0 <= age.days <= 1:
        raise ValueError("Production snapshot is stale")
    vault = folder / "snapshots"
    vault.mkdir(mode=0o700, exist_ok=True)
    dest = vault / (name + ".cms")
    if dest.is_file():
        return
    with tempfile.TemporaryDirectory(dir=vault) as scratch:
        tmp = Path(scratch)
        # Keep plaintext files inside an owner-only temporary directory.
        with subprocess.Popen([*ssh, "fetch " + name], stdout=subprocess.PIPE) as remote:
            try:
                with (tmp / "db.gz").open("xb") as out:
                    size = 0
                    while chunk := remote.stdout.read(1024 * 1024):
                        size += len(chunk)
                        if size > LIMIT + 65536:
                            raise ValueError("Transfer limit exceeded")
                        out.write(chunk)
                if remote.wait() != 0:
                    raise RuntimeError("Snapshot transfer failed")
            finally:
                if remote.poll() is None:
                    remote.kill()
        subprocess.run(["openssl", "cms", "-encrypt", "-binary", "-aes256", "-outform", "DER",
                        "-in",tmp/"db.gz","-out",tmp/"sealed",folder/"recipient.pem"],check=True)
        subprocess.run(["openssl","cms","-decrypt","-binary","-inform","DER","-in",tmp/"sealed",
                        "-inkey",folder/"recovery.key","-recip",folder/"recipient.pem","-out",tmp/"roundtrip.gz"],check=True)
        unpack(tmp/"roundtrip.gz",tmp/"snapshot.sqlite")
        subprocess.run(["node",Path(__file__).resolve().parents[1]/"restore-drill.js",
                        tmp/"snapshot.sqlite",tmp],check=True,stdout=subprocess.DEVNULL)
        os.replace(tmp/"sealed",dest)
    for expired in sorted(p for p in vault.iterdir() if re.fullmatch(PATTERN+r"\.cms",p.name))[:-7]:
        expired.unlink()
    print("Verified offsite snapshot", name, flush=True)

def check_freshness(folder, now):
    vault = folder / "snapshots"
    names = sorted(p.name for p in vault.glob("*.sqlite.cms")
                   if p.is_file() and re.fullmatch(PATTERN + r"\.cms", p.name))
    stamp = names[-1][:10] if names else None
    marker = folder / "freshness-alert"
    if stamp:
        day = datetime.datetime.fromisoformat(stamp).replace(tzinfo=datetime.timezone.utc)
        if datetime.timedelta(0) <= now - day <= datetime.timedelta(hours=48):
            marker.unlink(missing_ok=True)
            return
    today = now.date().isoformat()
    if marker.exists() and marker.read_text() == today:
        return
    message = "Last verified production snapshot: " + (stamp or "missing")
    print(message, file=sys.stderr, flush=True)
    subprocess.run(["/usr/bin/osascript", "-e",
                    'display notification "' + message + '" with title "RunAtlas backup overdue"'],
                   check=True, timeout=15)
    marker.write_text(today)

if __name__ == "__main__":
    os.umask(0o077)
    folder = Path(sys.argv[1]).resolve(strict=True)
    with (folder/"pull.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            pull(folder)
        finally:
            check_freshness(folder, datetime.datetime.now(datetime.timezone.utc))
