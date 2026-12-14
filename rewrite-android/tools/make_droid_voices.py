#!/usr/bin/env python3
"""Make three original BB-8-inspired UI voices. No samples, melodies or SDK assets."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import io
import math
from pathlib import Path
import random
import struct
import wave

RATE = 24_000
DEST = Path(__file__).resolve().parents[1] / "app/src/main/res/raw"


@dataclass(frozen=True)
class Glyph:
    start: float
    duration: float
    low_hz: float
    middle_hz: float
    end_hz: float
    color: float
    flutter_hz: float
    gain: float


# Each gesture has its own rhythm, vowel-like shape, and pitch contour.
VOICES: dict[str, tuple[Glyph, ...]] = {
    "droid_voice_hello": (
        Glyph(0.044, 0.083, 480, 640, 605, 0.89, 31, 0.82),
        Glyph(0.145, 0.184, 584, 965, 1090, 1.27, 24, 1.00),
        Glyph(0.359, 0.078, 836, 701, 660, 0.48, 33, 0.57),
    ),
    "droid_voice_curious": (
        Glyph(0.046, 0.146, 783, 496, 541, 1.55, 14, 0.78),
        Glyph(0.227, 0.065, 548, 639, 413, 1.23, 50, 0.62),
        Glyph(0.344, 0.224, 621, 579, 1147, 1.70, 19, 1.00),
    ),
    "droid_voice_happy": (
        Glyph(0.034, 0.059, 681, 871, 819, 1.52, 48, 0.79),
        Glyph(0.104, 0.064, 828, 1120, 1062, 1.68, 57, 0.85),
        Glyph(0.180, 0.093, 939, 1092, 1442, 1.56, 31, 1.00),
        Glyph(0.284, 0.124, 1171, 1379, 1090, 1.04, 27, 0.87),
        Glyph(0.454, 0.073, 780, 895, 770, 0.67, 39, 0.63),
    ),
}


def render(glyphs: tuple[Glyph, ...], seed: int) -> bytes:
    rng = random.Random(seed)
    dry = [0.0] * math.ceil((glyphs[-1].start + glyphs[-1].duration + 0.09) * RATE)
    for glyph in glyphs:
        start = round(glyph.start * RATE)
        n = round(glyph.duration * RATE)
        phase = 0.0
        flutter = rng.random() * math.tau
        previous_noise = 0.0
        for i in range(n):
            u = i / n
            t = i / RATE
            # Two connected sweeps with a pitch bend past the initial attack.
            pitch = (
                (1 - u) ** 2 * glyph.low_hz
                + 2 * u * (1 - u) * glyph.middle_hz
                + u * u * glyph.end_hz
            )
            pitch *= 1 + 0.023 * math.sin(math.tau * glyph.flutter_hz * t + flutter)
            phase += math.tau * pitch / RATE
            vowel = glyph.color * (0.76 + 0.38 * math.sin(math.pi * u) ** 2)
            carrier = math.sin(phase + vowel * math.sin(1.409 * phase))
            overtone = 0.26 * math.sin(2.007 * phase + 0.70 * math.sin(phase))
            glint = 0.14 * math.sin(3.82 * phase + 0.4 * math.sin(1.91 * phase))
            noise = rng.uniform(-1.0, 1.0)
            fizz = 0.062 * (noise - previous_noise) * (1 - u)
            previous_noise = noise
            tremolo = 0.83 + 0.17 * math.sin(math.tau * (glyph.flutter_hz + 9) * t + flutter)
            envelope = (math.sin(math.pi * u) ** 1.35) * (0.95 - 0.15 * u)
            dry[start + i] += (carrier + overtone + glint + fizz) * tremolo * envelope * glyph.gain
    # Very quiet two-tap impression of a little resonating shell, not a reverb tail.
    mix = dry.copy()
    for delay, reflection in ((0.021, 0.13), (0.039, -0.064)):
        tap = round(delay * RATE)
        for i in range(tap, len(mix)):
            mix[i] += reflection * dry[i - tap]
    peak = max(map(abs, mix))
    frames = [round(sample * (0.38 * 32767 / peak)) for sample in mix]
    encoded = io.BytesIO()
    with wave.open(encoded, "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        wav.writeframes(struct.pack(f"<{len(frames)}h", *frames))
    return encoded.getvalue()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="verify the packaged WAV files")
    args = parser.parse_args()
    for i, (name, glyphs) in enumerate(VOICES.items()):
        data = render(glyphs, 281208 + i)
        path = DEST / f"{name}.wav"
        if args.check:
            if not path.exists() or path.read_bytes() != data:
                raise SystemExit(f"{name} needs regeneration")
        else:
            path.write_bytes(data)
        print(f"{name}: {len(data):,} bytes, {(len(data) - 44) / (2 * RATE):.3f} s")


if __name__ == "__main__":
    main()
