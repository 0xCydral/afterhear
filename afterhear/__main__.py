"""Afterhear's command line. With no command it runs the engine.

    python -m afterhear                          serve: the headless engine (HTTP API + web UI) on the
                                                 configured host and port, until SIGTERM, Ctrl+C or
                                                 POST /api/shutdown
    python -m afterhear serve --browser          also open the default browser on the UI (development)
    python -m afterhear process <folder|id> [--steps convert,asr,...] [--force]
    python -m afterhear import-pensieve [--src DIR] [--limit N] [--no-index] [--reprocess]
    python -m afterhear reindex                  rebuild the search index from the recording folders
    python -m afterhear search "<query>"
    python -m afterhear selftest                 run the selftest of every module that has one

The engine is the sidecar of the Tauri app (window, tray, autostart live there). Single instance: when the
port already answers GET /api/state, serve says so and exits 0.

Owner: builder B5.
"""
import argparse
import json
import subprocess
import sys
import urllib.request
import webbrowser
from pathlib import Path

from afterhear import config, pipeline, recording

PACKAGE = Path(__file__).parent


def _engine_running(url: str) -> bool:
    try:
        with urllib.request.urlopen(url + "api/state", timeout=1) as resp:
            return resp.status == 200 and "jobs" in json.load(resp)
    except Exception:
        return False


def cmd_serve(args) -> int:
    from afterhear import server
    settings = config.load()
    url = f"http://{settings['server']['host']}:{settings['server']['port']}/"
    if _engine_running(url):
        print(f"Afterhear engine already running at {url}")
        if args.browser:
            webbrowser.open(url)
        return 0
    if args.browser:
        webbrowser.open(url)   # the page retries until the engine below is up
    print(f"Afterhear engine at {url}", flush=True)
    server.serve(settings)
    return 0


def _progress_printer():
    last = {"stage": None, "pct": -1}

    def show(stage: str, progress: float) -> None:
        pct = int(progress * 100) // 5 * 5
        if (stage, pct) != (last["stage"], last["pct"]):
            last.update(stage=stage, pct=pct)
            print(f"  {stage:<12} {progress:4.0%}", flush=True)
    return show


def cmd_process(args) -> int:
    settings = config.load()
    folder = Path(args.folder)
    if not folder.is_dir():
        folder = config.recordings_dir(settings) / args.folder
    if not (folder / recording.META).is_file():
        print(f"not a recording folder: {args.folder}", file=sys.stderr)
        return 1
    steps = args.steps.split(",") if args.steps else list(pipeline.STEPS)
    print(f"processing {folder.name}: {', '.join(steps)}{' (forced)' if args.force else ''}")
    pipeline.process(folder, settings, steps, args.force, on_progress=_progress_printer())
    pipe = recording.read_meta(folder).get("pipeline", {})
    if pipe.get("error"):
        print(f"failed: {pipe['error']}", file=sys.stderr)
        return 1
    print(f"done: stage {pipe.get('stage')}, timings {pipe.get('timings_s')}")
    return 0


def cmd_import(args) -> int:
    from afterhear import importer
    importer.run(config.load(), args.src, args.limit, index=not args.no_index, reprocess=args.reprocess)
    return 0


def cmd_reindex(args) -> int:
    from afterhear import library
    settings = config.load()
    count = library.Library(config.db_path(), settings).reindex_all(config.recordings_dir(settings))
    print(f"indexed {count} window(s)")
    return 0


def cmd_search(args) -> int:
    from afterhear import library
    hits = library.Library(config.db_path(), config.load()).search(args.query, args.k)
    for hit in hits:
        minute, second = divmod(hit["start_ms"] // 1000, 60)
        print(f"{hit['recording_id']}  {minute}:{second:02d}  {hit.get('score', 0):.3f}  {hit['text'][:110]!r}")
    if not hits:
        print("no results")
    return 0


def selftest_modules() -> list[str]:
    """Dotted names of the package modules that define a selftest."""
    found = []
    for path in sorted([*PACKAGE.glob("*.py"), *PACKAGE.glob("*/*.py")]):
        if path.name != "__main__.py" and "def selftest" in path.read_text(encoding="utf-8"):
            parts = path.relative_to(PACKAGE.parent).with_suffix("").parts
            found.append(".".join(parts[:-1] if parts[-1] == "__init__" else parts))
    return found


def cmd_selftest(args) -> int:
    failed = 0
    for module in selftest_modules():
        result = subprocess.run([sys.executable, "-m", module, "--selftest"], capture_output=True, text=True,
                                encoding="utf-8", errors="replace")
        tail = (result.stdout.strip().splitlines() or [""])[-1]
        if result.returncode == 0:
            print(f"ok    {module}: {tail}")
        else:
            failed += 1
            error = (result.stderr.strip().splitlines() or ["(no output)"])[-1]
            print(f"FAIL  {module}: {error}")
    print(f"{failed} module(s) failed" if failed else "all selftests passed")
    return 1 if failed else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="afterhear", description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command")

    serve = sub.add_parser("serve", help="run the headless engine (the default)")
    serve.add_argument("--browser", action="store_true", help="also open the default browser on the UI")
    serve.set_defaults(func=cmd_serve)

    proc = sub.add_parser("process", help="run the pipeline on one recording, synchronously")
    proc.add_argument("folder", help="a folder path or a recording id")
    proc.add_argument("--steps", help=f"comma separated, from {','.join(pipeline.STEPS)}")
    proc.add_argument("--force", action="store_true", help="redo steps whose output already exists")
    proc.set_defaults(func=cmd_process)

    imp = sub.add_parser("import-pensieve", help="copy recordings from Pensieve")
    imp.add_argument("--src", help="Pensieve recordings folder (default: the platform data dir, Pensieve/recordings)")
    imp.add_argument("--limit", type=int, help="import at most N new recordings, newest first")
    imp.add_argument("--no-index", action="store_true", help="do not index the copies")
    imp.add_argument("--reprocess", action="store_true", help="run the full pipeline, forced, on the copies")
    imp.set_defaults(func=cmd_import)

    sub.add_parser("reindex", help="rebuild the search index").set_defaults(func=cmd_reindex)

    search = sub.add_parser("search", help="search the transcripts")
    search.add_argument("query")
    search.add_argument("-k", type=int, default=10)
    search.set_defaults(func=cmd_search)

    sub.add_parser("selftest", help="run every module's selftest").set_defaults(func=cmd_selftest)
    return parser


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if not argv or argv[0].startswith("-") and argv[0] not in ("-h", "--help"):
        argv = ["serve", *argv]
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except NotImplementedError as exc:
        print(f"not available yet (module still a stub): {str(exc) or args.command}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
