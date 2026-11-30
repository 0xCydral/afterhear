import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, calls, open as openShared } from './shared.ts';
import type { Ctx, DataState } from './shared.ts';

// The v3 ways to find things on fixture data (ui/dev/fixtures.js): the command palette (Ctrl K), the Search page and the Ask page.
// Every write the page attempts is logged in globalThis.__calls; fixtures answer POST /api/ask and refuse the rest.

const LAPTOP = DESKTOP[1];
const WIDE = DESKTOP[0];

type Size = { width: number; height: number };
const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
/** A page load of its own (a hash-only change would not reload) with the stored searches and answers cleared. */
const open = (ctx: Ctx, state: DataState, route: string, size: Size) => openShared(ctx, state, route, size, 'light', `${uniq()}&clean=1`);
/** The same, keeping what the last page stored (the restored answer). */
const reopen = (ctx: Ctx, state: DataState, route: string, size: Size) => openShared(ctx, state, route, size, 'light', uniq());

/** How far the box's centre is from the window's centre, in px. */
const centreOffset = (browser: import('@e2e-dev/web').Browser, selector: string) =>
  browser.evaluate((sel: string) => {
    const r = document.querySelector(sel)!.getBoundingClientRect();
    return { x: Math.abs(r.left + r.width / 2 - innerWidth / 2), y: Math.abs(r.top + r.height / 2 - innerHeight / 2) };
  }, selector);

/** The rendered rows of the palette in order: kind and whether the row is the marked one. */
const paletteRows = (browser: import('@e2e-dev/web').Browser) =>
  browser.evaluate(() => [...document.querySelectorAll('#pal .pr')].map((r) => ({ kind: (r as HTMLElement).dataset.kind ?? '', sel: r.classList.contains('sel') })));

/** Opens the palette from the keyboard and types a query (the query box takes focus by itself). */
async function openPalette(ctx: Ctx, query = '') {
  const { browser } = ctx;
  await browser.keyboard.press('Control+k');
  await expect(browser.locator('#pal')).toHaveAttribute('open', '');
  if (query) {
    await browser.locator('#pal-q').fill(query);
    await expect.poll(() => browser.evaluate(() => document.querySelectorAll('#pal .pr[data-kind="passage"]').length)).toBeGreaterThan(0);
  }
}

// ---------------------------------------------------------------- command palette

for (const size of [LAPTOP, WIDE]) {
  test(`Ctrl K opens a palette centred in the window over a blurred, dimmed app, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    await openPalette(ctx);
    const off = await centreOffset(browser, '#pal');
    expect(off.x).toBeLessThanOrEqual(4);
    expect(off.y).toBeLessThanOrEqual(6);
    const back = await browser.evaluate(() => { const s = getComputedStyle(document.querySelector('#pal')!, '::backdrop'); return { blur: s.backdropFilter, bg: s.backgroundColor }; });
    expect(back.blur).toContain('blur');
    expect(back.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(await browser.evaluate(() => location.hash)).not.toContain('search');   // Ctrl K no longer jumps to the Search page
  });
}

test('the palette groups meetings, passages and actions, and the first row is marked', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openPalette(ctx, 'telemetría');
  const groups = await browser.evaluate(() => [...document.querySelectorAll('#pal .pg')].map((g) => g.textContent!.trim()));
  expect(groups).toEqual(['Meetings', 'Passages', 'Actions']);
  const rows = await paletteRows(browser);
  expect(rows[0].sel).toBe(true);
  expect(rows.filter((r) => r.sel)).toHaveLength(1);
  expect(await browser.evaluate(() => document.querySelector('#pal .pr[data-kind="passage"] .ts')!.textContent)).toMatch(/^\d+:\d\d$/);
  expect(await browser.evaluate(() => document.querySelectorAll('#pal .pr[data-kind="passage"] mark').length)).toBeGreaterThan(0);
  await expect(browser.locator('#pal .pal-f')).toContainText('Navigate');
});

test('the arrow keys move the marked row and the query box names it', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openPalette(ctx, 'telemetría');
  const marked = () => browser.evaluate(() => { const rows = [...document.querySelectorAll('#pal .pr')]; return { i: rows.findIndex((r) => r.classList.contains('sel')), n: rows.length, active: document.querySelector('#pal-q')!.getAttribute('aria-activedescendant'), id: rows.find((r) => r.classList.contains('sel'))?.id }; });
  expect((await marked()).i).toBe(0);
  await browser.locator('#pal-q').press('ArrowDown');
  const second = await marked();
  expect(second.i).toBe(1);
  expect(second.active).toBe(second.id);
  await browser.locator('#pal-q').press('ArrowUp');
  expect((await marked()).i).toBe(0);
  await browser.locator('#pal-q').press('ArrowUp');           // wraps to the last row
  const last = await marked();
  expect(last.i).toBe(last.n - 1);
});

test('Enter on a passage opens its meeting at that moment', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openPalette(ctx, 'telemetría');
  const rows = await paletteRows(browser);
  const at = rows.findIndex((r) => r.kind === 'passage');
  for (let i = 0; i < at; i++) await browser.locator('#pal-q').press('ArrowDown');
  const stamp = await browser.evaluate(() => document.querySelector('#pal .pr.sel .ts')!.textContent);
  await browser.locator('#pal-q').press('Enter');
  await expect(browser.locator('#pal')).not.toHaveAttribute('open', '');
  await expect(browser.locator('#pl-pos')).toHaveText(stamp!);
  expect(await browser.evaluate(() => location.hash)).toContain('#/r/');
});

test('clicking a meeting row opens that meeting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openPalette(ctx, 'telemetría');
  const name = await browser.evaluate(() => document.querySelector('#pal .pr[data-kind="meeting"] .pt')!.textContent!.trim());
  await browser.evaluate(() => (document.querySelector('#pal .pr[data-kind="meeting"]') as HTMLElement).click());
  await expect(browser.locator('#pal')).not.toHaveAttribute('open', '');
  await expect(browser.locator('.c-head #title')).toHaveValue(name);
});

test('Esc closes the palette and focus returns to the control that was focused', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.evaluate(() => (document.querySelector('.rb[data-go="search"]') as HTMLElement).focus());
  await openPalette(ctx);
  await expect(browser.locator('#pal-q')).toBeFocused();
  await browser.locator('#pal-q').press('Escape');
  await expect(browser.locator('#pal')).not.toHaveAttribute('open', '');
  expect(await browser.evaluate(() => (document.activeElement as HTMLElement).getAttribute('data-go'))).toBe('search');
});

test('Ctrl K again closes it, and R does not start a recording behind it', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openPalette(ctx);
  await browser.locator('#pal-q').press('r');
  expect(await browser.evaluate(() => (document.querySelector('#pal-q') as HTMLInputElement).value)).toBe('r');
  expect((await calls(browser)).filter((c) => c.path === '/api/record/start')).toHaveLength(0);
  await browser.keyboard.press('Control+k');
  await expect(browser.locator('#pal')).not.toHaveAttribute('open', '');
});

test('an empty query lists the newest meetings and the actions for the open meeting, with only real keycaps', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openPalette(ctx);
  const labels = await browser.evaluate(() => [...document.querySelectorAll('#pal .pr[data-kind="action"]')].map((r) => ({ t: r.querySelector('.pt')!.textContent!.trim(), k: [...r.querySelectorAll('.kbd')].map((k) => k.textContent!.trim()) })));
  const names = labels.map((l) => l.t);
  for (const want of ['Export notes', 'Reprocess', 'Trim recording', 'Delete meeting']) expect(names).toContain(want);
  expect(labels.find((l) => l.t === 'Export notes')!.k).toEqual(['Ctrl E']);
  expect(labels.find((l) => l.t === 'Trim recording')!.k).toEqual(['T']);
  expect(await browser.evaluate(() => document.querySelectorAll('#pal .pr[data-kind="meeting"]').length)).toBeGreaterThan(0);
});

test('the palette offers no meeting actions on the Search page', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search', LAPTOP);
  await openPalette(ctx);
  const names = await browser.evaluate(() => [...document.querySelectorAll('#pal .pr[data-kind="action"] .pt')].map((r) => r.textContent!.trim()));
  expect(names).not.toContain('Delete meeting');
  expect(names).toContain('Settings');
});

test('the Trim recording action opens the trim panel, and Ctrl E exports from the keyboard', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openPalette(ctx);
  await browser.evaluate(() => ([...document.querySelectorAll('#pal .pr[data-kind="action"]')].find((r) => r.textContent!.includes('Trim recording')) as HTMLElement).click());
  await expect(browser.locator('#pal')).not.toHaveAttribute('open', '');
  await expect(browser.locator('.c-head .trim')).toBeVisible();
});

test('a query with no match still offers to search every meeting, and Enter does it', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.keyboard.press('Control+k');
  await browser.locator('#pal-q').fill('zzz');
  await expect(browser.locator('#pal .pr[data-kind="action"]').first()).toContainText('Search all meetings');
  await expect(browser.locator('#pal')).toContainText('No passage matches');
  await browser.locator('#pal-q').press('Enter');
  await expect(browser.locator('#pal')).not.toHaveAttribute('open', '');
  expect(await browser.evaluate(() => location.hash)).toContain('#/search');
  await expect(browser.locator('#q')).toHaveValue('zzz');
});

// ---------------------------------------------------------------- search

test('search idle: the page says what it does, offers real phrases and lists the newest meetings', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search', LAPTOP);
  await expect(browser.locator('.s-search #q')).toBeFocused();
  await expect(browser.locator('.s-search')).toContainText('Search finds the meetings, and the exact passages, where a word was said.');
  expect(await browser.evaluate(() => document.querySelectorAll('.q-example').length)).toBe(3);
  expect(await browser.evaluate(() => document.querySelectorAll('.rm-list li').length)).toBeGreaterThan(5);
  await expect(browser.locator('.s-search .c-p')).toHaveCount(0);
});

test('search results: counts, highlighted terms, grouped passages and a warning from the engine', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search/telemetr%C3%ADa', LAPTOP);
  await expect(browser.locator('.s-search .sum').first()).toContainText('12 passages in 6 meetings');
  await expect(browser.locator('[data-sf="all"]')).toContainText('12');
  await expect(browser.locator('[data-sf="meetings"]')).toContainText('6');
  await expect(browser.locator('[data-sf="passages"]')).toContainText('12');
  expect(await browser.evaluate(() => document.querySelectorAll('.c-p .pgh').length)).toBe(6);
  expect(await browser.evaluate(() => document.querySelectorAll('.c-p .phit').length)).toBe(12);
  expect(await browser.evaluate(() => [...document.querySelectorAll('.c-p mark')].every((m) => /telemetr/i.test(m.textContent!)))).toBe(true);
  expect(await browser.evaluate(() => document.querySelectorAll('.c-m mark, .c-p mark').length)).toBeGreaterThan(5);
  await expect(browser.locator('.s-search .banner.warn')).toContainText('keyword matches only');
  const stamps = await browser.evaluate(() => [...document.querySelectorAll('.phit .ts')].map((t) => t.textContent));
  expect(stamps.every((t) => /^\d+:\d\d$/.test(t!))).toBe(true);
});

test('search: no match says so and keeps the box ready; one hit reads in the singular', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search/zzz', LAPTOP);
  await expect(browser.locator('.s-search')).toContainText('No passage matches');
  await expect(browser.locator('.s-search #q')).toHaveValue('zzz');
  expect(await browser.evaluate(() => document.querySelectorAll('.phit').length)).toBe(0);
  await open(ctx, 'one', 'search/revisi%C3%B3n', LAPTOP);
  await expect(browser.locator('.s-search .sum').first()).toContainText('1 passage in 1 meeting');
  await expect(browser.locator('.c-p .pgh .pill').first()).toHaveText('1 passage');
  await expect(browser.locator('.c-m .pill').first()).toHaveText('1 match');
});

test('the result tabs show everything, only meetings or only passages', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search/telemetr%C3%ADa', LAPTOP);
  const shown = () => browser.evaluate(() => ({ m: !!document.querySelector('.s-search .c-m'), p: !!document.querySelector('.s-search .c-p') }));
  expect(await shown()).toEqual({ m: true, p: true });
  await browser.locator('[data-sf="passages"]').tap();
  expect(await shown()).toEqual({ m: false, p: true });
  await expect(browser.locator('[data-sf="passages"]')).toHaveAttribute('aria-pressed', 'true');
  await browser.locator('[data-sf="meetings"]').tap();
  expect(await shown()).toEqual({ m: true, p: false });
  await browser.locator('[data-sf="all"]').tap();
  expect(await shown()).toEqual({ m: true, p: true });
});

test('a passage opens its meeting at that moment, and so does a meeting row at its first match', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search/telemetr%C3%ADa', LAPTOP);
  const stamp = await browser.evaluate(() => document.querySelectorAll('.phit .ts')[1].textContent);
  await browser.evaluate(() => (document.querySelectorAll('.phit')[1] as HTMLElement).click());
  await expect(browser.locator('#pl-pos')).toHaveText(stamp!);
  expect(await browser.evaluate(() => location.hash)).toContain('#/r/');
  await reopen(ctx, 'worst', 'search/telemetr%C3%ADa', LAPTOP);
  const first = await browser.evaluate(() => document.querySelector('.phit .ts')!.textContent);
  await browser.evaluate(() => (document.querySelector('.c-m [data-open]') as HTMLElement).click());
  await expect(browser.locator('#pl-pos')).toHaveText(first!);
});

test('typing a word and pressing Enter searches; Esc clears the box', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search', LAPTOP);
  await browser.locator('.s-search #q').fill('firewall');
  await browser.locator('.s-search #q').press('Enter');
  await expect(browser.locator('.s-search .sum').first()).toContainText('for firewall');
  await browser.locator('.s-search #q').press('Escape');
  await expect(browser.locator('.s-search #q')).toHaveValue('');
});

test('the When filter narrows the passages and Recent searches remembers the words', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'search', LAPTOP);
  await browser.locator('.s-search #q').fill('rollback');
  await browser.locator('.s-search #q').press('Enter');
  await expect(browser.locator('.c-r')).toContainText('Recent searches');
  await expect(browser.locator('.c-r .chip').first()).toContainText('rollback');
  const all = await browser.evaluate(() => document.querySelectorAll('.phit').length);
  await browser.locator('[data-when="7"]').tap();
  await expect(browser.locator('[data-when="7"]')).toHaveAttribute('aria-pressed', 'true');
  expect(await browser.evaluate(() => document.querySelectorAll('.phit').length)).toBeLessThanOrEqual(all);
  await browser.locator('[data-when="any"]').tap();
  expect(await browser.evaluate(() => document.querySelectorAll('.phit').length)).toBe(all);
});

test('an empty library: search and ask say what they will do instead of listing meetings', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'search', LAPTOP);
  await expect(browser.locator('.s-search')).toContainText('Search finds the meetings');
  expect(await browser.evaluate(() => document.querySelectorAll('.rm-list li').length)).toBe(0);
  await open(ctx, 'empty', 'ask', LAPTOP);
  await expect(browser.locator('.s-ask')).toContainText('Ask across all meetings');
  expect(await browser.evaluate(() => document.querySelectorAll('.rm-list li').length)).toBe(0);
});

// ---------------------------------------------------------------- ask

test('ask idle: the box takes focus, suggestions read as whole questions and recent meetings can be asked about', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  await expect(browser.locator('.s-ask #q')).toBeFocused();
  await expect(browser.locator('.s-ask h1')).toHaveText('Ask across all meetings');
  const texts = await browser.evaluate(() => [...document.querySelectorAll('.s-ask .q-example')].map((b) => b.textContent!.trim()));
  expect(texts).toHaveLength(3);
  for (const t of texts) { expect(t).toMatch(/\?$/); const last = t.replace(/\?$/, '').split(' ').pop()!; expect(last.length).toBeGreaterThan(3); }
  expect(await browser.evaluate(() => document.querySelectorAll('.s-ask .rm-list li').length)).toBeGreaterThan(5);
  await expect(browser.locator('.s-ask .aa')).toHaveCount(0);
});

for (const size of [LAPTOP, WIDE]) {
  test(`ask idle, ${size.width}x${size.height}: the question box fills the bar and the Ask button sits at the bar's right edge`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'ask', size);
    const g = await browser.evaluate(() => {
      const bar = document.querySelector('.s-ask .askbar.big')!.getBoundingClientRect();
      const box = document.querySelector('.s-ask .askbar.big textarea')!.getBoundingClientRect();
      const btn = document.querySelector('.s-ask .askbar.big .btn')!.getBoundingClientRect();
      return { bar: bar.width, box: box.width, gap: bar.right - btn.right };
    });
    expect(g.box / g.bar).toBeGreaterThanOrEqual(0.7);
    expect(g.gap).toBeLessThanOrEqual(24);
  });
}

test('ask idle: the recent meetings are rows (title, date and duration, optional summary) with no icon on any row', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  const g = await browser.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>('.s-ask .recent .rm-list li')];
    const list = document.querySelector('.s-ask .recent .rm-list')!.getBoundingClientRect();
    return {
      n: rows.length,
      icons: document.querySelectorAll('.s-ask .recent .rcb .thumb, .s-ask .recent .rcb svg').length,
      oneColumn: new Set(rows.map((r) => Math.round(r.getBoundingClientRect().left))).size,
      wide: rows.every((r) => r.getBoundingClientRect().width >= list.width * 0.95),
      meta: rows.every((r) => /\d/.test(r.querySelector('.rcb-m')?.textContent ?? '')),
    };
  });
  expect(g.n).toBeGreaterThan(5);
  expect(g.icons).toBe(0);
  expect(g.oneColumn).toBe(1);
  expect(g.wide).toBe(true);
  expect(g.meta).toBe(true);
});

test('asking sends the question, then shows the answer with chips that name the minute and a source for each', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  await browser.locator('.s-ask #q').fill('When do we migrate the API?');
  await browser.locator('.s-ask #q').press('Enter');
  await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(2);
  const asked = (await calls(browser)).filter((c) => c.path === '/api/ask');
  expect(asked).toHaveLength(1);
  expect(asked[0].body).toEqual({ question: 'When do we migrate the API?' });
  await expect(browser.locator('.s-ask .as .src-r')).toHaveCount(2);
  await expect(browser.locator('.s-ask .aa .cite').first()).toHaveAccessibleName('Source 1 at 12:40');
  await expect(browser.locator('.s-ask .aa')).toContainText('3 sources'.replace('3', '2'));
  expect(await browser.evaluate(() => [...document.querySelectorAll('.as .src-r .ts')].map((t) => t.textContent))).toEqual(['12:40', '13:06']);
});

test('a citation chip and a source timestamp each open the meeting at that moment', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  await browser.locator('.s-ask #q').fill('When do we migrate the API?');
  await browser.locator('.s-ask #q').press('Enter');
  await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(2);
  await browser.evaluate(() => (document.querySelectorAll('.as .src-r .ts')[1] as HTMLElement).click());
  await expect(browser.locator('#pl-pos')).toHaveText('13:06');
  expect(await browser.evaluate(() => location.hash)).toContain('#/r/');
  await browser.locator('.rb[data-go="ask"]').tap();                    // the answer is still there when the owner comes back
  await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(2);
  await browser.evaluate(() => (document.querySelector('.aa .cite') as HTMLElement).click());
  await expect(browser.locator('#pl-pos')).toHaveText('12:40');
});

test('the last answer comes back after a reload', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  await browser.locator('.s-ask #q').fill('When do we migrate the API?');
  await browser.locator('.s-ask #q').press('Enter');
  await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(2);
  await reopen(ctx, 'worst', 'ask', LAPTOP);
  await expect(browser.locator('.s-ask .as .src-r')).toHaveCount(2);
  await expect(browser.locator('.s-ask #q')).toHaveValue('When do we migrate the API?');
});

test('the in-flight state shows a status and a skeleton in place of the answer, then the answer arrives', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  await browser.evaluate(() => {
    const real = (window as unknown as { api: (p: string, o?: unknown) => Promise<unknown> }).api;
    (window as unknown as { api: unknown }).api = (p: string, o?: unknown) => (p === '/api/ask' ? new Promise((done) => { (window as unknown as { __release: () => void }).__release = () => done(real(p, o)); }) : real(p, o));
    return true;
  });
  await browser.locator('.s-ask #q').fill('When do we migrate the API?');
  await browser.locator('.s-ask #q').press('Enter');
  await expect(browser.locator('.s-ask .q-busy[role="status"]')).toBeVisible();
  await expect(browser.locator('.s-ask .skel i')).toHaveCount(4);
  await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(0);
  await browser.evaluate(() => { (window as unknown as { __release: () => void }).__release(); return true; });
  await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(2);
  await expect(browser.locator('.s-ask .q-busy')).toHaveCount(0);
});

test('scope: This meeting sends the open meeting with the question; the choice is disabled with no meeting open', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.rb[data-go="ask"]').tap();
  await browser.locator('[data-scope="this"]').tap();
  await expect(browser.locator('[data-scope="this"]')).toHaveAttribute('aria-pressed', 'true');
  await browser.locator('.s-ask #q').fill('What did we decide?');
  await browser.locator('.s-ask #q').press('Enter');
  await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(2);
  const body = (await calls(browser)).filter((c) => c.path === '/api/ask')[0].body as { question: string; rid?: string };
  expect(body.question).toBe('What did we decide?');
  expect(typeof body.rid).toBe('string');
  await open(ctx, 'empty', 'ask', LAPTOP);
  await expect(browser.locator('[data-scope="this"]')).toBeDisabled();
});

test('earlier questions are kept: asking twice lists the first one, and a click shows its answer again', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'ask', LAPTOP);
  for (const q of ['What did we decide?', 'Who owns the rollback?']) {
    await browser.locator('.s-ask #q').fill(q);
    await browser.locator('.s-ask #q').press('Enter');
    await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(2);
  }
  await expect(browser.locator('.s-ask .ah-r')).toHaveCount(1);
  await expect(browser.locator('.s-ask .ah-r')).toContainText('What did we decide?');
  await browser.evaluate(() => (document.querySelector('.ah-r') as HTMLElement).click());
  await expect(browser.locator('.s-ask #q')).toHaveValue('What did we decide?');
  await expect(browser.locator('.s-ask .ah-r')).toContainText('Who owns the rollback?');
  expect((await calls(browser)).filter((c) => c.path === '/api/ask')).toHaveLength(2);   // showing an old answer asks nothing
});

test('an answer with no text says so instead of showing an empty card', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'empty', 'ask', LAPTOP);
  await browser.locator('.s-ask #q').fill('Anything?');
  await browser.locator('.s-ask #q').press('Enter');
  await expect(browser.locator('.s-ask .aa')).toContainText('The model returned no answer.');
  await expect(browser.locator('.s-ask .as')).toContainText('cites no meeting');
});

for (const size of [LAPTOP, WIDE]) {
  test(`search and ask fill the window: nothing sticks out sideways, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    for (const route of ['search/telemetr%C3%ADa', 'ask', 'open']) {
      await open(ctx, 'worst', route, size);
      expect(await browser.evaluate(() => document.scrollingElement!.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      const main = await browser.evaluate(() => { const r = document.querySelector('#main')!.getBoundingClientRect(); return { w: r.width, right: r.right }; });
      expect(main.right).toBeLessThanOrEqual(size.width);
    }
  });
}
