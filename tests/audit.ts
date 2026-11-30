// What a user sees, measured. Each check reads the page's own boxes and styles in the browser and returns what is wrong,
// so a test is one `toEqual(CLEAN)` and a failure names the offender. The method is Forma's tests/e2e/phone.ts.
import type { Browser } from '@e2e-dev/web';

/**
 * The text an audit lets be cut with an ellipsis, each with its full text in `title`: the device name on the recording card
 * (a device name is unbounded; the card's switch row keeps one line). Nothing else may be cut.
 */
export const MAY_ELLIPSIZE = '.chan-head span';

/** Wider than the screen: the page scrolls sideways. */
export function pageOverflow(browser: Browser): Promise<number> {
  return browser.evaluate(() => document.scrollingElement!.scrollWidth - innerWidth);
}

/** Visible elements that stick out past the right or left edge of the window, unless a scroller clips them on purpose. */
export function offViewport(browser: Browser): Promise<string[]> {
  return browser.evaluate(() => {
    const out = new Set<string>();
    for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || (r.width <= 1 && r.height <= 1)) continue;
      if (r.right <= innerWidth + 1 && r.left >= -1) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || el.closest('[hidden],[inert],.sr,svg:not(:root) *, dialog:not([open])')) continue;
      let clipped = false;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        if (getComputedStyle(a).overflowX !== 'visible') { clipped = true; break; }
      }
      if (!clipped) out.add(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} ${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    return [...out].slice(0, 12);
  });
}

/** Controls a finger cannot hit reliably: visible links, buttons, fields and switches under 44 by 44 px. */
export function smallTargets(browser: Browser): Promise<string[]> {
  return browser.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab]')) {
      // A switch is a hidden checkbox inside a drawn label: the label is what a finger hits.
      const box = el instanceof HTMLInputElement && el.type === 'checkbox' ? (el.closest('label') ?? el) : el;
      const r = box.getBoundingClientRect();
      const cs = getComputedStyle(box);
      if (r.width === 0 || r.height === 0 || cs.visibility === 'hidden' || box.closest('[hidden],[inert],[aria-hidden="true"],dialog:not([open])')) continue;
      // A thin control (a switch, a notch on the scrubber) gets its hit area from an absolutely positioned ::before or ::after:
      // that is what a finger lands on, so it counts toward the size.
      let w = r.width, h = r.height;
      for (const pseudo of ['::before', '::after'] as const) {
        const p = getComputedStyle(box, pseudo);
        if (p.content !== 'none' && p.position === 'absolute') { w = Math.max(w, parseFloat(p.width) || 0); h = Math.max(h, parseFloat(p.height) || 0); }
      }
      if (w < 43.5 || h < 43.5) {
        const label = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 30) || el.id || el.tagName;
        out.push(`${label} ${Math.round(w)}x${Math.round(h)}`);
      }
    }
    return out;
  });
}

/** Text drawn under 12 px. */
export function tinyText(browser: Browser): Promise<string[]> {
  return browser.evaluate(() => {
    const out = new Set<string>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.textContent ?? '').trim();
      const p = n.parentElement;
      if (!t || !p || p.closest('[hidden],.sr,[inert],style,script,title')) continue;
      const cs = getComputedStyle(p);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const px = parseFloat(cs.fontSize);
      if (px < 11.99) out.add(`${t.slice(0, 24)} ${px.toFixed(1)}px`);
    }
    return [...out];
  });
}

/** Text a reader cannot finish: an ellipsis, a line clamp, or a string the code shortened with "…". */
export function cutText(browser: Browser): Promise<string[]> {
  return browser.evaluate((allowed: string) => {
    const out = new Set<string>();
    const spared = (el: Element) => !!el.closest('[hidden],.sr,[inert]') || !!el.closest(allowed);
    for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || spared(el) || !(el.textContent ?? '').trim()) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const ellipsis = cs.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1;
      const clamp = cs.getPropertyValue('-webkit-line-clamp') && cs.getPropertyValue('-webkit-line-clamp') !== 'none' && el.scrollHeight > el.clientHeight + 1;
      if (ellipsis || clamp) out.add((el.textContent ?? '').trim().slice(0, 40));
    }
    return [...out];
  }, MAY_ELLIPSIZE);
}

/**
 * Text that is shortened (an ellipsis or a line clamp) with no way to read it whole: no `title` on it or on anything around it.
 * A cut that carries the full text in a `title` is allowed on desktop; cutText is the stricter check for a phone.
 */
export function hiddenText(browser: Browser): Promise<string[]> {
  return browser.evaluate(() => {
    const out = new Set<string>();
    for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || el.closest('[hidden],.sr,[inert],dialog:not([open])') || el.closest('[title]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || !(el.textContent ?? '').trim()) continue;
      const clamp = cs.getPropertyValue('-webkit-line-clamp');
      const cut = (cs.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1) || (clamp && clamp !== 'none' && el.scrollHeight > el.clientHeight + 1);
      // A search passage cut at four lines carries a visible Show more button: that is a way to read it whole.
      if (cut && !el.closest('.phit')?.querySelector('[data-more]:not([hidden])')) out.add(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}: ${(el.textContent ?? '').trim().slice(0, 40)}`);
    }
    return [...out].slice(0, 12);
  });
}

export type Clip = { text: string; box: string; over: number };

/** Text that leaves the box that holds it: measured against the nearest ancestor with a background, a border or a clip. */
export function clippedText(browser: Browser): Promise<Clip[]> {
  return browser.evaluate((allowed: string) => {
    const out: { text: string; box: string; over: number }[] = [];
    const framed = (el: Element) => {
      const cs = getComputedStyle(el);
      const bg = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent';
      return bg || cs.borderTopWidth !== '0px' || cs.overflowX !== 'visible';
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? '').trim();
      const parent = n.parentElement;
      if (!text || !parent) continue;
      const cs = getComputedStyle(parent);
      if (cs.visibility === 'hidden' || cs.display === 'none' || parent.closest('.sr,[hidden],[inert],style,script,title,dialog:not([open])') || parent.closest(allowed)) continue;
      let srOnly = false;
      for (let a: Element | null = parent; a && a !== document.body && !srOnly; a = a.parentElement) {
        const ab = a.getBoundingClientRect();
        srOnly = ab.width <= 1 && ab.height <= 1 && getComputedStyle(a).overflow !== 'visible';
      }
      if (srOnly) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      let box: Element | null = parent;
      while (box && box !== document.body && !framed(box)) box = box.parentElement;
      if (!box || box === document.body) continue;
      const b = box.getBoundingClientRect();
      // Text wholly outside a clipping box is a row the box does not show (a column list that stops where its area ends),
      // not text cut in half; only a partly cut text is a defect.
      if (getComputedStyle(box).overflowX !== 'visible' && (r.left >= b.right - 1 || r.right <= b.left + 1)) continue;
      const over = Math.max(r.right - b.right, b.left - r.left, 0);
      if (over > 1) out.push({ text: text.slice(0, 40), box: `${box.tagName.toLowerCase()}.${String(box.className).split(' ')[0]}`, over: Math.round(over) });
    }
    return out.sort((a, b) => b.over - a.over).slice(0, 12);
  }, MAY_ELLIPSIZE);
}

/** The layout checks that hold on every screen size: no sideways scroll, nothing past the window, no text past its box. */
export async function layoutAudit(browser: Browser) {
  return { overflow: await pageOverflow(browser), off: await offViewport(browser), clipped: await clippedText(browser) };
}
export const LAYOUT_CLEAN = { overflow: 0, off: [], clipped: [] };

/** Every check of the phone audit at once, so each page test reads as one expectation. */
export async function phoneAudit(browser: Browser) {
  return { ...(await layoutAudit(browser)), small: await smallTargets(browser), cut: await cutText(browser), tiny: await tinyText(browser) };
}
export const PHONE_CLEAN = { ...LAYOUT_CLEAN, small: [], cut: [], tiny: [] };
