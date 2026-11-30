"""Engine v3 API check: action items done state, speaker names, open items, rid-scoped ask, storage and
chunk progress. Plain asserts, FastAPI's TestClient (needs httpx, already in the venv) and a temporary
AFTERHEAR_HOME, so no real recording is touched.

    nice -n 19 uv run python tests/engine_v3_check.py      (repo root, project venv with CUDA torch)
"""
import json
import os
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
TMP = tempfile.TemporaryDirectory(prefix="afterhear-v3-")
os.environ["AFTERHEAR_HOME"] = TMP.name

from fastapi.testclient import TestClient  # noqa: E402

from afterhear import asr, config, library, pipeline, recording, server  # noqa: E402
from afterhear.library import _FakeEmbedder  # noqa: E402

SUMMARY_A = {"summary": "S", "sentenceSummary": "SS", "actionItems": [
    "Send the kubeflow notes",
    {"isMe": True, "action": "Book the room", "time": 65000},
    "Review the pipeline budget",
]}
SUMMARY_B = {"summary": "S2", "sentenceSummary": "SS2", "actionItems": ["Ship the demo", "Call the vendor"]}


def make_recording(root: Path, name: str, title: str, started: str, summary: dict, text: str) -> Path:
    folder = root / name
    folder.mkdir()
    (folder / "transcript.json").write_text(json.dumps({"transcription": [
        {"offsets": {"from": 0, "to": 5000}, "text": text, "speaker": "A"}]}), encoding="utf-8")
    recording.update_meta(folder, {"name": title, "started": started, "duration": 5000, "summary": summary})
    return folder


class FakeLLM:
    def __init__(self, settings):
        pass

    def chat(self, system, user, **kwargs):
        return "Answer [1]."


def main() -> None:
    settings = config.load()
    root = config.recordings_dir(settings)
    base = f"http://127.0.0.1:{settings['server']['port']}"   # TestClient's own host would fail the Host check
    # B is newer than A, and its one segment is exactly the query: it wins the candidate cut on its own.
    a = make_recording(root, "2026-11-01_09-00-00", "Team review", "2026-11-01T09:00:00Z", SUMMARY_A,
                       "kubeflow pipelines review with the team")
    b = make_recording(root, "2026-11-02_09-00-00", "Budget call", "2026-11-02T09:00:00Z", SUMMARY_B,
                       "kubeflow pipelines")
    rid_a, rid_b = a.name, b.name
    lib = library.Library(Path(TMP.name) / "library.db", settings, embedder=_FakeEmbedder())
    lib.index_recording(a)
    lib.index_recording(b)
    app = server.create_app(settings)
    app.state.components._built["library"] = lib
    client = TestClient(app, base_url=base, headers={"X-Afterhear": "1"}, raise_server_exceptions=False)
    bare = TestClient(app, base_url=base, raise_server_exceptions=False)   # no X-Afterhear header
    url_a = f"/api/recordings/{rid_a}"

    # 1. action items: done state, index validation, the name contract unchanged
    items = client.get(url_a).json()["summary"]["actionItems"]
    assert [i["done"] for i in items] == [False, False, False], items
    done = client.patch(url_a, json={"actionsDone": [2, 0, 0]})
    assert done.status_code == 200 and done.json() == {"actionsDone": [0, 2]}, done.text
    items = client.get(url_a).json()["summary"]["actionItems"]
    assert [i["done"] for i in items] == [True, False, True], items
    for bad in ({"actionsDone": [3]}, {"actionsDone": [-1]}, {}, {"name": None}, {"name": "   "}):
        assert client.patch(url_a, json=bad).status_code == 422, bad
    assert bare.patch(url_a, json={"actionsDone": [1]}).status_code == 403
    renamed = client.patch(url_a, json={"name": " Weekly sync "})
    assert renamed.status_code == 200 and renamed.json() == {"name": "Weekly sync"}, renamed.text
    assert client.get(url_a).json()["meta"]["actionsDone"] == [0, 2], "a rename keeps the done state"
    print("ok: 1 action items done state")

    # 2. speaker names: stored in meta, returned in detail, transcript file untouched
    transcript_before = (a / "transcript.json").read_bytes()
    named = client.patch(url_a, json={"speakers": {"A": "Ana"}})
    assert named.status_code == 200 and named.json() == {"speakers": {"A": "Ana"}}, named.text
    client.patch(url_a, json={"speakers": {"B": "Ben"}})
    assert client.get(url_a).json()["speakers"] == {"A": "Ana", "B": "Ben"}
    assert client.patch(url_a, json={"speakers": {"A": "  "}}).status_code == 422, "an empty name is refused"
    assert (a / "transcript.json").read_bytes() == transcript_before, "transcript files are never rewritten"
    print("ok: 2 speaker names")

    # 3. open items across meetings, newest recording first
    open_items = client.get("/api/actions", params={"open": 1}).json()
    got = [(o["rid"], o["index"], o["text"]) for o in open_items]
    assert got == [(rid_b, 0, "Ship the demo"), (rid_b, 1, "Call the vendor"), (rid_a, 1, "Book the room")], got
    assert all("owner" not in o for o in open_items), "an owner is never invented"
    assert open_items[2]["meeting"] == "Weekly sync" and open_items[2]["started"] == "2026-11-01T09:00:00Z"
    assert open_items[2]["time_ms"] == 65000, "the summary's own millisecond offset"
    assert len(client.get("/api/actions").json()) == 5, "without open=1 every item comes back"
    print("ok: 3 open items across meetings")

    # 4. ask scoped to one recording: the filter applies before the candidate cut
    hits_all, _ = lib.search_with_warning("kubeflow pipelines", 10)
    assert {h["recording_id"] for h in hits_all} == {rid_a, rid_b}, hits_all
    library.CANDIDATES = 1
    try:
        top_any, _ = lib.search_with_warning("kubeflow pipelines", 5)
        scoped, _ = lib.search_with_warning("kubeflow pipelines", 5, rid=rid_a)
    finally:
        library.CANDIDATES = 50
    assert top_any and top_any[0]["recording_id"] == rid_b, "without the filter the other recording takes the cut"
    assert [h["recording_id"] for h in scoped] == [rid_a], scoped
    server.LLMClient, real_llm = FakeLLM, server.LLMClient
    try:
        cited = client.post("/api/ask", json={"question": "kubeflow pipelines", "rid": rid_a}).json()
        assert [c["recording_id"] for c in cited["citations"]] == [rid_a], cited
        plain = client.post("/api/ask", json={"question": "kubeflow pipelines"}).json()
        assert {"answer", "citations"} <= set(plain), "without rid the shape is unchanged"
        assert client.post("/api/ask", json={"question": "kubeflow", "rid": "missing"}).status_code == 404
    finally:
        server.LLMClient = real_llm
    print("ok: 4 ask scoped to one recording")

    # 5. chunk progress: the ASR step writes chunksDone/chunksTotal as the backend advances
    chunked = root / "2026-11-03_10-00-00"
    chunked.mkdir()
    (chunked / "mic.webm").write_bytes(b"\0" * 4096)
    sf.write(chunked / "_asr_mic.wav", np.zeros(16000, dtype=np.float32), 16000)
    recording.update_meta(chunked, {"started": "2026-11-03T10:00:00Z", "hasMic": True})
    seen = []

    class ChunkedBackend:
        name, model = "fake", "fake-model"

        def transcribe(self, wav, mode, progress):
            self.chunk_log = [{}, {}, {}]
            for frac in (1 / 3, 2 / 3, 1.0):
                progress(frac)
                pipe = recording.read_meta(chunked).get("pipeline", {})
                seen.append((pipe.get("chunksDone"), pipe.get("chunksTotal")))
            return []

        def close(self):
            pass

    real_get_backend = asr.get_backend
    asr.get_backend = lambda settings: ChunkedBackend()
    try:
        pipeline._step_asr(chunked, settings, False, lambda frac: None, None)
    finally:
        asr.get_backend = real_get_backend
    assert seen == [(1, 3), (2, 3), (3, 3)], seen
    listed = client.get(f"/api/recordings/{chunked.name}").json()["pipeline"]
    assert listed["chunksDone"] == 3 and listed["chunksTotal"] == 3, listed
    print("ok: 5 chunk progress")

    # 6. storage: the recordings folder's bytes and the free space of its disk
    storage = client.get("/api/storage").json()
    assert set(storage) == {"root", "recordingsBytes", "freeBytes"}, storage
    assert storage["root"] == str(root), storage
    expected = sum(p.stat().st_size for p in root.rglob("*") if p.is_file())
    assert storage["recordingsBytes"] == expected and expected > 0, (storage, expected)
    assert isinstance(storage["freeBytes"], int) and storage["freeBytes"] > 0, storage
    print("ok: 6 storage")

    print("engine v3 check ok")


if __name__ == "__main__":
    try:
        main()
    finally:
        TMP.cleanup()
