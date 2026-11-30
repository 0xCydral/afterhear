"""A/B benchmark of the ASR backends on real recordings: speed, GPU memory, language handling, accuracy.

    uv run python -m afterhear.bench <audio file or recording folder> ... [--backends qwen3-asr,faster-whisper]
        [--modes auto-es-en] [--ref <md or txt> | --ref auto] [--out DIR]
    uv run python -m afterhear.bench --selftest

A folder is read as the pipeline reads it: screen.webm (the other participants), else recording.mp3. Every
(file, mode, backend) runs in its own subprocess, so GPU memory is measured from a clean process and the two
CUDA stacks never share one. The wav conversion is cached in <out>/bench/. The report goes to
<out>/bench-report.md (default: the Afterhear home) and is printed.

Per run: model load time, transcribe wall time, real-time factor (transcribe time / audio length), peak VRAM
(torch.cuda.max_memory_allocated inside the qwen process; for every run also the rise in nvidia-smi's total
memory.used, sampled every 0.25 s, since per-process numbers are N/A under WDDM and other processes share the
card), segment count, language timeline, glossary terms spelled right, and WER/CER against --ref.

--ref takes a file, or "auto" for each folder's transcripcion_completa.md. From such a .md only the
timestamped lines count; markers, bold, headings and the notes at the end are dropped.
"""
import argparse
import json
import random
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections import Counter
from datetime import datetime
from pathlib import Path

import numpy as np

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
NO_WINDOW_KW = {"creationflags": NO_WINDOW} if sys.platform == "win32" else {}
REF_NOTE = ("The reference text is whisper-turbo output corrected by an LLM, not a human transcript, so WER and "
            "CER are indicative, not ground truth: they measure agreement with that text, and the reference "
            "shares whisper's habits (and its omissions).")


# --- reference text and error rates -------------------------------------------------------------

def normalise(text: str) -> str:
    """Lowercase, no punctuation or markup, single spaces. Accents stay: dropping one is a real Spanish error."""
    text = unicodedata.normalize("NFKC", text).replace("’", "'").casefold()
    text = re.sub(r"[^\w\s']|_", " ", text)
    return " ".join(w for w in (t.strip("'") for t in text.split()) if w)


_REF_LINE = re.compile(r"^\*\*\[[\d:]+\]\*\*\s*(.*)$")


def reference_text(raw: str) -> str:
    """The spoken text of a transcripcion_completa.md body; a file with no timestamped lines is taken whole."""
    lines = []
    for line in raw.splitlines():
        m = _REF_LINE.match(line.strip())
        if not m:
            continue
        s = re.sub(r"\[ASR:[^\]]*\]|\[término incierto\]", " ", m.group(1))
        s = re.sub(r"^(\*\([^)]*\)\*|\([^)]*\))\s*", "", s)              # speaker label
        lines.append(s.replace("[", "").replace("]", ""))                  # editorial insertions keep their letters
    return " ".join(lines) if lines else raw


def edit_distance(a, b) -> int:
    """Levenshtein distance between two sequences, one numpy row at a time (the insertion chain of a row is a
    running minimum, so no inner loop)."""
    if not len(a) or not len(b):
        return max(len(a), len(b))
    ids = {}
    av = [ids.setdefault(x, len(ids)) for x in a]
    bv = np.array([ids.setdefault(x, len(ids)) for x in b], dtype=np.int32)
    col = np.arange(len(bv) + 1, dtype=np.int32)
    prev = col.copy()
    row = np.empty_like(prev)
    for i, x in enumerate(av, 1):
        row[0] = i
        row[1:] = np.minimum(prev[1:] + 1, prev[:-1] + (bv != x))
        prev = np.minimum.accumulate(row - col) + col
    return int(prev[-1])


def error_rate(ref: list, hyp: list) -> float | None:
    return edit_distance(ref, hyp) / len(ref) if ref else None


def wer_cer(ref_text: str, hyp_text: str) -> tuple[float | None, float | None]:
    ref, hyp = normalise(ref_text), normalise(hyp_text)
    return error_rate(ref.split(), hyp.split()), error_rate(list(ref), list(hyp))


# --- report pieces --------------------------------------------------------------------------------

def fmt_time(ms: int) -> str:
    return f"{ms // 60000:02d}:{ms // 1000 % 60:02d}"


def lang_summary(chunk_log: list[dict], max_runs: int = 12) -> tuple[str, str]:
    """("00:00-40:30 en, 40:30-62:19 es", "en 65%, es 35%") over the chunks that were decoded."""
    runs, seconds = [], Counter()
    for c in chunk_log:
        if c["silent"] or not c["lang"]:
            continue
        seconds[c["lang"]] += c["end_ms"] - c["start_ms"]
        if runs and runs[-1][2] == c["lang"]:
            runs[-1][1] = c["end_ms"]
        else:
            runs.append([c["start_ms"], c["end_ms"], c["lang"]])
    shown = ", ".join(f"{fmt_time(a)}-{fmt_time(b)} {lang}" for a, b, lang in runs[:max_runs])
    if len(runs) > max_runs:
        shown += f", ... ({len(runs)} runs in all)"
    total = sum(seconds.values()) or 1
    return shown or "none", ", ".join(f"{lang} {100 * s / total:.0f}%" for lang, s in seconds.most_common()) or "none"


def term_present(term: str, text: str, ignore_case: bool = False) -> bool:
    return re.search(r"(?<!\w)" + re.escape(term) + r"(?!\w)", text, re.I if ignore_case else 0) is not None


def glossary_score(terms: list[str], hyp: str, ref: str | None) -> dict:
    """Terms the transcript spells exactly as the glossary does; against a reference, out of those it contains."""
    found = [t for t in terms if term_present(t, hyp)]
    if ref is None:
        return {"found": found, "expected": None}
    expected = [t for t in terms if term_present(t, ref, ignore_case=True)]
    return {"found": [t for t in expected if t in found], "expected": expected}


def pct(x: float | None) -> str:
    return "-" if x is None else f"{100 * x:.1f}%"


def render_report(rows: list[dict], has_ref: bool) -> str:
    head = ["Audio", "Mode", "Backend", "Length", "Load s", "Transcribe s", "RTF", "VRAM torch MB",
            "GPU smi +MB", "Segments", "Overridden", "WER", "CER", "Glossary"]
    lines = [f"# ASR bench, {datetime.now():%Y-%m-%d %H:%M}", "", "| " + " | ".join(head) + " |",
             "|" + "---|" * len(head)]
    for r in rows:
        if r.get("error"):
            lines.append(f"| {r['audio']} | {r['mode']} | {r['backend']} | FAILED: {r['error']} |" + " |" * (len(head) - 4))
            continue
        gloss = f"{len(r['glossary']['found'])}/{len(r['glossary']['expected'])}" if r["glossary"]["expected"] is not None \
            else f"{len(r['glossary']['found'])} found"
        lines.append("| " + " | ".join([
            r["audio"], r["mode"], r["backend"], fmt_time(int(r["audio_s"] * 1000)), f"{r['load_s']:.1f}",
            f"{r['wall_s']:.1f}", f"{r['wall_s'] / r['audio_s']:.3f}",
            "-" if r["vram_torch_mb"] is None else f"{r['vram_torch_mb']:.0f}",
            "-" if r["gpu_smi_mb"] is None else str(r["gpu_smi_mb"]),
            str(len(r["segments"])), str(r["overridden"]), pct(r["wer"]), pct(r["cer"]), gloss]) + " |")
    lines += ["", "Overridden: chunks decoded in a language other than the one the model detected itself "
              "(qwen3-asr: re-run as Spanish; faster-whisper: es or en chosen over a different top language).",
              "Glossary: terms spelled exactly as in the correction rules, out of those the reference contains; "
              "without a reference, how many appeared at all.", ""]
    if has_ref:
        lines += [REF_NOTE, ""]
    for r in rows:
        if r.get("error"):
            continue
        timeline, share = lang_summary(r["chunk_log"])
        over = Counter(c["detected"] for c in r["chunk_log"] if c["detected"])
        lines += [f"## {r['audio']} / {r['mode']} / {r['backend']} ({r['model']})", "",
                  f"- languages by time: {share}", f"- timeline: {timeline}",
                  f"- overridden chunks: {', '.join(f'{k} x{v}' for k, v in over.most_common()) or 'none'}",
                  f"- glossary found: {', '.join(r['glossary']['found']) or 'none'}"]
        if r["glossary"]["expected"] is not None:
            missed = [t for t in r["glossary"]["expected"] if t not in r["glossary"]["found"]]
            lines.append(f"- glossary in the reference but not spelled right: {', '.join(missed) or 'none'}")
        if r["context_terms"]:
            lines.append(f"- context given to the model: {len(r['context_terms'])} terms")
        lines.append("")
    return "\n".join(lines)


# --- running -------------------------------------------------------------------------------------------

def source_audio(path: Path) -> Path:
    if path.is_dir():
        for name in ("screen.webm", "recording.mp3"):
            if (path / name).is_file():
                return path / name
        raise FileNotFoundError(f"{path}: no screen.webm or recording.mp3")
    if not path.is_file():
        raise FileNotFoundError(path)
    return path


def gpu_used_mb() -> int | None:
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10, **NO_WINDOW_KW).stdout
        return int(out.split()[0])
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        return None


def run_worker(wav: Path, backend: str, mode: str, out: Path) -> tuple[int, int | None]:
    """Run one backend in a subprocess; (exit code, peak rise of the card's used memory in MB)."""
    out.unlink(missing_ok=True)
    base = gpu_used_mb()
    peak = base
    proc = subprocess.Popen([sys.executable, "-m", "afterhear.bench", "--worker", str(wav), backend, mode, str(out)])
    while proc.poll() is None:
        used = gpu_used_mb()
        if used is not None and (peak is None or used > peak):
            peak = used
        time.sleep(0.25)
    return proc.returncode, (peak - base if base is not None and peak is not None else None)


def worker(wav: str, backend_name: str, mode: str, out: str) -> None:
    """The subprocess side: one backend, one file, results as JSON. No fallback: a failure must show."""
    import soundfile as sf
    from afterhear import asr, config
    settings = config.load()
    settings["asr"]["fallback_backend"] = ""
    backend = asr.get_backend(settings, backend_name)
    torch = sys.modules.get("torch")      # only the qwen backend imports it
    cuda = torch is not None and torch.cuda.is_available()
    if cuda:
        torch.cuda.reset_peak_memory_stats()
    started = time.perf_counter()
    backend.load()
    load_s = time.perf_counter() - started
    last = [-1]

    def progress(fraction):
        step = int(fraction * 10)
        if step > last[0]:
            last[0] = step
            print(f"  {backend_name} {step * 10}%", file=sys.stderr, flush=True)

    started = time.perf_counter()
    segments = backend.transcribe(wav, mode, progress)
    wall_s = time.perf_counter() - started
    result = {"segments": segments, "chunk_log": backend.chunk_log, "context_terms": backend.context_terms,
              "model": backend.model, "load_s": load_s, "wall_s": wall_s, "audio_s": sf.info(wav).duration,
              "vram_torch_mb": torch.cuda.max_memory_allocated() / 2 ** 20 if cuda else None}
    Path(out).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    backend.close()


def resolve_refs(inputs: list[Path], refs: list[str]) -> list[Path | None]:
    if not refs:
        return [None] * len(inputs)
    if refs == ["auto"]:
        return [p / "transcripcion_completa.md" if p.is_dir() and (p / "transcripcion_completa.md").is_file() else None
                for p in inputs]
    if len(refs) != len(inputs):
        raise SystemExit("--ref: give one per input, or 'auto'")
    return [Path(r) for r in refs]


def run_bench(inputs: list[Path], backends: list[str], modes: list[str], refs: list[str], out_dir: Path) -> str:
    from afterhear import audio, config
    from afterhear.asr import glossary
    work = out_dir / "bench"
    work.mkdir(parents=True, exist_ok=True)
    terms = glossary.load_terms(config.load()["postprocess"].get("rules_path", ""))
    rows = []
    for path, ref_path in zip(inputs, resolve_refs(inputs, refs)):
        src = source_audio(path)
        name = path.name if path.is_dir() else path.stem
        wav = work / f"{name}.wav"
        if not wav.exists() or wav.stat().st_mtime < src.stat().st_mtime:
            audio.to_asr_wav(src, wav)
        ref_raw = reference_text(ref_path.read_text(encoding="utf-8")) if ref_path else None
        for mode in modes:
            for backend in backends:
                print(f"== {name} / {mode} / {backend}", file=sys.stderr, flush=True)
                out = work / f"{name}__{mode}__{backend}.json"
                code, smi = run_worker(wav, backend, mode, out)
                if code != 0 or not out.exists():
                    rows.append({"audio": name, "mode": mode, "backend": backend, "error": f"exit code {code}"})
                    continue
                r = json.loads(out.read_text(encoding="utf-8"))
                hyp = " ".join(s["text"] for s in r["segments"])
                r["wer"], r["cer"] = wer_cer(ref_raw, hyp) if ref_raw is not None else (None, None)
                r["glossary"] = glossary_score(terms, hyp, ref_raw)
                r["overridden"] = sum(1 for c in r["chunk_log"] if c["detected"])
                r.update(audio=name, mode=mode, backend=backend, gpu_smi_mb=smi)
                rows.append(r)
    report = render_report(rows, any(r.get("wer") is not None for r in rows))
    (out_dir / "bench-report.md").write_text(report, encoding="utf-8")
    return report


def selftest() -> None:
    assert normalise("¡Hola, Mundo! It’s 3.5 — OK… 'quoted' café_x") == "hola mundo it's 3 5 ok quoted café x"

    md = """# Transcripción completa

**Participantes:** **Rafa** y **Alex**.

**[00:00]** *(Lead)* — Hola **Jev**, [término incierto] vas a suma[r] [ASR: "va a sumar"] ok.

**[01:02:03]** (Rafa) Yep. Thanks!

## Notas de edición

| ASR dijo | Corregido a |
|---|---|
| Jeff | **Jev** |
"""
    assert normalise(reference_text(md)) == "hola jev vas a sumar ok yep thanks", normalise(reference_text(md))
    assert reference_text("plain text without stamps") == "plain text without stamps"

    wer, cer = wer_cer("a b c d", "a x c")
    assert wer == 0.5 and abs(cer - 3 / 7) < 1e-9, (wer, cer)
    assert wer_cer("a b c d", "a b c d") == (0.0, 0.0)
    assert wer_cer("a b", "")[0] == 1.0 and wer_cer("", "a b")[0] is None
    assert wer_cer("hola", "hoa")[1] == 0.25
    assert wer_cer("Hola, Mundo!", "hola mundo")[0] == 0.0, "case and punctuation must not count"
    assert wer_cer("está", "esta")[0] == 1.0, "a dropped accent counts"

    def naive(a, b):
        d = list(range(len(b) + 1))
        for i, x in enumerate(a, 1):
            prev, d[0] = d[0], i
            for j, y in enumerate(b, 1):
                prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (x != y))
        return d[len(b)]
    rng = random.Random(3)
    for _ in range(200):
        a = [rng.randrange(4) for _ in range(rng.randrange(0, 12))]
        b = [rng.randrange(4) for _ in range(rng.randrange(0, 12))]
        assert edit_distance(a, b) == naive(a, b), (a, b)

    assert fmt_time(0) == "00:00" and fmt_time(2430999) == "40:30" and fmt_time(3739000) == "62:19"
    log = [{"start_ms": 0, "end_ms": 30000, "lang": "en", "silent": False},
           {"start_ms": 30000, "end_ms": 60000, "lang": "en", "silent": False},
           {"start_ms": 60000, "end_ms": 90000, "lang": "", "silent": True},
           {"start_ms": 90000, "end_ms": 120000, "lang": "es", "silent": False},
           {"start_ms": 120000, "end_ms": 150000, "lang": "en", "silent": False}]
    assert lang_summary(log) == ("00:00-01:00 en, 01:30-02:00 es, 02:00-02:30 en", "en 75%, es 25%"), lang_summary(log)
    many = [{"start_ms": i * 1000, "end_ms": i * 1000 + 1000, "lang": "es" if i % 2 else "en", "silent": False}
            for i in range(30)]
    assert lang_summary(many, max_runs=3)[0].endswith("... (30 runs in all)")

    terms = ["Jev", "Kubeflow", "KServe", "Docling"]
    hyp = "we use Jev and Qflow and kserve"
    ref = "we use Jev and Kubeflow and KServe"
    assert glossary_score(terms, hyp, ref) == {"found": ["Jev"], "expected": ["Jev", "Kubeflow", "KServe"]}
    assert glossary_score(terms, hyp, None) == {"found": ["Jev"], "expected": None}
    assert not term_present("Jev", "Jevons"), "a term inside a longer word is not a hit"

    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        (folder / "recording.mp3").write_bytes(b"x")
        assert source_audio(folder).name == "recording.mp3"
        (folder / "screen.webm").write_bytes(b"x")
        assert source_audio(folder).name == "screen.webm"
        assert resolve_refs([folder], ["auto"]) == [None]
        (folder / "transcripcion_completa.md").write_text("x", encoding="utf-8")
        assert resolve_refs([folder, Path(tmp) / "a.wav"], ["auto"]) == [folder / "transcripcion_completa.md", None]
        try:
            source_audio(folder / "nope")
        except FileNotFoundError:
            pass
        else:
            raise AssertionError("a missing input must raise")

    row = {"audio": "x", "mode": "auto-es-en", "backend": "qwen3-asr", "model": "m", "audio_s": 100.0, "load_s": 2.0,
           "wall_s": 5.0, "vram_torch_mb": 4000.0, "gpu_smi_mb": 5000, "segments": [1, 2], "overridden": 1,
           "wer": 0.1, "cer": 0.05, "chunk_log": [{**c, "detected": "pt" if c["lang"] == "es" else ""} for c in log], "context_terms": ["Jev"],
           "glossary": {"found": ["Jev"], "expected": ["Jev", "KServe"]}}
    report = render_report([row, {"audio": "x", "mode": "es", "backend": "faster-whisper", "error": "exit code 1"}], True)
    assert "0.050" in report and "10.0%" in report and "1/2" in report and "FAILED: exit code 1" in report
    assert "whisper-turbo output corrected by an LLM" in report
    print("bench selftest ok")


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(prog="afterhear.bench", description=__doc__.split("\n\n")[0])
    ap.add_argument("inputs", nargs="*", type=Path)
    ap.add_argument("--backends", default="qwen3-asr,faster-whisper")
    ap.add_argument("--modes", default="auto-es-en")
    ap.add_argument("--ref", action="append", default=[], help="reference file, or 'auto'")
    ap.add_argument("--out", type=Path, help="report directory (default: the Afterhear home)")
    ap.add_argument("--worker", nargs=4, metavar=("WAV", "BACKEND", "MODE", "OUT"), help=argparse.SUPPRESS)
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")
    if args.selftest:
        return selftest()
    if args.worker:
        return worker(*args.worker)
    if not args.inputs:
        ap.error("give at least one audio file or recording folder")
    from afterhear import config
    print(run_bench(args.inputs, args.backends.split(","), args.modes.split(","), args.ref, args.out or config.home()))


if __name__ == "__main__":
    main()
