"""The LLM pass at the end of the pipeline: transcript.json -> transcripcion_completa.md, the way the bundled
correction rules define it, plus the mandatory coverage check run by code.

The rules (correction glossary, people, artifact handling, non-work stretches, pitfalls) ship with Afterhear in
afterhear/rules/default.md. An optional custom Markdown file, settings.postprocess.rules_path, is appended after
them. A missing or unparseable rules file is an error that names it, raised before any LLM call, never a silent
default.

How a run goes: the transcript is cut into ~5 minute chunks at the largest pause, each chunk is rewritten by
one LLM call (4 in parallel), and code checks each chunk's reply: every segment must sit within 80 s of a
marker, and no marker may point outside the chunk. A failing chunk is retried once; if it still fails, the raw
ASR lines for the uncovered stretch are inserted marked `_(sin editar)_`, so content is never lost. One last
small call names the meeting and consolidates topics, decisions and action items.

The file is written to transcripcion_completa.md only when that file is absent or one of ours (first line
`<!-- afterhear -->`); a transcript a person or an agent wrote goes untouched and ours lands in
transcripcion_completa.afterhear.md.

    python -m afterhear.postprocess --selftest
    python -m afterhear.postprocess <recording folder>      # real gateway; writes into the folder

Owner: builder B3.
"""
import json
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

from afterhear import recording, transcript
from afterhear.llm import LLMError
from afterhear.rules import REQUIRED, WANTED, RuleError, load_rules_text, rule_sections

SENTINEL = "<!-- afterhear -->"
LEGACY_SENTINEL = "<!-- pensadero -->"   # the tag on files written before the rename: still ours, so still overwritten
CHUNK_S = 300             # target audio per chunk
WINDOW_S = 60             # a cut may move this far either side of the target, to land on the largest pause
CONTEXT_LINES = 3         # read-only source lines carried over from the previous chunk
WORKERS = 4
COVER_S = 80              # a point marker covers the segments up to this far after it
SLACK_S = 5
GROUP_S = 60              # raw fallback paragraphs span at most this much audio
RETRY_PAUSE_S = 5         # wait before retrying after the endpoint itself failed
CONTENTS_MIN_MS = 15 * 60 * 1000

# The coverage regexes from the rules, kept character for character.
MARKER = re.compile(r"\[(\d{1,3}):(\d{2})(?:\s*(?:→|–|-)\s*(\d{1,3}):(\d{2}))?\]")
HALLUCINATION = re.compile(r"^\s*(Gracias|¡?Suscríbete|Subtítulos)")

_FLAG_MARK = {"hallucination": "⟨posible alucinación⟩", "loop": "⟨bucle⟩", "echo": "⟨eco⟩"}
_MONTHS = {"es": ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre",
                  "octubre", "noviembre", "diciembre"],
           "en": ["January", "February", "March", "April", "May", "June", "July", "August", "September",
                  "October", "November", "December"]}
_LANG_NAMES = {"es": {"es": "español", "en": "inglés"}, "en": {"es": "Spanish", "en": "English"}}

_T = {
    "es": {
        "title": "Transcripción completa", "recording": "Grabación", "duration": "Duración", "language": "Idioma",
        "asr": "ASR", "participants": "Participantes", "segments": "segmentos", "and": "y",
        "one_sided": "⚠️ **Solo está grabada una de las dos voces.** `hasMic: false`: lo capturado es el audio de "
                     "los altavoces, o sea los demás participantes. Las respuestas de {user} no están.",
        "unrecorded": "no grabado", "others": "los demás participantes",
        "contents": "Contenido", "span": "Tramo", "topic": "Tema",
        "decided": "Lo que se pidió y se decidió", "decisions": "Decisiones:", "actions": "Acciones:",
        "none_decided": "_Ninguna decisión ni acción explícita._",
        "notes": "Notas de edición (correcciones del ASR aplicadas)",
        "cols": "| ASR dijo | Corregido a | Por qué |", "no_corrections": "_Sin correcciones._",
        "uncertain": "Marcados como inciertos, sin corregir:", "fidelity": "Fidelidad:", "unedited": "sin editar",
        "fid_tracks": "Atribución por pista: micrófono = {user}, audio del sistema = el resto (Otros).",
        "fid_one_sided": "**Falta la mitad de la conversación**: `hasMic: false`, solo el audio de los altavoces. "
                         "Por eso no hay etiquetas de hablante.",
        "fid_none": "Sin diarización: las etiquetas de hablante, si aparecen, están inferidas por el contenido.",
        "fid_flags": "Alucinaciones de whisper marcadas: {h}; repeticiones de bucle: {l}; ecos del altavoz en el "
                     "micrófono: {e}. Ningún segmento se borró de `transcript.json`.",
        "fid_unedited": "Tramos sin editar (texto del ASR tal cual, marcados `_(sin editar)_`): {ranges}.",
        "fid_strays": "Marcadores que apuntaban fuera de su tramo, sin corchetes en el texto: {n}.",
        "fid_final": "El título, el resumen y los temas no se pudieron generar con el modelo (falló la última llamada).",
        "fid_cov": "Cobertura verificada por código sobre los {n} segmentos de `transcript.json`: {u} sin cubrir.",
        "default_name": "Reunión del {date}",
    },
    "en": {
        "title": "Full transcript", "recording": "Recording", "duration": "Duration", "language": "Language",
        "asr": "ASR", "participants": "Participants", "segments": "segments", "and": "and",
        "one_sided": "⚠️ **Only one of the two sides was recorded.** `hasMic: false`: what was captured is the "
                     "speaker audio, i.e. the other participants. {user}'s side is missing.",
        "unrecorded": "not recorded", "others": "the other participants",
        "contents": "Contents", "span": "Span", "topic": "Topic",
        "decided": "What was asked and decided", "decisions": "Decisions:", "actions": "Action items:",
        "none_decided": "_No explicit decisions or action items._",
        "notes": "Editing notes (ASR corrections applied)",
        "cols": "| ASR said | Corrected to | Why |", "no_corrections": "_No corrections._",
        "uncertain": "Marked uncertain, left uncorrected:", "fidelity": "Fidelity:", "unedited": "unedited",
        "fid_tracks": "Attribution by track: microphone = {user}, system audio = everyone else (Others).",
        "fid_one_sided": "**Half of the conversation is missing**: `hasMic: false`, speaker audio only. "
                         "That is why there are no speaker labels.",
        "fid_none": "No diarization: speaker labels, where present, are inferred from the content.",
        "fid_flags": "Whisper hallucinations flagged: {h}; loop repetitions: {l}; speaker echoes on the mic: {e}. "
                     "No segment was deleted from `transcript.json`.",
        "fid_unedited": "Unedited stretches (raw ASR text, marked `_(unedited)_`): {ranges}.",
        "fid_strays": "Markers that pointed outside their stretch, left without brackets in the text: {n}.",
        "fid_final": "The title, summary and topics could not be generated by the model (the last call failed).",
        "fid_cov": "Coverage verified by code over the {n} segments of `transcript.json`: {u} uncovered.",
        "default_name": "Meeting of {date}",
    },
}


# --- the correction rules ------------------------------------------------------------------------------------

def load_rules(settings: dict) -> tuple[str, str]:
    """-> (display label, the rule sections injected into the prompt). Raises RuleError before any LLM call."""
    label, text = load_rules_text(settings["postprocess"].get("rules_path", ""))
    return label, rule_sections(text, label)


# --- text helpers ------------------------------------------------------------------------------------------

def clock(seconds: int) -> str:
    """mm:ss, minutes beyond 59 stay minutes: 4510 s -> 75:10."""
    return "%02d:%02d" % (seconds // 60, seconds % 60)


def parse_clock(value) -> int | None:
    m = re.match(r"^\s*\[?(\d{1,3}):(\d{2})\]?\s*$", str(value))
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


def _one_line(value) -> str:
    """A model string that goes outside the body: one line, and no [mm:ss] that could pass for a marker."""
    return MARKER.sub(lambda m: m.group(0)[1:-1], " ".join(str(value).split()))


def _human_duration(ms: int) -> str:
    h, rest = divmod(round(ms / 1000), 3600)
    m, s = divmod(rest, 60)
    return f"{h} h {m:02d} min {s:02d} s" if h else f"{m} min {s:02d} s"


def _date_text(started: datetime | None, lang: str) -> str:
    if not started:
        return ""
    base = f"{started.day} de {_MONTHS['es'][started.month - 1]} de {started.year}" if lang == "es" else \
        f"{_MONTHS['en'][started.month - 1]} {started.day}, {started.year}"
    return f"{base}, {started:%H:%M}"


def _started(meta: dict, folder: Path) -> datetime | None:
    try:
        return datetime.fromisoformat(meta["started"]).astimezone()
    except (KeyError, ValueError):
        m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})_(\d{1,2})-(\d{1,2})-(\d{1,2})$", folder.name)
        return datetime(*map(int, m.groups())) if m else None


# --- source lines and chunks -------------------------------------------------------------------------------

def _attribution(meta: dict, segs: list[dict]) -> str:
    """tracks: mic/system speakers are reliable. one_sided: no mic. none: a mic exists but nothing labels it."""
    if meta.get("hasMic") is False:
        return "one_sided"
    return "tracks" if any(s.get("speaker") in (transcript.SPEAKER_ME, transcript.SPEAKER_THEM) for s in segs) else "none"


def build_rows(segs: list[dict], mode: str, user: str) -> list[dict]:
    """One row per segment, never dropped: start_ms/end_ms, the `[mm:ss] (who) text ⟨flag⟩` source line, and
    the same text as a raw fallback paragraph needs it."""
    rows = []
    for seg in segs:
        start, end = seg["offsets"]["from"], seg["offsets"]["to"]
        text = " ".join(seg["text"].split())
        marks = "".join(" " + _FLAG_MARK[f] for f in seg.get("flags", []) if f in _FLAG_MARK)
        who = None
        if mode == "tracks":
            who = {transcript.SPEAKER_ME: user, transcript.SPEAKER_THEM: "Otros"}.get(seg.get("speaker"), "?")
        elif mode == "none":
            who = "?"
        rows.append({
            "start_ms": start, "end_ms": end,
            "line": f"[{clock(start // 1000)}]" + (f" ({who})" if who else "") + f" {text}{marks}",
            "raw": (f"{who}: " if who and who != "?" else "") + text + marks,
        })
    return rows


def chunk_ranges(rows: list[dict], target_s: int = CHUNK_S, window_s: int = WINDOW_S) -> list[tuple[int, int]]:
    """Index ranges [i, j) of about target_s of audio each. A cut lands before the segment that follows the
    largest pause within window_s of the target; a segment is never split."""
    ranges, i, n = [], 0, len(rows)
    while i < n:
        t0 = rows[i]["start_ms"]
        if rows[-1]["start_ms"] - t0 <= (target_s + window_s) * 1000:
            ranges.append((i, n))
            break
        goal = t0 + target_s * 1000
        near = [k for k in range(i + 1, n) if abs(rows[k]["start_ms"] - goal) <= window_s * 1000]
        if near:
            cut = max(near, key=lambda k: (rows[k]["start_ms"] - rows[k - 1]["end_ms"], -abs(rows[k]["start_ms"] - goal)))
        else:
            cut = next(k for k in range(i + 1, n) if rows[k]["start_ms"] >= goal)
        ranges.append((i, cut))
        i = cut
    return ranges


# --- coverage ----------------------------------------------------------------------------------------------

def _marker_span(m) -> tuple[int, int, bool]:
    """(lo, hi, is_point) in seconds. A point covers +COVER_S; a range covers itself."""
    a = int(m.group(1)) * 60 + int(m.group(2))
    if m.group(3):
        b = int(m.group(3)) * 60 + int(m.group(4))
        return min(a, b), max(a, b), False
    return a, a + COVER_S, True


def _uncovered(intervals: list[tuple[int, int]], starts_s: list[int]) -> list[int]:
    return [k for k, s in enumerate(starts_s) if not any(lo - SLACK_S <= s <= hi for lo, hi in intervals)]


def coverage(transcript_path: Path, md_path: Path, offset_s: int = 0) -> dict:
    """The coverage check: every segment within ~80 s of a [mm:ss] marker (or inside a
    [mm:ss - mm:ss] range). Returns {"segments", "uncovered", "hallucinations", "uncovered_at": [s, ...]}
    where uncovered_at holds the start second of each uncovered segment."""
    segs = transcript.load(transcript_path)["transcription"]
    md = Path(md_path).read_text(encoding="utf-8")
    intervals = [_marker_span(m)[:2] for m in MARKER.finditer(md)]
    starts = [offset_s + s["offsets"]["from"] // 1000 for s in segs]
    bad = _uncovered(intervals, starts)
    return {"segments": len(segs), "uncovered": len(bad),
            "hallucinations": sum(1 for s in segs if HALLUCINATION.match(s["text"])),
            "uncovered_at": [starts[k] for k in bad]}


def check_chunk(body: str, starts_s: list[int], lo_s: int, hi_s: int) -> tuple[list[int], list[tuple[int, int]]]:
    """-> (indexes of segments no marker covers, spans of markers that point outside [lo_s, hi_s] by > 5 s).
    A stray marker never counts as coverage."""
    intervals, strays = [], []
    for m in MARKER.finditer(body):
        lo, hi, point = _marker_span(m)
        if lo < lo_s - SLACK_S or (lo if point else hi) > hi_s + SLACK_S:
            strays.append(m.span())
        else:
            intervals.append((lo, hi))
    return _uncovered(intervals, starts_s), strays


# --- prompts and replies -----------------------------------------------------------------------------------

_ROLE = """You turn the raw ASR transcript of a recorded work meeting into a corrected, readable transcript. \
You receive ONE chunk (about five minutes) of a longer recording. Other chunks are handled separately: do not \
summarise the meeting and do not refer to other chunks.

The correction rules follow between the RULES markers. Follow them for the glossary, ASR artifacts, \
non-work stretches and pitfalls. The program handles files and coverage checks; you only rewrite this chunk.

=== RULES ({path}) ===
{rules}
=== END RULES ===

Source lines look like `[mm:ss] (who) text`. `who` is the user's name, `Otros` (the other participants), `?` \
(unknown) or absent (only the other side was recorded: never attribute a turn to the user). The program appends \
flags to lines it detected: ⟨posible alucinación⟩ (whisper filler over silence), ⟨bucle⟩ (the same text repeated \
over real audio), ⟨eco⟩ (the user's mic picked up the speakers, a duplicate of an Otros line). A flagged line is \
an ASR artifact, not content: collapse a run of them into ONE paragraph that covers their time range, say what it \
was, and never drop the stretch without such a paragraph. A flagged line that is plainly real speech may stay as \
text. Lines under "Context" belong to the previous chunk: read them for continuity, never output them.

A program checks your body. Every source line of the chunk must start within 80 seconds after some marker, or \
inside a range marker, of your body, and every marker must lie inside the chunk's time span. So put a marker at \
the start of every paragraph and at least every 60 seconds of audio, copied EXACTLY from the timestamp of a \
source line (minutes may exceed 59, e.g. [75:10]). Only the forms [mm:ss] and [mm:ss - mm:ss] count.

Reply with exactly these tags, in this order, and nothing outside them.

<body>
Paragraphs separated by a blank line, each starting with a marker, in the form of the approved example:
**[00:08]** — Lo que haces es sacar toda la interacción en una clase. **Bold the key statements, requests and \
decisions.**
- Write in the language that was spoken in each stretch; English stays English; do not translate.
- Merge the ASR's short fragments into readable paragraphs (one thought or one turn each). Keep filler words, \
slang and Spanglish. Do not summarise any stretch that has conversation in it.
- Apply the glossary. Fix an ASR slip when the intended common word is clear from the context (a mis-heard \
verb or noun), and list it in <corrections>. Mark doubtful proper nouns and terms with no clear reading \
`[término incierto]` after the ASR wording instead of guessing.
- When lines carry a name in parentheses, start the text with that name in bold after the dash on every change \
of speaker: **[12:05]** — **Otros:** text. With `?` or no label, name a speaker only when the content makes it \
unambiguous.
- Collapse artifacts and non-work stretches as ranges, with the endpoints copied from source lines: \
**[10:00 - 12:30]** ⚠️ **Bucle de eco del ASR** — 9 repeticiones (artefacto). / ⚠️ Relleno de silencio del ASR \
(whisper alucinó «Gracias»), probablemente la llamada que atendió. / ⚠️ Tramo no laboral: una frase que dice qué fue.
- No headings, no title, no lists, no commentary about the chunk.
</body>
<corrections>JSON list of the ASR corrections you made in this chunk: [{"asr": "what the ASR said", "fixed": \
"the correction", "why": "short reason"}]. [] when none.</corrections>
<uncertain>JSON list of doubtful terms you left uncorrected: [{"at": "mm:ss", "quote": "the ASR wording", \
"why": "the reasoning"}]. [] when none.</uncertain>
<topics>JSON list of topics that start in this chunk, at most 3: [{"from": "mm:ss", "topic": "short noun phrase \
in the spoken language"}]. `from` is the timestamp of the paragraph where the topic starts.</topics>
<decisions>JSON list of strings: decisions explicitly taken in this chunk. [] when none.</decisions>
<actions>JSON list of explicit requests or commitments: [{"owner": "who", "task": "what", "at": "mm:ss"}]. [] \
when none.</actions>"""

_FINAL_SYSTEM = """You receive notes extracted chunk by chunk from one meeting transcript: topic starts, \
decisions, action items and the first sentence of every paragraph. Return ONE JSON object and nothing else:
{"title": "short title", "sentence_summary": "one sentence", "summary": "one paragraph", "context": "one or two \
sentences for the header: what kind of meeting it was and what it was about", "participants": ["names of people \
other than the user that the text makes evident, [] if none"], "topics": [{"from": "mm:ss", "topic": "..."}], \
"decisions": ["..."], "actions": [{"owner": "...", "task": "...", "at": "mm:ss"}]}
Write every text field in {language}. Consolidate: merge duplicate or near-duplicate topics, decisions and \
actions from adjacent chunks; every topic `from` must be copied from a topic start in the input, in order. Use \
only what the input says; never invent a name, a decision or a task."""


def _tag(text: str, name: str) -> str | None:
    m = re.search(rf"<{name}>(.*?)</{name}>", text, re.S)
    return m.group(1).strip() if m else None


def _json_items(raw: str | None, kind) -> list:
    if not raw:
        return []
    raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw.strip())
    try:
        value = json.loads(raw)
    except ValueError:
        return []
    return [v for v in value if isinstance(v, kind)] if isinstance(value, list) else []


def parse_reply(text: str) -> dict | None:
    """The tagged reply -> dict, or None when there is no usable <body>. A missing or broken JSON tag becomes
    an empty list: losing a note is better than losing the chunk."""
    body = _tag(text, "body")
    if not body:
        return None
    return {"body": body,
            "corrections": _json_items(_tag(text, "corrections"), dict),
            "uncertain": _json_items(_tag(text, "uncertain"), dict),
            "topics": _json_items(_tag(text, "topics"), dict),
            "decisions": _json_items(_tag(text, "decisions"), str),
            "actions": _json_items(_tag(text, "actions"), dict)}


def _json_object(text: str) -> dict | None:
    start, end = text.find("{"), text.rfind("}")
    try:
        value = json.loads(text[start:end + 1]) if 0 <= start < end else None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


class _CountingLLM:
    def __init__(self, llm):
        self._llm, self.calls, self._lock = llm, 0, threading.Lock()

    def chat(self, system: str, user: str) -> str:
        with self._lock:
            self.calls += 1
        return self._llm.chat(system, user)


# --- one chunk ---------------------------------------------------------------------------------------------

def _paragraphs(body: str, default_s: int) -> list[dict]:
    out = []
    for block in re.split(r"\n\s*\n|\n(?=\*\*\[)", body.strip()):
        block = block.strip()
        if block:
            m = MARKER.search(block)
            out.append({"text": block, "start_s": _marker_span(m)[0] if m else (out[-1]["start_s"] if out else default_s)})
    return out


def _neutralise(body: str, spans: list[tuple[int, int]]) -> str:
    for a, b in sorted(spans, reverse=True):
        body = body[:a] + body[a + 1:b - 1] + body[b:]
    return body


def _raw_groups(rows: list[dict], bad: list[int]) -> list[list[int]]:
    groups: list[list[int]] = []
    for k in bad:
        if groups and rows[k]["start_ms"] - rows[groups[-1][0]]["start_ms"] <= GROUP_S * 1000:
            groups[-1].append(k)
        else:
            groups.append([k])
    return groups


def _insert_raw(paragraphs: list[dict], rows: list[dict], bad: list[int], tag: str) -> list[tuple[int, int]]:
    """Put the raw ASR lines of the uncovered segments into paragraphs at the right place. Returns the
    (from_s, to_s) of each inserted stretch."""
    inserted = []
    for group in _raw_groups(rows, bad):
        start_s = rows[group[0]]["start_ms"] // 1000
        text = f"**[{clock(start_s)}]** _({tag})_ " + " ".join(rows[k]["raw"] for k in group)
        at = next((p for p, par in enumerate(paragraphs) if par["start_s"] > start_s), len(paragraphs))
        paragraphs.insert(at, {"text": text, "start_s": start_s})
        inserted.append((start_s, rows[group[-1]]["end_ms"] // 1000))
    return inserted


def _retry_note(rows: list[dict], bad: list[int], strays: int, malformed: bool) -> str:
    if malformed:
        return ("\n\nYour previous reply could not be parsed: it needs a <body> tag with content, then the other "
                "tags exactly as specified. Reply again in full.")
    lines = "\n".join(rows[k]["line"] for k in bad[:40])
    return ("\n\nYour previous reply failed the program's check: "
            f"{len(bad)} source line(s) had no marker within 80 seconds before them"
            + (f" and {strays} marker(s) pointed outside this chunk's time span" if strays else "")
            + ". Reply again in full. Add a marker, copied from a source line, at or before each of these:\n" + lines)


def _valid_at(items: list[dict], lo_s: int, hi_s: int) -> list[dict]:
    """Keep items whose `at` parses and lies inside the chunk; the others lose their timestamp."""
    out = []
    for item in items:
        at = parse_clock(item.get("at"))
        out.append({**item, "at": at if at is not None and lo_s - SLACK_S <= at <= hi_s + SLACK_S else None})
    return out


def edit_chunk(rows: list[dict], context: list[dict], ctx: dict, llm) -> dict:
    """One chunk through the LLM, checked by code, retried once, raw fallback after that."""
    lo_s, hi_s = rows[0]["start_ms"] // 1000, max(r["end_ms"] for r in rows) // 1000
    starts = [r["start_ms"] // 1000 for r in rows]
    user = (f"{ctx['header']}\nThis chunk covers {clock(lo_s)} to {clock(hi_s)}.\n\n"
            "Context (previous chunk, read-only, do not output):\n"
            + ("\n".join(r["line"] for r in context) or "(none, this is the start)")
            + "\n\nChunk lines:\n" + "\n".join(r["line"] for r in rows))
    note, attempts, calls, last_error, replied, why, first_why = "", [], 0, None, False, "", ""
    while calls < 2:
        calls += 1
        parsed, why = None, ""
        try:
            parsed = parse_reply(llm.chat(ctx["system"], user + note))
            replied = True
        except LLMError as exc:
            last_error, why = exc, f"LLM error: {str(exc)[:200]}"
            time.sleep(RETRY_PAUSE_S)
        if parsed is None:
            why = why or "reply without a usable <body>"
            first_why = first_why or why
            note = _retry_note(rows, [], 0, True)
            continue
        bad, strays = check_chunk(parsed["body"], starts, lo_s, hi_s)
        attempts.append((len(bad) + len(strays), parsed, bad, strays))
        if not bad and not strays:
            break
        why = f"{len(bad)} uncovered segments, {len(strays)} stray markers"
        first_why = first_why or why
        note = _retry_note(rows, bad, len(strays), False)
    result = {"unedited": [], "strays": 0, "retries": calls - 1, "failed": False, "reason": "", "first_failure": first_why,
              "error": None if replied else last_error,
              "corrections": [], "uncertain": [], "topics": [], "decisions": [], "actions": []}
    if not attempts:
        result["failed"], result["reason"], result["paragraphs"] = True, why, []
        result["unedited"] = _insert_raw(result["paragraphs"], rows, list(range(len(rows))), ctx["T"]["unedited"])
        return result
    _, parsed, bad, strays = min(attempts, key=lambda a: a[0])
    body = _neutralise(parsed["body"], strays) if bad or strays else parsed["body"]
    result["strays"] = len(strays) if bad or strays else 0
    result["paragraphs"] = _paragraphs(body, lo_s)
    if bad:
        result["failed"], result["reason"] = True, why
        result["unedited"] = _insert_raw(result["paragraphs"], rows, bad, ctx["T"]["unedited"])
    result["corrections"] = parsed["corrections"]
    result["uncertain"] = _valid_at(parsed["uncertain"], lo_s, hi_s)
    result["topics"] = [t for t in parsed["topics"] if parse_clock(t.get("from")) is not None and t.get("topic")]
    result["decisions"] = parsed["decisions"]
    result["actions"] = _valid_at(parsed["actions"], lo_s, hi_s)
    return result


# --- the final call and the document -----------------------------------------------------------------------

def _first_sentence(text: str) -> str:
    plain = MARKER.sub("", text).replace("**", "").strip().lstrip("—").strip()
    return re.split(r"(?<=[.!?…])\s", plain, maxsplit=1)[0][:200]


def _final_notes(chunks: list[dict], ctx: dict, llm) -> dict | None:
    """The one small call: title, summaries, header context, participants, consolidated notes. None on failure."""
    topics = [(parse_clock(t["from"]), t["topic"]) for c in chunks for t in c["topics"]]
    lines = ["Topic starts:"] + [f"{clock(s)} {_one_line(t)}" for s, t in topics]
    lines += ["Decisions:"] + [_one_line(d) for c in chunks for d in c["decisions"]]
    lines += ["Action items:"] + [f"{_one_line(a.get('owner', '?'))}: {_one_line(a.get('task', ''))}"
                                  + (f" ({clock(a['at'])})" if a.get("at") is not None else "")
                                  for c in chunks for a in c["actions"]]
    lines += ["First sentence of every paragraph:"]
    lines += [f"{clock(p['start_s'])} {_first_sentence(p['text'])}" for c in chunks for p in c["paragraphs"]]
    user = f"{ctx['header']}\n\n" + "\n".join(lines)
    for _ in range(2):
        try:
            notes = _json_object(llm.chat(_FINAL_SYSTEM.replace("{language}", ctx["language_name"]), user))
        except LLMError:
            notes = None
        if notes:
            return notes
    return None


def _clean_topics(notes: dict | None, chunks: list[dict]) -> list[dict]:
    """[{from (s), topic}] sorted, one per start second. The model's list when usable, else the chunks' own."""
    raw = (notes or {}).get("topics") if isinstance((notes or {}).get("topics"), list) else []
    items = [t for t in raw if isinstance(t, dict)]
    out = {}
    for t in items or [t for c in chunks for t in c["topics"]]:
        start = parse_clock(t.get("from"))
        if start is not None and str(t.get("topic", "")).strip():
            out.setdefault(start, _one_line(t["topic"]))
    return [{"from": s, "topic": out[s]} for s in sorted(out)]


def _clean_actions(notes: dict | None, chunks: list[dict], end_s: int) -> list[dict]:
    raw = (notes or {}).get("actions") if isinstance((notes or {}).get("actions"), list) else None
    items = [a for a in raw if isinstance(a, dict)] if raw is not None else [a for c in chunks for a in c["actions"]]
    out = []
    for a in items:
        at = parse_clock(a.get("at")) if not isinstance(a.get("at"), int) else a["at"]
        if str(a.get("task", "")).strip():
            out.append({"owner": _one_line(a.get("owner") or "?"), "task": _one_line(a["task"]),
                        "at": at if at is not None and 0 <= at <= end_s + SLACK_S else None})
    return out


def _languages(segs: list[dict], result_lang: str) -> list[str]:
    seconds: dict[str, int] = {}
    for s in segs:
        if s.get("lang") and not s.get("flags"):
            seconds[s["lang"]] = seconds.get(s["lang"], 0) + s["offsets"]["to"] - s["offsets"]["from"]
    total = sum(seconds.values())
    langs = [k for k, v in sorted(seconds.items(), key=lambda kv: -kv[1]) if total and v / total >= 0.15]
    return langs or ([result_lang] if result_lang else [])


def _language_text(langs: list[str], ui: str) -> str:
    names = [_LANG_NAMES[ui].get(code, code) for code in langs] or ["?"]
    text = f" {_T[ui]['and']} ".join(names)
    return text + (" (Spanglish)" if set(langs) == {"es", "en"} else "")


def _asr_line(tr: dict, count: int, T: dict) -> str:
    info = tr.get("asr")
    if info:
        return f"`{info.get('backend', '?')}` `{info.get('model', '?')}`, {count} {T['segments']}"
    model = (tr.get("params") or {}).get("model")
    if model:
        return f"whisper.cpp `{Path(str(model).replace(chr(92), '/')).stem}`, {count} {T['segments']}"
    return f"{count} {T['segments']}"


def _cell(value) -> str:
    return _one_line(value).replace("|", "\\|")


def _assemble(ctx: dict, chunks: list[dict], notes: dict | None, tr: dict, meta: dict, folder: Path,
              attribution: str, duration_ms: int) -> tuple[str, dict]:
    T, user = ctx["T"], ctx["user"]
    segs = tr["transcription"]
    paragraphs = [p for c in chunks for p in c["paragraphs"]]
    topics = _clean_topics(notes, chunks)
    end_s = duration_ms // 1000
    started = _started(meta, folder)
    lines = [SENTINEL, f"# {T['title']} — {_date_text(started, ctx['ui']) or folder.name}", "",
             f"**{T['recording']}:** `{folder.name}`  ",
             f"**{T['duration']}:** {_human_duration(duration_ms)} ({duration_ms:,} ms)".replace(",", " ") + "  ",
             f"**{T['language']}:** {_language_text(ctx['langs'], ctx['ui'])}  ",
             f"**{T['asr']}:** {_asr_line(tr, len(segs), T)}  "]
    names = [_one_line(n) for n in (notes or {}).get("participants", []) if isinstance(n, str) and n.strip()]
    if attribution == "one_sided":
        if names:
            lines.append(f"**{T['participants']}:** " + ", ".join(names) + f" {T['and']} **{user}** ({T['unrecorded']}).")
    elif attribution == "tracks" or names:
        lines.append(f"**{T['participants']}:** **{user}** {T['and']} " + (", ".join(names) or T["others"]) + ".")
    context = _one_line((notes or {}).get("context", "") or "")
    if context:
        lines += ["", f"> {context}"]
    if attribution == "one_sided":
        lines += ["", "> " + T["one_sided"].format(user=user)]
    lines += ["", "---", ""]
    if duration_ms >= CONTENTS_MIN_MS and topics:
        lines += [f"## {T['contents']}", "", f"| {T['span']} | {T['topic']} |", "|---|---|"]
        for k, t in enumerate(topics):
            stop = topics[k + 1]["from"] if k + 1 < len(topics) else end_s
            lines.append(f"| {clock(t['from'])} - {clock(stop)} | {_cell(t['topic'])} |")
        lines.append("")
    headings: dict[int, str] = {}
    for t in topics:
        idx = next((p for p, par in enumerate(paragraphs) if par["start_s"] >= t["from"]), None)
        if idx is not None:
            headings.setdefault(idx, t["topic"])
    for p, par in enumerate(paragraphs):
        if p in headings:
            lines += [f"## {headings[p]}", ""]
        lines += [par["text"], ""]
    lines += ["---", "", f"## {T['decided']}", ""]
    raw_decisions = notes["decisions"] if notes and isinstance(notes.get("decisions"), list) \
        else [d for c in chunks for d in c["decisions"]]
    decisions = [_one_line(d) for d in raw_decisions if isinstance(d, str) and d.strip()]
    actions = _clean_actions(notes, chunks, end_s)
    if decisions:
        lines += [f"**{T['decisions']}**", ""] + [f"- {d}" for d in decisions] + [""]
    if actions:
        lines += [f"**{T['actions']}**", ""]
        lines += [f"- [ ] **{a['owner']}**: {a['task']}" + (f" [{clock(a['at'])}]" if a["at"] is not None else "") for a in actions]
        lines.append("")
    if not decisions and not actions:
        lines += [T["none_decided"], ""]
    lines += ["---", "", f"## {T['notes']}", ""]
    seen, rows = set(), []
    for c in chunks:
        for corr in c["corrections"]:
            key = (str(corr.get("asr", "")).strip().lower(), str(corr.get("fixed", "")).strip().lower())
            if key[0] and key[1] and key not in seen:
                seen.add(key)
                rows.append(f"| {_cell(corr['asr'])} | **{_cell(corr['fixed'])}** | {_cell(corr.get('why') or '—')} |")
    lines += ([T["cols"], "|---|---|---|"] + rows if rows else [T["no_corrections"]]) + [""]
    uncertain = {(u["at"], str(u.get("quote", ""))): u for c in chunks for u in c["uncertain"] if u.get("quote")}
    if uncertain:
        lines += [f"**{T['uncertain']}**", ""]
        for (at, _), u in sorted(uncertain.items(), key=lambda kv: (kv[0][0] is None, kv[0][0] or 0)):
            lines.append("- " + (f"**[{clock(at)}]** " if at is not None else "") + f"«{_one_line(u['quote'])}»"
                         + (f" — {_one_line(u['why'])}" if u.get("why") else ""))
        lines.append("")
    flags = [f for s in segs for f in s.get("flags", [])]
    unedited = [r for c in chunks for r in c["unedited"]]
    lines += [f"**{T['fidelity']}**", "", "- " + T["fid_" + attribution].format(user=user),
              "- " + T["fid_flags"].format(h=flags.count("hallucination"), l=flags.count("loop"), e=flags.count("echo"))]
    if unedited:
        lines.append("- " + T["fid_unedited"].format(ranges=", ".join(f"{clock(a)} - {clock(b)}" for a, b in unedited)))
    if sum(c["strays"] for c in chunks):
        lines.append("- " + T["fid_strays"].format(n=sum(c["strays"] for c in chunks)))
    if notes is None and paragraphs:
        lines.append("- " + T["fid_final"])
    lines.append("- {coverage}")
    return "\n".join(lines) + "\n", {"topics": topics, "actions": actions, "decisions": decisions, "names": names}


# --- run ---------------------------------------------------------------------------------------------------

def _is_ours(path: Path) -> bool:
    """The file starts with our marker, before or after the rename."""
    head = path.read_text(encoding="utf-8").lstrip("﻿")
    return head.startswith(SENTINEL) or head.startswith(LEGACY_SENTINEL)


def target_path(folder: Path) -> Path:
    """transcripcion_completa.md unless a person or an agent wrote it; then the .afterhear.md beside it.
    A recording processed before the rename may already hold the .pensadero.md name: it is reused while the new name
    does not exist, so an old folder is not given a second copy of the same notes."""
    path = Path(folder) / "transcripcion_completa.md"
    if path.exists() and not _is_ours(path):
        new = path.with_name("transcripcion_completa.afterhear.md")
        old = path.with_name("transcripcion_completa.pensadero.md")
        return new if new.exists() or not old.exists() else old
    return path


def _context_header(ctx: dict, meta: dict, folder: Path, attribution: str, duration_ms: int) -> str:
    who = {"tracks": f"mic track = {ctx['user']} ('{ctx['user']}' lines), system track = the other participants "
                     "('Otros' lines). Track attribution is reliable.",
           "one_sided": f"ONLY THE OTHER SIDE WAS RECORDED (hasMic false). Every word belongs to someone else; {ctx['user']}'s "
                        "voice is absent. Lines carry no speaker label; do not attribute any turn to the user.",
           "none": f"The mic was recorded but the ASR gave no speaker labels ('?'). Attribute by content only when unambiguous."}
    return (f"Meeting: {_date_text(_started(meta, folder), 'en') or folder.name}, duration "
            f"{_human_duration(duration_ms)}.\nUser (the person behind the microphone): {ctx['user']}.\n"
            f"Attribution: {who[attribution]}\nLanguages present: {_language_text(ctx['langs'], 'en')}.")


def run(folder: Path, settings: dict, llm, progress=None) -> dict:
    """Write <folder>/transcripcion_completa.md from <folder>/transcript.json and meta.json.

    Returns {"md_path": str, "name": str, "summary": str, "sentenceSummary": str, "actionItems": [str],
             "coverage": {"segments": int, "uncovered": int, "hallucinations": int}}
    plus "stats" ({chunks, llm_calls, retries, unedited_chunks, corrections}), which callers may ignore.
    progress, if given, is called with a float in 0..1.
    """
    folder = Path(folder)
    rules_label, rules = load_rules(settings)           # fails before any LLM call
    tr_path = folder / "transcript.json"
    tr = transcript.load(tr_path)
    meta = recording.read_meta(folder)
    segs = tr["transcription"]
    if segs and not any("flags" in s for s in segs):    # an imported Pensieve transcript carries none
        transcript.flag_artifacts(segs)
    user = settings["user_name"]
    attribution = _attribution(meta, segs)
    duration_ms = int(meta.get("duration") or (max((s["offsets"]["to"] for s in segs), default=0)))
    langs = _languages(segs, tr.get("result", {}).get("language", ""))
    ui = "en" if langs[:1] == ["en"] else "es"
    ctx = {"user": user, "langs": langs, "ui": ui, "T": _T[ui], "language_name": {"es": "Spanish", "en": "English"}[ui],
           "system": _ROLE.replace("{path}", rules_label).replace("{rules}", rules)}
    ctx["header"] = _context_header(ctx, meta, folder, attribution, duration_ms)

    rows = build_rows(segs, attribution, user)
    ranges = chunk_ranges(rows) if rows else []
    counter = _CountingLLM(llm)
    chunks: list = [None] * len(ranges)
    with ThreadPoolExecutor(WORKERS) as pool:
        futures = {pool.submit(edit_chunk, rows[a:b], rows[max(0, a - CONTEXT_LINES):a], ctx, counter): k
                   for k, (a, b) in enumerate(ranges)}
        try:
            for done, future in enumerate(as_completed(futures), 1):
                chunks[futures[future]] = future.result()
                if progress:
                    progress(done / (len(ranges) + 1))
        except BaseException:   # a cancel raised by progress must not wait for every queued chunk
            pool.shutdown(wait=False, cancel_futures=True)
            raise
    if chunks and all(c["error"] for c in chunks):
        raise chunks[0]["error"]
    notes = _final_notes(chunks, ctx, counter) if chunks else None
    md, parts = _assemble(ctx, chunks, notes, tr, meta, folder, attribution, duration_ms)

    md_path = target_path(folder)
    md_path.write_text(md.replace("{coverage}", "(coverage pending)"), encoding="utf-8")
    cov = coverage(tr_path, md_path)
    line = ctx["T"]["fid_cov"].format(n=cov["segments"], u=cov["uncovered"])
    if cov["uncovered_at"]:
        line += " (" + ", ".join(clock(s) for s in cov["uncovered_at"][:20]) + ")"
    md_path.write_text(md.replace("{coverage}", line), encoding="utf-8")
    if progress:
        progress(1.0)
    n = notes or {}
    return {
        "md_path": str(md_path),
        "name": _one_line(n.get("title") or ctx["T"]["default_name"].format(date=_date_text(_started(meta, folder), ui) or folder.name)),
        "summary": _one_line(n.get("summary", "")),
        "sentenceSummary": _one_line(n.get("sentence_summary", "")),
        "actionItems": [f"{a['owner']}: {a['task']}" for a in parts["actions"]],
        "coverage": {k: cov[k] for k in ("segments", "uncovered", "hallucinations")},
        "stats": {"chunks": len(chunks), "llm_calls": counter.calls, "retries": sum(c["retries"] for c in chunks),
                  "unedited_chunks": sum(1 for c in chunks if c["unedited"]),
                  "unedited_reasons": [c["reason"] for c in chunks if c["failed"]],
                  "first_attempt_failures": [c["first_failure"] for c in chunks if c["first_failure"]],
                  "corrections": sum(len(c["corrections"]) for c in chunks)},
    }


# --- selftest ----------------------------------------------------------------------------------------------

def _fake_rules(headings=WANTED) -> str:
    return "# Correction rules\n\nintro\n\n" + "".join(f"## {h}, and more\n\ntext of {h}\n\n### sub of {h}\n\nsub text\n\n"
                                                       for h in headings) + "## Not a wanted section\n\nnot wanted\n"


class _FakeLLM:
    """No network. mode: ok | gappy (first reply leaves lines uncovered) | garbage | down."""

    def __init__(self, mode="ok"):
        self.mode, self.calls = mode, 0

    def chat(self, system, user):
        self.calls += 1
        if system.startswith("You receive notes"):
            return '{"title": "Título", "sentence_summary": "Una frase.", "summary": "Resumen.", "context": "Contexto [01:00].", ' \
                   '"participants": ["Dani"], "topics": [{"from": "00:00", "topic": "Uno"}, {"from": "00:00", "topic": "dup"}], ' \
                   '"decisions": ["Decidido"], "actions": [{"owner": "Alex", "task": "Hacer", "at": "00:05"}]}'
        if self.mode == "down":
            raise LLMError("down")
        if self.mode == "garbage":
            return "no tags at all"
        lines = re.findall(r"^\[(\d+:\d{2})\] (?:\([^)]*\) )?(.*)$", user.split("Chunk lines:")[1], re.M)
        if self.mode == "gappy" and "previous reply failed" not in user:
            lines = lines[:1]
        body = "\n\n".join(f"**[{t}]** — {x}" for t, x in lines)
        return (f"<body>\n{body}\n</body>\n<corrections>[{{\"asr\": \"Jeff\", \"fixed\": \"Jev\", \"why\": \"glosario\"}}]</corrections>\n"
                f"<uncertain>[{{\"at\": \"{lines[0][0]}\", \"quote\": \"x\", \"why\": \"y\"}}]</uncertain>\n<topics>[{{\"from\": \"{lines[0][0]}\", \"topic\": \"Uno\"}}]</topics>\n"
                "<decisions>not json</decisions>\n<actions>[]</actions>")


def selftest() -> None:
    import os
    import tempfile

    assert clock(75 * 60 + 10) == "75:10" and clock(5) == "00:05" and parse_clock("[75:10]") == 4510 and parse_clock("x") is None

    # rules loader: sections kept in file order, others dropped, errors name the label and the heading; the
    # bundled rules load with no custom file, and the prompt carries them between the RULES markers
    text = rule_sections(_fake_rules(), "custom rules")
    assert "text of Correcting the ASR" in text and "sub text" in text and "not wanted" not in text
    assert text.index("ASR artifacts") < text.index("Correcting the ASR") < text.index("Pitfalls")
    for missing in REQUIRED:
        try:
            rule_sections(_fake_rules([h for h in WANTED if h != missing]), "custom rules")
            raise AssertionError("no error")
        except RuleError as exc:
            assert "custom rules" in str(exc) and missing in str(exc)
    kept = rule_sections(_fake_rules([h for h in WANTED if h != "Pitfalls"]), "custom rules")
    assert [line for line in kept.splitlines() if line.startswith("## ")] and "## Pitfalls" not in kept
    assert load_rules({"postprocess": {"rules_path": ""}})[0] == "bundled defaults"
    label, bundled = load_rules({"postprocess": {"rules_path": ""}})
    assert "## Correcting the ASR" in bundled
    filled = _ROLE.replace("{path}", label).replace("{rules}", bundled)
    assert "=== RULES (bundled defaults) ===" in filled and "=== END RULES ===" in filled and "{rules}" not in filled

    # reply parser
    ok = parse_reply("pre <body>\n**[00:01]** — hola\n</body><corrections>```json\n[{\"asr\": \"a\", \"fixed\": \"b\"}]\n```</corrections>"
                     "<decisions>[\"d\", 3]</decisions><topics>{broken</topics>")
    assert ok["body"].startswith("**[00:01]**") and ok["corrections"] == [{"asr": "a", "fixed": "b"}]
    assert ok["decisions"] == ["d"] and ok["topics"] == [] and ok["uncertain"] == [] and ok["actions"] == []
    assert parse_reply("<corrections>[]</corrections>") is None and parse_reply("<body>  </body>") is None
    assert _json_object('x {"a": 1} y') == {"a": 1} and _json_object("nothing") is None

    # coverage: range covers itself, point covers +80 s (with 5 s slack), offset shifts the segments
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        tpath, mpath = folder / "transcript.json", folder / "x.md"

        def cov(starts, md, offset=0):
            tpath.write_text(json.dumps({"transcription": [{"offsets": {"from": s * 1000, "to": s * 1000 + 500},
                                                            "text": "Gracias." if s == 0 else "t"} for s in starts]}), encoding="utf-8")
            mpath.write_text(md, encoding="utf-8")
            return coverage(tpath, mpath, offset)

        assert cov([0, 80, 81], "**[00:00]** a")["uncovered_at"] == [81] and cov([0, 80], "**[00:00]** a")["hallucinations"] == 1
        assert cov([0, 85], "[00:00]")["uncovered_at"] == [85]
        assert cov([100, 130, 200], "[01:40 - 02:10] x")["uncovered_at"] == [200]
        assert cov([100, 175], "[01:40 – 02:10] [03:00]")["uncovered"] == 0 and cov([94, 96], "[01:40 - 02:10]")["uncovered_at"] == [94]
        assert cov([5, 80], "[01:00]", offset=60)["uncovered"] == 0 and cov([5], "[00:00]", offset=100)["uncovered_at"] == [105]
        assert cov([75 * 60 + 10], "**[75:10]**")["uncovered"] == 0 and cov([1], "[term. inc.] 00:01")["uncovered"] == 1

        # never clobber
        assert target_path(folder).name == "transcripcion_completa.md"
        (folder / "transcripcion_completa.md").write_text(SENTINEL + "\nold", encoding="utf-8")
        assert target_path(folder).name == "transcripcion_completa.md"
        (folder / "transcripcion_completa.md").write_text(LEGACY_SENTINEL + "\nold", encoding="utf-8")
        assert target_path(folder).name == "transcripcion_completa.md", "a file we wrote before the rename is ours"
        (folder / "transcripcion_completa.md").write_text("# written by a person", encoding="utf-8")
        assert target_path(folder).name == "transcripcion_completa.afterhear.md"
        (folder / "transcripcion_completa.pensadero.md").write_text(SENTINEL + "\nfrom before the rename", encoding="utf-8")
        assert target_path(folder).name == "transcripcion_completa.pensadero.md", "an old folder reuses its notes file"
        (folder / "transcripcion_completa.afterhear.md").write_text(SENTINEL + "\nnew", encoding="utf-8")
        assert target_path(folder).name == "transcripcion_completa.afterhear.md", "the new name wins when both exist"

    # chunker: only at segment boundaries, at the biggest pause near the target, every row exactly once
    rows = [{"start_ms": i * 10_000 + (3_000 if i >= 33 else 0), "end_ms": i * 10_000 + 9_000 + (3_000 if i >= 33 else 0)}
            for i in range(100)]          # 1 s pauses, except 4 s before row 33 (333 s, inside the window)
    cuts = chunk_ranges(rows)
    assert cuts[0] == (0, 33) and cuts[-1][1] == 100 and all(a[1] == b[0] for a, b in zip(cuts, cuts[1:]))
    assert all(abs(rows[b]["start_ms"] - rows[a]["start_ms"] - 300_000) <= 60_000 for a, b in cuts[:-1])
    assert chunk_ranges(rows[:30]) == [(0, 30)] and chunk_ranges([]) == []
    sparse = [{"start_ms": 0, "end_ms": 1000}, {"start_ms": 900_000, "end_ms": 901_000}, {"start_ms": 905_000, "end_ms": 906_000}]
    assert chunk_ranges(sparse) == [(0, 1), (1, 3)]

    # check_chunk: coverage by markers, strays never count
    assert check_chunk("**[10:00]** a **[10:50]** b", [600, 650, 700], 600, 705) == ([], [])
    assert check_chunk("**[10:00]** a", [600, 690], 600, 700)[0] == [1]
    bad, strays = check_chunk("**[10:00]** a [30:00] [11:00 - 31:00]", [600, 1800], 600, 700)
    assert bad == [1] and len(strays) == 2
    assert _neutralise("a [30:00] b", [(2, 9)]) == "a 30:00 b"

    # end to end with a fake LLM
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["AFTERHEAR_HOME"] = tmp
        custom = Path(tmp) / "rules.md"
        custom.write_text(_fake_rules(), encoding="utf-8")
        settings = {"user_name": "Alex", "postprocess": {"rules_path": str(custom)}}
        globals()["RETRY_PAUSE_S"] = 0

        def make(name, hasmic, n=30, speaker=True):
            folder = Path(tmp) / name
            folder.mkdir()
            segs = [{"offsets": {"from": i * 20_000, "to": i * 20_000 + 15_000}, "text": f"frase {i}",
                     "speaker": ("1" if i % 2 else "0") if speaker else "?", "flags": []} for i in range(n)]
            segs[5]["text"], segs[5]["flags"] = "Gracias.", ["hallucination"]
            (folder / "transcript.json").write_text(json.dumps({"result": {"language": "es"}, "transcription": segs}), encoding="utf-8")
            recording.update_meta(folder, {"started": "2026-09-30T15:10:05.658Z", "duration": n * 20_000, "hasMic": hasmic})
            return folder

        seen = []
        out = run(make("a", True), settings, _FakeLLM(), seen.append)
        md = (Path(tmp) / "a" / "transcripcion_completa.md").read_text(encoding="utf-8")
        assert md.startswith(SENTINEL) and out["coverage"]["uncovered"] == 0 and out["coverage"]["segments"] == 30
        assert out["stats"]["chunks"] == 2 and out["stats"]["retries"] == 0 and out["name"] == "Título"
        assert "## Contenido" not in md and "## Uno" in md and "| Jeff | **Jev** | glosario |" in md and "Contexto 01:00." in md
        assert "- [ ] **Alex**: Hacer [00:05]" in md and "**Participantes:** **Alex** y Dani." in md and "(coverage pending)" not in md
        assert "0 sin cubrir" in md and seen[-1] == 1.0 and seen == sorted(seen) and "ecos del altavoz" in md

        one = run(make("b", False, n=60, speaker=False), settings, _FakeLLM("gappy"))
        md = (Path(tmp) / "b" / "transcripcion_completa.md").read_text(encoding="utf-8")
        assert one["coverage"]["uncovered"] == 0 and one["stats"]["retries"] == one["stats"]["chunks"] and "sin editar" not in md
        assert "## Contenido" in md and "Solo está grabada una de las dos voces" in md and "| 00:00 - 20:00 | Uno |" in md

        raw = run(make("c", True), settings, _FakeLLM("garbage"))
        md = (Path(tmp) / "c" / "transcripcion_completa.md").read_text(encoding="utf-8")
        assert raw["coverage"]["uncovered"] == 0 and raw["stats"]["unedited_chunks"] == 2 and len(raw["stats"]["unedited_reasons"]) == 2 and "_(sin editar)_" in md
        assert "**[00:00]** _(sin editar)_ " in md and "Tramos sin editar" in md and md.count("frase 29") == 1

        try:
            run(make("d", True), settings, _FakeLLM("down"))
            raise AssertionError("no error")
        except LLMError:
            pass
        folder = make("f", True)
        (folder / "transcripcion_completa.md").write_text("mine", encoding="utf-8")
        out = run(folder, settings, _FakeLLM())
        assert out["md_path"].endswith("transcripcion_completa.afterhear.md") and (folder / "transcripcion_completa.md").read_text() == "mine"
        settings["postprocess"]["rules_path"] = str(Path(tmp) / "missing.md")
        try:
            run(make("g", True), settings, _FakeLLM())
            raise AssertionError("no error")
        except RuleError as exc:
            assert "missing.md" in str(exc)
    print("postprocess selftest ok")


def _main(argv: list[str]) -> None:
    from afterhear import config
    from afterhear.llm import LLMClient

    settings = config.load()
    out = run(Path(argv[0]), settings, LLMClient(settings), lambda p: print(f"progress {p:.0%}", file=sys.stderr))
    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
    elif len(sys.argv) > 1:
        _main(sys.argv[1:])
