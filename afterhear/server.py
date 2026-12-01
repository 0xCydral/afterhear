"""The local HTTP server, the engine of the app: a JSON API over the recordings folder, plus the web UI (the
repo's ui/ folder) served at "/" for browser use. The Tauri shell loads the same ui/ and talks to this API.

create_app(settings) builds the FastAPI app. The Recorder, the JobQueue and the Library are created lazily on
first use; when one fails to construct (a missing device, a stub, Ollama down) its endpoints answer 503 with
the error text and the rest of the app keeps working. The recording folders are the source of truth: every
endpoint reads them directly, and {id} is validated against the recordings folder, so it can never leave it.

Time links in the corrected transcript: the markdown is rendered with markdown-it-py and every marker
([mm:ss], [mmm:ss], [h:mm:ss], [a -> b] ranges, bold or not) becomes <a class="ts" data-t="SECONDS">, the
left side of a range being the target. The UI turns a click on one into a seek.

The engine records audio and listens on localhost, so it refuses what a web page in the user's browser could
send it (CSRF, DNS rebinding):
    - a Host header other than 127.0.0.1:<port> or localhost:<port> gets 403;
    - CORS allows only http://tauri.localhost and tauri://localhost;
    - every request that is not GET/HEAD/OPTIONS must carry `X-Afterhear: 1`, else 403. A foreign page cannot
      add that header without a CORS preflight, which the origin check above fails.
POST /api/shutdown stops a recording cleanly, stops the job queue and then ends the process.

The language-model API key is handled by afterhear/llm.py (the OS credential store). /api/llm* report where
the key for a base URL comes from ("stored", "file", "none"), store or clear it, and run a one-call connection
test; no endpoint returns a key and GET /api/settings never contains one.

    python -m afterhear serve            # headless engine until SIGTERM, Ctrl+C or POST /api/shutdown
    python -m afterhear.server --selftest

Owner: builder B5.
"""
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Annotated

from fastapi import BackgroundTasks, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from markdown_it import MarkdownIt
from pydantic import BaseModel, Field, StringConstraints

from afterhear import audio, config, llm, pipeline, recording, transcript
from afterhear.llm import LLMClient, LLMError

UI_DIR = Path(__file__).resolve().parent.parent / "ui"
ALLOWED_ORIGINS = ["http://tauri.localhost", "tauri://localhost"]
GUARD_HEADER = "X-Afterhear"
# Preferred first: a recording written before the rename keeps its transcripcion_completa.pensadero.md, which is
# still read. transcripcion_completa.md is a person's or an agent's file, so it only counts when ours is absent.
MD_NAMES = ("transcripcion_completa.afterhear.md", "transcripcion_completa.pensadero.md",
            "transcripcion_completa.md")
PLACEHOLDER_NAMES = ("", "Untitled")   # "Untitled" is Pensieve's own default title

log = logging.getLogger("afterhear.server")


# ---- markdown with time links ----

_MD = MarkdownIt("commonmark", {"breaks": True, "html": False}).enable("table")   # breaks: the files are one segment per line
# [mm:ss] [mmm:ss] [h:mm:ss] [hh:mm:ss], optionally followed by "-> b", "- b", "a b", " - fin de la grabacion"...
_MARKER = re.compile(r"\[(\d{1,3}):(\d{2})(?::(\d{2}))?(?![\d:])([^\]\n]{0,60})\]")


def marker_seconds(first: str, second: str, third: str | None) -> int:
    a, b = int(first), int(second)
    return a * 60 + b if third is None else a * 3600 + b * 60 + int(third)


def link_times(html: str) -> str:
    """Wrap every time marker in the text nodes of `html` (never inside a tag) with a seek link."""
    def link(m: re.Match) -> str:
        seconds = marker_seconds(*m.group(1, 2, 3))
        return f'<a class="ts" data-t="{seconds}" href="#t={seconds}">{m.group(0)}</a>'

    parts = re.split(r"(<[^>]*>)", html)
    return "".join(p if i % 2 else _MARKER.sub(link, p) for i, p in enumerate(parts))


def render_markdown(text: str) -> str:
    """HTML comments (the "<!-- afterhear -->" tag of the generated files) are dropped: html is off, so they
    would show as text."""
    return link_times(_MD.render(re.sub(r"<!--.*?-->\s*", "", text, flags=re.S)))


# ---- reading a recording folder ----

def resolve_folder(root: Path, rid: str) -> Path:
    """The recording folder for `rid`, or 404. Only a direct child of root with a meta.json qualifies."""
    folder = Path(root) / rid
    try:
        ok = folder.resolve().parent == Path(root).resolve() and (folder / recording.META).is_file()
    except (OSError, ValueError):
        ok = False
    if not ok:
        raise HTTPException(404, "recording not found")
    return folder


def display_name(meta: dict, rid: str) -> str:
    name = (meta.get("name") or "").strip()
    if name not in PLACEHOLDER_NAMES:
        return name
    try:
        local = datetime.fromisoformat(meta["started"].replace("Z", "+00:00")).astimezone()
        return "Meeting " + local.strftime("%Y-%m-%d %H:%M")
    except (KeyError, ValueError, AttributeError):
        return f"Meeting {rid}"


def md_path(folder: Path) -> Path | None:
    return next((folder / n for n in MD_NAMES if (folder / n).is_file()), None)


def open_in_file_manager(path: Path) -> None:
    """Show a folder in the desktop file manager: Explorer, Finder or xdg-open."""
    if sys.platform == "win32":
        os.startfile(path)   # noqa: S606 - a validated recording folder under the recordings root
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])


def list_item(folder: Path) -> dict:
    meta = recording.read_meta(folder)
    pipe = meta.get("pipeline", {})
    return {
        "id": recording.recording_id(folder),
        "name": display_name(meta, folder.name),
        "started": meta.get("started"),
        "duration": meta.get("duration", 0),
        "sentenceSummary": (meta.get("summary") or {}).get("sentenceSummary", ""),
        "hasMic": meta.get("hasMic"),
        "hasScreen": meta.get("hasScreen"),
        "deadTracks": (meta.get("recorder") or {}).get("dead_tracks") or [],
        "pipeline": {"stage": pipe.get("stage"), "progress": pipe.get("progress", 0), "error": pipe.get("error"),
                     "chunksDone": pipe.get("chunksDone"), "chunksTotal": pipe.get("chunksTotal")},
        "coverage": pipe.get("coverage"),
    }


def action_items(summary: dict, done=()) -> list[dict]:
    """Afterhear stores strings; Pensieve stores {isMe, action, time}. The UI gets one shape. `done` holds the
    indexes marked done; an index past the last item marks nothing."""
    out = []
    for index, item in enumerate(summary.get("actionItems") or []):
        is_done = index in done
        if isinstance(item, dict):
            out.append({"text": item.get("action", ""), "time_ms": item.get("time"), "isMe": item.get("isMe"),
                        "done": is_done})
        else:
            out.append({"text": str(item), "time_ms": None, "isMe": None, "done": is_done})
    return out


def tree_bytes(root: Path) -> int:
    """Total size of the files under root. A file that disappears mid-walk (a recording being trashed) is skipped."""
    total = 0
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(dirpath, name))
            except OSError:
                pass
    return total


def _clock_ms(stamp: str) -> int:
    """'00:01:02,345' -> 62345 (the old Pensieve schema)."""
    clock, _, millis = stamp.partition(",")
    h, m, s = ([0, 0] + [int(p) for p in clock.split(":")])[-3:]
    return ((h * 60 + m) * 60 + s) * 1000 + int(millis or 0)


def _segment(raw: dict) -> dict:
    offsets, stamps = raw.get("offsets") or {}, raw.get("timestamps") or {}
    start = offsets["from"] if "from" in offsets else _clock_ms(stamps.get("from", "0"))
    end = offsets["to"] if "to" in offsets else _clock_ms(stamps.get("to", "0"))
    return {"start_ms": int(start), "end_ms": int(end), "text": (raw.get("text") or "").strip(),
            "speaker": raw.get("speaker", ""), "source": raw.get("source", ""), "lang": raw.get("lang", ""),
            "flags": raw.get("flags") or []}


def read_segments(folder: Path) -> list[dict]:
    """transcript.json through transcript.load; when that is unavailable or fails, a private reader of both
    Pensieve schemas, so the UI works on any recording."""
    path = folder / "transcript.json"
    if not path.is_file():
        return []
    try:
        data = transcript.load(path)
    except Exception:
        data = json.loads(path.read_text(encoding="utf-8"))
    return [_segment(s) for s in data.get("transcription", [])]


# ---- components ----

class ComponentError(RuntimeError):
    """A component could not be built; its endpoints answer 503."""

    def __init__(self, name: str, cause: Exception):
        super().__init__(f"{name} unavailable: {str(cause) or type(cause).__name__}")


class Components:
    """Recorder, JobQueue and Library, built on first use. `settings` is one dict shared with all of them and
    updated in place when the settings are saved."""

    def __init__(self, settings: dict):
        self.settings = settings
        self._built: dict[str, object] = {}
        self._lock = threading.RLock()
        self._closed = False

    def _get(self, name: str, factory):
        with self._lock:
            if name not in self._built:
                try:
                    self._built[name] = factory()
                except Exception as exc:
                    log.exception("could not build %s", name)
                    raise ComponentError(name, exc) from exc
            return self._built[name]

    @property
    def recorder(self):
        def build():
            from afterhear.recorder import Recorder
            return Recorder(self.settings)
        return self._get("recorder", build)

    @property
    def queue(self) -> pipeline.JobQueue:
        return self._get("queue", lambda: pipeline.JobQueue(self.settings))

    @property
    def library(self):
        def build():
            from afterhear import library
            return library.Library(config.db_path(), self.settings)
        return self._get("library", build)

    def root(self) -> Path:
        return config.recordings_dir(self.settings)

    def recorder_state(self) -> dict:
        """Recorder.state(), or an inline error: the state poll must keep working when the recorder does not."""
        try:
            return self.recorder.state()
        except (ComponentError, NotImplementedError) as exc:
            return {"recording": False, "folder": None, "elapsed_ms": 0, "levels": {"mic": 0, "screen": 0},
                    "error": str(exc) or "recorder not implemented yet"}

    def is_recording(self) -> bool:
        return bool(self.recorder_state().get("recording"))

    def start_recording(self) -> str:
        return recording.recording_id(self.recorder.start())

    def stop_recording(self) -> dict:
        """Stop, and queue the pipeline when settings.pipeline.auto_process."""
        folder = self.recorder.stop()
        queued = bool(self.settings["pipeline"]["auto_process"]) and self.queue.submit(folder)
        return {"id": recording.recording_id(folder), "queued": queued}

    def shutdown(self) -> None:
        """Stop a running recording cleanly, then stop the job queue (a running job gets 5 s to finish its
        step; a job that is still running then is marked "interrupted", because the process ends right after).
        Components that were never built are not built for this. The second call does nothing."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            recorder, queue = self._built.get("recorder"), self._built.get("queue")
        try:
            if recorder is not None and recorder.state().get("recording"):
                recorder.stop()
        except Exception:
            log.exception("could not stop the recording on shutdown")
        if queue is not None and not queue.shutdown(5.0):
            for job in queue.status():
                if job["state"] == "running":
                    recording.update_meta(self.root() / job["recording_id"], {"pipeline": {"stage": "interrupted"}})

    def settings_saved(self) -> None:
        """Drop what was built from the old settings. A recorder mid-recording stays until it stops."""
        with self._lock:
            self._built.pop("library", None)
            if not self.is_recording():
                self._built.pop("recorder", None)


# ---- request bodies ----

NAME_MAX = 120   # a new name: 1 to 120 characters after the edges are trimmed; longer names already on disk are shown as they are


RecordingName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=NAME_MAX)]


class RecordingPatch(BaseModel):
    """PATCH /api/recordings/{rid}: any of the three fields, each optional. A field sent as null is refused."""
    name: RecordingName | None = None
    actionsDone: list[Annotated[int, Field(ge=0)]] | None = None
    speakers: dict[str, RecordingName] | None = None


class ProcessBody(BaseModel):
    steps: list[str] | None = None
    force: bool = False


class TrimBody(BaseModel):
    end_s: float


class AskBody(BaseModel):
    question: str
    rid: str | None = None   # answer from this recording's passages only


class KeyBody(BaseModel):
    api_key: str
    base_url: str | None = None


class LLMTarget(BaseModel):
    """base_url and model the Settings form currently shows; each falls back to the saved value."""
    base_url: str | None = None
    model: str | None = None


def create_app(settings: dict) -> FastAPI:
    app = FastAPI(title="Afterhear")
    comp = Components(settings)
    app.state.components = comp
    app.state.request_exit = lambda: None   # serve() replaces it with "stop uvicorn"
    allowed_hosts = {f"127.0.0.1:{settings['server']['port']}", f"localhost:{settings['server']['port']}"}

    # Middleware order: the one added last is outermost. Host check first, then CORS, then the header check.
    @app.middleware("http")
    async def require_guard_header(request: Request, call_next):
        if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get(GUARD_HEADER) != "1":
            return JSONResponse({"detail": f"missing the {GUARD_HEADER}: 1 header"}, status_code=403)
        return await call_next(request)

    app.add_middleware(CORSMiddleware, allow_origins=ALLOWED_ORIGINS,
                       allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
                       allow_headers=[GUARD_HEADER, "Content-Type", "Range"],
                       allow_private_network=True)   # Chromium asks before a page calls 127.0.0.1

    @app.middleware("http")
    async def check_host(request: Request, call_next):
        if request.headers.get("host", "").lower() not in allowed_hosts:
            return JSONResponse({"detail": "unexpected Host header"}, status_code=403)
        return await call_next(request)

    @app.exception_handler(ComponentError)
    async def _component_error(request: Request, exc: ComponentError):
        return JSONResponse({"detail": str(exc)}, status_code=503)

    @app.exception_handler(NotImplementedError)
    async def _not_implemented(request: Request, exc: NotImplementedError):
        return JSONResponse({"detail": f"not implemented yet: {request.url.path}"}, status_code=503)

    @app.exception_handler(Exception)
    async def _unexpected(request: Request, exc: Exception):
        log.exception("%s %s failed", request.method, request.url.path)
        return JSONResponse({"detail": f"{type(exc).__name__}: {exc}"}, status_code=500)

    def folder_of(rid: str) -> Path:
        return resolve_folder(comp.root(), rid)

    @app.get("/api/health")
    def health():
        return {"app": "afterhear"}

    @app.get("/api/state")
    def state():
        try:
            jobs = comp.queue.status()
        except ComponentError:
            jobs = []
        return {"recording": comp.recorder_state(), "jobs": jobs}

    @app.post("/api/record/start")
    def record_start():
        return {"id": comp.start_recording()}

    @app.post("/api/record/stop")
    def record_stop():
        return comp.stop_recording()

    @app.get("/api/recordings")
    def recordings():
        return [list_item(f) for f in recording.list_folders(comp.root())]

    @app.get("/api/recordings/{rid}")
    def recording_detail(rid: str):
        folder = folder_of(rid)
        meta = recording.read_meta(folder)
        item = list_item(folder)
        md = md_path(folder)
        summary = meta.get("summary") or {}
        done = set(meta.get("actionsDone") or [])
        return {**item, "meta": meta, "summary": {**summary, "actionItems": action_items(summary, done)},
                "speakers": meta.get("speakers") or {},
                "segments": read_segments(folder), "md": md.name if md else None,
                "hasAudio": (folder / "recording.mp3").is_file()}

    @app.get("/api/recordings/{rid}/md")
    def recording_md(rid: str):
        path = md_path(folder_of(rid))
        if path is None:
            raise HTTPException(404, "no transcript markdown yet")
        return {"name": path.name, "html": render_markdown(path.read_text(encoding="utf-8"))}

    @app.get("/api/recordings/{rid}/audio")
    def recording_audio(rid: str):
        path = folder_of(rid) / "recording.mp3"
        if not path.is_file():
            raise HTTPException(404, "no audio yet")
        return FileResponse(path, media_type="audio/mpeg")   # starlette answers Range requests with 206

    @app.patch("/api/recordings/{rid}")
    def rename(rid: str, body: RecordingPatch):
        """Each field sent is stored; the reply carries only the fields that were sent. A name-only body gets
        {"name": ...} as before."""
        folder = folder_of(rid)
        sent = body.model_fields_set
        if not sent:
            raise HTTPException(422, "send at least one of: name, actionsDone, speakers")
        if any(getattr(body, field) is None for field in sent):
            raise HTTPException(422, "a field cannot be null")
        patch = {}
        if "name" in sent:
            patch["name"] = body.name
        if "actionsDone" in sent:
            count = len(action_items(recording.read_meta(folder).get("summary") or {}))
            if any(i >= count for i in body.actionsDone):
                raise HTTPException(422, f"actionsDone names an action item past the last one ({count} in this summary)")
            patch["actionsDone"] = sorted(set(body.actionsDone))
        if "speakers" in sent:
            patch["speakers"] = body.speakers
        meta = recording.update_meta(folder, patch)
        out = {}
        if "name" in patch:
            out["name"] = display_name(meta, rid)
        if "actionsDone" in patch:
            out["actionsDone"] = meta["actionsDone"]
        if "speakers" in patch:
            out["speakers"] = meta.get("speakers") or {}
        return out

    @app.post("/api/recordings/{rid}/process")
    def process(rid: str, body: ProcessBody | None = None):
        body = body or ProcessBody()
        steps = body.steps or list(pipeline.STEPS)
        unknown = [s for s in steps if s not in pipeline.STEPS]
        if unknown:
            raise HTTPException(422, f"unknown step(s) {unknown}; steps are {list(pipeline.STEPS)}")
        return {"queued": comp.queue.submit(folder_of(rid), steps, body.force)}

    @app.post("/api/recordings/{rid}/open")
    def open_folder(rid: str):
        open_in_file_manager(folder_of(rid))
        return {"ok": True}

    @app.post("/api/recordings/{rid}/cancel")
    def cancel(rid: str):
        folder_of(rid)
        return {"cancelled": comp.queue.cancel(rid)}

    def ensure_idle(rid: str) -> None:
        if comp.queue.busy_with(rid):
            raise HTTPException(409, "a job is running or queued for this recording: cancel it first")
        state = comp.recorder_state()
        if state.get("recording") and Path(state.get("folder") or "").name == rid:
            raise HTTPException(409, "this recording is still being recorded")

    @app.post("/api/recordings/{rid}/trim")
    def trim(rid: str, body: TrimBody):
        """Keep the first end_s seconds. The untouched sources go to trash/<rid>-untrimmed-<time>; everything
        derived is dropped and the full pipeline is queued again."""
        folder = folder_of(rid)
        ensure_idle(rid)
        tracks = pipeline.find_tracks(folder, recording.read_meta(folder))
        if not tracks:
            raise HTTPException(422, "no audio to trim")
        total_s = max(audio.duration_ms(p) for p in tracks.values()) / 1000
        if not 0 < body.end_s < total_s:
            raise HTTPException(422, f"end_s must be between 0 and the recording length ({total_s:.1f} s)")
        trash = config.home() / "trash" / f"{rid}-untrimmed-{int(time.time())}"
        trash.mkdir(parents=True)
        cut = {src: folder / f"_trim_{src.name}" for src in tracks.values()}
        try:
            for src, tmp in cut.items():
                audio.trim(src, tmp, body.end_s)
        except BaseException:
            for tmp in cut.values():
                tmp.unlink(missing_ok=True)
            trash.rmdir()
            raise
        for src, tmp in cut.items():
            shutil.move(str(src), str(trash / src.name))
            os.replace(tmp, src)
        derived = [*folder.glob("_asr_*"), folder / "transcript.json", *(folder / n for n in MD_NAMES)]
        if "mixed" not in tracks:
            derived.append(folder / "recording.mp3")
        for path in derived:
            path.unlink(missing_ok=True)
        duration_ms = max(audio.duration_ms(p) for p in tracks.values()) or int(body.end_s * 1000)
        recording.update_meta(folder, {"duration": duration_ms, "summary": None, "isPostProcessed": False,
                                       "actionsDone": [],
                                       "pipeline": {"stage": None, "progress": 0, "error": None,
                                                    "steps_done": [], "coverage": None}})
        out = {"queued": False, "duration_s": duration_ms / 1000}
        try:
            comp.library.remove(rid)
        except (ComponentError, NotImplementedError) as exc:
            out["warning"] = f"search index not updated: {str(exc) or 'library not implemented yet'}"
        out["queued"] = comp.queue.submit(folder, force=True)
        return out

    @app.delete("/api/recordings/{rid}")
    def delete(rid: str):
        folder = folder_of(rid)
        ensure_idle(rid)
        trash = config.home() / "trash"
        trash.mkdir(parents=True, exist_ok=True)
        dest = trash / rid if not (trash / rid).exists() else trash / f"{rid}-{int(time.time())}"
        shutil.move(str(folder), str(dest))
        warning = None
        try:
            comp.library.remove(rid)
        except (ComponentError, NotImplementedError) as exc:
            warning = f"search index not updated: {str(exc) or "library not implemented yet"}"
        return {"trashed_to": str(dest), "warning": warning}

    @app.get("/api/search")
    def search(q: str = "", k: int = 20):
        """{hits, warning}: warning is set when the semantic half was unavailable and the hits are FTS-only."""
        if not q.strip():
            return {"hits": [], "warning": None}
        hits, warning = comp.library.search_with_warning(q, k)
        return {"hits": hits, "warning": warning}

    @app.post("/api/ask")
    def ask(body: AskBody):
        if body.rid is not None:
            folder_of(body.rid)   # 404 for an unknown recording, as every {id} endpoint does
        return comp.library.ask(body.question, LLMClient(comp.settings), rid=body.rid)

    @app.get("/api/actions")
    def actions(open_only: Annotated[int, Query(alias="open")] = 0):
        """Action items of every recording, newest recording first. open=1 keeps the items not marked done.
        `index` is the item's position in its summary, the number PATCH actionsDone takes."""
        out = []
        for folder in recording.list_folders(comp.root()):
            meta = recording.read_meta(folder)
            items = action_items(meta.get("summary") or {}, set(meta.get("actionsDone") or []))
            for index, item in enumerate(items):
                if open_only and item["done"]:
                    continue
                entry = {"rid": folder.name, "meeting": display_name(meta, folder.name), "started": meta.get("started"),
                         "index": index, "text": item["text"], "done": item["done"]}
                if item["time_ms"] is not None:
                    entry["time_ms"] = item["time_ms"]   # the summary's own millisecond offset, not a due date
                if item["isMe"] is not None:
                    entry["isMe"] = item["isMe"]
                out.append(entry)
        return out

    @app.get("/api/storage")
    def storage():
        root = comp.root()
        return {"root": str(root), "recordingsBytes": tree_bytes(root), "freeBytes": shutil.disk_usage(root).free}

    @app.get("/api/settings")
    def get_settings():
        return comp.settings

    @app.put("/api/settings")
    def put_settings(body: dict):
        new = config._merge(comp.settings, body)
        config.save(new)
        comp.settings.clear()
        comp.settings.update(new)
        comp.settings_saved()
        return comp.settings

    def llm_settings(base_url: str | None = None, model: str | None = None) -> dict:
        """The saved settings with the form's base URL and model laid over the llm section."""
        over = {k: v.strip() for k, v in (("base_url", base_url), ("model", model)) if v and v.strip()}
        return {**comp.settings, "llm": {**comp.settings["llm"], **over}}

    @app.get("/api/llm")
    def get_llm(base_url: str | None = None):
        """key_source is for `base_url` (the form's, not yet saved) when given. Never the key."""
        cfg = llm_settings(base_url)["llm"]
        return {"base_url": cfg["base_url"], "model": cfg["model"], "key_source": llm.key_source({"llm": cfg})}

    @app.put("/api/llm/key")
    def put_llm_key(body: KeyBody):
        if not body.api_key.strip():
            raise HTTPException(400, "the API key is empty")
        cfg = llm_settings(body.base_url)
        llm.store_key(cfg["llm"]["base_url"], body.api_key)
        return {"key_source": llm.key_source(cfg)}

    @app.delete("/api/llm/key")
    def delete_llm_key(body: LLMTarget | None = None):
        cfg = llm_settings(body.base_url if body else None)
        llm.clear_key(cfg["llm"]["base_url"])
        return {"key_source": llm.key_source(cfg)}

    @app.post("/api/llm/test")
    def test_llm(body: LLMTarget | None = None):
        body = body or LLMTarget()
        try:
            return {"ok": True, **LLMClient(llm_settings(body.base_url, body.model)).ping()}
        except LLMError as exc:
            return {"ok": False, "error": str(exc)}

    @app.get("/api/devices")
    def devices():
        try:
            from afterhear import recorder
            return recorder.list_devices()
        except NotImplementedError:
            raise
        except Exception as exc:
            raise ComponentError("recorder", exc) from exc

    @app.post("/api/shutdown")
    def shutdown(background: BackgroundTasks):
        comp.shutdown()
        background.add_task(lambda: (time.sleep(0.3), app.state.request_exit()))   # after the reply is sent
        return {"ok": True}

    app.mount("/", StaticFiles(directory=UI_DIR, html=True), name="ui")
    return app


def serve(settings: dict) -> None:
    """Run the engine in this thread until SIGTERM, Ctrl+C or POST /api/shutdown."""
    import uvicorn
    from afterhear import setup_logging
    setup_logging()
    app = create_app(settings)
    cfg = settings["server"]
    server = uvicorn.Server(uvicorn.Config(app, host=cfg["host"], port=cfg["port"], log_level="warning",
                                           timeout_graceful_shutdown=3))

    def hard_exit() -> None:
        """A model loading in a worker thread keeps a normal interpreter exit hanging for seconds (measured
        13 s), so once the cleanup has run the process ends here."""
        app.state.components.shutdown()
        logging.shutdown()
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(0)

    app.state.request_exit = hard_exit   # POST /api/shutdown: called after the reply is sent
    try:
        server.run()
    finally:
        hard_exit()   # SIGTERM / Ctrl+C: server.run() has returned


def selftest() -> None:
    import tempfile
    from types import SimpleNamespace

    from fastapi.testclient import TestClient

    # time links on every marker format found in the user's files
    cases = {
        "[00:05]": 5, "[18:14]": 1094, "[100:14]": 6014, "[1:02:03]": 3723, "[00:00:07]": 7,
        "[00:13 – 00:26]": 13, "[18:14 → 00:00]": 1094, "[05:00 - 06:30]": 300, "[12:45 a 12:05]": 765,
        "[00:40:27 – 00:41:53]": 2427, "[18:44 → 00:00:30]": 1124, "[01:02:19 — fin de la grabación]": 3739,
    }
    for marker, seconds in cases.items():
        html = render_markdown(f"{marker} hola")
        want = f'<a class="ts" data-t="{seconds}" href="#t={seconds}">{marker}</a>'
        assert want in html, (marker, html)
    bold = render_markdown("**[00:05]** texto\n[00:09] otra linea")
    assert "<strong><a class=\"ts\" data-t=\"5\"" in bold and 'data-t="9"' in bold, bold
    assert "<br" in bold, "one segment per line must stay on its own line"
    assert 'class="ts"' not in render_markdown("sin tiempos [nota] y 12:30 sueltos")
    head = render_markdown("### [00:00] — Titulo")
    assert head.startswith("<h3><a class=\"ts\" data-t=\"0\""), head
    table = render_markdown("| a | b |\n|---|---|\n| [00:30] | x |\n")
    assert "<table>" in table and 'data-t="30"' in table, table
    assert "<script>" not in render_markdown("<script>x</script> [00:01]"), "raw html must be escaped"
    assert "afterhear" not in render_markdown("<!-- afterhear -->\n# T\n\n[00:01] x"), "html comments are dropped"
    assert link_times('<a href="x[00:01]">y</a>') == '<a href="x[00:01]">y</a>', "tag attributes are untouched"

    with tempfile.TemporaryDirectory() as tmp:
        os.environ["AFTERHEAR_HOME"] = tmp
        settings = config.load()
        root = config.recordings_dir(settings)
        folder = root / "2026-10-1_7-56-0"      # Pensieve's unpadded naming
        folder.mkdir()
        (folder / "recording.mp3").write_bytes(bytes(range(256)) * 8)
        (folder / "transcripcion_completa.md").write_text("**[00:05]** hola\n", encoding="utf-8")
        (folder / "transcript.json").write_text(json.dumps({"transcription": [
            {"timestamps": {"from": "00:00:01,500", "to": "00:01:02,000"}, "text": " old schema", "speaker": "0"},
            {"offsets": {"from": 70000, "to": 71000}, "text": "new", "speaker": "1", "source": "mic",
             "lang": "es", "flags": ["echo"]}]}), encoding="utf-8")
        recording.update_meta(folder, {"started": "2026-10-01T12:56:00.078Z", "duration": 71000, "name": "Untitled",
                                       "recorder": {"dead_tracks": ["mic"]},
                                       "summary": {"summary": "S", "sentenceSummary": "SS", "actionItems": [
                                           {"isMe": True, "action": "do it", "time": 5000}, "plain"]}})
        outside = root.parent / "outside"
        outside.mkdir()
        (outside / "meta.json").write_text("{}")

        # the {id} guard
        for bad in ("..", ".", "../outside", "..\\outside", "nope", "C:evil", "a\x00b", ""):
            try:
                resolve_folder(root, bad)
                raise AssertionError(f"id {bad!r} must be rejected")
            except HTTPException as exc:
                assert exc.status_code == 404
        assert resolve_folder(root, folder.name) == folder

        class FakeLibrary:
            removed = []

            def remove(self, rid):
                self.removed.append(rid)

            def search_with_warning(self, q, k):
                return [{"recording_id": folder.name, "start_ms": 5000, "text": q}], "semantic search unavailable: fake"

        app = create_app(settings)
        comp: Components = app.state.components
        comp._built["library"] = FakeLibrary()
        base = f"http://127.0.0.1:{settings['server']['port']}"   # TestClient's own host would fail the Host check
        client = TestClient(app, base_url=base, headers={GUARD_HEADER: "1"}, raise_server_exceptions=False)
        bare = TestClient(app, base_url=base, raise_server_exceptions=False)   # no X-Afterhear header

        assert client.get("/api/health").json() == {"app": "afterhear"}
        listing = client.get("/api/recordings").json()
        assert [r["id"] for r in listing] == [folder.name] and listing[0]["name"].startswith("Meeting 2026-10-0"), listing
        assert listing[0]["sentenceSummary"] == "SS" and listing[0]["deadTracks"] == ["mic"], listing
        detail = client.get(f"/api/recordings/{folder.name}").json()
        assert [s["start_ms"] for s in detail["segments"]] == [1500, 70000], detail["segments"]
        assert detail["segments"][1]["flags"] == ["echo"] and detail["md"] == "transcripcion_completa.md"
        assert detail["summary"]["actionItems"][0] == {"text": "do it", "time_ms": 5000, "isMe": True, "done": False}
        assert detail["summary"]["actionItems"][1]["text"] == "plain"
        assert 'data-t="5"' in client.get(f"/api/recordings/{folder.name}/md").json()["html"]
        for bad in ("..%2foutside", "%2e%2e", "missing"):
            assert client.get(f"/api/recordings/{bad}").status_code == 404, bad
            assert client.get(f"/api/recordings/{bad}/md").status_code == 404, bad
        full = client.get(f"/api/recordings/{folder.name}/audio")
        assert full.status_code == 200 and len(full.content) == 2048
        part = client.get(f"/api/recordings/{folder.name}/audio", headers={"Range": "bytes=0-9"})
        assert part.status_code == 206 and len(part.content) == 10, part.status_code
        assert part.headers["content-range"] == "bytes 0-9/2048", part.headers

        rename_url = f"/api/recordings/{folder.name}"
        for bad in ("x" * (NAME_MAX + 1), "", "   "):
            refused = client.patch(rename_url, json={"name": bad})
            assert refused.status_code == 422, (len(bad), refused.status_code)
        assert client.patch(rename_url, json={"name": " " + "x" * NAME_MAX + " "}).status_code == 200, "120 characters after trimming is allowed"
        assert client.patch(rename_url, json={"name": " Weekly sync "}).json() == {"name": "Weekly sync"}
        assert client.post(f"/api/recordings/{folder.name}/process", json={"steps": ["bogus"]}).status_code == 422
        found = client.get("/api/search", params={"q": "hola"}).json()
        assert found["hits"][0]["start_ms"] == 5000 and found["warning"] == "semantic search unavailable: fake", found
        assert client.get("/api/search", params={"q": " "}).json() == {"hits": [], "warning": None}

        # a component that cannot be built answers 503 and the rest keeps working
        state = client.get("/api/state").json()
        assert state["jobs"] == [] and set(state["recording"]) >= {"recording", "levels"}, state
        comp._built["recorder"] = SimpleNamespace(state=lambda: {"recording": False})
        assert client.get("/api/state").json()["recording"] == {"recording": False}
        comp._built.pop("recorder")
        comp._built.pop("queue", None)
        pipeline_queue = pipeline.JobQueue
        def queue_down(settings):
            raise RuntimeError("queue down")
        pipeline.JobQueue = queue_down
        try:
            assert client.post(f"/api/recordings/{folder.name}/process", json={}).status_code == 503
            assert "queue down" in client.post(f"/api/recordings/{folder.name}/process", json={}).json()["detail"]
            assert client.get("/api/recordings").status_code == 200
        finally:
            pipeline.JobQueue = pipeline_queue

        saved = client.put("/api/settings", json={"user_name": "Test", "asr": {"model": "tiny"}}).json()
        assert saved["user_name"] == "Test" and saved["asr"]["model"] == "tiny" and saved["asr"]["device"] == "auto"
        assert config.load()["user_name"] == "Test" and comp.settings["asr"]["model"] == "tiny"
        assert "library" not in comp._built, "saving settings must rebuild the library"
        comp._built["library"] = FakeLibrary()

        # cancel and trim, against a fake queue (the real one is tested in pipeline.py)
        class FakeQueue:
            def __init__(self):
                self.busy, self.cancelled, self.submitted = set(), [], []

            def busy_with(self, rid):
                return rid in self.busy

            def cancel(self, rid):
                self.cancelled.append(rid)
                return rid in self.busy

            def submit(self, folder, steps=pipeline.STEPS, force=False):
                self.submitted.append((folder.name, force))
                return True

        queue = comp._built["queue"] = FakeQueue()
        sec3 = root / "2026-10-03_09-00-00"
        sec3.mkdir()
        audio._ffmpeg("-f", "lavfi", "-i", "sine=f=440:d=3", str(sec3 / "mic.webm"))
        for name in ("recording.mp3", "transcript.json", "_asr_mic.json", "transcripcion_completa.md"):
            (sec3 / name).write_text("old")
        recording.update_meta(sec3, {"started": "2026-10-03T09:00:00Z", "duration": 3000, "hasMic": True,
                                     "summary": {"summary": "S"}, "isPostProcessed": True,
                                     "pipeline": {"stage": "done", "steps_done": list(pipeline.STEPS)}})
        trim_url, cancel_url = f"/api/recordings/{sec3.name}/trim", f"/api/recordings/{sec3.name}/cancel"
        assert bare.post(cancel_url).status_code == 403 and bare.post(trim_url, json={"end_s": 1}).status_code == 403
        assert client.post("/api/recordings/missing/cancel").status_code == 404
        assert client.post("/api/recordings/missing/trim", json={"end_s": 1}).status_code == 404
        assert client.post(cancel_url).json() == {"cancelled": False}
        queue.busy.add(sec3.name)
        assert client.post(cancel_url).json() == {"cancelled": True} and queue.cancelled == [sec3.name] * 2
        busy = client.post(trim_url, json={"end_s": 1.5})
        assert busy.status_code == 409 and "cancel it first" in busy.json()["detail"], busy.text
        assert client.delete(f"/api/recordings/{sec3.name}").status_code == 409
        queue.busy.clear()
        comp._built["recorder"] = SimpleNamespace(state=lambda: {"recording": True, "folder": str(sec3)})
        assert client.post(trim_url, json={"end_s": 1.5}).status_code == 409, "still being recorded"
        comp._built.pop("recorder")
        for bad in ({"end_s": 0}, {"end_s": -2}, {"end_s": 99}, {"end_s": "x"}, {}):
            assert client.post(trim_url, json=bad).status_code == 422, bad
        assert not list((Path(tmp) / "trash").glob("*untrimmed*")), "a refused trim moves nothing"
        done = client.post(trim_url, json={"end_s": 1.5})
        assert done.status_code == 200 and done.json()["queued"] is True, done.text
        assert abs(done.json()["duration_s"] - 1.5) < 0.2, done.json()
        (kept,) = (Path(tmp) / "trash").glob(f"{sec3.name}-untrimmed-*")
        assert abs(audio.duration_ms(kept / "mic.webm") - 3000) < 200, "the original goes to trash untouched"
        assert abs(audio.duration_ms(sec3 / "mic.webm") - 1500) < 200
        assert sorted(p.name for p in sec3.iterdir()) == ["meta.json", "mic.webm"], list(sec3.iterdir())
        m = recording.read_meta(sec3)
        assert abs(m["duration"] - 1500) < 200 and m["summary"] is None and m["isPostProcessed"] is False, m
        assert m["pipeline"]["steps_done"] == [] and m["pipeline"]["error"] is None and m["pipeline"]["stage"] is None, m
        assert FakeLibrary.removed == [sec3.name] and queue.submitted == [(sec3.name, True)]
        assert client.get(f"/api/recordings/{sec3.name}").json()["summary"]["actionItems"] == []

        mixed = root / "2026-10-04_09-00-00"      # an imported recording: recording.mp3 is the source
        mixed.mkdir()
        audio._ffmpeg("-f", "lavfi", "-i", "sine=f=440:d=3", str(mixed / "recording.mp3"))
        recording.update_meta(mixed, {"started": "2026-10-04T09:00:00Z"})
        assert client.post(f"/api/recordings/{mixed.name}/trim", json={"end_s": 1}).status_code == 200
        assert abs(audio.duration_ms(mixed / "recording.mp3") - 1000) < 200
        assert len(list((Path(tmp) / "trash").glob(f"{mixed.name}-untrimmed-*/recording.mp3"))) == 1
        for extra in (sec3, mixed):
            shutil.rmtree(extra)
        FakeLibrary.removed.clear()
        comp._built.pop("queue")

        resp = client.delete(f"/api/recordings/{folder.name}")
        assert resp.status_code == 200, resp.text
        assert not folder.exists() and (Path(tmp) / "trash" / folder.name / "meta.json").is_file()
        assert FakeLibrary.removed == [folder.name]
        assert client.get("/api/recordings").json() == []
        assert client.get("/").status_code == 200 and "Afterhear" in client.get("/").text, "ui/ is served at /"

        # (b) every non-GET needs X-Afterhear: 1; reads and preflights do not
        assert bare.get("/api/state").status_code == 200
        for method in ("post", "put", "patch", "delete"):
            r = getattr(bare, method)("/api/record/start" if method == "post" else "/api/settings")
            assert r.status_code == 403, (method, r.status_code)
        assert bare.post("/api/record/start", headers={GUARD_HEADER: "0"}).status_code == 403
        assert bare.post("/api/search-nothing", headers={GUARD_HEADER: "1"}).status_code in (404, 405), "header passes the guard"

        # (c) Host must be 127.0.0.1:<port> or localhost:<port> (DNS rebinding)
        port = settings["server"]["port"]
        for host in ("evil.example", f"evil.example:{port}", f"127.0.0.1.evil.example:{port}", f"127.0.0.1:{port + 1}",
                     "127.0.0.1", ""):
            assert client.get("/api/state", headers={"Host": host}).status_code == 403, host
        for host in (f"127.0.0.1:{port}", f"localhost:{port}", f"LOCALHOST:{port}"):
            assert client.get("/api/state", headers={"Host": host}).status_code == 200, host

        # CORS: the Tauri origins pass a preflight, any other origin does not
        for origin in ALLOWED_ORIGINS:
            pre = client.options("/api/settings", headers={"Origin": origin, "Access-Control-Request-Method": "PUT",
                                                           "Access-Control-Request-Headers": "x-afterhear,content-type"})
            assert pre.status_code == 200 and pre.headers["access-control-allow-origin"] == origin, pre.headers
            assert client.get("/api/state", headers={"Origin": origin}).headers["access-control-allow-origin"] == origin
            pna = client.options("/api/settings", headers={"Origin": origin, "Access-Control-Request-Method": "PUT",
                                                           "Access-Control-Request-Private-Network": "true"})
            assert pna.status_code == 200 and pna.headers["access-control-allow-private-network"] == "true", pna.headers
        for origin in ("http://evil.example", "http://127.0.0.1:9999", "null"):
            pre = client.options("/api/settings", headers={"Origin": origin, "Access-Control-Request-Method": "PUT",
                                                           "Access-Control-Request-Headers": "x-afterhear"})
            assert pre.status_code == 400 and "access-control-allow-origin" not in pre.headers, (origin, pre.status_code)
            pna = client.options("/api/settings", headers={"Origin": origin, "Access-Control-Request-Method": "PUT",
                                                           "Access-Control-Request-Private-Network": "true"})
            assert pna.status_code == 400 and "access-control-allow-origin" not in pna.headers, "no grant for a foreign origin"
            assert "access-control-allow-origin" not in client.get("/api/state", headers={"Origin": origin}).headers

        # LLM credentials: kept in the (here fake, in-memory) keyring, never returned or saved in settings
        memory = llm.use_memory_keyring()
        llm.SERVICE = "afterhear-llm-selftest"
        keyfile = Path(tmp) / "gateway.secret"
        keyfile.write_text("sk-file-999", encoding="utf-8")
        local, remote = "http://127.0.0.1:8000/v1", "https://api.example.com/v1"
        client.put("/api/settings", json={"llm": {"api_key_file": str(keyfile), "base_url": local}})
        for method, path, kw in (("put", "/api/llm/key", {"json": {"api_key": "sk-test-123"}}),
                                 ("delete", "/api/llm/key", {}), ("post", "/api/llm/test", {})):
            assert getattr(bare, method)(path, **kw).status_code == 403, (method, path)
        assert not memory, "a refused request stores nothing"
        assert client.get("/api/llm").json() == {"base_url": local, "model": "gpt-4o-mini", "key_source": "file"}
        assert client.get("/api/llm", params={"base_url": remote}).json()["key_source"] == "none"
        assert client.put("/api/llm/key", json={"api_key": "  "}).status_code == 400
        assert not memory
        stored = client.put("/api/llm/key", json={"api_key": "sk-test-123", "base_url": remote})
        assert stored.json() == {"key_source": "stored"} and list(memory.values()) == ["sk-test-123"]
        assert client.get("/api/llm", params={"base_url": "HTTPS://API.EXAMPLE.COM/v1"}).json()["key_source"] == "stored"
        assert client.get("/api/llm", params={"base_url": remote + "/"}).json()["key_source"] == "stored"
        assert client.get("/api/llm").json()["key_source"] == "file", "the saved base URL has no stored key"
        assert client.put("/api/llm/key", json={"api_key": "sk-test-456"}).json() == {"key_source": "stored"}
        assert client.get("/api/llm").json()["key_source"] == "stored", "base_url defaults to the saved one"
        for response in (client.get("/api/settings"), client.get("/api/llm"), client.get("/api/llm", params={"base_url": remote}),
                         stored, client.request("DELETE", "/api/llm/key", json={"base_url": remote})):
            assert "sk-test" not in response.text and "sk-file" not in response.text, response.request.url
        assert "sk-test" not in (config.settings_path().read_text(encoding="utf-8")), "keys never reach settings.json"
        assert client.request("DELETE", "/api/llm/key").json() == {"key_source": "file"}
        assert not memory and client.request("DELETE", "/api/llm/key").json() == {"key_source": "file"}

        # POST /api/llm/test: the saved settings, overridden by the form's base_url and model
        seen = []

        class FakeClient:
            fail = None

            def __init__(self, s):
                seen.append(s["llm"])

            def ping(self):
                if FakeClient.fail:
                    raise LLMError(FakeClient.fail)
                return {"latency_s": 0.5, "served_model": "served-x", "reply": "ok"}

        real_client = globals()["LLMClient"]
        globals()["LLMClient"] = FakeClient
        try:
            assert client.post("/api/llm/test").json() == {"ok": True, "latency_s": 0.5, "served_model": "served-x", "reply": "ok"}
            assert seen[-1]["base_url"] == local and seen[-1]["model"] == "gpt-4o-mini"
            tested = client.post("/api/llm/test", json={"base_url": remote, "model": "m2"}).json()
            assert tested["ok"] and seen[-1]["base_url"] == remote and seen[-1]["model"] == "m2" and seen[-1]["timeout_s"] == 300
            assert client.post("/api/llm/test", json={"base_url": " ", "model": ""}).json()["ok"] and seen[-1]["base_url"] == local
            FakeClient.fail = "https://x answered 401: set the API key in Settings"
            assert client.post("/api/llm/test").json() == {"ok": False, "error": FakeClient.fail}
        finally:
            globals()["LLMClient"] = real_client
        assert comp.settings["llm"]["base_url"] == local, "testing never changes the saved settings"

        # shutdown: recording stopped, queue stopped, reply first, exit requested afterwards
        events = []
        comp._built["recorder"] = SimpleNamespace(state=lambda: {"recording": True}, stop=lambda: events.append("recorder.stop"))
        comp._built["queue"] = SimpleNamespace(shutdown=lambda wait_s: events.append(f"queue.shutdown({wait_s})") or True)
        app.state.request_exit = lambda: events.append("exit")
        assert bare.post("/api/shutdown").status_code == 403
        assert client.post("/api/shutdown").json() == {"ok": True}
        assert events == ["recorder.stop", "queue.shutdown(5.0)", "exit"], events
        comp.shutdown()
        assert events == ["recorder.stop", "queue.shutdown(5.0)", "exit"], "a second shutdown does nothing"

        # a job still running when the wait ends: its recording is marked interrupted (the process ends next)
        running = root / "2026-10-02_10-00-00"
        running.mkdir()
        recording.update_meta(running, {"pipeline": {"stage": "asr", "progress": 0.05}})
        late = Components(settings)
        late._built["queue"] = SimpleNamespace(shutdown=lambda wait_s: False, status=lambda: [
            {"recording_id": running.name, "state": "running"}, {"recording_id": "other", "state": "queued"}])
        late.shutdown()
        assert recording.read_meta(running)["pipeline"] == {"stage": "interrupted", "progress": 0.05}
    print("server selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
