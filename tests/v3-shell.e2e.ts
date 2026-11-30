import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, THEMES, calls, clickNth, contrast, open } from './shared.ts';
import type { DataState } from './shared.ts';

// The v3 shell on fixture data (ui/dev/fixtures.js): icon rail, recorder card, library column. Meeting behaviour is in
// v3-meeting.e2e.ts. Every write the page attempts is logged in globalThis.__calls and refused.

const LAPTOP = DESKTOP[1];
const WIDE = DESKTOP[0];

for (const state of ['worst', 'empty', 'one', 'huge'] as DataState[]) {
  for (const size of [LAPTOP, WIDE]) {
    for (const theme of THEMES) {
      test(`library ${state}: the shell fills the window and nothing scrolls the page, ${size.width}x${size.height} ${theme}`, async (ctx) => {
        const { browser } = ctx;
        await open(ctx, state, 'library', size, theme);
        const g = await browser.evaluate(() => {
          const el = document.scrollingElement!;
          const box = (sel: string) => { const r = document.querySelector(sel)!.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width) }; };
          return { x: el.scrollWidth - innerWidth, y: el.scrollHeight - innerHeight, rec: box('#rec'), list: box('#list'), main: box('#main'), vw: innerWidth, vh: innerHeight };
        });
        expect(g.x).toBeLessThanOrEqual(0);
        expect(g.y).toBeLessThanOrEqual(0);
        expect(g.rec.w).toBeGreaterThan(200);
        expect(g.rec.r).toBeLessThanOrEqual(g.main.l + 1);   // recorder and library sit left of the main area
        expect(g.list.b).toBeLessThanOrEqual(g.vh);
        expect(g.main.r).toBeLessThanOrEqual(g.vw);
      });
    }
  }
}

test('the recorder card is idle: Ready to record, 00:00:00, one Start recording button and both sources on', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('#rec-label')).toHaveText('Ready to record');
  await expect(browser.locator('#rec-timer')).toHaveText('00:00:00');
  await expect(browser.locator('#rec-btn')).toContainText('Start recording');
  await expect(browser.locator('#rec-mic')).toHaveAttribute('aria-checked', 'true');
  await expect(browser.locator('#rec-system')).toHaveAttribute('aria-checked', 'true');
  await expect(browser.locator('#rec-warn')).toBeHidden();
  await expect(browser.locator('#rec-btn')).toHaveCount(1);
  await expect(browser.locator('#rec-timer')).toHaveCount(1);
});

test('the recorder card shows a recording in progress: Recording, the elapsed time, Stop, switches locked', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'recording', 'library', LAPTOP);
  await expect(browser.locator('#rec-label')).toHaveText('Recording');
  await expect(browser.locator('#rec-timer')).toHaveText('00:12:47');
  await expect(browser.locator('#rec-btn')).toContainText('Stop recording');
  await expect(browser.locator('#rec-mic')).toBeDisabled();
  await expect(browser.locator('#rec-system')).toBeDisabled();
  await expect(browser.locator('#db-mic')).toContainText('dB');
  await expect(browser.locator('#rec-warn')).toBeHidden();
});

test('a mic that stays silent shows the warning in the card, and Keep waiting dismisses it', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'silent', 'library', LAPTOP);
  await expect(browser.locator('#rec-warn')).toBeVisible();
  await expect(browser.locator('#warn-text')).toContainText('Silent since');
  await expect(browser.locator('#db-mic')).toHaveText('Silent');
  await expect(browser.locator('#rec-warn [data-silence="settings"]')).toBeVisible();
  await browser.locator('#rec-warn [data-silence="wait"]').tap();
  await expect(browser.locator('#rec-warn')).toBeHidden();
});

test('a start is a write: on fixture data it is logged and refused with a toast, and R reaches it only outside a dialog', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="delete"]').tap();
  await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
  await browser.keyboard.press('r');
  await browser.evaluate(() => new Promise((r) => setTimeout(r, 500)));
  expect((await calls(browser)).filter((c) => c.path === '/api/record/start')).toHaveLength(0);
  await expect(browser.locator('#toast')).toBeHidden();
  await browser.locator('#confirm .btn.ghost').tap();
  await expect(browser.locator('#confirm')).not.toHaveAttribute('open', '');
  expect((await calls(browser)).filter((c) => c.method === 'DELETE')).toHaveLength(0);   // Cancel deleted nothing
  await browser.keyboard.press('r');
  await expect(browser.locator('#toast')).toBeVisible();
  expect((await calls(browser)).filter((c) => c.path === '/api/record/start')).toHaveLength(1);
});

test('library worst: the list counts 200 recordings and groups them under their days', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('#library-count')).toHaveText('200 recordings');
  const days = await browser.evaluate(() => [...document.querySelectorAll('#list > li.day')].map((d) => d.textContent!.trim()));
  expect(days[0]).toBe('Today');
  expect(days.length).toBeGreaterThan(5);
  expect(new Set(days).size).toBe(days.length);
});

test('library worst: the failed row shows its reason and a Retry that stays inside the row', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('#list .err').first()).toContainText('CUDA out of memory');
  const g = await browser.evaluate(() => {
    const li = document.querySelector('#list .err')!.closest('li')!.getBoundingClientRect();
    const retry = document.querySelector('#list .err [data-retry]')!.getBoundingClientRect();
    return { inside: retry.left >= li.left && retry.right <= li.right + 0.5 && retry.bottom <= li.bottom + 0.5 };
  });
  expect(g.inside).toBe(true);
  await expect(browser.locator('#list .err [data-go="settings"]').first()).toBeVisible();
  await browser.locator('#list .err [data-retry]').first().tap();
  const sent = (await calls(browser)).filter((c) => c.method === 'POST' && c.path.endsWith('/process'));
  expect(sent).toHaveLength(1);
  await expect(browser.locator('#toast')).toBeVisible();   // the fixture refuses the write and says so
});

test('library worst: a processing row names its stage and progress, and a queued one says Queued', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const rows = await browser.evaluate(() => [...document.querySelectorAll('#list .row')].filter((r) => r.querySelector('.well.proc')).map((r) => ({
    step: r.querySelector('.step')!.textContent!.trim(),
    bar: (r.querySelector('.prog b') as HTMLElement).style.width,
  })));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual({ step: 'Transcribing · 42%', bar: '42%' });
  expect(rows[1]).toEqual({ step: 'Queued', bar: '0%' });
});

test('library worst: the filters keep processing, failed and open-items meetings', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const rows = () => browser.evaluate(() => document.querySelectorAll('#list .row').length);
  await browser.locator('#lib-filter [data-filter="processing"]').tap();
  expect(await rows()).toBe(2);
  await browser.locator('#lib-filter [data-filter="failed"]').tap();
  expect(await rows()).toBeGreaterThanOrEqual(2);
  expect(await browser.evaluate(() => [...document.querySelectorAll('#list .row')].every((r) => r.parentElement!.querySelector(':scope > .err')))).toBe(true);
  await browser.locator('#lib-filter [data-filter="open"]').tap();
  expect(await rows()).toBe(4);   // seven open items across four meetings
  await browser.locator('#lib-filter [data-filter="all"]').tap();
  expect(await rows()).toBe(200);
});

test('the Open items tab shows its count, and hides when an older engine answers 404 for /api/actions', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('#tab-open')).toBeVisible();
  await expect(browser.locator('#open-count')).toHaveText('7');
  await open(ctx, 'noactions', 'library', LAPTOP);
  await expect(browser.locator('#tab-open')).toBeHidden();
  await expect(browser.locator('#lib-filter [data-filter="all"]')).toBeVisible();
});

test('library empty: the column says one short thing and the centre carries the invitation', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'library', LAPTOP);
  await expect(browser.locator('#library-count')).toHaveText('0 recordings');
  await expect(browser.locator('#list .lib-empty h3')).toHaveText('Nothing recorded yet');
  await expect(browser.locator('#list .row')).toHaveCount(0);
  await expect(browser.locator('#main h1')).toHaveText('Record your first meeting');   // U4: the approved first-run screen replaced the one-line invitation
  await expect(browser.locator('#main')).not.toContainText('Nothing recorded yet');   // said once, in the column
  await expect(browser.locator('#open-count')).toBeHidden();
});

test('library one: a single recording opens by itself and a short meeting reads cleanly', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', 'library', LAPTOP);
  await expect(browser.locator('#library-count')).toHaveText('1 recording');
  await expect(browser.locator('#list .row')).toHaveCount(1);
  await expect(browser.locator('#title')).toHaveValue('Daily corta');
  const text = await browser.evaluate(() => document.body.innerText);
  expect(text).not.toMatch(/undefined|NaN|\[object/);
});

test('library huge: 2,000 recordings render, the list scrolls inside its card and the last row clears the card edge', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'huge', 'library', LAPTOP);
  await expect(browser.locator('#list .row')).toHaveCount(2000);
  const m = await browser.evaluate(() => {
    const list = document.querySelector<HTMLElement>('#list')!;
    const title = document.querySelector('#library-count')!.getBoundingClientRect();
    list.scrollTop = list.scrollHeight;
    const titleAfter = document.querySelector('#library-count')!.getBoundingClientRect();
    const last = [...document.querySelectorAll('#list .row')].pop()!.getBoundingClientRect();
    const card = list.getBoundingClientRect();
    return { scrolls: list.scrollHeight > list.clientHeight, pinned: titleAfter.top === title.top, gap: Math.round(card.bottom - last.bottom), page: document.scrollingElement!.scrollHeight - innerHeight };
  });
  expect(m.scrolls).toBe(true);
  expect(m.pinned).toBe(true);
  expect(m.gap).toBeGreaterThanOrEqual(8);
  expect(m.page).toBeLessThanOrEqual(0);
});

test('library worst: no row sticks out of the column, whatever the title (Japanese, a branch name, 125 characters)', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const out = await browser.evaluate(() => {
    const col = document.querySelector('#list')!.getBoundingClientRect();
    return [...document.querySelectorAll('#list .row, #list .err')].filter((el) => { const r = el.getBoundingClientRect(); return r.right > col.right + 0.5 || r.left < col.left - 0.5; }).length;
  });
  expect(out).toBe(0);
  const titles = await browser.evaluate(() => [...document.querySelectorAll('#list .rt')].map((t) => t.textContent!));
  expect(titles.some((t) => /[ぁ-んァ-ン一-龯]/.test(t))).toBe(true);
  expect(titles.some((t) => /feature\/PEN-\d+/.test(t))).toBe(true);
  const clipped = await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('#list .rt')].every((t) => t.scrollWidth <= t.clientWidth + 1 || getComputedStyle(t).textOverflow === 'ellipsis'));
  expect(clipped).toBe(true);
});

test('library worst: a click on a row opens that meeting in the main area and marks it current', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await clickNth(browser, '#list .row', 3);
  await expect.poll(() => browser.evaluate(() => document.querySelectorAll('#list .row')[3].getAttribute('aria-current'))).toBe('true');
  await expect(browser.locator('#list .row[aria-current="true"]')).toHaveCount(1);
  await expect.poll(() => browser.evaluate(() => (document.querySelector('#title') as HTMLTextAreaElement | null)?.value === document.querySelectorAll('#list .row')[3].getAttribute('title'))).toBe(true);
});

test('light theme: the recorder labels, the library rows and the filter tabs read at 4.5:1 or better', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP, 'light');
  for (const sel of ['#list .rt', '#list .rm', '#list .day span', '#library-count', '#lib-filter [aria-pressed="false"]', '#list .err p']) {
    expect(await contrast(browser, sel, 'text'), sel).toBeGreaterThanOrEqual(4.5);
  }
});

for (const theme of THEMES) {
  test(`a toast reads at 4.5:1 and a focused control shows a 3:1 ring, ${theme}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', LAPTOP, theme);
    await browser.keyboard.press('r');                       // the fixture refuses the start with an error toast
    await expect(browser.locator('#toast')).toBeVisible();
    expect(await contrast(browser, '#toast', 'text')).toBeGreaterThanOrEqual(4.5);
    for (const sel of ['#rec-mic', '#pl-rate', '.c-head .btn.primary']) {
      await browser.evaluate((s: string) => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' })); (document.querySelector(s) as HTMLElement).focus(); return true; }, sel);
      const ring = await browser.evaluate((s: string) => { const o = getComputedStyle(document.querySelector(s)!); return { style: o.outlineStyle, width: parseFloat(o.outlineWidth) }; }, sel);
      expect(ring.style, sel).not.toBe('none');
      expect(ring.width, sel).toBeGreaterThanOrEqual(2);
      expect(await contrast(browser, sel, 'ring'), sel).toBeGreaterThanOrEqual(3);
    }
  });
}

test('fixture pages read nothing from the real engine: the only API URL asked for is a fixture meeting\'s audio', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const urls = await browser.evaluate(() => performance.getEntriesByType('resource').map((r) => r.name).filter((n) => n.includes('/api/')));
  expect(urls.filter((n) => !n.endsWith('/audio'))).toEqual([]);
});

test('without ?data= no fixture code is fetched', async ({ app, browser }) => {
  await browser.route('**/api/**', async (route) => {
    const url = route.request.url;
    if (url.endsWith('/api/state')) await route.fulfill({ json: { recording: { recording: false, levels: {} }, jobs: [] } });
    else if (url.endsWith('/api/recordings')) await route.fulfill({ json: [] });
    else await route.fulfill({ status: 404, json: { detail: 'not here' } });
  });
  await app.open('/#/library');
  await expect(browser.locator('#list')).toContainText('Nothing recorded yet');
  await expect(browser.locator('#list .row')).toHaveCount(0);
  const seen = await browser.evaluate(() => performance.getEntriesByType('resource').map((r) => r.name));
  expect(seen.filter((n) => n.includes('fixtures'))).toEqual([]);
});

// U4 regression: a new class named `.rd` once collapsed the duration column of every list row and pushed the pill out of the card.
for (const size of [DESKTOP[0], DESKTOP[1]]) {
  test(`every list row keeps its duration or pill inside the row, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    const out = await browser.evaluate(() => [...document.querySelectorAll('#list .row')].slice(0, 12).filter((row) => {
      const r = row.getBoundingClientRect();
      const list = document.querySelector('#list')!.getBoundingClientRect();
      return [...row.querySelectorAll('.rd, .rd *')].some((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && (b.right > r.right + 1 || b.right > list.right); }) || !row.querySelector('.rd')!.getBoundingClientRect().width;
    }).map((row) => row.querySelector('.rt')!.textContent));
    expect(out).toEqual([]);
  });
}
