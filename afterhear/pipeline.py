"""Post-processing pipeline for one recording folder, and the single-worker queue that runs it.

Steps, in order (each one skippable and re-runnable on its own):

    convert      audio.to_asr_wav per track -> _asr_mic.wav / _asr_screen.wav; audio.mix_mp3 -> recording.mp3
                 (a folder with only recording.mp3, e.g. an imported Pensieve recording, becomes one
                 "mixed" track with speaker unknown)
    asr          asr backend per track -> _asr_<track>.json (cache: skipped when it exists unless forced);
                 the model is released from the GPU when the step ends
    merge        transcript.merge -> transcript.json
    postprocess  postprocess.run -> transcripcion_completa.md; meta.name/summary/pipeline.coverage
    index        Library.index_recording

Every step writes meta.pipeline {stage, progress, error, steps_done, timings_s}. A failing step sets
stage="error" and error=<message>, and the later steps do not run. One job runs at a time, so the GPU
never holds two models at once. A run that finishes every step of STEPS ends with stage="done" and
isPostProcessed=true; a run of a subset that leaves some step undone ends with stage="partial".

process() never raises for a step failure: read meta.pipeline.stage == "error" afterwards.

    python -m afterhear.pipeline --selftest

Owner: builder B5.
"""
import json
import logging
import os
import sys
import threading
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

from afterhear import asr, audio, config, library, postprocess, recording, transcript
from afterhear.audio import Cancelled
from afterhear.llm import LLMClient

STEPS = ("convert", "asr", "merge", "postprocess", "index")

# Share of the overall progress bar per step: the GPU and the LLM dominate.
WEIGHTS = {"convert": 0.05, "asr": 0.55, "merge": 0.02, "postprocess": 0.33, "index": 0.05}

log = logging.getLogger("afterhear.pipeline")


def find_tracks(folder: Path, meta: dict) -> dict[str, Path]:
    """{track: source file}. mic/screen when the flag is not false and the file has audio (over 1 KB);
    else the single "mixed" track from recording.mp3."""
    folder = Path(folder)
    tracks = {}
    for track, flag in (("mic", "hasMic"), ("screen", "hasScreen")):
        path = folder / f"{track}.webm"
        if meta.get(flag) is not False and path.is_file() and path.stat().st_size > 1024:
            tracks[track] = path
    if not tracks and (folder / "recording.mp3").is_file():
        tracks["mixed"] = folder / "recording.mp3"
    return tracks


def _wav(folder: Path, track: str) -> Path:
    return folder / f"_asr_{track}.wav"


def _asr_json(folder: Path, track: str) -> Path:
    return folder / f"_asr_{track}.json"


def _tracks_or_raise(folder: Path) -> dict[str, Path]:
    tracks = find_tracks(folder, recording.read_meta(folder))
    if not tracks:
        raise RuntimeError(f"no audio in {folder}: need mic.webm, screen.webm or recording.mp3")
    return tracks


def _write_json(path: Path, data) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


# ---- steps: each takes (folder, settings, force, progress, stop) and returns a meta patch or None.
# `stop.is_set()` ends ffmpeg early (audio.Cancelled); `progress` raises Cancelled once it is set ----

def _step_convert(folder, settings, force, progress, stop):
    tracks = _tracks_or_raise(folder)
    for i, (track, src) in enumerate(tracks.items()):
        if force or not _asr_json(folder, track).exists():
            audio.to_asr_wav(src, _wav(folder, track), stop)
        progress((i + 1) / (len(tracks) + 1))
    mp3 = folder / "recording.mp3"
    if "mixed" not in tracks and (force or not mp3.exists()):
        audio.mix_mp3(list(tracks.values()), mp3, stop)
    progress(1.0)


def _asr_progress(folder, backend, progress, track_index, track_count, frac) -> None:
    """Overall ASR progress, and the chunk count of the track in progress. backend.chunk_log is planned before the
    first report, so the total is known from the first call."""
    progress((track_index + frac) / track_count)
    chunks = getattr(backend, "chunk_log", None) or []
    if chunks:
        recording.update_meta(folder, {"pipeline": {"chunksTotal": len(chunks), "chunksDone": round(frac * len(chunks))}})


def _step_asr(folder, settings, force, progress, stop):
    tracks = _tracks_or_raise(folder)
    mode = settings["asr"]["language_mode"]
    backend, audio_s, asr_s = None, 0.0, 0.0
    try:
        for i, (track, src) in enumerate(tracks.items()):
            out = _asr_json(folder, track)
            if out.exists() and not force:
                progress((i + 1) / len(tracks))
                continue
            wav = _wav(folder, track)
            if not wav.exists():
                audio.to_asr_wav(src, wav, stop)
            backend = backend or asr.get_backend(settings)
            audio_s += audio.duration_ms(wav) / 1000
            started = time.perf_counter()
            recording.update_meta(folder, {"pipeline": {"chunksDone": None, "chunksTotal": None}})
            segments = backend.transcribe(wav, mode, lambda f, i=i: _asr_progress(
                folder, backend, progress, i, len(tracks), f))
            asr_s += time.perf_counter() - started
            _write_json(out, segments)
            progress((i + 1) / len(tracks))
    finally:
        if backend is not None:
            backend.close()
        for wav in folder.glob("_asr_*.wav"):
            wav.unlink(missing_ok=True)
    if backend is None:
        return None
    return {"pipeline": {"asr": {
        "backend": getattr(backend, "name", settings["asr"]["backend"]),
        "model": getattr(backend, "model", settings["asr"]["model"]),
        "rtf": round(asr_s / audio_s, 4) if audio_s else None,
    }}}


def _step_merge(folder, settings, force, progress, stop):
    segments = {}
    for track in _tracks_or_raise(folder):
        path = _asr_json(folder, track)
        if not path.exists():
            raise RuntimeError(f"no ASR output for track {track}: run the asr step first")
        segments[track] = json.loads(path.read_text(encoding="utf-8"))
    info = {
        **recording.read_meta(folder).get("pipeline", {}).get("asr", {}),
        "language_mode": settings["asr"]["language_mode"],
        "created": datetime.now(timezone.utc).isoformat(),
    }
    transcript.write(folder / "transcript.json", transcript.merge(segments, info))
    progress(1.0)


def _step_postprocess(folder, settings, force, progress, stop):
    res = postprocess.run(folder, settings, LLMClient(settings), progress)
    patch = {
        "summary": {"summary": res["summary"], "actionItems": res["actionItems"],
                    "sentenceSummary": res["sentenceSummary"]},
        "pipeline": {"coverage": res["coverage"]},
        "actionsDone": [],   # the summary is new: the old done marks no longer name its items
    }
    if recording.read_meta(folder).get("name", "") in ("", "Untitled"):   # Pensieve's own placeholder
        patch["name"] = res["name"]
    return patch


def _step_index(folder, settings, force, progress, stop):
    library.Library(config.db_path(), settings).index_recording(folder)
    progress(1.0)


_STEP_FUNCS = {"convert": _step_convert, "asr": _step_asr, "merge": _step_merge,
               "postprocess": _step_postprocess, "index": _step_index}


class _Reporter:
    """Turns step-local progress into meta.pipeline: overall progress weighted by step, disk writes
    throttled, on_progress(stage, overall) called on every change."""

    def __init__(self, folder: Path, steps: list[str], on_progress):
        self.folder, self.on_progress = folder, on_progress
        total = sum(WEIGHTS[s] for s in steps)
        self.share, self.base, acc = {}, {}, 0.0
        for s in steps:
            self.share[s], self.base[s] = WEIGHTS[s] / total, acc
            acc += self.share[s]
        pipe = recording.read_meta(folder).get("pipeline", {})
        self.done = [s for s in pipe.get("steps_done", []) if s not in steps]
        self.timings = dict(pipe.get("timings_s", {}))
        self._last_write, self._last_p = 0.0, -1.0

    def write(self, stage: str, progress: float, patch: dict | None = None, force: bool = True) -> None:
        now = time.monotonic()
        progress = min(round(progress, 4), 1.0)
        if self.on_progress:
            self.on_progress(stage, progress)
        if not force and (abs(progress - self._last_p) < 0.01 or now - self._last_write < 0.4):
            return
        self._last_write, self._last_p = now, progress
        pipe = {"stage": stage, "progress": progress, "steps_done": self.done,
                "timings_s": self.timings}
        body = {**(patch or {}), "pipeline": {**pipe, **(patch or {}).get("pipeline", {})}}
        recording.update_meta(self.folder, body)

    def step_progress(self, step: str, frac: float) -> None:
        frac = min(max(frac, 0.0), 1.0)
        self.write(step, self.base[step] + self.share[step] * frac, force=False)

    def step_done(self, step: str, seconds: float, patch: dict | None) -> None:
        self.done.append(step)
        self.done.sort(key=STEPS.index)
        self.timings[step] = round(seconds, 2)
        self.write(step, self.base[step] + self.share[step], patch)


class _AnyEvent:
    """is_set() when any of the given events is; None entries are ignored."""

    def __init__(self, *events):
        self.events = [e for e in events if e is not None]

    def is_set(self) -> bool:
        return any(e.is_set() for e in self.events)


def process(folder: Path, settings: dict, steps=STEPS, force: bool = False, on_progress=None, stop=None,
            cancel=None) -> None:
    """Run `steps` (always in pipeline order) on one folder. on_progress(stage, overall 0..1) is optional.

    `stop` (the queue is shutting down) and `cancel` (the user cancelled this job) are threading.Events,
    checked between steps and inside them (ffmpeg is killed, every progress report raises Cancelled): the
    run then ends with stage "cancelled" when `cancel` is set, else "interrupted". meta.pipeline.steps_done
    keeps what finished, so running the steps again picks up from there (the ASR cache makes the
    expensive step free)."""
    from afterhear import setup_logging
    setup_logging()
    folder = Path(folder)
    unknown = [s for s in steps if s not in STEPS]
    if unknown:
        raise ValueError(f"unknown step(s) {unknown}; steps are {list(STEPS)}")
    steps = [s for s in STEPS if s in steps]
    rep = _Reporter(folder, steps, on_progress)
    rep.write("queued", 0.0, {"pipeline": {"error": None}})
    halt = _AnyEvent(stop, cancel)
    end_stage = lambda: "cancelled" if cancel is not None and cancel.is_set() else "interrupted"

    def progress(frac: float, step: str) -> None:
        if halt.is_set():
            raise Cancelled(step)
        rep.step_progress(step, frac)

    for step in steps:
        if halt.is_set():
            rep.write(end_stage(), rep.base[step])
            return
        rep.write(step, rep.base[step], force=True)
        started = time.perf_counter()
        try:
            patch = _STEP_FUNCS[step](folder, settings, force, lambda f, s=step: progress(f, s), halt)
        except Cancelled:
            rep.write(end_stage(), rep.base[step])
            return
        except Exception as exc:
            log.exception("pipeline step %s failed for %s", step, folder.name)
            rep.write("error", rep.base[step], {"isPostProcessed": False, "pipeline": {
                "error": f"{step}: {str(exc) or type(exc).__name__}"}})
            return
        rep.step_done(step, time.perf_counter() - started, patch)
    complete = all(s in rep.done for s in STEPS)
    rep.write("done" if complete else "partial", 1.0, {"isPostProcessed": complete})


class JobQueue:
    """One worker thread. submit() returns immediately; status() lists queued and running jobs, then
    the last 20 finished ones (newest first)."""

    KEEP_FINISHED = 20

    def __init__(self, settings: dict):
        self.settings = settings
        self._pending: deque[dict] = deque()
        self._current: dict | None = None
        self._finished: deque[dict] = deque(maxlen=self.KEEP_FINISHED)
        self._cv = threading.Condition()
        self._stop = threading.Event()
        threading.Thread(target=self._work, daemon=True, name="afterhear-jobs").start()

    def shutdown(self, wait_s: float = 5.0) -> bool:
        """Start no new job, and give the running one up to wait_s to finish the step it is in (it ends
        "interrupted" at the next step boundary). True when nothing is running any more."""
        self._stop.set()
        with self._cv:
            self._cv.notify_all()
        deadline = time.monotonic() + wait_s
        while time.monotonic() < deadline:
            with self._cv:
                if self._current is None:
                    return True
            time.sleep(0.05)
        with self._cv:
            return self._current is None

    def submit(self, folder: Path, steps=STEPS, force: bool = False) -> bool:
        """Queue a job. False (and nothing queued) when this folder is already queued or running."""
        rid = recording.recording_id(folder)
        with self._cv:
            if self.busy_with(rid):
                return False
            self._pending.append({"recording_id": rid, "folder": Path(folder), "steps": list(steps),
                                  "force": force, "state": "queued", "stage": "queued",
                                  "progress": 0.0, "error": None, "cancel": threading.Event()})
            self._cv.notify()
        return True

    def cancel(self, rid: str) -> bool:
        """Drop the queued job for `rid`, or ask the running one to stop (it ends "cancelled" within about
        a second; until then it still counts as running). False when there is neither."""
        with self._cv:
            queued = next((j for j in self._pending if j["recording_id"] == rid), None)
            if queued:
                self._pending.remove(queued)
                queued["state"] = queued["stage"] = "cancelled"
                self._finished.append(queued)
                return True
            if self._current and self._current["recording_id"] == rid:
                self._current["cancel"].set()
                return True
        return False

    def busy_with(self, rid: str) -> bool:
        with self._cv:   # the condition's lock is reentrant
            running = [self._current] if self._current else []
            return any(j["recording_id"] == rid for j in [*self._pending, *running])

    def status(self) -> list[dict]:
        with self._cv:
            jobs = [*([self._current] if self._current else []), *self._pending, *reversed(self._finished)]
            return [{"recording_id": j["recording_id"], "steps": j["steps"], "state": j["state"],
                     "stage": j["stage"], "progress": j["progress"], "error": j["error"]} for j in jobs]

    def _work(self) -> None:
        while True:
            with self._cv:
                while not self._pending or self._stop.is_set():
                    self._cv.wait()
                job = self._pending.popleft()
                job["state"] = "running"
                self._current = job
            self._run(job)
            with self._cv:
                self._current = None
                self._finished.append(job)

    def _run(self, job: dict) -> None:
        def on_progress(stage, progress):
            job["stage"], job["progress"] = stage, progress
        cancelled = False
        try:
            process(job["folder"], self.settings, job["steps"], job["force"], on_progress, self._stop, job["cancel"])
            pipe = recording.read_meta(job["folder"]).get("pipeline", {})
            job["error"] = pipe.get("error") if pipe.get("stage") == "error" else None
            cancelled = pipe.get("stage") == "cancelled"
        except Exception as exc:
            logging.getLogger("afterhear").exception("job for %s crashed", job["recording_id"])
            job["error"] = f"{str(exc) or type(exc).__name__}"
        job["state"] = "cancelled" if cancelled else "error" if job["error"] else "done"
        if cancelled:
            job["stage"] = "cancelled"
        elif not job["error"] and not self._stop.is_set():
            job["stage"], job["progress"] = "done", 1.0


def selftest() -> None:
    import tempfile
    from types import SimpleNamespace
    originals = {n: globals()[n] for n in ("asr", "audio", "transcript", "postprocess", "library", "LLMClient", "process")}
    calls = {"transcribe": 0, "closed": 0, "merge": 0, "postprocess": 0, "index": 0, "mix": 0}

    def fake_to_wav(src, dst, stop=None):
        Path(dst).write_bytes(b"RIFF")
        return Path(dst)

    def fake_mix(sources, dst, stop=None):
        calls["mix"] += 1
        Path(dst).write_bytes(b"mp3")
        return Path(dst)

    class FakeBackend:
        def transcribe(self, wav, mode, progress):
            calls["transcribe"] += 1
            progress(0.5)
            progress(1.0)
            return [{"start_ms": 0, "end_ms": 1000, "text": wav.stem, "lang": "es"}]

        def close(self):
            calls["closed"] += 1

    def fake_merge(tracks, info):
        calls["merge"] += 1
        return {"tracks": sorted(tracks), "asr": info}

    def fake_write(path, data):
        Path(path).write_text(json.dumps(data), encoding="utf-8")

    def fake_postprocess(folder, settings, llm, progress=None):
        calls["postprocess"] += 1
        progress and progress(1.0)
        return {"md_path": "x", "name": "Named by LLM", "summary": "S", "sentenceSummary": "SS",
                "actionItems": ["a"], "coverage": {"segments": 1, "uncovered": 0, "hallucinations": 0}}

    class FakeLibrary:
        def __init__(self, db, settings):
            pass

        def index_recording(self, folder):
            calls["index"] += 1
            return 1

    globals().update(
        asr=SimpleNamespace(get_backend=lambda settings, name=None: FakeBackend()),
        audio=SimpleNamespace(to_asr_wav=fake_to_wav, mix_mp3=fake_mix, duration_ms=lambda p: 10000),
        transcript=SimpleNamespace(merge=fake_merge, write=fake_write),
        postprocess=SimpleNamespace(run=fake_postprocess),
        library=SimpleNamespace(Library=FakeLibrary),
        LLMClient=lambda settings: object(),
    )
    try:
        from contextlib import ExitStack
        from afterhear import close_logging
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            stack.callback(close_logging)   # exits first: the log file must be closed before tmp is removed
            os.environ["AFTERHEAR_HOME"] = tmp
            settings = config.load()
            root = Path(tmp) / "recs"
            root.mkdir()

            def make(name, meta, files):
                folder = root / name
                folder.mkdir()
                for fname, size in files.items():
                    (folder / fname).write_bytes(b"x" * size)
                recording.update_meta(folder, meta)
                return folder

            # track discovery: small file skipped, hasMic false skipped, mixed fallback, nothing at all
            f = make("a", {"started": "2026-10-01T10:00:00Z"}, {"mic.webm": 5000, "screen.webm": 500})
            assert list(find_tracks(f, recording.read_meta(f))) == ["mic"]
            f2 = make("b", {"hasMic": False}, {"mic.webm": 5000, "screen.webm": 5000})
            assert list(find_tracks(f2, recording.read_meta(f2))) == ["screen"]
            f3 = make("c", {}, {"recording.mp3": 5000})
            assert list(find_tracks(f3, recording.read_meta(f3))) == ["mixed"]
            f4 = make("d", {}, {})
            assert find_tracks(f4, {}) == {}

            # full run with both tracks
            full = make("full", {"started": "2026-10-01T11:00:00Z", "hasMic": True, "hasScreen": True},
                        {"mic.webm": 5000, "screen.webm": 5000})
            seen = []
            process(full, settings, on_progress=lambda stage, p: seen.append((stage, p)))
            m = recording.read_meta(full)
            pipe = m["pipeline"]
            assert pipe["stage"] == "done" and pipe["progress"] == 1.0 and pipe["error"] is None, pipe
            assert pipe["steps_done"] == list(STEPS) and set(pipe["timings_s"]) == set(STEPS), pipe
            assert m["isPostProcessed"] is True and m["name"] == "Named by LLM"
            assert m["summary"] == {"summary": "S", "actionItems": ["a"], "sentenceSummary": "SS"}
            assert pipe["coverage"]["segments"] == 1 and pipe["asr"]["rtf"] is not None, pipe
            assert (full / "_asr_mic.json").exists() and (full / "_asr_screen.json").exists()
            assert not list(full.glob("_asr_*.wav")), "wavs must be deleted after asr"
            assert (full / "recording.mp3").exists() and calls["mix"] == 1
            assert calls["transcribe"] == 2 and calls["closed"] == 1 and calls["index"] == 1
            assert [p for _, p in seen] == sorted(p for _, p in seen), seen
            assert json.loads((full / "transcript.json").read_text())["tracks"] == ["mic", "screen"]

            # asr cache: skipped, then forced; a name already set is kept
            recording.update_meta(full, {"name": "My title"})
            process(full, settings, steps=["asr"])
            assert calls["transcribe"] == 2, "cached asr must not transcribe again"
            process(full, settings, steps=["convert", "asr", "postprocess"], force=True)
            assert calls["transcribe"] == 4 and calls["mix"] == 2
            assert recording.read_meta(full)["name"] == "My title"
            assert recording.read_meta(full)["pipeline"]["steps_done"] == list(STEPS)

            # mixed track (imported recording): one transcribe, one mixed segment list
            mixed = make("mixed", {"started": "2026-10-01T12:00:00Z"}, {"recording.mp3": 5000})
            before = calls["mix"]
            process(mixed, settings)
            assert (mixed / "_asr_mixed.json").exists() and calls["mix"] == before, "mp3 exists: no re-mix"
            assert json.loads((mixed / "transcript.json").read_text())["tracks"] == ["mixed"]

            # a failing step stops the later ones, with the step name in the error
            def boom(tracks, info):
                raise ValueError("bad segments")
            transcript.merge = boom
            broken = make("broken", {"started": "2026-10-01T13:00:00Z"}, {"mic.webm": 5000})
            pp, ix = calls["postprocess"], calls["index"]
            process(broken, settings)
            pipe = recording.read_meta(broken)["pipeline"]
            assert pipe["stage"] == "error" and pipe["error"] == "merge: bad segments", pipe
            assert pipe["steps_done"] == ["convert", "asr"] and "merge" not in pipe["timings_s"], pipe
            assert calls["postprocess"] == pp and calls["index"] == ix
            assert recording.read_meta(broken)["isPostProcessed"] is False
            transcript.merge = lambda tracks, info: (_ for _ in ()).throw(NotImplementedError())
            process(broken, settings, steps=["merge"])
            assert recording.read_meta(broken)["pipeline"]["error"] == "merge: NotImplementedError", "empty message"
            transcript.merge = fake_merge

            # no audio at all is an error naming the step; unknown step is a ValueError
            process(f4, settings, steps=["convert"])
            assert recording.read_meta(f4)["pipeline"]["error"].startswith("convert: no audio"), recording.read_meta(f4)
            try:
                process(f4, settings, steps=["nope"])
                raise AssertionError("unknown step must raise")
            except ValueError:
                pass

            # stop set during the first step: that step reports progress, which raises, so the run ends
            # "interrupted" with nothing done; a rerun completes it
            halt = threading.Event()
            halted = make("halted", {"started": "2026-10-01T14:00:00Z"}, {"mic.webm": 5000})
            plain_wav = audio.to_asr_wav
            audio.to_asr_wav = lambda src, dst, stop=None: (halt.set(), plain_wav(src, dst))[1]
            transcribes = calls["transcribe"]
            process(halted, settings, stop=halt)
            pipe = recording.read_meta(halted)["pipeline"]
            assert pipe["stage"] == "interrupted" and pipe["steps_done"] == [] and pipe["error"] is None, pipe
            assert calls["transcribe"] == transcribes and not recording.read_meta(halted).get("isPostProcessed")
            audio.to_asr_wav = plain_wav
            process(halted, settings)
            assert recording.read_meta(halted)["pipeline"]["stage"] == "done"

            # stop already set between steps: no step starts
            process(halted, settings, stop=halt)
            assert recording.read_meta(halted)["pipeline"]["stage"] == "interrupted"

            # a subset that leaves steps undone is "partial"
            process(f, settings, steps=["convert"])
            assert recording.read_meta(f)["pipeline"]["stage"] == "partial"

            # JobQueue: dedupe of a queued and a running folder, status shape, finished kept
            gate, started = threading.Event(), threading.Event()

            ran = []

            def slow_process(folder, settings, steps, force, on_progress, stop, cancel=None):
                ran.append((folder.name, stop))
                started.set()
                gate.wait(5)
                recording.update_meta(folder, {"pipeline": {"stage": "done"}})

            globals()["process"] = slow_process
            q = JobQueue(settings)
            assert q.submit(f, STEPS) is True
            assert started.wait(5)
            assert q.submit(f, STEPS) is False, "running folder must be deduped"
            assert q.submit(f2, ["asr"], True) is True
            assert q.submit(f2, STEPS) is False, "queued folder must be deduped"
            st = q.status()
            assert [(j["recording_id"], j["state"]) for j in st] == [("a", "running"), ("b", "queued")], st
            assert set(st[0]) == {"recording_id", "steps", "state", "stage", "progress", "error"}
            gate.set()
            deadline = time.time() + 5
            while time.time() < deadline and [j["state"] for j in q.status()].count("done") < 2:
                time.sleep(0.02)
            st = q.status()
            assert [j["state"] for j in st] == ["done", "done"], st
            assert q.submit(f, STEPS) is True, "a finished folder can be queued again"
            while time.time() < deadline and len(q.status()) < 3:
                time.sleep(0.02)
            while time.time() < deadline and q.busy_with("a"):
                time.sleep(0.02)   # let the worker finish before tmp is removed

            # shutdown: the running job gets its time, the queued one never starts
            gate.clear()
            started.clear()
            ran.clear()
            q2 = JobQueue(settings)
            assert q2.submit(f, STEPS) and started.wait(5) and q2.submit(f2, STEPS)
            assert q2.shutdown(wait_s=0.2) is False, "a job that does not finish in time is left running"
            assert ran[0][1] is q2._stop and q2._stop.is_set()
            gate.set()
            assert q2.shutdown(wait_s=5) is True
            time.sleep(0.2)
            assert [n for n, _ in ran] == ["a"], "no job may start after shutdown"
            assert [(j["recording_id"], j["state"]) for j in q2.status() if j["state"] == "queued"] == [("b", "queued")]

            # cancel: a queued job never runs; a running one is stopped inside its ASR step, keeps the finished
            # steps, ends "cancelled" (not "error"), and a rerun completes it
            globals()["process"] = originals["process"]
            in_loop = threading.Event()

            class LoopBackend:
                def transcribe(self, wav, mode, progress):
                    in_loop.set()
                    for i in range(1000):   # 10 s unless cancelled
                        progress(i / 1000)
                        time.sleep(0.01)
                    return []

                def close(self):
                    calls["closed"] += 1

            def wait_until(pred, s=5.0):
                end = time.monotonic() + s
                while not pred() and time.monotonic() < end:
                    time.sleep(0.02)
                return pred()

            asr.get_backend = lambda settings, name=None: LoopBackend()
            running = make("cx", {"started": "2026-10-01T15:00:00Z"}, {"mic.webm": 5000})
            queued = make("cy", {"started": "2026-10-01T15:01:00Z"}, {"mic.webm": 5000})
            q3 = JobQueue(settings)
            assert q3.submit(running) and in_loop.wait(5) and q3.submit(queued)
            assert q3.cancel("nope") is False
            assert q3.cancel("cy") is True and not q3.busy_with("cy")
            assert [(j["recording_id"], j["state"], j["stage"]) for j in q3.status()] == [
                ("cx", "running", "asr"), ("cy", "cancelled", "cancelled")], q3.status()
            assert "pipeline" not in recording.read_meta(queued), "a cancelled queued job never touched the folder"
            assert q3.cancel("cx") is True
            assert wait_until(lambda: not q3.busy_with("cx")), "the running job must stop within seconds"
            st = {j["recording_id"]: j for j in q3.status()}
            assert st["cx"]["state"] == "cancelled" and st["cx"]["stage"] == "cancelled" and st["cx"]["error"] is None, st
            pipe = recording.read_meta(running)["pipeline"]
            assert pipe["stage"] == "cancelled" and pipe["steps_done"] == ["convert"] and pipe["error"] is None, pipe
            assert not list(running.glob("_asr_*.wav")) and not (running / "_asr_mic.json").exists()
            assert q3.cancel("cx") is False, "nothing left to cancel"
            asr.get_backend = lambda settings, name=None: FakeBackend()
            assert q3.submit(running) and q3.submit(queued)
            assert wait_until(lambda: not q3.busy_with("cx") and not q3.busy_with("cy"))
            assert recording.read_meta(running)["pipeline"]["stage"] == "done"
            assert recording.read_meta(running)["pipeline"]["steps_done"] == list(STEPS)
            assert recording.read_meta(queued)["pipeline"]["stage"] == "done"
    finally:
        globals().update(originals)
    print("pipeline selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
