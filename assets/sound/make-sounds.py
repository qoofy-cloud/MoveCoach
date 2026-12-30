"""Creates MoveCoach's sound effects from nothing: a wooden piece on a wooden board, no recordings used.

    python make-sounds.py        (plain Python, writes the .wav files next to this script)

A short, soft push sets a few wood tones ringing. They fade within about a tenth of a second and there is little
above 4 kHz, which is what separates a wooden "tock" from a metallic "clank".
"""
import array
import math
import pathlib
import random
import wave

RATE = 44100
# (pitch in Hz, time to fade away in ms, strength)
WOOD = [(182, 105, 0.16), (324, 98, 0.4), (553, 90, 0.72), (892, 78, 1.0), (1420, 58, 1.1), (2250, 38, 0.9), (3400, 20, 0.6)]
PIECES = [(640, 70, 0.4), (1080, 62, 0.85), (1760, 48, 1.1), (2700, 32, 0.95), (3900, 18, 0.55)]  # two pieces touching


def silence(ms):
    return [0.0] * int(RATE * ms / 1000)


def mix(out, sound, at_ms=0.0, gain=1.0):
    start = int(RATE * at_ms / 1000)
    out.extend([0.0] * (start + len(sound) - len(out)))
    for i, v in enumerate(sound):
        out[start + i] += v * gain
    return out


def tap(modes=WOOD, pitch=1.0, push_ms=0.36, grit=0.35, seed=1):
    """One contact. A longer push sounds softer, grit is the faint scrape of the surfaces."""
    rnd = random.Random(seed)
    n = int(RATE * 0.2)
    push = max(2, int(RATE * push_ms / 1000))
    drive = [math.sin(math.pi * i / push) if i < push else 0.0 for i in range(n)]
    low = 0.0
    for i in range(int(RATE * 0.006)):
        low += 0.35 * (rnd.uniform(-1, 1) - low)
        drive[i] += grit * low * math.exp(-i / (RATE * 0.0016))
    out = [0.0] * n
    for hz, fade_ms, strength in modes:
        turn = 2 * math.pi * hz * pitch / RATE
        r = 10 ** (-3 / (RATE * fade_ms / 1000))
        a, b, g = 2 * r * math.cos(turn), r * r, strength * math.sin(turn)
        y1 = y2 = 0.0
        for i in range(n):
            y = a * y1 - b * y2 + g * drive[i]
            out[i] += y
            y2, y1 = y1, y
    peak = max(map(abs, out))
    return [v / peak for v in out]


def note(hz, fade_ms):
    """A soft wooden mallet note (like a marimba) for the end of a game."""
    n = int(RATE * fade_ms * 1.1 / 1000)
    parts = [(1.0, 1.0, 1.0), (3.93, 0.28, 0.16), (9.2, 0.1, 0.03)]
    out = []
    for i in range(n):
        t = i / RATE
        rise = min(1.0, t / 0.003)
        out.append(rise * sum(g * math.sin(2 * math.pi * hz * m * t) * 10 ** (-3 * t / (fade_ms * f / 1000)) for m, f, g in parts))
    return out


def room(sound):
    """Faint early reflections, so it does not sound like it was made in a vacuum."""
    out = list(sound)
    low = 0.0
    dull = []
    for v in sound:
        low += 0.25 * (v - low)
        dull.append(low)
    for ms, gain in ((7.3, 0.13), (12.9, 0.09), (21.7, 0.05)):
        mix(out, dull, ms, gain)
    return out


def save(name, sound, peak):
    sound = room(sound)
    loud = max(map(abs, sound))
    sound = [v * peak / loud for v in sound]
    end = max(i for i, v in enumerate(sound) if abs(v) > 0.0006) + 1
    sound = sound[:end]
    fade = min(len(sound), int(RATE * 0.008))
    for i in range(fade):
        sound[-1 - i] *= i / fade
    path = pathlib.Path(__file__).with_name(f'{name}.wav')
    with wave.open(str(path), 'wb') as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(RATE)
        f.writeframes(array.array('h', (round(v * 32767) for v in sound)).tobytes())
    print(f'{path.name}: {len(sound) / RATE * 1000:.0f} ms, {path.stat().st_size / 1024:.0f} KB')


def melody(*notes):
    out = []
    for at, hz, fade, gain in notes:
        mix(out, note(hz, fade), at, gain)
    return out


# the piece lands, then its base settles very quietly
place = mix(mix([], tap()), tap(pitch=1.12, push_ms=0.6, seed=2), 19, 0.16)
save('move', place, 0.72)

# the pieces touch, then the capturing piece lands firmly
capture = mix(mix([], tap(PIECES, push_ms=0.26, grit=0.4, seed=3), 0, 0.85), tap(pitch=1.06, push_ms=0.3, seed=4), 38)
save('capture', capture, 0.86)

# king, then rook
save('castle', mix(mix([], place, 0, 0.85), tap(pitch=0.93, seed=5), 112), 0.74)

# a firmer, higher knock with a hint of a note
check = mix(mix([], tap(pitch=1.1, push_ms=0.3, seed=6)), tap(PIECES, pitch=0.86, push_ms=0.28, seed=7), 52, 0.7)
save('check', mix(check, note(698.5, 190), 52, 0.3), 0.82)

save('promote', mix(mix(list(place), note(587.3, 260), 70, 0.42), note(880.0, 340), 150, 0.42), 0.76)
save('win', melody((0, 392.0, 620, 0.8), (95, 493.9, 620, 0.8), (190, 587.3, 700, 0.85), (300, 784.0, 950, 1.0)), 0.6)
save('loss', melody((0, 392.0, 600, 0.9), (170, 329.6, 650, 0.9), (350, 261.6, 950, 1.0)), 0.58)
save('draw', melody((0, 440.0, 560, 0.9), (190, 440.0, 750, 1.0)), 0.55)
save('done', melody((0, 523.3, 420, 0.8), (110, 784.0, 620, 1.0)), 0.45)
