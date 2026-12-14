"""Generate a fresh labelled challenge for spelled identifiers, without a product dictionary."""
import argparse
import json
from pathlib import Path
import random
import string

DIGITS = "zero one two three four five six seven eight nine".split()
NAMES = ("stock number", "item code", "part number", "model number", "serial number", "reference code")
VOICES = ("Samantha", "Daniel", "Karen", "Moira", "Rishi", "Tessa")


def generate(seed, count):
    rng = random.Random(seed)
    cases = []
    for index in range(count):
        name = NAMES[index % len(NAMES)]
        letters = rng.choices(string.ascii_uppercase, k=rng.choice([2, 2, 3]))
        digits = rng.choices(string.digits, k=rng.choice([3, 4, 5]))
        code = "".join(letters + digits)
        speech = "The " + name + " is " + " ".join(letters + [DIGITS[int(n)] for n in digits]) + "."
        pattern = "(?<![a-zA-Z0-9])" + "[ .-]*".join(code) + "(?![a-zA-Z0-9])"
        cases.append({
            "id": f"serial-{index + 1:02d}", "voice": rng.choice(VOICES), "rate": rng.choice([145, 160, 175]),
            "speech": speech, "referenceCode": code, "checks": [["code", pattern]],
            "fields": [{"kind": "product", "value": pattern}],
        })
    return {"name": "random identifiers", "seed": seed, "cases": cases}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--count", type=int, default=18)
    args = parser.parse_args()
    if not 1 <= args.count <= 500:
        parser.error("Choose a count between 1 and 500")
    with args.output.open("x", encoding="utf-8") as out:
        json.dump(generate(args.seed, args.count), out, indent=2)
