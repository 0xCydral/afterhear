"""Chunk planner shared by both ASR backends.

The file is tiled completely with contiguous chunks of at most 30 s. Each cut lands on the quietest 30 ms
frame between 12 s and 30 s after the previous cut, so a cut falls in a pause instead of inside a word.
Audio is never dropped: a VAD filter once deleted real speech and took a test from 14% to 45% WER. The only
chunks a backend skips are digital silence (peak below -55 dBFS, e.g. the recorder's padding while nothing
played), because models hallucinate "Gracias" over it. Those stay in the plan, flagged `silent`.

    uv run python -m afterhear.asr --selftest
"""
from typing import NamedTuple

import numpy as np

SAMPLE_RATE = 16000
MAX_S = 30.0          # longest chunk
MIN_S = 12.0          # earliest cut after the previous one
FRAME_S = 0.030
SILENT_DBFS = -55.0
MIN_TAIL_S = 1.0      # never leave a sliver as the last chunk


class Chunk(NamedTuple):
    start: int        # samples, inclusive
    end: int          # samples, exclusive
    silent: bool

    @property
    def start_ms(self) -> int:
        return round(self.start * 1000 / SAMPLE_RATE)

    @property
    def end_ms(self) -> int:
        return round(self.end * 1000 / SAMPLE_RATE)


def read_wav(path) -> np.ndarray:
    """float32 mono samples at 16 kHz; the pipeline's convert step already produced that format."""
    import soundfile as sf
    samples, sr = sf.read(str(path), dtype="float32", always_2d=True)
    if sr != SAMPLE_RATE:
        raise ValueError(f"{path}: expected {SAMPLE_RATE} Hz, got {sr}")
    return samples.mean(axis=1) if samples.shape[1] > 1 else samples[:, 0]


def is_silent(samples: np.ndarray) -> bool:
    return samples.size == 0 or float(np.abs(samples).max()) < 10 ** (SILENT_DBFS / 20)


def _quietest_cut(samples: np.ndarray, lo: int, hi: int) -> int:
    """Centre of the lowest-energy 30 ms frame that lies fully inside [lo, hi)."""
    frame = int(FRAME_S * SAMPLE_RATE)
    n = (hi - lo) // frame
    frames = samples[lo:lo + n * frame].reshape(n, frame)
    return lo + int(np.argmin(np.einsum("ij,ij->i", frames, frames))) * frame + frame // 2


def plan_chunks(samples: np.ndarray) -> list[Chunk]:
    total = len(samples)
    if total == 0:
        return []
    max_n, min_n, tail = int(MAX_S * SAMPLE_RATE), int(MIN_S * SAMPLE_RATE), int(MIN_TAIL_S * SAMPLE_RATE)
    cuts = [0]
    while total - cuts[-1] > max_n:
        pos = cuts[-1]
        cuts.append(_quietest_cut(samples, pos + min_n, min(pos + max_n, total - tail)))
    cuts.append(total)
    return [Chunk(a, b, is_silent(samples[a:b])) for a, b in zip(cuts, cuts[1:])]


def selftest() -> None:
    sr = SAMPLE_RATE
    rng = np.random.default_rng(0)
    loud = lambda secs: (rng.standard_normal(int(secs * sr)) * 0.1).astype(np.float32)

    # tiling: contiguous, covers everything, never above 30 s, never below 12 s except the last
    x = loud(100.0)
    plan = plan_chunks(x)
    assert plan[0].start == 0 and plan[-1].end == len(x)
    assert all(a.end == b.start for a, b in zip(plan, plan[1:])), "gap between chunks"
    assert all(c.end - c.start <= int(MAX_S * sr) for c in plan)
    assert all(c.end - c.start >= int(MIN_S * sr) for c in plan[:-1])
    assert not any(c.silent for c in plan)

    # cut at the quietest frame: a 30 ms hole on the frame grid (12 s + 266 frames = 19.98 s) beats the noise
    y = loud(45.0)
    hole = int(19.98 * sr)
    y[hole:hole + int(FRAME_S * sr)] = 0
    first = plan_chunks(y)[0]
    assert abs(first.end - (hole + int(FRAME_S * sr) // 2)) <= 1, first
    assert first.end_ms == round(first.end * 1000 / sr)

    # short files are one chunk; a file just over 30 s still leaves a tail of at least MIN_TAIL_S
    assert [(c.start, c.end) for c in plan_chunks(loud(10.0))] == [(0, 10 * sr)]
    z = plan_chunks(loud(30.2))
    assert len(z) == 2 and z[1].end - z[1].start >= int(MIN_TAIL_S * sr) and z[0].end - z[0].start <= 30 * sr
    assert plan_chunks(np.zeros(0, dtype=np.float32)) == []

    # silence: digital zero and -60 dBFS are skipped, -50 dBFS is not, and silent chunks stay in the plan
    assert is_silent(np.zeros(sr, dtype=np.float32))
    assert is_silent(np.full(sr, 10 ** (-60 / 20), dtype=np.float32))
    assert not is_silent(np.full(sr, 10 ** (-50 / 20), dtype=np.float32))
    mixed = np.concatenate([np.zeros(35 * sr, dtype=np.float32), loud(20.0)])
    flags = [c.silent for c in plan_chunks(mixed)]
    assert flags[0] and not flags[-1] and sum(c.end - c.start for c in plan_chunks(mixed)) == len(mixed), flags
    print("chunks selftest ok")
