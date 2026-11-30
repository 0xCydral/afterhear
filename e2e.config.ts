import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { execSync } from 'node:child_process';
import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

// The engine serves ui/ and the API. The tests read fixtures only (?data=worst|empty|one|huge, ui/dev/fixtures.js) and send no
// write, but the page still needs an engine to be served from. AFTERHEAR_PYTHON wins; else this checkout's venv; else the venv
// of the main checkout that shares this repo's git dir (a linked worktree has none of its own); else python3.
function mainCheckoutVenv(): string | undefined {
  try {
    // The common git dir lives in the main checkout (.git), or beside a bare repo: its parent is that checkout.
    const common = execSync('git rev-parse --path-format=absolute --git-common-dir', { encoding: 'utf8' }).trim();
    const candidate = resolve(common, '..', '.venv/bin/python');
    return existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;   // no git here, or an old git without --path-format: fall through
  }
}

const enginePython = process.env.AFTERHEAR_PYTHON
  ?? [resolve('.venv/bin/python'), mainCheckoutVenv()].find((p) => p && existsSync(p))
  ?? 'python3';

export default {
  // Locator-only tests: no agent step, so no model is configured.
  targets: [{
    engine: web(),
    app: {
      url: 'http://127.0.0.1:8765',
      readyUrl: 'http://127.0.0.1:8765/api/health',
      command: { executable: enginePython, args: ['-m', 'afterhear', 'serve'], log: '.e2e/logs/engine.log', reuseExisting: true, startupTimeout: 90_000 },
    },
  }],
} satisfies E2EConfig;
