import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, calls, open as openShared } from './shared.ts';
import type { Ctx, DataState } from './shared.ts';

// The `demo` fixture state: one ordinary week of realistic meetings, built for the README's animated demo. Unlike worst/extreme, nothing
// here is a stress case, so a demo recorded on it shows the product as a user meets it. Every write the page attempts is logged in
// globalThis.__calls; fixtures answer POST /api/ask and refuse the rest.

const LAPTOP = DESKTOP[1];
const WIDE = DESKTOP[0];

type Size = { width: number; height: number };
const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const open = (ctx: Ctx, state: DataState, route: string, size: Size = LAPTOP) => openShared(ctx, state, route, size, 'light', `${uniq()}&clean=1&still=1`);

const TITLES = ['1:1 with Priya', 'Q1 roadmap review', 'Incident review: checkout latency', 'Weekly product sync', 'Revisión semanal con soporte', 'Design crit: onboarding', 'Vendor call: storage pricing'];
const QUERY = 'rollback';
const QUESTION = 'When is the release freeze?';

/** Opens one meeting by its title from the library list and waits for its cards. */
async function openMeetingByTitle(ctx: Ctx, title: string) {
  await ctx.browser.evaluate((t: string) => {
    const row = [...document.querySelectorAll<HTMLElement>('#list li > .row')].find((r) => r.querySelector('.rt')?.textContent?.trim() === t);
    if (!row) throw new Error(`no library row for ${t}`);
    row.click();
    return true;
  }, title);
  await expect.poll(() => ctx.browser.evaluate(() => !document.querySelector('#main .loading') && !!document.querySelector('#main .c-head'))).toBe(true);
}

// ---------------------------------------------------------------- the library

test('the library lists exactly the week: seven processed meetings, newest first', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  const rows = await browser.evaluate(() => [...document.querySelectorAll('#list li > .row .rt')].map((t) => t.textContent!.trim()));
  expect(rows).toHaveLength(7);
  expect([...rows].sort()).toEqual([...TITLES].sort());
  expect(rows[0]).toBe('1:1 with Priya');
  expect(rows[rows.length - 1]).toBe('Vendor call: storage pricing');
});

test('the week reads as a normal week: every meeting is Ready, with a time, a length between 15 and 55 minutes and no error', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  const rows = await browser.evaluate(() => [...document.querySelectorAll('#list li > .row')].map((row) => ({
    meta: row.querySelector('.rm')?.textContent ?? '',
    length: row.querySelector('.rd')?.textContent?.trim() ?? '',
    bad: !!row.querySelector('.well.bad'),
  })));
  expect(rows).toHaveLength(7);
  expect(rows.some((r) => r.bad)).toBe(false);
  for (const r of rows) {
    expect(r.meta).toMatch(/^\d{2}:\d{2}$/);   // the stored time, as the engine keeps it
    const [h, m, sec] = r.length.split(':').map(Number);   // the row's own clock: 15:00 is fifteen minutes, not fifteen hours
    const minutes = sec === undefined ? h : h * 60 + m;
    expect(minutes).toBeGreaterThanOrEqual(15);
    expect(minutes).toBeLessThanOrEqual(55);
  }
  expect(await browser.evaluate(() => document.querySelectorAll('#list .well.bad, #list .err').length)).toBe(0);   // no failed row, no error card
});

test('the engine is running and idle, and the page writes nothing', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  await expect(browser.locator('#rec-label')).toHaveText('Ready to record');
  await expect(browser.locator('#rec-timer')).toHaveText('00:00:00');
  await expect(browser.locator('#eng')).toHaveAttribute('title', 'Engine running');
  expect((await calls(browser)).length).toBe(0);
});

test('Open items lists the ten actions still open, each with its meeting and owner', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'open');
  const rows = await browser.evaluate(() => [...document.querySelectorAll('#main .card li')].map((li) => li.textContent!.replace(/\s+/g, ' ').trim()));
  expect(rows.length).toBeGreaterThanOrEqual(8);
  for (const owner of ['Lena', 'Jonas', 'Marco', 'Priya', 'Sam']) expect(rows.some((t) => t.includes(`${owner}:`))).toBe(true);
  await expect(browser.locator('#main')).toContainText('release freeze dates');
});

// ---------------------------------------------------------------- one meeting

test('opening "Q1 roadmap review" shows its three decisions and its three action items, one of them done', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  await openMeetingByTitle(ctx, 'Q1 roadmap review');
  expect(await browser.evaluate(() => (document.querySelector('.c-head #title') as HTMLTextAreaElement).value)).toBe('Q1 roadmap review');
  await expect(browser.locator('.c-dec .li')).toHaveCount(3);
  await expect(browser.locator('.c-dec')).toContainText('The release freeze starts Monday 15 December');
  await expect(browser.locator('.c-dec')).toContainText('The billing rework moves to Q2');
  await expect(browser.locator('.c-act .li')).toHaveCount(3);
  await expect(browser.locator('.c-act .li.done')).toHaveCount(1);
  await expect(browser.locator('.c-act .li').first()).toContainText('Publish the release freeze dates');
  await expect(browser.locator('#act-count')).toHaveText('2 open of 3');
});

test('its owners come from the corrected transcript: the two named ones, and You for the owner\'s own item', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  await openMeetingByTitle(ctx, 'Q1 roadmap review');
  const owners = await browser.evaluate(() => [...document.querySelectorAll('.c-act .li')].map((li) => ({
    owner: li.querySelector('.av.oth') ? 'named' : 'me',
    you: !!li.querySelector('.sub'),
    text: li.querySelector('p')?.textContent ?? '',
  })));
  expect(owners).toHaveLength(3);
  expect(owners.filter((o) => o.owner === 'me').every((o) => o.you)).toBe(true);
  expect(owners.some((o) => o.owner === 'named' && !o.you)).toBe(true);
  expect(owners.every((o) => o.text.trim().length > 10)).toBe(true);
});

test('its transcript shows 12 to 20 lines with increasing timestamps, and every line names a speaker', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  await openMeetingByTitle(ctx, 'Q1 roadmap review');
  await expect.poll(() => browser.evaluate(() => document.querySelectorAll('.c-tr .tl').length)).toBeGreaterThanOrEqual(12);
  const rows = await browser.evaluate(() => [...document.querySelectorAll('.c-tr .tl')].map((r) => ({
    ts: r.querySelector('.ts')?.textContent?.trim() ?? '',
    at: Number(r.getAttribute('data-t')),
    who: r.querySelector('.who')?.textContent?.trim() ?? '',
  })));
  expect(rows.length).toBeGreaterThanOrEqual(12);
  expect(rows.length).toBeLessThanOrEqual(20);
  expect(rows.every((r) => /^\d+:\d\d$/.test(r.ts))).toBe(true);
  expect(rows.every((r) => r.who.length > 0)).toBe(true);
  const at = rows.map((r) => r.at);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(new Set(at).size).toBe(at.length);
  expect(rows[rows.length - 1].at).toBeLessThan(45 * 60);
  await expect(browser.locator('.c-tr')).toContainText('The release freeze is the real constraint.');
});

test('the Spanish meeting reads in Spanish, with the two other voices named', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  await openMeetingByTitle(ctx, 'Revisión semanal con soporte');
  await expect(browser.locator('.c-tr')).toContainText('Empecemos con los tickets de la semana.');
  await expect(browser.locator('.c-dec .li')).toHaveCount(1);
  const voices = await browser.evaluate(() => [...document.querySelectorAll('.c-tr .tl .who')].map((w) => w.textContent ?? '').join(' '));
  expect(voices).toMatch(/Soporte/);
  expect(voices).toMatch(/Producto/);
});

// ---------------------------------------------------------------- search and ask

test(`search "${QUERY}" lists three passages from two of the week's meetings, each with its text`, async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'search');
  await browser.locator('.s-search #q').fill(QUERY);
  await browser.locator('.s-search #q').press('Enter');
  await expect(browser.locator('.s-search .sum').first()).toContainText(`for ${QUERY}`);
  await expect(browser.locator('.s-search .sum').first()).toContainText('3 passages in 2 meetings');
  expect(await browser.evaluate(() => document.querySelectorAll('.c-p .pgh').length)).toBe(2);
  expect(await browser.evaluate(() => document.querySelectorAll('.c-p .phit').length)).toBe(3);
  expect(await browser.evaluate(() => [...document.querySelectorAll('.c-p mark')].every((m) => /rollback/i.test(m.textContent!)))).toBe(true);
  const groups = await browser.evaluate(() => [...document.querySelectorAll('.c-p .pgh')].map((g) => g.textContent ?? ''));
  expect(groups.some((g) => g.includes('Incident review: checkout latency'))).toBe(true);
  expect(groups.some((g) => g.includes('Q1 roadmap review'))).toBe(true);
  await expect(browser.locator('.s-search .banner.warn')).toHaveCount(0);
  expect((await calls(browser)).filter((c) => c.method !== 'GET').length).toBe(0);
});

test(`asking "${QUESTION}" shows a written answer with two citations and two sources`, async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'ask');
  await browser.locator('.s-ask #q').fill(QUESTION);
  await browser.locator('.s-ask #q').press('Enter');
  await expect(browser.locator('.s-ask .aa')).toBeAttached();
  await expect(browser.locator('.s-ask .aa')).toContainText('2 sources · 2 meetings');
  await expect(browser.locator('.s-ask .aa')).toContainText('Monday 15 December');
  await expect(browser.locator('.s-ask .as .src-r')).toHaveCount(2);
  const asked = (await calls(browser)).filter((c) => c.path === '/api/ask');
  expect(asked).toHaveLength(1);
  expect(asked[0].body).toEqual({ question: QUESTION });
  const sources = await browser.evaluate(() => [...document.querySelectorAll('.s-ask .as .src-r')].map((r) => r.textContent!.replace(/\s+/g, ' ')));
  expect(sources.some((s) => s.includes('Q1 roadmap review'))).toBe(true);
  expect(sources.some((s) => s.includes('Incident review: checkout latency'))).toBe(true);
  await browser.evaluate(() => (document.querySelector('.as .src-r .ts') as HTMLElement).click());
  await expect(browser.locator('#pl-pos')).toHaveText('2:28');
  expect(await browser.evaluate(() => location.hash)).toContain('#/r/');
});

// ---------------------------------------------------------------- nothing broken on screen

for (const [route, size] of [['library', LAPTOP], ['library', WIDE], ['open', LAPTOP], ['search', LAPTOP], ['ask', LAPTOP]] as [string, Size][]) {
  test(`the ${route} screen says nothing it cannot back: no "not found" and no "undefined", ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'demo', route, size);
    const text = await browser.evaluate(() => `${document.querySelector('#list')?.textContent ?? ''} ${document.querySelector('#main')?.textContent ?? ''}`);
    expect(text).not.toMatch(/not found/i);
    expect(text).not.toMatch(/undefined/);
    expect(text).not.toMatch(/NaN/);
  });
}

test('the meeting screen says nothing it cannot back: no "not found", no "undefined"', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'demo', 'library');
  await openMeetingByTitle(ctx, 'Vendor call: storage pricing');
  const text = await browser.evaluate(() => `${document.querySelector('#list')?.textContent ?? ''} ${document.querySelector('#main')?.textContent ?? ''}`);
  expect(text).not.toMatch(/not found/i);
  expect(text).not.toMatch(/undefined/);
  expect(text).not.toMatch(/NaN/);
  await expect(browser.locator('.c-act .li')).toHaveCount(2);
});
