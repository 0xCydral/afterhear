"""Record the microphone and the system audio as two separate, time-aligned tracks: mic.webm and
screen.webm (opus), in a new recording folder. On Windows the system track is a WASAPI loopback of the
output device; on Linux the mic is a PipeWire/Pulse source and the system track is the default sink's
.monitor source, each read with parec and fed through the same writer.

Why the alignment code exists: WASAPI loopback delivers no packets while nothing is playing, so a naive
system track comes out shorter than the mic track and every later timestamp drifts. Two defences:
  1. while recording on Windows, a silent output stream on the same output device keeps the loopback flowing;
  2. each writer thread pads its track with zeros whenever it falls more than SLACK_S behind the wall
     clock, and pads both tracks to the same wall-clock end on stop (see silence_frames). Pulse sources
     can suspend the same way, so the padding carries the Linux tracks too.

Why the mic is chosen at start and not trusted: the Windows default input can be a device that opens fine
and never delivers a callback. start() builds a candidate list (settings mic_device, mic_fallback, then the
Windows default; never a Bluetooth hands-free mic unless a setting names it), starts each against the shared
t0 and keeps the first one that delivers audio within MIC_FIRST_AUDIO_S. A late-starting mic stays aligned
because its writer pads from t0. If none delivers, the recording goes on without a mic (meta.recorder.mic_error).

Audio callbacks only queue bytes. One writer thread per track drains its queue into an ffmpeg process that
encodes opus into the .webm. meta.json is written through afterhear.recording.

    python -m afterhear.recorder --selftest
"""
import json
import logging
import math
import queue
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

if sys.platform == "win32":
    import pyaudiowpatch as pyaudio
else:
    pyaudio = None   # Linux records through parec/PipeWire instead of WASAPI

from afterhear import audio, config, recording

log = logging.getLogger("afterhear.recorder")

SLACK_S = 0.2           # a track may lag the wall clock this much before zeros are written
PAD_POLL_S = 0.1        # the writer wakes at least this often to check the clock
FFMPEG_WAIT_S = 30      # how long stop() waits for each ffmpeg to flush
MIN_FILE_BYTES = 1024   # a track file at or below this size is treated as empty
LOOPBACK_SUFFIX = " [Loopback]"
MIC_FIRST_AUDIO_S = 1.5  # a mic that sends no callback in this long after start is dead; the next candidate is tried
CLOSE_WAIT_S = 2        # stop_stream/close can hang on a device that never delivered; give up on it after this
# Bluetooth call modes: opening one switches the headset from music quality to a narrowband call profile.
HANDS_FREE_MARKERS = ("hands-free", "handsfree", "headset", "auricular", "auriculares", "manos libres")
PULSE_RATE = 48000      # Linux tracks ask parec for this rate; the Pulse server resamples to it
PULSE_CHANNELS = 2


# ---- pure logic -------------------------------------------------------------------------------------

def silence_frames(written: int, elapsed_s: float, rate: int, slack_s: float = SLACK_S) -> int:
    """Frames of zeros that bring a track holding `written` frames up to wall-clock `elapsed_s`.
    0 while the track is within slack_s of the wall clock; pass slack_s=0 for the final pad."""
    behind = elapsed_s * rate - written
    return round(behind) if behind > slack_s * rate else 0


def rms_level(data: bytes) -> float:
    """0..1 meter value for an s16 buffer: RMS in dBFS mapped from -60..0 dB, so speech sits mid-scale."""
    samples = np.frombuffer(data, dtype=np.int16)
    if samples.size == 0:
        return 0.0
    rms = math.sqrt(float(np.mean(samples.astype(np.float64) ** 2))) / 32768
    if rms <= 0:
        return 0.0
    return min(1.0, max(0.0, (20 * math.log10(rms) + 60) / 60))


def split_devices(devices: list[dict], default_input: int, default_loopback: int | None) -> dict:
    """WASAPI device dicts -> list_devices() shape. Loopback devices are the 'outputs'."""
    def entry(d: dict, default: int | None) -> dict:
        name = d["name"].removesuffix(LOOPBACK_SUFFIX)
        return {"index": d["index"], "name": name, "default": d["index"] == default}
    inputs = [entry(d, default_input) for d in devices if d["maxInputChannels"] > 0 and not d.get("isLoopbackDevice")]
    outputs = [entry(d, default_loopback) for d in devices if d.get("isLoopbackDevice")]
    return {"inputs": inputs, "outputs": outputs}


def _bare(name: str) -> str:
    return name.lower().removesuffix(LOOPBACK_SUFFIX.lower())


def pick_device(candidates: list[dict], want, default_index: int | None) -> dict:
    """The device dict for a settings value: None (or "") = the default, int = device index, str = name:
    case-insensitive exact match first, then case-insensitive substring (a trailing ' [Loopback]' is ignored
    on both sides). A candidate's pulse_name, when it has one, matches after its display name, so a Linux
    node name works too. Raises LookupError when nothing matches."""
    if want is None or want == "":
        found = [d for d in candidates if d["index"] == default_index]
    elif isinstance(want, int):
        found = [d for d in candidates if d["index"] == want]
    else:
        key = _bare(want)
        found = ([d for d in candidates if _bare(d["name"]) == key]
                 or [d for d in candidates if key in _bare(d["name"])]
                 or [d for d in candidates if key in str(d.get("pulse_name") or "").lower()])
    if not found:
        raise LookupError(f"no audio device matches {want!r}")
    return found[0]


def is_hands_free(device: dict) -> bool:
    """A Bluetooth call mic. Windows names it (a marker word); on Linux every Bluetooth input node is
    bluez_input.*, whatever the headset is called, because a Bluetooth mic only exists in the call profile."""
    pulse = str(device.get("pulse_name") or "").lower()
    return pulse.startswith(("bluez_input", "bluez_source")) or any(
        marker in device["name"].lower() for marker in HANDS_FREE_MARKERS)


def mic_candidates(inputs: list[dict], mic_device, mic_fallback, default_index: int | None) -> list[dict]:
    """The input devices to try, in order: mic_device, mic_fallback, then the Windows default input.
    Absent devices are skipped and each device appears once. A None/"" setting means the Windows default
    at that position. A hands-free (Bluetooth call) mic is only ever included when a setting names it, and
    a name that matches both a hands-free mic and another device picks the other one."""
    default = next((d for d in inputs if d["index"] == default_index), None)
    plain = [d for d in inputs if not is_hands_free(d)]
    out: list[dict] = []
    for want in (mic_device, mic_fallback, None):
        if want is None or want == "":
            found = default if default is not None and not is_hands_free(default) else None
        else:
            found = None
            for pool in (plain, inputs):
                try:
                    found = pick_device(pool, want, default_index)
                    break
                except LookupError:
                    pass
        if found is not None and all(found["index"] != d["index"] for d in out):
            out.append(found)
    return out


def render_twin(devices: list[dict], loopback: dict) -> dict:
    """The output (render) device a loopback device taps, found by name."""
    name = loopback["name"].removesuffix(LOOPBACK_SUFFIX)
    for d in devices:
        if d["maxOutputChannels"] > 0 and not d.get("isLoopbackDevice") and d["name"] == name:
            return d
    raise LookupError(f"no output device named {name!r}")


def iso_utc_ms(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def track_usable(path: Path) -> bool:
    """True only for a file that exists, is over MIN_FILE_BYTES and has a positive duration."""
    try:
        return path.is_file() and path.stat().st_size > MIN_FILE_BYTES and audio.duration_ms(path) > 0
    except (OSError, RuntimeError):
        return False


def write_final_meta(folder: Path, duration_ms: int, dead: tuple[str, ...] = ()) -> dict:
    """meta.json after stop: hasMic/hasScreen come from the files on disk, never from what was intended.
    A track in `dead` ("mic" / "screen") got no audio from its device, only padding, so it counts as absent."""
    return recording.update_meta(folder, {
        "duration": duration_ms,
        "hasMic": "mic" not in dead and track_usable(folder / "mic.webm"),
        "hasScreen": "screen" not in dead and track_usable(folder / "screen.webm"),
        "isPostProcessed": False,
        "recorder": {"dead_tracks": list(dead)},
    })


# ---- Pulse devices (Linux) --------------------------------------------------------------------------

def pulse_inputs(sources: list[dict]) -> list[dict]:
    """pactl source dicts -> candidate mics: every source that is not a sink monitor. The display name is
    the pactl description ("USB Microphone Analog Stereo"), so a setting written on another system such as
    "USB Microphone" still matches by substring; pulse_name keeps the node name parec records from."""
    return [{"index": int(s["index"]), "name": s.get("description") or s["name"], "pulse_name": s["name"],
             "defaultSampleRate": PULSE_RATE, "maxInputChannels": PULSE_CHANNELS}
            for s in sources if not str(s.get("name", "")).endswith(".monitor")]


def pulse_monitors(sinks: list[dict]) -> list[dict]:
    """pactl sink dicts -> system-track candidates: each sink's monitor source, named after the sink."""
    return [{"index": int(s["index"]), "name": s.get("description") or s["name"],
             "pulse_name": s.get("monitor_source") or f"{s['name']}.monitor",
             "defaultSampleRate": PULSE_RATE, "maxInputChannels": PULSE_CHANNELS}
            for s in sinks]


def pulse_device_list(sources: list[dict], sinks: list[dict], default_source: str, default_sink: str) -> dict:
    """list_devices() shape from pactl data: mics under inputs, speakers under outputs."""
    inputs = [{"index": d["index"], "name": d["name"], "default": d["pulse_name"] == default_source}
              for d in pulse_inputs(sources)]
    outputs = [{"index": int(s["index"]), "name": s.get("description") or s["name"],
                "default": s["name"] == default_sink} for s in sinks]
    return {"inputs": inputs, "outputs": outputs}


def _pactl_json(kind: str) -> list[dict]:
    r = subprocess.run(["pactl", "-f", "json", "list", kind], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=10)
    if r.returncode != 0:
        raise RuntimeError(f"pactl list {kind} failed (exit {r.returncode}): {r.stderr.strip()}")
    return json.loads(r.stdout)


def _pactl_default(what: str) -> str:
    r = subprocess.run(["pactl", f"get-default-{what}"], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=10)
    if r.returncode != 0:
        raise RuntimeError(f"pactl get-default-{what} failed (exit {r.returncode}): {r.stderr.strip()}")
    return r.stdout.strip()


def _pulse_state() -> tuple[list[dict], list[dict], list[dict], str, str]:
    """(mic candidates, monitor candidates, sinks as from pactl, default source name, default sink name)."""
    sources, sinks = _pactl_json("sources"), _pactl_json("sinks")
    return pulse_inputs(sources), pulse_monitors(sinks), sinks, _pactl_default("source"), _pactl_default("sink")


def _default_index(candidates: list[dict], pulse_name: str) -> int | None:
    return next((d["index"] for d in candidates if d.get("pulse_name") == pulse_name), None)


# ---- devices ----------------------------------------------------------------------------------------

def _wasapi_devices(p) -> tuple[dict, list[dict]]:
    api = p.get_host_api_info_by_type(pyaudio.paWASAPI)
    devices = [p.get_device_info_by_index(i) for i in range(p.get_device_count())]
    return api, [d for d in devices if d["hostApi"] == api["index"]]


def _default_loopback_index(p) -> int | None:
    try:
        return p.get_default_wasapi_loopback()["index"]
    except (LookupError, OSError):
        return None


def list_devices() -> dict:
    """{"inputs": [{"index", "name", "default"}], "outputs": [{"index", "name", "default"}]}. WASAPI on
    Windows; PipeWire/Pulse sources and sinks (through pactl) on Linux."""
    if sys.platform != "win32":
        sources, sinks = _pactl_json("sources"), _pactl_json("sinks")
        return pulse_device_list(sources, sinks, _pactl_default("source"), _pactl_default("sink"))
    p = pyaudio.PyAudio()
    try:
        api, devices = _wasapi_devices(p)
        return split_devices(devices, api["defaultInputDevice"], _default_loopback_index(p))
    finally:
        p.terminate()


# ---- one track --------------------------------------------------------------------------------------

class _TrackBase:
    """One audio source feeding one ffmpeg process through a queue and a writer thread. The writer is
    platform-neutral: subclasses only start and stop whatever fills the queue (a WASAPI stream on
    Windows, a parec process on Linux)."""

    def __init__(self, name: str, rate: int, channels: int, path: Path, bitrate: str):
        self.name = name.removesuffix(LOOPBACK_SUFFIX)
        self.rate = int(rate)
        self.channels = int(channels)
        self.path = path
        self.frame_bytes = self.channels * 2
        self.queue: queue.Queue = queue.Queue()
        self.frames_written = 0
        self.padded_frames = 0              # zeros added by wall-clock padding (a live source keeps it near 0)
        self.failed = False
        self.got_audio = threading.Event()  # set by the first audio buffer
        self._level = (0.0, 0.0)            # (value, monotonic time of the buffer)
        self._end: float | None = None
        self.t0 = 0.0
        self.proc = subprocess.Popen(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", str(self.rate),
             "-ac", str(self.channels), "-i", "pipe:0", "-ac", "1", "-c:a", "libopus", "-b:a", bitrate,
             str(path)],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            **audio.NO_WINDOW_KW)
        self.thread = threading.Thread(target=self._drain, name=f"afterhear-{path.stem}", daemon=True)

    def _start_input(self) -> None:
        raise NotImplementedError

    def _stop_input(self) -> None:
        raise NotImplementedError

    def begin(self, t0: float) -> None:
        self.t0 = t0
        self.thread.start()
        self._start_input()

    def level(self) -> float:
        value, at = self._level
        return value if time.monotonic() - at < 0.5 else 0.0

    def _write(self, data: bytes) -> None:
        if self.failed:
            return
        try:
            self.proc.stdin.write(data)
            self.frames_written += len(data) // self.frame_bytes
        except OSError as e:
            self.failed = True
            log.warning("%s: ffmpeg stopped accepting audio: %s", self.path.name, e)

    def _pad(self, elapsed_s: float, slack_s: float = SLACK_S) -> None:
        n = silence_frames(self.frames_written, elapsed_s, self.rate, slack_s)
        if n:
            self.padded_frames += n
            self._write(bytes(n * self.frame_bytes))

    def _drain(self) -> None:
        while True:
            try:
                arrived, data = self.queue.get(timeout=PAD_POLL_S)
            except queue.Empty:
                if self._end is not None:
                    break
                self._pad(time.monotonic() - self.t0)
                continue
            # the buffer ends at its arrival time, so it should start one buffer-length earlier
            self._pad(arrived - self.t0 - len(data) / self.frame_bytes / self.rate)
            self._write(data)
            self._level = (rms_level(data), arrived)
        self._pad(self._end - self.t0, slack_s=0)
        try:
            self.proc.stdin.close()
        except OSError:
            pass

    def close_stream(self) -> None:
        self._stop_input()

    def finish(self, end: float) -> None:
        """Pad to the wall-clock `end` (monotonic), close ffmpeg's stdin and wait for the file."""
        self._end = end
        self.thread.join(FFMPEG_WAIT_S)
        try:
            self.proc.wait(FFMPEG_WAIT_S)
        except subprocess.TimeoutExpired:
            log.warning("%s: ffmpeg did not exit in %s s, killing it", self.path.name, FFMPEG_WAIT_S)
            self.proc.kill()
            self.proc.wait()
        log.info("%s: %.2f s recorded, %.2f s of it zero padding", self.path.name,
                 self.frames_written / self.rate, self.padded_frames / self.rate)
        if self.frames_written and self.padded_frames >= self.frames_written:
            log.warning("%s: the device %r delivered no audio at all, the track is all zero padding",
                        self.path.name, self.name)
        err = self.proc.stderr.read().decode("utf-8", "replace").strip()
        self.proc.stderr.close()
        if self.proc.returncode != 0 or err:
            log.warning("%s: ffmpeg exit %s: %s", self.path.name, self.proc.returncode, err)

    def abort(self) -> None:
        """Kill ffmpeg and end the writer thread without finishing the file."""
        self.failed = True                  # the writer must not log a write error into the pipe we are killing
        self.proc.kill()
        self.proc.wait()
        self._end = time.monotonic()
        if self.thread.is_alive():
            self.thread.join(2)
        for pipe in (self.proc.stdin, self.proc.stderr):
            try:
                pipe.close()
            except OSError:
                pass


class _Track(_TrackBase):
    """A WASAPI input stream (Windows): mic or loopback, fed by PyAudio callbacks."""

    def __init__(self, p, info: dict, path: Path, bitrate: str):
        super().__init__(info["name"], int(info["defaultSampleRate"]), int(info["maxInputChannels"]), path, bitrate)
        try:
            self.stream = p.open(format=pyaudio.paInt16, channels=self.channels, rate=self.rate, input=True,
                                 input_device_index=info["index"], frames_per_buffer=self.rate // 20,
                                 stream_callback=self._on_audio, start=False)
        except Exception:
            self.abort()
            raise

    def _on_audio(self, in_data, frame_count, time_info, status):
        self.queue.put((time.monotonic(), in_data))
        self.got_audio.set()
        return (None, pyaudio.paContinue)

    def _start_input(self) -> None:
        self.stream.start_stream()

    def _stop_input(self) -> None:
        """Stop and close the stream on a daemon thread: a device that never delivered can hang here."""
        def close():
            try:
                self.stream.stop_stream()
                self.stream.close()
            except Exception as e:
                log.warning("%s: closing the stream failed: %s", self.path.name, e)
        closer = threading.Thread(target=close, name=f"afterhear-close-{self.path.stem}", daemon=True)
        closer.start()
        closer.join(CLOSE_WAIT_S)
        if closer.is_alive():
            log.warning("%s: closing the stream of %r did not return in %s s, leaving it", self.path.name,
                        self.name, CLOSE_WAIT_S)


class _PulseTrack(_TrackBase):
    """A PipeWire/Pulse source (Linux) read by parec as raw s16le: a mic source for the mic track, a
    sink's .monitor source for the system track. A reader thread fills the queue, so levels, the 1.5 s
    first-audio check and the wall-clock padding behave as they do under WASAPI."""

    def __init__(self, info: dict, path: Path, bitrate: str):
        super().__init__(info["name"], PULSE_RATE, PULSE_CHANNELS, path, bitrate)
        self.pulse_name = info["pulse_name"]
        self._parec = None
        self._reader: threading.Thread | None = None

    def _start_input(self) -> None:
        parec = shutil.which("parec")
        if parec is None:
            raise RuntimeError("parec not found: install pulseaudio-utils (or pipewire-pulse tools)")
        self._parec = subprocess.Popen(
            [parec, "--raw", "--format=s16le", f"--rate={self.rate}", f"--channels={self.channels}",
             "--latency-msec=50", f"--device={self.pulse_name}", "--client-name=Afterhear"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
        self._reader = threading.Thread(target=self._read, name=f"afterhear-read-{self.path.stem}", daemon=True)
        self._reader.start()

    def _read(self) -> None:
        chunk = self.rate // 20 * self.frame_bytes   # 50 ms of audio per queue entry, like the WASAPI callback
        read = getattr(self._parec.stdout, "read1", self._parec.stdout.read)
        while True:
            try:
                data = read(chunk)
            except OSError:
                break
            if not data:
                break
            self.queue.put((time.monotonic(), data))
            self.got_audio.set()

    def _stop_input(self) -> None:
        if self._parec is None:
            return
        self._parec.terminate()
        try:
            self._parec.wait(CLOSE_WAIT_S)
        except subprocess.TimeoutExpired:
            self._parec.kill()
            self._parec.wait()
        if self._reader is not None:
            self._reader.join(CLOSE_WAIT_S)
        self._parec = None

    def abort(self) -> None:
        self._stop_input()
        super().abort()


def _make_track(session, info: dict, path: Path, bitrate: str):
    """The track class a candidate dict asks for: a pulse_name means Linux, anything else is WASAPI."""
    if info.get("pulse_name"):
        return _PulseTrack(info, path, bitrate)
    return _Track(session.pa, info, path, bitrate)


def _open_silence(p, devices: list[dict], loopback: dict):
    """Output stream of zeros on the render device behind `loopback`; None (with a warning) if it fails."""
    try:
        out = render_twin(devices, loopback)
        channels = int(out["maxOutputChannels"])
        return p.open(format=pyaudio.paInt16, channels=channels, rate=int(out["defaultSampleRate"]), output=True,
                      output_device_index=out["index"], start=False,
                      stream_callback=lambda _in, frames, _t, _s: (bytes(frames * channels * 2), pyaudio.paContinue))
    except Exception as e:
        log.warning("silent keep-alive output stream unavailable, relying on wall-clock padding only: %s", e)
        return None


# ---- the recorder -----------------------------------------------------------------------------------

@dataclass
class _Session:
    folder: Path
    t0: float
    started: datetime
    pa: object
    tracks: dict[str, _Track] = field(default_factory=dict)    # "mic" / "screen"
    silence: object = None


class Recorder:
    def __init__(self, settings: dict):
        self.settings = settings
        self._lock = threading.Lock()       # serialises start/stop; state() reads one _Session reference
        self._session: _Session | None = None

    def start(self) -> Path:
        """Create the folder, start both tracks, write meta.json {started, hasMic, hasScreen}. Returns it."""
        with self._lock:
            if self._session is not None:
                raise RuntimeError("already recording")
            self._session = self._start()
            return self._session.folder

    def _start(self) -> _Session:
        return self._start_wasapi() if sys.platform == "win32" else self._start_pulse()

    @staticmethod
    def _write_start_meta(session: _Session, mic_error: str | None) -> None:
        recording.update_meta(session.folder, {
            "started": iso_utc_ms(session.started),
            "hasMic": "mic" in session.tracks,
            "hasScreen": "screen" in session.tracks,
            "recorder": {
                "mic_device": session.tracks["mic"].name if "mic" in session.tracks else None,
                "mic_rate": session.tracks["mic"].rate if "mic" in session.tracks else None,
                "screen_device": session.tracks["screen"].name if "screen" in session.tracks else None,
                "screen_rate": session.tracks["screen"].rate if "screen" in session.tracks else None,
                **({"mic_error": mic_error} if mic_error else {}),
            },
        })

    def _start_wasapi(self) -> _Session:
        cfg = self.settings["recorder"]
        folder = recording.new_folder(config.recordings_dir(self.settings), datetime.now())
        started = datetime.now(timezone.utc)
        p = pyaudio.PyAudio()
        session = _Session(folder, 0.0, started, p)
        mic_error = None
        try:
            api, devices = _wasapi_devices(p)
            if cfg["record_system"]:
                loopbacks = [d for d in devices if d.get("isLoopbackDevice")]
                loop = self._device(loopbacks, cfg["output_device"], _default_loopback_index(p))
                self._open(session, "screen", "screen.webm", loop)
                if "screen" in session.tracks:
                    session.silence = _open_silence(p, devices, loop)
            self._begin(session)                # the system track starts first and never waits on the mic
            if cfg["record_mic"]:
                inputs = [d for d in devices if d["maxInputChannels"] > 0 and not d.get("isLoopbackDevice")]
                mic_error = self._start_mic(session, mic_candidates(
                    inputs, cfg["mic_device"], cfg.get("mic_fallback"), api["defaultInputDevice"]))
            if not session.tracks:
                raise RuntimeError("no audio track could be started" + (f" ({mic_error})" if mic_error else ""))
        except Exception:
            self._discard(session)
            raise
        self._write_start_meta(session, mic_error)
        return session

    def _start_pulse(self) -> _Session:
        cfg = self.settings["recorder"]
        folder = recording.new_folder(config.recordings_dir(self.settings), datetime.now())
        started = datetime.now(timezone.utc)
        session = _Session(folder, 0.0, started, None)   # no PyAudio on Linux; parec is the input
        mic_error = None
        try:
            inputs, monitors, sinks, default_source, default_sink = _pulse_state()
            if cfg["record_system"]:
                default_monitor = next(
                    (s.get("monitor_source") or f"{default_sink}.monitor" for s in sinks
                     if s["name"] == default_sink), f"{default_sink}.monitor")
                monitor = self._device(monitors, cfg["output_device"], _default_index(monitors, default_monitor))
                self._open(session, "screen", "screen.webm", monitor)
            self._begin(session)                # the system track starts first and never waits on the mic
            if cfg["record_mic"]:
                mic_error = self._start_mic(session, mic_candidates(
                    inputs, cfg["mic_device"], cfg.get("mic_fallback"), _default_index(inputs, default_source)))
            if not session.tracks:
                raise RuntimeError("no audio track could be started" + (f" ({mic_error})" if mic_error else ""))
        except Exception:
            self._discard(session)
            raise
        self._write_start_meta(session, mic_error)
        return session

    @staticmethod
    def _device(candidates: list[dict], want, default_index: int | None) -> dict | None:
        try:
            return pick_device(candidates, want, default_index)
        except LookupError as e:
            if want is None:
                log.warning("%s", e)
                return None
            log.warning("%s; falling back to the default device", e)
            try:
                return pick_device(candidates, None, default_index)
            except LookupError:
                return None

    def _open(self, session: _Session, key: str, filename: str, info: dict | None) -> None:
        if info is None:
            log.warning("%s: no device available, track skipped", key)
            return
        try:
            session.tracks[key] = _make_track(session, info, session.folder / filename,
                                              self.settings["recorder"]["bitrate"])
        except Exception as e:
            log.warning("%s: could not open %r, track skipped: %s", key, info["name"], e)

    def _begin(self, session: _Session) -> None:
        """Fix the session's wall-clock origin t0 and start the opened tracks against it. A track whose stream
        will not start is dropped."""
        session.t0 = time.monotonic()
        for key, track in list(session.tracks.items()):
            try:
                track.begin(session.t0)
            except Exception as e:
                log.warning("%s: stream failed to start, track dropped: %s", key, e)
                track.abort()
                del session.tracks[key]
        if session.silence is not None:
            try:
                session.silence.start_stream()
            except Exception as e:
                log.warning("silent keep-alive stream failed to start: %s", e)
                session.silence = None

    def _start_mic(self, session: _Session, candidates: list[dict]) -> str | None:
        """Try each candidate against the session's t0 until one delivers a first callback within
        MIC_FIRST_AUDIO_S. The track's writer pads from t0, so a late start stays aligned with the system track.
        A candidate that fails is torn down and its partial file removed. Returns None on success, otherwise
        the mic_error text (the session then records without a mic)."""
        names = [d["name"] for d in candidates]
        log.info("mic candidates: %s", ", ".join(names) or "none")
        for i, info in enumerate(candidates):
            path = session.folder / "mic.webm"
            track = None
            try:
                track = _make_track(session, info, path, self.settings["recorder"]["bitrate"])
                track.begin(session.t0)
                if track.got_audio.wait(MIC_FIRST_AUDIO_S):
                    session.tracks["mic"] = track
                    log.info("mic: recording from %r", track.name)
                    return None
                nxt = f"trying {names[i + 1]}" if i + 1 < len(names) else "no more candidates"
                log.warning("%s delivered no audio in %s s, %s", track.name, MIC_FIRST_AUDIO_S, nxt)
            except Exception as e:
                log.warning("mic: could not start %r: %s", info["name"], e)
            if track is not None:
                track.close_stream()
                track.abort()
            path.unlink(missing_ok=True)
        return "no input delivered audio: tried " + ", ".join(names) if names else "no microphone found"

    @staticmethod
    def _discard(session: _Session) -> None:
        for track in session.tracks.values():
            track.close_stream()
            track.abort()
        if session.silence is not None:
            session.silence.close()
        if session.pa is not None:
            session.pa.terminate()
        shutil.rmtree(session.folder, ignore_errors=True)

    def stop(self) -> Path:
        """Finalise both files and meta.json {duration, hasMic, hasScreen, isPostProcessed: false}."""
        with self._lock:
            session, self._session = self._session, None
            if session is None:
                raise RuntimeError("not recording")
            end = time.monotonic()
            for track in session.tracks.values():
                track.close_stream()
            if session.silence is not None:
                try:
                    session.silence.stop_stream()
                    session.silence.close()
                except Exception as e:
                    log.warning("closing the keep-alive stream failed: %s", e)
            if session.pa is not None:
                session.pa.terminate()
            for track in session.tracks.values():
                track.finish(end)
            dead = tuple(k for k, t in session.tracks.items() if t.frames_written and t.padded_frames >= t.frames_written)
            write_final_meta(session.folder, round((end - session.t0) * 1000), dead)
            return session.folder

    def state(self) -> dict:
        """{"recording": bool, "folder": str | None, "elapsed_ms": int, "levels": {"mic": 0..1, "screen": 0..1}}"""
        s = self._session
        if s is None:
            return {"recording": False, "folder": None, "elapsed_ms": 0, "levels": {"mic": 0.0, "screen": 0.0}}
        levels = {key: (s.tracks[key].level() if key in s.tracks else 0.0) for key in ("mic", "screen")}
        return {"recording": True, "folder": str(s.folder), "elapsed_ms": round((time.monotonic() - s.t0) * 1000),
                "levels": levels}


# ---- selftest ---------------------------------------------------------------------------------------

def _sine_webm(path: Path, seconds: int) -> None:
    audio._ffmpeg("-f", "lavfi", "-i", f"sine=f=440:d={seconds}", "-ac", "1", "-c:a", "libopus", "-b:a", "64k",
                  str(path))


def _selftest_pure() -> None:
    assert silence_frames(0, 1.0, 1000) == 1000                  # nothing written after 1 s
    assert silence_frames(900, 1.0, 1000) == 0                   # 100 ms behind: inside the 200 ms slack
    assert silence_frames(800, 1.0, 1000) == 0                   # exactly the slack is not enough
    assert silence_frames(799, 1.0, 1000) == 201                 # past it: catch up to the clock
    assert silence_frames(1200, 1.0, 1000) == 0                  # ahead of the clock never pads
    assert silence_frames(990, 1.0, 1000, slack_s=0) == 10       # final pad has no slack
    assert silence_frames(1000, 1.0, 1000, slack_s=0) == 0
    assert silence_frames(44100 * 3, 5.0, 44100, slack_s=0) == 44100 * 2

    assert rms_level(b"") == 0.0 and rms_level(bytes(2000)) == 0.0
    tenth = np.full(1000, 3277, dtype=np.int16).tobytes()        # 0.1 of full scale = -20 dBFS
    assert abs(rms_level(tenth) - 40 / 60) < 0.01, rms_level(tenth)
    assert rms_level(np.full(1000, 32767, dtype=np.int16).tobytes()) > 0.99
    assert rms_level(np.full(1000, 20, dtype=np.int16).tobytes()) == 0.0   # below -60 dBFS

    fake = [
        {"index": 1, "name": "Mic A", "maxInputChannels": 2, "maxOutputChannels": 0, "isLoopbackDevice": False},
        {"index": 2, "name": "Mic B", "maxInputChannels": 1, "maxOutputChannels": 0, "isLoopbackDevice": False},
        {"index": 3, "name": "Speakers", "maxInputChannels": 0, "maxOutputChannels": 2, "isLoopbackDevice": False},
        {"index": 4, "name": "Headset", "maxInputChannels": 0, "maxOutputChannels": 2, "isLoopbackDevice": False},
        {"index": 5, "name": "Speakers [Loopback]", "maxInputChannels": 2, "maxOutputChannels": 0, "isLoopbackDevice": True},
        {"index": 6, "name": "Headset [Loopback]", "maxInputChannels": 2, "maxOutputChannels": 0, "isLoopbackDevice": True},
    ]
    got = split_devices(fake, default_input=2, default_loopback=6)
    assert got["inputs"] == [{"index": 1, "name": "Mic A", "default": False},
                             {"index": 2, "name": "Mic B", "default": True}], got
    assert got["outputs"] == [{"index": 5, "name": "Speakers", "default": False},
                              {"index": 6, "name": "Headset", "default": True}], got
    assert split_devices(fake, 2, None)["outputs"][1]["default"] is False

    loops = [d for d in fake if d["isLoopbackDevice"]]
    assert pick_device(loops, None, 6)["index"] == 6
    assert pick_device(loops, 5, 6)["index"] == 5
    assert pick_device(loops, "headset", 6)["index"] == 6
    assert pick_device(loops, "Speakers [Loopback]", 6)["index"] == 5
    for bad in ("Nope", 99):
        try:
            pick_device(loops, bad, 6)
            raise AssertionError("pick_device must raise on an unknown device")
        except LookupError:
            pass
    assert render_twin(fake, loops[1])["index"] == 4

    names = ["Virtual Mic (Loopback Virtual Audio Device)", "Headset (Bluetooth Headset)",
             "USB Microphone (USB Audio Device)", "Line Microphone",
             "Virtual Stream (Loopback Virtual Audio Device)", "Built-in Mic (Acme USB Mic Array)"]
    mics = [{"index": 43 + i, "name": n, "maxInputChannels": 2} for i, n in enumerate(names)]
    VLOOP, HANDSFREE, USB, LINE, STREAM, BUILTIN = range(43, 49)
    assert pick_device(mics, "USB Microphone", BUILTIN)["index"] == USB                  # substring
    assert pick_device(mics, "usb microphone (usb audio device)", BUILTIN)["index"] == USB  # exact, any case
    assert pick_device(mics, "Line Microphone", BUILTIN)["index"] == LINE
    assert pick_device(mics, "built-in", BUILTIN)["index"] == BUILTIN
    assert pick_device(mics, LINE, BUILTIN)["index"] == LINE and pick_device(mics, "", BUILTIN)["index"] == BUILTIN
    assert pick_device(mics, "virtual", BUILTIN)["index"] == VLOOP                        # first substring hit
    assert pick_device([{"index": 1, "name": "Mic Pro"}, {"index": 2, "name": "Mic"}], "mic", None)["index"] == 2
    try:
        pick_device(mics, "Nonexistent Mic", BUILTIN)
        raise AssertionError("pick_device must raise on an unknown name")
    except LookupError:
        pass

    def order(dev, fb, default=BUILTIN, pool=mics):
        return [d["index"] for d in mic_candidates(pool, dev, fb, default)]
    assert order("USB Microphone", "Line Microphone") == [USB, LINE, BUILTIN]            # the defaults, default last
    assert order("USB Microphone", "USB Microphone") == [USB, BUILTIN]                   # deduplicated
    assert order("USB Microphone", "Built-in") == [USB, BUILTIN]                         # fallback is the default
    assert order("Nonexistent Mic", "USB Microphone") == [USB, BUILTIN]                  # missing device skipped
    assert order("Nonexistent Mic", "Also Missing") == [BUILTIN]
    assert order("USB Microphone", "Line Microphone", default=99) == [USB, LINE]         # no default input at all
    assert order(None, "Line Microphone") == [BUILTIN, LINE]                             # None = the default, in place
    assert order("", None) == [BUILTIN]
    assert order("USB Microphone", "Line Microphone", default=HANDSFREE) == [USB, LINE]  # never a call mode by default
    assert order("Nonexistent Mic", None, default=HANDSFREE) == []
    assert order(None, None, default=HANDSFREE) == []
    assert order("Headset", None) == [HANDSFREE, BUILTIN]                                # named explicitly: allowed
    assert order(HANDSFREE, "USB Microphone") == [HANDSFREE, USB, BUILTIN]               # so is its index
    assert order(None, "microphone") == [BUILTIN, USB]                                   # ambiguous name: not a virtual or call mode
    assert is_hands_free({"name": names[1]}) and not is_hands_free({"name": names[2]})
    # Linux: a Bluetooth mic is caught by its node name even when its description is just the product name.
    assert is_hands_free({"name": "Acme Buds", "pulse_name": "bluez_input.00_11_22_33_44_55.0"})
    assert not is_hands_free({"name": "Acme Buds", "pulse_name": "alsa_input.usb-Acme_Mic-00.analog-stereo"})

    assert iso_utc_ms(datetime(2026, 9, 30, 15, 10, 5, 658000, tzinfo=timezone.utc)) == "2026-09-30T15:10:05.658Z"


class _FakeStdin:
    def __init__(self):
        self.data = bytearray()

    def write(self, data):
        self.data += data

    def close(self):
        pass


def _selftest_writer() -> None:
    """The writer thread must put zeros BEFORE a late chunk and pad to the final wall-clock end."""
    t = _Track.__new__(_Track)
    t.rate, t.channels, t.frame_bytes = 1000, 1, 2
    t.queue, t.frames_written, t.padded_frames, t.failed = queue.Queue(), 0, 0, False
    t._level, t._end = (0.0, 0.0), None
    t.proc = type("P", (), {"stdin": _FakeStdin()})()
    t.t0 = time.monotonic()
    thread = threading.Thread(target=t._drain)
    thread.start()
    chunk = np.full(100, 1000, dtype=np.int16).tobytes()           # 100 ms at 1 kHz
    t.queue.put((t.t0 + 1.0, chunk))                               # arrives at 1.0 s: should start at 0.9 s
    time.sleep(0.3)
    t._end = t.t0 + 1.5
    thread.join(5)
    out = np.frombuffer(bytes(t.proc.stdin.data), dtype=np.int16)
    assert out.size == 1500, out.size
    assert not out[:900].any() and (out[900:1000] == 1000).all() and not out[1000:].any()
    assert t.padded_frames == 1400
    assert abs(t._level[0] - 0.5) < 0.01                           # 1000/32768 = -30 dBFS
    t._level = (0.7, time.monotonic())
    assert t.level() == 0.7
    t._level = (0.7, time.monotonic() - 1)                         # no buffer for 1 s: the meter falls to 0
    assert t.level() == 0.0


def _selftest_mic() -> None:
    """_start_mic walks the candidates, keeps the first that delivers, and cleans up the ones that do not."""
    import tempfile

    created: list = []

    class FakeTrack:
        def __init__(self, p, info, path, bitrate):
            if info["name"] == "broken":
                raise OSError("device refused to open")
            self.name, self.path, self.got_audio = info["name"], path, threading.Event()
            self.began = self.closed = self.aborted = False
            path.write_bytes(b"partial")
            if info["name"] == "good":
                self.got_audio.set()
            created.append(self)

        def begin(self, t0):
            self.began = t0

        def close_stream(self):
            self.closed = True

        def abort(self):
            self.aborted = True

    global _Track, MIC_FIRST_AUDIO_S
    real_track, real_wait = _Track, MIC_FIRST_AUDIO_S
    _Track, MIC_FIRST_AUDIO_S = FakeTrack, 0.05
    try:
        with tempfile.TemporaryDirectory() as tmp:
            session = _Session(Path(tmp), 123.0, datetime.now(timezone.utc), None)
            rec = Recorder(config.DEFAULTS)

            def run(*names):
                created.clear()
                session.tracks.clear()
                return rec._start_mic(session, [{"name": n} for n in names])

            assert run("dead", "good", "never") is None
            assert session.tracks["mic"].name == "good" and session.tracks["mic"].began == 123.0   # shared t0
            dead, good = created
            assert dead.began == 123.0 and dead.closed and dead.aborted, "the dead mic is torn down"
            assert not good.closed and (Path(tmp) / "mic.webm").is_file(), "the good mic keeps its file"

            assert run("dead", "broken", "dead2") == "no input delivered audio: tried dead, broken, dead2"
            assert "mic" not in session.tracks and not (Path(tmp) / "mic.webm").exists(), "no partial file left"
            assert all(t.aborted for t in created)
            assert run() == "no microphone found"
    finally:
        _Track, MIC_FIRST_AUDIO_S = real_track, real_wait


def _selftest_stop() -> None:
    import tempfile

    class FakeTrack:
        def __init__(self, level):
            self.closed, self.finished, self._level = False, None, level
            self.frames_written, self.padded_frames = 100, 0          # a device that delivered real audio

        def close_stream(self):
            self.closed = True

        def finish(self, end):
            self.finished = end

        def level(self):
            return self._level

    class FakePA:
        terminated = False

        def terminate(self):
            self.terminated = True

    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp) / "2026-10-01_10-00-00"
        folder.mkdir()
        _sine_webm(folder / "mic.webm", 2)
        (folder / "screen.webm").write_bytes(b"")                  # Pensieve's 0-byte track
        recording.update_meta(folder, {"started": "2026-10-01T08:00:00.000Z", "hasMic": True, "hasScreen": True})

        meta = write_final_meta(folder, 2000)
        assert meta["hasMic"] is True and meta["hasScreen"] is False, meta
        (folder / "screen.webm").write_bytes(b"x" * 500)          # under 1 KB
        assert write_final_meta(folder, 2000)["hasScreen"] is False
        (folder / "screen.webm").write_bytes(b"x" * 5000)         # big enough but not audio
        assert write_final_meta(folder, 2000)["hasScreen"] is False
        (folder / "mic.webm").unlink()
        assert write_final_meta(folder, 2000)["hasMic"] is False

        _sine_webm(folder / "mic.webm", 2)
        dead = write_final_meta(folder, 2000, dead=("mic",))      # a device that sent nothing but padding
        assert dead["hasMic"] is False and dead["recorder"]["dead_tracks"] == ["mic"], dead
        mic, screen, pa = FakeTrack(0.5), FakeTrack(0.2), FakePA()
        rec = Recorder(config.DEFAULTS)
        try:
            rec.stop()
            raise AssertionError("stop() while idle must raise")
        except RuntimeError:
            pass
        assert rec.state() == {"recording": False, "folder": None, "elapsed_ms": 0,
                               "levels": {"mic": 0.0, "screen": 0.0}}
        t0 = time.monotonic() - 2.0
        rec._session = _Session(folder, t0, datetime.now(timezone.utc), pa, {"mic": mic, "screen": screen})
        st = rec.state()
        assert st["recording"] and st["folder"] == str(folder) and 1900 < st["elapsed_ms"] < 2500, st
        assert st["levels"] == {"mic": 0.5, "screen": 0.2}
        try:
            rec.start()
            raise AssertionError("start() while recording must raise")
        except RuntimeError:
            pass

        assert rec.stop() == folder
        assert mic.closed and screen.closed and mic.finished == screen.finished and pa.terminated
        meta = recording.read_meta(folder)
        assert meta["hasMic"] is True and meta["hasScreen"] is False and meta["isPostProcessed"] is False, meta
        assert 1900 <= meta["duration"] < 2500 and meta["started"] == "2026-10-01T08:00:00.000Z", meta
        assert rec.state()["recording"] is False


def _selftest_pulse() -> None:
    sources = [
        {"index": 62, "name": "alsa_input.usb-Acme_USB_Mic_Array.analog-stereo", "description": "Built-in Mic Analog Stereo"},
        {"index": 64, "name": "alsa_input.usb-Line_Microphone.analog-stereo",
         "description": "Line Microphone Analog Stereo"},
        {"index": 73, "name": "alsa_output.pci.hdmi-stereo.monitor", "description": "Monitor of HDA Audio"},
        {"index": 119, "name": "bluez_input.80_4A", "description": "Headset"},
    ]
    sinks = [
        {"index": 73, "name": "alsa_output.pci.hdmi-stereo", "description": "HDA Audio Digital Stereo (HDMI)",
         "monitor_source": "alsa_output.pci.hdmi-stereo.monitor"},
        {"index": 118, "name": "bluez_output.80_4A.1", "description": "Headphones",
         "monitor_source": "bluez_output.80_4A.1.monitor"},
    ]
    inputs = pulse_inputs(sources)
    assert [d["index"] for d in inputs] == [62, 64, 119], inputs           # the .monitor source is no mic
    assert inputs[1]["pulse_name"] == "alsa_input.usb-Line_Microphone.analog-stereo"
    monitors = pulse_monitors(sinks)
    assert [d["pulse_name"] for d in monitors] == ["alsa_output.pci.hdmi-stereo.monitor",
                                                   "bluez_output.80_4A.1.monitor"], monitors
    assert monitors[1]["name"] == "Headphones"

    listing = pulse_device_list(sources, sinks, "alsa_input.usb-Line_Microphone.analog-stereo",
                                "bluez_output.80_4A.1")
    assert listing["inputs"][1] == {"index": 64, "name": "Line Microphone Analog Stereo", "default": True}, listing
    assert listing["outputs"][1] == {"index": 118, "name": "Headphones", "default": True}, listing

    # a settings value written on another system still lands on the right device: "USB Microphone (USB Audio)"
    # is absent here, "Line Microphone" matches the Linux description by substring, the built-in arrives last
    order = [d["index"] for d in mic_candidates(inputs, "USB Microphone (USB Audio Device)", "Line Microphone", 62)]
    assert order == [64, 62], order
    # a node name works too, and a sink is picked by its display name for its monitor
    assert pick_device(inputs, "line_microphone", 62)["index"] == 64
    assert pick_device(monitors, None, 118)["pulse_name"] == "bluez_output.80_4A.1.monitor"
    assert pick_device(monitors, "HDA Audio", 118)["pulse_name"] == "alsa_output.pci.hdmi-stereo.monitor"
    assert _default_index(inputs, "alsa_input.usb-Line_Microphone.analog-stereo") == 64
    assert _default_index(inputs, "missing") is None


def selftest() -> None:
    _selftest_pure()
    _selftest_pulse()
    _selftest_writer()
    _selftest_mic()
    _selftest_stop()
    print("recorder selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
