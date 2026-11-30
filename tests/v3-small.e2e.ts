import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { PHONE_CLEAN, phoneAudit } from './audit.ts';
import { THEMES, calls, contrast, open as openShared } from './shared.ts';
import type { Ctx, DataState, Theme } from './shared.ts';

// The small window: under 600 px the app collapses to the recording card plus the newest processing item, as in the approved
// compact screens. Phones and the small Tauri window are the same layout. Each page is audited: no sideways scroll, nothing past
// the window, no text past its card, every control at 44 by 44 px, every text at 12 px or more, in light and dark.
// Behaviours ported from the old phone.e2e.ts are marked "ported" in odd/tasks/ui-redesign-v3.md (U4 list).

const SIZES = [{ width: 400, height: 640 }, { width: 412, height: 892 }, { width: 360, height: 800 }];
type Size = { width: number; height: number };
const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const open = (ctx: Ctx, state: DataState, route: string, size: Size, theme: Theme = 'light', extra = '') => openShared(ctx, state, route, size, theme, `${uniq()}&clean=1&still=1${extra}`);
const onScreen = (browser: Browser, selector: string) => browser.evaluate((sel: string) => {
  const r = document.querySelector(sel)!.getBoundingClientRect();
  return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
}, selector);

// ---------------------------------------------------------------- the collapse

for (const size of SIZES) {
  test(`${size.width}x${size.height} shows only the recording card, the header and the footer: no rail, library or main card`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    for (const hidden of ['.rail', '.lib', '#main', '#playerband']) await expect(browser.locator(hidden)).toBeHidden();
    for (const shown of ['.cmp-head', '#rec', '#rec-btn', '#rec-timer', '.cmp-foot']) await expect(browser.locator(shown)).toBeVisible();
    await expect(browser.locator('.cmp-head')).toContainText('Afterhear');
    await expect(browser.locator('#cmp-eng')).toHaveText('Engine running');
    await expect(browser.locator('.cmp-foot')).toContainText('Audio and text stay on this machine');
  });
}

test('the collapse starts under 600 px and not at 600: 599 wide is compact, 800x600 keeps the full shell', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', { width: 599, height: 700 });
  await expect(browser.locator('.rail')).toBeHidden();
  await open(ctx, 'worst', 'library', { width: 600, height: 700 });
  await expect(browser.locator('.rail')).toBeVisible();
  await open(ctx, 'worst', 'library', { width: 800, height: 600 });
  await expect(browser.locator('.rail')).toBeVisible();
  await expect(browser.locator('#main')).toBeVisible();
  await expect(browser.locator('.cmp-head')).toBeHidden();
});

for (const route of ['library', 'search', 'ask', 'open', 'settings']) {
  test(`#/${route} in a small window shows the same compact view, never a page that has no room`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', route, SIZES[1]);
    await expect(browser.locator('#rec')).toBeVisible();
    await expect(browser.locator('#main')).toBeHidden();
    await expect(browser.locator('.rail')).toBeHidden();
  });
}

// ---------------------------------------------------------------- the newest processing item

test('the newest processing item sits under the card with its title, step and percent from the engine', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', SIZES[0]);
  await expect(browser.locator('#cmp-proc')).toBeVisible();
  await expect(browser.locator('#cmp-proc .cmp-h')).toContainText('Processing');
  await expect(browser.locator('#cmp-proc .cmp-item')).toHaveCount(1);   // the newest only, even when more are queued
  await expect(browser.locator('#cmp-proc .cmp-s')).toContainText('Transcribing');
  await expect(browser.locator('#cmp-proc .cmp-s')).toContainText('42%');
  await expect(browser.locator('#cmp-proc [role="progressbar"]')).toHaveAttribute('aria-valuenow', '42');
  expect((await browser.evaluate(() => document.querySelector('#cmp-proc .cmp-t')!.textContent!)).length).toBeGreaterThan(3);
});

test('nothing processing means no Processing section', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', SIZES[0]);
  await expect(browser.locator('#cmp-proc')).toBeHidden();
  await expect(browser.locator('#rec')).toBeVisible();
});

test('the cancel button on the item asks the engine to cancel that recording and is 44 px', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', SIZES[0]);
  const size = await browser.evaluate(() => { const r = document.querySelector('#cmp-proc [data-row-act="cancel"]')!.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
  expect(size[0]).toBeGreaterThanOrEqual(44);
  expect(size[1]).toBeGreaterThanOrEqual(44);
  await browser.locator('#cmp-proc [data-row-act="cancel"]').tap();
  await expect.poll(async () => (await calls(browser)).some((c) => c.method === 'POST' && /\/cancel$/.test(c.path))).toBe(true);
});

// ---------------------------------------------------------------- the recording card in a small window

for (const size of SIZES) {
  test(`Start recording stays on screen and is one big button, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    expect(await onScreen(browser, '#rec-btn')).toBe(true);
    const h = await browser.evaluate(() => document.querySelector('#rec-btn')!.getBoundingClientRect().height);
    expect(h).toBeGreaterThanOrEqual(44);
  });
}

for (const size of SIZES) {
  for (const state of ['recording', 'silent'] as DataState[]) {
    test(`Stop recording is on screen while ${state === 'silent' ? 'the silence warning is open' : 'recording'}, ${size.width}x${size.height}`, async (ctx) => {
      const { browser } = ctx;
      await open(ctx, state, 'library', size);
      await expect(browser.locator('#rec-btn-txt')).toHaveText('Stop recording');
      expect(await onScreen(browser, '#rec-btn')).toBe(true);
      expect(await onScreen(browser, '#rec-timer')).toBe(true);
      if (state === 'silent') await expect(browser.locator('#rec-warn')).toBeVisible();
    });
  }
}

test('one record button, one timer and one pair of source switches, with their accessible names', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', SIZES[1]);
  const seen = await browser.evaluate(() => {
    const shown = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].filter((e) => e.getBoundingClientRect().width > 0 && getComputedStyle(e).visibility !== 'hidden').map((e) => e.getAttribute('aria-label') || e.id);
    return { buttons: shown('#rec-btn'), timers: shown('#rec-timer'), switches: shown('#rec-mic, #rec-system') };
  });
  expect(seen).toEqual({ buttons: ['Start recording'], timers: ['Elapsed time'], switches: ['Record microphone', 'Record system audio'] });
});

test('the silence warning keeps Keep waiting and drops Choose another microphone, which opens a page a small window does not have', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'silent', 'library', SIZES[0]);
  await expect(browser.locator('#rec-warn')).toBeVisible();
  await expect(browser.locator('[data-silence="wait"]')).toBeVisible();
  await expect(browser.locator('[data-silence="settings"]')).toBeHidden();
  const h = await browser.evaluate(() => document.querySelector('[data-silence="wait"]')!.getBoundingClientRect().height);
  expect(h).toBeGreaterThanOrEqual(44);
  await browser.locator('[data-silence="wait"]').tap();
  await expect(browser.locator('#rec-warn')).toBeHidden();
});

// ---------------------------------------------------------------- engine states in a small window

test('engine not responding: the reason and Restart stay reachable in a small window', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline-failed', 'library', SIZES[0], 'light', '&tauri=1');
  await expect(browser.locator('#offline')).toBeVisible();
  await expect(browser.locator('#main')).toBeHidden();
  await browser.locator('#restart-engine').scrollIntoView();
  expect(await onScreen(browser, '#restart-engine')).toBe(true);
  await browser.locator('#offline-error').scrollIntoView();
  expect(await onScreen(browser, '#offline-error')).toBe(true);
  expect(await browser.evaluate(() => document.querySelector('#offline-error')!.textContent!.length)).toBeGreaterThan(10);
});

test('engine starting shows its card under the recording card in a small window', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'offline', 'library', SIZES[0]);
  await expect(browser.locator('#offline')).toHaveAttribute('data-mode', 'starting');
  const [rec, off] = await browser.evaluate(() => [document.querySelector('#rec')!.getBoundingClientRect().bottom, document.querySelector('#offline')!.getBoundingClientRect().top]);
  expect(off).toBeGreaterThanOrEqual(rec - 1);
});

// ---------------------------------------------------------------- the audit, every state, both themes

for (const size of SIZES) {
  for (const theme of THEMES) {
    for (const state of ['worst', 'recording', 'silent', 'empty', 'one', 'offline', 'offline-failed'] as DataState[]) {
      test(`${state} fits a ${size.width}x${size.height} window, ${theme}`, async (ctx) => {
        const { browser } = ctx;
        await open(ctx, state, 'library', size, theme, state.startsWith('offline') ? '&tauri=1' : '');
        expect(await phoneAudit(browser)).toEqual(PHONE_CLEAN);
      });
    }
  }
}

for (const theme of THEMES) {
  test(`the compact view reaches AA for its text and its controls, ${theme}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', SIZES[1], theme);
    for (const sel of ['.cmp-head b', '#cmp-eng', '#cmp-proc .cmp-h', '#cmp-proc .cmp-t', '#cmp-proc .cmp-s', '.cmp-foot', '#rec-label', '#rec-timer', '#rec-btn-txt', '.chan-head b']) {
      expect(await contrast(browser, sel, 'text'), `${theme} ${sel}`).toBeGreaterThanOrEqual(4.5);
    }
  });
}

// The engine pill and the disabled Start button are text on a tint, measured while the engine is down (depager check found 4.13 and 3.88).
for (const theme of THEMES) {
  for (const state of ['offline', 'offline-failed'] as DataState[]) {
    test(`${state}: the engine pill and the disabled Start button reach AA, ${theme}`, async (ctx) => {
      const { browser } = ctx;
      await open(ctx, state, 'library', SIZES[1], theme);
      for (const sel of ['#cmp-eng', '#rec-btn-txt', '#rec-btn .kbd', '#rec-note']) expect(await contrast(browser, sel, 'text'), `${theme} ${state} ${sel}`).toBeGreaterThanOrEqual(4.5);
    });
  }
}
