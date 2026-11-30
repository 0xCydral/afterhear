import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, calls, open as openShared } from './shared.ts';
import type { Ctx, DataState } from './shared.ts';

// The v3 dialogs and panels on fixture data: the delete confirmation, the trim panel, Open items, and the focus rules every dialog
// shares. Writes are logged in globalThis.__calls; fixtures answer PATCH /api/recordings/{rid} and refuse the rest with a 405.

const LAPTOP = DESKTOP[1];
const WIDE = DESKTOP[0];

// ui/app.js keeps its state in a top-level const; page code run through browser.evaluate reaches it by name.
declare const S: { openItems: { rid: string }[]; selected: string };

type Size = { width: number; height: number };
const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
/** A page load of its own (a hash-only change would not reload) with stored searches and answers cleared. */
const open = (ctx: Ctx, state: DataState, route: string, size: Size) => openShared(ctx, state, route, size, 'light', `${uniq()}&clean=1`);

const centreOffset = (browser: Browser, selector: string) =>
  browser.evaluate((sel: string) => {
    const r = document.querySelector(sel)!.getBoundingClientRect();
    return { x: Math.abs(r.left + r.width / 2 - innerWidth / 2), y: Math.abs(r.top + r.height / 2 - innerHeight / 2) };
  }, selector);

const patches = async (browser: Browser) => (await calls(browser)).filter((c) => c.method === 'PATCH');

// ---------------------------------------------------------------- delete

for (const size of [LAPTOP, WIDE]) {
  test(`Delete opens a centred dialog that names the meeting and what goes with it, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    const name = await browser.evaluate(() => (document.querySelector('#title') as HTMLTextAreaElement).value);
    await browser.locator('.c-head [data-act="delete"]').tap();
    await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
    await expect(browser.locator('#confirm-title')).toHaveText('Delete this meeting?');
    await expect(browser.locator('#confirm')).toContainText(name);
    const parts = await browser.evaluate(() => [...document.querySelectorAll('#confirm .gone li b')].map((b) => b.textContent));
    expect(parts).toEqual(['Audio', 'Transcript', 'Notes', 'Search index']);
    const off = await centreOffset(browser, '#confirm');
    expect(off.x).toBeLessThanOrEqual(4);
    expect(off.y).toBeLessThanOrEqual(6);
  });
}

test('the dialog says the meeting moves to the trash folder, and counts the open items that leave Open items', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const n = await browser.evaluate(() => (S.openItems as { rid: string }[]).filter((x) => x.rid === S.selected).length);
  expect(n).toBeGreaterThan(0);
  await browser.locator('.c-head [data-act="delete"]').tap();
  await expect(browser.locator('#confirm .dnote')).toContainText(`${n} action ${n === 1 ? 'item is' : 'items are'} still open and will leave Open items`);
  await expect(browser.locator('#confirm')).toContainText('trash folder');
  expect(await browser.evaluate(() => document.querySelector('#confirm')!.textContent)).not.toContain('can\'t be undone');   // the engine keeps it in the trash
});

test('Cancel has focus first and sends nothing; the destructive button is red', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="delete"]').tap();
  await expect(browser.locator('#confirm .btn.ghost')).toBeFocused();
  // read through a canvas, so oklch() arrives as sRGB
  const [r, g, b] = await browser.evaluate(() => {
    const cx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
    cx.fillStyle = getComputedStyle(document.querySelector('#confirm-ok')!).backgroundColor;
    cx.fillRect(0, 0, 1, 1);
    return [...cx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  });
  expect(r).toBeGreaterThan(g + 60);
  expect(r).toBeGreaterThan(b + 60);
  await browser.locator('#confirm .btn.ghost').tap();
  await expect(browser.locator('#confirm')).not.toHaveAttribute('open', '');
  expect((await calls(browser)).filter((c) => c.method === 'DELETE')).toHaveLength(0);
});

test('Esc closes the delete dialog, sends nothing and returns focus to the button that opened it', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.evaluate(() => (document.querySelector('.c-head [data-act="delete"]') as HTMLElement).focus());
  await browser.keyboard.press('Enter');
  await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
  await browser.keyboard.press('Escape');
  await expect(browser.locator('#confirm')).not.toHaveAttribute('open', '');
  expect(await browser.evaluate(() => (document.activeElement as HTMLElement).getAttribute('data-act'))).toBe('delete');
  expect((await calls(browser)).filter((c) => c.method === 'DELETE')).toHaveLength(0);
});

test('confirming sends exactly one DELETE for that meeting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const id = await browser.evaluate(() => S.selected);
  await browser.locator('.c-head [data-act="delete"]').tap();
  await browser.locator('#confirm-ok').tap();
  await expect(browser.locator('#confirm')).not.toHaveAttribute('open', '');
  const sent = (await calls(browser)).filter((c) => c.method === 'DELETE');
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toBe(`/api/recordings/${id}`);
});

// ---------------------------------------------------------------- trim

test('Trim opens the panel with an end handle, an In field fixed at 0:00 and a Trim button', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('.c-head .trim')).toHaveCount(0);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await expect(browser.locator('.c-head .trim')).toBeVisible();
  await expect(browser.locator('.trim .hd[role="slider"]')).toHaveAttribute('aria-label', 'End');
  await expect(browser.locator('#trim-in')).toHaveValue('0:00');
  await expect(browser.locator('#trim-in')).toBeDisabled();
  await expect(browser.locator('#trim-go')).toBeEnabled();
  await expect(browser.locator('.trim .tr-sum .txt b')).toContainText('discard the rest');
});

test('trim sends the chosen end and says what the cut removes', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await browser.locator('#trim-out').fill('0:30');
  await expect(browser.locator('.trim .tr-sum .txt b')).toHaveText('Keep first 0:30, discard the rest');
  await expect(browser.locator('.trim .tr-sum .txt span')).toContainText('trash folder');
  await expect(browser.locator('.trim .tr-sum .txt span')).toContainText('including');
  await expect(browser.locator('.trim .hd[role="slider"]')).toHaveAttribute('aria-valuenow', '30');
  await browser.locator('#trim-go').tap();
  const sent = (await calls(browser)).filter((c) => c.path.endsWith('/trim'));
  expect(sent).toHaveLength(1);
  expect(sent[0].method).toBe('POST');
  expect(sent[0].body).toEqual({ end_s: 30 });
  await expect(browser.locator('#toast')).toBeVisible();   // fixtures refuse the write; the panel stays open for another try
  await expect(browser.locator('.c-head .trim')).toBeVisible();
});

test('an end outside the recording disables Trim, and text that is not a time is put back', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await browser.locator('#trim-out').fill('0:45');
  await browser.locator('#trim-out').press('Enter');
  await browser.locator('#trim-out').fill('99:59:59');
  await expect(browser.locator('#trim-go')).toBeDisabled();
  await expect(browser.locator('.trim .tr-sum .txt')).toContainText('inside the recording');
  await browser.locator('#trim-out').fill('abc');
  await browser.locator('#trim-out').press('Enter');
  await expect(browser.locator('#trim-out')).toHaveValue('0:45');
  await expect(browser.locator('#trim-go')).toBeEnabled();
  expect((await calls(browser)).filter((c) => c.path.endsWith('/trim'))).toHaveLength(0);
});

test('the end handle moves with the arrow keys, ten seconds with Shift', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await browser.locator('#trim-out').fill('10:00');
  const handle = browser.locator('.trim .hd[role="slider"]');
  await expect(handle).toHaveAttribute('aria-valuenow', '600');
  await handle.press('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', '599');
  await handle.press('Shift+ArrowRight');
  await expect(handle).toHaveAttribute('aria-valuenow', '609');
  await expect(browser.locator('#trim-out')).toHaveValue('10:09');
});

test('Cancel and Esc close the panel, send nothing and give focus back to Trim', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await browser.locator('#trim-cancel').tap();
  await expect(browser.locator('.c-head .trim')).toHaveCount(0);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await browser.locator('#trim-out').press('Escape');
  await expect(browser.locator('.c-head .trim')).toHaveCount(0);
  expect(await browser.evaluate(() => (document.activeElement as HTMLElement).getAttribute('data-act'))).toBe('trim');
  expect((await calls(browser)).filter((c) => c.path.endsWith('/trim'))).toHaveLength(0);
});

test('the T key opens the trim panel outside a field', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.keyboard.press('t');
  await expect(browser.locator('.c-head .trim')).toBeVisible();
});

// ---------------------------------------------------------------- open items

test('open items at 2560x1440: no meeting card is taller than its items plus 48 px', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'open', WIDE);
  const slack = await browser.evaluate(() => [...document.querySelectorAll('.s-open .og')].map((og) => {
    const rows = og.querySelectorAll('.oi-r');
    return Math.round(og.getBoundingClientRect().bottom - rows[rows.length - 1].getBoundingClientRect().bottom);
  }));
  expect(slack.length).toBe(4);
  expect(Math.max(...slack)).toBeLessThanOrEqual(48);
});

test('open items lists only the not-done items, grouped by meeting, with no invented owners or due dates', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'open', LAPTOP);
  await expect(browser.locator('.s-open h1')).toHaveText('Open items');
  await expect(browser.locator('.s-open .oh p')).toContainText('7 action items in 4 meetings');
  expect(await browser.evaluate(() => document.querySelectorAll('.s-open .og').length)).toBe(4);
  expect(await browser.evaluate(() => document.querySelectorAll('.s-open .oi-r').length)).toBe(7);
  expect(await browser.evaluate(() => [...document.querySelectorAll('.s-open .oi-r .ck')].every((c) => c.getAttribute('aria-checked') === 'false'))).toBe(true);
  expect(await browser.evaluate(() => document.querySelectorAll('.s-open .ow, .s-open .dc').length)).toBe(0);
  expect(await browser.evaluate(() => document.querySelector('.s-open')!.textContent)).not.toMatch(/Rafael|Michael|Jody/);
  await expect(browser.locator('#lib-filter [data-filter="open"]')).toHaveAttribute('aria-pressed', 'true');
  expect(await browser.evaluate(() => document.querySelectorAll('#list .row').length)).toBe(4);
});

test('a checkbox sends actionsDone from the current marks and the row leaves the list', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'open', LAPTOP);
  const first = await browser.evaluate(() => ({ rid: (document.querySelector('.s-open .og') as HTMLElement).dataset.rid, text: document.querySelector('.s-open .oi-r p')!.textContent }));
  await browser.evaluate(() => (document.querySelector('.s-open .oi-r .ck') as HTMLElement).click());
  await expect.poll(() => browser.evaluate(() => document.querySelectorAll('.s-open .oi-r').length)).toBe(6);
  const sent = await patches(browser);
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toBe(`/api/recordings/${first.rid}`);
  expect(sent[0].body).toEqual({ actionsDone: [0, 1] });   // the first meeting already had item 1 marked done; the send keeps it
  expect(await browser.evaluate((rid: string) => document.querySelector(`.s-open .og[data-rid="${rid}"]`) === null, first.rid!)).toBe(true);   // its only open item went, so its group did
  await expect(browser.locator('#open-count')).toHaveText('6');
  await expect(browser.locator('.s-open .oh p')).toContainText('6 action items in 3 meetings');   // that meeting had one open item, so its group goes
});

test('marking every item of a meeting removes its group, and each send keeps the marks already made', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'open', LAPTOP);
  const rid = await browser.evaluate(() => (document.querySelectorAll('.s-open .og')[1] as HTMLElement).dataset.rid);
  for (let i = 0; i < 2; i++) await browser.evaluate(() => ((document.querySelectorAll('.s-open .og')[1] as HTMLElement).querySelector('.oi-r .ck') as HTMLElement).click());
  await expect.poll(() => browser.evaluate(() => document.querySelectorAll('.s-open .og').length)).toBe(3);
  await expect(browser.locator('#open-count')).toHaveText('5');
  await expect.poll(async () => (await patches(browser)).length).toBe(2);
  const sent = (await patches(browser)).filter((c) => c.path.endsWith(rid!));
  expect(sent.map((c) => c.body)).toEqual([{ actionsDone: [0] }, { actionsDone: [0, 1] }]);
});

test('the timestamp chip, the title and Open meeting each open the meeting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'open', LAPTOP);
  const chip = await browser.evaluate(() => document.querySelector('.s-open .oi-r .ts')!.textContent);
  await browser.evaluate(() => (document.querySelector('.s-open .oi-r .ts') as HTMLElement).click());
  await expect(browser.locator('#pl-pos')).toHaveText(chip!);
  expect(await browser.evaluate(() => location.hash)).toContain('#/r/');
  await open(ctx, 'worst', 'open', LAPTOP);
  await browser.evaluate(() => (document.querySelector('.s-open .og [data-open-meeting]') as HTMLElement).click());
  await expect(browser.locator('.c-head #title')).toBeVisible();
});

test('nothing open says so; an older engine without the list falls back to the library', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'open', LAPTOP);
  await expect(browser.locator('.s-open')).toContainText('Nothing open');
  await open(ctx, 'noactions', 'open', LAPTOP);
  await expect(browser.locator('#tab-open')).toBeHidden();
  await expect(browser.locator('.c-head')).toBeVisible();
});

test('the library column filter switches between the Open items page and the meeting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('#lib-filter [data-filter="open"]').tap();
  await expect(browser.locator('.s-open')).toBeVisible();
  expect(await browser.evaluate(() => location.hash)).toBe('#/open');
  await browser.locator('#lib-filter [data-filter="all"]').tap();
  await expect(browser.locator('.s-open')).toHaveCount(0);
  await expect(browser.locator('.c-head')).toBeVisible();
});

// ---------------------------------------------------------------- every dialog holds focus

/** Presses Tab (and Shift+Tab) past the last control many times: focus must never leave the dialog. */
async function focusStaysIn(browser: Browser, dialog: string) {
  for (let i = 0; i < 9; i++) {
    await browser.keyboard.press('Tab');
    expect(await browser.evaluate((sel: string) => document.querySelector(sel)!.contains(document.activeElement), dialog)).toBe(true);
  }
  for (let i = 0; i < 4; i++) {
    await browser.keyboard.press('Shift+Tab');
    expect(await browser.evaluate((sel: string) => document.querySelector(sel)!.contains(document.activeElement), dialog)).toBe(true);
  }
}

test('dialogs trap focus: delete, the palette and the speaker names', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="delete"]').tap();
  await focusStaysIn(browser, '#confirm');
  await browser.keyboard.press('Escape');
  await browser.keyboard.press('Control+k');
  await expect(browser.locator('#pal')).toHaveAttribute('open', '');
  await focusStaysIn(browser, '#pal');
  await browser.keyboard.press('Escape');
  await browser.locator('.c-tr [data-names]').tap();
  await expect(browser.locator('#names')).toHaveAttribute('open', '');
  await focusStaysIn(browser, '#names');
});

test('a dialog dims and blurs what is behind it, in the same way for all of them', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const read = (sel: string) => browser.evaluate((s: string) => { const c = getComputedStyle(document.querySelector(s)!, '::backdrop'); return `${c.backdropFilter}|${c.backgroundColor}`; }, sel);
  await browser.locator('.c-head [data-act="delete"]').tap();
  const del = await read('#confirm');
  await browser.keyboard.press('Escape');
  await browser.keyboard.press('Control+k');
  const pal = await read('#pal');
  expect(del).toContain('blur');
  expect(pal).toBe(del);
});
