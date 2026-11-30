"""Speech recognition on the GPU, behind one small interface so a model swap is a settings change.

A backend turns one 16 kHz mono wav into segments:

    Segment = {"start_ms": int, "end_ms": int, "text": str, "lang": "es" | "en" | ...}

    backend.name, backend.model       what ran, for meta.json
    backend.transcribe(wav, language_mode, progress=None) -> [Segment]   progress(0..1) as chunks finish
    backend.close()                   delete the models, gc, torch.cuda.empty_cache()

Models load lazily on the first transcribe(). `lang` is a two-letter code, or "" when the model gave none
(language_mode "auto" only).

Backends (settings.asr.backend; settings.asr.model "" means the backend's default):
    qwen3-asr       Qwen/Qwen3-ASR-1.7B + Qwen3-ForcedAligner-0.6B   asr/qwen.py      primary
    faster-whisper  large-v3, float16                                 asr/whisper.py   baseline and fallback

language_mode (settings.asr.language_mode):
    auto-es-en  per chunk, pick Spanish or English only (never Portuguese), then transcribe in it
    es | en     force one language
    auto        the model's own detection, unrestricted

Shared pieces: chunks.py (the planner), language.py (the es/en decisions), glossary.py (context terms).

    uv run python -m afterhear.asr --selftest        # every module of this package, no GPU
    uv run python -m afterhear.bench --help          # A/B benchmark of the backends

Owner: builder B2.
"""
import gc
import logging
import sys

log = logging.getLogger("afterhear.asr")


def free_gpu() -> None:
    """gc, then hand cached CUDA memory back, if torch is loaded in this process."""
    gc.collect()
    torch = sys.modules.get("torch")
    if torch is not None and torch.cuda.is_available():
        torch.cuda.empty_cache()


def _make(name: str, settings: dict, model: str):
    if name == "qwen3-asr":
        from afterhear.asr.qwen import QwenBackend
        return QwenBackend(settings, model)
    if name == "faster-whisper":
        from afterhear.asr.whisper import FasterWhisperBackend
        return FasterWhisperBackend(settings, model)
    raise ValueError(f"unknown asr backend {name!r}")


class _WithFallback:
    """The primary backend until its model fails to load; then the fallback, for good. Everything else is
    forwarded to whichever is active, so callers see one backend."""

    def __init__(self, primary, make_fallback):
        self._active, self._make_fallback, self._loaded = primary, make_fallback, False

    def load(self) -> None:
        if self._loaded:
            return
        try:
            self._active.load()
        except Exception as e:
            log.warning("asr backend %s failed to load (%s: %s); falling back", self._active.name,
                        type(e).__name__, e)
            self._active.close()
            self._active = self._make_fallback()
            self._active.load()     # if the fallback fails too, this raises
        self._loaded = True

    def transcribe(self, wav, language_mode, progress=None):
        self.load()
        return self._active.transcribe(wav, language_mode, progress)

    def close(self) -> None:
        self._active.close()

    def __getattr__(self, attr):
        return getattr(self._active, attr)


def get_backend(settings: dict, name: str | None = None):
    """The backend named by `name` or settings.asr.backend. Loads the model on first use.

    settings.asr.model applies to the configured backend only; any other name gets its own default.
    With settings.asr.fallback_backend set, a primary that cannot be built or loaded (ImportError, CUDA
    error, out of memory) is replaced by the fallback with a logged warning; it raises when both fail."""
    cfg = settings["asr"]
    primary = name or cfg["backend"]
    fallback = cfg.get("fallback_backend") or ""
    if fallback == primary:
        fallback = ""
    make_fallback = lambda: _make(fallback, settings, "")
    try:
        backend = _make(primary, settings, cfg["model"] if primary == cfg["backend"] else "")
    except Exception as e:
        if not fallback:
            raise
        log.warning("asr backend %s could not be built (%s: %s); using %s", primary, type(e).__name__, e, fallback)
        return make_fallback()
    return _WithFallback(backend, make_fallback) if fallback else backend


def selftest() -> None:
    built, loaded = [], []

    class Fake:
        def __init__(self, name, model, fail_load=False):
            self.name, self.model, self.fail_load, self.closed = name, model, fail_load, False
            built.append(self)

        def load(self):
            loaded.append(self.name)
            if self.fail_load:
                raise ImportError(f"{self.name} is not installed")

        def transcribe(self, wav, mode, progress=None):
            return [{"start_ms": 0, "end_ms": 1, "text": self.name, "lang": "es"}]

        def close(self):
            self.closed = True

    failing = {"qwen3-asr"}

    def fake_make(name, settings, model):
        if name == "boom":
            raise RuntimeError("cannot build")
        return Fake(name, model or "default-" + name, fail_load=name in failing)

    real_make, globals()["_make"] = _make, fake_make
    try:
        settings = {"asr": {"backend": "qwen3-asr", "model": "m1", "fallback_backend": "faster-whisper"}}

        # primary fails to load: the fallback answers, the primary is closed, name/model follow the fallback
        backend = get_backend(settings)
        assert backend.name == "qwen3-asr" and backend.model == "m1"
        assert backend.transcribe("x.wav", "auto-es-en")[0]["text"] == "faster-whisper"
        assert backend.name == "faster-whisper" and backend.model == "default-faster-whisper"
        assert built[0].closed and loaded == ["qwen3-asr", "faster-whisper"]
        backend.transcribe("x.wav", "es")
        assert loaded == ["qwen3-asr", "faster-whisper"], "a settled backend must not load again"

        # primary loads: the fallback is never built
        failing.clear()
        built.clear()
        backend = get_backend(settings)
        assert backend.transcribe("x.wav", "es")[0]["text"] == "qwen3-asr" and len(built) == 1

        # a named backend gets its own default model, not settings.asr.model
        assert get_backend(settings, "faster-whisper").model == "default-faster-whisper"

        # no fallback configured, or fallback == primary: the plain backend, failures raise
        failing.add("qwen3-asr")
        plain = get_backend({"asr": {**settings["asr"], "fallback_backend": ""}})
        assert isinstance(plain, Fake)
        try:
            plain.load()
        except ImportError:
            pass
        else:
            raise AssertionError("without a fallback the load error must surface")

        # construction fails: the fallback is returned; both fail: it raises
        broken = {"asr": {"backend": "boom", "model": "", "fallback_backend": "faster-whisper"}}
        assert get_backend(broken).name == "faster-whisper"
        try:
            get_backend({"asr": {**broken["asr"], "fallback_backend": "boom"}})
        except RuntimeError:
            pass
        else:
            raise AssertionError("both failing must raise")
        failing.add("faster-whisper")
        both = get_backend(settings)
        try:
            both.transcribe("x.wav", "es")
        except ImportError:
            pass
        else:
            raise AssertionError("a fallback that cannot load must raise")
    finally:
        globals()["_make"] = real_make
    print("asr selftest ok")
