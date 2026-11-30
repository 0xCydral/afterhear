"""ffmpeg helpers: the ASR input, the playback mix, durations. ffmpeg is expected on PATH.

Every helper shells out to ffmpeg/ffprobe and raises RuntimeError with ffmpeg's own stderr when it fails, so
the pipeline can put the real reason in meta.json instead of "exit code 1".

    python -m afterhear.audio --selftest
"""
import subprocess
import sys
from pathlib import Path

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)   # no console flash when the app runs windowless
NO_WINDOW_KW = {"creationflags": NO_WINDOW} if sys.platform == "win32" else {}


class Cancelled(Exception):
    """The `stop` event was set while a command ran; the command was killed."""


def _run(cmd: list[str], stop=None) -> str:
    """Run `cmd`; when `stop` (an Event) is set it is killed within ~0.25 s and Cancelled is raised."""
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                         errors="replace", **NO_WINDOW_KW)
    while True:
        try:
            out, err = p.communicate(timeout=0.25)
            break
        except subprocess.TimeoutExpired:
            if stop is not None and stop.is_set():
                p.kill()
                p.communicate()
                raise Cancelled(f"{cmd[0]} cancelled") from None
    if p.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed (exit {p.returncode}): {err.strip()}")
    return out


def _ffmpeg(*args: str, stop=None) -> None:
    """The output file is always the last argument; a killed run leaves it half written, so it is removed."""
    try:
        _run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", *args], stop)
    except Cancelled:
        Path(args[-1]).unlink(missing_ok=True)
        raise


def to_asr_wav(src: Path, dst: Path, stop=None) -> Path:
    """16 kHz mono s16 wav for the ASR. Only a highpass at 80 Hz: no lowpass, no loudness tricks
    (a 3 kHz lowpass once cost Spanish its sibilants)."""
    _ffmpeg("-i", str(src), "-af", "highpass=f=80", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(dst),
            stop=stop)
    return Path(dst)


def trim(src: Path, dst: Path, end_s: float, stop=None) -> Path:
    """Copy the first `end_s` seconds of `src` into `dst` without re-encoding (dst keeps src's extension)."""
    _ffmpeg("-i", str(src), "-t", f"{end_s:.3f}", "-c", "copy", str(dst), stop=stop)
    return Path(dst)


def mix_mp3(sources: list[Path], dst: Path, stop=None) -> Path:
    """recording.mp3 for playback: every existing source mixed, duration=longest."""
    present = [Path(s) for s in sources if Path(s).is_file()]
    if not present:
        raise RuntimeError(f"mix_mp3: none of the sources exist: {[str(s) for s in sources]}")
    args = [a for s in present for a in ("-i", str(s))]
    if len(present) > 1:
        args += ["-filter_complex", f"amix=inputs={len(present)}:duration=longest:normalize=0"]
    _ffmpeg(*args, "-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k", str(dst), stop=stop)
    return Path(dst)


def duration_ms(path: Path) -> int:
    """Container duration in whole milliseconds; 0 when the container reports none (N/A)."""
    out = _run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1", str(path)]).strip()
    try:
        return int(float(out) * 1000)
    except ValueError:
        return 0


def selftest() -> None:
    import tempfile
    import threading
    import time
    with tempfile.TemporaryDirectory() as tmp:
        t = Path(tmp)
        for name, secs in (("a3", 3), ("a2", 2)):
            _ffmpeg("-f", "lavfi", "-i", f"sine=f=440:d={secs}", str(t / f"{name}.wav"))
        assert abs(duration_ms(t / "a3.wav") - 3000) < 50

        wav = to_asr_wav(t / "a3.wav", t / "asr.wav")
        info = _run(["ffprobe", "-v", "error", "-show_entries", "stream=sample_rate,channels,codec_name",
                     "-of", "csv=p=0", str(wav)]).strip()
        assert info == "pcm_s16le,16000,1", info
        assert abs(duration_ms(wav) - 3000) < 50

        one = mix_mp3([t / "a2.wav"], t / "one.mp3")
        assert abs(duration_ms(one) - 2000) < 100
        both = mix_mp3([t / "a2.wav", t / "a3.wav"], t / "both.mp3")
        assert abs(duration_ms(both) - 3000) < 100, duration_ms(both)
        skipped = mix_mp3([t / "missing.webm", t / "a2.wav"], t / "skip.mp3")
        assert abs(duration_ms(skipped) - 2000) < 100

        try:
            mix_mp3([t / "missing.webm"], t / "none.mp3")
            raise AssertionError("mix_mp3 with no existing source must raise")
        except RuntimeError:
            pass
        cut = trim(t / "a3.wav", t / "cut.wav", 1.5)
        assert abs(duration_ms(cut) - 1500) < 100, duration_ms(cut)

        stop = threading.Event()
        threading.Timer(0.5, stop.set).start()
        began = time.monotonic()
        try:   # -re paces the source at real time, so this would run for 10 minutes
            _ffmpeg("-re", "-f", "lavfi", "-i", "sine=f=440:d=600", str(t / "long.wav"), stop=stop)
            raise AssertionError("a stopped ffmpeg must raise Cancelled")
        except Cancelled:
            pass
        assert time.monotonic() - began < 1.5, "the kill must come within ~1 s of stop"
        assert not (t / "long.wav").exists(), "a killed run's partial output is removed"
        assert _run(["ffprobe", "-version"], threading.Event()).startswith("ffprobe"), "an unset stop changes nothing"

        (t / "bad.webm").write_bytes(b"")
        try:
            to_asr_wav(t / "bad.webm", t / "bad.wav")
            raise AssertionError("to_asr_wav on an empty file must raise")
        except RuntimeError as e:
            assert "bad.webm" in str(e), e
    print("audio selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
