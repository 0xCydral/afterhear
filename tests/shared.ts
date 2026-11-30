import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import type { App, Screen } from 'e2e';

export type Ctx = { app: App; screen: Screen; browser: Browser };
export type DataState = 'worst' | 'empty' | 'one' | 'huge' | 'vast' | 'extreme' | 'recording' | 'silent' | 'structured' | 'noactions' | 'offline' | 'offline-failed';
export type Theme = 'light' | 'dark';

export const DESKTOP = [
  { width: 2560, height: 1440 },
  { width: 1440, height: 900 },
  { width: 800, height: 600 },
];
export const THEMES: Theme[] = ['light', 'dark'];

/**
 * Opens one screen on fixture data. `?data=` makes ui/app.js read every GET from ui/dev/fixtures.js and refuse every write, so a
 * test never touches the real library. The first screen is drawn when the shell has its three bands and the engine state.
 */
export async function open({ app, browser }: Ctx, state: DataState, route: string, size: { width: number; height: number }, theme: Theme = 'light', extra = '') {
  await browser.emulateMedia({ colorScheme: theme });
  await browser.setViewport(size);
  await app.open(`/?data=${state}${extra}#/${route}`);
  await browser.evaluate(() => document.fonts.ready.then(() => true));
  await expect(browser.locator('#main')).toBeAttached();
  // The first screen is drawn when app.js says so: <html data-ready="1"> (set once startApp has painted the opening view).
  // Offline states never get there; they show the engine panel instead.
  if (state === 'offline' || state === 'offline-failed') { await expect(browser.locator('#offline')).toBeVisible(); return; }
  await expect.poll(() => browser.evaluate(() => document.documentElement.dataset.ready === '1' && !document.querySelector('#main .loading') && !!document.querySelector('#main > *') && !!document.querySelector('#list > *'))).toBe(true);
}

/** Every write the page attempted on fixture data: ui/dev/fixtures.js logs it before it answers or refuses. */
export type Call = { method: string; path: string; body: unknown };
export const calls = (browser: Browser): Promise<Call[]> => browser.evaluate(() => (globalThis as unknown as { __calls?: Call[] }).__calls ?? []);

/** Whether the nth match of a selector carries a class (this e2e version has no toHaveClass matcher). */
export const hasClass = (browser: Browser, selector: string, index: number, cls: string): Promise<boolean> =>
  browser.evaluate(([sel, i, c]: [string, number, string]) => document.querySelectorAll(sel)[i]?.classList.contains(c) ?? false, [selector, index, cls] as [string, number, string]);

/** A real click on the nth match, for targets a pointer cannot reach reliably (notches, chips under a scroller). */
export const clickNth = (browser: Browser, selector: string, index: number) =>
  browser.evaluate(([sel, i]: [string, number]) => { (document.querySelectorAll<HTMLElement>(sel)[i]).click(); return true; }, [selector, index] as [string, number]);

/** Opens the fixture meeting of one kind from the library list ('running' has a job; 'failed' carries the engine error). */
export async function openMeeting(browser: Browser, kind: 'running' | 'failed') {
  await browser.evaluate((k: string) => {
    const lis = [...document.querySelectorAll<HTMLElement>('#list > li')];
    const row = k === 'running' ? document.querySelector('.row .well.proc')?.closest<HTMLElement>('.row')
      : lis.find((li) => li.querySelector(':scope > .err'))?.querySelector<HTMLElement>('.row');
    row!.click();
    return true;
  }, kind);
  await expect.poll(() => browser.evaluate(() => !document.querySelector('#main .loading') && !!document.querySelector('#main .c-head'))).toBe(true);
}

/** Nothing sticks out of its card or past the window: the page does not scroll sideways, and no element leaves its card's edges
 *  unless a scroller of its own inside the card clips it. */
export function noOverflow(browser: Browser): Promise<{ page: number; outside: string[] }> {
  return browser.evaluate(() => {
    const page = Math.max(0, document.scrollingElement!.scrollWidth - innerWidth);
    const outside: string[] = [];
    for (const card of document.querySelectorAll('#main .card')) {
      const c = card.getBoundingClientRect();
      for (const el of card.querySelectorAll('*')) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || el.closest('[hidden],.sr,svg:not(:root) *')) continue;
        let clipped = false;
        for (let a = el.parentElement; a && a !== card; a = a.parentElement) if (getComputedStyle(a).overflowX !== 'visible') { clipped = true; break; }
        if (clipped) continue;
        if (r.right > c.right + 1 || r.left < c.left - 1) outside.push(`${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).split(' ')[0]} ${Math.round(r.left)}..${Math.round(r.right)} in ${Math.round(c.left)}..${Math.round(c.right)}`);
      }
    }
    return { page, outside: outside.slice(0, 8) };
  });
}

/**
 * WCAG contrast ratio, measured in the page: `text` is the element's text colour against its own background; `ring` is its focus
 * outline against what is behind the ring (the parent's background). Colours are read through a canvas, so oklch(), color-mix() and
 * custom properties all arrive as sRGB; translucent backgrounds are composited down the ancestor chain.
 */
export async function contrast(browser: Browser, selector: string, kind: 'text' | 'ring'): Promise<number> {
  return browser.evaluate(([sel, what]) => {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 1;
    const cx = cv.getContext('2d', { willReadFrequently: true })!;
    const rgba = (css: string): number[] => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = css; cx.fillRect(0, 0, 1, 1); return [...cx.getImageData(0, 0, 1, 1).data]; };
    const lin = (v: number) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const lum = (c: number[]) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const background = (from: Element | null): number[] => {
      const layers: number[][] = [];
      for (let n = from; n; n = n.parentElement) {
        const c = rgba(getComputedStyle(n).backgroundColor);
        if (c[3] > 0) layers.push(c);
        if (c[3] === 255) break;
      }
      let out = [255, 255, 255, 255];
      for (const c of layers.reverse()) { const a = c[3] / 255; out = [0, 1, 2].map((i) => c[i] * a + out[i] * (1 - a)).concat(255); }
      return out;
    };
    const el = document.querySelector(sel)!;
    const s = getComputedStyle(el);
    const fg = rgba(what === 'text' ? s.color : s.outlineColor);
    const bg = background(what === 'text' ? el : el.parentElement);
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  }, [selector, kind] as [string, string]);
}
