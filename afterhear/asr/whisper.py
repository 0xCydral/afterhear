"""faster-whisper backend: large-v3 in float16 on CUDA. The baseline the qwen3-asr backend is measured against.

On Windows CTranslate2 opens cublas64_12.dll and cudnn64_9.dll by name through PATH, and torch's wheel ships
exactly those, so torch's lib directory goes on PATH (and the DLL search path) before faster_whisper is
imported. On Linux the same library directories hold the .so files CTranslate2 needs, so they are preloaded
globally instead. torch itself is not imported: this process keeps no CUDA context of its own besides
CTranslate2's.

Each chunk is decoded on its own with beam_size 5 and condition_on_previous_text=False, which is what stops
whisper's repetition loops from carrying over. Language: auto-es-en calls detect_language on the chunk and
takes the likelier of es and en; es | en force it; auto leaves the choice to the model.

    uv run python -m afterhear.asr --selftest
"""
import importlib.util
import logging
import os
import sys
from pathlib import Path

from afterhear.asr import free_gpu
from afterhear.asr.chunks import plan_chunks, read_wav
from afterhear.asr.language import check_mode, pick_es_en

log = logging.getLogger("afterhear.asr")

NAME = "faster-whisper"
DEFAULT_MODEL = "large-v3"
BEAM_SIZE = 5


def _cuda_lib_dirs(lib: Path) -> list[Path]:
    """torch/lib plus the pip nvidia/*/lib dirs beside it, where cuBLAS and cuDNN may live."""
    dirs = [lib] if lib.is_dir() else []
    nvidia = lib.parent.parent / "nvidia"   # site-packages/nvidia, sibling of site-packages/torch
    if nvidia.is_dir():
        dirs += sorted(p / "lib" for p in nvidia.iterdir() if (p / "lib").is_dir())
    return dirs


def expose_cuda_dlls() -> None:
    spec = importlib.util.find_spec("torch")
    lib = Path(spec.submodule_search_locations[0]) / "lib" if spec and spec.submodule_search_locations else None
    if lib is None or not lib.is_dir():
        return
    if sys.platform == "win32":
        if str(lib) in os.environ.get("PATH", "").split(os.pathsep):
            return
        os.environ["PATH"] = str(lib) + os.pathsep + os.environ.get("PATH", "")
        os.add_dll_directory(str(lib))
        return
    # Linux: LD_LIBRARY_PATH is read at process start, so preload the libraries CTranslate2 will ask for.
    import ctypes
    for directory in _cuda_lib_dirs(lib):
        for pattern in ("libcublas.so*", "libcudnn.so*", "libcublasLt.so*"):
            for path in sorted(directory.glob(pattern)):
                try:
                    ctypes.CDLL(str(path), mode=ctypes.RTLD_GLOBAL)
                except OSError:
                    pass


class FasterWhisperBackend:
    name = NAME

    def __init__(self, settings: dict, model: str = ""):
        self.model = model or DEFAULT_MODEL
        self.device = settings["asr"]["device"]
        self.context_terms: list[str] = []      # whisper takes no context; present so callers can read it
        self.chunk_log: list[dict] = []         # one entry per chunk of the last transcribe(), for the bench
        self._model = None

    def load(self) -> None:
        if self._model is not None:
            return
        expose_cuda_dlls()
        from faster_whisper import WhisperModel
        cuda = self.device == "cuda"
        self._model = WhisperModel(self.model, device="cuda" if cuda else "cpu",
                                   compute_type="float16" if cuda else "int8")

    def close(self) -> None:
        self._model = None
        free_gpu()

    def transcribe(self, wav, language_mode: str, progress=None) -> list[dict]:
        check_mode(language_mode)
        progress = progress or (lambda fraction: None)
        self.load()
        samples = read_wav(wav)
        chunks = plan_chunks(samples)
        self.chunk_log = [{"start_ms": c.start_ms, "end_ms": c.end_ms, "lang": "", "detected": "",
                           "silent": c.silent} for c in chunks]
        segments = []
        for i, chunk in enumerate(chunks):
            if not chunk.silent:
                audio = samples[chunk.start:chunk.end]
                language, top = self._language(audio, language_mode)
                found, info = self._model.transcribe(audio, language=language, beam_size=BEAM_SIZE,
                                                     condition_on_previous_text=False, vad_filter=False)
                lang = language or info.language
                for seg in found:
                    text = seg.text.strip()
                    if text:
                        start = min(chunk.start_ms + round(seg.start * 1000), chunk.end_ms)
                        end = min(max(chunk.start_ms + round(seg.end * 1000), start), chunk.end_ms)
                        segments.append({"start_ms": start, "end_ms": end, "text": text, "lang": lang})
                self.chunk_log[i].update(lang=lang, detected=top if top and top != lang else "")
            progress((i + 1) / len(chunks))
        return segments

    def _language(self, audio, mode: str) -> tuple[str | None, str]:
        """(language to decode in, the model's own top language), the second only in auto-es-en."""
        if mode in ("es", "en"):
            return mode, ""
        if mode == "auto":
            return None, ""
        top, _, probs = self._model.detect_language(audio)
        return pick_es_en(dict(probs)), top


def selftest() -> None:
    import tempfile
    from types import SimpleNamespace

    import numpy as np
    import soundfile as sf

    class FakeModel:
        def __init__(self):
            self.detected, self.decoded = [], []

        def detect_language(self, audio):
            self.detected.append(len(audio))
            return "pt", 0.6, [("pt", 0.6), ("es", 0.3), ("en", 0.1)]

        def transcribe(self, audio, language=None, **kw):
            self.decoded.append((language, kw))
            seg = [SimpleNamespace(text="  hola que tal ", start=0.5, end=2.0), SimpleNamespace(text=" ", start=2, end=3)]
            return iter(seg), SimpleNamespace(language=language or "pt")

    sr = 16000
    rng = np.random.default_rng(2)
    audio = np.concatenate([(rng.standard_normal(20 * sr) * 0.1).astype(np.float32), np.zeros(20 * sr, dtype=np.float32)])
    settings = {"asr": {"device": "cuda"}}
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "a.wav"
        sf.write(wav, audio, sr, subtype="PCM_16")

        def run(mode):
            backend = FasterWhisperBackend(settings)
            backend._model = FakeModel()
            seen = []
            segs = backend.transcribe(wav, mode, seen.append)
            assert seen[-1] == 1.0 and seen == sorted(seen), seen
            return backend, segs

        backend, segs = run("auto-es-en")     # the model's top language is Portuguese; es beats en, so es is used
        assert [(s["lang"], s["text"], s["start_ms"], s["end_ms"]) for s in segs] == [("es", "hola que tal", 500, 2000)]
        assert backend._model.decoded[0][0] == "es" and backend._model.decoded[0][1]["beam_size"] == 5
        assert backend._model.decoded[0][1]["condition_on_previous_text"] is False
        assert len(backend._model.detected) == 1 and len(backend._model.decoded) == 1, "silent chunk was sent"
        assert backend.chunk_log[0]["lang"] == "es" and backend.chunk_log[0]["detected"] == "pt"
        assert backend.chunk_log[1]["silent"] and backend.chunk_log[1]["lang"] == ""

        backend, segs = run("en")
        assert segs[0]["lang"] == "en" and backend._model.detected == [], "forced mode must not detect"
        backend, segs = run("auto")
        assert backend._model.decoded[0][0] is None and segs[0]["lang"] == "pt"
    print("whisper selftest ok")
