import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'e2e';
import type { Ctx } from './shared.ts';

// Every write the UI exposes, run against a live engine whose data home is a scratch folder. Opt-in: `bash tests/live.sh` sets
// AFTERHEAR_LIVE=1, AFTERHEAR_HOME (a temp folder holding one copied recording and a settings.json that turns auto-processing
// off and points ASR at a backend that does not exist, so no GPU or LLM work can start) and starts the engine on it. Without
// AFTERHEAR_LIVE every test here is skipped, and nothing in this file ever talks to the owner's library.
//
// Not covered, because each needs the GPU or the LLM: reprocess, re-transcribe, regenerate, reindex, and cancel of a running job.
// The trim test starts a processing job (the engine queues one after every trim); it fails at once on the missing backend.

const LIVE = process.env.AFTERHEAR_LIVE === '1';
const run = test;
const HOME = process.env.AFTERHEAR_HOME ?? '';
const BASE = 'http://127.0.0.1:8765';

type Rec = { id: string; name: string; duration: number; pipeline: { stage: string | null } };
type Live = { recording: boolean; folder: string | null };

const get = async <T>(path: string): Promise<T> => {
  const res = await fetch(BASE + path);
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`);
  return (await res.json()) as T;
};
const recordings = () => get<Rec[]>('/api/recordings');
const state = () => get<{ recording: Live; jobs: { recording_id: string; state: string }[] }>('/api/state');
const settings = () => get<{ user_name: string }>('/api/settings');
const SEED = '2026-10-30_11-34-28';   // the copied recording; its id is the folder name

async function openLibrary({ app, browser }: Ctx, id?: string) {
  await browser.setViewport({ width: 1440, height: 900 });
  await app.open(`/?fresh=${Date.now()}#/library`);   // a new query forces a real load: the app reads the hash only at load, so a hash-only change would keep the last test's screen
  await expect(browser.locator('#list .row').first()).toBeVisible();
  if (id) await browser.locator(`.row[data-id="${id}"]`).tap();
  await expect(browser.locator('#title')).toBeVisible();
}

describe('live engine on a scratch home', { serial: true, skip: LIVE ? false : 'opt-in: run `bash tests/live.sh` (sets AFTERHEAR_LIVE=1 and a scratch AFTERHEAR_HOME)' }, () => {
  run('the scratch home is in place and is not the owner library', async () => {
    expect(HOME.startsWith('/tmp/afterhear-live-')).toBe(true);
    expect(existsSync(join(HOME, 'recordings', SEED))).toBe(true);
    const list = await recordings();
    expect(list.map((r) => r.id)).toEqual([SEED]);
    expect((await state()).recording.recording).toBe(false);
  });

  run('rename: a new name is saved; a 121-character name is refused with a visible error and nothing changes', async (ctx) => {
    const { browser } = ctx;
    await openLibrary(ctx, SEED);
    await browser.locator('#title').tap();
    await browser.evaluate(() => { const t = document.querySelector<HTMLTextAreaElement>('#title')!; t.value = 'Live check meeting'; t.blur(); });
    await expect.poll(async () => (await recordings())[0].name).toBe('Live check meeting');
    await expect(browser.locator('#title')).toHaveValue('Live check meeting');
    await expect(browser.locator(`.row[data-id="${SEED}"]`)).toContainText('Live check meeting');

    // maxlength stops typing at 120, so a longer value only arrives programmatically (a paste hook, a script): the engine says no.
    await browser.locator('#title').tap();
    await browser.evaluate(() => { const t = document.querySelector<HTMLTextAreaElement>('#title')!; t.value = 'x'.repeat(121); t.blur(); });
    await expect(browser.locator('#toast.err')).toBeVisible();
    await expect(browser.locator('#toast')).toContainText(/120|too long|at most/i);
    await expect(browser.locator('#title')).toHaveValue('Live check meeting');
    expect((await recordings())[0].name).toBe('Live check meeting');
  });

  run('Corrected transcript in the stage, a timestamp seeks the player', async (ctx) => {
    const { browser, screen } = ctx;
    await openLibrary(ctx, SEED);
    await screen.getByRole('button', 'Corrected').tap();
    await expect(browser.locator('.md')).toBeVisible();
    const stamp = await browser.evaluate(() => {
      const links = [...document.querySelectorAll<HTMLElement>('.md a.ts[data-t]')];
      const pick = links.find((a) => Number(a.dataset.t) >= 20) ?? links[links.length - 1];
      return pick ? Number(pick.dataset.t) : -1;
    });
    expect(stamp).toBeGreaterThan(0);
    await browser.evaluate((t) => { document.querySelector<HTMLElement>(`.md a.ts[data-t="${t}"]`)!.click(); }, stamp);
    await expect.poll(() => browser.evaluate(() => (document.querySelector<HTMLAudioElement>('#player')?.currentTime ?? -1))).toBeGreaterThan(stamp - 1.5);
    const at = await browser.evaluate(() => document.querySelector<HTMLAudioElement>('#player')!.currentTime);
    expect(Math.abs(at - stamp)).toBeLessThan(2);
    await screen.getByRole('button', 'Segments').tap();
    await expect(browser.locator('.pane-head')).toHaveCount(0);
    await expect(screen.getByRole('heading', 'Summary')).toBeVisible();
  });

  run('Activity from the overflow menu, then Back', async (ctx) => {
    const { browser, screen } = ctx;
    await openLibrary(ctx, SEED);
    await browser.locator('[data-menu]').tap();
    await browser.locator('[data-act="activity"]').tap();
    await expect(browser.locator('.facts')).toBeVisible();
    await expect(browser.locator('.facts')).toContainText(/qwen3-asr|Backend|Timings/i);
    await screen.getByRole('button', 'Back to overview').tap();
    await expect(screen.getByRole('heading', 'Summary')).toBeVisible();
  });

  run('Export notes downloads a Markdown file named after the meeting and holding its title', async (ctx) => {
    const { browser } = ctx;
    await openLibrary(ctx, SEED);
    const file = await browser.waitForDownload(async () => { await browser.locator('[data-export]').tap(); });
    expect(file.suggestedFilename).toBe('Live check meeting.md');
    const text = readFileSync(file.absolutePath, 'utf8');
    expect(text).toContain('# Live check meeting');
    expect(text).toContain('## Summary');
  });

  run('trim keeps the first part: the duration shrinks, the original goes to trash/, the new job fails fast on the missing backend', async (ctx) => {
    const { browser } = ctx;
    const before = (await recordings())[0].duration;
    expect(before).toBeGreaterThan(60_000);
    await openLibrary(ctx, SEED);
    // The player position is the whole input: seek with a transcript timestamp, then ask the menu to keep up to there.
    await browser.locator('[data-tview="corrected"]').tap();
    await expect(browser.locator('.md')).toBeVisible();
    const stamp = await browser.evaluate(() => {
      const links = [...document.querySelectorAll<HTMLElement>('.md a.ts[data-t]')];
      return Number((links.find((a) => Number(a.dataset.t) >= 25) ?? links[links.length - 1]).dataset.t);
    });
    await browser.evaluate((t) => { document.querySelector<HTMLElement>(`.md a.ts[data-t="${t}"]`)!.click(); }, stamp);
    await expect.poll(() => browser.evaluate(() => document.querySelector<HTMLAudioElement>('#player')?.currentTime ?? 0)).toBeGreaterThan(stamp - 1.5);
    await browser.locator('[data-tview="segments"]').tap();
    await browser.locator('[data-menu]').tap();
    await expect(browser.locator('[data-act="trim"]')).toBeEnabled();
    await browser.locator('[data-act="trim"]').tap();
    await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
    await expect(browser.locator('#confirm-title')).toContainText('Keep only the first part');
    await browser.locator('#confirm-ok').tap();
    await expect(browser.locator('#toast')).toContainText(/Trimmed to/);
    const after = (await recordings())[0].duration;
    expect(after).toBeLessThan(before);
    expect(Math.abs(after / 1000 - stamp)).toBeLessThan(2.5);
    expect(existsSync(join(HOME, 'trash'))).toBe(true);
    // The job the engine queues after a trim ends on its own: no GPU, no LLM.
    await expect.poll(async () => (await state()).jobs.filter((j) => j.state === 'running' || j.state === 'queued').length, { timeout: 60_000 }).toBe(0);
  });

  run('a settings save of one harmless field (your name) round-trips through the engine, and back', async (ctx) => {
    const { browser, screen } = ctx;
    const original = (await settings()).user_name;
    await openLibrary(ctx);
    await browser.locator('[data-go="settings"]').tap();   // the app reads the URL hash only at load; the tab is the way there
    await expect(browser.locator('#s-user')).toBeVisible();
    await browser.locator('#s-user').fill('Live Tester');
    await screen.getByRole('button', 'Save settings').tap();
    await expect(browser.locator('#toast')).toContainText('Settings saved');
    await expect.poll(async () => (await settings()).user_name).toBe('Live Tester');
    await browser.locator('#s-user').fill(original);
    await screen.getByRole('button', 'Save settings').tap();
    await expect.poll(async () => (await settings()).user_name).toBe(original);
  });

  run('record: start, five seconds, live state is shown, stop saves a ~5 s recording and queues nothing', async (ctx) => {
    const { browser } = ctx;
    const known = new Set((await recordings()).map((r) => r.id));
    await openLibrary(ctx);
    await browser.locator('#rec-btn').tap();
    await expect.poll(async () => (await state()).recording.recording, { timeout: 15_000 }).toBe(true);
    // Starting opens the Record view, which holds the one recorder on screen (the top band's copy is hidden there).
    await expect(browser.locator('#fs-timer')).toBeVisible();
    await expect(browser.locator('#fs-label')).toHaveText('Recording');
    await expect(browser.locator('#big-mic')).toBeAttached();
    await expect(browser.locator('#big-screen')).toBeAttached();
    await browser.evaluate(() => new Promise((r) => setTimeout(r, 5000)));
    const live = await browser.evaluate(() => ({
      timer: document.querySelector('#fs-timer')!.textContent,
      dot: getComputedStyle(document.querySelector('.focus-state .dot')!).animationName,
      micSwitchLocked: document.querySelector<HTMLInputElement>('#fs-on-mic')!.disabled,
      stopLabel: document.querySelector('#rec-btn')!.getAttribute('aria-label'),
    }));
    expect(live.timer).not.toBe('00:00:00');
    expect(live.dot).toBe('breathe');
    expect(live.micSwitchLocked).toBe(true);
    expect(live.stopLabel).toBe('Stop recording');
    await browser.locator('#rec-btn').tap();   // the pill is the one record control, in the Record view too
    await expect(browser.locator('#toast')).toContainText('Recording saved.');
    await expect(browser.locator('#toast')).not.toContainText('Processing started');
    await expect.poll(async () => (await state()).recording.recording, { timeout: 15_000 }).toBe(false);
    const fresh = (await recordings()).filter((r) => !known.has(r.id));
    expect(fresh).toHaveLength(1);
    expect(fresh[0].duration).toBeGreaterThan(3500);
    expect(fresh[0].duration).toBeLessThan(9000);
    expect(existsSync(join(HOME, 'recordings', fresh[0].id))).toBe(true);
    // No job for the new recording, and nothing running or queued at all (the trim's failed job above stays listed as an error).
    const jobs = (await state()).jobs;
    expect(jobs.filter((j) => j.recording_id === fresh[0].id)).toEqual([]);
    expect(jobs.filter((j) => j.state === 'running' || j.state === 'queued')).toEqual([]);
  });

  run('R while the delete confirmation is open does not start a recording', async (ctx) => {
    const { browser } = ctx;
    const fresh = (await recordings()).find((r) => r.id !== SEED)!;
    await openLibrary(ctx, fresh.id);
    await browser.locator('[data-menu]').tap();
    await browser.locator('[data-act="delete"]').tap();
    await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
    await browser.keyboard.press('r');
    await browser.keyboard.press('R');
    await browser.evaluate(() => new Promise((r) => setTimeout(r, 1500)));
    expect((await state()).recording.recording).toBe(false);
    expect((await recordings()).map((r) => r.id).sort()).toEqual([SEED, fresh.id].sort());
    await browser.locator('#confirm .btn.ghost').tap();   // Cancel
    await expect(browser.locator('#confirm')).not.toHaveAttribute('open', '');
    expect(existsSync(join(HOME, 'recordings', fresh.id))).toBe(true);
  });

  run('delete through the confirmation dialog moves the recording to trash/', async (ctx) => {
    const { browser } = ctx;
    const fresh = (await recordings()).find((r) => r.id !== SEED)!;
    await openLibrary(ctx, fresh.id);
    await browser.locator('[data-menu]').tap();
    await browser.locator('[data-act="delete"]').tap();
    await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
    await browser.locator('#confirm-ok').tap();
    await expect(browser.locator('#toast')).toContainText('Deleted');
    await expect.poll(async () => (await recordings()).map((r) => r.id)).toEqual([SEED]);
    await expect(browser.locator(`.row[data-id="${fresh.id}"]`)).toHaveCount(0);
    expect(existsSync(join(HOME, 'trash', fresh.id))).toBe(true);
    expect(existsSync(join(HOME, 'recordings', fresh.id))).toBe(false);
  });
});
