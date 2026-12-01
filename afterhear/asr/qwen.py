"""qwen3-asr backend: Qwen3-ASR-1.7B plus Qwen3-ForcedAligner-0.6B for word timestamps.

It runs on the `qwen_asr` package's transformers backend (its vLLM and streaming paths are Linux-only).
Chunks come from asr.chunks, at most 30 s each, well under the aligner's 180 s limit, and go to the model in
batches of 8 that halve on a CUDA out-of-memory error. Each batch is decoded first and aligned second, by
calling the aligner directly, so one chunk the aligner chokes on costs that chunk its timestamps (it becomes
one segment) instead of the whole batch its text.

Language: auto-es-en decodes with language=None, then re-runs every chunk detected as neither Spanish nor
English with language="Spanish". es | en force the language; auto leaves the model's detection alone.
Context: the terms of asr.glossary, built from the bundled correction rules and an optional custom rules file,
read at the start of each transcribe() when asr.use_glossary is on.

    uv run python -m afterhear.asr --selftest
"""
import logging
import sys
import unicodedata
from types import SimpleNamespace

import numpy as np
import torch

from afterhear.asr import free_gpu
from afterhear.asr import resolve_device as _resolve_device
from afterhear.asr.chunks import SAMPLE_RATE, plan_chunks, read_wav
from afterhear.asr.glossary import load_terms
from afterhear.asr.language import check_mode, needs_spanish_rerun

log = logging.getLogger("afterhear.asr")

NAME = "qwen3-asr"
DEFAULT_MODEL = "Qwen/Qwen3-ASR-1.7B"
ALIGNER_MODEL = "Qwen/Qwen3-ForcedAligner-0.6B"
BATCH = 8
MAX_NEW_TOKENS = 512     # 30 s of dense speech is about 300 tokens; the cap only bounds a repetition loop
MAX_GAP_S = 0.8          # a longer pause between two words starts a new segment

FORCED = {"es": "Spanish", "en": "English"}
CODES = {
    "Chinese": "zh", "English": "en", "Cantonese": "zh", "Arabic": "ar", "German": "de", "French": "fr",
    "Spanish": "es", "Portuguese": "pt", "Indonesian": "id", "Italian": "it", "Korean": "ko", "Russian": "ru",
    "Thai": "th", "Vietnamese": "vi", "Japanese": "ja", "Turkish": "tr", "Hindi": "hi", "Malay": "ms",
    "Dutch": "nl", "Swedish": "sv", "Danish": "da", "Finnish": "fi", "Polish": "pl", "Czech": "cs",
    "Filipino": "tl", "Persian": "fa", "Greek": "el", "Romanian": "ro", "Hungarian": "hu", "Macedonian": "mk",
}


def lang_code(name: str) -> str:
    """Qwen's language name ("Spanish") as a two-letter code; "" when the model gave none."""
    return CODES.get(name, "")


def pick_dtype(device: str):
    """bfloat16 on a GPU that supports it (RDNA3/RDNA4 and CUDA), float16 otherwise, float32 on the CPU. An
    unsupported bf16 is a convolution or matmul error deep in transformers, so ask first; the probe itself is
    one SysFS/bindgen read on a ROCm build too, so a failure there only costs float16."""
    if device != "cuda":
        return torch.float32
    try:
        return torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    except Exception:
        return torch.float16

def _kept(token: str) -> bool:
    """The aligner keeps a whitespace token when it has a letter, a digit or an apostrophe."""
    return any(unicodedata.category(c)[0] in "LN" or c == "'" for c in token)


def split_text(text: str, times: list[tuple[float, float]], max_gap_s: float = MAX_GAP_S):
    """[(start_s, end_s, text)] sentences from a chunk's text and its per-word (start_s, end_s).

    The aligner returns one item per whitespace token that has a letter or digit, punctuation stripped, so
    the tokens of `text` are matched to the items by position and the sentence ends are read from the
    punctuation still on the text. Returns None when the counts disagree (CJK splitting, an odd token):
    the caller then keeps the chunk as one segment.
    """
    words = [t for t in text.split() if _kept(t)]
    if not words or len(words) != len(times):
        return None
    out, first = [], 0
    for i, word in enumerate(words):
        last = i == len(words) - 1
        sentence_end = word.rstrip("\"'»”’)]").endswith((".", "?", "!"))
        if last or sentence_end or times[i + 1][0] - times[i][1] > max_gap_s:
            out.append((times[first][0], max(times[i][1], times[first][0]), " ".join(words[first:i + 1])))
            first = i + 1
    return out


class QwenBackend:
    name = NAME

    def __init__(self, settings: dict, model: str = ""):
        cfg = settings["asr"]
        self.model = model or DEFAULT_MODEL
        # "auto" is settled once, when the backend is built. Read through the package, so a test can patch it.
        self.device = _resolve_device(cfg["device"])
        self.rules_path = settings["postprocess"].get("rules_path", "") if cfg.get("use_glossary") else ""
        self.context_terms: list[str] = []
        self.chunk_log: list[dict] = []     # one entry per chunk of the last transcribe(), for the bench
        self._asr = None
        self._batch = BATCH

    def load(self) -> None:
        if self._asr is not None:
            return
        from qwen_asr import Qwen3ASRModel
        cuda = self.device == "cuda"
        kwargs = {"dtype": pick_dtype(self.device), "device_map": "cuda:0" if cuda else "cpu"}
        self._asr = Qwen3ASRModel.from_pretrained(
            self.model, max_new_tokens=MAX_NEW_TOKENS, max_inference_batch_size=BATCH,
            forced_aligner=ALIGNER_MODEL, forced_aligner_kwargs=dict(kwargs), **kwargs)

    def close(self) -> None:
        self._asr = None
        free_gpu()

    def transcribe(self, wav, language_mode: str, progress=None) -> list[dict]:
        check_mode(language_mode)
        progress = progress or (lambda fraction: None)
        self.load()
        self.context_terms = load_terms(self.rules_path) if self.rules_path else []
        samples = read_wav(wav)
        chunks = plan_chunks(samples)
        self.chunk_log = [{"start_ms": c.start_ms, "end_ms": c.end_ms, "lang": "", "detected": "",
                           "silent": c.silent} for c in chunks]
        todo = [i for i, c in enumerate(chunks) if not c.silent]
        done, pos, segments = len(chunks) - len(todo), 0, []
        progress(done / len(chunks) if chunks else 1.0)
        while pos < len(todo):
            ids = todo[pos:pos + self._batch]
            try:
                results = self._run_batch([samples[chunks[i].start:chunks[i].end] for i in ids], language_mode)
            except torch.cuda.OutOfMemoryError:
                results = None
            if results is None:
                free_gpu()
                if len(ids) == 1:
                    raise torch.cuda.OutOfMemoryError("out of memory with a batch of one 30 s chunk")
                self._batch = max(1, len(ids) // 2)
                log.warning("qwen3-asr: out of GPU memory, batch size now %d", self._batch)
                continue
            for i, r in zip(ids, results):
                self.chunk_log[i].update(lang=lang_code(r["name"]), detected=r["detected"])
                segments += self._segments(chunks[i], r)
            pos += len(ids)
            done += len(ids)
            progress(done / len(chunks))
        return segments

    def _run_batch(self, wavs: list[np.ndarray], mode: str) -> list[dict]:
        context = ", ".join(self.context_terms)
        audio = [(w, SAMPLE_RATE) for w in wavs]
        forced = FORCED.get(mode)
        res = self._asr.transcribe(audio=audio, context=context, language=[forced] * len(wavs))
        out = [{"name": r.language, "text": r.text.strip(), "detected": ""} for r in res]
        if mode == "auto-es-en":
            redo = [i for i, o in enumerate(out) if needs_spanish_rerun(lang_code(o["name"]), o["text"])]
            if redo:
                again = self._asr.transcribe(audio=[audio[i] for i in redo], context=context, language="Spanish")
                for i, r in zip(redo, again):
                    out[i] = {"name": "Spanish", "text": r.text.strip(), "detected": out[i]["name"] or "unknown"}
        for o, times in zip(out, self._align(wavs, out)):
            o["times"] = times
        return out

    def _align(self, wavs: list[np.ndarray], decoded: list[dict]) -> list:
        """Per-word (start_s, end_s) for each decoded chunk, None where there is no text or alignment failed."""
        times: list = [None] * len(wavs)
        live = [i for i, o in enumerate(decoded) if o["text"]]
        if not live:
            return times

        def align(ids):
            res = self._asr.forced_aligner.align(
                audio=[(wavs[i], SAMPLE_RATE) for i in ids], text=[decoded[i]["text"] for i in ids],
                language=[decoded[i]["name"] for i in ids])
            return [[(it.start_time, it.end_time) for it in r.items] for r in res]

        try:
            for i, t in zip(live, align(live)):
                times[i] = t
        except torch.cuda.OutOfMemoryError:
            raise
        except Exception as e:
            log.warning("qwen3-asr: forced alignment failed for a batch (%s); retrying chunk by chunk", e)
            for i in live:
                try:
                    times[i] = align([i])[0]
                except torch.cuda.OutOfMemoryError:
                    raise
                except Exception as e2:
                    log.warning("qwen3-asr: a chunk has no timestamps (%s)", e2)
        return times

    @staticmethod
    def _segments(chunk, result: dict) -> list[dict]:
        text, lang = result["text"], lang_code(result["name"])
        if not text:
            return []
        parts = split_text(text, result["times"]) if result["times"] else None
        if parts is None:
            parts = [(0.0, (chunk.end_ms - chunk.start_ms) / 1000, text)]
        segments = []
        for start_s, end_s, sentence in parts:
            start = min(chunk.start_ms + round(start_s * 1000), chunk.end_ms)
            end = min(max(chunk.start_ms + round(end_s * 1000), start), chunk.end_ms)
            segments.append({"start_ms": start, "end_ms": end, "text": sentence.strip(), "lang": lang})
        return [s for s in segments if s["text"]]


def _fake_asr(calls: list, oom_over: int = 0):
    """A stand-in for Qwen3ASRModel. The chunk's loudness says what it 'contains': 0.1 English, 0.2 Portuguese
    when language is None and Spanish when it is forced, as the real model did on this user's audio."""
    def decode(audio, context="", language=None):
        langs = language if isinstance(language, list) else [language] * len(audio)
        calls.append((len(audio), tuple(langs)))
        if oom_over and len(audio) > oom_over:
            raise torch.cuda.OutOfMemoryError("fake oom")
        out = []
        for (w, _), forced in zip(audio, langs):
            level = round(float(np.abs(w).max()), 1)
            if level == 0.1:
                out.append(SimpleNamespace(language=forced or "English", text="hello there. how are you "))
            elif forced:
                out.append(SimpleNamespace(language=forced, text="hola que tal. todo bien"))
            else:
                out.append(SimpleNamespace(language="Portuguese", text="ola tudo bem"))
        return out

    def align(audio, text, language):
        return [SimpleNamespace(items=[SimpleNamespace(start_time=k * 0.5, end_time=k * 0.5 + 0.4)
                                       for k, _ in enumerate(t.split())]) for t in text]

    return SimpleNamespace(transcribe=decode, forced_aligner=SimpleNamespace(align=align))


def selftest() -> None:
    import tempfile
    from pathlib import Path

    import soundfile as sf
    from qwen_asr.inference.utils import SUPPORTED_LANGUAGES

    assert set(CODES) == set(SUPPORTED_LANGUAGES) and all(len(c) == 2 for c in CODES.values())
    assert lang_code("Spanish") == "es" and lang_code("English") == "en" and lang_code("") == ""

    # words -> sentences: punctuation ends one, a gap over 0.8 s ends one, the last word always closes one
    text = "hello there. how are you doing today so far — fine"
    times = [(0, .3), (.4, .8), (.9, 1.2), (1.3, 1.5), (1.6, 1.8), (1.9, 2.2), (2.3, 2.5), (2.6, 2.8),
             (2.9, 3.0), (4.2, 4.8)]
    assert len([t for t in text.split() if _kept(t)]) == len(times)
    got = split_text(text, times)
    assert got == [(0, .8, "hello there."), (.9, 3.0, "how are you doing today so far"), (4.2, 4.8, "fine")], got
    assert split_text("¿Qué tal? Bien, gracias!", [(0, 1), (1, 2), (2, 3), (3, 4)]) == [
        (0, 2, "¿Qué tal?"), (2, 4, "Bien, gracias!")]
    assert split_text('dijo "ok." y siguió', [(0, 1), (1, 2), (2, 3), (3, 4)])[0][2] == 'dijo "ok."'
    assert split_text("a b c", [(0, 1)]) is None, "count mismatch must fall back"
    assert split_text("— ...", []) is None

    # backend against a fake model: a 20 s English chunk, a 20 s "Portuguese" chunk, 20 s of digital silence
    sr = SAMPLE_RATE
    rng = np.random.default_rng(1)
    noise = lambda n, level: (np.sign(rng.standard_normal(n)) * level).astype(np.float32)
    # the 30 ms holes sit exactly on the planner's frame grid (12 s after the previous cut), so each is a cut
    hole = np.zeros(480, dtype=np.float32)
    audio = np.concatenate([noise(318240, 0.1), hole, noise(318000, 0.2), hole, np.zeros(20 * sr, dtype=np.float32)])
    settings = {"asr": {"device": "cuda", "use_glossary": False}, "postprocess": {"rules_path": ""}}
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "a.wav"
        sf.write(wav, audio, sr, subtype="PCM_16")

        def run(mode, oom_over=0):
            calls, seen = [], []
            backend = QwenBackend(settings)
            backend._asr = _fake_asr(calls, oom_over)
            segs = backend.transcribe(wav, mode, seen.append)
            assert seen == sorted(seen) and seen[-1] == 1.0, seen
            return backend, segs, calls

        backend, segs, calls = run("auto-es-en")
        assert [c["silent"] for c in backend.chunk_log] == [False, False, True], backend.chunk_log
        assert [c["lang"] for c in backend.chunk_log] == ["en", "es", ""]
        assert [c["detected"] for c in backend.chunk_log] == ["", "Portuguese", ""]
        assert calls == [(2, (None, None)), (1, ("Spanish",))], calls
        assert [(s["lang"], s["text"]) for s in segs] == [
            ("en", "hello there."), ("en", "how are you"), ("es", "hola que tal."), ("es", "todo bien")], segs
        assert segs[2]["start_ms"] == backend.chunk_log[1]["start_ms"] and segs[0]["start_ms"] == 0
        assert all(a["end_ms"] <= b["start_ms"] + 1 for a, b in zip(segs, segs[1:])), "segments overlap"

        backend, segs, calls = run("auto")
        assert calls == [(2, (None, None))] and [c["lang"] for c in backend.chunk_log] == ["en", "pt", ""]
        backend, segs, calls = run("es")
        assert calls == [(2, ("Spanish", "Spanish"))] and {s["lang"] for s in segs} == {"es"}, calls
        assert run("en")[2] == [(2, ("English", "English"))]

        backend, segs, calls = run("auto-es-en", oom_over=1)   # OOM on a batch of 2: batch drops to 1 and retries
        assert backend._batch == 1 and calls[0] == (2, (None, None)) and calls[1] == (1, (None,)), calls
        assert [s["text"] for s in segs][-1] == "todo bien", segs

        # device and dtype: "auto" is resolved once, at build; the dtype asks the GPU and falls back safely
        import types
        fake = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: True, is_bf16_supported=lambda: True),
                                     bfloat16=torch.bfloat16, float16=torch.float16, float32=torch.float32)
        import afterhear.asr as asr_pkg
        real_cuda, real_ver, real_lookup = torch.cuda, torch.version, asr_pkg._torch
        def switch():
            globals()["_resolve_device"] = asr_pkg.resolve_device
        try:
            torch.cuda, torch.version = fake.cuda, types.SimpleNamespace(hip=None, cuda="12.8")
            asr_pkg._torch = lambda: fake      # resolve_device asks the package, not this module's import
            switch()
            auto = QwenBackend({"asr": {"device": "auto", "use_glossary": False}, "postprocess": {}})
            assert auto.device == "cuda" and pick_dtype(auto.device) == torch.bfloat16
            fake.cuda.is_bf16_supported = lambda: False
            assert pick_dtype("cuda") == torch.float16, "an RDNA2 card has no bf16: float16"
            fake.cuda.is_bf16_supported = lambda: (_ for _ in ()).throw(RuntimeError("probe failed"))
            assert pick_dtype("cuda") == torch.float16, "a failing probe must not stop the model"
            assert pick_dtype("cpu") == torch.float32
            torch.version.hip = "7.2.1"         # a ROCm build answers through the same torch.cuda API
            assert QwenBackend({"asr": {"device": "auto", "use_glossary": False}, "postprocess": {}}).device == "cuda"
            fake.cuda.is_available = lambda: False
            cpu = QwenBackend({"asr": {"device": "auto", "use_glossary": False}, "postprocess": {}})
            assert cpu.device == "cpu" and QwenBackend({"asr": {"device": "cuda"}, "postprocess": {}}).device == "cuda"
        finally:
            torch.cuda, torch.version, asr_pkg._torch = real_cuda, real_ver, real_lookup
            switch()
    print("qwen selftest ok")
