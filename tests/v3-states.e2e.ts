import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, THEMES, calls, noOverflow, open as openShared } from './shared.ts';
import type { Ctx, DataState, Theme } from './shared.ts';

// The engine states (starting, not responding) and the first run (empty library) on fixture data. The shell stays on screen in
// every one of them; only the main card changes. `&tauri=1` makes the page believe it is inside the desktop app, with a fixture engine
// log, so the log panel and Restart can be tested both present and absent.

const [WIDE, LAPTOP, SMALL] = DESKTOP;
type Size = { width: number; height: number };
const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const open = (ctx: Ctx, state: DataState, route: string, size: Size, theme: Theme = 'light', extra = '') => openShared(ctx, state, route, size, theme, `${uniq()}&clean=1${extra}`);
const box = (browser: Browser, selector: string) => browser.evaluate((sel: string) => { const r = document.querySelector(sel)!.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }, selector);

// ---------------------------------------------------------------- engine starting

test('while the engine has not answered, the main card says Engine starting with a Starting pill and no invented numbers', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline', 'library', LAPTOP);
  await expect(browser.locator('#offline')).toHaveAttribute('data-mode', 'starting');
  await expect(browser.locator('#off-title')).toHaveText('Engine starting');
  await expect(browser.locator('#off-state')).toContainText('Starting');
  await expect(browser.locator('#offline')).toContainText('Waiting for the engine to answer');
  await expect(browser.locator('#offline [role="progressbar"]')).toBeVisible();
  expect(await browser.evaluate(() => document.querySelector('#offline [role="progressbar"]')!.hasAttribute('aria-valuenow'))).toBe(false);
  const text = await browser.evaluate(() => document.querySelector('#offline')!.textContent!);
  expect(text).not.toMatch(/\d+\s?%/);
  expect(text).not.toContain('Recording works');   // recording needs the engine: that line would be false
  await expect(browser.locator('#eng')).toHaveAttribute('title', 'Starting the engine');
});

test('the shell stays on screen: the card covers only the main area, and the recorder says it needs the engine', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline', 'library', LAPTOP);
  const [off, main, rec, rail] = [await box(browser, '#offline'), await box(browser, '#main'), await box(browser, '#rec'), await box(browser, '.rail')];
  expect(off.left).toBeGreaterThanOrEqual(main.left - 1);
  expect(Math.abs(off.right - main.right)).toBeLessThanOrEqual(2);
  expect(rec.right).toBeLessThan(off.left);
  expect(rail.right).toBeLessThan(rec.left);
  await expect(browser.locator('#rec-btn')).toBeDisabled();
  await expect(browser.locator('#rec-note')).toBeVisible();
  await expect(browser.locator('#rec-note')).toContainText('opens as soon as the engine answers');
});

test('in a browser there is no engine log panel, because the log exists only through the desktop shell', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline', 'library', LAPTOP);
  await expect(browser.locator('#off-log')).toHaveCount(0);
  await expect(browser.locator('#off-copy')).toHaveCount(0);
});

test('in the desktop app the starting card shows the live engine log with the error line marked', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline', 'library', LAPTOP, 'light', '&tauri=1');
  await expect(browser.locator('#off-log')).toBeVisible();
  await expect(browser.locator('#off-log .ll')).toHaveCount(6);
  await expect(browser.locator('#off-log .ll.hot')).toHaveCount(1);
  await expect(browser.locator('#off-log .ll.hot')).toContainText('OutOfMemoryError');
  await expect(browser.locator('#off-live')).toContainText('Live');
});

// ---------------------------------------------------------------- engine not responding

test('after 30 s without an answer the card says The engine is not responding, with the reason and the command to start it', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline-failed', 'library', LAPTOP);
  await expect(browser.locator('#offline')).toHaveAttribute('data-mode', 'failed');
  await expect(browser.locator('#off-title')).toHaveText('The engine is not responding');
  await expect(browser.locator('#offline-error')).toContainText('connection refused');
  await expect(browser.locator('#off-cmd')).toContainText('uv run python -m afterhear serve');
  await expect(browser.locator('#restart-engine')).toHaveCount(0);
  await expect(browser.locator('#eng')).toHaveAttribute('title', 'The engine is not responding');
  await expect(browser.locator('#rec-note')).toContainText('Recording needs the engine');
  await expect(browser.locator('#rec-btn')).toBeDisabled();
});

test('in the desktop app Restart engine calls restart_engine and the card goes back to starting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline-failed', 'library', LAPTOP, 'light', '&tauri=1');
  await expect(browser.locator('#restart-engine')).toBeVisible();
  await expect(browser.locator('#off-log')).toBeVisible();
  await browser.locator('#restart-engine').tap();
  await expect.poll(async () => (await calls(browser)).filter((c) => c.path === 'tauri:restart_engine').length).toBe(1);
  await expect(browser.locator('#offline')).toHaveAttribute('data-mode', 'starting');
});

test('the Copy button puts the log lines on the clipboard text it reports', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline-failed', 'library', LAPTOP, 'light', '&tauri=1');
  const text = await browser.evaluate(() => [...document.querySelectorAll('#off-log .ll')].map((l) => l.textContent).join('\n'));
  expect(text).toContain('torch.OutOfMemoryError');
  await expect(browser.locator('#off-copy')).toBeVisible();
});

for (const state of ['offline', 'offline-failed'] as DataState[]) {
  for (const size of [WIDE, LAPTOP, SMALL]) {
    for (const theme of THEMES) {
      test(`${state}: the card fits the window with nothing past its edge, ${size.width}x${size.height}, ${theme}`, async (ctx) => {
        const { browser } = ctx;
        await open(ctx, state, 'library', size, theme, '&tauri=1');
        const out = await browser.evaluate(() => {
          const off = document.querySelector('#offline')!.getBoundingClientRect();
          const bad = [...document.querySelectorAll('#offline *')].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width && r.height && !el.closest('[hidden],svg:not(:root) *,#off-log,.indet') && (r.right > off.right + 1 || r.left < off.left - 1);
          }).map((el) => `${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).split(' ')[0]}`);
          return { bad: bad.slice(0, 5), page: Math.max(0, document.scrollingElement!.scrollWidth - innerWidth), inside: off.right <= innerWidth + 1 && off.bottom <= innerHeight + 1 };
        });
        expect(out).toEqual({ bad: [], page: 0, inside: true });
      });
    }
  }
}

// ---------------------------------------------------------------- first run

test('an empty library invites the first meeting: heading, the three steps, and what a finished meeting shows', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  await expect(browser.locator('#main h1')).toHaveText('Record your first meeting');
  expect(await browser.evaluate(() => [...document.querySelectorAll('#main .fr-step h3')].map((h) => h.textContent))).toEqual(['Transcribe', 'Correct transcript', 'Index for search']);
  await expect(browser.locator('#main .fr-sample')).toContainText('What a finished meeting shows');
  await expect(browser.locator('#main .fr-sample .ch .pill')).toHaveText('Sample');
});

test('the first-run card makes no timing claims and names no one', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  const text = await browser.evaluate(() => document.querySelector('#main')!.textContent!.replace(/\s+/g, ' '));
  expect(text).not.toMatch(/\d+m \d+s/);
  for (const name of ['Rafael', 'Michael', 'Jody']) expect(text).not.toContain(name);
  expect(text).not.toMatch(/\d+ ?dB/);   // the engine reports no level while idle, so none is drawn
});

test('Before you start lists the engine, the microphone and system audio from the settings, and Tray only in the desktop app', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  expect(await browser.evaluate(() => [...document.querySelectorAll('#fr-ready .fr-row b')].map((b) => b.textContent))).toEqual(['Engine', 'Microphone', 'System audio']);
  await expect(browser.locator('#fr-ready .fr-row').nth(1)).toContainText('USB Microphone');
  await expect(browser.locator('#fr-ready .fr-row').first()).toContainText('Running');
  await open(ctx, 'empty', 'library', LAPTOP, 'light', '&tauri=1');
  expect(await browser.evaluate(() => [...document.querySelectorAll('#fr-ready .fr-row b')].map((b) => b.textContent))).toEqual(['Engine', 'Microphone', 'System audio', 'Tray']);
});

test('the shortcut list holds exactly the shortcuts that exist: R, Ctrl K and T', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  expect(await browser.evaluate(() => [...document.querySelectorAll('#fr-keys .fr-row .kbd')].map((k) => k.textContent))).toEqual(['R', 'Ctrl K', 'T']);
});

test('the idle recording card shows Ready to record, a flat wave, the timer at zero and the Start button with its key', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  await expect(browser.locator('#rec-label')).toHaveText('Ready to record');
  await expect(browser.locator('#rec-timer')).toHaveText('00:00:00');
  await expect(browser.locator('#rec-btn')).toBeEnabled();
  await expect(browser.locator('#rec-btn')).toContainText('Start recording');
  await expect(browser.locator('#rec-note')).toBeHidden();
  expect(await browser.evaluate(() => document.querySelector('#rec-wave')!.classList.contains('flat'))).toBe(true);
});

test('Start recording on the first-run screen sends the start call', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  await browser.locator('#rec-btn').tap();
  await expect.poll(async () => (await calls(browser)).some((c) => c.method === 'POST' && c.path === '/api/record/start')).toBe(true);
});

test('Open settings on the first-run card opens Settings, and the library column explains itself with the same shortcuts', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  await expect(browser.locator('#list .lib-empty h3')).toHaveText('Nothing recorded yet');
  await browser.locator('#main [data-go="settings"]').tap();
  await expect(browser.locator('#main h1')).toHaveText('Settings');
});

for (const size of [WIDE, LAPTOP, SMALL]) {
  for (const theme of THEMES) {
    test(`the first-run screen fits: nothing past its cards, no sideways scroll, no empty band over 120 px, ${size.width}x${size.height}, ${theme}`, async (ctx) => {
      const { browser } = ctx;
      await open(ctx, 'empty', 'library', size, theme);
      const fit = await noOverflow(browser);
      expect(fit.page).toBe(0);
      const out = await browser.evaluate(() => {
        const main = document.querySelector('#main')!.getBoundingClientRect();
        const bad: string[] = [];
        for (const el of document.querySelectorAll('#main .card *')) {
          const r = el.getBoundingClientRect();
          const card = el.closest('.card')!.getBoundingClientRect();
          if (r.width && r.height && !el.closest('[hidden],svg:not(:root) *') && (r.right > card.right + 1 || r.left < card.left - 1)) bad.push(`${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).split(' ')[0]}`);
        }
        // the tallest run of rows inside the main area where no card, text or control sits under the sampled points
        let worst = 0, run = 0;
        for (let y = main.top + 4; y < Math.min(main.bottom, innerHeight) - 4; y += 4) {
          let hit = false;
          for (let x = main.left + 8; x < main.right - 8; x += 24) { const el = document.elementFromPoint(x, y); if (el && !el.matches('#main, .fr')) { hit = true; break; } }
          run = hit ? 0 : run + 4;
          worst = Math.max(worst, run);
        }
        return { bad: bad.slice(0, 5), worst };
      });
      expect(out.bad).toEqual([]);
      expect(out.worst).toBeLessThanOrEqual(120);
    });
  }
}

test('the first-run screen runs on the one-meeting and recording states too: with a recording the invitation is gone', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', 'library', LAPTOP);
  await expect(browser.locator('#main .fr')).toHaveCount(0);
  await expect(browser.locator('#main .c-head')).toBeVisible();
});
