"""transcript.json: read both Pensieve schemas, merge per-track ASR output, flag ASR artifacts, write it back
in Pensieve's schema so every existing reader (the pensieve-transcription skill included) keeps working.

Schema written (Pensieve's fields first, Afterhear's additions marked):

    {
      "result": {"language": "es"},                       # majority language by speech duration
      "transcription": [
        {"timestamps": {"from": "00:00:01,230", "to": "00:00:04,560"},
         "offsets": {"from": 1230, "to": 4560},            # ms, int
         "text": "...",
         "speaker": "1",                                   # Pensieve: "1" = mic (Me), "0" = screen (They),
                                                           #           "" = unknown (single mixed source)
         "source": "mic",                                  # + mic | screen | mixed
         "lang": "es",                                     # + per-segment language
         "flags": []}                                      # + any of: hallucination, loop, echo
      ],
      "asr": {"backend": "...", "model": "...", "language_mode": "...", "created": "ISO", "rtf": 0.02}   # +
    }

Flags never delete a segment: the corrected transcript and the coverage check still see every one.
    hallucination  whisper-style filler over dead air ("Gracias", "Subtítulos realizados por...", ...)
    loop           the same text repeated by consecutive segments of one track (3 or more in a row)
    echo           a mic segment that overlaps a screen segment with near-identical text (speakers, no headset)

flag_artifacts() is public because an imported Pensieve transcript has no flags: postprocess calls it on
such a file instead of re-running the merge.

    python -m afterhear.transcript --selftest

Owner: builder B3.
"""
import bisect
import difflib
import json
import os
import re
import sys
import unicodedata
from pathlib import Path

SPEAKER_ME = "1"
SPEAKER_THEM = "0"
SPEAKER_UNKNOWN = ""

_SPEAKER_OF = {"mic": SPEAKER_ME, "screen": SPEAKER_THEM, "mixed": SPEAKER_UNKNOWN}
_TRACK_OF = {SPEAKER_ME: "mic", SPEAKER_THEM: "screen"}

# Whisper's silence fillers, matched on normalised text (lowercase, no accents, no punctuation).
_FILLER = re.compile(
    r"^(gracias( por ver( el| este)?( video)?)?|suscribete( al canal)?|subtitulos (realizados )?por .*"
    r"|thank you( for watching)?|thanks for watching)$"
)
_FILLER_MAX_WORDS = 12
_LOOP_MIN_RUN = 3
_ECHO_MIN_RATIO = 0.75
_TS = re.compile(r"^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$")


def normalise(text: str) -> str:
    """Lowercase, strip accents and punctuation, collapse whitespace: the form artifacts are compared in."""
    plain = unicodedata.normalize("NFKD", text.lower())
    plain = "".join(c for c in plain if not unicodedata.combining(c))
    return " ".join(re.sub(r"[^a-z0-9]+", " ", plain).split())


def ts_to_ms(value) -> int:
    """'HH:MM:SS,mmm' or 'HH:MM:SS.mmm' -> ms. An int passes through."""
    if isinstance(value, int):
        return value
    m = _TS.match(str(value).strip())
    if not m:
        raise ValueError(f"unreadable timestamp {value!r}")
    h, mi, s, frac = m.groups()
    return ((int(h) * 60 + int(mi)) * 60 + int(s)) * 1000 + int(frac.ljust(3, "0"))


def ms_to_ts(ms: int) -> str:
    s, milli = divmod(int(ms), 1000)
    return "%02d:%02d:%02d,%03d" % (s // 3600, s // 60 % 60, s % 60, milli)


def _bound(seg: dict, key: str) -> int:
    offsets = seg.get("offsets") or {}
    if isinstance(offsets.get(key), int):
        return offsets[key]
    stamp = (seg.get("timestamps") or {}).get(key)
    if stamp is not None:
        return ts_to_ms(stamp)
    return _bound(seg, "from") if key == "to" else 0


def load(path: Path) -> dict:
    """Read transcript.json in either Pensieve schema (old `timestamps.from` strings or `offsets.from` ms)
    and return it with every segment carrying integer offsets.from / offsets.to."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    for seg in data.get("transcription", []):
        start, end = _bound(seg, "from"), _bound(seg, "to")
        seg["offsets"] = {**(seg.get("offsets") or {}), "from": start, "to": end}
    return data


def _track(seg: dict) -> str:
    return seg.get("source") or _TRACK_OF.get(seg.get("speaker"), "mixed")


def _is_filler(text: str) -> bool:
    norm = normalise(text)
    return bool(norm) and len(norm.split()) <= _FILLER_MAX_WORDS and bool(_FILLER.match(norm))


def _flag_loops(segs: list[dict]) -> None:
    by_track: dict[str, list[dict]] = {}
    for seg in segs:
        by_track.setdefault(_track(seg), []).append(seg)
    for track_segs in by_track.values():
        run: list[dict] = []
        for seg in track_segs + [None]:
            norm = normalise(seg["text"]) if seg else None
            if run and (seg is None or not norm or norm != normalise(run[0]["text"])):
                if len(run) >= _LOOP_MIN_RUN:
                    for repeat in run[1:]:
                        repeat["flags"].append("loop")
                run = []
            if seg and norm:
                run.append(seg)


def _flag_echoes(segs: list[dict]) -> None:
    screen = sorted((s for s in segs if _track(s) == "screen"), key=lambda s: s["offsets"]["from"])
    if not screen:
        return
    starts = [s["offsets"]["from"] for s in screen]
    longest = max(s["offsets"]["to"] - s["offsets"]["from"] for s in screen)
    for mic in (s for s in segs if _track(s) == "mic"):
        a, b = mic["offsets"]["from"], mic["offsets"]["to"]
        norm = normalise(mic["text"])
        if b <= a or not norm:
            continue
        lo = bisect.bisect_left(starts, a - longest)
        for other in screen[lo:]:
            if other["offsets"]["from"] >= b:
                break
            overlap = min(b, other["offsets"]["to"]) - max(a, other["offsets"]["from"])
            if overlap * 2 >= b - a and difflib.SequenceMatcher(None, norm, normalise(other["text"])).ratio() >= _ECHO_MIN_RATIO:
                mic["flags"].append("echo")
                break


def flag_artifacts(segments: list[dict]) -> None:
    """Set segment["flags"] on every segment (resetting it). Never removes or edits a segment."""
    for seg in segments:
        seg["flags"] = ["hallucination"] if _is_filler(seg["text"]) else []
    _flag_loops(segments)
    _flag_echoes(segments)


def _majority_language(segs: list[dict]) -> str:
    seconds: dict[str, int] = {}
    for seg in segs:
        if seg.get("lang") and not seg["flags"]:
            seconds[seg["lang"]] = seconds.get(seg["lang"], 0) + seg["offsets"]["to"] - seg["offsets"]["from"]
    return max(seconds, key=seconds.get) if seconds else ""


def merge(tracks: dict[str, list[dict]], asr_info: dict) -> dict:
    """tracks: {"mic"|"screen"|"mixed": [Segment{start_ms, end_ms, text, lang}]} -> a transcript dict in the
    schema above, sorted by start, speakers mapped, artifacts flagged, result.language set."""
    segs = []
    for source, items in tracks.items():
        for item in items:
            segs.append({
                "timestamps": {"from": ms_to_ts(item["start_ms"]), "to": ms_to_ts(item["end_ms"])},
                "offsets": {"from": int(item["start_ms"]), "to": int(item["end_ms"])},
                "text": item["text"],
                "speaker": _SPEAKER_OF[source],
                "source": source,
                "lang": item.get("lang") or "",
                "flags": [],
            })
    segs.sort(key=lambda s: (s["offsets"]["from"], s["offsets"]["to"]))
    flag_artifacts(segs)
    return {"result": {"language": _majority_language(segs)}, "transcription": segs, "asr": dict(asr_info)}


def write(path: Path, transcript: dict) -> None:
    path = Path(path)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(transcript, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def _seg(start, end, text, lang="es"):
    return {"start_ms": start, "end_ms": end, "text": text, "lang": lang}


def selftest() -> None:
    import tempfile

    assert ts_to_ms("01:02:03,450") == 3723450 and ts_to_ms("00:00:01.5") == 1500 and ts_to_ms(7) == 7
    assert ms_to_ts(3723450) == "01:02:03,450" and ms_to_ts(75_000) == "00:01:15,000"
    assert normalise("¡Suscríbete al canal!") == "suscribete al canal"

    # merge: speakers, strings, sort, flags
    loop = [_seg(10_000 + i * 2000, 11_500 + i * 2000, "Vamos a ver esto", "es") for i in range(4)]
    mic = [_seg(0, 3000, "Hola, ¿me escuchan bien?"), _seg(40_000, 42_000, "Gracias."),
           _seg(60_000, 64_000, "eso es lo que quería decir ahora mismo"),
           _seg(70_000, 72_000, "Gracias por ver el video", "es")] + loop
    screen = [_seg(3500, 6000, "Sí, te escuchamos"), _seg(60_200, 64_100, "Eso es lo que quería decir ahora mismo."),
              _seg(80_000, 83_000, "Subtítulos realizados por la comunidad de Amara.org"),
              _seg(90_000, 98_000, "Thank you for the long explanation about the architecture", "en")]
    out = merge({"screen": screen, "mic": mic}, {"backend": "x"})
    segs = out["transcription"]
    assert [s["offsets"]["from"] for s in segs] == sorted(s["offsets"]["from"] for s in segs)
    assert segs[0]["speaker"] == "1" and segs[0]["source"] == "mic" and segs[0]["timestamps"]["from"] == "00:00:00,000"
    assert segs[1]["speaker"] == "0" and out["asr"] == {"backend": "x"}
    by_text = {s["text"]: s["flags"] for s in segs if s["source"] == "mic"}
    assert by_text["Gracias."] == ["hallucination"] and by_text["Gracias por ver el video"] == ["hallucination"]
    assert by_text["Hola, ¿me escuchan bien?"] == []
    assert by_text["eso es lo que quería decir ahora mismo"] == ["echo"]
    assert [s["flags"] for s in segs if s["text"] == "Vamos a ver esto"] == [[], ["loop"], ["loop"], ["loop"]]
    assert any(s["flags"] == ["hallucination"] and s["source"] == "screen" for s in segs)
    assert next(s for s in segs if s["text"].startswith("Thank you for the long"))["flags"] == []
    assert out["result"]["language"] == "es"
    assert merge({"mixed": [_seg(0, 1000, "x", "")]}, {})["result"]["language"] == ""
    two_in_a_row = merge({"mic": [_seg(0, 1, "no"), _seg(2, 3, "no"), _seg(4, 5, "si")]}, {})
    assert all(s["flags"] == [] for s in two_in_a_row["transcription"])

    # flag_artifacts on an imported (Pensieve-style) file: speaker only, no source
    imported = [{"offsets": {"from": 0, "to": 1000}, "text": " Gracias.", "speaker": "?"}]
    flag_artifacts(imported)
    assert imported[0]["flags"] == ["hallucination"]

    # load: both schemas, extra fields preserved; write round-trip keeps non-ASCII readable
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "transcript.json"
        path.write_text(json.dumps({"systeminfo": "s", "transcription": [
            {"timestamps": {"from": "00:01:02,500", "to": "00:01:04.250"}, "text": "viejo", "extra": 1},
            {"timestamps": {"from": "00:00:00,000", "to": "00:00:01,000"}, "offsets": {"from": 10, "to": 20}, "text": "nuevo"},
            {"offsets": {"from": 5000, "to": 6000}, "text": "solo offsets"}]}), encoding="utf-8")
        got = load(path)
        s0, s1, s2 = got["transcription"]
        assert s0["offsets"] == {"from": 62500, "to": 64250} and s0["extra"] == 1 and got["systeminfo"] == "s"
        assert s1["offsets"] == {"from": 10, "to": 20} and s2["offsets"] == {"from": 5000, "to": 6000}
        write(path, out)
        assert "¿me escuchan bien?" in path.read_text(encoding="utf-8")
        assert load(path)["transcription"][0]["flags"] == [] and load(path)["asr"] == {"backend": "x"}
    print("transcript selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
