"""Settings and paths for Afterhear.

Everything the app persists lives under one home directory: settings.json, the recordings folder, the
search index and the log. The home is %APPDATA%/Afterhear on Windows and $XDG_DATA_HOME/Afterhear
(default ~/.local/share/Afterhear) elsewhere, unless AFTERHEAR_HOME points elsewhere, which is how tests
and live checks run without touching real data.

A data folder from before the rename keeps being used: when <base>/Afterhear does not exist yet and
<base>/Pensadero does, the home is <base>/Pensadero, so an existing library opens where it was.

Settings are a plain dict deep-merged over DEFAULTS, so an old settings file with a missing key falls back
to the default instead of crashing.

    python -m afterhear.config --selftest
"""
import copy
import json
import os
import sys
from pathlib import Path

APP_DIR = "Afterhear"
LEGACY_DIR = "Pensadero"   # the data folder name from before the rename


def _base() -> Path:
    """The platform's data directory: %APPDATA%, else $XDG_DATA_HOME, else ~/.local/share."""
    if sys.platform == "win32":
        return Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")


def _pick_dir(base: Path) -> Path:
    """base/Afterhear, unless it is absent and base/Pensadero exists: then the pre-rename folder."""
    app, legacy = base / APP_DIR, base / LEGACY_DIR
    return legacy if not app.exists() and legacy.exists() else app


def home() -> Path:
    if os.environ.get("AFTERHEAR_HOME"):
        return Path(os.environ["AFTERHEAR_HOME"])
    return _pick_dir(_base())


DEFAULTS = {
    "recordings_dir": "",            # empty means <home>/recordings
    "user_name": "Me",              # the person behind the mic track
    "recorder": {
        "mic_device": None,         # device NAME (exact, else substring), never an index; None = system default input
        "mic_fallback": None,       # optional second device NAME; then the system default
        "output_device": None,       # None = system default output (its loopback/monitor is the system track)
        "record_mic": True,
        "record_system": True,
        "bitrate": "64k",            # opus bitrate for mic.webm / screen.webm
    },
    "asr": {
        "backend": "qwen3-asr",          # qwen3-asr | faster-whisper, see afterhear/asr/__init__.py
        "model": "",                     # empty = the backend's default model
        "fallback_backend": "faster-whisper",   # used when the primary fails to load; empty = none
        "language_mode": "auto-es-en",   # auto-es-en | es | en | auto
        "device": "auto",            # auto | cuda | cpu: auto is the GPU when there is one (NVIDIA CUDA or AMD ROCm), see afterhear/asr/__init__.py
        "use_glossary": True,        # qwen3-asr: bias decoding with bundled and custom rule terms
    },
    "embeddings": {
        "base_url": "http://127.0.0.1:11434/v1",  # local OpenAI-compatible embeddings endpoint
        "model": "nomic-embed-text",
    },
    "llm": {
        "base_url": "https://api.openai.com/v1",  # any OpenAI-compatible chat endpoint
        "model": "gpt-4o-mini",
        "api_key_file": "",          # optional key file, read only for 127.0.0.1 / localhost; empty = none
        "timeout_s": 300,
    },
    "postprocess": {
        "rules_path": "",            # optional Markdown file appended to the bundled correction rules
    },
    "pipeline": {
        "auto_process": True,        # run the pipeline as soon as a recording stops
    },
    "server": {"host": "127.0.0.1", "port": 8765},
}

# Keys of older settings files, mapped to what replaced them: ("section", "old key", "new key").
_MOVED = (("postprocess", "skill_path", "rules_path"), ("asr", "context_from_skill", "use_glossary"))


def _merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for key, value in over.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _merge(out[key], value)
        else:
            out[key] = value
    return out


def _migrate(saved: dict) -> dict:
    """A pre-release settings file keeps working: a moved key carries its value over unless the new key is
    already set, then the old key is dropped."""
    out = copy.deepcopy(saved)
    for section, old, new in _MOVED:
        values = out.get(section)
        if not isinstance(values, dict) or old not in values:
            continue
        moved = values.pop(old)
        values.setdefault(new, moved)
    return out


def settings_path() -> Path:
    return home() / "settings.json"


def load() -> dict:
    path = settings_path()
    saved = _migrate(json.loads(path.read_text(encoding="utf-8"))) if path.exists() else {}
    return _merge(DEFAULTS, saved)


def save(settings: dict) -> None:
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(settings, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def recordings_dir(settings: dict) -> Path:
    path = Path(settings["recordings_dir"]).expanduser() if settings["recordings_dir"] else home() / "recordings"
    path.mkdir(parents=True, exist_ok=True)
    return path


def db_path() -> Path:
    return home() / "library.db"


def log_path() -> Path:
    path = home() / "logs" / "afterhear.log"
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def selftest() -> None:
    import shutil
    import tempfile
    saved = {k: os.environ.pop(k, None) for k in ("AFTERHEAR_HOME", "APPDATA", "XDG_DATA_HOME")}
    try:
        # The default path depends on which data folders a machine already has, so every assertion below runs on a
        # fresh base: APPDATA on Windows, XDG_DATA_HOME elsewhere. That keeps the test true on a clean machine and
        # on one that still holds a pre-rename Pensadero folder.
        base = Path(tempfile.mkdtemp())
        try:
            if sys.platform == "win32":
                os.environ["APPDATA"] = str(base)
                assert _base() == base, _base()
            else:
                os.environ["XDG_DATA_HOME"] = str(base)   # kept for every assertion below: home() reads it too
                assert _base() == base, _base()
            assert home() == base / "Afterhear", home()
            assert DEFAULTS["embeddings"]["base_url"] == "http://127.0.0.1:11434/v1"
            assert DEFAULTS["embeddings"]["model"] == "nomic-embed-text"
            assert DEFAULTS["llm"]["base_url"] == "https://api.openai.com/v1"
            assert DEFAULTS["llm"]["model"] == "gpt-4o-mini" and DEFAULTS["llm"]["api_key_file"] == ""
            assert DEFAULTS["postprocess"]["rules_path"] == ""
            assert DEFAULTS["user_name"] == "Me"
            assert DEFAULTS["recorder"]["mic_device"] is None and DEFAULTS["recorder"]["mic_fallback"] is None
            assert DEFAULTS["asr"]["use_glossary"] is True
            assert DEFAULTS["asr"]["device"] == "auto", "auto keeps a CPU box and an AMD box both working out of the box"

            # the pre-rename data folder is still used, and only while no Afterhear folder exists
            assert _pick_dir(base) == base / "Afterhear", _pick_dir(base)   # neither -> the new name
            (base / "Pensadero").mkdir()                                    # only the old folder -> keep using it
            assert _pick_dir(base) == base / "Pensadero", _pick_dir(base)
            assert home() == base / "Pensadero", home()
            (base / "Afterhear").mkdir()                                    # both -> the new one wins
            assert _pick_dir(base) == base / "Afterhear", _pick_dir(base)
            assert home() == base / "Afterhear", home()
            (base / "Afterhear").rmdir()                                    # back to only the old folder
            assert home() == base / "Pensadero", f"home() applies the same rule through the environment: {home()}"
        finally:
            shutil.rmtree(base, ignore_errors=True)
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["AFTERHEAR_HOME"] = tmp
        assert load() == DEFAULTS
        settings_path().write_text(json.dumps({"asr": {"model": "x"}, "user_name": "Y"}), encoding="utf-8")
        s = load()
        assert s["asr"]["model"] == "x" and s["asr"]["device"] == "auto" and s["user_name"] == "Y"
        save(s)
        assert load() == s
        assert recordings_dir(s) == Path(tmp) / "recordings" and recordings_dir(s).is_dir()

        # a settings file from before the rules change: the old keys carry their values over and are dropped
        old = {"asr": {"context_from_skill": False, "model": "x2"},
               "postprocess": {"skill_path": "~/my-rules.md"}}
        settings_path().write_text(json.dumps(old), encoding="utf-8")
        m = load()
        assert m["postprocess"] == {"rules_path": "~/my-rules.md"}, m["postprocess"]
        assert m["asr"]["use_glossary"] is False and "context_from_skill" not in m["asr"] and m["asr"]["model"] == "x2"
        assert "skill_path" not in m["postprocess"] and "skill_path" not in _migrate(old)["postprocess"]
        # a saved explicit device is kept as it is: "cuda" and "cpu" predate "auto" and need no migration
        settings_path().write_text(json.dumps({"asr": {"device": "cuda"}}), encoding="utf-8")
        assert load()["asr"]["device"] == "cuda"
        settings_path().write_text(json.dumps({"asr": {"device": "cpu"}}), encoding="utf-8")
        assert load()["asr"]["device"] == "cpu"
        # a file that already has the new keys keeps them, and a new key alone is left as it is
        settings_path().write_text(json.dumps({"postprocess": {"skill_path": "/old.md", "rules_path": "/new.md"},
                                               "asr": {"use_glossary": True, "context_from_skill": False}}), encoding="utf-8")
        m = load()
        assert m["postprocess"] == {"rules_path": "/new.md"} and m["asr"]["use_glossary"] is True
        settings_path().write_text(json.dumps({"asr": {"use_glossary": False}}), encoding="utf-8")
        assert load()["asr"]["use_glossary"] is False
    print("config selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
