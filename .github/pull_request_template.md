## Summary

<!-- The smallest view that shows the change: a short paragraph, plus pseudocode, a call tree or a `diff` if it helps. -->

## Evidence

<!-- A before and an after. For an engine change: the failing selftest line, then the passing one. Paste `uv run python -m afterhear selftest` when you ran it. For a shell change, paste `cargo test --manifest-path src-tauri/Cargo.toml`. -->

## Merge Danger

- **Door**: one-way or two-way? One-way means a revert needs more than a plain revert, for example a change to `transcript.json`, `settings.json`, or the recordings folder that older meetings still have to open.
- **Blast radius**: what breaks if this is wrong, and who sees it? For example, a recording that stops processing, a search hit that cites the wrong minute, or a tray action that no longer starts a recording.
