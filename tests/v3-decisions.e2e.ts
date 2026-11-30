import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { layoutAudit } from './audit.ts';
import { DESKTOP, calls, noOverflow, openMeeting, open as openShared } from './shared.ts';
import type { Ctx, DataState, Theme } from './shared.ts';

// The four decisions the owner took after the break-ui pass (the fifth, long titles, stays as it is). One block per decision:
//   1. Windows 600 to 1099 px wide give the library column 15rem instead of 22rem.
//   2. A search passage stops at four lines; "Show more" opens it in place, and only a passage that overflows has the button.
//   3. A failed meeting that has nothing to read gets a failure card in place of the empty transcript card.
//   4. A library of more than 5,000 rows draws only the rows on screen plus a buffer (?data=vast has 20,000).

const [WIDE, LAPTOP] = DESKTOP;
type Size = { width: number; height: number };
const SMALL: Size = { width: 800, height: 600 };
const UHD: Size = { width: 3840, height: 2160 };

const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
/** A page load of its own, with no stored searches or answers and no entrance motion, so positions are the settled ones. */
const open = (ctx: Ctx, state: DataState, route: string, size: Size, theme: Theme = 'light') => openShared(ctx, state, route, size, theme, `&still=1&clean=1${uniq()}`);

// ---------------------------------------------------------------- 1. the library column

/** Widths of the library column and of the main area, in px, with the root font size they are drawn from. */
const columns = (browser: Browser) => browser.evaluate(() => ({
  side: Math.round(document.querySelector('.side')!.getBoundingClientRect().width),
  main: Math.round(document.querySelector('#main')!.getBoundingClientRect().width),
  rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
}));

/** Elements of the recorder card and the library card that leave their card's content box (its padding counts), measured whether or not the
 *  card clips them: a clipped element is a cut-off one. The row list is a scroller of its own and is not read here. */
const outsideCards = (browser: Browser) => browser.evaluate(() => {
  const out: string[] = [];
  for (const sel of ['#rec', '.lib']) {
    const card = document.querySelector(sel)!, c = card.getBoundingClientRect(), cs = getComputedStyle(card);
    const left = c.left + parseFloat(cs.paddingLeft), right = c.right - parseFloat(cs.paddingRight);
    for (const el of card.querySelectorAll<HTMLElement>('*')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || el.closest('[hidden],.sr,.list,svg:not(:root) *')) continue;
      if (r.right > right + 1 || r.left < left - 1) out.push(`${sel} ${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} ${Math.round(r.left)}..${Math.round(r.right)} in ${Math.round(left)}..${Math.round(right)}`);
    }
  }
  return out.slice(0, 8);
});

test('library column: from 600 to 1099 px it is 15rem wide and the meeting gets the width it frees', async (ctx) => {
  const { browser } = ctx;
  // The main area had 348 px at 800 wide, 672 at 1024 and 647 at 1099 with a 22rem column; 15rem gives each of them 112 px more.
  for (const [size, mainAtLeast] of [[SMALL, 450], [{ width: 1024, height: 768 }, 680], [{ width: 1099, height: 800 }, 750]] as [Size, number][]) {
    await open(ctx, 'worst', 'library', size);
    const c = await columns(browser);
    expect({ at: size.width, side: c.side / c.rem }).toEqual({ at: size.width, side: 15 });
    expect(c.main).toBeGreaterThanOrEqual(mainAtLeast);
  }
});

test('library column: at 1100 px and wider it stays 22rem', async (ctx) => {
  const { browser } = ctx;
  for (const size of [{ width: 1100, height: 800 }, LAPTOP, WIDE]) {
    await open(ctx, 'worst', 'library', size);
    const c = await columns(browser);
    expect({ at: size.width, side: c.side / c.rem }).toEqual({ at: size.width, side: 22 });
  }
});

test('library column: at 15rem the recorder, the filters and the rows stay inside it and the page does not scroll sideways', async (ctx) => {
  const { browser } = ctx;
  for (const size of [SMALL, { width: 1024, height: 768 }]) {
    for (const theme of ['light', 'dark'] as Theme[]) {
      await open(ctx, 'extreme', 'library', size, theme);
      expect(await outsideCards(browser)).toEqual([]);
      const { overflow, off } = await layoutAudit(browser);
      expect({ overflow, off }).toEqual({ overflow: 0, off: [] });
    }
  }
});

// ---------------------------------------------------------------- 2. search passages

type Passage = { lines: number; full: number; shown: boolean; expanded: string | null; label: string | null; tabbable: boolean; box: { w: number; h: number } | null };
const passages = (browser: Browser) => browser.evaluate((): Passage[] => [...document.querySelectorAll<HTMLElement>('.c-p .phit')].map((li) => {
  const p = li.querySelector<HTMLElement>('p')!, lh = parseFloat(getComputedStyle(p).lineHeight);
  const b = li.querySelector<HTMLButtonElement>('[data-more]');
  const r = b?.getBoundingClientRect();
  return { lines: Math.round(p.getBoundingClientRect().height / lh), full: Math.round(p.scrollHeight / lh), shown: !!b && !b.hidden && !!r && r.height > 0, expanded: b?.getAttribute('aria-expanded') ?? null, label: b?.textContent?.trim() ?? null, tabbable: !!b && b.tabIndex >= 0, box: r ? { w: Math.round(r.width), h: Math.round(r.height) } : null };
}));
const SEARCH = 'search/telemetr%C3%ADa';
const firstMore = (browser: Browser) => browser.locator('.c-p .phit [data-more]:not([hidden])').first();

test('search: a passage stops at four lines, and only a passage that overflows has Show more', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', SEARCH, LAPTOP);
  const all = await passages(browser);
  expect(all.length).toBeGreaterThan(10);
  expect(Math.max(...all.map((p) => p.lines))).toBeLessThanOrEqual(4);
  expect(all.filter((p) => p.full > 4).length).toBeGreaterThan(0);          // the fixture has long passages, so the clamp is exercised
  expect(all.filter((p) => p.full <= 4).length).toBeGreaterThan(0);         // and short ones, so the button's absence is
  expect(all.map((p) => p.shown)).toEqual(all.map((p) => p.full > 4));
  expect(all.filter((p) => p.shown).every((p) => p.label === 'Show more' && p.expanded === 'false')).toBe(true);
});

test('search: Show more opens the passage in place, Show less closes it, and neither opens the meeting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', SEARCH, LAPTOP);
  const hashBefore = await browser.evaluate(() => location.hash);
  const index = (await passages(browser)).findIndex((p) => p.shown);
  expect(index).toBeGreaterThanOrEqual(0);
  await firstMore(browser).click();
  const opened = (await passages(browser))[index];
  expect(opened).toMatchObject({ expanded: 'true', label: 'Show less', shown: true });
  expect(opened.lines).toBe(opened.full);                                    // the whole passage, nothing cut
  expect(opened.lines).toBeGreaterThan(4);
  expect(await browser.evaluate(() => location.hash)).toBe(hashBefore);       // still on the search page
  expect((await calls(browser)).length).toBe(0);
  await browser.locator('.c-p .phit [data-more][aria-expanded="true"]').first().click();
  expect((await passages(browser))[index]).toMatchObject({ expanded: 'false', label: 'Show more', lines: 4 });
});

test('search: Show more is a button the keyboard reaches and Enter opens', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'extreme', SEARCH, LAPTOP);
  const index = (await passages(browser)).findIndex((p) => p.shown);
  expect((await passages(browser))[index].tabbable).toBe(true);
  await browser.evaluate(() => { document.querySelector<HTMLElement>('.c-p .phit [data-more]:not([hidden])')!.focus(); return true; });
  await browser.keyboard.press('Enter');
  expect((await passages(browser))[index]).toMatchObject({ expanded: 'true', label: 'Show less' });
  expect(await browser.evaluate(() => location.hash.startsWith('#/search/'))).toBe(true);
});

test('search: under 1100 px the Show more button is a 44 px tap target', async (ctx) => {
  const { browser } = ctx;
  for (const size of [SMALL, { width: 1024, height: 768 }]) {   // below 600 px the app has no Search page
    await open(ctx, 'extreme', SEARCH, size);
    const shown = (await passages(browser)).filter((p) => p.shown);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every((p) => p.box!.h >= 44)).toBe(true);
  }
});

// ---------------------------------------------------------------- 3. the failed meeting

type FailCard = { text: string; retry: boolean; settings: boolean; width: number; placeholders: number; out: boolean; belowHead: boolean; activityBeside: boolean; activityBelow: boolean };
const failCard = (browser: Browser) => browser.evaluate((): FailCard | null => {
  const c = document.querySelector<HTMLElement>('#main .c-fail');
  if (!c) return null;
  const r = c.getBoundingClientRect(), m = document.querySelector('#main')!.getBoundingClientRect(), head = document.querySelector('#main .c-head')!.getBoundingClientRect(), jobs = document.querySelector('#main .c-jobs')!.getBoundingClientRect();
  return { text: c.textContent!.replace(/\s+/g, ' ').trim(), retry: !!c.querySelector('[data-act="all"]'), settings: !!c.querySelector('[data-go="settings"]'), width: r.width / m.width,
    placeholders: document.querySelectorAll('#main .c-dec, #main .c-act, #main .c-tr').length, out: !!c.querySelector('.log, pre'),
    belowHead: r.top >= head.bottom - 1, activityBeside: jobs.left >= r.right - 1 && jobs.top < r.bottom, activityBelow: jobs.top >= r.bottom - 1 };
});

test('failed meeting at 3840x2160: one failure card with the reason, the step and Retry and Open settings replaces the three empty cards', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'huge', 'library', UHD);
  const card = await failCard(browser);
  expect(card).not.toBeNull();
  expect(card!.text).toContain('Processing failed');
  expect(card!.text).toContain('Transcribe');                                // the step the engine stopped at
  expect(card!.text).toContain('did not give a reason');                      // this fixture's engine error is empty
  expect(card!.retry && card!.settings).toBe(true);
  expect(card!.placeholders).toBe(0);                                        // no Decisions, Action items or Transcript card saying "appears after transcription"
  expect(card!.belowHead).toBe(true);
  expect(card!.activityBeside).toBe(true);                                   // Activity stands in the column beside it
  expect(card!.width).toBeGreaterThan(0.4);                                  // two of the three columns, not a strip
  expect(await noOverflow(browser)).toEqual({ page: 0, outside: [] });
});

test('failed meeting: the failure card sits beside Activity from 1100 px and above it below', async (ctx) => {
  const { browser } = ctx;
  for (const [size, beside] of [[LAPTOP, true], [WIDE, true], [SMALL, false], [{ width: 1099, height: 800 }, false], [{ width: 1100, height: 800 }, true]] as [Size, boolean][]) {
    await open(ctx, 'huge', 'library', size);
    const card = await failCard(browser);
    expect({ at: size.width, beside: card!.activityBeside, below: card!.activityBelow }).toEqual({ at: size.width, beside, below: !beside });
    expect(card!.placeholders).toBe(0);
    expect(await noOverflow(browser)).toEqual({ page: 0, outside: [] });
  }
});

test('failed meeting: the engine error is shown whole, wrapped inside the card, with no log invented for it', async (ctx) => {
  const { browser } = ctx;
  for (const size of [LAPTOP, WIDE, UHD, SMALL]) {
    await open(ctx, 'worst', 'library', size);
    await openMeeting(browser, 'failed');
    const card = await failCard(browser);
    expect(card).not.toBeNull();
    expect(card!.text).toContain('CUDA out of memory');
    expect(card!.text).toContain('mic.webm');                                 // the end of the message, so nothing was cut
    expect(card!.out).toBe(false);                                            // the data has no per-job log, so the card shows none
    expect(await noOverflow(browser)).toEqual({ page: 0, outside: [] });
  }
});

test('failed meeting: Retry in the card reprocesses it and Open settings goes to Settings', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openMeeting(browser, 'failed');
  await browser.locator('#main .c-fail [data-act="all"]').click();
  const sent = (await calls(browser)).filter((c) => c.method === 'POST' && c.path.endsWith('/process'));
  expect(sent).toHaveLength(1);
  await browser.locator('#main .c-fail [data-go="settings"]').click();
  expect(await browser.evaluate(() => location.hash)).toBe('#/settings');
});

test('a meeting that did not fail keeps its decisions, action items and transcript, and a running one is not a failure', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  expect(await failCard(browser)).toBeNull();                                // the newest meeting is a finished one
  await expect(browser.locator('#main .c-tr .tl').first()).toBeVisible();
  await expect(browser.locator('#main .c-dec')).toBeVisible();
  await expect(browser.locator('#main .c-act')).toBeVisible();
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.evaluate(() => { const row = [...document.querySelectorAll<HTMLElement>('#list .row .well.proc')][0].closest<HTMLElement>('.row')!; row.click(); return true; });
  await expect.poll(() => browser.evaluate(() => !document.querySelector('#main .loading') && !!document.querySelector('#main .c-head'))).toBe(true);
  expect(await failCard(browser)).toBeNull();                                // a running job is not a failure
});

// ---------------------------------------------------------------- 4. a library past 5,000 rows

/** What the list draws and how it sits in its scroller. `covered` is whether the drawn rows fill the viewport with no blank gap. */
const listState = (browser: Browser) => browser.evaluate(() => {
  const list = document.querySelector<HTMLElement>('#list')!, l = list.getBoundingClientRect();
  const drawn = [...list.children].filter((c) => !c.classList.contains('vs')) as HTMLElement[];   // `.vs` is a spacer that stands for the rows not drawn
  const rects = drawn.map((c) => c.getBoundingClientRect());
  const rows = [...list.querySelectorAll<HTMLElement>('.row')];
  const top = Math.min(...rects.map((r) => r.top)), bottom = Math.max(...rects.map((r) => r.bottom));
  const atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 2;
  return { rows: rows.length, children: list.children.length, covered: top <= l.top + 1 && bottom >= l.bottom - (atEnd ? 40 : 1), scrollTop: Math.round(list.scrollTop), scrollHeight: list.scrollHeight, atEnd,
    first: rows[0]?.dataset.id ?? null, last: rows[rows.length - 1]?.dataset.id ?? null, selected: list.querySelector<HTMLElement>('.row[aria-current="true"]')?.dataset.id ?? null,
    focused: (document.activeElement as HTMLElement | null)?.classList.contains('row') ? (document.activeElement as HTMLElement).dataset.id! : null };
});
const scrollListTo = async (browser: Browser, fraction: number) => {
  await browser.evaluate((f: number) => { const l = document.querySelector<HTMLElement>('#list')!; l.scrollTop = f * (l.scrollHeight - l.clientHeight); return true; }, fraction);
  await expect.poll(async () => (await listState(browser)).covered).toBe(true);
};

test('library of 20,000: the count reads whole, and only the rows on screen and a buffer are in the page', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'vast', 'library', LAPTOP);
  await expect(browser.locator('#library-count')).toHaveText('20,000 recordings');
  const s = await listState(browser);
  expect(s.rows).toBeGreaterThanOrEqual(8);
  expect(s.rows).toBeLessThanOrEqual(150);
  expect(s.children).toBeLessThanOrEqual(260);
  expect(s.covered).toBe(true);
  expect(s.scrollHeight).toBeGreaterThan(20000 * 40);                         // the scrollbar still stands for every row
});

test('library of 2,000 and below 5,000 rows: every row is drawn, as before', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'huge', 'library', LAPTOP);
  const s = await listState(browser);
  expect(s.rows).toBe(2000);
  expect(await browser.evaluate(() => document.querySelectorAll('#list > .vs').length)).toBe(0);   // no spacers: the plain list
});

test('library of 20,000: scrolling to the middle and to the end keeps the viewport filled, and the top comes back to the same first row', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'vast', 'library', LAPTOP);
  const top = await listState(browser);
  for (const f of [0.5, 0.97, 1]) {
    await scrollListTo(browser, f);
    const s = await listState(browser);
    expect(s.rows).toBeGreaterThanOrEqual(8);
    expect(s.rows).toBeLessThanOrEqual(150);
    expect(s.first).not.toBe(top.first);
  }
  expect((await listState(browser)).atEnd).toBe(true);
  await scrollListTo(browser, 0);
  expect((await listState(browser)).first).toBe(top.first);
});

test('library of 20,000: a row clicked after scrolling opens its meeting and stays marked as selected when scrolled away and back', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'vast', 'library', LAPTOP);
  await expect.poll(async () => (await listState(browser)).selected).not.toBeNull();   // the newest meeting is open on load
  await scrollListTo(browser, 0.3);
  const id = await browser.evaluate(() => {
    const l = document.querySelector<HTMLElement>('#list')!.getBoundingClientRect();
    const row = [...document.querySelectorAll<HTMLElement>('#list .row')].find((r) => { const b = r.getBoundingClientRect(); return b.top > l.top + 20 && b.bottom < l.bottom - 20; })!;
    row.click();
    return row.dataset.id!;
  });
  await expect.poll(() => browser.evaluate(() => !document.querySelector('#main .loading') && !!document.querySelector('#main .c-head'))).toBe(true);
  expect((await listState(browser)).selected).toBe(id);
  const titles = await browser.evaluate(() => ({ open: document.querySelector<HTMLTextAreaElement>('#title')!.value, row: document.querySelector('#list .row[aria-current="true"]')!.getAttribute('title') }));
  expect(titles.open).toBe(titles.row);                                       // the meeting that opened is the row that was clicked
  await scrollListTo(browser, 0);
  await scrollListTo(browser, 0.3);
  await expect.poll(async () => (await listState(browser)).selected).toBe(id);
});

test('library of 20,000: the arrow keys, Home, End and Enter move through the rows and open one', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'vast', 'library', LAPTOP);
  const start = await listState(browser);
  await browser.evaluate(() => { document.querySelector<HTMLElement>('#list .row')!.focus(); return true; });
  const ids = await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('#list .row')].slice(0, 4).map((r) => r.dataset.id!));
  for (let i = 1; i <= 3; i++) {
    await browser.keyboard.press('ArrowDown');
    expect((await listState(browser)).focused).toBe(ids[i]);
  }
  await browser.keyboard.press('ArrowUp');
  expect((await listState(browser)).focused).toBe(ids[2]);
  await browser.keyboard.press('End');
  await expect.poll(async () => { const s = await listState(browser); return s.atEnd && s.focused === s.last && s.covered; }).toBe(true);
  await browser.keyboard.press('Home');
  await expect.poll(async () => { const s = await listState(browser); return s.scrollTop === 0 && s.focused === start.first; }).toBe(true);
  await browser.keyboard.press('ArrowDown');
  const second = (await listState(browser)).focused!;
  await browser.keyboard.press('Enter');
  await expect.poll(async () => (await listState(browser)).selected).toBe(second);
});

test('library of 20,000: hovering a row swaps its length for the open and delete buttons', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'vast', 'library', LAPTOP);
  await scrollListTo(browser, 0.4);
  // A row that is on screen: the buffer above and below the view is drawn too, and hovering one of those would scroll the list.
  const id = await browser.evaluate(() => {
    const l = document.querySelector<HTMLElement>('#list')!.getBoundingClientRect();
    return [...document.querySelectorAll<HTMLElement>('#list .row')].find((r) => { const b = r.getBoundingClientRect(); return b.top > l.top + 20 && b.bottom < l.bottom - 20; })!.dataset.id!;
  });
  await browser.locator(`#list .row[data-id="${id}"]`).hover();
  const shown = await browser.evaluate((i: string) => { const r = document.querySelector<HTMLElement>(`#list .row[data-id="${i}"]`)!; return { actions: getComputedStyle(r.querySelector('.ra')!).display, length: getComputedStyle(r.querySelector('.rd')!).display }; }, id);
  expect(shown).toEqual({ actions: 'flex', length: 'none' });
});

test('library of 20,000: failed rows show their reason with Retry and Open settings, and running rows show their progress', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'vast', 'library', LAPTOP);
  // Walk the list a screen at a time until a failed row (one in 71), a running row (one in 211) and a queued row (one in 307) have been on screen.
  const seen = await browser.evaluate(async () => {
    const list = document.querySelector<HTMLElement>('#list')!;
    const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))));
    const found = { failed: null as null | { retry: boolean; settings: boolean; inside: boolean }, running: null as null | { bar: boolean; step: string }, queued: null as null | { bar: boolean; step: string } };
    for (let i = 0; i < 600 && !(found.failed && found.running && found.queued); i++) {
      const err = list.querySelector<HTMLElement>(':scope > li > .err');
      if (err && !found.failed) {
        const l = list.getBoundingClientRect(), e = err.getBoundingClientRect(), row = err.previousElementSibling as HTMLElement;
        found.failed = { retry: !!err.querySelector('[data-retry]'), settings: !!err.querySelector('[data-go="settings"]'), inside: e.left >= l.left && e.right <= l.right + 1 && !!row.closest('li') };
      }
      for (const proc of list.querySelectorAll<HTMLElement>('.row .well.proc')) {
        const row = proc.closest<HTMLElement>('.row')!, step = row.querySelector('.rm.step')?.textContent ?? '', kind = step === 'Queued' ? 'queued' : 'running';
        if (!found[kind]) found[kind] = { bar: !!row.querySelector('.prog b'), step };
      }
      list.scrollTop += list.clientHeight * 0.8;
      await frame();
    }
    return found;
  });
  expect(seen.failed).toEqual({ retry: true, settings: true, inside: true });
  expect(seen.running).toMatchObject({ bar: true });
  expect(seen.running!.step).toMatch(/%/);
  expect(seen.queued).toEqual({ bar: true, step: 'Queued' });
});
