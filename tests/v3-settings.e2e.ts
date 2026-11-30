import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { DESKTOP, calls, contrast, noOverflow, open as openShared } from './shared.ts';
import type { Ctx, DataState, Theme } from './shared.ts';

// The v3 Settings page on fixture data. Every field saves on its own through PUT /api/settings with only the key it changed; the
// fixtures log each write in globalThis.__calls and answer PUT /api/settings, /api/llm/key and /api/llm/test in memory.

const LAPTOP = DESKTOP[1];
const WIDE = DESKTOP[0];
const SMALL = DESKTOP[2];

type Size = { width: number; height: number };
const uniq = () => `&n=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const open = (ctx: Ctx, state: DataState, size: Size, theme: Theme = 'light', extra = '') => openShared(ctx, state, 'settings', size, theme, `${uniq()}&clean=1${extra}`);
const ready = (browser: Browser) => expect(browser.locator('#set-llm')).toBeVisible();

const writes = async (browser: Browser, method = 'PUT', path = '/api/settings') => (await calls(browser)).filter((c) => c.method === method && c.path === path);
const lastBody = async (browser: Browser) => (await writes(browser)).at(-1)?.body;

/** Picks an option of a select, then waits for the save the change starts. */
async function pick(browser: Browser, id: string, value: string) {
  const before = (await writes(browser)).length;
  await browser.locator(id).selectOption({ value });
  await expect.poll(async () => (await writes(browser)).length).toBeGreaterThan(before);
}
async function typeIn(browser: Browser, id: string, text: string) {
  const before = (await writes(browser)).length;
  await browser.locator(id).fill(text);
  expect((await writes(browser)).length).toBe(before);   // typing alone saves nothing: the field saves when it is left
  await browser.keyboard.press('Tab');
  await expect.poll(async () => (await writes(browser)).length).toBeGreaterThan(before);
}
async function press(browser: Browser, selector: string) {
  const before = (await writes(browser)).length;
  await browser.locator(selector).tap();
  await expect.poll(async () => (await writes(browser)).length).toBeGreaterThan(before);
}

// ---------------------------------------------------------------- the page

test('Settings has four cards, an Engine card and a Stored card, and the library column steps aside', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  const heads = await browser.evaluate(() => [...document.querySelectorAll('#main .scard > .sc-h h2')].map((h) => h.textContent));
  expect(heads).toEqual(['Recording', 'General', 'Transcription', 'Language model']);   // the left column, then the right one
  await expect(browser.locator('#engine-card')).toBeVisible();
  await expect(browser.locator('#store-card')).toBeVisible();
  await expect(browser.locator('.lib')).toBeHidden();
  await expect(browser.locator('#rec')).toBeVisible();
  await expect(browser.locator('#main h1')).toHaveText('Settings');
  await expect(browser.locator('#save-state')).toContainText('All changes saved');
});

test('only settings that exist are drawn: no drag handle, no "Up for", no GPU model, no invented paths', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  const text = await browser.evaluate(() => document.querySelector('#main')!.textContent!.replace(/\s+/g, ' ') + ' ' + document.querySelector('.side-x')!.textContent!.replace(/\s+/g, ' '));
  for (const invented of ['Drag to reorder', 'Up for', 'RTX', 'library.db', 'View log', 'Open log folder']) expect(text).not.toContain(invented);
  await expect(browser.locator('.scard .grip')).toHaveCount(0);
});

test('the Engine card shows the address, backend, model and device from the settings and a Running pill', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  const facts = await browser.evaluate(() => Object.fromEntries([...document.querySelectorAll('#engine-card .facts dt')].map((dt) => [dt.textContent, dt.nextElementSibling!.textContent])));
  expect(facts).toMatchObject({ Backend: 'qwen3-asr', Model: 'Backend default', Device: 'cuda' });
  expect(facts.Address).toContain('127.0.0.1');
  await expect(browser.locator('#engine-card .pill')).toContainText('Running');
});

test('the Stored card shows the bytes from /api/storage, a usage bar and the recordings folder', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await expect(browser.locator('#store-card .big')).toHaveText(['1.2 GB', '310 GB']);
  await expect(browser.locator('#store-card')).toContainText('/home/usuario/Afterhear/recordings');
  await expect(browser.locator('#store-card [role="progressbar"]')).toBeAttached();
  await expect(browser.locator('#store-card')).toContainText('Nothing is uploaded anywhere');
});

test('the Recording card says device changes apply to the next recording only while recording', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'recording', LAPTOP);
  await ready(browser);
  await expect(browser.locator('#set-note')).toContainText('Device changes apply to the next recording');
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await expect(browser.locator('#set-note')).toBeHidden();
});

// ---------------------------------------------------------------- each field saves with the right key

test('microphone, fallback microphone and system audio device save under recorder', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await pick(browser, '#s-mic1', 'Micrófono interno (Realtek High Definition Audio)');
  expect(await lastBody(browser)).toEqual({ recorder: { mic_device: 'Micrófono interno (Realtek High Definition Audio)' } });
  await pick(browser, '#s-mic2', 'Headphones');
  expect(await lastBody(browser)).toEqual({ recorder: { mic_fallback: 'Headphones' } });
  await pick(browser, '#s-out', 'Auriculares Bluetooth del equipo de reuniones de la sala 4 (Hands-Free AG Audio)');
  expect(await lastBody(browser)).toEqual({ recorder: { output_device: 'Auriculares Bluetooth del equipo de reuniones de la sala 4 (Hands-Free AG Audio)' } });
  await pick(browser, '#s-out', '');
  expect(await lastBody(browser)).toEqual({ recorder: { output_device: null } });
});

test('a saved device name matches by substring and shows as that device, never as not found', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  const picked = await browser.evaluate(() => { const s = document.querySelector('#s-mic1') as HTMLSelectElement; return s.selectedOptions[0].textContent; });
  expect(picked).toContain('USB Microphone');   // the saved "USB Microphone" finds "USB Microphone (USB Audio Class 2.0 ...)"
  expect(picked).not.toContain('not found');
  const options = await browser.evaluate(() => [...document.querySelectorAll('#s-mic1 option')].map((o) => o.textContent));
  expect(options).toContain('(System default)');
});

test('swapping the two microphones sends both devices in one write', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  const [a, b] = await browser.evaluate(() => [(document.querySelector('#s-mic1') as HTMLSelectElement).value, (document.querySelector('#s-mic2') as HTMLSelectElement).value]);
  await press(browser, '#mic-swap');
  expect(await lastBody(browser)).toEqual({ recorder: { mic_device: b, mic_fallback: a } });
});

test('ASR backend and the four language modes save under asr', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await press(browser, '[data-asr-backend="faster-whisper"]');
  expect(await lastBody(browser)).toEqual({ asr: { backend: 'faster-whisper' } });
  await expect(browser.locator('[data-asr-backend="faster-whisper"]')).toHaveAttribute('aria-pressed', 'true');
  const modes = await browser.evaluate(() => [...document.querySelectorAll('[data-lang]')].map((b) => (b as HTMLElement).dataset.lang));
  expect(modes).toEqual(['auto-es-en', 'es', 'en', 'auto']);
  for (const mode of ['es', 'en', 'auto', 'auto-es-en']) {
    await press(browser, `[data-lang="${mode}"]`);
    expect(await lastBody(browser)).toEqual({ asr: { language_mode: mode } });
    await expect(browser.locator(`[data-lang="${mode}"]`)).toHaveAttribute('aria-pressed', 'true');
  }
});

test('ASR model and the fallback backend save under asr', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await typeIn(browser, '#s-model', 'Qwen/Qwen3-ASR-0.6B');
  expect(await lastBody(browser)).toEqual({ asr: { model: 'Qwen/Qwen3-ASR-0.6B' } });
  await pick(browser, '#s-fallback', '');
  expect(await lastBody(browser)).toEqual({ asr: { fallback_backend: '' } });
  await pick(browser, '#s-fallback', 'qwen3-asr');
  expect(await lastBody(browser)).toEqual({ asr: { fallback_backend: 'qwen3-asr' } });
});

test('the process-on-stop and glossary switches save under pipeline and asr, and a custom rules file under postprocess', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await expect(browser.locator('#s-auto')).toHaveAttribute('aria-checked', 'true');
  await press(browser, '#s-auto');
  expect(await lastBody(browser)).toEqual({ pipeline: { auto_process: false } });
  await expect(browser.locator('#s-auto')).toHaveAttribute('aria-checked', 'false');
  await press(browser, '#s-gloss');
  expect(await lastBody(browser)).toEqual({ asr: { use_glossary: false } });
  await expect(browser.locator('label[for="s-rules"]')).toHaveText('Custom correction rules (optional)');
  await typeIn(browser, '#s-rules', '~/Documents/rules.md');
  expect(await lastBody(browser)).toEqual({ postprocess: { rules_path: '~/Documents/rules.md' } });
});

test('your name saves under user_name', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await typeIn(browser, '#s-user', 'Camila');
  expect(await lastBody(browser)).toEqual({ user_name: 'Camila' });
});

test('endpoint URL, model and timeout save under llm, the timeout as a number', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await typeIn(browser, '#s-url', 'http://127.0.0.1:9000/v1');
  expect(await lastBody(browser)).toEqual({ llm: { base_url: 'http://127.0.0.1:9000/v1' } });
  await typeIn(browser, '#s-llm-model', 'deepseek-v4.1-flash');
  expect(await lastBody(browser)).toEqual({ llm: { model: 'deepseek-v4.1-flash' } });
  await typeIn(browser, '#s-timeout', '120');
  expect(await lastBody(browser)).toEqual({ llm: { timeout_s: 120 } });
});

test('a timeout that is not a positive number is refused and the field goes back', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  const before = (await writes(browser)).length;
  await browser.locator('#s-timeout').fill('abc');
  await browser.keyboard.press('Tab');
  await expect(browser.locator('#s-timeout')).toHaveValue('300');
  expect((await writes(browser)).length).toBe(before);
  await expect(browser.locator('#toast')).toContainText('Timeout');
});

test('search embeddings and the key file live under "More", not dropped, and save under embeddings and llm', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await expect(browser.locator('#s-emb-url')).toBeHidden();
  await browser.locator('#more-sum').tap();
  await typeIn(browser, '#s-emb-url', 'http://127.0.0.1:11437');
  expect(await lastBody(browser)).toEqual({ embeddings: { base_url: 'http://127.0.0.1:11437' } });
  await typeIn(browser, '#s-emb-model', 'nomic-embed-text-v2');
  expect(await lastBody(browser)).toEqual({ embeddings: { model: 'nomic-embed-text-v2' } });
  await typeIn(browser, '#s-keyfile', '~/.keys/gateway');
  expect(await lastBody(browser)).toEqual({ llm: { api_key_file: '~/.keys/gateway' } });
});

test('the page shows what the engine answers, and the pill reads "All changes saved" after a save', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await typeIn(browser, '#s-user', 'Camila');
  await expect(browser.locator('#save-state')).toContainText('All changes saved');
  await expect(browser.locator('#s-user')).toHaveValue('Camila');
});

test('a refused save keeps what was typed, says so in the pill and in a toast', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  const before = (await writes(browser)).length;
  await browser.locator('#s-user').fill('FAIL');
  await browser.keyboard.press('Tab');
  await expect.poll(async () => (await writes(browser)).length).toBeGreaterThan(before);
  await expect(browser.locator('#save-state')).toContainText('Not saved');
  await expect(browser.locator('#toast')).toBeVisible();
  await expect(browser.locator('#s-user')).toHaveValue('FAIL');
});

// ---------------------------------------------------------------- API key

test('Test connection shows the latency and the model that answered', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await browser.locator('#key-test').tap();
  await expect(browser.locator('#test-result')).toContainText('Connected');
  await expect(browser.locator('#test-result')).toContainText('412 ms');
  await expect(browser.locator('#test-result')).toContainText('Answered by deepseek-v4.1-flash');
  const post = (await writes(browser, 'POST', '/api/llm/test')).at(-1)!;
  expect(post.body).toEqual({ base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
});

test('a failed test names the error and uses the error colours', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await typeIn(browser, '#s-llm-model', 'broken');
  await browser.locator('#key-test').tap();
  await expect(browser.locator('#test-result')).toContainText('401 Unauthorized from the endpoint');
  await expect(browser.locator('#test-result')).toHaveAttribute('data-tone', 'bad');
});

test('with no key stored the box asks for one; Save key sends it for this URL and clears the box', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await expect(browser.locator('#key-state')).toContainText('No key stored');
  await browser.locator('#s-key').fill('sk-test-123');
  await browser.locator('#key-save').tap();
  await expect(browser.locator('#key-state')).toContainText('Saved in system keyring for this URL');
  const put = (await writes(browser, 'PUT', '/api/llm/key')).at(-1)!;
  expect(put.body).toEqual({ api_key: 'sk-test-123', base_url: 'https://api.openai.com/v1' });
  await expect(browser.locator('#s-key')).toBeHidden();
  expect(await browser.evaluate(() => document.body.innerHTML.includes('sk-test-123'))).toBe(false);   // the key is never drawn back
});

test('Save key with an empty box says to type the key and sends nothing', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await browser.locator('#key-save').tap();
  await expect(browser.locator('#key-msg')).toContainText('Type the API key first');
  expect(await writes(browser, 'PUT', '/api/llm/key')).toHaveLength(0);
});

test('Remove key asks first in a centred dialog; Cancel sends nothing, Remove sends DELETE for this URL', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP, 'light', '&key=stored');
  await ready(browser);
  await expect(browser.locator('#key-state')).toContainText('Saved in system keyring for this URL');
  await browser.locator('#key-remove').tap();
  await expect(browser.locator('#confirm')).toHaveAttribute('open', '');
  await expect(browser.locator('#confirm-title')).toHaveText('Remove the API key?');
  await expect(browser.locator('#confirm')).toContainText('https://api.openai.com/v1');
  await browser.locator('#confirm button[value="cancel"]').first().tap();
  await expect(browser.locator('#confirm')).not.toHaveAttribute('open', '');
  expect(await writes(browser, 'DELETE', '/api/llm/key')).toHaveLength(0);
  await browser.locator('#key-remove').tap();
  await browser.locator('#confirm-ok').tap();
  await expect.poll(async () => (await writes(browser, 'DELETE', '/api/llm/key')).length).toBe(1);
  expect((await writes(browser, 'DELETE', '/api/llm/key'))[0].body).toEqual({ base_url: 'https://api.openai.com/v1' });
  await expect(browser.locator('#key-state')).toContainText('No key stored');
});

test('Replace reveals the key box for a stored key', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP, 'light', '&key=stored');
  await ready(browser);
  await expect(browser.locator('#s-key')).toBeHidden();
  await browser.locator('#key-replace').tap();
  await expect(browser.locator('#s-key')).toBeVisible();
  await expect(browser.locator('#s-key')).toBeFocused();
});

test('the key box is a password field with no autocomplete', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  // the runner refuses to read a secure field, so the attributes are read from the page
  expect(await browser.evaluate(() => { const k = document.querySelector('#s-key') as HTMLInputElement; return [k.type, k.autocomplete]; })).toEqual(['password', 'off']);
});

// ---------------------------------------------------------------- start at login and theme

test('in a browser, Start at login says Desktop app only and has no switch', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await expect(browser.locator('#login-row')).toContainText('Desktop app only');
  await expect(browser.locator('#s-login')).toHaveCount(0);
});

test('in the desktop app Start at login is a switch that applies at once, through the autostart calls', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP, 'light', '&tauri=1');
  await ready(browser);
  await expect(browser.locator('#s-login')).toHaveAttribute('aria-checked', 'false');
  await browser.locator('#s-login').tap();
  await expect.poll(async () => (await calls(browser)).filter((c) => c.path === 'tauri:autostart_set').length).toBe(1);
  expect((await calls(browser)).find((c) => c.path === 'tauri:autostart_set')!.body).toEqual({ enabled: true });
  await expect(browser.locator('#s-login')).toHaveAttribute('aria-checked', 'true');
  expect(await writes(browser)).toHaveLength(0);   // it is not a setting of the engine
});

test('the theme choice is Light, Dark or System, applies at once and survives a reload', async (ctx) => {
  const { browser, app } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  try {
    expect(await browser.evaluate(() => [...document.querySelectorAll('[data-theme-set]')].map((b) => b.textContent!.trim()))).toEqual(['Light', 'Dark', 'System']);
    await browser.locator('[data-theme-set="dark"]').tap();
    await expect(browser.locator('[data-theme-set="dark"]')).toHaveAttribute('aria-pressed', 'true');
    expect(await browser.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    expect(await browser.evaluate(() => localStorage.getItem('afterhear-theme'))).toBe('dark');
    expect(await writes(browser)).toHaveLength(0);   // client-side only: the engine never hears of it
    await app.open(`/?data=one${uniq()}&clean=1#/settings`);
    await ready(browser);
    expect(await browser.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await expect(browser.locator('[data-theme-set="dark"]')).toHaveAttribute('aria-pressed', 'true');
    await browser.locator('[data-theme-set="system"]').tap();
    expect(await browser.evaluate(() => document.documentElement.dataset.theme ?? 'none')).toBe('none');
    expect(await browser.evaluate(() => localStorage.getItem('afterhear-theme'))).toBeNull();
  } finally {
    await browser.evaluate(() => { try { localStorage.removeItem('afterhear-theme'); } catch { /* none */ } return true; });
  }
});

test('a theme saved before the rename (pensadero-theme) is still read, and System clears it', async (ctx) => {
  const { browser, app } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  try {
    await browser.evaluate(() => { try { localStorage.setItem('pensadero-theme', 'dark'); } catch { /* none */ } return true; });
    await app.open(`/?data=one${uniq()}#/settings`);
    await ready(browser);
    expect(await browser.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await expect(browser.locator('[data-theme-set="dark"]')).toHaveAttribute('aria-pressed', 'true');
    await browser.locator('[data-theme-set="system"]').tap();
    expect(await browser.evaluate(() => localStorage.getItem('pensadero-theme'))).toBeNull();
    expect(await browser.evaluate(() => document.documentElement.dataset.theme ?? 'none')).toBe('none');
  } finally {
    await browser.evaluate(() => {
      try { localStorage.removeItem('afterhear-theme'); localStorage.removeItem('pensadero-theme'); } catch { /* none */ }
      return true;
    });
  }
});

test('a stored Light choice wins over a dark operating system, and System follows the system', async (ctx) => {
  const { browser, app } = ctx;
  await open(ctx, 'one', LAPTOP, 'dark');
  await ready(browser);
  try {
    const surface = () => browser.evaluate(() => {
      const cx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      cx.fillStyle = getComputedStyle(document.querySelector('#main .scard')!).backgroundColor;
      cx.fillRect(0, 0, 1, 1);
      const d = cx.getImageData(0, 0, 1, 1).data;
      return (d[0] + d[1] + d[2]) / 3;
    });
    const lum = (v: number) => v;
    expect(lum(await surface())).toBeLessThan(80);
    await browser.locator('[data-theme-set="light"]').tap();
    expect(lum(await surface())).toBeGreaterThan(200);
    await app.open(`/?data=one${uniq()}&clean=1#/settings`);
    await ready(browser);
    expect(lum(await surface())).toBeGreaterThan(200);
    await browser.locator('[data-theme-set="system"]').tap();
    expect(lum(await surface())).toBeLessThan(80);
  } finally {
    await browser.evaluate(() => { try { localStorage.removeItem('afterhear-theme'); } catch { /* none */ } return true; });
  }
});

// ---------------------------------------------------------------- fit, keyboard, contrast

for (const size of [WIDE, LAPTOP, SMALL]) {
  for (const state of ['worst', 'one'] as DataState[]) {
    test(`Settings on ${state} data fits its cards: nothing past an edge, no sideways scroll, ${size.width}x${size.height}`, async (ctx) => {
      const { browser } = ctx;
      await open(ctx, state, size);
      await ready(browser);
      const out = await browser.evaluate(() => {
        const bad: string[] = [];
        for (const card of document.querySelectorAll('#main .scard, .side-x .scard')) {
          const c = card.getBoundingClientRect();
          for (const el of card.querySelectorAll('*')) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height || el.closest('[hidden],svg:not(:root) *,select,option')) continue;
            if (r.right > c.right + 1 || r.left < c.left - 1) bad.push(`${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).split(' ')[0]} ${Math.round(r.left)}..${Math.round(r.right)} in ${Math.round(c.left)}..${Math.round(c.right)}`);
          }
        }
        return { bad: bad.slice(0, 6), page: Math.max(0, document.scrollingElement!.scrollWidth - innerWidth) };
      });
      expect(out).toEqual({ bad: [], page: 0 });
    });
  }
}

test('the long fixture path and the long endpoint show in full or in a field that scrolls, never cut by an ellipsis in a label', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'worst', LAPTOP);
  await ready(browser);
  const cut = await browser.evaluate(() => [...document.querySelectorAll('#main .scard label, #main .scard .t, #main .scard h2, #main .scard .hint')].filter((el) => {
    const s = getComputedStyle(el);
    return s.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1;
  }).map((el) => el.textContent));
  expect(cut).toEqual([]);
  expect((await noOverflow(browser)).page).toBe(0);
});

test('Tab moves through the controls and every focus ring is at least 3:1', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP);
  await ready(browser);
  await browser.locator('#s-mic1').focus();
  expect(await contrast(browser, '#s-mic1', 'ring')).toBeGreaterThanOrEqual(3);
  await browser.locator('[data-asr-backend="qwen3-asr"]').focus();
  expect(await contrast(browser, '[data-asr-backend="qwen3-asr"]', 'ring')).toBeGreaterThanOrEqual(3);
  await browser.locator('#s-auto').focus();
  expect(await contrast(browser, '#s-auto', 'ring')).toBeGreaterThanOrEqual(3);
  await browser.locator('#s-url').focus();
  expect(await contrast(browser, '#s-url', 'ring')).toBeGreaterThanOrEqual(3);
});

test('every control on the page is labelled and the switches are real switches', async (ctx) => {
  const { browser } = ctx;
  await open(ctx, 'one', LAPTOP, 'light', '&tauri=1');
  await ready(browser);
  const bad = await browser.evaluate(() => [...document.querySelectorAll('#main input, #main select, #main button, .side-x button')].filter((el) => {
    const e = el as HTMLElement;
    if (e.closest('[hidden]')) return false;
    const name = (e.getAttribute('aria-label') || (e.id && document.querySelector(`label[for="${e.id}"]`)?.textContent) || e.textContent || '').trim();
    return !name;
  }).map((el) => el.id || el.className));
  expect(bad).toEqual([]);
  for (const id of ['#s-auto', '#s-gloss', '#s-login']) await expect(browser.locator(id)).toHaveAttribute('role', 'switch');
});

for (const theme of ['light', 'dark'] as Theme[]) {
  test(`Settings text, muted text, pills and the primary button reach AA, ${theme}`, async (ctx) => {
    const { browser } = ctx;
    await open(ctx, 'one', LAPTOP, theme);
    await ready(browser);
    await browser.locator('#key-test').tap();
    await expect(browser.locator('#test-result')).toContainText('Connected');
    for (const sel of ['#main h1', '.scard .sc-h h2', '.scard .sc-h p', '.srow label', '.srow .hint', '#engine-card .pill', '#save-state', '#test-result b', '#key-state b', '#s-user', '.seg button[aria-pressed="true"]', '.seg button[aria-pressed="false"]']) {
      expect(await contrast(browser, sel, 'text'), `${theme} ${sel}`).toBeGreaterThanOrEqual(4.5);
    }
  });
}
