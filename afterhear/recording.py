"""One recording = one folder. This module owns the folder's name and its meta.json.

The folder layout matches Pensieve's on purpose, so the pensieve-transcription skill and its recovery
commands work on Afterhear recordings unchanged:

    <recordings_dir>/<YYYY-MM-DD_HH-MM-SS>/
        mic.webm                   the user's microphone (opus); absent when the mic was off
        screen.webm                loopback of the output device, i.e. the other participants (opus)
        recording.mp3              both tracks mixed, for playback (pipeline: convert)
        transcript.json            Pensieve schema plus extra fields (pipeline: merge)
        transcripcion_completa.md  the corrected transcript (pipeline: postprocess)
        meta.json                  see META_FIELDS below
        _asr_*.wav / _asr_*.json   pipeline scratch and per-track ASR cache, safe to delete

meta.json keeps Pensieve's field names (started, duration, name, hasMic, hasScreen, isPostProcessed,
summary.{summary, actionItems, sentenceSummary}) and adds a "pipeline" object owned by afterhear.pipeline.

    python -m afterhear.recording --selftest
"""
import copy
import json
import os
import sys
import threading
from datetime import datetime
from pathlib import Path

META = "meta.json"
_lock = threading.Lock()

META_FIELDS = {
    "started": "ISO 8601 UTC, e.g. 2026-09-30T15:10:05.658Z",
    "duration": "milliseconds, int",
    "name": "human title; empty until postprocess names it",
    "hasMic": "bool: mic.webm exists and has audio",
    "hasScreen": "bool: screen.webm exists and has audio",
    "isPostProcessed": "bool: every pipeline step finished",
    "summary": "{summary: str, actionItems: [str], sentenceSummary: str}",
    "pipeline": "{stage, progress 0..1, error, steps_done: [...], timings_s: {step: s}, asr: {...}, "
                "coverage: {segments, uncovered, hallucinations}, imported: 'pensieve' | absent}",
}


def folder_name(started: datetime) -> str:
    return started.strftime("%Y-%m-%d_%H-%M-%S")


def new_folder(root: Path, started: datetime) -> Path:
    folder = Path(root) / folder_name(started)
    folder.mkdir(parents=True, exist_ok=False)
    return folder


def recording_id(folder: Path) -> str:
    return Path(folder).name


def list_folders(root: Path) -> list[Path]:
    """Every folder under root that has a meta.json, newest first by meta.started."""
    found = [p for p in Path(root).iterdir() if (p / META).is_file()] if Path(root).is_dir() else []
    return sorted(found, key=lambda p: read_meta(p).get("started", ""), reverse=True)


def read_meta(folder: Path) -> dict:
    path = Path(folder) / META
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


def _deep_merge(base: dict, patch: dict) -> dict:
    out = copy.deepcopy(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def update_meta(folder: Path, patch: dict) -> dict:
    """Deep-merge patch into meta.json and write it atomically. Returns the new meta."""
    with _lock:
        meta = _deep_merge(read_meta(folder), patch)
        path = Path(folder) / META
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
        return meta


def selftest() -> None:
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        a = new_folder(root, datetime(2026, 9, 30, 10, 10, 5))
        b = new_folder(root, datetime(2026, 10, 1, 8, 0, 0))
        assert a.name == "2026-09-30_10-10-05"
        update_meta(a, {"started": "2026-09-30T15:10:05.000Z", "pipeline": {"stage": "asr"}})
        update_meta(b, {"started": "2026-10-01T13:00:00.000Z"})
        m = update_meta(a, {"pipeline": {"progress": 0.5}})
        assert m["pipeline"] == {"stage": "asr", "progress": 0.5}, m
        assert [p.name for p in list_folders(root)] == [b.name, a.name]
        assert recording_id(a) == a.name
    print("recording selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
