"""Construct a labelled, repeatable 24 kHz mono fixture using local test speech."""
import argparse
from array import array
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile

RATE = 24000
WINDOW = RATE // 100


def samples_from_file(source):
    converted = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(source), "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"],
        stdout=subprocess.PIPE, check=True,
    ).stdout
    samples = array("h", converted)
    if sys.byteorder == "big":
        samples.byteswap()
    return samples


def trim_silence(samples):
    active = []
    for start in range(0, len(samples), WINDOW):
        block = samples[start:start + WINDOW]
        rms = math.sqrt(sum(a * a for a in block) / len(block)) / 32768
        if rms >= 0.002:
            active.append(start)
    if not active:
        raise ValueError("No speech in reference clip")
    return samples[active[0]:active[-1] + WINDOW]


def build(spec, out_dir):
    # Labels come from the script or supplied recordings, never from the product VAD.
    corpus = json.loads(spec.read_text(encoding="utf-8"))
    target = out_dir / (spec.stem + ".pcm")
    reference = out_dir / (spec.stem + ".json")
    out_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if target.exists() or reference.exists():
        raise FileExistsError("Use a fresh destination or reuse the existing PCM and reference")
    pcm = array("h", [0]) * (RATE // 2)
    with tempfile.TemporaryDirectory() as temp:
        for i, case in enumerate(corpus["cases"]):
            if case.get("clip"):
                clip = spec.parent / case["clip"]
            else:
                clip = Path(temp) / f"{i}.aiff"
                subprocess.run(["say", "-v", case["voice"], "-r", str(case.get("rate", 165)),
                                "-o", str(clip), case["speech"]], check=True)
            speech = trim_silence(samples_from_file(clip))
            gain = 10 ** (case.get("gainDb", 0) / 20)
            case["startSample"] = len(pcm)
            pcm.extend(max(-32768, min(32767, round(x * gain))) for x in speech)
            case["endSample"] = len(pcm)
            pcm.extend([0] * round(RATE * case.get("pauseMs", 850) / 1000))
    pcm.extend([0] * RATE)
    if sys.byteorder == "big":
        pcm.byteswap()
    data = pcm.tobytes()
    corpus["audioSha256"] = hashlib.sha256(data).hexdigest()
    corpus["sampleRate"] = RATE
    corpus["fixtureHost"] = platform.platform()
    corpus["durationSeconds"] = len(pcm) / RATE
    target.write_bytes(data)
    reference.write_text(json.dumps(corpus, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{spec.stem}: {len(corpus['cases'])} utterances, {len(pcm) / RATE:.2f} s, {corpus['audioSha256']}")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spec", type=Path)
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    build(args.spec, args.out_dir)
