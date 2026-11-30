"""The search index over every recording: SQLite (FTS5 for words, a BLOB per window for vectors) plus
embeddings from an OpenAI-compatible server (by default nomic-embed-text on 127.0.0.1:11434). The recording
folders are the source of truth; library.db is rebuildable from them at any time (reindex_all).

What gets indexed, per recording, in order of preference:
  1. the body of transcripcion_completa.md: the corrected text (glossary applied, "Kubeflow" not "Qflow").
     Its paragraphs start with a time marker, in several formats across files: **[mm:ss]**, [mm:ss],
     [mmm:ss], [h:mm:ss], [abs -> rel] (the left side counts) and "### [h:mm:ss] - speaker N".
  2. otherwise transcript.json, minus segments flagged hallucination, loop or echo.
Either source becomes "units" {start_ms, end_ms, text, speaker}, and units are grouped into windows of about
45 s (windows()). A window is the unit of embedding, search and citation.

Search is hybrid: cosine over a cached numpy matrix plus FTS5 bm25, fused by reciprocal rank fusion. ask()
is RAG on top: the best windows go to the LLM as numbered excerpts, and only the cited ones come back.

    python -m afterhear.library --selftest
"""
import json
import re
import sqlite3
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

import httpx
import numpy as np

from afterhear import recording

MD_NAME = "transcripcion_completa.md"
JSON_NAME = "transcript.json"
BAD_FLAGS = ("hallucination", "loop", "echo")
BATCH = 64            # texts per embeddings request
CANDIDATES = 50       # per ranking (vector, FTS) before fusion
RRF_K = 60

SCHEMA = """
CREATE TABLE IF NOT EXISTS recordings (
    id TEXT PRIMARY KEY, name TEXT, started TEXT, duration_ms INTEGER, folder TEXT,
    source_kind TEXT, source_mtime REAL, indexed_at REAL);
CREATE TABLE IF NOT EXISTS windows (
    id INTEGER PRIMARY KEY, recording_id TEXT, start_ms INTEGER, end_ms INTEGER,
    text TEXT, speakers TEXT, vector BLOB);
CREATE INDEX IF NOT EXISTS windows_recording ON windows(recording_id);
CREATE VIRTUAL TABLE IF NOT EXISTS windows_fts USING fts5(text, tokenize="unicode61 remove_diacritics 2");
"""

SYSTEM_PROMPT = (
    "You answer questions about the user's recorded work meetings, using only the numbered transcript "
    "excerpts you are given. Rules: use nothing outside the excerpts; answer in the language of the "
    "question; cite every claim with the number of its excerpt in square brackets, like [2] or [1][3]; if "
    "the excerpts do not contain the answer, say so plainly in the language of the question and do not "
    "guess. The transcripts come from speech recognition, so names and terms may be misspelled, and a "
    "recording may hold only one side of a call. Be concise. The user asking is {user}."
)


class EmbeddingsError(RuntimeError):
    """The embeddings service is down, or the model is not installed."""


class Embedder:
    """The one client for the embeddings service (settings.embeddings): an OpenAI-shaped /v1/embeddings
    endpoint, by default a local llama.cpp or Ollama server. A task-prefixed model ranks a query embedded
    without its prefix worse, so the prefix is applied here: documents and queries differ."""
    DOCUMENT = "title: none | text: "
    QUERY = "task: search result | query: "

    def __init__(self, settings: dict):
        cfg = settings["embeddings"]
        self.model = cfg["model"]
        self.base_url = cfg["base_url"].rstrip("/")
        self._client = httpx.Client(timeout=120)

    def embed_documents(self, texts: list[str]):
        """-> numpy float32 array (len(texts), dim), L2-normalised."""
        rows = []
        for i in range(0, len(texts), BATCH):
            rows.extend(self._embed_batch([self.DOCUMENT + t for t in texts[i:i + BATCH]]))
        if not rows:
            return np.zeros((0, 0), dtype=np.float32)
        matrix = np.asarray(rows, dtype=np.float32)
        norms = np.linalg.norm(matrix, axis=1, keepdims=True)
        return matrix / np.where(norms == 0, 1, norms)

    def embed_query(self, text: str):
        """-> numpy float32 vector (dim,), L2-normalised."""
        row = np.asarray(self._embed_batch([self.QUERY + text])[0], dtype=np.float32)
        return row / (np.linalg.norm(row) or 1)

    def _embed_batch(self, batch: list[str]) -> list:
        try:
            r = self._client.post(f"{self.base_url}/v1/embeddings", json={"model": self.model, "input": batch})
            r.raise_for_status()
        except httpx.HTTPStatusError as exc:
            raise EmbeddingsError(f"{self.model} at {self.base_url}: {exc.response.status_code} "
                                  f"{exc.response.text[:200]}") from exc
        except httpx.HTTPError as exc:
            raise EmbeddingsError(f"cannot reach the embeddings server at {self.base_url}; "
                                  f"is the embed-gemma2 container running? ({exc})") from exc
        return [d["embedding"] for d in sorted(r.json()["data"], key=lambda d: d["index"])]


# ---- reading a recording folder into units: {start_ms, end_ms, text, speaker} ----

_TIME = r"(\d{1,3}(?::\d{2}){1,2})"
_MARKER = re.compile(r"^(?:\*\*)?\[" + _TIME + r"(?:\s[^\]]*)?\](?:\*\*)?\s*")
_HEAD_MARKER = re.compile(r"^#{3,6}\s+\[" + _TIME + r"\]\s*[—–-]\s*speaker\s+(\S+)\s*$")
_BODY_END = re.compile(r"^#{1,3}\s*(Notas de edici|Decisiones y action|Verificaci|Resumen y decisiones|Outcome)", re.I)
_SPEAKER = re.compile(r"^\*?\(([^)]{1,24})\)\*?\s*(.*)$")
_STRUCTURAL = ("#", "|", ">", "- ", "* ", "---", "⚠")


def clock_ms(clock: str) -> int:
    """'mm:ss', 'mmm:ss' or 'h:mm:ss' -> milliseconds."""
    parts = [int(p) for p in clock.split(":")]
    h, m, s = ([0] + parts)[-3:]
    return ((h * 60 + m) * 60 + s) * 1000


def _clean(text: str) -> tuple[str, str]:
    """Marker-line remainder -> (speaker, text): drop the dash, "(Name)" prefix, quotes and bold marks."""
    text = text.lstrip(" —–-")
    speaker = ""
    found = _SPEAKER.match(text)
    if found:
        speaker, text = found.group(1), found.group(2).lstrip(" —–-")
    text = " ".join(text.replace("**", "").split())
    if text[:1] in '"«':
        text = text[1:]
    if text[-1:] in '"»':
        text = text[:-1]
    return speaker, text.strip()


def parse_markdown(md: str) -> list[dict]:
    """The paragraphs of a transcripcion_completa.md body as units. A paragraph runs from its marker to
    the next marker (that is its end time); headings, tables, bullets and the sections after the body
    never become units."""
    marks, current = [], None
    for raw in md.splitlines():
        line = raw.strip()
        if _BODY_END.match(line):
            break
        head = _HEAD_MARKER.match(line)
        found = _MARKER.match(line)
        if head:
            current = {"start_ms": clock_ms(head.group(1)), "speaker": head.group(2), "lines": [], "head": True}
        elif found:
            current = {"start_ms": clock_ms(found.group(1)), "speaker": "", "lines": [line[found.end():]], "head": False}
        elif not line:
            if current and not (current["head"] and not current["lines"]):
                current = None   # a "### [t] - speaker" heading keeps waiting for its text after a blank line
            continue
        elif line.startswith(_STRUCTURAL):
            current = None
            continue
        elif current:
            current["lines"].append(line)
            continue
        else:
            continue
        marks.append(current)
    return _units_from_marks(marks)


def _units_from_marks(marks: list[dict]) -> list[dict]:
    units = []
    for i, mark in enumerate(marks):
        speaker, text = _clean(" ".join(mark["lines"]))
        if not text:
            continue
        following = marks[i + 1]["start_ms"] if i + 1 < len(marks) else 0
        end = following if following > mark["start_ms"] else mark["start_ms"] + max(3000, 70 * len(text))
        units.append({"start_ms": mark["start_ms"], "end_ms": end, "text": text,
                      "speaker": mark["speaker"] or speaker})
    return units


def _segment_ms(seg: dict) -> tuple[int, int]:
    """Both Pensieve schemas: current offsets.from/to in ms, old timestamps.from/to as 'HH:MM:SS,mmm'."""
    if isinstance(seg.get("offsets"), dict):
        return int(seg["offsets"]["from"]), int(seg["offsets"]["to"])
    def millis(stamp: str) -> int:
        clock, ms = stamp.split(",")
        return clock_ms(clock) + int(ms)

    return millis(seg["timestamps"]["from"]), millis(seg["timestamps"]["to"])


def read_segments(path: Path) -> list[dict]:
    """transcript.json -> units, skipping segments flagged hallucination, loop or echo."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    raw = data if isinstance(data, list) else (data.get("transcription") or data.get("segments") or [])
    units = []
    for seg in raw:
        flags = [str(f).lower() for f in seg.get("flags") or []]
        text = " ".join(str(seg.get("text", "")).split())
        if not text or any(bad in flag for flag in flags for bad in BAD_FLAGS):
            continue
        start, end = _segment_ms(seg)
        units.append({"start_ms": start, "end_ms": end, "text": text, "speaker": str(seg.get("speaker") or "")})
    return units


def _load_units(folder: Path) -> tuple:
    """-> (source_kind, source_path, units); (None, None, []) when the folder has no transcript."""
    md_path, json_path = folder / MD_NAME, folder / JSON_NAME
    if md_path.is_file():
        units = parse_markdown(md_path.read_text(encoding="utf-8"))
        if units:
            return "md", md_path, units
    if json_path.is_file():
        return "json", json_path, read_segments(json_path)
    return None, None, []


# ---- windows, fusion, query sanitising ----

def windows(segments: list[dict], target_s: int = 45, max_chars: int = 900) -> list[dict]:
    """Group transcript segments into overlapping search windows: {start_ms, end_ms, text, speakers}.

    A window closes once it spans target_s or the next unit would push it past max_chars; a unit is never
    split, so a single long paragraph can exceed max_chars alone. The next window starts at the last unit
    of the previous one, so every boundary unit is searchable in two contexts."""
    out, i, n = [], 0, len(segments)
    while i < n:
        j, chars = i, 0
        while j < n:
            if j > i and chars + len(segments[j]["text"]) + 1 > max_chars:
                break
            chars += len(segments[j]["text"]) + 1
            j += 1
            if segments[j - 1]["end_ms"] - segments[i]["start_ms"] >= target_s * 1000:
                break
        group = segments[i:j]
        speakers = sorted({u["speaker"] for u in group if u.get("speaker") and u["speaker"] != "?"})
        out.append({"start_ms": group[0]["start_ms"], "end_ms": group[-1]["end_ms"],
                    "text": " ".join(u["text"] for u in group), "speakers": speakers})
        if j >= n:
            break
        i = j - 1 if j - 1 > i else j
    return out


def rrf(rankings: list[list[int]], k: int = RRF_K) -> dict[int, float]:
    """Reciprocal rank fusion: each ranking (best first) gives 1/(k + rank), rank from 1."""
    scores: dict[int, float] = {}
    for ranking in rankings:
        for rank, item in enumerate(ranking, start=1):
            scores[item] = scores.get(item, 0.0) + 1.0 / (k + rank)
    return scores


def fts_query(text: str) -> str:
    """User text -> a safe FTS5 MATCH string: every word quoted, OR-ed, never raw syntax."""
    words = dict.fromkeys(w for w in re.findall(r"\w+", text.lower()) if len(w) > 1)
    return " OR ".join(f'"{w}"' for w in list(words)[:32])


def _clock(ms: int) -> str:
    return f"{ms // 60000:02d}:{ms // 1000 % 60:02d}"


def _date(started: str) -> str:
    try:
        return datetime.fromisoformat(started.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d")
    except ValueError:
        return started[:10]


_WINDOWS_FOLDER = re.compile(r"^[A-Za-z]:[\\/]|\\")


def rebased_folder(folder: str, recording_id: str, root: Path) -> str | None:
    """A row recorded on Windows holds a C:\\... path; on another platform the recording lives under the
    current recordings root with the same folder name. Returns the rebased path, or None when `folder` is
    already native."""
    if sys.platform == "win32" or not folder or not _WINDOWS_FOLDER.search(folder):
        return None
    return str(Path(root) / recording_id)

class Library:
    def __init__(self, db_path: Path, settings: dict, embedder: "Embedder | None" = None):
        self.db_path = Path(db_path)
        self.settings = settings
        self.embedder = embedder or Embedder(settings)
        self._cache = None                  # (signature, ids, matrix)
        self._cache_lock = threading.Lock()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._db() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            self._rebase_windows_folders(db)

    def _recordings_root(self) -> Path:
        from afterhear import config
        raw = self.settings.get("recordings_dir") or ""
        return Path(raw).expanduser() if raw else config.home() / "recordings"

    def _rebase_windows_folders(self, db) -> None:
        """Rows written on Windows name C:\\... folders; point them at this machine's recordings root. The
        pre-migration database is kept once as library.db.bak-windows."""
        root = self._recordings_root()
        rows = [(rid, rebased_folder(folder or "", rid, root))
                for rid, folder in db.execute("SELECT id, folder FROM recordings")]
        fixes = [(new, rid) for rid, new in rows if new]
        if not fixes:
            return
        backup = self.db_path.with_name("library.db.bak-windows")
        if not backup.exists():
            dst = sqlite3.connect(backup)
            try:
                db.backup(dst)
            finally:
                dst.close()
        db.executemany("UPDATE recordings SET folder=? WHERE id=?", fixes)

    @contextmanager
    def _db(self):
        """One short-lived connection per operation: commit on success, roll back on error, always close."""
        conn = sqlite3.connect(self.db_path, timeout=30)
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    @staticmethod
    def _delete_rows(db, recording_id: str) -> None:
        db.execute("DELETE FROM windows_fts WHERE rowid IN (SELECT id FROM windows WHERE recording_id=?)",
                   (recording_id,))
        db.execute("DELETE FROM windows WHERE recording_id=?", (recording_id,))
        db.execute("DELETE FROM recordings WHERE id=?", (recording_id,))

    def index_recording(self, folder: Path, force: bool = False) -> int:
        """(Re)index one recording folder; replaces its old rows. Returns the number of windows.
        Skipped (no embedding work) when the source file is the one already indexed, unless force."""
        folder = Path(folder)
        rid = recording.recording_id(folder)
        kind, path, units = _load_units(folder)
        if kind is None:
            self.remove(rid)
            return 0
        meta = recording.read_meta(folder)
        info = (meta.get("name") or rid, meta.get("started", ""), int(meta.get("duration") or 0), str(folder))
        mtime = path.stat().st_mtime
        with self._db() as db:
            row = db.execute("SELECT source_kind, source_mtime FROM recordings WHERE id=?", (rid,)).fetchone()
            if row == (kind, mtime) and not force:
                db.execute("UPDATE recordings SET name=?, started=?, duration_ms=?, folder=? WHERE id=?", (*info, rid))
                return db.execute("SELECT COUNT(*) FROM windows WHERE recording_id=?", (rid,)).fetchone()[0]
        wins = windows(units)
        vectors = self.embedder.embed_documents([w["text"] for w in wins])   # slow part, outside the transaction
        with self._db() as db:
            self._delete_rows(db, rid)
            db.execute("INSERT INTO recordings VALUES (?,?,?,?,?,?,?,?)", (rid, *info, kind, mtime, time.time()))
            for win, vec in zip(wins, vectors):
                cur = db.execute(
                    "INSERT INTO windows (recording_id, start_ms, end_ms, text, speakers, vector) VALUES (?,?,?,?,?,?)",
                    (rid, win["start_ms"], win["end_ms"], win["text"], ", ".join(win["speakers"]),
                     np.asarray(vec, dtype=np.float32).tobytes()))
                db.execute("INSERT INTO windows_fts (rowid, text) VALUES (?, ?)", (cur.lastrowid, win["text"]))
        self._cache = None
        return len(wins)

    def remove(self, recording_id: str) -> None:
        with self._db() as db:
            self._delete_rows(db, recording_id)
        self._cache = None

    def reindex_all(self, recordings_root: Path) -> int:
        """Index every recording folder, drop rows of folders that are gone. Returns the total window count."""
        folders = recording.list_folders(recordings_root)
        force = self._stale()
        for folder in folders:
            self.index_recording(folder, force=force)
        with self._db() as db:
            known = {r[0] for r in db.execute("SELECT id FROM recordings")}
        for gone in known - {recording.recording_id(f) for f in folders}:
            self.remove(gone)
        with self._db() as db:
            return db.execute("SELECT COUNT(*) FROM windows").fetchone()[0]

    def _stale(self) -> bool:
        """True when the stored vectors came from a model of another size (a 1024-float model against
        nomic-embed-text's 768), so reindex re-embeds recordings whose source did not change."""
        with self._db() as db:
            row = db.execute("SELECT length(vector) FROM windows LIMIT 1").fetchone()
        return bool(row) and row[0] != 4 * len(self.embedder.embed_query("dimension probe"))

    def _vectors(self):
        """(ids, matrix) of every window vector, cached; rebuilt when the index changed (also from another process)."""
        with self._cache_lock, self._db() as db:
            signature = db.execute("SELECT (SELECT COUNT(*) FROM windows), (SELECT COUNT(*) FROM recordings), "
                                   "(SELECT COALESCE(MAX(indexed_at), 0) FROM recordings)").fetchone()
            if self._cache is None or self._cache[0] != signature:
                rows = db.execute("SELECT id, vector FROM windows ORDER BY id").fetchall()
                ids = np.array([r[0] for r in rows], dtype=np.int64)
                matrix = (np.vstack([np.frombuffer(r[1], dtype=np.float32) for r in rows])
                          if rows else np.zeros((0, 0), dtype=np.float32))
                self._cache = (signature, ids, matrix)
            return self._cache[1], self._cache[2]

    def _rows_of(self, rid: str, ids, matrix):
        """The rows of one recording. Taken before the candidate cut, so another recording cannot push them out."""
        with self._db() as db:
            wanted = np.array([r[0] for r in db.execute("SELECT id FROM windows WHERE recording_id=?", (rid,))],
                              dtype=np.int64)
        keep = np.isin(ids, wanted)
        return ids[keep], matrix[keep]

    def _vector_ids(self, query: str, rid: str | None = None) -> list[int]:
        ids, matrix = self._vectors()
        if rid is not None:
            ids, matrix = self._rows_of(rid, ids, matrix)
        if not len(ids):
            return []
        vec = self.embedder.embed_query(query)
        if matrix.shape[1] != len(vec):
            raise EmbeddingsError("the index was built with another embedding model; "
                                  "run: python -m afterhear reindex")
        sims = matrix @ vec
        return [int(ids[i]) for i in np.argsort(-sims)[:CANDIDATES]]

    def _fts_ids(self, query: str, rid: str | None = None) -> list[int]:
        match = fts_query(query)
        if not match:
            return []
        scope, args = "", []
        if rid is not None:
            scope, args = " AND rowid IN (SELECT id FROM windows WHERE recording_id=?)", [rid]
        with self._db() as db:
            rows = db.execute("SELECT rowid FROM windows_fts WHERE windows_fts MATCH ?" + scope +
                              " ORDER BY bm25(windows_fts) LIMIT ?", [match, *args, CANDIDATES]).fetchall()
        return [r[0] for r in rows]

    def search(self, query: str, k: int = 20, rid: str | None = None) -> list[dict]:
        return self.search_with_warning(query, k, rid)[0]

    def search_with_warning(self, query: str, k: int = 20, rid: str | None = None) -> tuple[list[dict], str | None]:
        """Hybrid (vector + FTS5, fused) search.
        -> ([{recording_id, name, started, start_ms, end_ms, text, score}], warning), best first.
        Windows of one recording that overlap in time are merged into the best-scoring one.
        When the embeddings service is down the result is FTS-only and the warning says why (else None).
        rid limits the search to that recording's windows, before the candidate cut."""
        if not query.strip():
            return [], None
        warning = None
        try:
            vector_ids = self._vector_ids(query, rid)
        except EmbeddingsError as exc:
            vector_ids, warning = [], f"semantic search unavailable: {exc}"
        scores = rrf([vector_ids, self._fts_ids(query, rid)])
        if not scores:
            return [], warning
        marks = ",".join("?" * len(scores))
        with self._db() as db:
            rows = {r[0]: r for r in db.execute(
                f"SELECT w.id, w.recording_id, r.name, r.started, w.start_ms, w.end_ms, w.text "
                f"FROM windows w JOIN recordings r ON r.id = w.recording_id WHERE w.id IN ({marks})", list(scores))}
        hits = []
        for wid in sorted(scores, key=scores.get, reverse=True):
            _, rid, name, started, start, end, text = rows[wid]
            if any(h["recording_id"] == rid and start < h["end_ms"] and end > h["start_ms"] for h in hits):
                continue
            hits.append({"recording_id": rid, "name": name, "started": started, "start_ms": start,
                         "end_ms": end, "text": text, "score": scores[wid]})
        return hits[:k], warning

    def ask(self, question: str, llm, k: int = 8, rid: str | None = None) -> dict:
        """Answer from the transcripts only. -> {answer: str, citations: [{n, recording_id, name, start_ms, text}]}
        n is the excerpt number the answer cites as [n]; only cited excerpts are returned.
        rid: passages of that one recording only."""
        hits = self.search(question, k, rid)
        if not hits:
            return {"answer": "No hay fragmentos relevantes en las transcripciones. / "
                              "No relevant excerpts found in the transcripts.", "citations": []}
        excerpts = "\n\n".join(f"[{n}] {h['name']}, {_date(h['started'])}, [{_clock(h['start_ms'])}]\n{h['text']}"
                               for n, h in enumerate(hits, start=1))
        system = SYSTEM_PROMPT.format(user=self.settings.get("user_name", "the user"))
        answer = llm.chat(system, f"Excerpts:\n\n{excerpts}\n\nQuestion: {question}")
        cited = sorted({int(n) for group in re.findall(r"\[(\d+(?:\s*[,;]\s*\d+)*)\]", answer)
                        for n in re.findall(r"\d+", group) if 1 <= int(n) <= len(hits)})
        citations = [{"n": n, "recording_id": hits[n - 1]["recording_id"], "name": hits[n - 1]["name"],
                      "start_ms": hits[n - 1]["start_ms"], "text": hits[n - 1]["text"]} for n in cited]
        return {"answer": answer, "citations": citations}


# ---- selftest ----

class _FakeEmbedder:
    """Deterministic bag-of-words vectors, no network. Counts the texts it was asked to embed."""
    DIM = 64

    def __init__(self):
        self.texts = 0

    def embed_query(self, text):
        return self.embed_documents([text])[0]

    def embed_documents(self, texts):
        import unicodedata
        import zlib
        self.texts += len(texts)
        out = np.zeros((len(texts), self.DIM), dtype=np.float32)
        for row, text in enumerate(texts):
            plain = unicodedata.normalize("NFD", text.lower()).encode("ascii", "ignore").decode()
            for word in re.findall(r"\w+", plain):
                out[row, zlib.crc32(word.encode()) % self.DIM] += 1
        norms = np.linalg.norm(out, axis=1, keepdims=True)
        return out / np.where(norms == 0, 1, norms)


_SAMPLE_MD = """# Transcripción completa — 30 de septiembre

**Duración:** 5 min

| Rango | Tema |
|---|---|
| 00:00 – 06:43 | **[00:01]** fila de tabla que no es un párrafo |

---

# El code review

**[00:00]** — Primero, **el web search service** con develop.
Segunda línea del mismo párrafo.

**[00:08]** *(Alex)* — Sacas toda la interacción con Jev en una clase.

[08:42] "Si piden refrescar el reporte, tengo el prompt."
[117:07] "Marcador de tres cifras de minutos."
**[1:02:19]** (Rafa) Con hora, minutos y segundos.
**[18:14 → 00:00]** — Lado izquierdo del marcador doble.
**[18:44 → 00:00:30]** (Justin) "Con voz entre paréntesis y comillas."
⚠️ **[31:01 – 31:41]** Advertencia que no es contenido.
**[00:40:27 — fin de la Reunión 1]**

### [00:04:36] — speaker 0

formato de encabezado con hablante

### [00:04:42] — speaker ?

otro bloque

## Notas de edición (correcciones del ASR aplicadas)

- **[00:13 – 00:26]** «viñeta de notas, no es contenido»
**[09:99]** línea con marcador tras las notas, tampoco cuenta
"""


def _selftest_parser() -> None:
    assert [clock_ms(c) for c in ("00:08", "117:07", "1:02:19", "00:00:30", "01:02:19")] == \
        [8000, 7027000, 3739000, 30000, 3739000]
    units = parse_markdown(_SAMPLE_MD)
    assert [u["start_ms"] for u in units] == [0, 8000, 522000, 7027000, 3739000, 1094000, 1124000, 276000, 282000], units
    assert units[0]["text"] == "Primero, el web search service con develop. Segunda línea del mismo párrafo."
    assert units[0]["end_ms"] == 8000 and units[0]["speaker"] == ""
    assert (units[1]["speaker"], units[1]["text"]) == ("Alex", "Sacas toda la interacción con Jev en una clase.")
    assert units[2]["text"] == "Si piden refrescar el reporte, tengo el prompt."      # quotes stripped
    assert units[4]["speaker"] == "Rafa" and units[4]["start_ms"] == 3739000            # [h:mm:ss]
    assert units[5]["start_ms"] == 18 * 60000 + 14000                                    # [abs -> rel], left side
    assert (units[6]["speaker"], units[6]["text"]) == ("Justin", "Con voz entre paréntesis y comillas.")
    assert units[6]["end_ms"] == 40 * 60000 + 27000                                      # ends at the "fin" marker
    assert (units[7]["speaker"], units[7]["text"]) == ("0", "formato de encabezado con hablante")
    assert units[8]["speaker"] == "?" and units[8]["end_ms"] == 282000 + max(3000, 70 * len("otro bloque"))
    assert not any("tabla" in u["text"] or "viñeta" in u["text"] or "Advertencia" in u["text"] for u in units)
    assert not any(u["start_ms"] == 9 * 60000 + 99000 for u in units)                    # nothing after the notes


def _selftest_windows() -> None:
    def unit(start_s, end_s, text="x" * 10, speaker=""):
        return {"start_ms": start_s * 1000, "end_ms": end_s * 1000, "text": text, "speaker": speaker}

    units = [unit(i * 10, i * 10 + 10, f"u{i}", "A" if i % 2 else "?") for i in range(12)]   # 120 s of 10 s units
    wins = windows(units, target_s=45)
    assert [(w["start_ms"], w["end_ms"]) for w in wins] == \
        [(0, 50000), (40000, 90000), (80000, 120000)], wins                  # each window starts on the previous last unit
    assert wins[0]["text"] == "u0 u1 u2 u3 u4" and wins[1]["text"].startswith("u4 ")
    assert wins[0]["speakers"] == ["A"], wins[0]                              # "?" is not a speaker
    long_ = [unit(0, 5, "a" * 500), unit(5, 10, "b" * 500), unit(10, 15, "c" * 100)]
    capped = windows(long_, target_s=45, max_chars=900)
    assert [w["text"] for w in capped] == ["a" * 500, "b" * 500 + " " + "c" * 100]   # a+b would be 1001 chars
    assert len(windows([unit(0, 5, "z" * 2000)])) == 1                        # a unit is never split
    assert windows([]) == [] and len(windows([unit(0, 1)])) == 1


def _selftest_fusion_and_query() -> None:
    fused = rrf([[1, 2], [2, 3]])
    assert fused == {1: 1 / 61, 2: 1 / 62 + 1 / 61, 3: 1 / 62}, fused
    assert max(fused, key=fused.get) == 2
    assert fts_query("Reunión sobre CNB") == '"reunión" OR "sobre" OR "cnb"'
    assert fts_query('a "x" AND (y) -z* NEAR/2 :col') == '"and" OR "near" OR "col"'     # one-letter words dropped
    assert fts_query("   ") == "" and fts_query('"" ( ) *') == ""
    db = sqlite3.connect(":memory:")
    db.execute('CREATE VIRTUAL TABLE t USING fts5(text, tokenize="unicode61 remove_diacritics 2")')
    db.execute("INSERT INTO t VALUES ('Una Reunión sobre CNB y el merge')")
    for query, expected in (("reunion", 1), ("reunión - (cnb)", 1), ("Reunión", 1), ("nada", 0)):
        assert db.execute("SELECT count(*) FROM t WHERE t MATCH ?", (fts_query(query),)).fetchone()[0] == expected
    for nasty in ('"unbalanced', 'AND OR NOT', 'NEAR(a b) col:x ^y *', "a'b; DROP TABLE t", "((", "-"):
        db.execute("SELECT count(*) FROM t WHERE t MATCH ?", (fts_query(nasty) or '"zzzz"',))   # must not raise


class _FakeLLM:
    def __init__(self, answer):
        self.answer, self.calls = answer, []

    def chat(self, system, user, **kwargs):
        self.calls.append((system, user))
        return self.answer


def _make_recording(root: Path, folder: str, meta: dict, md: str = "", segments: list | None = None) -> Path:
    path = root / folder
    path.mkdir(parents=True)
    recording.update_meta(path, meta)
    if md:
        (path / MD_NAME).write_text(md, encoding="utf-8")
    if segments is not None:
        (path / JSON_NAME).write_text(json.dumps({"transcription": segments}), encoding="utf-8")
    return path


def _selftest_library() -> None:
    import os
    import tempfile
    topics = ["kubeflow pipelines en el cluster", "presupuesto del proyecto", "reunión con el cliente",
              "acceso por vpn", "merge de la rama develop", "embeddings con langchain", "hardware assessment"]
    md = "\n\n".join(f"**[{i * 30 // 60:02d}:{i * 30 % 60:02d}]** (Alex) {t} y mucho más texto para llenar." for i, t in enumerate(topics))
    old_json = [{"timestamps": {"from": "00:00:00,000", "to": "00:00:04,500"}, "text": " presupuesto anual del equipo", "speaker": "0"},
                {"timestamps": {"from": "00:00:04,500", "to": "00:00:09,000"}, "text": " ruido del loop", "speaker": "0", "flags": ["loop"]},
                {"offsets": {"from": 9000, "to": 12000}, "text": " Reunión de cierre", "speaker": "1"}]
    with tempfile.TemporaryDirectory() as tmp:
        root, emb = Path(tmp) / "recordings", _FakeEmbedder()
        lib = Library(Path(tmp) / "library.db", {"user_name": "Alex"}, emb)
        a = _make_recording(root, "2026-09-30_10-10-05", {"started": "2026-09-30T15:10:05.000Z", "name": "Code review", "duration": 214000}, md=md)
        b = _make_recording(root, "2026-08-11_12-04-03", {"started": "2026-08-11T17:04:03.000Z", "name": ""}, segments=old_json)
        assert lib.reindex_all(root) == lib.index_recording(a) + lib.index_recording(b)
        with lib._db() as db:
            assert db.execute("SELECT source_kind, name FROM recordings ORDER BY id").fetchall() == \
                [("json", "2026-08-11_12-04-03"), ("md", "Code review")]       # empty name falls back to the folder
            assert "loop" not in " ".join(r[0] for r in db.execute("SELECT text FROM windows WHERE recording_id=?", (b.name,)))
        # unchanged source: no embedding work; force or a new mtime: re-embedded and replaced, not duplicated
        before, count = emb.texts, lib.index_recording(a)
        assert emb.texts == before
        lib.index_recording(a, force=True)
        assert emb.texts == before + count
        stamp = (a / MD_NAME).stat().st_mtime + 10
        os.utime(a / MD_NAME, (stamp, stamp))
        assert lib.index_recording(a) == count and emb.texts == before + 2 * count
        with lib._db() as db:
            assert db.execute("SELECT COUNT(*) FROM windows_fts").fetchone()[0] == db.execute("SELECT COUNT(*) FROM windows").fetchone()[0]
        # search: vector side, word side with accents, overlap merge, empty query
        top = lib.search("kubeflow pipelines", k=5)
        assert top[0]["recording_id"] == a.name and "kubeflow" in top[0]["text"] and top[0]["name"] == "Code review"
        assert set(top[0]) == {"recording_id", "name", "started", "start_ms", "end_ms", "text", "score"}
        assert any("Reunión" in h["text"] for h in lib.search("reunion", 20))          # no accent in the query
        everything = lib.search("el", k=50)
        for x in everything:
            for y in everything:
                assert x is y or x["recording_id"] != y["recording_id"] or x["end_ms"] <= y["start_ms"] or y["end_ms"] <= x["start_ms"]
        assert lib.search("   ") == [] and isinstance(lib.search("!!! ???", 5), list)
        assert lib.search_with_warning("kubeflow pipelines", 5)[1] is None
        # embeddings down: FTS-only hits and a warning, no exception
        class DownEmbedder:
            def embed_query(self, text):
                raise EmbeddingsError("cannot reach the embeddings server")
        working, lib.embedder = lib.embedder, DownEmbedder()
        hits, warning = lib.search_with_warning("kubeflow pipelines", 5)
        assert hits and "kubeflow" in hits[0]["text"], hits
        assert warning == "semantic search unavailable: cannot reach the embeddings server", warning
        assert lib.search("kubeflow pipelines", 5) == hits
        assert lib.search_with_warning("   ") == ([], None) and lib.search_with_warning("zzzqq", 5) == ([], warning)
        lib.embedder = working
        # a model of another size (bge-m3's 1024 vs 64 here): search says reindex, reindex re-embeds everything
        class WiderEmbedder(_FakeEmbedder):
            DIM = 96
        lib.embedder = WiderEmbedder()
        hits, warning = lib.search_with_warning("kubeflow pipelines", 5)
        assert hits and warning.endswith("run: python -m afterhear reindex"), warning
        before = lib.embedder.texts
        assert lib.reindex_all(root) and lib.embedder.texts > before
        assert lib.search_with_warning("kubeflow pipelines", 5)[1] is None
        lib.embedder = working
        lib.reindex_all(root)
        # ask: cited excerpts only, bad numbers ignored, the prompt carries name, date and [mm:ss]
        llm = _FakeLLM("Lo pidió así [1], y también [1][3]. Inventado [99].")
        result = lib.ask("kubeflow pipelines", llm, k=3)
        assert [c["n"] for c in result["citations"]] == [1, 3] and result["answer"].startswith("Lo pidió")
        system, user = llm.calls[0]
        assert "only" in system and "[2]" in system and "Alex" in system
        assert "[1] Code review, 2026-09-30, [" in user and "Question: kubeflow pipelines" in user
        # remove, and reindex_all drops folders that are gone
        import shutil
        shutil.rmtree(b)
        lib.reindex_all(root)
        assert {h["recording_id"] for h in lib.search("presupuesto", 50)} == {a.name}
        lib.remove(a.name)
        assert lib.search("kubeflow") == [] and lib._vectors()[0].size == 0
    # an empty library answers without calling the LLM
    with tempfile.TemporaryDirectory() as tmp:
        llm = _FakeLLM("never")
        assert Library(Path(tmp) / "x.db", {}, _FakeEmbedder()).ask("¿algo?", llm)["citations"] == [] and not llm.calls


def _selftest_rebase() -> None:
    root = Path("/home/test/.local/share/Afterhear/recordings")
    on_windows = sys.platform == "win32"
    got = rebased_folder(r"C:\Users\WinterOS\AppData\Roaming\Afterhear\recordings\2026-10-01_10-00-00",
                         "2026-10-01_10-00-00", root)
    assert got == (None if on_windows else str(root / "2026-10-01_10-00-00")), got
    assert rebased_folder(str(root / "2026-10-01_10-00-00"), "2026-10-01_10-00-00", root) is None
    assert rebased_folder("", "2026-10-01_10-00-00", root) is None

    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "library.db"
        settings = {"recordings_dir": str(Path(tmp) / "recordings"),
                    "embeddings": {"base_url": "http://127.0.0.1:11434/v1", "model": "nomic-embed-text"}}
        seed = Library(db_path, settings, _FakeEmbedder())
        with seed._db() as db:
            db.execute("INSERT INTO recordings VALUES (?,?,?,?,?,?,?,?)", ("2026-10-01_10-00-00", "Meet",
                       "2026-10-01T10:00:00Z", 1000,
                       r"C:\Users\WinterOS\AppData\Roaming\Afterhear\recordings\2026-10-01_10-00-00",
                       "md", 0.0, 0.0))
        lib = Library(db_path, settings, _FakeEmbedder())
        with lib._db() as db:
            folder = db.execute("SELECT folder FROM recordings").fetchone()[0]
        expected = (r"C:\Users\WinterOS\AppData\Roaming\Afterhear\recordings\2026-10-01_10-00-00" if on_windows
                    else str(Path(tmp) / "recordings" / "2026-10-01_10-00-00"))
        assert folder == expected, folder
        assert (Path(tmp) / "library.db.bak-windows").is_file() is not on_windows


def selftest() -> None:
    _selftest_rebase()
    _selftest_parser()
    _selftest_windows()
    _selftest_fusion_and_query()
    _selftest_library()
    print("library selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
