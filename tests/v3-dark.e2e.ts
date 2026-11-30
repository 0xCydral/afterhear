import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, contrast, open as openShared } from './shared.ts';
import type { Ctx, DataState } from './shared.ts';

// Dark theme: every screen and every overlay is drawn from the same tokens, as dark as the light one is light, and its text clears
// AA (4.5:1; large text 3:1). `depager check` reads a page only at load, so the overlays (palette, delete dialog, toast, trim panel,
// silence warning, a failed row, the names dialog) are opened here and measured in place.

const [WIDE, LAPTOP] = DESKTOP;
type Size = { width: number; height: number };
const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const open = (ctx: Ctx, state: DataState, route: string, size: Size, extra = '') => openShared(ctx, state, route, size, 'dark', `${uniq()}&clean=1&still=1${extra}`);

/** Big opaque light surfaces in a dark page: an element wider than 60 px and taller than 24 px whose own background is lighter than mid grey. */
const lightHoles = (browser: Browser) => browser.evaluate(() => {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true })!;
  const out: string[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 24 || el.closest('[hidden],svg:not(:root) *,dialog:not([open])')) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden') continue;
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = cs.backgroundColor; cx.fillRect(0, 0, 1, 1);
    const [R, G, B, A] = cx.getImageData(0, 0, 1, 1).data;
    if (A < 200) continue;
    const l = (0.2126 * R + 0.7152 * G + 0.0722 * B) / 255;
    if (l > 0.55 && !el.matches('.warnb, .btn.warnb')) out.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} ${cs.backgroundColor}`);
  }
  return out.slice(0, 8);
});

const AA = (browser: Browser, selectors: string[], min = 4.5) => (async () => {
  for (const sel of selectors) {
    expect(await browser.evaluate((q: string) => !!document.querySelector(q), sel), `${sel} is on the page`).toBe(true);
    expect(await contrast(browser, sel, 'text'), `dark ${sel}`).toBeGreaterThanOrEqual(min);
  }
})();

const SHELL = ['#rec-label', '#rec-timer', '.chan-head b', '#rec-btn-txt', '.lib-h h2', '.rt', '.rm', '.day span', '.seg button[aria-pressed="true"]', '.seg button[aria-pressed="false"]'];

// ---------------------------------------------------------------- the screens

for (const size of [WIDE, LAPTOP]) {
  test(`the meeting view is dark and clears AA, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    expect(await lightHoles(browser)).toEqual([]);
    await AA(browser, [...SHELL, '.c-head .title', '.h-meta .m', '.ch h2', '.li p', '.li .sub', '.tl p', '.tl .who', '.ts', '.pill', '.btn:not(.primary):not(.danger)']);
    const ground = await browser.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(Number(ground.match(/\d+/)![0])).toBeLessThan(70);
  });
}

test('Search is dark and clears AA, with the highlighted passage', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search/migration', LAPTOP);
  await expect(browser.locator('#main mark').first()).toBeVisible();
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, [...SHELL, '.searchbar input', '.sum', '.mrow .rt', '.mrow .rm', '.tl p', '#main mark']);
});

test('Ask is dark and clears AA, with an answer, its citations and its sources', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  await browser.locator('#q').fill('When is the migration?');
  await browser.keyboard.press('Enter');
  await expect(browser.locator('.aa-body')).toBeVisible();
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, [...SHELL, '#main h1', '.aa-body', '.src-title', '.quote', '.cite']);
});

test('Open items is dark and clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'open', LAPTOP);
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, [...SHELL, '#main h1', '.oh-t p', '.og-title', '.og-m', '.oi-r p', '.pill.tint', '.ts']);
});

test('Settings is dark and clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', 'settings', LAPTOP);
  await expect(browser.locator('#set-llm')).toBeVisible();
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, ['#rec-label', '#main h1', '.sc-h h2', '.sc-h p', '.srow label', '.srow .hint', '.seg button[aria-pressed="true"]', '.seg button[aria-pressed="false"]', '#engine-card .pill', '#store-card .big', '#s-user', '#s-url']);
});

test('the first-run screen is dark and clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, ['#rec-label', '#main h1', '.fr-step h3', '.fr-step p', '.fr-sample h2', '#fr-ready .fr-row b', '#fr-keys .fr-row', '.lib-empty h3', '.lib-empty p']);
});

for (const state of ['offline', 'offline-failed'] as DataState[]) {
  test(`${state} card is dark and clears AA`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, state, 'library', LAPTOP, '&tauri=1');
    expect(await lightHoles(browser)).toEqual([]);
    await AA(browser, ['#off-title', '#off-log .ll', '#rec-note']);
  });
}

// ---------------------------------------------------------------- the overlays

test('the command palette is dark and clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.keyboard.press('Control+k');
  await expect(browser.locator('#pal')).toHaveAttribute('open', '');
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, ['#pal-q', '.pg', '.pr .pt', '.pr.sel .pt', '.pm', '.pal-f']);
});

test('the delete dialog is dark and clears AA, the red button too', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="delete"]').tap();
  await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, ['#confirm-title', '.dn', '.dl', '.gone b', '.gone .dv', '.dnote', '#confirm-ok', '.dlg-f .hint']);
});

test('the remove-key dialog in Settings is dark and clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', 'settings', LAPTOP, '&key=stored');
  await browser.locator('#key-remove').tap();
  await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
  await AA(browser, ['#confirm-title', '.dl', '#confirm-ok']);
});

test('the names dialog is dark and clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('[data-names]').tap();
  await expect(browser.locator('#names')).toHaveAttribute('open', '');
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, ['#names-h', '#names .dlg-h p', '.vt', '.vs q']);
});

test('toasts are dark and clear AA, the error one too', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.evaluate(() => { (globalThis as unknown as { toast: (t: string, e?: boolean) => void }).toast('Settings saved'); return true; });
  await expect(browser.locator('#toast')).toBeVisible();
  await AA(browser, ['#toast']);
  await browser.evaluate(() => { (globalThis as unknown as { toast: (t: string, e?: boolean) => void }).toast('Could not save the setting', true); return true; });
  await AA(browser, ['#toast']);
});

test('the trim panel is dark and clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await expect(browser.locator('.c-head .trim')).toBeVisible();
  expect(await lightHoles(browser)).toEqual([]);
  await AA(browser, ['.tr-h b', '.tr-h span', '.tr-sum .txt b', '.tr-sum .txt span', '.tr-ruler span', '.flds label']);
});

test('the silence warning on the recording card clears AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'silent', 'library', LAPTOP);
  await expect(browser.locator('#rec-warn')).toBeVisible();
  await AA(browser, ['.silence b', '.silence p', '.btn.warnb', '.lnk', '#db-mic']);
});

test('a failed row and its reason are dark and clear AA', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('#list .err').first()).toBeVisible();
  await AA(browser, ['#list .err p', '#list .err .link', '#list .err .btn', '#list .pill.warn']);
});

// ---------------------------------------------------------------- tokens, not copies

test('light and dark use the same markup: only the tokens change', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', 'library', LAPTOP);
  const dark = await browser.evaluate(() => ({ surface: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(), text: getComputedStyle(document.documentElement).getPropertyValue('--color-text').trim(), scheme: getComputedStyle(document.documentElement).colorScheme }));
  expect(dark.surface).not.toBe('');
  await openShared(ctx, 'one', 'library', LAPTOP, 'light', `${uniq()}&clean=1&still=1`);
  const light = await browser.evaluate(() => ({ surface: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(), text: getComputedStyle(document.documentElement).getPropertyValue('--color-text').trim(), scheme: getComputedStyle(document.documentElement).colorScheme }));
  expect(light.surface).not.toBe(dark.surface);
  expect(light.text).not.toBe(dark.text);
  expect(dark.scheme).toContain('dark');
  expect(light.scheme).toBe('light');
});
