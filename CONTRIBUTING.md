# Contributing

The most useful contribution is a report of a recording that failed, a transcript the correction pass damaged, or a search result that does not match the meeting.

## Report a problem

- A crash, a failed job, or a bad transcript: use the [bug report form](https://github.com/0xCydral/afterhear/issues/new?template=bug_report.yml).
- Something the app cannot do: use the [feature request form](https://github.com/0xCydral/afterhear/issues/new?template=feature_request.yml).

Check the [troubleshooting section](README.md#troubleshooting-and-faq) first. An embeddings server that is down, and a chat endpoint that refuses the key, show up there.

Do not paste an API key, and do not attach a meeting you would not publish. A log tail with the key and the transcript removed is enough.

## Change the code

1. Keep a pull request to one change.
2. Add or update a test. Engine behavior belongs in the module's `selftest`. Shell behavior belongs in `src-tauri`. A UI flow belongs in `tests/` and runs with `npx e2e run`.
3. Run `uv run python -m afterhear selftest` and expect every module to print `ok`. It needs no GPU and no network.
4. If you touched `src-tauri/`, run `cargo test --manifest-path src-tauri/Cargo.toml`.
5. Use [Conventional Commits](https://www.conventionalcommits.org/), for example `fix: keep a silent mic from aborting the system track`.

The correction rules stay in `afterhear/rules/default.md` plus the optional file from Settings. A change to those rules needs a selftest that shows the transcript it moves.

## Set up

```bash
uv sync --python 3.12
npm ci
uv run python -m afterhear selftest
cargo test --manifest-path src-tauri/Cargo.toml
```

Linux recording needs `ffmpeg`, `pactl` and `parec` (PipeWire or PulseAudio). Building the shell on Debian or Ubuntu also needs the libraries listed under [What you need](README.md#what-you-need). The UI suite is `npx e2e run`. CI does not run it.

The layout of `afterhear/`, `src-tauri/` and `ui/` is in the [README](README.md#repository-layout).
