#!/usr/bin/env bash
# The live write-path suite: a scratch data home, one copied recording, an engine on it, tests/live.e2e.ts, then everything removed.
# Reads one folder from the owner's library (cp, read-only) and never runs the engine against it. Exits with the test result.
set -u
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/fnm/node-versions/v24.22.1/installation/bin:$PATH"
# A linked worktree has no venv of its own: the main checkout that shares this repo's git dir is where to look.
COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || COMMON=""
PY="${AFTERHEAR_PYTHON:-$(ls -d .venv/bin/python ${COMMON:+"$COMMON/../.venv/bin/python"} 2>/dev/null | head -1)}"
SEED="${AFTERHEAR_LIVE_SEED:?set AFTERHEAR_LIVE_SEED to a recording folder}"
[ -x "$PY" ] && [ -d "$SEED" ] || { echo "live: need the engine's python ($PY) and the seed recording ($SEED)" >&2; exit 2; }
if (exec 3<>/dev/tcp/127.0.0.1/8765) 2>/dev/null; then echo "live: port 8765 is taken; stop what holds it first" >&2; exit 2; fi

export AFTERHEAR_HOME="$(mktemp -d /tmp/afterhear-live-XXXX)"
export AFTERHEAR_LIVE=1
export PYTHONDONTWRITEBYTECODE=1
mkdir -p "$AFTERHEAR_HOME/recordings" && cp -r "$SEED" "$AFTERHEAR_HOME/recordings/"
# auto_process off: a stop queues nothing. asr.backend "none" with no fallback: a job a trim queues fails at once instead of loading a model.
printf '%s\n' '{"pipeline": {"auto_process": false}, "asr": {"backend": "none", "fallback_backend": ""}}' > "$AFTERHEAR_HOME/settings.json"

"$PY" -m afterhear serve > "$AFTERHEAR_HOME/engine.log" 2>&1 &
ENGINE=$!
cleanup() { kill "$ENGINE" 2>/dev/null; wait "$ENGINE" 2>/dev/null; rm -rf "$AFTERHEAR_HOME"; }
trap cleanup EXIT

for _ in $(seq 1 60); do curl -s -o /dev/null -H 'Host: 127.0.0.1:8765' http://127.0.0.1:8765/api/health && break; sleep 1; done
curl -s -o /dev/null -H 'Host: 127.0.0.1:8765' http://127.0.0.1:8765/api/health || { echo "live: the engine did not start" >&2; tail -20 "$AFTERHEAR_HOME/engine.log" >&2; exit 2; }

# Reuse the isolated engine for fixture tests without enabling the live write suite.
# Results stay outside the source tree unless the caller chooses another output directory.
if [ "${AFTERHEAR_FIXTURE_ONLY:-0}" = 1 ]; then
  unset AFTERHEAR_LIVE
  npx e2e run "$@" --output "${AFTERHEAR_E2E_OUTPUT:-tests/.e2e-fixture}" --cache-dir "${AFTERHEAR_E2E_CACHE:-tests/.e2e-cache}"
else
  npx e2e run tests/live.e2e.ts --output "${AFTERHEAR_E2E_OUTPUT:-tests/.e2e-live}" --cache-dir "${AFTERHEAR_E2E_CACHE:-tests/.e2e-cache}"
fi
