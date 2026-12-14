"""Meter one opt-in live replay. Credentials only traverse the child's stdin."""
import argparse
import datetime
import getpass
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import time

try:
    import resource
except ImportError:
    resource = None


def run(binary, pcm, output, secret, accent):
    binary = Path(binary).resolve(strict=True)
    pcm = Path(pcm).resolve(strict=True)
    if not secret.strip():
        raise ValueError("A project key or gateway token is required")
    if not pcm.stat().st_size or pcm.stat().st_size % 2:
        raise ValueError("Use 24 kHz mono s16le PCM")
    output = Path(output)
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    digest = hashlib.sha256()
    with pcm.open("rb") as source:
        for data in iter(lambda: source.read(1024 * 128), b""):
            digest.update(data)
    metadata = {
        "startedUtc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "os": platform.system(), "release": platform.release(), "arch": platform.machine(),
        "binarySha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "audioSha256": digest.hexdigest(),
        "accent": accent,
    }
    env = os.environ.copy()
    env.pop("OPENAI_API_KEY", None)
    env.pop("AGROBRIDGE_TEAM_TOKEN", None)
    env["AGROBRIDGE_REPLAY_ACCENT"] = accent
    started = time.monotonic()
    child = subprocess.Popen([str(binary), str(pcm), str(output)], stdin=subprocess.PIPE, env=env)
    try:
        child.stdin.write((secret.strip() + "\n").encode())
        child.stdin.close()
        if resource:
            _, status, usage = os.wait4(child.pid, 0)
            child.returncode = os.waitstatus_to_exitcode(status)
            metadata.update({
                "cpuSeconds": usage.ru_utime + usage.ru_stime,
                "peakRssBytes": usage.ru_maxrss * (1 if platform.system() == "Darwin" else 1024),
                "voluntarySwitches": usage.ru_nvcsw,
                "involuntarySwitches": usage.ru_nivcsw,
            })
        else:
            child.wait()
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait()
        metadata["wallSeconds"] = time.monotonic() - started
        metadata["exitCode"] = child.returncode
        if resource and "cpuSeconds" in metadata:
            metadata["cpuPercentOneCore"] = 100 * metadata["cpuSeconds"] / metadata["wallSeconds"]
        with (output / "resource.json").open("x", encoding="utf-8") as target:
            json.dump(metadata, target, indent=2)
    return child.returncode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("pcm", type=Path)
    parser.add_argument("output", type=Path, help="new private directory")
    parser.add_argument("--mode", default="pilot", choices=["pilot", "cloud"])
    parser.add_argument("--accent", default="pakistan", choices=["general", "middleEast", "pakistan"])
    args = parser.parse_args()
    os.environ["AGROBRIDGE_REPLAY_MODE"] = args.mode
    key = "AGROBRIDGE_TEAM_TOKEN" if os.getenv("AGROBRIDGE_TEAM_WS") else "OPENAI_API_KEY"
    secret = os.getenv(key) or getpass.getpass(f"{key} (hidden): ")
    return run(args.binary, args.pcm, args.output, secret, args.accent)


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
