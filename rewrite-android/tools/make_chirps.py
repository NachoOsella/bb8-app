#!/usr/bin/env python3
"""Generate this app's three original short UI sounds (mono PCM, stdlib only)."""
import math
from pathlib import Path
import struct
import wave

RATE = 16000
DEST = Path(__file__).resolve().parents[1] / "app/src/main/res/raw"
SOUNDS = {
    "survey_launch": [(0.064, 640, 892), (0.108, 990, 1140)],
    "survey_arrived": [(0.066, 790, 805), (0.070, 1020, 1000), (0.085, 1265, 1190)],
    "survey_stop": [(0.102, 420, 310)],
}

for name, notes in SOUNDS.items():
    frames = []
    for dur, begin, end in notes:
        n = round(dur * RATE)
        for i in range(n):
            t = i / RATE
            phase = 2 * math.pi * (begin * t + (end - begin) / (2 * dur) * t * t)
            window = math.sin(math.pi * i / n) ** 1.45
            tone = math.sin(phase) + 0.10 * math.sin(phase * 2.006) + 0.04 * math.sin(phase * 3.1)
            frames.append(int(4200 * window * tone))
        frames.extend([0] * round(0.010 * RATE))
    with wave.open(str(DEST / (name + ".wav")), "wb") as file:
        file.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        file.writeframes(struct.pack("<" + "h" * len(frames), *frames))
