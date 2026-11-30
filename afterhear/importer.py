"""Bring the recordings Pensieve already made into Afterhear.

Afterhear's folder layout is Pensieve's, so an import is a filtered copy: meta.json, transcript.json,
transcripcion_completa.md and the audio, under the same folder name. Pensieve's own derived files
(whisper-input.wav, embedding.*, *.bak*) are never copied: Afterhear rebuilds its own index. The Pensieve
folder is only ever read.

meta.json is copied last, so a copy interrupted half way leaves a folder the app does not list, and the
next run finishes it. A destination that already has a meta.json is skipped, never overwritten.

    python -m afterhear import-pensieve [--src DIR] [--limit N] [--no-index] [--reprocess]
    python -m afterhear.importer --selftest
"""
import os
import shutil
import sys
from pathlib import Path

from afterhear import config, library, pipeline, recording


def default_src() -> Path:
    """Pensieve's recordings folder: %APPDATA%/Pensieve on Windows, $XDG_DATA_HOME/Pensieve elsewhere."""
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return base / "Pensieve" / "recordings"


DEFAULT_SRC = default_src()

# meta.json last on purpose, see the module docstring.
COPY_FILES = ("transcript.json", "transcripcion_completa.md", "recording.mp3", "mic.webm", "screen.webm", "meta.json")


def import_folder(src: Path, dst_root: Path) -> Path | None:
    """Copy one Pensieve folder. Returns the new folder, or None when it was already imported."""
    dst = Path(dst_root) / src.name
    if (dst / recording.META).exists():
        return None
    dst.mkdir(parents=True, exist_ok=True)
    for name in COPY_FILES:
        if (src / name).is_file():
            shutil.copy2(src / name, dst / name)
    done = ["convert", "asr", "merge"]
    if (dst / "transcripcion_completa.md").exists():
        done.append("postprocess")
    recording.update_meta(dst, {"pipeline": {"imported": "pensieve", "stage": "imported", "steps_done": done}})
    return dst


def import_all(src: Path, dst_root: Path, limit: int | None = None) -> list[Path]:
    """Import newest first until `limit` folders were newly copied (already-present ones do not count)."""
    imported = []
    for folder in recording.list_folders(src):
        if limit is not None and len(imported) >= limit:
            break
        new = import_folder(folder, dst_root)
        if new:
            imported.append(new)
    return imported


def run(settings: dict, src: Path | None = None, limit: int | None = None, index: bool = True,
        reprocess: bool = False) -> list[Path]:
    """The import-pensieve command: copy, then index each copy (or run the whole pipeline forced)."""
    src = Path(src) if src else default_src()
    if not src.is_dir():
        raise SystemExit(f"Pensieve recordings folder not found: {src}")
    imported = import_all(src, config.recordings_dir(settings), limit)
    print(f"imported {len(imported)} recording(s) from {src}")
    for folder in imported:
        print(f"  {folder.name}")
    if reprocess:
        for folder in imported:
            print(f"reprocessing {folder.name}")
            pipeline.process(folder, settings, force=True,
                             on_progress=lambda stage, p: print(f"  {stage} {p:.0%}"))
            error = recording.read_meta(folder).get("pipeline", {}).get("error")
            print(f"  -> {'error: ' + error if error else 'done'}")
    elif index and imported:
        index_all(settings, imported)
    return imported


def index_all(settings: dict, folders: list[Path]) -> None:
    try:
        lib = library.Library(config.db_path(), settings)
    except NotImplementedError:
        print("library is still a stub: skipping the index (run `python -m afterhear reindex` later)")
        return
    for folder in folders:
        try:
            print(f"indexed {folder.name}: {lib.index_recording(folder)} windows")
        except NotImplementedError:
            print("library is still a stub: skipping the index (run `python -m afterhear reindex` later)")
            return
        except Exception as exc:
            print(f"index failed for {folder.name}: {exc}")


def selftest() -> None:
    import json
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        src, dst = Path(tmp) / "pensieve", Path(tmp) / "dst"
        for name, started, extra in (
            ("2026-9-1_8-0-0", "2026-09-01T12:00:00.000Z", ["transcripcion_completa.md", "recording.mp3"]),
            ("2026-9-2_8-0-0", "2026-09-02T12:00:00.000Z", ["screen.webm", "whisper-input.wav", "embedding.bin",
                                                            "embedding.json", "meta.json.bak-x", "transcript.json.bak"]),
            ("2026-9-3_8-0-0", "2026-09-03T12:00:00.000Z", ["recording.mp3"]),
        ):
            folder = src / name
            folder.mkdir(parents=True)
            (folder / "meta.json").write_text(json.dumps({"started": started, "duration": 5}), encoding="utf-8")
            (folder / "transcript.json").write_text("{}", encoding="utf-8")
            for f in extra:
                (folder / f).write_bytes(b"x")
        (src / "no-meta").mkdir()           # not a recording
        (src / "no-meta" / "recording.mp3").write_bytes(b"x")

        first = import_all(src, dst, limit=2)
        assert [p.name for p in first] == ["2026-9-3_8-0-0", "2026-9-2_8-0-0"], first   # newest first
        copied = sorted(p.name for p in (dst / "2026-9-2_8-0-0").iterdir())
        assert copied == ["meta.json", "screen.webm", "transcript.json"], copied     # derived files stay home
        m = recording.read_meta(dst / "2026-9-2_8-0-0")
        assert m["duration"] == 5 and m["pipeline"] == {
            "imported": "pensieve", "stage": "imported", "steps_done": ["convert", "asr", "merge"]}, m
        assert not (dst / "no-meta").exists()

        second = import_all(src, dst)      # the two present are skipped, the third arrives
        assert [p.name for p in second] == ["2026-9-1_8-0-0"], second
        m = recording.read_meta(dst / "2026-9-1_8-0-0")
        assert m["pipeline"]["steps_done"] == ["convert", "asr", "merge", "postprocess"], m
        assert import_all(src, dst) == []

        # an interrupted copy (no meta.json yet) is finished, not skipped
        partial = dst / "2026-9-4_8-0-0"
        (src / "2026-9-4_8-0-0").mkdir()
        (src / "2026-9-4_8-0-0" / "meta.json").write_text(json.dumps({"started": "2026-09-04T12:00:00Z"}))
        partial.mkdir()
        (partial / "recording.mp3").write_bytes(b"half")
        assert [p.name for p in import_all(src, dst)] == ["2026-9-4_8-0-0"]
        assert (partial / "meta.json").exists()
        assert sorted(p.name for p in src.iterdir() if p.is_dir()) == [
            "2026-9-1_8-0-0", "2026-9-2_8-0-0", "2026-9-3_8-0-0", "2026-9-4_8-0-0", "no-meta"], "src untouched"
    print("importer selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
