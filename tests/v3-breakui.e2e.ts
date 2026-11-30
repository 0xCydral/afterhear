import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { hiddenText, layoutAudit } from './audit.ts';
import { DESKTOP, noOverflow, openMeeting, open as openShared } from './shared.ts';
import type { Ctx, DataState, Theme } from './shared.ts';

// break-ui on every screen that shows the user's own data: the library, the meeting, open items, search, ask and settings, fed the worst
// realistic values (ui/dev/fixtures.js, ?data=extreme) and the empty, one and huge states. Values: a file name kept as a title, Arabic, Thai,
// an emoji first, markup typed as text, voices named with the longest name the field takes, an email as a name, a 14-hour recording, a
// 900-chunk job, 60 search hits, 64 open items, a model, a path and an endpoint that cannot wrap. Each test pins one break that was found
// and fixed, or one worst case that already held.

const [WIDE, LAPTOP] = DESKTOP;
type Size = { width: number; height: number };
const SMALL: Size = { width: 800, height: 600 };
const NARROW: Size = { width: 1024, height: 768 };
const SIZES = [SMALL, NARROW, LAPTOP, WIDE];

const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
/** A page load of its own, with no stored searches or answers and no entrance motion, so positions are the settled ones. */
const open = (ctx: Ctx, state: DataState, route: string, size: Size, theme: Theme = 'light', extra = '') => openShared(ctx, state, route, size, theme, `&still=1&clean=1${uniq()}${extra}`);

/** The page and `#main` do not scroll sideways, and nothing leaves its card. */
async function fits(browser: Browser) {
  const sideways = await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('#main, #main > *')].filter((e) => e.scrollWidth - e.clientWidth > 1).map((e) => `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]}`));
  return { ...(await noOverflow(browser)), sideways };
}
const FITS = { page: 0, outside: [], sideways: [] };

/** Opens the library row whose title holds the text. */
async function openRow(browser: Browser, text: string) {
  await browser.evaluate((t: string) => { [...document.querySelectorAll<HTMLElement>('#list .row')].find((r) => r.getAttribute('title')!.includes(t))!.click(); return true; }, text);
  await expect.poll(() => browser.evaluate(() => !document.querySelector('#main .loading') && !!document.querySelector('#main .c-head'))).toBe(true);
}

// ---------------------------------------------------------------- the library column

test('library: a file name, Arabic, Thai, an emoji and markup as titles fill their rows without leaving them, and markup stays text', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP);
  const rows = await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('#list .row')].slice(0, 9).map((row) => {
    const r = row.getBoundingClientRect();
    const out = [...row.querySelectorAll<HTMLElement>('*')].filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && (b.right > r.right + 1 || b.left < r.left - 1); }).length;
    return { title: row.getAttribute('title'), out };
  }));
  expect(rows.map((r) => r.out)).toEqual(Array(9).fill(0));
  expect(rows.map((r) => r.title)).toContain('<script>alert(1)</script> & **negrita** &amp; <b>no es negrita</b>');
  expect(rows.map((r) => r.title)).toContain('J');
  expect(rows.map((r) => r.title)).toContain('🎙️');
  expect(await browser.evaluate(() => document.querySelectorAll('#list script, #list .rt *').length)).toBe(0);
});

test('library: Arabic text reads right to left, in the row, the title and the transcript lines', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP);
  const dir = await browser.evaluate(() => {
    const row = [...document.querySelectorAll<HTMLElement>('#list .rt')].find((e) => /[؀-ۿ]/.test(e.textContent!))!;
    return getComputedStyle(row).direction;
  });
  expect(dir).toBe('rtl');
  await openRow(browser, 'اجتماع');
  expect(await browser.evaluate(() => getComputedStyle(document.querySelector('#title')!).direction)).toBe('rtl');
  // The Latin title of the first meeting stays left to right.
  await open(ctx, 'extreme', 'library', LAPTOP);
  expect(await browser.evaluate(() => getComputedStyle(document.querySelector('#title')!).direction)).toBe('ltr');
  expect(await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('#tls p')].filter((p) => /[؀-ۿ]/.test(p.textContent!)).every((p) => getComputedStyle(p).direction === 'rtl'))).toBe(true);
});

test('library: counts carry a thousands separator and read in the singular at one', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'huge', 'library', LAPTOP);
  await expect(browser.locator('#library-count')).toHaveText('2,000 recordings');
  await open(ctx, 'one', 'library', LAPTOP);
  await expect(browser.locator('#library-count')).toHaveText('1 recording');
  await open(ctx, 'one', 'search/reuni%C3%B3n', LAPTOP);
  await expect(browser.locator('.sum')).toContainText('1 passage in 1 meeting for');
  await expect(browser.locator('.c-m .pill')).toHaveText('1 match');
});

test('library: a meeting with no pipeline record, no duration and no audio opens as a plain unprocessed one', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP);
  const row = await browser.evaluate(() => { const r = [...document.querySelectorAll<HTMLElement>('#list .row')].find((x) => x.getAttribute('title') === 'Reunión sin datos')!; return r.textContent!; });
  expect(row).toContain('Not processed');
  await openRow(browser, 'Reunión sin datos');
  await expect(browser.locator('#title')).toHaveValue('Reunión sin datos');
  await expect(browser.locator('#st-pill')).toHaveText('Not processed');
  const text = await browser.evaluate(() => document.querySelector('#main')!.textContent!);
  expect(text).not.toMatch(/NaN|undefined|null|Infinity/);
});

// ---------------------------------------------------------------- the meeting

for (const size of SIZES) {
  test(`meeting at ${size.width}x${size.height}: 36 action items, unbreakable names, Arabic, Thai and a 1,000-character line stay inside their cards`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'extreme', 'library', size);
    expect(await fits(browser)).toEqual(FITS);
    expect(await hiddenText(browser)).toEqual([]);
    // Only the two layout checks that hold on a desktop: row titles are shortened on purpose (and carry a title), so clipped text is not asked here.
    const { overflow, off } = await layoutAudit(browser);
    expect({ overflow, off }).toEqual({ overflow: 0, off: [] });
  });
}

test('meeting: under 1100 px the cards stack in one column and the header buttons stay inside the header card', async (ctx) => {
  const { browser } = ctx;
  for (const size of [SMALL, NARROW]) {
    await open(ctx, 'worst', 'library', size);
    const m = await browser.evaluate(() => {
      const head = document.querySelector('.c-head')!.getBoundingClientRect();
      const inside = ['[data-export]', '[data-act="trim"]', '[data-act="delete"]'].every((s) => { const r = document.querySelector(s)!.getBoundingClientRect(); return r.left >= head.left && r.right <= head.right; });
      return { lefts: ['.c-dec', '.c-act', '.c-tr', '.c-ask'].map((s) => Math.round(document.querySelector(s)!.getBoundingClientRect().left)), inside };
    });
    expect(new Set(m.lefts).size).toBe(1);
    expect(m.inside).toBe(true);
  }
  await open(ctx, 'worst', 'library', LAPTOP);
  const lefts = await browser.evaluate(() => ['.c-dec', '.c-act'].map((s) => Math.round(document.querySelector(s)!.getBoundingClientRect().left)));
  expect(lefts[1]).toBeGreaterThan(lefts[0] + 200);   // wide enough: two columns, as before
});

test('meeting: one with no transcript yet keeps every card a real width in a small window', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'huge', 'library', SMALL);   // the newest huge meeting has no transcript: the .notr layout
  await expect(browser.locator('#main.notr')).toBeAttached();
  const widths = await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('.meet > .card')].map((c) => Math.round(c.getBoundingClientRect().width)));
  expect(widths.length).toBeGreaterThan(3);
  expect(Math.min(...widths)).toBeGreaterThan(250);
  expect(await fits(browser)).toEqual(FITS);
});

test('meeting: a 14-hour recording that failed keeps its duration whole, in the list, the header and the player', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP);
  await openRow(browser, 'اجتماع');
  const texts = await browser.evaluate(() => ({ list: [...document.querySelectorAll('#list .row')].find((r) => /[؀-ۿ]/.test(r.getAttribute('title')!))!.textContent!, head: document.querySelector('.h-meta')!.textContent!, player: document.querySelector('.player')?.textContent ?? '' }));
  expect(texts.list).toContain('14:05:00');
  expect(texts.head).toContain('14:05:00');
  expect(texts.player).toContain('14:05:00');
  expect(await fits(browser)).toEqual(FITS);
});

test('meeting: a 900-chunk job draws 60 readable cells and still says chunk 413 of 900', async (ctx) => {
  const { browser } = ctx;
  for (const size of [SMALL, LAPTOP]) {
    await open(ctx, 'extreme', 'library', size);
    await openMeeting(browser, 'running');
    const c = await browser.evaluate(() => {
      const cells = [...document.querySelectorAll<HTMLElement>('.c-tr .chunks i')];
      return { n: cells.length, narrowest: Math.min(...cells.map((i) => i.getBoundingClientRect().width)), done: cells.filter((i) => i.className === 'd').length, cap: document.querySelector('#chunk-cap')?.textContent, label: document.querySelector('.c-tr .chunks')!.getAttribute('aria-label') };
    });
    expect(c.n).toBe(60);
    expect(c.narrowest).toBeGreaterThan(3);
    expect(c.done).toBe(27);
    expect(c.cap).toBe('412 / 900');
    expect(c.label).toBe('412 of 900 chunks transcribed');
    await expect(browser.locator('.jstep.run')).toContainText('chunk 413 of 900');
  }
});

test('meeting: the speaker names dialog gives every voice a whole-character avatar and keeps a 55-character name and an email inside its box', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP);
  await browser.locator('[data-names]').tap();
  await expect(browser.locator('#names')).toBeVisible();
  const d = await browser.evaluate(() => {
    const box = document.querySelector('#names')!.getBoundingClientRect();
    const out = [...document.querySelectorAll<HTMLElement>('#names *')].filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && !el.closest('.vs q') && (b.right > box.right + 1 || b.left < box.left - 1); }).length;
    return { avatars: [...document.querySelectorAll('#names .av')].map((a) => a.textContent ?? ''), out };
  });
  expect(d.avatars).toEqual(['Y', 'K', 'B', '🦊']);
  expect(d.out).toBe(0);
});

test('meeting: the talk-time bar and the transcript name a voice by its full name, and lines keep their text whole', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP);
  const t = await browser.evaluate(() => ({
    names: [...new Set([...document.querySelectorAll('#tls .who')].map((w) => w.textContent!.replace(/\s+(ES|EN|JA|AR|TH)$/, '').trim()))],
    bars: [...document.querySelectorAll('.talk .oth b')].map((b) => b.getAttribute('title')!),
    long: [...document.querySelectorAll<HTMLElement>('#tls p')].filter((p) => p.textContent!.length > 800).map((p) => p.scrollHeight <= p.clientHeight + 1),
  }));
  expect(t.names).toContain('Konstantin Oberhauser-Wettstein de la Fuente-Villalobos');
  expect(t.names).toContain('bartholomew.fitzgerald@northwind-industries.example.com');
  expect(t.bars.some((b) => b.startsWith('Konstantin Oberhauser-Wettstein de la Fuente-Villalobos '))).toBe(true);
  expect(t.long.length).toBeGreaterThan(0);
  expect(t.long.every(Boolean)).toBe(true);
});

test('meeting: markup in a transcript line, a decision and an action item shows as text and runs nothing', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP);
  const m = await browser.evaluate(() => ({
    scripts: document.querySelectorAll('#main script, #main .tl b, #main .li p b').length,
    action: [...document.querySelectorAll('.c-act .li p')].some((p) => p.textContent!.includes('<b>no es negrita</b> &amp; **dos asteriscos**')),
    injected: (window as unknown as { x?: number }).x === 1,
  }));
  expect(m.scripts).toBe(0);
  expect(m.action).toBe(true);
  expect(m.injected).toBe(false);
});

test('meeting: every topic stays reachable on the scrubber, with its title, over its own stretch only', async (ctx) => {
  const { browser } = ctx;
  for (const size of [NARROW, LAPTOP]) {
    await open(ctx, 'worst', 'library', size);
    const t = await browser.evaluate(() => {
      const box = document.querySelector<HTMLElement>('#p-topics')!.getBoundingClientRect();
      return [...document.querySelectorAll<HTMLElement>('#p-topics span')].map((s) => ({
        visible: !s.hidden && getComputedStyle(s).display !== 'none',
        title: s.getAttribute('title'),
        // the caption's width against the stretch its topic owns (data-w, in % of the box)
        drift: Math.abs(s.getBoundingClientRect().width - (Number(s.dataset.w) / 100) * box.width),
      }));
    });
    expect(t.length).toBeGreaterThan(3);
    expect(t.filter((s) => !s.visible)).toEqual([]);
    expect(t.every((s) => s.title)).toBe(true);
    expect(t.filter((s) => s.drift > 2)).toEqual([]);
  }
});

test('meeting: a topic caption under the scrubber is one line with its full title on hover, or left out when under 6rem, never half a word', async (ctx) => {
  const { browser } = ctx;
  // The first "worst" meeting has a fixed set of topics (the others change with the clock), so the captions are the same on every run.
  for (const size of [SMALL, NARROW, LAPTOP]) {
    await open(ctx, 'worst', 'library', size);
    const t = await browser.evaluate(() => {
      const all = [...document.querySelectorAll<HTMLElement>('#p-topics span')];
      const shown = all.filter((s) => !s.classList.contains('mute'));   // captions that show their text
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      return { all: all.length, shown: shown.map((s) => ({ narrow: s.clientWidth < 6 * rem - 1, title: s.getAttribute('title') })) };
    });
    expect(t.all).toBeGreaterThan(3);
    expect(t.shown.filter((s) => s.narrow)).toEqual([]);   // a long title is cut with an ellipsis; one with under 6rem is dropped
    expect(t.shown.every((s) => s.title)).toBe(true);
    // 10 topics on a 4-hour recording leave no topic 6rem at these sizes, so no label shows; each topic is still reachable on hover.
  }
});

// ---------------------------------------------------------------- recording

test('recorder: a recording left running for 37 hours keeps its timer inside the card, on the desktop and in a small window', async (ctx) => {
  const { browser } = ctx;
  for (const size of [LAPTOP, { width: 400, height: 640 }]) {
    await open(ctx, 'recording', 'library', size, 'light', '&elapsed=133200000');
    await expect(browser.locator('#rec-timer')).toHaveText('37:00:00');
    const f = await browser.evaluate(() => { const t = document.querySelector('#rec-timer')!.getBoundingClientRect(), c = document.querySelector('#rec')!.getBoundingClientRect(); return { inside: t.left >= c.left && t.right <= c.right, clipped: document.querySelector<HTMLElement>('#rec-timer')!.scrollWidth - document.querySelector<HTMLElement>('#rec-timer')!.clientWidth }; });
    expect(f.inside).toBe(true);
    expect(f.clipped).toBeLessThanOrEqual(0);
  }
});

// ---------------------------------------------------------------- open items

for (const size of [SMALL, LAPTOP, WIDE]) {
  test(`open items at ${size.width}x${size.height}: 64 items in 12 meetings, an email, a 400-character item and an emoji stay inside their cards`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'extreme', 'open', size);
    await expect(browser.locator('.oh')).toContainText('64 action items in 12 meetings');
    expect(await browser.evaluate(() => document.querySelectorAll('.oi-r').length)).toBe(64);
    expect(await fits(browser)).toEqual(FITS);
    expect(await hiddenText(browser)).toEqual([]);
  });
}

// ---------------------------------------------------------------- search

for (const size of [SMALL, NARROW, LAPTOP, WIDE]) {
  test(`search at ${size.width}x${size.height}: 60 passages in 20 meetings, a 900-character passage and the query inside a file name`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'extreme', 'search/migraci%C3%B3n', size);
    await expect(browser.locator('.sum')).toContainText('60 passages in 20 meetings');
    expect(await fits(browser)).toEqual(FITS);
    expect(await hiddenText(browser)).toEqual([]);
    // A passage stops at four lines (decision 2 of the break-ui pass): a long one is cut and carries Show more, and once opened it is whole.
    const longPassages = () => browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('.phit')].filter((li) => li.querySelector('p')!.textContent!.length > 800)
      .map((li) => { const p = li.querySelector('p')!; return { cut: p.scrollHeight > p.clientHeight + 1, more: !!li.querySelector('[data-more]:not([hidden])') }; }));
    const closed = await longPassages();
    expect(closed.length).toBeGreaterThan(0);
    expect(closed.every((x) => x.cut && x.more)).toBe(true);
    await browser.evaluate(() => { document.querySelectorAll<HTMLElement>('.phit [data-more]:not([hidden])').forEach((b) => b.click()); return true; });
    expect(await fits(browser)).toEqual(FITS);                                // opened, the 900 characters still stay inside their card
    const p = await browser.evaluate(() => ({
      whole: [...document.querySelectorAll<HTMLElement>('.phit p')].filter((x) => x.textContent!.length > 800).map((x) => x.scrollHeight <= x.clientHeight + 1),
      marks: [...document.querySelectorAll('.phit mark')].length,
      meetingsInside: (() => { const c = document.querySelector('.c-m')!.getBoundingClientRect(); return [...document.querySelectorAll('.c-m .mrow')].every((r) => r.getBoundingClientRect().right <= c.right + 1); })(),
    }));
    expect(p.whole.length).toBeGreaterThan(0);
    expect(p.whole.every(Boolean)).toBe(true);
    expect(p.marks).toBeGreaterThan(20);
    expect(p.meetingsInside).toBe(true);
  });
}

test('search: markup in a meeting title shows as text, and a query with regex characters finds nothing odd and breaks nothing', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'search/migraci%C3%B3n', LAPTOP);
  await expect(browser.locator('.c-m')).toContainText('<script>alert(1)</script>');
  expect(await browser.evaluate(() => document.querySelectorAll('#results script, #results .rt b').length)).toBe(0);
  await open(ctx, 'extreme', 'search/%28a%2B%29%2B%20%5B%5E%24%5D%20.%2A%20%5C', LAPTOP);
  await expect(browser.locator('.sum')).toContainText('passages in');
  expect(await fits(browser)).toEqual(FITS);
});

for (const size of [SMALL, LAPTOP, WIDE]) {
  test(`search and ask, idle, at ${size.width}x${size.height}: the recent meetings list keeps a file name and Arabic inside its rows, and every cut title can be read whole`, async (ctx) => {
    const { browser } = ctx;
    for (const route of ['search', 'ask']) {
      await open(ctx, 'extreme', route, size);
      await expect(browser.locator('.recent .rcb').first()).toBeVisible();
      expect(await fits(browser)).toEqual(FITS);
      expect(await hiddenText(browser)).toEqual([]);
    }
  });
}

test('search: a pasted file name as the query, with hits and without, stays inside the search card and the summary line', async (ctx) => {
  const { browser } = ctx;
  const q = 'Q3_Board_Deck_FINAL_revised_v12_approved_by_legal_and_finance_and_the_audit_committee_2026-11-12_signed.pdf';
  for (const size of [SMALL, LAPTOP]) {
    await open(ctx, 'extreme', `search/${encodeURIComponent(q)}`, size);
    await expect(browser.locator('.sum')).toContainText('passages in');
    expect(await fits(browser)).toEqual(FITS);
    await open(ctx, 'extreme', `search/${encodeURIComponent(`zzz${q}`)}`, size);   // the fixture finds nothing for "zzz": the no-match sentence repeats the query
    await expect(browser.locator('.idle .q-empty')).toContainText('No passage matches');
    expect(await fits(browser)).toEqual(FITS);
  }
});

// ---------------------------------------------------------------- ask

test('ask: twelve sources, a 100-character file name in the answer and a long path stay inside their cards, and list bullets sit inside the answer card', async (ctx) => {
  const { browser } = ctx;
  for (const size of [SMALL, LAPTOP, WIDE]) {
    await open(ctx, 'extreme', 'ask', size);
    await browser.locator('.s-ask #q').fill('¿Qué se decidió sobre la migración?');
    await browser.locator('.s-ask #q').press('Enter');
    await expect(browser.locator('.s-ask .aa .cite')).toHaveCount(17);
    await expect(browser.locator('.s-ask .src-r')).toHaveCount(12);
    expect(await fits(browser)).toEqual(FITS);
    expect(await hiddenText(browser)).toEqual([]);
    const bullet = await browser.evaluate(() => { const card = document.querySelector('.aa')!.getBoundingClientRect(), li = document.querySelector('.aa-body li')!.getBoundingClientRect(); return li.left - card.left; });
    expect(bullet).toBeGreaterThan(30);
  }
});

// ---------------------------------------------------------------- settings

for (const size of [SMALL, LAPTOP, WIDE]) {
  test(`settings at ${size.width}x${size.height}: a path, a model name, an endpoint and a device name with no spaces stay inside their cards`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'extreme', 'settings', size);
    expect(await fits(browser)).toEqual(FITS);
    expect(await hiddenText(browser)).toEqual([]);
  });
}

// ---------------------------------------------------------------- the worst case, in the dark

test('dark: the worst-case meeting and search keep their layout in the dark theme', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', 'library', LAPTOP, 'dark');
  expect(await fits(browser)).toEqual(FITS);
  await open(ctx, 'extreme', 'search/migraci%C3%B3n', LAPTOP, 'dark');
  expect(await fits(browser)).toEqual(FITS);
});
