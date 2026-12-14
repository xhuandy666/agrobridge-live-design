"""Prepare an external natural-speech challenge from a local OpenSLR 12 archive."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tarfile
import tempfile

from fixtures import build

# OpenSLR's published integrity identifier for LibriSpeech test-clean.tar.gz.
ARCHIVE_MD5 = "32fa31d27d2e1cad72775fee3f4849a9"


def prepare(archive_path, out_dir):
    spec = json.loads(Path(__file__).with_name("read-speech.json").read_text(encoding="utf-8"))
    selected = {entry["id"] for entry in spec["cases"]}
    if not all(re.fullmatch(r"\d+-\d+-\d+", key) for key in selected):
        raise ValueError("Invalid clip identifier")
    digest = hashlib.md5(usedforsecurity=False)
    with archive_path.open("rb") as source:
        for block in iter(lambda: source.read(128 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != ARCHIVE_MD5:
        raise ValueError("Use the official test-clean.tar.gz from OpenSLR 12")
    texts = {}
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        with tarfile.open(archive_path, "r|gz") as archive:
            for member in archive:
                if not member.isfile() or member.size > 8 * 1024 * 1024:
                    continue
                name = Path(member.name)
                if name.suffix == ".flac" and name.stem in selected:
                    (root / name.name).write_bytes(archive.extractfile(member).read())
                elif name.name.endswith(".trans.txt"):
                    for row in archive.extractfile(member).read().decode("utf-8").splitlines():
                        key, phrase = row.split(" ", 1)
                        if key in selected:
                            texts[key] = phrase
        for entry in spec["cases"]:
            entry.update(speech=texts[entry["id"]], clip=entry["id"] + ".flac", fields=[])
        sample = root / "human.json"
        sample.write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")
        build(sample, out_dir)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("out_dir", type=Path)
    args = parser.parse_args()
    prepare(args.archive, args.out_dir)
