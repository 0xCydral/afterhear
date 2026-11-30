import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, calls, clickNth, contrast, hasClass, noOverflow, open, openMeeting } from './shared.ts';

// The v3 meeting view on fixture data (ui/dev/fixtures.js). The worst case's newest meeting is the one with six decisions, thirty
// action items, 300 transcript lines and three voices; every write the page attempts is logged in globalThis.__calls.

const LAPTOP = DESKTOP[1];
const WIDE = DESKTOP[0];

test('the header names the meeting, its status, its actions and Export notes', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('.c-head #title')).toBeVisible();
  await expect(browser.locator('.c-head .pill').first()).toContainText('Ready');
  await expect(browser.locator('.c-head [data-act="trim"]')).toContainText('Trim');
  await expect(browser.locator('.c-head [data-export]')).toContainText('Export notes');
  for (const act of ['all', 'asr', 'regen', 'index', 'open', 'delete']) await expect(browser.locator(`.c-head .tools [data-act="${act}"]`)).toHaveCount(1);
});

test('the player card draws a numbered notch per decision and a click on a notch seeks', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('#p-notches .n')).toHaveCount(6);
  await expect(browser.locator('#p-notches .n').first()).toHaveText('1');
  await expect(browser.locator('#p-topics')).toBeAttached();
  await clickNth(browser, '#p-notches .n', 2);
  const at = await browser.evaluate(() => document.querySelector('#p-notches .n:nth-child(3)')!.getAttribute('data-t'));
  const clock = (t: number) => { const s = Math.floor(t), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`; };
  await expect(browser.locator('#pl-pos')).toHaveText(clock(Number(at)));
});

test('decisions are numbered and each timestamp chip seeks the player', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('.c-dec .li')).toHaveCount(6);
  await expect(browser.locator('.c-dec .li .n-i').first()).toHaveText('1');
  await clickNth(browser, '.c-dec .li .ts', 1);
  const chip = await browser.evaluate(() => document.querySelectorAll('.c-dec .li .ts')[1].textContent);
  await expect(browser.locator('#pl-pos')).toHaveText(chip!);
});

test('an action item checkbox sends actionsDone and strikes the item through', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('.c-act .li.done')).toHaveCount(1);      // fixture: item 1 is done
  expect(await hasClass(browser, '.c-act .li', 0, 'done')).toBe(false);
  await clickNth(browser, '.c-act .ck', 0);
  await expect.poll(() => hasClass(browser, '.c-act .li', 0, 'done')).toBe(true);
  await expect(browser.locator('.c-act .ck').first()).toHaveAttribute('aria-checked', 'true');
  const sent = (await calls(browser)).filter((c) => c.method === 'PATCH');
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toEqual({ actionsDone: [0, 1] });
  const struck = await browser.evaluate(() => getComputedStyle(document.querySelector('.c-act .li.done p')!).textDecorationLine);
  expect(struck).toContain('line-through');
  await clickNth(browser, '.c-act .ck', 0);                              // and back
  expect(((await calls(browser)).filter((c) => c.method === 'PATCH')[1]).body).toEqual({ actionsDone: [1] });
});

test('the owner is "You" on the owner\'s own items and nobody is named otherwise', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const subs = await browser.evaluate(() => [...document.querySelectorAll('.c-act .li')].map((li) => li.querySelector('.sub')?.textContent?.trim() ?? ''));
  expect(subs.some((s) => s === 'You')).toBe(true);
  expect(subs.some((s) => s === '')).toBe(true);
  expect(subs.every((s) => s === '' || s === 'You')).toBe(true);
});

test('the transcript has time-first rows, a talk-time bar and a speaker filter', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await expect(browser.locator('.c-tr .tl').first()).toBeVisible();
  await expect(browser.locator('.c-tr .talk')).toContainText('from transcript');
  const all = await browser.evaluate(() => document.querySelectorAll('.c-tr .tl').length);
  await browser.locator('.c-tr [data-spk="you"]').tap();
  const you = await browser.evaluate(() => [...document.querySelectorAll('.c-tr .tl')].map((r) => r.querySelector('.who')?.textContent?.trim().split(' ')[0]));
  expect(you.length).toBeGreaterThan(0);
  expect(you.length).toBeLessThan(all);
  expect(you.every((w) => w === 'You')).toBe(true);
  await browser.locator('.c-tr [data-spk="others"]').tap();
  const others = await browser.evaluate(() => [...document.querySelectorAll('.c-tr .tl')].map((r) => r.querySelector('.who')?.textContent?.trim().split(' ')[0]));
  expect(others.includes('You')).toBe(false);
  expect(others.length + you.length).toBe(all);
  await browser.locator('.c-tr [data-spk="all"]').tap();
  await clickNth(browser, '.c-tr .tl .ts', 3);
  const t = await browser.evaluate(() => document.querySelectorAll('.c-tr .tl .ts')[3].textContent);
  await expect(browser.locator('#pl-pos')).toHaveText(t!);
});

test('the talk-time bar adds up from the transcript segments', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const g = await browser.evaluate(() => {
    const pct = [...document.querySelectorAll('.c-tr .talk .who b')].map((b) => parseInt(b.textContent ?? '0', 10));
    const label = document.querySelector('.c-tr .talk')!.getAttribute('aria-label') ?? '';
    return { pct, label };
  });
  expect(g.pct).toHaveLength(2);
  expect(g.pct[0] + g.pct[1]).toBeGreaterThanOrEqual(99);
  expect(g.pct[0] + g.pct[1]).toBeLessThanOrEqual(101);
  expect(g.label).toContain('Talk time from transcript');
});

test('Edit names names a voice, sends speakers and relabels the transcript', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-tr .edn').tap();
  await expect(browser.locator('#names')).toBeVisible();
  await expect(browser.locator('#names .vr')).toHaveCount(3);                    // You (locked) + two other voices
  await expect(browser.locator('#names .vr:first-child .fld')).toBeDisabled();
  await browser.locator('#names [data-voice="2"]').fill('Michael');
  await browser.locator('#names [data-save-names]').tap();
  const sent = (await calls(browser)).filter((c) => c.method === 'PATCH' && (c.body as any).speakers);
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toEqual({ speakers: { '0': 'Rafael', '2': 'Michael' } });
  await expect(browser.locator('#names')).not.toBeVisible();
  const names = await browser.evaluate(() => [...new Set([...document.querySelectorAll('.c-tr .tl .who')].map((w) => w.textContent?.trim().replace(/\s*[A-Z]{2}$/, '')))]);
  expect(names).toContain('Michael');
});

test('Ask sends the question with this meeting\'s rid and cites the moments as chips that seek', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-ask #ask-q').fill('When do we migrate the API?');
  await browser.locator('.c-ask [data-ask]').tap();
  await expect(browser.locator('.c-ask .ans .cite')).toHaveCount(2);
  const sent = (await calls(browser)).filter((c) => c.path === '/api/ask');
  expect(sent).toHaveLength(1);
  const rid = await browser.evaluate(() => decodeURIComponent(location.hash.replace('#/r/', '')));
  expect(sent[0].body).toEqual({ question: 'When do we migrate the API?', rid });
  await clickNth(browser, '.c-ask .ans .cite', 1);
  await expect(browser.locator('#pl-pos')).toHaveText('13:06');
});

test('a running job shows its steps, chunk progress and a Cancel that calls the engine', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openMeeting(browser, 'running');
  await expect(browser.locator('.c-head .pill').first()).toContainText('Transcribing');
  await expect(browser.locator('.c-jobs .jstep')).toHaveCount(3);
  await expect(browser.locator('.c-jobs .jstep.run')).toContainText('chunk 38 of 60');
  await expect(browser.locator('.c-dec')).toContainText('appear after transcription');
  expect(await hasClass(browser, '.c-ask .askbar', 0, 'off')).toBe(true);
  await browser.locator('.c-jobs [data-act="cancel"]').tap();
  const sent = (await calls(browser)).filter((c) => c.method === 'POST' && c.path.endsWith('/cancel'));
  expect(sent).toHaveLength(1);
  await expect(browser.locator('#toast')).toContainText('Cancelling');
});

test('the 60-tile chunk grid shows only from 2200 px up', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', WIDE);
  await openMeeting(browser, 'running');
  await expect(browser.locator('.c-chunks .tile')).toHaveCount(60);
  await expect(browser.locator('.c-chunks')).toBeVisible();
  await expect(browser.locator('.c-chunks .tile.r')).toContainText('38');
  await browser.setViewport(LAPTOP);
  await expect(browser.locator('.c-chunks')).not.toBeVisible();
  await expect(browser.locator('.chunkbox')).toBeVisible();
});

for (const size of [LAPTOP, WIDE]) {
  test(`the meeting leaves nothing past its cards and no sideways scroll, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    expect(await noOverflow(browser)).toEqual({ page: 0, outside: [] });
    await expect(browser.locator('.c-act .li')).toHaveCount(30);      // every item is there; the list scrolls inside its card
    const scrolls = await browser.evaluate(() => { const ol = document.querySelector('.c-act ol')!; return ol.scrollHeight > ol.clientHeight; });
    expect(scrolls).toBe(true);
  });
}

test('light theme: body text on the cards reads at 4.5:1 or better', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP, 'light');
  for (const sel of ['.c-dec .li p', '.c-act .li p', '.c-act .li .sub', '.c-tr .tl p', '.c-tr .talk', '.c-ask .ch .sub', '.c-jobs .jobs li span', '.c-head .h-meta .m']) {
    const ratio = await contrast(browser, sel, 'text');
    expect(ratio, sel).toBeGreaterThanOrEqual(4.5);
  }
});

test('a short meeting with no decision and no action items says so in both cards', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', 'library', LAPTOP);
  await expect(browser.locator('.c-dec')).toContainText('No decisions');
  await expect(browser.locator('.c-act .li')).toHaveCount(0);
  await expect(browser.locator('.c-act')).toContainText('No action items');
});

test('a failed meeting says why and offers Retry in its header', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await openMeeting(browser, 'failed');
  await expect(browser.locator('.c-head .pill').first()).toContainText('Failed');
  await expect(browser.locator('#banner')).toContainText('CUDA out of memory');
  await expect(browser.locator('#banner [data-act="all"]')).toBeVisible();
  expect(await noOverflow(browser)).toEqual({ page: 0, outside: [] });   // the long engine error and device names wrap inside their cards
});

// ---- behaviours carried over from the discarded design's suites, against the v3 DOM ----

const row = async (browser: Parameters<typeof clickNth>[0], index: number) => {
  await clickNth(browser, '#list .row', index);
  await expect.poll(() => browser.evaluate((i: number) => document.querySelectorAll('#list .row')[i].getAttribute('aria-current') === 'true' && !document.querySelector('#main .loading') && !!document.querySelector('#main .c-head'), index)).toBe(true);
};

test('the title field stops at 120 characters, shows a longer existing name whole, and a rename sends the new name', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const field = await browser.evaluate(() => { const t = document.querySelector<HTMLTextAreaElement>('#title')!; return { max: t.maxLength, length: t.value.length, whole: t.scrollHeight <= t.clientHeight + 1 }; });
  expect(field.max).toBe(120);
  expect(field.length).toBeGreaterThan(120);
  expect(field.whole).toBe(true);
  await browser.locator('#title').fill('Weekly sync');
  await browser.keyboard.press('Enter');
  const sent = (await calls(browser)).filter((c) => c.method === 'PATCH' && (c.body as { name?: string }).name);
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toEqual({ name: 'Weekly sync' });
  await expect(browser.locator('#list .row[aria-current="true"] .rt')).toHaveText('Weekly sync');
});

test('the waveform is the same on every reselection of a meeting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const bars = () => browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('#p-wave i')].map((i) => i.getAttribute('style')).join('|'));
  const first = await bars();
  expect(first.length).toBeGreaterThan(500);
  await row(browser, 4);
  expect(await bars()).not.toBe(first);
  await row(browser, 0);
  expect(await bars()).toBe(first);
});

test('structured decision times win over the transcript notes, and untrusted markup stays inert', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'structured', 'library', LAPTOP);
  await expect(browser.locator('.c-dec .li')).toHaveCount(1);
  await expect(browser.locator('.c-dec .li p')).toContainText('Structured <img src=x onerror="window.fixtureInjected=true"> decision');
  await expect(browser.locator('.c-dec .li .ts')).toHaveText('1:15');
  const g = await browser.evaluate(() => ({ injected: (globalThis as unknown as { fixtureInjected?: boolean }).fixtureInjected === true, imgs: document.querySelectorAll('#main img').length, scripts: document.querySelectorAll('#main script').length }));
  expect(g).toEqual({ injected: false, imgs: 0, scripts: 0 });
});

test('a meeting whose decisions carry no time lists them with no chip and draws no notch', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await row(browser, 10);                                  // the "gaps" meeting: decisions without a time
  await expect(browser.locator('#list .row[aria-current="true"] .rm')).toContainText('gaps');
  expect(await browser.evaluate(() => document.querySelectorAll('.c-dec .li').length)).toBeGreaterThan(0);
  await expect(browser.locator('.c-dec .li .ts')).toHaveCount(0);
  await expect(browser.locator('#p-notches .n')).toHaveCount(0);
});

test('a dead mic is flagged in the library row and in the meeting banner', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await row(browser, 9);                                   // the "deadmic" meeting
  await expect(browser.locator('#list .row[aria-current="true"] .amb')).toContainText('Mic: no audio');
  await expect(browser.locator('#banner .banner.warn')).toContainText('Mic: no audio');
});

test('the speed control cycles 1×, 1.25×, 1.5× and the scrubber range moves the position', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', 'library', LAPTOP);
  await expect(browser.locator('#pl-pos')).toHaveText('0:00');
  await expect(browser.locator('#pl-rate')).toContainText('1×');
  await browser.locator('#pl-rate').tap();
  await expect(browser.locator('#pl-rate')).toContainText('1.25×');
  await browser.locator('#pl-rate').tap();
  await expect(browser.locator('#pl-rate')).toContainText('1.5×');
  await browser.evaluate(() => { const r = document.querySelector<HTMLInputElement>('#pl-seek')!; r.value = '500'; r.dispatchEvent(new Event('input', { bubbles: true })); return true; });
  await expect(browser.locator('#pl-pos')).toHaveText('2:06');   // half of 4:12
});

test('a timestamp chip moves the transcript to that line and marks it current', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await clickNth(browser, '.c-dec .li .ts', 3);
  const g = await browser.evaluate(() => {
    const t = Number(document.querySelectorAll('.c-dec .li .ts')[3].getAttribute('data-t'));
    const cur = document.querySelector<HTMLElement>('#tls .tl.cur');
    return { t, cur: cur ? Number(cur.dataset.t) : -1 };
  });
  expect(g.cur).toBeGreaterThan(-1);
  expect(g.cur).toBeLessThanOrEqual(g.t);
  expect(g.t - g.cur).toBeLessThan(120);                   // the line said at or just before the chip's time
});

test('the topics are captions under the waveform, one per stretch of the meeting', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const n = await browser.evaluate(() => [...document.querySelectorAll('#p-topics span')].filter((s) => (s.textContent ?? '').trim().length > 2).length);
  expect(n).toBeGreaterThanOrEqual(4);
});

for (const size of [LAPTOP, WIDE]) {
  test(`the topic captions are one line each and none is narrower than 6rem, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    // A normal meeting shows its topic names; the crowded worst case is pinned in v3-breakui (every topic reachable, own stretch only).
    await open(ctx, 'one', 'library', size);
    const g = await browser.evaluate(() => {
      const shown = [...document.querySelectorAll<HTMLElement>('#p-topics span')].filter((s) => !s.classList.contains('mute'));
      return {
        n: shown.length,
        tall: shown.filter((s) => s.getBoundingClientRect().height > parseFloat(getComputedStyle(s).lineHeight) * 1.6).map((s) => s.textContent),
        narrow: shown.filter((s) => s.getBoundingClientRect().width < 6 * parseFloat(getComputedStyle(document.documentElement).fontSize) - 1).map((s) => s.textContent),
      };
    });
    expect(g.n).toBeGreaterThanOrEqual(1);
    expect(g.tall).toEqual([]);
    expect(g.narrow).toEqual([]);
  });
}

test('the meeting Ask card puts the Try chips right under the question box, 2560x1440', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', WIDE);
  const gap = await browser.evaluate(() => document.querySelector('.c-ask .sugg button')!.getBoundingClientRect().top - document.querySelector('.c-ask .askbar')!.getBoundingClientRect().bottom);
  expect(gap).toBeLessThanOrEqual(24);
});

test('the Ask suggestions are whole questions, none ends on a dangling article or preposition', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const texts = await browser.evaluate(() => [...document.querySelectorAll('.c-ask .sugg [data-ask-q]')].map((b) => b.textContent!.trim()));
  expect(texts.length).toBeGreaterThanOrEqual(2);
  expect(texts.filter((t) => /\s(de|del|la|el|en|y|a|con|por|para|los|las|the|of|a|an|to|in|and)\??$/i.test(t))).toEqual([]);
  await browser.locator('.c-ask .sugg [data-ask-q]').first().tap();
  await expect(browser.locator('#ask-q')).toHaveValue(texts[0]);
});

test('the Activity card never shows a title with its facts cut off, at either size', async (ctx) => {
  const { browser } = ctx;
  for (const size of [LAPTOP, WIDE]) {
    await open(ctx, 'worst', 'library', size);
    const g = await browser.evaluate(() => [...document.querySelectorAll('.eng-b')].map((b) => {
      const box = b.getBoundingClientRect(), dl = b.querySelector('dl.facts');
      if (!dl) return 'no facts';
      if (getComputedStyle(b).display === 'none') return 'hidden';   // left out when the cell is too short: fine, a stub is not
      const last = dl.lastElementChild!.getBoundingClientRect();
      return last.bottom <= box.bottom + 1 && box.height > 60 ? 'whole' : `clipped ${Math.round(last.bottom - box.bottom)}px`;
    }));
    expect(g.filter((s) => s.startsWith('clipped')), `${size.width}`).toEqual([]);
  }
});

test('each header action keeps its API call: reprocess, re-transcribe, regenerate, reindex, open folder', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  const want: Record<string, unknown> = {
    all: { steps: null, force: true },
    asr: { steps: ['asr', 'merge', 'postprocess', 'index'], force: true },
    regen: { steps: ['postprocess', 'index'], force: true },
    index: { steps: ['index'], force: false },
  };
  for (const [act, body] of Object.entries(want)) {
    const before = (await calls(browser)).length;
    await browser.locator(`.c-head .tools [data-act="${act}"]`).tap();
    await expect.poll(async () => (await calls(browser)).length).toBeGreaterThan(before);
    const last = (await calls(browser)).at(-1)!;
    expect(last.method).toBe('POST');
    expect(last.path).toMatch(/\/api\/recordings\/[^/]+\/process$/);
    expect(last.body).toEqual(body);
  }
  await browser.locator('.c-head .tools [data-act="open"]').tap();
  await expect.poll(async () => (await calls(browser)).at(-1)?.path ?? '').toMatch(/\/open$/);
});

// v3 (U3): the delete dialog is titled "Delete this meeting?", and Trim opens a panel on the player instead of a toast and a second confirmation
// (the panel's own tests are in v3-dialogs.e2e.ts); this test keeps the rule that nothing is sent until the owner confirms.
test('Delete asks first and sends nothing on Cancel; Trim opens its panel and sends nothing until Trim is pressed', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', 'library', LAPTOP);
  await browser.locator('.c-head [data-act="delete"]').tap();
  await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
  await expect(browser.locator('#confirm-title')).toHaveText('Delete this meeting?');
  await browser.locator('#confirm .btn.ghost').tap();
  expect((await calls(browser)).filter((c) => c.method === 'DELETE')).toHaveLength(0);
  await browser.locator('.c-head [data-act="trim"]').tap();
  await expect(browser.locator('.c-head .trim')).toBeVisible();
  expect((await calls(browser)).filter((c) => c.path.endsWith('/trim'))).toHaveLength(0);
});

for (const size of [LAPTOP, WIDE]) {
  test(`the cards keep their order: header, then decisions beside action items, then transcript and Ask, ${size.width}x${size.height}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'worst', 'library', size);
    const r = await browser.evaluate(() => {
      document.getAnimations().filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime))).forEach((a) => a.finish());   // the cards rise in on staggered delays; measure where they settle
      const b = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      const [head, dec, act, tr, ask] = ['.c-head', '.c-dec', '.c-act', '.c-tr', '.c-ask'].map(b);
      return { decAboveHead: dec.top >= head.bottom - 1, actBesideDec: act.left >= dec.right - 1 && Math.abs(act.top - dec.top) < 2, askBelowDec: ask.top >= dec.bottom - 1, trAfterHead: tr.top >= head.top,
        at: [dec, act, ask].map((x) => `${Math.round(x.left)},${Math.round(x.top)},${Math.round(x.right)},${Math.round(x.bottom)}`).join(' | ') };
    });
    const { at, ...order } = r;
    expect(order, at).toEqual({ decAboveHead: true, actBesideDec: true, askBelowDec: true, trAfterHead: true });
  });
}
