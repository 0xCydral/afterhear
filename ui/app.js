"use strict";
/* Afterhear web UI. Vanilla JS, no build step, no network beyond the local API. */

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

const S = {
  recordings: [], jobs: [], live: { recording: false, levels: {}, elapsed_ms: 0 },
  selected: null, detail: null, view: "library", settings: null,
  pendingSeek: null, loadToken: 0, listSig: "", lastListFetch: 0, recBusy: false,
  asks: [], askScope: "all", sr: null, sf: "all", when: "any", recent: [], palSeq: 0, trim: null,
  notes: null, selNotch: null, seq: new Map(), themeChoice: "system",
  filter: "all", openItems: null, silenceDismissed: false,
  spk: "all", tq: "", tqOpen: false, meetAsk: {}, sig: "", lastDetail: 0, followHold: 0, lastMeetCites: [],
};

/* ---------- helpers ---------- */

/* Where the engine is. Served by the engine itself (browser): same origin, base "". Inside the Tauri
   window the page is on another origin and the shell tells us the engine's URL. */
/* Dev only: ?data=<state>&tauri=1 makes the page act as the desktop app, its commands answered by ui/dev/fixtures.js. */
const IN_TAURI = location.protocol === "tauri:" || location.hostname === "tauri.localhost" || (!!new URLSearchParams(location.search).get("data") && new URLSearchParams(location.search).has("tauri"));
let API_BASE = "";
const tauri = (cmd, args) => DEV_DATA ? import("./dev/fixtures.js").then((f) => f.tauri(cmd, args)) : window.__TAURI__.core.invoke(cmd, args);

async function resolveApiBase() {
  if (IN_TAURI && !API_BASE) API_BASE = String(await tauri("engine_url")).replace(/\/+$/, "");
}

/* Dev only: a page opened with ?data=worst|empty|one|huge reads every GET from ui/dev/fixtures.js (imported on
   demand, so it is never fetched without the parameter) and refuses every write. Never saved, never on by default. */
const DEV_DATA = new URLSearchParams(location.search).get("data");
/* Dev only, with ?data=: &still skips the entrance motion, so a tool that reads the page at load (depager check) sees the settled UI. */
if (DEV_DATA && new URLSearchParams(location.search).has("still")) document.documentElement.dataset.still = "1";
let devFixtures = null;
/* Dev only, with ?data=: &clean reads no stored searches or answers, so a test starts from an empty memory. */
const CLEAN = !!DEV_DATA && new URLSearchParams(location.search).has("clean");
/* A key written before the rename (pensadero-theme) is still read, and removed whenever its new twin is. */
const LEGACY = { "afterhear-theme": "pensadero-theme", "afterhear-asks": "pensadero-asks", "afterhear-recent": "pensadero-recent" };
const readStored = (key) => { try { return localStorage.getItem(key) ?? localStorage.getItem(LEGACY[key]); } catch (_) { return null; } };
const removeStored = (key) => { for (const k of [key, LEGACY[key]]) { try { localStorage.removeItem(k); } catch (_) { /* storage can be unavailable */ } } };
const stored = (key) => { if (CLEAN) return null; try { return JSON.parse(readStored(key)); } catch (_) { return null; } };
const store = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* storage can be unavailable */ } };

/* The one helper every API call goes through. X-Afterhear: 1 is required by the engine on every
   non-GET request (it forces a CORS preflight that foreign web pages fail); it is sent on all of them. */
async function api(path, opts = {}) {
  if (DEV_DATA) {
    devFixtures = devFixtures || await import("./dev/fixtures.js");
    return devFixtures.answer(DEV_DATA, path, opts);
  }
  const init = { method: opts.method || "GET", headers: { "X-Afterhear": "1" } };
  if (opts.body !== undefined) {
    init.body = JSON.stringify(opts.body);
    init.headers["Content-Type"] = "application/json";
  }
  const res = await fetch(API_BASE + path, init);
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const j = await res.json();
      /* A validation error (422) lists its faults as objects: show their messages, not the JSON. */
      detail = typeof j.detail === "string" ? j.detail
        : Array.isArray(j.detail) && j.detail.every((d) => d && d.msg) ? j.detail.map((d) => d.msg).join("; ")
        : JSON.stringify(j.detail);
    } catch (_) { /* not json */ }
    const err = new Error(detail);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function toast(text, isError = false) {
  const el = $("#toast");
  el.textContent = text;
  el.className = "toast" + (isError ? " err" : "");
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, isError ? 7000 : 3200);
}

const pad = (n) => String(n).padStart(2, "0");
function clock(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}
function hms(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}
function duration(ms) {
  const s = Math.round((ms || 0) / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
}
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
function dayLabel(d) {
  const diff = Math.round((startOfDay(new Date()) - startOfDay(d)) / 864e5);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: sameYear ? undefined : "numeric" });
}
const timeOf = (d) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const whenLabel = (d) => `${dayLabel(d)}, ${timeOf(d)}`;   // one fact: "Yesterday, 21:09"
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
const userName = () => (S.settings && S.settings.user_name) || "Me";

/* Corrected transcripts are engine-rendered Markdown. Rebuild the allowed markup and escape
   every text node and attribute before it enters the document. */
function safeTranscriptHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  const allowed = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "code", "pre", "blockquote", "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "s", "del", "hr", "br"]);
  const render = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return esc(node.nodeValue);
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    if (["script", "style", "iframe", "object", "img"].includes(tag)) return "";
    const content = [...node.childNodes].map(render).join("");
    if (tag === "a") {
      const time = node.getAttribute("data-t"), seconds = Number(time);
      if (node.classList.contains("ts") && time !== null && Number.isFinite(seconds) && seconds >= 0) return `<a class="ts" data-t="${esc(seconds)}" href="#t=${esc(seconds)}">${content}</a>`;
      const href = node.getAttribute("href") || "";
      return /^(https?:\/\/|mailto:)/i.test(href) ? `<a href="${esc(href)}" rel="noreferrer noopener">${content}</a>` : content;
    }
    if (!allowed.has(tag)) return content;
    return tag === "hr" || tag === "br" ? `<${tag}>` : `<${tag}>${content}</${tag}>`;
  };
  return [...doc.body.childNodes].map(render).join("");
}

/* markdown-lite for the model-written summary: **bold**, `code`, "- " lists, paragraphs */
function mdLite(text) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`(.+?)`/g, "<code>$1</code>");
  const out = [];
  let list = null;
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    const bullet = line.match(/^[-*]\s+(.*)/);
    if (bullet) {
      (list = list || []).push(inline(bullet[1]));
      continue;
    }
    if (list) { out.push(`<ul>${list.map((i) => `<li>${i}</li>`).join("")}</ul>`); list = null; }
    if (line) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`<ul>${list.map((i) => `<li>${i}</li>`).join("")}</ul>`);
  return out.join("");
}

/* The one confirmation: a centred dialog that says what goes away. o = { icon, title, name, meta, lead, parts: [{ icon, title, text }], note, hint, ok }.
   Cancel has focus first; the red button is the only one that sends anything. Resolves true on "ok". */
function confirmDialog(o) {
  const dlg = $("#confirm");
  $("#confirm-form").innerHTML = `<div class="dlg-h"><span class="well">${ico(o.icon)}</span>
      <div><h2 id="confirm-title">${esc(o.title)}</h2>${o.name ? `<p class="dn">${esc(o.name)}</p>` : ""}${o.meta ? `<p class="dm mono">${esc(o.meta)}</p>` : ""}</div>
      <button class="ib" type="submit" value="cancel" aria-label="Close" formnovalidate>${ico("x")}</button></div>
    <div class="dlg-b"><p class="dl">${esc(o.lead)}</p>
      ${o.parts && o.parts.length ? `<ul class="gone">${o.parts.map((p) => `<li><span class="well">${ico(p.icon)}</span><div><b>${esc(p.title)}</b><span class="dv">${esc(p.text)}</span></div></li>`).join("")}</ul>` : ""}
      ${o.note ? `<div class="dnote">${ico("alert", "sm")}<span>${esc(o.note)}</span></div>` : ""}</div>
    <div class="dlg-f"><span class="hint">${esc(o.hint || "")}</span>
      <button class="btn ghost" type="submit" value="cancel" autofocus>Cancel <span class="kbd">Esc</span></button>
      <button class="btn danger" type="submit" value="ok" id="confirm-ok">${ico("trash", "sm")}${esc(o.ok)}</button></div>`;
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.returnValue = "cancel";
    dlg.showModal();
  });
}

/* Every modal dialog holds Tab and Shift+Tab: focus goes round its own controls and never reaches the app behind it. */
function trapTab(e) {
  const dlg = e.key === "Tab" && document.querySelector("dialog[open]");
  if (!dlg) return;
  const items = $$('a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])', dlg).filter((el) => el.offsetParent !== null);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1], at = items.indexOf(document.activeElement);
  if (at < 0 || (e.shiftKey && document.activeElement === first)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/* ---------- icons ---------- */

/* The icon set is the <symbol> sprite in index.html: one 24 grid, one stroke width (style.css). Sized by CSS. */
function ico(name, cls = "") {
  return `<svg class="i${cls ? ` ${cls}` : ""}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

/* ---------- theme ---------- */

const DARK_QUERY = window.matchMedia("(prefers-color-scheme: dark)");
const currentTheme = () => document.documentElement.dataset.theme || (DARK_QUERY.matches ? "dark" : "light");

/* The button shows the theme a click switches to. With no saved choice the page follows the system. */
function paintThemeButton() {
  const button = $("#theme");   // the shell has no theme button; the Appearance setting (U4) owns the choice
  if (button) button.innerHTML = ico(currentTheme() === "dark" ? "sun" : "moon");
}

function setTheme(theme, save = true) {
  document.documentElement.dataset.theme = theme;
  S.themeChoice = theme;
  paintThemeButton();
  if (!save) return;
  try { localStorage.setItem("afterhear-theme", theme); } catch (_) { /* storage can be unavailable */ }
}

/* The Appearance setting: "system" forgets the saved choice and follows the operating system again. */
function chooseTheme(choice) {
  if (choice === "system") {
    delete document.documentElement.dataset.theme;
    S.themeChoice = "system";
    paintThemeButton();
    removeStored("afterhear-theme");   // the choice saved before the rename goes too
  } else setTheme(choice);
  $$("[data-theme-set]").forEach((b) => {
    const on = b.dataset.themeSet === choice;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

/* ---------- views and routing ---------- */

const VIEW_HASH = { library: "#/library", search: "#/search", ask: "#/ask", open: "#/open", settings: "#/settings" };
const VIEW_LABEL = { library: "Meeting", search: "Search", ask: "Ask", open: "Open items", settings: "Settings" };

function setHash() {
  history.replaceState(null, "", S.view === "library" && S.selected ? `#/r/${encodeURIComponent(S.selected)}` : VIEW_HASH[S.view] || "#/");
}

/* One call per screen change: the app grid, the rail highlight, the hash, and a bump of the load token
   so a slow response for the screen we left cannot paint over the new one. */
function setView(view) {
  const band = $("#playerband");
  if (band && band.parentElement.id !== "player-parking") $("#player-parking").append(band);
  if (view !== "library") { const audio = $("#player"); if (audio) audio.pause(); }   // the player lives in the meeting only
  S.view = view;
  S.loadToken++;
  S.filter = view === "open" ? "open" : S.filter === "open" ? "all" : S.filter;   // the library column's "Open items" tab is lit exactly on that page
  $("#app").dataset.view = view;
  $("#side-x").hidden = view !== "settings";   // the Engine and Stored cards stand in for the library there
  $("#main").className = "main";
  $("#main").setAttribute("aria-label", VIEW_LABEL[view]);
  const lit = view === "open" ? "library" : view;   // Open items belongs to the library in the rail
  $$(".rb[data-go]").forEach((b) => (b.dataset.go === lit ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
  setHash();
  renderList();
}

function go(view) {
  if (view === "library") {
    const id = S.recordings.some((r) => r.id === S.selected) ? S.selected : (S.recordings[0] || {}).id;
    return id ? select(id) : showLibraryEmpty();
  } else if (view === "search") showSearch();
  else if (view === "ask") showAsk();
  else if (view === "open") return showOpenItems();
  else if (view === "settings") return showSettings();
}

/* ---------- recorder card (left column) ---------- */

const METER_SEGMENTS = 28;
const MIC_SILENCE_MS = 15000;
const MINUS = "−";

/* The mic and system switches are buttons; their aria-checked is the one source of truth for "record this". */
const chanOn = (key) => $(`#rec-${key}`).getAttribute("aria-checked") === "true";
function setChan(key, on) {
  $(`#rec-${key}`).setAttribute("aria-checked", String(on));
  $(`#rec-${key}`).closest(".chan").classList.toggle("off", !on);
}

/* Meters and the idle wave are drawn once; only their level changes. The wave is decoration, not measured audio. */
function buildRecorder() {
  const segs = "<i></i>".repeat(METER_SEGMENTS);
  $$(".meter").forEach((m) => { m.innerHTML = `<div class="row-s">${segs}</div><div class="fill"><div class="row-s">${segs}</div></div>`; });
  const random = seededRandom("recorder");
  $("#rec-wave").innerHTML = Array.from({ length: 34 }, (_, i) => {
    const env = 0.35 + 0.65 * Math.abs(Math.sin(i * 0.52) * Math.cos(i * 0.17 + 0.6));
    const h = Math.max(0.18, Math.min(1, env * (0.75 + 0.25 * random())));
    return `<i style="--h:${h.toFixed(2)};--o:${(i / 33).toFixed(2)};--d:${(-random()).toFixed(2)}s"></i>`;
  }).join("");
  setChan("mic", true);
  setChan("system", true);
}

/* The engine reports 0 to 1; its floor is -60 dBFS, so the level reads back as decibels. */
function paintMeter(key, recording, level) {
  const meter = $(`#lvl-${key}`), lvl = Math.min(1, level || 0);
  meter.style.setProperty("--cut", `${Math.round((1 - (recording ? lvl : 0)) * 100)}%`);
  $(`#db-${key}`).textContent = recording ? (lvl > 0 ? `${MINUS}${Math.round(60 - lvl * 60)} dB` : "—") : "";
}

/* The device names the recorder will use: what Settings holds, else the system default. */
function paintDevices() {
  const r = (S.settings || {}).recorder || {};
  const mic = r.mic_device ? (r.mic_fallback ? `${r.mic_device} (${r.mic_fallback})` : r.mic_device) : r.mic_fallback || "System default";
  const sys = r.output_device || "System default";
  $("#dev-mic").textContent = mic;
  $("#dev-mic").title = mic;
  $("#dev-system").textContent = sys;
  $("#dev-system").title = sys;
}

function applyLive(live) {
  S.live = live;
  const rec = !!live.recording, lv = live.levels || {};
  $("#app").classList.toggle("recording", rec);
  $("#rec").classList.toggle("idle", !rec);
  $("#rec").setAttribute("aria-label", rec ? "Recording in progress" : "Ready to record");
  $("#rec-dot").classList.toggle("off", !rec);
  $("#rec-label").textContent = rec ? "Recording" : "Ready to record";
  $("#rec-hint").textContent = rec ? "Stop with" : "Start with";
  $("#rec-timer").textContent = hms((live.elapsed_ms || 0) / 1000);
  $("#rec-wave").classList.toggle("flat", !rec);
  $("#rec-btn").setAttribute("aria-label", rec ? "Stop recording" : "Start recording");
  $("#rec-btn").title = rec ? "Stop (R)" : "Record (R)";
  $("#rec-btn-txt").textContent = rec ? "Stop recording" : "Start recording";
  $("#rec-btn-ico").setAttribute("href", rec ? "#i-stop" : "#i-rec");
  paintMeter("mic", rec, lv.mic);
  paintMeter("system", rec, lv.screen);
  $("#rec-mic").disabled = $("#rec-system").disabled = rec;
  const setNote = $("#set-note");
  if (setNote) setNote.hidden = !rec;   // the Settings page says device changes wait for the next recording
  const err = $("#rec-error");
  err.hidden = !live.error;
  err.textContent = live.error ? `Recorder: ${live.error}` : "";
  paintDevices();
  updateMicWarning(rec, lv.mic || 0);
}

/* A mic that stays at level 0 for 15 s of recording is a dead device (the system default mic of some webcams
   opens fine and sends silence). The recorder zeroes the level below -60 dBFS, so any room noise reads above 0.
   The warning sits inside the mic block; "Keep waiting" hides it until the mic speaks again or the next recording. */
function updateMicWarning(recording, micLevel) {
  const micOn = recording && chanOn("mic");
  if (!micOn || micLevel > 0) S.micSilentSince = null;
  else if (!S.micSilentSince) S.micSilentSince = DEV_DATA === "silent" ? Date.now() - 134000 : Date.now();
  const silent = !!(micOn && S.micSilentSince && Date.now() - S.micSilentSince >= (DEV_DATA === "silent" ? 0 : MIC_SILENCE_MS));
  if (!silent) S.silenceDismissed = false;
  const show = silent && !S.silenceDismissed;
  $("#grp-mic").classList.toggle("warn", show);
  $("#rec-warn").hidden = !show;
  $("#mic-ico").setAttribute("href", show ? "#i-mic-off" : "#i-mic");
  if (show) {
    $("#warn-text").textContent = `Silent since ${timeOf(new Date(S.micSilentSince))}, for ${clock((Date.now() - S.micSilentSince) / 1000)}. Your voice is not being recorded.`;
    $("#db-mic").textContent = "Silent";
  }
  $("#db-mic").classList.toggle("warn", show);
}

async function toggleRecording() {
  if (S.recBusy) return;
  S.recBusy = true;
  $("#rec-btn").disabled = true;
  try {
    if (S.live.recording) {
      const res = await api("/api/record/stop", { method: "POST" });
      toast(res.queued ? "Recording saved. Processing started." : "Recording saved.");
      S.selected = res.id;
    } else {
      await api("/api/record/start", { method: "POST" });
    }
    const st = await api("/api/state");
    applyState(st);
    await refreshList();
    if (!S.live.recording && S.selected) await select(S.selected);
  } catch (e) {
    applyLive({ ...S.live, error: e.message });
    toast(e.message, true);
  } finally {
    S.recBusy = false;
    $("#rec-btn").disabled = !!S.offlineSince;
  }
}

async function saveRecorderToggle() {
  try {
    S.settings = await api("/api/settings", {
      method: "PUT",
      body: { recorder: { record_mic: chanOn("mic"), record_system: chanOn("system") } },
    });
  } catch (e) { toast(e.message, true); }
}

/* ---------- recordings list ---------- */

function jobFor(id) {
  return S.jobs.find((j) => j.recording_id === id && (j.state === "running" || j.state === "queued"));
}

/* The reason a recording failed, or "" while it is fine, running or queued. */
function errorOf(rec) {
  const p = rec.pipeline || {};
  if (jobFor(rec.id)) return "";
  return p.error || (p.stage === "error" ? "Processing failed" : "");
}

const cap = (s) => String(s || "").charAt(0).toUpperCase() + String(s || "").slice(1);
const num = (n) => Number(n || 0).toLocaleString("en-GB");   // 2000 reads "2,000"; every count on screen goes through this
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? "" : "s"}`;
/* The first letter of a name for an avatar: a whole character, so an emoji or a letter outside the BMP is never cut in half. */
const initialOf = (name) => (Array.from(String(name || "").trim())[0] || "?").toUpperCase();

/* The status pill of a row. A finished recording has none: the duration stands in its place.
   A failure is spelled out under the row, so its pill only names it. */
function statusOf(rec) {
  const p = rec.pipeline || {};
  if (jobFor(rec.id)) return null;
  if (p.error || p.stage === "error") return { tone: "warn", label: "Failed" };
  if (p.stage === "done") return null;
  if (p.stage === "cancelled") return { tone: "warn", label: "Cancelled", title: "Processing was cancelled. Reprocess to continue." };
  if (p.stage === "interrupted") return { tone: "warn", label: "Interrupted", title: "Stopped when the app closed. Reprocess to continue." };
  if (p.stage === "imported") return { tone: "", label: "Imported" };
  if (p.stage === "partial") return { tone: "", label: "Partial" };
  if (!p.stage) return { tone: "", label: "Not processed" };
  return { tone: "", label: `${stageLabel(p.stage)} ${Math.round((p.progress || 0) * 100)}%` };
}

/* Amber notes after the time: a dead mic and transcript gaps are worth seeing without opening the meeting. */
function notesOf(rec) {
  const notes = [];
  if ((rec.deadTracks || []).includes("mic")) notes.push('<span class="amb" title="The mic device delivered no audio. Check Settings.">Mic: no audio</span>');
  if (rec.coverage && rec.coverage.uncovered > 0) notes.push(`<span class="amb" title="${plural(rec.coverage.uncovered, "segment")} not covered by the corrected transcript">${plural(rec.coverage.uncovered, "gap")}</span>`);
  return notes.map((n) => ` · ${n}`).join("");
}

/* "No. 42": the series number of a recording, counted from the oldest (1) to the newest. */
function indexSeries() {
  const ordered = [...S.recordings].sort((a, b) => String(a.started || "").localeCompare(String(b.started || "")) || a.id.localeCompare(b.id));
  S.seq = new Map(ordered.map((r, i) => [r.id, i + 1]));
}
const seqOf = (id) => S.seq.get(id) || 0;

/* Decorative bars are repeatable for a recording; they are not measured audio peaks. */
function seededRandom(id) {
  let seed = 2166136261;
  for (const c of String(id)) seed = Math.imul(seed ^ c.charCodeAt(0), 16777619);
  return () => { seed = Math.imul(seed ^ (seed >>> 15), 2246822519); seed ^= seed >>> 13; return (seed >>> 0) / 4294967296; };
}
function thumbnail(id) {
  const random = seededRandom(id);
  return `<span class="thumb" aria-hidden="true">${Array.from({ length: 15 }, (_, i) => `<i style="--h:${(0.18 + random() * (0.28 + 0.54 * Math.sin(Math.PI * (i + 1) / 16))).toFixed(3)}"></i>`).join("")}</span>`;
}

function rowHtml(r, selId) {
  const d = r.started ? new Date(r.started) : null;
  const job = jobFor(r.id), err = errorOf(r), st = statusOf(r);
  const time = d ? timeOf(d) : "";
  const length = clock((r.duration || 0) / 1000);
  const actions = `<div class="ra"><button class="ib" type="button" data-row-act="open" data-id="${esc(r.id)}" aria-label="Open folder" title="Open folder">${ico("folder", "sm")}</button><button class="ib danger" type="button" data-row-act="delete" data-id="${esc(r.id)}" aria-label="Delete" title="Delete">${ico("trash", "sm")}</button></div>`;
  const cls = `row${r.id === selId ? " sel" : ""}`;
  const cur = r.id === selId ? ' aria-current="true"' : "";
  if (job) {
    const pct = Math.round((job.progress || 0) * 100);
    const step = job.state === "queued" ? "Queued" : `${stageLabel(job.stage)} · ${pct}%`;
    return `<li><div class="${cls}" data-id="${esc(r.id)}" tabindex="0"${cur} title="${esc(r.name)}">
      <span class="well proc"><svg class="ring" viewBox="0 0 20 20" style="--p:${pct / 100}" aria-hidden="true"><circle class="t" cx="10" cy="10" r="8"/><circle class="v" cx="10" cy="10" r="8"/></svg></span>
      <div class="rtx"><div class="rt" dir="auto">${esc(r.name)}</div><div class="rm step">${esc(step)}</div></div>
      <div class="rd mono">${length}</div>${actions}
      <div class="prog"><b style="width:${pct}%"></b></div></div></li>`;
  }
  const pill = st ? `<span class="pill ${st.tone}"${st.title ? ` title="${esc(st.title)}"` : ""}>${esc(st.label)}</span>` : "";
  const bad = !!err || (st && st.tone === "warn");
  const meta = [time, st ? length : ""].filter(Boolean).join(" · ");
  const open = S.filter === "open" ? openItemList().filter((x) => x.rid === r.id).length : 0;   // on the Open items tab the pill is the count, not the length
  return `<li><div class="${cls}" data-id="${esc(r.id)}" tabindex="0"${cur} title="${esc(r.name)}">
    <span class="well${bad ? " bad" : ""}">${ico(bad ? "alert" : "doc")}</span>
    <div class="rtx"><div class="rt" dir="auto">${esc(r.name)}</div><div class="rm">${meta}${notesOf(r)}</div></div>
    <div class="rd${st || open ? "" : " mono"}">${open ? `<span class="pill tint">${num(open)} open</span>` : st ? pill : length}</div>${actions}</div>
    ${err ? `<div class="err" role="alert"><p>${esc(err)}</p><div class="acts"><button class="btn sm" type="button" data-retry="${esc(r.id)}">${ico("retry", "sm")}Retry</button><button class="link" type="button" data-go="settings">Open settings</button></div></div>` : ""}</li>`;
}

function listHtml(recs, selId) {
  const groups = [];
  for (const r of recs) {
    const d = r.started ? new Date(r.started) : null;
    const day = d ? dayLabel(d) : "Unknown date";
    if (!groups.length || groups[groups.length - 1].day !== day) groups.push({ day, rows: [] });
    groups[groups.length - 1].rows.push(r);
  }
  return groups.map((g) => `<li class="day"><span>${esc(g.day)}</span></li>${g.rows.map((r) => rowHtml(r, selId)).join("")}`).join("");
}

/* The recordings the active filter keeps. "Open items" keeps the meetings the engine lists an open item for. */
function visibleRecordings() {
  if (S.filter === "processing") return S.recordings.filter((r) => jobFor(r.id));
  if (S.filter === "failed") return S.recordings.filter((r) => errorOf(r));
  if (S.filter === "open") {
    const ids = new Set(openItemList().map((x) => x.rid));
    return S.recordings.filter((r) => ids.has(r.id));
  }
  return S.recordings;
}

const FILTER_EMPTY = { processing: "Nothing is processing", failed: "No failed recordings", open: "No open items" };

function libraryEmptyHtml() {
  return `<li class="lib-empty"><span class="well">${ico("list")}</span><h3>Nothing recorded yet</h3>
    <p>Recordings appear here, grouped by day, with their status while they process.</p>
    <ul class="tips"><li><span class="kbd">R</span><span>Start or stop recording anywhere</span></li>
    <li><span class="kbd">Ctrl K</span><span>Search every meeting and passage</span></li></ul></li>`;
}

function renderList() {
  const visible = visibleRecordings(), selId = S.view === "library" ? S.selected : null;
  $("#library-count").textContent = plural(S.recordings.length, "recording");
  $$("#lib-filter [data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === S.filter)));
  V.on = visible.length > VIRTUAL_FROM;
  if (V.on) virtualList(visible, selId);
  else {
    V.body = ""; V.from = V.to = -1; V.items = [];
    $("#list").innerHTML = visible.length ? listHtml(visible, selId)
      : !S.recordings.length ? (S.ready ? libraryEmptyHtml() : "") : `<li class="list-note">${FILTER_EMPTY[S.filter] || "No recordings"}</li>`;
  }
  paintCompact();
}

/* A list of more than VIRTUAL_FROM rows draws only the rows in view and a buffer above and below; two spacer items stand for the rest, so
   the scrollbar still spans every row. Under that count the list is drawn whole (listHtml), as it always was. Rows differ in height (a
   failed one carries its reason), so each drawn item is measured and the measure kept; an item not yet drawn is taken at the height of the
   last one of its kind. After a draw the scroll position is moved by however much the measure moved the item at the top of the view. */
const VIRTUAL_FROM = 5000;
const V_BUFFER = 800;   // px drawn above and below the view
const V = { on: false, items: [], index: new Map(), h: new Map(), offs: [0], est: { day: 32, row: 52, err: 120 }, sampled: {}, from: -1, to: -1, body: "", selId: null, revealed: null, raf: 0 };

function virtualBuild(recs) {
  const items = [], index = new Map();
  let day = null;
  for (const r of recs) {
    const label = r.started ? dayLabel(new Date(r.started)) : "Unknown date";
    if (label !== day) { day = label; items.push({ key: `d:${label}`, day: label, e: "day" }); }
    index.set(r.id, items.length);
    items.push({ key: r.id, rec: r, e: errorOf(r) ? "err" : "row" });
  }
  V.items = items; V.index = index;
  virtualLayout();
}

/* offs[i] is where item i starts, offs[n] the whole height. */
function virtualLayout() {
  const offs = new Array(V.items.length + 1);
  let y = 0;
  V.items.forEach((it, i) => { offs[i] = y; y += V.h.get(it.key) ?? V.est[it.e]; });
  offs[V.items.length] = y;
  V.offs = offs;
}

/* The last item that starts at or above y. */
function virtualAt(y) {
  let lo = 0, hi = V.items.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (V.offs[mid] <= y) lo = mid; else hi = mid - 1; }
  return lo;
}

function virtualSpacers(list, from, to) {
  list.firstElementChild.style.height = `${V.offs[from]}px`;
  list.lastElementChild.style.height = `${V.offs[V.items.length] - V.offs[to]}px`;
}

function virtualPaint(force) {
  const list = $("#list"), n = V.items.length;
  if (!V.on || !n) return;
  const top = list.scrollTop, view = list.clientHeight, first = virtualAt(top), last = virtualAt(top + view);
  if (!force && first >= V.from && last < V.to) return;
  const from = virtualAt(top - V_BUFFER), to = Math.min(n, virtualAt(top + view + V_BUFFER) + 1);
  const body = V.items.slice(from, to).map((it) => (it.rec ? rowHtml(it.rec, V.selId) : `<li class="day"><span>${esc(it.day)}</span></li>`)).join("");
  if (body === V.body && from === V.from && to === V.to && list.firstElementChild?.classList.contains("vs")) { virtualSpacers(list, from, to); return; }   // the same rows: keep them, and the focus and hover on them
  const on = document.activeElement, focusId = on && on.classList && on.classList.contains("row") && list.contains(on) ? on.dataset.id : null;
  const shift = top - V.offs[first];
  V.body = body; V.from = from; V.to = to;
  list.innerHTML = `<li class="vs" aria-hidden="true"></li>${body}<li class="vs" aria-hidden="true"></li>`;
  const kids = list.children, seen = {};
  let moved = false;
  for (let j = from; j < to; j++) {
    const it = V.items[j], h = kids[1 + j - from].getBoundingClientRect().height;
    if (Math.abs((V.h.get(it.key) ?? -1) - h) > 0.5) { V.h.set(it.key, h); moved = true; }
    if (!V.sampled[it.e]) (seen[it.e] ||= []).push(h);
  }
  for (const e in seen) { V.est[e] = seen[e].reduce((a, b) => a + b, 0) / seen[e].length; V.sampled[e] = true; moved = true; }
  if (moved) virtualLayout();
  virtualSpacers(list, from, to);
  if (moved && Math.abs(list.scrollTop - (V.offs[first] + shift)) > 0.5) list.scrollTop = V.offs[first] + shift;
  if (focusId) { const el = list.querySelector(`.row[data-id="${CSS.escape(focusId)}"]`); if (el) el.focus({ preventScroll: true }); }
}

/* Scrolls the list just far enough to show item i whole, with its day header when it is the day's first. */
function virtualReveal(i) {
  const list = $("#list"), head = i > 0 && !V.items[i - 1].rec ? i - 1 : i;
  if (V.offs[head] < list.scrollTop) list.scrollTop = V.offs[head];
  else if (V.offs[i + 1] > list.scrollTop + list.clientHeight) list.scrollTop = V.offs[i + 1] - list.clientHeight;
}

function virtualList(recs, selId) {
  V.selId = selId;
  virtualBuild(recs);
  const i = selId && V.revealed !== selId ? V.index.get(selId) : undefined;   // a new selection is brought into view once; a poll never moves the list
  if (i !== undefined) {
    V.revealed = selId;
    const list = $("#list");
    if (V.offs[i] < list.scrollTop || V.offs[i + 1] > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, V.offs[i] - (list.clientHeight - (V.offs[i + 1] - V.offs[i])) / 2);
  }
  virtualPaint(true);
}

/* Only a few rows are in the page, so Tab cannot walk the whole list: the arrow keys, Page Up and Down, Home and End do. */
function virtualKey(e) {
  const row = e.target;
  if (!V.on || !row.classList || !row.classList.contains("row") || !["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"].includes(e.key)) return;
  const list = $("#list"), cur = V.index.get(row.dataset.id), n = V.items.length, page = Math.max(1, Math.floor(list.clientHeight / V.est.row) - 1);
  if (cur === undefined) return;
  e.preventDefault();
  const step = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page }[e.key];
  let j = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : Math.max(0, Math.min(n - 1, cur + step));
  const dir = e.key === "Home" || (step > 0 && e.key !== "End") ? 1 : -1;
  while (V.items[j] && !V.items[j].rec) j += dir;   // a day header is not a stop
  if (!V.items[j]) return;
  virtualReveal(j);
  virtualPaint(true);
  const el = list.querySelector(`.row[data-id="${CSS.escape(V.items[j].key)}"]`);
  if (el) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: "nearest" }); }
  if (e.key === "End") list.scrollTop = list.scrollHeight;   // the very end, with the list's bottom padding
  else if (e.key === "Home") list.scrollTop = 0;
}

/* The small window (under 600 px, style.css) shows the recorder and the newest processing item only. The item is drawn from the same jobs
   and recordings as the list, so it is always current; hidden wide, shown narrow. */
function paintCompact() {
  const sec = $("#cmp-proc"), jobs = S.jobs.filter((j) => j.state === "running" || j.state === "queued");
  const job = jobs.find((j) => j.state === "running") || jobs[0];
  sec.hidden = !job;
  if (!job) return;
  const rec = S.recordings.find((r) => r.id === job.recording_id), pct = Math.round((job.progress || 0) * 100);
  const step = job.state === "queued" ? "Queued" : `${stageLabel(job.stage)} · ${pct}%`;
  $("#cmp-n").textContent = jobs.length;
  $("#cmp-item").innerHTML = `<span class="well proc"><svg class="ring" viewBox="0 0 20 20" style="--p:${pct / 100}" aria-hidden="true"><circle class="t" cx="10" cy="10" r="8"/><circle class="v" cx="10" cy="10" r="8"/></svg></span>
    <div class="cmp-b"><div class="cmp-t">${esc(rec ? rec.name : "Recording")}</div><div class="cmp-s">${esc(step)}</div></div>
    <button class="ib" type="button" data-row-act="cancel" data-id="${esc(job.recording_id)}" aria-label="Cancel processing" title="Cancel processing">${ico("x")}</button>
    <div class="prog" role="progressbar" aria-label="Processing progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><b style="width:${pct}%"></b></div>`;
}

async function refreshList() {
  try {
    S.recordings = await api("/api/recordings");
    S.lastListFetch = Date.now();
    indexSeries();
    renderList();
    refreshOpenItems();
  } catch (e) {
    if (S.ready && !S.offlineSince) $("#list").innerHTML = `<li class="inline-error">${esc(e.message)}</li>`;   // an engine that is down has its own card
  }
}

/* Open action items across meetings: a list of {rid, meeting, started, index, text, done, time_ms?}. While the
   endpoint answers an error (an older engine) the filter stays hidden. */
let doneN = 0;   // done marks sent from the Open items page and not yet answered
const openItemList = () => (Array.isArray(S.openItems) ? S.openItems : []);
async function refreshOpenItems() {
  if (S.openItems === false) return;
  try { S.openItems = await api("/api/actions?open=1"); }
  catch (_) { if (S.openItems === null) S.openItems = false; else return; }
  paintOpenTab();
  if (S.openItems === false && S.filter === "open") { S.filter = "all"; renderList(); }
  else if (S.filter === "open") renderList();   // the pills on the rows are these counts
  if (S.view === "open" && !doneN) paintOpenItems();   // while a done mark is on its way the page shows the optimistic list
}

/* ---------- state polling ---------- */

function applyState(st) {
  const prev = new Map(S.jobs.map((j) => [j.recording_id, j.state]));
  const wasRecording = S.live.recording;
  S.jobs = st.jobs || [];
  applyLive(st.recording || {});
  const finished = S.jobs.filter((j) => prev.get(j.recording_id) && prev.get(j.recording_id) !== j.state);
  const sig = S.jobs.map((j) => `${j.recording_id}:${j.state}:${j.stage}:${Math.round(j.progress * 100)}`).join("|") + `|${S.live.recording}`;
  if (sig !== S.listSig) { S.listSig = sig; renderList(); }
  if (finished.length || wasRecording !== S.live.recording) refreshList();
  if (S.view === "library" && S.selected && S.detail) {
    paintLive();
    /* While a job runs, the detail is read again every 2.5 s: it carries the chunk count the poll does not. */
    if (finished.some((j) => j.recording_id === S.selected) || (jobFor(S.selected) && Date.now() - S.lastDetail > 2500)) refreshDetail();
  }
}

/* Full-pane state while the engine does not answer: "Starting the engine" for 30 s, then the error. */
function setOffline(err) {
  const el = $("#offline"), eng = $("#eng");
  if (!err) {
    S.offlineSince = null; S.offlineMode = null; el.hidden = true; el.removeAttribute("data-mode");
    eng.className = "eng"; eng.title = "Engine running";
    paintEngineDown(null);
    return;
  }
  S.offlineSince = S.offlineSince || Date.now() - (DEV_DATA === "offline-failed" ? 31000 : 0);   // the fixture skips the 30 s wait
  el.hidden = false;
  const failed = Date.now() - S.offlineSince > 30000;
  eng.className = failed ? "eng down" : "eng wait";
  eng.title = failed ? "The engine is not responding" : "Starting the engine";
  const mode = failed ? "failed" : "starting";
  if (mode !== S.offlineMode) {
    S.offlineMode = mode;
    S.logHtml = "";
    el.dataset.mode = mode;
    el.innerHTML = offlineHtml(mode);
  }
  const detail = $("#offline-error");
  if (detail) detail.textContent = err.message;
  paintEngineDown(mode);
  if (IN_TAURI) showEngineStatus();
}

/* The card that stands over the main area. Starting: a spinner, a bar with no number (the engine reports no progress) and, in the desktop app, the live log.
   Not responding: the reason, how to start it again, and the end of the log. The log exists only through the desktop shell's engine_status. */
function offlineHtml(mode) {
  const logCard = IN_TAURI ? `<section class="off-log-card" hidden><div class="olh"><b>Engine log</b>${mode === "starting" ? '<span id="off-live" class="pill tint">Live</span>' : ""}<span class="sp"></span>
      <button id="off-copy" class="btn sm ghost" type="button">${ico("copy", "sm")}Copy</button></div><div id="off-log" class="off-log" tabindex="0" aria-label="Engine log"></div></section>` : "";
  if (mode === "starting") {
    return `<div class="off-h"><span class="off-ico run"><span class="spinner"></span></span><div class="off-t"><h2 id="off-title">Engine starting</h2><p>Waiting for the engine to answer</p></div>
      <span id="off-state" class="pill warn"><i class="sd"></i>Starting</span></div>
      <div class="indet" role="progressbar" aria-label="Starting the engine"><i></i></div>${logCard}`;
  }
  return `<div class="off-h"><span class="off-ico">${ico("alert")}</span><div class="off-t"><h2 id="off-title">The engine is not responding</h2><p id="offline-error"></p></div>
    ${IN_TAURI ? `<button class="btn primary" id="restart-engine" type="button">${ico("retry", "sm")}Restart engine</button>` : ""}</div>
    ${IN_TAURI ? "" : '<div id="off-cmd" class="off-cmd"><p>Start it from the project folder with:</p><pre>uv run python -m afterhear serve</pre></div>'}${logCard}`;
}

/* While the engine is down the recorder cannot record and the library is the copy read earlier. */
function paintEngineDown(mode) {
  const note = $("#rec-note");
  note.hidden = !mode;
  note.textContent = mode === "failed" ? "Recording needs the engine. Restart it to record again." : mode ? "The recorder opens as soon as the engine answers." : "";
  $("#rec-btn").disabled = !!mode;
  $("#lib-note").hidden = !(mode && S.recordings.length);
  const ce = $("#cmp-eng");
  ce.className = `pill ${mode === "failed" ? "bad" : mode ? "warn" : "ok"}`;
  ce.innerHTML = `<i class="sd"></i>${mode === "failed" ? "Not responding" : mode ? "Engine starting" : "Engine running"}`;
}

/* The desktop shell knows why the engine is down: its own error and the end of the engine's log. A line that names a failure is marked. */
async function showEngineStatus() {
  try {
    const st = await tauri("engine_status"), box = $("#off-log");
    if (!box) return;
    const raw = Array.isArray(st.log_tail) ? st.log_tail : String(st.log_tail || "").split("\n");
    const lines = [...(st.error ? [String(st.error)] : []), ...raw].filter((l) => String(l).trim()).slice(-20);
    const html = lines.map((l) => `<div class="ll${/error|exception|traceback|out of memory|panic/i.test(l) ? " hot" : ""}">${esc(l)}</div>`).join("");
    if (html !== S.logHtml) { S.logHtml = html; box.innerHTML = html; box.scrollTop = box.scrollHeight; }
    box.closest(".off-log-card").hidden = !lines.length;
  } catch (_) { const card = $(".off-log-card"); if (card) card.hidden = true; /* the message above still says what failed */ }
}

async function restartEngine() {
  try {
    API_BASE = "";
    await tauri("restart_engine");
    S.offlineSince = Date.now();
    S.offlineMode = null;
    setOffline(new Error("restarting"));
  } catch (e) { toast(`Could not restart the engine: ${e}`, true); }
}

async function tick() {
  let busy = false, offline = false;
  try {
    await resolveApiBase();
    /* first start: settings and the list load beside the state, so the first meeting appears one round trip sooner */
    if (!S.ready) S.boot = Promise.all([api("/api/settings").catch(() => null), refreshList()]);
    const st = await api("/api/state");
    if (!S.ready) { S.ready = true; await startApp(st); }
    setOffline(null);
    applyState(st);
    busy = S.live.recording || S.jobs.some((j) => j.state === "running" || j.state === "queued");
    if (Date.now() - S.lastListFetch > 15000) refreshList();
  } catch (e) {
    offline = true;
    if (IN_TAURI) API_BASE = "";   // the shell may have restarted the engine on another port
    setOffline(e);
  }
  setTimeout(tick, offline ? 1000 : S.live.recording ? 500 : busy ? 1000 : 5000);
}

/* ---------- meeting view ---------- */

/* The engine names its pipeline stages after the steps; people read the verbs. */
const STAGE = { convert: "Preparing audio", asr: "Transcribing", merge: "Merging", postprocess: "Correcting", index: "Indexing" };
const stageLabel = (s) => STAGE[s] || cap(s);

/* The three steps a person sees. convert, asr and merge are one "Transcribe". */
const STEPS = [
  { key: "asr", label: "Transcribe", covers: ["convert", "asr", "merge"], wait: "Waiting to start" },
  { key: "postprocess", label: "Correct transcript", covers: ["postprocess"], wait: "Waiting for transcription" },
  { key: "index", label: "Index for search", covers: ["index"], wait: "Waiting for the corrected transcript" },
];

function showLibraryEmpty() {
  setView("library");
  S.detail = null;
  renderPlayerBand();
  /* With no recordings there is no list to pick from, so the pane says what to do instead. */
  if (S.ready && !S.recordings.length) $("#main").className = "main scr s-fr";   // cards on the ground, like Search and Open items
  $("#main").innerHTML = S.ready && !S.recordings.length ? firstRunHtml()
    : '<div class="empty"><h2>Select a recording</h2><div>Pick one from the list, or press the red button to record.</div></div>';
}

/* First run: what happens after Stop, what a finished meeting shows (a labelled sample), what is ready, and the shortcuts that exist.
   The engine reports no level while idle and no timings before the first job, so neither is drawn. */
function firstRunHtml() {
  const mic = $("#dev-mic").textContent, sys = $("#dev-system").textContent, asr = (S.settings || {}).asr || {};
  const row = (icon, title, text, tail = "") => `<li class="fr-row"><span class="well">${ico(icon)}</span><div class="fr-t"><b>${title}</b><span>${esc(text)}</span></div>${tail}</li>`;
  const steps = [["Transcribe", "The speech becomes text, with who spoke and when."], ["Correct transcript", "A language model fixes the names and technical terms the first pass got wrong."], ["Index for search", "Every passage becomes searchable, and you can ask questions with citations."]];
  const sample = (n, text, at, me) => `<li class="fr-li">${n ? `<span class="n-i">${n}</span>` : '<span class="ck-s"></span>'}<p>${text}</p>${me ? '<span class="pill tint">You</span>' : ""}<span class="ts">${at}</span></li>`;
  return `<div class="fr">
    <section class="card fr-hero rise" style="--i:2"><h1>Record your first meeting</h1><p>When you stop, the audio is transcribed on this machine.<br>Then you get a summary, the decisions, and who owes what.</p>
      <ol class="fr-steps">${steps.map(([t, d], i) => `<li class="fr-step"><span class="n-i">${i + 1}</span><h3>${t}</h3><p>${d}</p></li>`).join("")}</ol></section>
    <section class="card fr-sample rise" style="--i:3"><div class="ch"><h2>What a finished meeting shows</h2><span class="sp"></span><span class="pill">Sample</span></div>
      <p class="fr-name">Weekly platform sync</p>
      <h3 class="fr-h">Decisions</h3><ul class="fr-list">${sample(1, "Move the release to Friday afternoon", "12:40")}${sample(2, "Keep the old service read-only for a week", "18:05")}</ul>
      <h3 class="fr-h">Action items</h3><ul class="fr-list">${sample("", "Write the rollback runbook", "20:14", true)}${sample("", "Send the schedule to the team", "26:48")}</ul>
      <p class="fr-foot">Answers come first. The transcript sits underneath as evidence, and every line links back to the audio.</p></section>
    <section id="fr-ready" class="card rise" style="--i:4"><div class="ch"><h2>Before you start</h2><span class="sp"></span><button type="button" class="link" data-go="settings">Open settings</button></div>
      <ul class="fr-rows">${row("chip", "Engine", `${asr.backend || "ASR"} · ${asr.model || "default model"}`, '<span class="pill ok"><i class="sd"></i>Running</span>')}
      ${row("mic", "Microphone", mic)}${row("speaker", "System audio", sys)}
      ${IN_TAURI ? row("open", "Tray", "Keeps recording when you close the window", '<span class="pill ok"><i class="sd"></i>Active</span>') : ""}</ul>
      <p class="fr-foot">${ico("lock", "sm")}Audio and text stay on this machine.</p></section>
    <section id="fr-keys" class="card rise" style="--i:5"><div class="ch"><h2>Shortcuts</h2></div>
      <ul class="fr-rows">${[["R", "Start or stop recording"], ["Ctrl K", "Search meetings and passages"], ["T", "Trim the recording you have open"]].map(([k, t]) => `<li class="fr-row"><span class="fr-t"><b>${t}</b></span><span class="kbd">${k}</span></li>`).join("")}</ul></section></div>`;
}

async function select(id, opts = {}) {
  if (S.selected !== id) S.trim = null;
  S.selected = id;
  S.spk = "all";
  S.tq = "";
  S.tqOpen = false;
  lastPlaying = -1;
  S.pendingSeek = opts.ms ?? null;
  S.notes = null;
  S.selNotch = null;
  setView("library");
  const sel = $('.row[aria-current="true"]');
  if (sel) sel.scrollIntoView({ block: "nearest" });
  const token = S.loadToken;
  $("#main").innerHTML = '<div class="loading">Loading...</div>';
  /* the transcript notes load beside the detail; a recording with no transcript yet answers 404, which just means no notes */
  const notesReq = loadNotesFor(id);
  try {
    const detail = await api(`/api/recordings/${encodeURIComponent(id)}`);
    if (token !== S.loadToken) return;
    S.detail = detail;
    S.lastDetail = Date.now();
    const notes = await notesReq;
    if (token !== S.loadToken) return;
    S.notes = { id, ...notes };
    buildRecordingView();
  } catch (e) {
    if (token !== S.loadToken) return;
    $("#main").innerHTML = `<div class="banner err" style="margin:1.75rem 2.5rem"><span>${esc(e.message)}</span></div>`;
  }
}

const loadNotesFor = (id) => api(`/api/recordings/${encodeURIComponent(id)}/md`).then((res) => parseNotes(res.html)).catch(() => ({ decisions: [], actions: [], topics: [] }));

/* The language of a recording is whatever most of its segments were tagged with. */
function langCodeOf(d) {
  const count = {};
  for (const s of d.segments || []) if (s.lang) count[s.lang] = (count[s.lang] || 0) + 1;
  const top = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : "";
}
function languageOf(d) {
  const code = langCodeOf(d);
  if (!code) return "";
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code; } catch (_) { return code; }
}

const fitTitle = (el) => { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; };
const fullDate = (d) => {
  const day = dayLabel(d);
  return `${day === "Today" || day === "Yesterday" ? day : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" })} · ${timeOf(d)}`;
};
const hasResults = (d) => !!(d.md || (d.segments || []).length || ((d.summary || {}).actionItems || []).length);
/* A job on a recording that has nothing to show yet: every card says what is coming instead of looking empty. */
const waiting = (d) => !!jobFor(d.id) && !hasResults(d);
const liveSig = (d) => { const job = jobFor(d.id), p = d.pipeline || {}; return [!!job, job && job.state, p.stage, p.chunksTotal, waiting(d), hasResults(d)].join("|"); };
const resultsSig = (d) => (d ? [d.md, (d.segments || []).length, ((d.summary || {}).actionItems || []).length, d.hasAudio, JSON.stringify(d.speakers || {})].join("|") : "");

/* [tone, label] of the status pill. */
function pillOf(d) {
  const job = jobFor(d.id), p = d.pipeline || {};
  if (job) return job.state === "queued" ? ["", "Queued"] : ["run", `${stageLabel(job.stage)} · ${Math.round((job.progress || 0) * 100)}%`];
  if (p.error || p.stage === "error") return ["warn", "Failed"];
  return ({ done: ["ok", "Ready"], cancelled: ["warn", "Cancelled"], interrupted: ["warn", "Interrupted"], imported: ["", "Imported"], partial: ["", "Partial"] })[p.stage] || ["", p.stage ? cap(p.stage) : "Not processed"];
}
const pillHtml = ([tone, label]) => `<span id="st-pill" class="pill${tone ? ` ${tone}` : ""}">${tone === "ok" ? '<i class="sd"></i>' : tone === "run" ? '<i class="sd live"></i>' : ""}${esc(label)}</span>`;

/* ---- voices: who spoke, for how long, under what name ---- */

/* Speaker "1" is the mic (the owner); every other label is a voice on the system audio. Named voices come from the detail's
   `speakers` map; an unnamed one is "Others" when it is the only one, else "Speaker N" counted after You. */
function voiceList() {
  const d = S.detail, segs = d.segments || [], ms = {}, sample = {};
  segs.forEach((s, i) => {
    const k = labelOf(s);
    ms[k] = (ms[k] || 0) + Math.max(0, (s.end_ms || 0) - (s.start_ms || 0));
    if (!(k in sample)) sample[k] = i;
  });
  const total = Object.values(ms).reduce((a, b) => a + b, 0) || 1;
  const hasMe = "1" in ms, others = Object.keys(ms).filter((k) => k !== "1").sort(), names = d.speakers || {};
  const make = (k, me, n) => ({ label: k, me, ms: ms[k], pct: Math.round((ms[k] / total) * 100), sample: segs[sample[k]],
    name: me ? "You" : String(names[k] || "").trim() || (others.length > 1 ? `Speaker ${n + (hasMe ? 2 : 1)}` : "Others"), named: me || !!String(names[k] || "").trim(), tone: Math.min(n, 2) + 1 });
  return [...(hasMe ? [make("1", true, 0)] : []), ...others.map((k, n) => make(k, false, n))];
}
const labelOf = (s) => (s.speaker === "1" ? "1" : s.speaker && s.speaker !== "?" ? String(s.speaker) : "0");

function talkHtml(voices) {
  const you = voices.find((v) => v.me), others = voices.filter((v) => !v.me);
  const oth = others.reduce((a, v) => a + v.pct, 0), youPct = you ? you.pct : 0;
  const label = `Talk time from transcript: You ${youPct} percent, Others ${oth} percent`;
  return `<div class="talk" role="img" aria-label="${label}"><div class="tk-h"><span>Talk time</span><span class="srcn">from transcript</span></div>
    <div class="tk-b"><span class="who"><i class="k"></i>You <b>${youPct}%</b></span>
    <div class="bar">${you ? `<b style="flex:${Math.max(1, youPct)}"></b>` : ""}<div class="oth" style="flex:${Math.max(1, oth)}">${others.map((v) => `<b class="s${v.tone}" style="flex:${Math.max(1, v.pct)}" title="${esc(v.name)} ${v.pct}%"></b>`).join("")}</div></div>
    <span class="who"><i class="k o"></i>Others <b>${oth}%</b></span></div></div>`;
}

function segRowHtml(s, i, voices) {
  const v = voices.find((x) => x.label === labelOf(s)) || { me: false, name: "Others", tone: 1 };
  const flags = (s.flags || []).map((f) => `<span class="flag">${esc(f)}</span>`).join("");
  return `<li class="tl${s.flags && s.flags.length ? " dim" : ""}" data-i="${i}" data-t="${s.start_ms / 1000}"><button class="ts" type="button" aria-label="Seek to ${clock(s.start_ms / 1000)}">${clock(s.start_ms / 1000)}</button>
    <div><div class="who${v.me ? "" : ` o s${v.tone}`}"><i></i>${esc(v.name)}${s.lang ? ` <em>${esc(s.lang.toUpperCase())}</em>` : ""}</div><p dir="auto"${s.lang ? ` lang="${esc(s.lang)}"` : ""}>${esc(s.text)}${flags}</p></div></li>`;
}

/* The rows the speaker filter and the search box keep. Painted alone, so the player and the cards stay as they are. */
function paintTranscript() {
  const box = $("#tls");
  if (!box || !S.detail) return;
  const voices = voiceList(), q = norm(S.tq);
  const rows = (S.detail.segments || []).map((s, i) => ({ s, i }))
    .filter(({ s }) => (S.spk === "all" || (S.spk === "you") === (s.speaker === "1")) && (!q || norm(s.text).includes(q)));
  box.innerHTML = rows.length ? rows.map(({ s, i }) => segRowHtml(s, i, voices)).join("") : '<li class="tls-none">No lines match.</li>';
  lastPlaying = -1;
  const a = $("#player");
  highlightSegment(a ? a.currentTime : 0, true, false);
}

/* ---- the cards ---- */

const iconBtn = (act, icon, label, off) => `<button class="ib${act === "delete" ? " danger" : ""}" type="button" data-act="${act}" aria-label="${label}" title="${label}"${off ? " disabled" : ""}>${ico(icon)}</button>`;

function headCard(d) {
  const started = d.started ? new Date(d.started) : null, lang = languageOf(d), job = jobFor(d.id), busy = !!job;
  const sum = (d.summary || {}).sentenceSummary;
  return `<section class="card c-head rise" style="--i:2" aria-label="Selected recording">
    <div class="h-meta">${pillHtml(pillOf(d))}${started ? `<span class="m">${esc(fullDate(started))}</span>` : ""}<span class="m mono">${clock(d.duration / 1000)}</span>${lang ? `<span class="m">${esc(lang)}</span>` : ""}<span class="sp"></span>
      <div class="tools" role="toolbar" aria-label="Meeting actions">${iconBtn("all", "retry", "Reprocess all", busy)}${iconBtn("asr", "wave", "Re-transcribe", busy)}${iconBtn("regen", "spark", "Regenerate notes", busy)}${iconBtn("index", "index", "Reindex", busy)}${iconBtn("open", "folder", "Open folder")}<span class="sepv"></span>${iconBtn("delete", "trash", "Delete meeting")}</div></div>
    <div class="h-title"><h1><textarea id="title" class="title" rows="1" maxlength="120" dir="auto" aria-label="Title" spellcheck="false">${esc(d.name)}</textarea><button class="ib" type="button" data-rename aria-label="Rename" title="Rename">${ico("pencil", "sm")}</button></h1>
      <div class="btns"><button class="btn" type="button" data-act="trim" aria-pressed="${!!S.trim}">${ico("cut", "sm")}Trim</button><button class="btn primary" type="button" data-export${hasResults(d) ? "" : " disabled"}>${ico("export", "sm")}Export notes</button></div></div>
    ${sum ? `<p class="h-sum">${esc(sum)}</p>` : ""}
    <div id="banner"></div>
    <div id="player-slot"></div><div id="trim-slot"></div></section>`;
}

function updateBanner() {
  const el = $("#banner");
  if (!el || !S.detail) return;
  const d = S.detail, p = d.pipeline || {};
  const dead = (d.deadTracks || []).includes("mic") ? '<div class="banner warn"><span>Mic: no audio. The device delivered no audio; check Settings.</span></div>' : "";
  let state = "";
  if (jobFor(d.id)) state = "";
  else if (p.error || p.stage === "error") state = `<div class="banner err" role="alert"><span><strong>Processing failed.</strong> ${esc(p.error || "")}</span><button class="btn xs" type="button" data-act="all">Retry</button></div>`;
  else if (p.stage === "cancelled") state = '<div class="banner"><span><strong>Processing cancelled.</strong></span><button class="btn xs" type="button" data-act="all">Process again</button></div>';
  else if (!hasResults(d)) state = '<div class="banner"><span>Not processed yet. Use <strong>Reprocess all</strong> to transcribe this recording.</span></div>';
  el.innerHTML = state + dead;
}

function decisionsCard(d) {
  const items = decisionList(), proc = !hasResults(d);
  const body = items.length
    ? `<ol>${items.map((x, i) => `<li class="li"><span class="n-i">${i + 1}</span><p dir="auto">${esc(x.text)}</p>${x.t != null ? `<button class="ts" type="button" data-t="${x.t}" data-n="${x.key}">${clock(x.t)}</button>` : ""}</li>`).join("")}</ol>`
    : proc ? `<div class="stateb"><span class="well">${ico("clock")}</span><div><b>Summary and decisions appear after transcription</b><p>Each decision is written from the transcript with the time it was said.</p></div></div>`
    : '<p class="none-note">No decisions in this meeting.</p>';
  return `<section class="card c-dec rise" style="--i:3"><div class="ch"><h2>Decisions</h2>${items.length ? `<span class="count num">${num(items.length)}</span>` : proc && jobFor(d.id) ? '<span class="pill">Waiting</span>' : ""}</div>${body}</section>`;
}

function actionRowHtml(a) {
  const mark = a.idx != null
    ? `<button class="ck" type="button" role="checkbox" aria-checked="${!!a.done}" data-done="${a.idx}" aria-label="${a.done ? "Mark open" : "Mark done"}"></button>` : "";
  const who = a.me ? '<span class="av a1" aria-hidden="true">Y</span>' : `<span class="av oth" aria-hidden="true">${ico("user")}</span>`;
  return `<li class="li${a.done ? " done" : ""}${a.idx == null ? " nock" : ""}">${mark}${who}<p dir="auto">${esc(a.text)}${a.me ? '<span class="sub">You</span>' : ""}</p>${a.t != null ? `<button class="ts" type="button" data-t="${a.t}" data-n="${a.key}">${clock(a.t)}</button>` : ""}</li>`;
}

function actionsCard(d) {
  const items = actionList(), proc = !hasResults(d);
  const body = items.length ? `<ol id="act-list">${items.map(actionRowHtml).join("")}</ol>`
    : proc ? `<div class="stateb"><span class="well">${ico("clock")}</span><div><b>Action items appear after transcription</b><p>You can check them off once they are written.</p></div></div>`
    : '<p class="none-note">No action items in this meeting.</p>';
  const open = items.filter((a) => !a.done).length;
  return `<section class="card c-act rise" style="--i:4"><div class="ch"><h2>Action items</h2>${items.length ? `<span class="count num" id="act-count">${items.length === open ? num(items.length) : `${num(open)} open of ${num(items.length)}`}</span>` : proc && jobFor(d.id) ? '<span class="pill">Waiting</span>' : ""}</div>${body}</section>`;
}

function chunkState(d) {
  const p = d.pipeline || {};
  return p.chunksTotal ? { total: p.chunksTotal, done: Math.min(p.chunksDone || 0, p.chunksTotal) } : null;
}
const chunkTimes = (d, i, total) => clock((i * (d.duration / 1000)) / total);
/* A long recording has hundreds of chunks (900 for 14 hours): the strip and the tiles draw at most 60 cells, each standing for a run of chunks. */
function chunkCells(c) {
  const n = Math.min(c.total, 60);
  return { n, done: Math.floor((c.done * n) / c.total), first: (i) => Math.floor((i * c.total) / n) };
}

/* A meeting that failed before it had a transcript has nothing to read: no decisions, no action items, no lines. Its page is the failure
   card in their place, not three cards that say "appears after transcription" when nothing will until it is run again. */
const failedBare = (d) => !(d.segments || []).length && !jobFor(d.id) && !!((d.pipeline || {}).error || (d.pipeline || {}).stage === "error");

/* The step it stopped at, what had finished, the engine's own words, and the two ways forward. The engine keeps no log for a single job
   (only the desktop shell has the engine's, and that one is the whole engine's), so none is shown. */
function failCard(d) {
  const steps = stepStates(d), at = steps.find((s) => s.state === "fail"), done = steps.filter((s) => s.state === "done").map((s) => s.label), why = (d.pipeline || {}).error;
  return `<section class="card c-fail rise" style="--i:3" aria-label="Processing failed"><div class="ch"><h2>Processing failed</h2></div>
    <div class="f-b"><span class="well">${ico("alert")}</span><div>${at ? `<b>Stopped at ${esc(at.label)}</b>` : "<b>Stopped before it finished</b>"}
      <p>${done.length ? `Finished before it stopped: ${esc(done.join(", "))}.` : "Nothing had finished when it stopped."}</p></div></div>
    <div class="f-why"><span class="f-k">Reason</span><p dir="auto">${why ? esc(why) : "The engine did not give a reason."}</p></div>
    <div class="f-acts"><button class="btn primary" type="button" data-act="all">${ico("retry", "sm")}Retry</button><button class="btn" type="button" data-go="settings">Open settings</button></div></section>`;
}

function transcriptCard(d) {
  const segs = d.segments || [], c = chunkState(d), job = jobFor(d.id), v = c ? chunkCells(c) : null;
  if (!segs.length) {
    const msg = job ? ["The transcript is written when transcription finishes", "You can already listen to the audio above."] : ["No transcript yet", "Use Reprocess all to transcribe this recording."];
    return `<section class="card c-tr rise" style="--i:5"><div class="ch"><h2>Transcript</h2></div><div class="stateb"><span class="well">${ico("wave")}</span><div><b>${msg[0]}</b><p>${msg[1]}</p></div></div>
      ${c && job ? `<div class="chunkbox"><div class="chunks" style="grid-template-columns:repeat(${v.n},minmax(0,1fr))" role="img" aria-label="${num(c.done)} of ${num(c.total)} chunks transcribed">${Array.from({ length: v.n }, (_, i) => `<i class="${i < v.done ? "d" : i === v.done ? "r" : ""}"></i>`).join("")}</div><div class="cap"><span>Chunks transcribed</span><b id="chunk-cap">${num(c.done)} / ${num(c.total)}</b></div></div>` : ""}</section>`;
  }
  const voices = voiceList();
  return `<section class="card c-tr rise" style="--i:5"><div class="ch"><h2>Transcript</h2>
    <div class="tools-r"><button class="edn" type="button" data-names title="Edit speaker names">${ico("pencil", "sm")}Edit names</button>
      <div class="seg" role="group" aria-label="Speaker">${[["all", "All"], ["you", "You"], ["others", "Others"]].map(([k, l]) => `<button type="button" data-spk="${k}" aria-pressed="${S.spk === k}">${l}</button>`).join("")}</div>
      ${S.tqOpen ? `<input id="tq" class="tq" type="search" placeholder="Search this transcript" aria-label="Search this transcript" value="${esc(S.tq)}">` : ""}
      <button class="ib" type="button" data-tq-toggle aria-label="Search in transcript" title="Search in transcript">${ico("search")}</button></div>
    ${talkHtml(voices)}</div><ul id="tls" class="tls" aria-label="Transcript lines"></ul></section>`;
}

function askCard(d) {
  const ready = (d.pipeline || {}).stage === "done" || (((d.meta || {}).pipeline || {}).steps_done || []).includes("index");
  const a = S.meetAsk[d.id];
  const bar = `<div class="askbar${ready ? "" : " off"}">${ico("ask")}<input id="ask-q" type="text" autocomplete="off" placeholder="When do we migrate the API?" aria-label="Ask about this meeting" value="${esc(a ? a.q : "")}"${ready ? "" : " disabled"}><button class="btn sm primary" type="button" data-ask${ready ? "" : " disabled"}>Ask</button></div>`;
  return `<section class="card c-ask rise" style="--i:6"><div class="ch"><h2>Ask about this meeting</h2><span class="sub">${ready ? "From this recording only" : "Available once it is indexed"}</span></div>${bar}
    <div id="ask-out" aria-live="polite">${a && a.res ? meetAnswerHtml(a.res) : ready ? "" : '<p class="ask-note">Answers cite the exact moment in the recording.</p>'}</div>
    ${ready ? '<div class="sugg"><span>Try</span><button type="button" data-ask-q="What did we decide?">What did we decide?</button><button type="button" data-ask-q="Which action items are still open?">Which action items are still open?</button></div>' : ""}</section>`;
}

/* The answer cites sources as [n]; n is the engine's number, which can skip when a source was not used. */
function meetAnswerHtml(res) {
  const cites = res.citations || [], numOf = (c, i) => c.n ?? i + 1;
  S.lastMeetCites = cites;
  const chip = (c, i) => `<button type="button" class="cite" data-cite="${i}" aria-label="Citation ${numOf(c, i)} at ${clock(c.start_ms / 1000)}"><b>${numOf(c, i)}</b>${clock(c.start_ms / 1000)}</button>`;
  const body = esc(res.answer || "").replace(/\[(\d+)\]/g, (m, n) => { const i = cites.findIndex((c, k) => numOf(c, k) === Number(n)); return i >= 0 ? chip(cites[i], i) : m; });
  return `<div class="ans"><p>${body || "The model returned no answer."}</p></div>
    ${cites.length ? `<ul class="cites">${cites.map((c, i) => `<li>${chip(c, i)}<q>${esc(c.text || "")}</q></li>`).join("")}</ul>` : ""}`;
}

async function askMeeting(q) {
  const rid = S.selected, out = $("#ask-out");
  if (!q || !out) return;
  out.innerHTML = '<div class="ans-busy" role="status"><span class="spinner" aria-hidden="true"></span>Reading this meeting&hellip;</div>';
  try {
    const res = await api("/api/ask", { method: "POST", body: { question: q, rid } });
    S.meetAsk[rid] = { q, res };
    if (S.selected === rid && $("#ask-out")) $("#ask-out").innerHTML = meetAnswerHtml(res);
  } catch (e) {
    if (S.selected === rid && $("#ask-out")) $("#ask-out").innerHTML = `<p class="ask-err" role="alert">${esc(e.message)}</p>`;
  }
}

const fmtSec = (s) => (s < 60 ? `${Math.max(1, Math.round(s))}s` : `${Math.floor(s / 60)}m ${pad(Math.round(s % 60))}s`);

/* One entry per visible step: done, running, waiting or failed, with the line that says so. */
function stepStates(d) {
  const p = d.pipeline || {}, meta = (d.meta || {}).pipeline || {}, job = jobFor(d.id), doneSet = new Set(meta.steps_done || []);
  const all = p.stage === "done" && !(meta.steps_done || []).length;
  let failedMarked = false;
  return STEPS.map((st) => {
    const done = all || st.covers.some((c) => doneSet.has(c)) && (st.key !== "asr" || doneSet.has("asr") || doneSet.has("merge"));
    const time = (meta.timings_s || {})[st.key];
    if (done) return { ...st, state: "done", sub: time != null ? fmtSec(time) : "Done" };
    if (job && job.state === "running" && st.covers.includes(job.stage)) {
      const c = st.key === "asr" ? chunkState(d) : null, pct = Math.round((job.progress || 0) * 100);
      return { ...st, state: "run", pct, sub: c ? `Running · chunk ${num(Math.min(c.done + 1, c.total))} of ${num(c.total)}` : `Running · ${pct}%` };
    }
    if (!job && (p.error || p.stage === "error") && !failedMarked) { failedMarked = true; return { ...st, state: "fail", sub: "Stopped with an error" }; }
    return { ...st, state: "wait", sub: job ? st.wait : "Not run" };
  });
}

/* Devices, engine and coverage as the engine recorded them. */
function factsHtml(d) {
  const p = d.pipeline || {}, meta = (d.meta || {}).pipeline || {}, rec = (d.meta || {}).recorder || {}, f = [];
  if (rec.mic_device) f.push(["Microphone", rec.mic_device]);
  if (rec.mic_error) f.push(["Microphone error", rec.mic_error]);
  if (rec.screen_device) f.push(["System audio", rec.screen_device]);
  if (meta.imported) f.push(["Imported from", meta.imported]);
  if (meta.asr) f.push(["ASR", `${meta.asr.backend || ""} ${meta.asr.model || ""}${meta.asr.rtf != null ? `, real-time factor ${meta.asr.rtf}` : ""}`.trim()]);
  if (d.coverage) f.push(["Coverage", `${d.coverage.segments} segments, ${d.coverage.uncovered} uncovered, ${d.coverage.hallucinations} flagged`]);
  if (p.error) f.push(["Error", p.error]);
  if (!f.length && !IN_TAURI) return "";
  return `<div class="eng-b"><div class="top"><span>Recording and engine</span><span class="sp"></span>${IN_TAURI ? '<button class="btn sm" type="button" data-restart>Restart engine</button>' : ""}</div>
    ${f.length ? `<dl class="facts">${f.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` : ""}</div>`;
}

function jobsCard(d) {
  const job = jobFor(d.id), steps = stepStates(d), head = '<div class="ch"><h2>Activity</h2><span class="pill ok"><i class="sd"></i>Engine running</span></div>';
  if (job) {
    return `<section class="card c-jobs pipe rise" style="--i:3" aria-label="Activity">${head}<div class="pipe-b"><ul class="jsteps">${steps.map((s) => stepHtml(s)).join("")}</ul>${factsHtml(d)}</div></section>`;
  }
  return `<section class="card c-jobs rise" style="--i:7" aria-label="Activity">${head}<ul class="jobs">${steps.map((s) => `<li><span class="ok${s.state === "done" ? "" : " no"}">${ico(s.state === "done" ? "check" : s.state === "fail" ? "alert" : "clock")}</span><span>${s.label}</span><span class="mono">${s.state === "done" ? esc(s.sub) : s.state === "fail" ? "Failed" : ""}</span></li>`).join("")}</ul>${factsHtml(d)}</section>`;
}

function stepHtml(s) {
  if (s.state === "run") {
    return `<li class="jstep run" data-step="${s.key}"><span class="well"><svg class="ring" viewBox="0 0 20 20" style="--p:${s.pct / 100}" aria-hidden="true"><circle class="t" cx="10" cy="10" r="8"/><circle class="v" cx="10" cy="10" r="8"/></svg></span>
      <b>${s.label}</b><span class="sb" id="run-sub">${esc(s.sub)}</span><button class="btn sm" type="button" data-act="cancel">${ico("x", "sm")}Cancel</button>
      <div class="pb"><div class="prog"><b id="run-bar" style="width:${s.pct}%"></b></div><span class="mono" id="run-pct">${s.pct}%</span></div></li>`;
  }
  const wellIco = s.state === "done" ? "check" : s.state === "fail" ? "alert" : "clock";
  return `<li class="jstep ${s.state === "wait" ? "wait" : ""}" data-step="${s.key}"><span class="well">${ico(wellIco)}</span><b>${s.label}</b><span class="sb">${esc(s.sub)}</span></li>`;
}

/* The 60-tile grid is for wide windows (style.css shows it from 2200 px); narrower ones get the thin bar in the transcript card. */
function chunksCard(d) {
  const c = chunkState(d);
  if (!c || !jobFor(d.id)) return "";
  const v = chunkCells(c);
  const tiles = Array.from({ length: v.n }, (_, i) => {
    const st = i < v.done ? "d" : i === v.done ? "r" : "q", first = v.first(i), at = chunkTimes(d, first, c.total);
    const mark = st === "d" ? ico("check", "sm") : st === "r" ? '<i class="sd live"></i>' : "";
    return `<div class="tile ${st}" role="img" aria-label="Chunk ${first + 1}, from ${at}, ${st === "d" ? "done" : st === "r" ? "now" : "waiting"}"><span class="tn">${pad(first + 1)}${mark}</span><span class="tt">${at}</span></div>`;
  }).join("");
  return `<section class="card c-chunks rise" style="--i:4" aria-label="Transcription progress"><div class="ch"><h2>Transcription progress</h2><span class="sub">Audio is read in ${num(c.total)} chunks per track, in order</span></div>
    <div class="tiles" role="group" aria-label="${num(c.done)} of ${num(c.total)} chunks transcribed">${tiles}</div>
    <div class="tcap"><span class="lg-k"><i class="d"></i>Done</span><span class="lg-k"><i class="r"></i>Now</span><span class="lg-k"><i></i>Waiting</span><span class="sp"></span><b id="chunk-cap-wide">${num(c.done)} / ${num(c.total)}</b></div></section>`;
}

function buildRecordingView() {
  const d = S.detail, main = $("#main");
  $("#player-parking").append($("#playerband"));
  main.classList.add("meet");
  main.classList.remove("main");
  main.classList.toggle("proc", waiting(d));
  const bare = failedBare(d);
  main.classList.toggle("fail", bare);
  main.classList.toggle("notr", !waiting(d) && !(d.segments || []).length);   // nothing to read yet: the transcript card sits beside Ask, not tall beside two cards; .fail (style.css, last) refines it
  S.sig = liveSig(d);
  main.innerHTML = bare ? `${headCard(d)}${failCard(d)}${askCard(d)}${jobsCard(d)}`
    : `${headCard(d)}${decisionsCard(d)}${actionsCard(d)}${transcriptCard(d)}${askCard(d)}${jobsCard(d)}${chunksCard(d)}`;
  $("#player-slot").replaceWith($("#playerband"));
  fitTitle($("#title"));
  renderPlayerBand();
  if (S.trim && S.trim.id === d.id && d.hasAudio) paintTrim(); else S.trim = null;
  updateBanner();
  paintTranscript();
  if (S.pendingSeek != null) { const sec = S.pendingSeek / 1000; S.pendingSeek = null; seek(sec, false); }
}

/* Every poll: the pill, the buttons and the running step change in place; a change of shape (a job starts or ends, results
   arrive) rebuilds the cards. A rebuilt Cancel button would eat clicks, so the running step is only patched. */
function paintLive() {
  const d = S.detail;
  if (!d || S.view !== "library" || d.id !== S.selected || !$(".c-head")) return;
  if (liveSig(d) !== S.sig) { if (!(document.activeElement && document.activeElement.id === "title")) buildRecordingView(); return; }
  const job = jobFor(d.id), pill = $("#st-pill");
  if (pill) { const [tone, label] = pillOf(d); pill.outerHTML = pillHtml([tone, label]); }
  if (!job) return;
  const run = stepStates(d).find((s) => s.state === "run");
  if (run) {
    $("#run-sub").textContent = run.sub;
    $("#run-pct").textContent = `${run.pct}%`;
    $("#run-bar").style.width = `${run.pct}%`;
    const ring = $(".jstep.run .ring");
    if (ring) ring.style.setProperty("--p", run.pct / 100);
  }
  const c = chunkState(d);
  if (c) {
    const v = chunkCells(c);
    $$(".tile").forEach((t, i) => { t.className = `tile ${i < v.done ? "d" : i === v.done ? "r" : "q"}`; });
    $$(".chunks i").forEach((t, i) => { t.className = i < v.done ? "d" : i === v.done ? "r" : ""; });
    for (const id of ["#chunk-cap", "#chunk-cap-wide"]) if ($(id)) $(id).textContent = `${num(c.done)} / ${num(c.total)}`;
  }
}

async function refreshDetail() {
  if (!S.selected) return;
  const id = S.selected;
  if (document.activeElement && document.activeElement.id === "title") return;   // a title being typed is not replaced under the cursor
  try {
    const detail = await api(`/api/recordings/${encodeURIComponent(id)}`);
    if (detail.id !== S.selected || S.view !== "library") return;
    const before = resultsSig(S.detail);
    S.detail = detail;
    S.lastDetail = Date.now();
    if (resultsSig(detail) !== before) {
      const notes = await loadNotesFor(id);
      if (id !== S.selected) return;
      S.notes = { id, ...notes };
      buildRecordingView();
    } else paintLive();
  } catch (_) { /* keep the current view; the next poll retries */ }
}

/* ---- decisions and action times ----
   The engine keeps decisions, and the times of action items, only in the corrected transcript (markdown),
   so read them once per recording from its rendered HTML. DOMParser never runs scripts or loads resources. */

function parseNotes(html) {
  const out = { decisions: [], actions: [], topics: [] };
  const doc = new DOMParser().parseFromString(html, "text/html");
  /* Topics: each h2 whose section opens with a [mm:ss] stamp is a stretch of the conversation. The closing sections
     ("what was asked and decided", the editing notes) carry no stamp at the start of a paragraph, so they are not topics. */
  let topic = null;
  for (const el of doc.body.children) {
    if (el.tagName === "H2") topic = { title: el.textContent.trim(), t: null };
    else if (el.tagName === "HR") topic = null;
    else if (topic && topic.t == null && el.tagName === "P") {
      const stamp = el.firstElementChild && el.firstElementChild.tagName === "STRONG" ? el.firstElementChild.querySelector("a.ts[data-t]") : null;
      const t = stamp ? Number(stamp.dataset.t) : NaN;
      if (Number.isFinite(t)) { topic.t = t; out.topics.push(topic); }
    }
  }
  for (const strong of doc.querySelectorAll("p > strong")) {
    const label = norm(strong.textContent).replace(/:$/, "");
    const list = strong.parentElement.nextElementSibling;
    if (!list || list.tagName !== "UL") continue;
    if (label === "decisiones" || label === "decisions") {
      /* The engine writes no time on a decision today; one written like an action's (a.ts link) becomes a notch. */
      out.decisions = [...list.children].map((li) => {
        const stamp = li.querySelector("a.ts[data-t]");
        const t = stamp ? Number(stamp.dataset.t) : null;
        if (stamp) stamp.remove();
        return { text: li.textContent.trim(), t: Number.isFinite(t) ? t : null };
      }).filter((x) => x.text);
    } else if (label === "acciones" || label === "action items") {
      out.actions = [...list.children].map((li) => {
        const stamp = li.querySelector("a.ts[data-t]");
        const owner = li.querySelector("strong");
        const t = stamp ? Number(stamp.dataset.t) : null;
        const ownerName = owner ? owner.textContent.trim() : "";
        if (stamp) stamp.remove();
        if (owner) owner.remove();
        const text = li.textContent.replace(/^\s*\[[ xX]?\]\s*/, "").replace(/^\s*:\s*/, "").trim();
        return { owner: ownerName, text, t: Number.isFinite(t) ? t : null };
      }).filter((a) => a.text);
    }
  }
  return out;
}

/* The decisions of the open recording: text, and the time when the transcript gives one. */
function decisionList() {
  const d = S.detail;
  if (!d) return [];
  const structured = (d.summary || {}).decisions;
  const source = Array.isArray(structured) && structured.length
    ? structured.map((item) => ({ text: typeof item === "string" ? item : item.text || item.decision || "", t: item && item.time_ms != null && Number.isFinite(Number(item.time_ms)) ? Number(item.time_ms) / 1000 : null }))
    : (S.notes && S.notes.id === d.id ? S.notes.decisions : []);
  return source.filter((item) => item.text).map((item, i) => ({ ...item, key: `d${i}` }));
}

/* The action items of the open recording, one shape: the engine's summary first (its position is the number PATCH
   actionsDone takes), with the time it has, else the time the corrected transcript gives the same item; the transcript's own
   list when the summary has none (those cannot be checked off: the engine keeps done marks per summary item). */
function actionList() {
  const d = S.detail;
  if (!d) return [];
  const mine = S.notes && S.notes.id === d.id ? S.notes.actions : [];
  const raw = (d.summary || {}).actionItems || [];
  const items = raw.length
    ? raw.map((r, idx) => {
      const a = parseAction(r);
      const hit = mine.find((m) => norm(m.text) === norm(a.text));
      return { ...a, idx, done: !!r.done, t: r.time_ms != null ? r.time_ms / 1000 : hit ? hit.t : null };
    })
    : mine.map((m) => ({ text: m.text, me: !!m.owner && norm(m.owner) === norm(userName()), idx: null, done: false, t: m.t }));
  return items.map((a, i) => ({ ...a, key: `a${i}` }));
}

/* An action item is the user's own when the engine says so (isMe); the model's text is shown whole, since no name is ever
   invented. An "Owner: text" prefix that names the user is dropped, because "You" already says it. */
function parseAction(a) {
  const raw = String(a.text || ""), m = raw.match(/^([^:]{1,30}):\s+([\s\S]+)/);
  const own = !!m && norm(m[1]) === norm(userName());
  return { text: own ? m[2] : raw, me: !!a.isMe || own };
}

async function toggleDone(idx) {
  const d = S.detail, items = (d.summary || {}).actionItems || [], item = items[idx];
  if (!item) return;
  item.done = !item.done;
  repaintActions();
  const sent = items.map((x, i) => (x.done ? i : -1)).filter((i) => i >= 0);
  try {
    await api(`/api/recordings/${encodeURIComponent(d.id)}`, { method: "PATCH", body: { actionsDone: sent } });
    refreshOpenItems();
  } catch (e) { item.done = !item.done; repaintActions(); toast(e.message, true); }
}

function repaintActions() {
  const list = $("#act-list");
  if (!list) return;
  const keep = list.scrollTop, items = actionList(), open = items.filter((a) => !a.done).length;
  list.innerHTML = items.map(actionRowHtml).join("");
  list.scrollTop = keep;
  const count = $("#act-count");
  if (count) count.textContent = items.length === open ? num(items.length) : `${num(open)} open of ${num(items.length)}`;
}

/* ---- speaker names ---- */

function openNames() {
  const voices = voiceList(), dlg = $("#names");
  const initial = (n) => esc(initialOf(n));
  const row = (v) => {
    const at = v.sample ? v.sample.start_ms / 1000 : null;
    const av = v.me ? '<span class="av a1">Y</span>' : v.named ? `<span class="av a${Math.min(v.tone + 1, 4)}">${initial(v.name)}</span>` : `<span class="av unn">${v.tone + 1}</span>`;
    const field = v.me ? `<span class="fwrap"><input class="fld" type="text" value="You" disabled aria-label="Your name is always You">${ico("lock", "sm")}</span>`
      : `<input class="fld" type="text" data-voice="${esc(v.label)}" value="${esc((S.detail.speakers || {})[v.label] || "")}" placeholder="Name this voice" aria-label="Name for ${esc(v.name)}" maxlength="60" autocomplete="off">`;
    return `<li class="vr">${av}<div class="vt">${v.me ? "You" : esc(v.name)}${v.me ? '<span class="vtag">Microphone</span>' : ""}<span class="vsh">${v.pct}%</span></div><span class="arr">${ico("chev", "sm")}</span>${field}
      ${v.sample ? `<div class="vs"><q>${esc(v.sample.text)}</q><span class="ts">${clock(at)}</span></div>` : ""}</li>`;
  };
  dlg.innerHTML = `<div class="dlg-h"><div><h2 id="names-h">Edit speaker names</h2><p>Names apply to every line in this meeting.</p></div><button class="ib" type="button" data-names-close aria-label="Close">${ico("x")}</button></div>
    <ul class="vx">${voices.map(row).join("")}</ul>
    <div class="dlg-f"><span class="note" id="names-note"></span><button class="btn" type="button" data-names-close>Cancel <span class="kbd">Esc</span></button><button class="btn primary" type="button" data-save-names>Save names</button></div>`;
  noteUnnamed();
  dlg.showModal();
  const first = $("[data-voice]", dlg);
  if (first) first.focus();
}

function noteUnnamed() {
  const left = $$("#names [data-voice]").filter((i) => !i.value.trim()).length, note = $("#names-note");
  if (note) note.innerHTML = left ? `<i></i>${plural(left, "voice")} still unnamed` : "";
}

async function saveNames() {
  const d = S.detail, speakers = {};
  for (const input of $$("#names [data-voice]")) if (input.value.trim()) speakers[input.dataset.voice] = input.value.trim();
  try {
    const res = await api(`/api/recordings/${encodeURIComponent(d.id)}`, { method: "PATCH", body: { speakers } });
    d.speakers = res.speakers || speakers;
    $("#names").close();
    const talk = $(".c-tr .talk");
    if (talk) talk.outerHTML = talkHtml(voiceList());
    paintTranscript();
  } catch (e) { toast(e.message, true); }
}

/* ---- player ---- */

/* Ticks under the scrubber are gone; the topics name the stretches instead. */
const total = () => (S.detail ? S.detail.duration / 1000 : 0);

function renderPlayerBand() {
  const d = S.detail, old = $("#player");
  if (old) { old.pause(); old.remove(); }
  const on = !!(d && d.hasAudio);
  for (const id of ["#pl-play", "#pl-rate"]) $(id).disabled = !on;
  $("#pl-rate").innerHTML = "1&times;";
  $("#p-empty").textContent = d && !on ? "No audio file for this recording yet." : S.ready && !S.recordings.length ? "Record a meeting to play it back here." : "";
  $("#pl-seek").hidden = !on;
  $("#pl-seek").value = 0;
  $("#pl-pos").textContent = "0:00";
  $("#pl-dur").textContent = clock(total());
  $("#pl-play").innerHTML = ico("play");
  $("#p-scrub").style.setProperty("--p", 0);
  if (!on) { $("#p-wave").innerHTML = ""; $("#p-notches").innerHTML = ""; $("#p-topics").innerHTML = ""; $("#p-scrub").classList.add("bare"); return; }
  const audio = document.createElement("audio");
  audio.id = "player";
  audio.preload = "metadata";
  audio.src = `${API_BASE}/api/recordings/${encodeURIComponent(d.id)}/audio`;
  for (const ev of ["timeupdate", "loadedmetadata", "play", "pause"]) audio.addEventListener(ev, syncPlayer);
  $("#playerband").append(audio);
  const random = seededRandom(d.id), len = d.duration || 1, segments = d.segments || [];
  /* Illustrative, not measured: two slow seeded waves make phrases of loud and quiet, and a per-bar draw roughens them. */
  const phaseA = random() * 6.28, phaseB = random() * 6.28, rateA = 0.045 + random() * 0.03, rateB = 0.19 + random() * 0.08;
  $("#p-wave").innerHTML = Array.from({ length: 160 }, (_, i) => {
    const begin = (i * len) / 160, end = ((i + 1) * len) / 160;
    const speech = !segments.length || segments.some((segment) => segment.start_ms < end && segment.end_ms > begin);
    const envelope = 0.15 + 0.85 * Math.pow(Math.abs(Math.sin(i * rateA + phaseA)) * (0.55 + 0.45 * Math.abs(Math.sin(i * rateB + phaseB))), 1.4);
    const height = speech ? 0.1 + random() * 0.85 * envelope : 0.06 + random() * 0.1;
    return `<i style="--h:${height.toFixed(3)}"></i>`;
  }).join("");
  renderNotches();
  syncPlayer();
}

/* Decisions that carry a time, numbered as in the Decisions card, as notches on the scrubber; the topics are captions under it. */
function renderNotches() {
  const d = S.detail, rail = $("#p-notches");
  if (!d || !d.hasAudio) return;
  const dur = total();
  const notes = dur ? decisionList().map((x, i) => ({ ...x, n: i + 1 })).filter((x) => x.t != null && x.t >= 0 && x.t <= dur) : [];
  rail.innerHTML = notes.map((x) => `<button class="n${x.key === S.selNotch ? " on" : ""}" type="button" style="--t:${(x.t / dur) * 100}" data-t="${x.t}" data-n="${x.key}" title="Decision ${x.n}, at ${clock(x.t)}" aria-label="Decision ${x.n}, at ${clock(x.t)}"><b>${x.n}</b></button>`).join("");
  const topics = dur ? topicList() : [];
  $("#p-topics").innerHTML = topics.map((x) => { const l = ((x.t / dur) * 100).toFixed(2), w = Math.max(2, ((x.end - x.t) / dur) * 100).toFixed(2); return `<span data-l="${l}" data-w="${w}" style="left:${l}%;width:${w}%" title="${esc(x.title)}">${esc(x.title)}</span>`; }).join("");
  $("#p-scrub").classList.toggle("bare", !notes.length && !topics.length);
  fitTopics();
  watchTopics();
}

/* A caption is one line with an ellipsis over its own topic's stretch. One narrower than 6rem would show a few letters ("Re…"), so it
   keeps its stretch and its title on hover but shows no text: every topic stays reachable, and no caption labels another topic's time. */
function fitTopics() {
  const W = $("#p-topics").clientWidth, room = 6 * parseFloat(getComputedStyle(document.documentElement).fontSize);
  if (!W) return;
  $$("#p-topics span").forEach((s) => s.classList.toggle("mute", (Number(s.dataset.w) / 100) * W < room));
}
/* The observer also fires once the box has its first real width, which the render itself does not have yet. */
let topicsWatch = null;
function watchTopics() {
  const box = $("#p-topics");
  if (topicsWatch) topicsWatch.disconnect();
  if (box && window.ResizeObserver) (topicsWatch = new ResizeObserver(fitTopics)).observe(box);
}

/* The topics of the open recording, each with the time it ends (where the next one starts, or the recording's end). */
function topicList() {
  const d = S.detail, mine = S.notes && S.notes.id === d.id ? S.notes.topics || [] : [], len = d.duration / 1000;
  return mine.map((x, i) => ({ ...x, end: Math.max(x.t, i + 1 < mine.length ? mine[i + 1].t : len) }));
}

/* Decorative bars are repeatable for a recording; they are not measured audio peaks. */
function audioDuration(a) {
  return isFinite(a.duration) && a.duration > 0 ? a.duration : total();
}

/* Shows a position before the audio gets there, so a click on a chip answers at once even while the file is still loading. */
function paintPos(sec) {
  const a = $("#player"), dur = a ? audioDuration(a) : total(), progress = dur ? Math.max(0, Math.min(1, sec / dur)) : 0;
  $("#pl-pos").textContent = clock(sec);
  $("#pl-dur").textContent = clock(dur);
  const seekBar = $("#pl-seek");
  if (seekBar && document.activeElement !== seekBar) seekBar.value = Math.round(progress * 1000);
  $("#p-scrub").style.setProperty("--p", progress);
  $$("#p-wave i").forEach((bar, i, bars) => bar.classList.toggle("played", i / bars.length < progress));
}

function syncPlayer() {
  const a = $("#player");
  if (!a) return;
  $("#pl-play").innerHTML = ico(a.paused ? "play" : "pause");
  $("#pl-play").setAttribute("aria-label", a.paused ? "Play" : "Pause");
  paintPos(a.currentTime);
  highlightSegment(a.currentTime);
}

const RATES = [1, 1.25, 1.5, 2, 0.75];
function cycleRate() {
  const a = $("#player");
  if (!a) return;
  const next = RATES[(RATES.indexOf(a.playbackRate) + 1) % RATES.length];
  a.playbackRate = next;
  $("#pl-rate").innerHTML = `${next}&times;`;
}

function seek(sec, play = true) {
  const a = $("#player");
  paintPos(sec);
  highlightSegment(sec, true);
  if (!a) { toast("This recording has no audio", true); return; }
  const go = () => { a.currentTime = sec; if (play) a.play().catch(() => {}); };
  if (a.readyState >= 1) go(); else a.addEventListener("loadedmetadata", go, { once: true });
}

/* The line being said is marked, and the transcript follows it inside its own card until the reader scrolls it by hand. */
let lastPlaying = -1;
function highlightSegment(sec, force = false, follow = true) {
  const segs = S.detail && S.detail.segments, box = $("#tls");
  if (!segs || !box) return;
  const ms = sec * 1000;
  let idx = segs.findIndex((s) => ms >= s.start_ms && ms < s.end_ms);
  if (idx < 0 && segs.length) { idx = segs.findIndex((s) => s.start_ms > ms) - 1; if (idx < 0) idx = ms < segs[0].start_ms ? 0 : segs.length - 1; }
  if (idx === lastPlaying && !force) return;
  lastPlaying = idx;
  $$(".tl.cur", box).forEach((r) => r.classList.remove("cur"));
  const row = idx >= 0 ? $(`.tl[data-i="${idx}"]`, box) : null;
  if (!row) return;
  row.classList.add("cur");
  if (follow && (force || Date.now() > S.followHold)) {
    const r = row.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) box.scrollTo({ top: box.scrollTop + (r.top - b.top) - b.height / 3, behavior: force || matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
}

/* export: a Markdown file of the notes (what the cards show), built here because the engine has no endpoint for it */
function notesMarkdown() {
  const d = S.detail, sum = d.summary || {}, started = d.started ? new Date(d.started) : null;
  const meta = [started ? fullDate(started) : "", duration(d.duration), languageOf(d)].filter(Boolean).join(" · ");
  const decisions = decisionList(), items = actionList();
  return [`# ${d.name}`, meta,
    sum.summary || sum.sentenceSummary ? `## Summary\n\n${sum.sentenceSummary && sum.summary ? `**${sum.sentenceSummary}**\n\n` : ""}${sum.summary || sum.sentenceSummary}` : "",
    decisions.length ? `## Decisions\n\n${decisions.map((x) => `- ${x.text}${x.t != null ? ` (${clock(x.t)})` : ""}`).join("\n")}` : "",
    items.length ? `## Action items\n\n${items.map((a) => `- [${a.done ? "x" : " "}] ${a.me ? "You: " : ""}${a.text}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n") + "\n";
}

async function exportNotes() {
  const text = notesMarkdown();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  a.download = `${S.detail.name.replace(/[\\/:*?"<>|]+/g, " ").trim() || "notes"}.md`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  if (IN_TAURI) {   // the webview may not offer a download, so the notes also go to the clipboard
    try { await navigator.clipboard.writeText(text); toast("Notes copied to the clipboard"); return; } catch (_) { /* fall through */ }
  }
  toast("Notes exported");
}

/* actions */

const ACTIONS = {
  all: { steps: null, force: true, label: "Reprocess all" },
  asr: { steps: ["asr", "merge", "postprocess", "index"], force: true, label: "Re-transcribe" },
  regen: { steps: ["postprocess", "index"], force: true, label: "Regenerate notes" },
  index: { steps: ["index"], force: false, label: "Reindex" },
};

/* Asks before a meeting goes to the trash folder, and lists what goes with it. The counts come from the meeting's own detail (read first when
   the meeting is not the open one); a meeting whose detail cannot be read is still listed, with fewer facts. Resolves true on "Delete meeting". */
async function askDelete(id) {
  const rec = recOf(id) || {};
  let d = S.detail && S.detail.id === id ? S.detail : null;
  if (!d) { try { d = await api(`/api/recordings/${encodeURIComponent(id)}`); } catch (_) { d = null; } }
  const sum = (d && d.summary) || {}, segs = (d && d.segments) || [];
  const decisions = d && S.detail && S.detail.id === id ? decisionList().length : Array.isArray(sum.decisions) ? sum.decisions.length : 0;
  const actions = (sum.actionItems || []).length, started = rec.started ? new Date(rec.started) : null, length = (d && d.duration) || rec.duration || 0;
  const lang = d ? languageOf(d) : "";
  const open = openItemList().filter((x) => x.rid === id).length;
  const notes = [sum.summary || sum.sentenceSummary ? "Summary" : "", decisions ? plural(decisions, "decision") : "", actions ? plural(actions, "action item") : ""].filter(Boolean);
  return confirmDialog({
    icon: "trash", title: "Delete this meeting?", name: nameOf(id, d && d.name),
    meta: [started ? fullDate(started).replace(" · ", " · ") : "", length ? clock(length / 1000) : ""].filter(Boolean).join(" · "),
    lead: "This moves everything below to the trash folder inside the app's data directory.",
    parts: [
      { icon: "wave", title: "Audio", text: length ? `The ${clock(length / 1000)} recording` : "The recorded audio" },
      { icon: "doc", title: "Transcript", text: segs.length ? [lang, "with speakers and timestamps"].filter(Boolean).join(", ") : "Not transcribed yet" },
      { icon: "spark", title: "Notes", text: notes.length ? notes.join(", ") : "No notes yet" },
      { icon: "index", title: "Search index", text: "Its passages stop appearing in search and answers" },
    ],
    note: open ? `${plural(open, "action item")} ${open === 1 ? "is" : "are"} still open and will leave Open items.` : "",
    hint: "Kept in the trash folder", ok: "Delete meeting",
  });
}

async function runAction(act, id = S.selected) {
  try {
    if (act === "open") { await api(`/api/recordings/${encodeURIComponent(id)}/open`, { method: "POST" }); return; }
    if (act === "delete") {
      const from = document.activeElement;
      if (!(await askDelete(id))) { if (from && from.isConnected) from.focus(); return; }
      const res = await api(`/api/recordings/${encodeURIComponent(id)}`, { method: "DELETE" });
      toast(res.warning ? `Deleted. ${res.warning}` : "Deleted. Moved to the trash folder.");
      const openOne = id === S.selected;   // a row's hover button can delete a recording that is not open
      if (openOne) { S.selected = null; S.detail = null; S.trim = null; }
      await refreshList();
      if (openOne && S.view === "library") go("library");
      return;
    }
    if (act === "cancel") {
      const res = await api(`/api/recordings/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      toast(res.cancelled ? "Cancelling..." : "Nothing to cancel");
      applyState(await api("/api/state"));
      await refreshDetail();
      return;
    }
    if (act === "trim") { openTrim(); return; }
    const a = ACTIONS[act];
    const res = await api(`/api/recordings/${encodeURIComponent(id)}/process`, { method: "POST", body: { steps: a.steps, force: a.force } });
    toast(res.queued ? `${a.label}: queued` : "Already queued or running for this recording");
    applyState(await api("/api/state"));
  } catch (e) { toast(e.message, true); }
}

async function rename(input) {
  const name = input.value.trim();
  if (!name || name === S.detail.name) { input.value = S.detail.name; fitTitle(input); return; }
  try {
    const res = await api(`/api/recordings/${encodeURIComponent(S.selected)}`, { method: "PATCH", body: { name } });
    S.detail.name = res.name;
    input.value = res.name;
    const r = S.recordings.find((x) => x.id === S.selected);
    if (r) r.name = res.name;
    renderList();
  } catch (e) { toast(e.message, true); input.value = S.detail.name; }
  fitTitle(input);
}

/* ---------- trim panel (on the meeting's header card) ---------- */

/* "m:ss" or "h:mm:ss" to seconds; NaN for anything else. */
function parseClock(text) {
  const m = String(text).trim().match(/^(?:(\d+):)?(\d+):([0-5]\d)$/);
  return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
}

/* The longest end the engine accepts is one second short of the recording; the shortest is one second in. */
const trimMax = () => Math.max(1, Math.ceil(total()) - 1);

function trimSummary(out) {
  const lost = [];
  const nd = decisionList().filter((x) => x.t != null && x.t > out).length;
  const na = actionList().filter((a) => a.t != null && a.t > out).length;
  if (nd) lost.push(plural(nd, "decision"));
  if (na) lost.push(plural(na, "action item"));
  return `The last ${clock(total() - out)} moves to the trash folder inside the app's data directory${lost.length ? `, including ${lost.join(" and ")}` : ""}. The recording is transcribed again.`;
}

function trimRuler() {
  const t = total(), step = [60, 300, 600, 900, 1800, 3600, 7200].find((s) => t / s <= 6) || 7200;
  const marks = [];
  for (let s = 0; s < t * 0.9; s += step) marks.push([clock(s), s, s === 0 ? "f" : ""]);
  marks.push([clock(t), t, "l"]);
  return marks.map(([label, s, cls]) => `<span class="${cls}" style="--x:${((s / t) * 100).toFixed(2)}%">${label}</span>`).join("");
}

function paintTrim() {
  const d = S.detail, tr = S.trim, slot = $("#trim-slot");
  if (!d || !tr || !slot) return;
  const t = total();
  slot.innerHTML = `<div class="trim" role="group" aria-label="Trim recording">
    <div class="tr-h"><b>Trim recording</b><span>Drag the handle or type the end time</span><span class="sp"></span><span class="esc"><span class="kbd">Esc</span>Cancel</span></div>
    <div id="tr-stage" class="tr-stage">
      <div class="tr-keep"></div><div class="tr-cut"></div>
      <div class="tr-wave" aria-hidden="true">${$("#p-wave").innerHTML}</div>
      <div class="hd" role="slider" tabindex="0" aria-label="End" aria-valuemin="0" aria-valuemax="${Math.round(t)}"><span class="hc"></span></div>
    </div>
    <div class="tr-ruler" aria-hidden="true">${trimRuler()}</div>
    <div class="tr-sum"><div class="txt"><b></b><span></span></div>
      <div class="flds"><label>In<input class="fld" id="trim-in" value="0:00" disabled aria-label="In point"></label><label>Out<input class="fld" id="trim-out" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" aria-label="Out point"></label></div>
      <div class="btns"><button class="btn" id="trim-cancel" type="button">Cancel</button><button class="btn primary" id="trim-go" type="button">${ico("cut", "sm")}Trim</button></div></div></div>`;
  $(".c-head").classList.add("trimming");
  const stage = $("#tr-stage"), pick = (e) => {
    const r = stage.getBoundingClientRect();
    S.trim.out = Math.min(trimMax(), Math.max(1, Math.round(((e.clientX - r.left) / r.width) * t)));
    S.trim.valid = true;
    syncTrim();
  };
  stage.addEventListener("pointerdown", (e) => { stage.setPointerCapture(e.pointerId); stage.dataset.drag = "1"; pick(e); $(".hd", stage).focus(); e.preventDefault(); });
  stage.addEventListener("pointermove", (e) => { if (stage.dataset.drag) pick(e); });
  stage.addEventListener("pointerup", () => { delete stage.dataset.drag; });
  syncTrim();
  const btn = $('.c-head [data-act="trim"]');
  if (btn) btn.setAttribute("aria-pressed", "true");
}

/* Repaints what the end time drives. `field` is the box being typed in: its text is left alone until the typing is done. */
function syncTrim(field = false) {
  const tr = S.trim, t = total();
  if (!tr || !$(".trim")) return;
  const frac = tr.out / t, handle = $(".trim .hd");
  $("#tr-stage").style.setProperty("--x", `${(frac * 100).toFixed(2)}%`);
  handle.style.setProperty("--x", `${(frac * 100).toFixed(2)}%`);
  handle.setAttribute("aria-valuenow", String(tr.out));
  handle.setAttribute("aria-valuetext", clock(tr.out));
  $(".hc", handle).textContent = clock(tr.out);
  $$(".tr-wave i").forEach((bar, i, bars) => bar.classList.toggle("x", i / bars.length >= frac));
  if (!field) $("#trim-out").value = clock(tr.out);
  $(".tr-sum .txt b").textContent = tr.valid ? `Keep first ${clock(tr.out)}, discard the rest` : "Choose an end time inside the recording";
  $(".tr-sum .txt span").textContent = tr.valid ? trimSummary(tr.out) : `Type it as m:ss or h:mm:ss, shorter than ${clock(t)}.`;
  $("#trim-go").disabled = !tr.valid;
}

function openTrim() {
  const d = S.detail;
  if (!d || S.view !== "library") return;
  if (S.trim) { closeTrim(); return; }
  if (!d.hasAudio) { toast("This recording has no audio to trim", true); return; }
  if (jobFor(d.id)) { toast("Wait for processing to finish, or cancel it, before trimming", true); return; }
  const at = $("#player") ? $("#player").currentTime : 0;
  S.trim = { id: d.id, out: Math.max(1, Math.min(Math.round(at > 0 ? at : total() / 2), trimMax())), valid: true };
  paintTrim();
  $("#trim-out").focus();
  $("#trim-out").select();
}

function closeTrim() {
  S.trim = null;
  const slot = $("#trim-slot"), head = $(".c-head");
  if (slot) slot.innerHTML = "";
  if (head) head.classList.remove("trimming");
  const btn = $('.c-head [data-act="trim"]');
  if (btn) { btn.setAttribute("aria-pressed", "false"); btn.focus(); }
}

async function doTrim() {
  const tr = S.trim;
  if (!tr || !tr.valid) return;
  $("#trim-go").disabled = true;
  try {
    const res = await api(`/api/recordings/${encodeURIComponent(tr.id)}/trim`, { method: "POST", body: { end_s: tr.out } });
    S.trim = null;
    toast(`Trimmed to ${clock(res.duration_s)}. ${res.queued ? "Processing again." : "Already queued."}`);
    await refreshList();
    await refreshDetail();
    buildRecordingView();   /* the audio element still holds the untrimmed file */
    applyState(await api("/api/state"));
  } catch (e) {
    toast(e.message, true);
    if (S.trim && $("#trim-go")) $("#trim-go").disabled = !S.trim.valid;
  }
}

/* The out box: a valid time moves the handle as it is typed; anything else disables Trim and waits for Enter to put the last good time back. */
function trimTyped(box) {
  const s = parseClock(box.value), tr = S.trim;
  tr.valid = Number.isFinite(s) && s > 0 && s < total();
  if (tr.valid) tr.out = s;
  syncTrim(true);
}

function trimKey(e) {
  const tr = S.trim;
  if (!tr) return false;
  if (e.key === "Escape") { e.preventDefault(); closeTrim(); return true; }
  if (e.target.id === "trim-out" && e.key === "Enter") { e.preventDefault(); tr.valid = true; syncTrim(); return true; }
  if (e.target.classList.contains("hd") && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    e.preventDefault();
    tr.out = Math.min(trimMax(), Math.max(1, tr.out + (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 10 : 1)));
    tr.valid = true;
    syncTrim();
    return true;
  }
  return false;
}

/* ---------- command palette (Ctrl K) ---------- */

const matches = (n) => (n === 1 ? "1 match" : `${num(n)} matches`);

/* What the palette can do now: the open meeting's actions come first, only where a key or a click is really wired. */
function palActions() {
  const here = S.view === "library" && S.detail ? S.detail : null;
  const list = [];
  if (here) {
    if (hasResults(here)) list.push({ label: "Export notes", icon: "export", key: "Ctrl E", run: exportNotes });
    list.push({ label: "Reprocess", icon: "retry", run: () => runAction("all") });
    list.push({ label: "Trim recording", icon: "cut", key: "T", run: openTrim });
    list.push({ label: "Delete meeting", icon: "trash", run: () => runAction("delete") });
  }
  list.push({ label: S.live.recording ? "Stop recording" : "Start recording", icon: S.live.recording ? "stop" : "rec", key: "R", run: toggleRecording });
  list.push({ label: "Ask across all meetings", icon: "ask", run: () => go("ask") });
  if (S.openItems !== false) list.push({ label: "Open items", icon: "check", run: () => go("open") });
  list.push({ label: "Settings", icon: "settings", run: () => go("settings") });
  return list;
}

/* The rows, in order, with where each group starts. With no query: the newest meetings and the actions. With one: meetings that
   hold a match (and ones named like it), the best passages, then the actions with "Search all meetings" first. */
function palBuild() {
  const { q, hits } = S.pal, items = [], groups = [];
  const push = (title, list) => { if (list.length) { groups.push({ title, at: items.length }); items.push(...list); } };
  let meetings;
  if (q) {
    const byId = new Map();
    for (const h of hits || []) {
      const m = byId.get(h.recording_id) || { kind: "meeting", id: h.recording_id, ms: h.start_ms, n: 0, label: nameOf(h.recording_id, h.name) };
      m.n++;
      byId.set(h.recording_id, m);
    }
    const named = S.recordings.filter((r) => !byId.has(r.id) && norm(r.name).includes(norm(q))).map((r) => ({ kind: "meeting", id: r.id, label: r.name, n: 0 }));
    meetings = [...byId.values(), ...named].slice(0, 2);
  } else meetings = S.recordings.slice(0, 4).map((r) => ({ kind: "meeting", id: r.id, label: r.name, n: 0, when: r.started ? whenLabel(new Date(r.started)) : "" }));
  push("Meetings", meetings);
  push("Passages", q && hits ? hits.slice(0, 2).map((h) => ({ kind: "passage", id: h.recording_id, ms: h.start_ms, text: h.text || "" })) : []);
  const acts = palActions().map((a) => ({ kind: "action", ...a }));
  if (q) acts.unshift({ kind: "action", label: `Search all meetings for “${q}”`, icon: "search", run: () => openSearch(q) });
  push("Actions", acts);
  return { items, groups };
}

function paintPal() {
  const { items, groups } = palBuild(), p = S.pal, input = $("#pal-q");
  p.items = items;
  p.sel = Math.min(p.sel, Math.max(0, items.length - 1));
  const row = (it, i) => {
    const sel = i === p.sel;
    const lead = it.kind === "passage" ? `<span class="ts">${clock(it.ms / 1000)}</span>` : `<span class="well">${ico(it.kind === "meeting" ? "doc" : it.icon)}</span>`;
    const text = it.kind === "passage" ? highlight(it.text, p.q) : esc(it.label);
    const tail = it.kind === "meeting" ? `${it.n ? `<span class="pm">${matches(it.n)}</span>` : it.when ? `<span class="pm">${esc(it.when)}</span>` : ""}${sel ? ico("chev", "sm ret") : ""}`
      : it.kind === "action" && it.key ? `<span class="kbd">${esc(it.key)}</span>` : "";
    return `<div class="pr${sel ? " sel" : ""}" role="option" id="pal-r${i}" aria-selected="${sel}" data-kind="${it.kind}" data-i="${i}">${lead}<span class="pt">${text}</span>${tail}</div>`;
  };
  const none = p.q && p.hits && !p.hits.length ? `<div class="pn">No passage matches <b>${esc(p.q)}</b>.</div>` : "";
  $("#pal-list").innerHTML = groups.map((g, gi) => {
    const end = gi + 1 < groups.length ? groups[gi + 1].at : items.length;
    return `${g.title === "Actions" ? none : ""}<div class="pg" role="presentation">${g.title}</div>${items.slice(g.at, end).map((it, k) => row(it, g.at + k)).join("")}`;
  }).join("");
  if (items.length) input.setAttribute("aria-activedescendant", `pal-r${p.sel}`); else input.removeAttribute("aria-activedescendant");
  const cur = $(".pr.sel", $("#pal-list"));
  if (cur) cur.scrollIntoView({ block: "nearest" });
}

function openPalette() {
  const dlg = $("#pal");
  if (dlg.open) { dlg.close(); return; }
  if (document.querySelector("dialog[open]")) return;
  S.palFrom = document.activeElement;
  $("#pal-q").value = "";
  S.pal = { q: "", hits: null, sel: 0, items: [] };
  paintPal();
  dlg.showModal();
  $("#pal-q").focus();
}

/* Closes first, then does the thing: the page it opens takes focus, so the palette gives none back. */
function palActivate(i) {
  const it = S.pal.items[i];
  if (!it) return;
  S.palFrom = null;
  $("#pal").close();
  if (it.kind === "action") it.run();
  else select(it.id, it.ms != null ? { ms: it.ms } : {});
}

function palTyped() {
  const q = $("#pal-q").value.trim(), p = S.pal, seq = ++S.palSeq;
  p.q = q;
  p.sel = 0;
  p.hits = null;
  paintPal();
  clearTimeout(p.timer);
  if (!q) return;
  p.timer = setTimeout(async () => {
    let hits = [];
    try { hits = (await api(`/api/search?q=${encodeURIComponent(q)}&k=20`)).hits || []; } catch (_) { /* the rows below still work */ }
    if (seq !== S.palSeq || !$("#pal").open) return;
    p.hits = hits;
    paintPal();
  }, 120);
}

function palKey(e) {
  const p = S.pal;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (p.items.length) { p.sel = (p.sel + (e.key === "ArrowDown" ? 1 : -1) + p.items.length) % p.items.length; paintPal(); }
  } else if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); palActivate(p.sel); }
}

/* ---------- search, ask and open items ---------- */

const nameOf = (id, name) => (S.recordings.find((r) => r.id === id) || {}).name || name || id;
const recOf = (id) => S.recordings.find((r) => r.id === id);
const dateLine = (iso) => { const d = iso ? new Date(iso) : null; return d ? `${dayLabel(d)} · ${timeOf(d)}` : ""; };

function highlight(text, query) {
  const terms = query.split(/\s+/).filter((t) => t.length > 1).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const safe = esc(text);
  return terms.length ? safe.replace(new RegExp(`(${terms.map(esc).join("|")})`, "gi"), "<mark>$1</mark>") : safe;
}

/* The examples in the empty state are real phrases from the newest meetings, so they are in the meetings' own language and find something.
   A meeting with the default name ("Meeting 2026-10-30 ...") has no phrase worth offering. */
function exampleTerms(n) {
  const out = [];
  for (const r of S.recordings) {
    const name = String(r.name || "");
    if (/^meeting\s+\d/i.test(name)) continue;
    const first = name.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1).slice(0, 3);
    while (first.length > 1 && first[first.length - 1].length <= 3) first.pop();   // "revisión trimestral de" -> "revisión trimestral"
    const words = first.join(" ").toLowerCase();
    if (words && !out.includes(words)) out.push(words);
    if (out.length === n) break;
  }
  return out.length ? out : ["acciones pendientes"];
}

/* One neutral question per meeting. A row shows the meeting; clicking it asks this question. */
const askAbout = (r) => `¿De qué se habló en «${r.name}»?`;

/* Ask's suggestions read as a person would ask them: a short fixed set of natural questions that fit any library, each short enough
   to stay one line on a phone. Never a topic word dropped into a template. (A meeting is asked about from the recent list below.) */
const ASK_FIXED = ["¿Qué decisiones tomamos esta semana?", "¿Qué tareas tengo pendientes?", "¿De qué se habló en la última reunión?"];

/* The newest meetings as rows that fill the work area: Search opens one, Ask asks about it. */
function recentHtml(ask) {
  const recs = S.recordings.slice(0, 40);
  if (!recs.length) return "";
  const row = (r) => {
    const d = r.started ? new Date(r.started) : null;
    const meta = [d ? whenLabel(d) : "", r.duration ? duration(r.duration) : ""].filter(Boolean).join(" · ");
    const act = ask ? `data-q="${esc(askAbout(r))}"` : `data-open-meeting="${esc(r.id)}"`;
    /* The title wraps to two lines and the date has its own line, so a long title is read whole instead of cut to make room for it. */
    return `<li><button type="button" class="rcb" ${act} title="${esc(r.name)}">${ask ? "" : thumbnail(r.id)}<span class="rcb-body"><span class="rcb-t">${esc(r.name)}</span>
      <span class="rcb-m num">${esc(meta)}</span>${r.sentenceSummary ? `<span class="rcb-s">${esc(r.sentenceSummary)}</span>` : ""}</span></button></li>`;
  };
  return `<section class="recent${ask ? " rows" : ""}" aria-label="${ask ? "Ask about a recent meeting" : "Recent meetings"}">
    <h2>${ask ? "Ask about a recent meeting" : "Recent meetings"}</h2>
    <ul class="rm-list">${recs.map(row).join("")}</ul></section>`;
}

function queryEmptyHtml(ask) {
  const tries = ask ? ASK_FIXED : exampleTerms(3);
  return `<p class="q-empty">${ask ? "Ask in your own words and get a short written answer, with the meeting and the minute behind each claim." : "Search finds the meetings, and the exact passages, where a word was said."}</p>
    <div class="q-try"><span>Try</span>${[...new Set(tries)].map((ex) => `<button type="button" class="q-example" data-q="${esc(ex)}">${esc(ex)}</button>`).join("")}</div>
    ${recentHtml(ask)}`;
}

function busyHtml(label, lines = false) {
  return `<div class="q-busy" role="status"><span class="spinner" aria-hidden="true"></span><b>${label}</b></div>${lines ? '<div class="skel" aria-hidden="true"><i></i><i></i><i></i><i></i></div>' : ""}`;
}

/* ---- search ---- */

function showSearch() {
  setView("search");
  $("#main").className = "scr s-search f-0";
  S.sr = null;
  S.sf = "all";
  S.when = "any";
  $("#main").innerHTML = `<section class="card sbx rise" style="--i:2">
      <form id="query-form" class="searchform" role="search" autocomplete="off"><label class="sr" for="q">Search your meetings</label>
        <div class="searchbar">${ico("search")}<input id="q" type="search" placeholder="Words, a name or a figure" aria-label="Search" enterkeyhint="search"><button class="ib" type="button" data-q-clear aria-label="Clear search" title="Clear search" hidden>${ico("x", "sm")}</button><span class="kbd">Esc</span></div></form>
      <div id="sb-row" class="sb-row" hidden></div><div id="sb-warn"></div></section>
    <div id="results" class="s-res"></div>`;
  paintSearch();
  $("#q").focus();
}

function inPeriod(hits) {
  const days = S.when === "any" ? 0 : Number(S.when);
  if (!days) return hits;
  const cutoff = Date.now() - days * 864e5;
  return hits.filter((h) => !h.started || new Date(h.started).getTime() >= cutoff);
}

function meetingsCard(groups) {
  const rows = [...groups.values()].map((list) => {
    const first = list[0], rec = recOf(first.recording_id), len = rec && rec.duration ? rec.duration : 0;
    const meta = [dateLine((rec && rec.started) || first.started), len ? clock(len / 1000) : ""].filter(Boolean).join(" · ");
    const strip = len ? `<span class="mstrip" aria-hidden="true">${list.map((h) => `<i style="left:${Math.min(100, (h.start_ms / len) * 100).toFixed(1)}%"></i>`).join("")}</span>` : "";
    return `<li><button type="button" class="mrow" data-open="${esc(first.recording_id)}" data-ms="${first.start_ms}" title="${esc(nameOf(first.recording_id, first.name))}"><span class="well">${ico("doc")}</span>
      <span class="rtx"><span class="rt">${highlight(nameOf(first.recording_id, first.name), S.sr.q)}</span><span class="rm">${esc(meta)}</span>${strip}</span><span class="pill tint">${matches(list.length)}</span></button></li>`;
  });
  return `<section class="card c-m rise" style="--i:3"><div class="ch"><h2>Meetings</h2><span class="count">${num(groups.size)}</span></div><ul class="mlist">${rows.join("")}</ul></section>`;
}

function passagesCard(groups, n) {
  const body = [...groups.values()].map((list) => {
    const first = list[0], rec = recOf(first.recording_id);
    const lines = list.map((h) => `<li class="tl phit" data-id="${esc(h.recording_id)}" data-ms="${h.start_ms}"><button class="ts" type="button" aria-label="Open at ${clock(h.start_ms / 1000)}">${clock(h.start_ms / 1000)}</button>
      <div><p>${highlight(h.text || "", S.sr.q)}</p><button class="more" type="button" data-more aria-expanded="false" hidden>Show more</button></div>
      <div class="pact"><button class="ib go" type="button" tabindex="-1" aria-hidden="true">${ico("chev", "sm")}</button><button class="ib" type="button" data-copy aria-label="Copy passage" title="Copy passage">${ico("copy", "sm")}</button></div></li>`).join("");
    return `<div class="pgh"><span class="well">${ico("doc", "sm")}</span><b title="${esc(nameOf(first.recording_id, first.name))}">${highlight(nameOf(first.recording_id, first.name), S.sr.q)}</b><span>${esc(dateLine((rec && rec.started) || first.started))}</span><span class="sp"></span><span class="pill">${plural(list.length, "passage")}</span></div><ul class="plist">${lines}</ul>`;
  }).join("");
  return `<section class="card c-p rise" style="--i:4"><div class="ch"><h2>Passages</h2><span class="count">${num(n)}</span><span class="sub">Click a line to open the meeting at that moment</span></div>${body}</section>`;
}

function refineCard() {
  const when = [["any", "Any time"], ["7", "7 days"], ["30", "30 days"]];
  const recent = S.recent.length ? `<div class="fg"><span class="fl">Recent searches</span><div class="chips">${S.recent.map((w) => `<button class="chip" type="button" data-recent="${esc(w)}" title="${esc(w)}">${ico("clock", "sm")}<span>${esc(w)}</span></button>`).join("")}</div></div>` : "";
  return `<section class="card c-r rise" style="--i:5"><div class="ch"><h2>Refine</h2><span class="sub">Narrow the passages</span></div><div class="facets">${recent}
    <div class="fg"><span class="fl">When</span><div class="seg" role="group" aria-label="When">${when.map(([k, l]) => `<button type="button" data-when="${k}" aria-pressed="${S.when === k}">${l}</button>`).join("")}</div></div></div></section>`;
}

function paintSearch() {
  const main = $("#main"), res = $("#results"), sr = S.sr;
  if (!res) return;
  const input = $("#q"), clear = $("[data-q-clear]");
  if (clear && input) clear.hidden = !input.value;
  $("#sb-warn").innerHTML = sr && sr.warning ? `<div class="banner warn"><span>${esc(sr.warning)}</span></div>` : "";
  if (!sr || sr.busy || sr.error || !sr.hits.length) {
    main.className = "scr s-search f-0";
    $("#sb-row").hidden = true;
    res.innerHTML = `<section class="card idle rise" style="--i:3">${!sr ? queryEmptyHtml(false) : sr.busy ? busyHtml("Searching&hellip;") : sr.error ? `<div class="banner err"><span>${esc(sr.error)}</span></div>`
      : `<p class="q-empty">No passage matches <b>${esc(sr.q)}</b>. Try fewer words, or a word from the meeting itself.</p>`}</section>`;
    return;
  }
  const hits = inPeriod(sr.hits), groups = new Map();
  for (const h of hits) { if (!groups.has(h.recording_id)) groups.set(h.recording_id, []); groups.get(h.recording_id).push(h); }
  main.className = `scr s-search f-${S.sf === "meetings" ? "m" : S.sf === "passages" ? "p" : "a"}`;
  $("#sb-row").hidden = false;
  $("#sb-row").innerHTML = `<div class="seg" role="group" aria-label="Result type">${[["all", "All", hits.length], ["meetings", "Meetings", groups.size], ["passages", "Passages", hits.length]]
    .map(([k, l, n]) => `<button type="button" data-sf="${k}" aria-pressed="${S.sf === k}">${l}<span class="n2">${num(n)}</span></button>`).join("")}</div>
    <span class="sum">${plural(hits.length, "passage")} in ${plural(groups.size, "meeting")} for <b>${esc(sr.q)}</b></span>`;
  if (!hits.length) {
    main.className = "scr s-search f-p";
    res.innerHTML = `${refineCard()}<section class="card c-p"><div class="ch"><h2>Passages</h2></div><p class="q-empty">Nothing in this period. Choose Any time to see every match.</p></section>`;
    return;
  }
  res.innerHTML = `${S.sf !== "passages" ? meetingsCard(groups) : ""}${S.sf !== "meetings" ? passagesCard(groups, hits.length) : ""}${refineCard()}`;
  fitPassages();
}

/* A passage stops at four lines (style.css). The button that opens it exists only where the clamp cut something; an open passage keeps
   its button, so it can be closed. Run after every paint and when the window changes size, since the width decides how many lines it takes. */
function fitPassages() {
  for (const li of $$("#results .phit:not(.open)")) {
    const p = li.querySelector("p");
    li.querySelector("[data-more]").hidden = p.scrollHeight <= p.clientHeight + 1;
  }
}

let searchSeq = 0;
async function runSearch(q) {
  q = q.trim();
  if (!q) return;
  const seq = ++searchSeq;
  S.sr = { q, busy: true };
  paintSearch();
  history.replaceState(null, "", `#/search/${encodeURIComponent(q)}`);
  try {
    const { hits, warning } = await api(`/api/search?q=${encodeURIComponent(q)}&k=20`);
    if (seq !== searchSeq || S.view !== "search") return;
    S.sr = { q, hits, warning };
    if (hits.length) {
      S.recent = [q, ...S.recent.filter((x) => norm(x) !== norm(q))].slice(0, 5);
      store("afterhear-recent", S.recent);
    }
  } catch (e) {
    if (seq !== searchSeq || S.view !== "search") return;
    S.sr = { q, error: e.message };
  }
  paintSearch();
}

/* The palette's "Search all meetings": the Search page, with the words in the box and the results on screen. */
function openSearch(q) {
  showSearch();
  $("#q").value = q;
  runSearch(q);
}

/* Esc or the x: the box empties and the page goes back to its idle state. */
function clearSearch() {
  searchSeq++;
  S.sr = null;
  $("#q").value = "";
  history.replaceState(null, "", VIEW_HASH.search);
  paintSearch();
  $("#q").focus();
}

function copyText(text) {
  const done = () => toast("Copied");
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => toast("Could not copy", true));
  else toast("Could not copy", true);
}

/* The library column's filters. "Open items" is a page of its own; every other filter shows the list for the meeting view. */
function setFilter(filter) {
  if (filter === "open") { go("open"); return; }
  S.filter = filter;
  if (S.view === "open") go("library"); else renderList();
}

/* ---- ask ---- */

function askTop() {
  const mine = S.askScope === "this" && S.selected;
  return `<span class="ic-well">${ico("ask")}</span><div class="oh-t"><h1>${mine ? "Ask about this meeting" : "Ask across all meetings"}</h1><p>${mine ? esc(nameOf(S.selected)) : "Answers come from your recordings and cite where they heard it"}</p></div>
    <div class="seg" role="group" aria-label="Scope"><button type="button" data-scope="all" aria-pressed="${!mine}">All meetings</button><button type="button" data-scope="this" aria-pressed="${!!mine}"${S.selected ? "" : " disabled"}>This meeting</button></div>`;
}

function showAsk() {
  setView("ask");
  $("#main").className = "scr s-ask";
  if (!S.selected) S.askScope = "all";
  S.askError = null;
  const indexed = S.recordings.filter((r) => (r.pipeline || {}).stage === "done").length;
  $("#main").innerHTML = `<section class="card aq rise" style="--i:2"><div id="aq-top" class="aq-top">${askTop()}</div>
      <form id="query-form" class="askform" autocomplete="off"><label class="sr" for="q">Ask a question about your meetings</label>
        <div class="askbar big">${ico("search")}<textarea id="q" rows="1" placeholder="${esc(ASK_FIXED[0])}" aria-label="Question"></textarea><span class="kbd">Enter</span><button class="btn primary" type="submit">${ico("up", "sm")}Ask</button></div></form>
      <div class="askscope"><span>${ico("index", "sm")}${plural(indexed, "recording")} indexed</span><span>${ico("lock", "sm")}Read on this machine</span></div></section>
    <div id="results" class="s-res"></div>`;
  if (S.asks[0]) $("#q").value = S.asks[0].q;
  paintAsk();
  $("#q").focus();
}

/* The answer cites sources as [n]; n is the engine's number, which can skip when a source was not used.
   mdLite() escapes every character first, so the cite buttons are the only markup added after it. */
function askAnswerCard(a) {
  const cites = a.citations || [], numOf = (c, i) => c.n ?? i + 1;
  const chip = (c, i) => `<button type="button" class="cite" data-gcite="${i}" aria-label="Source ${numOf(c, i)} at ${clock(c.start_ms / 1000)}"><b>${numOf(c, i)}</b>${clock(c.start_ms / 1000)}</button>`;
  const body = mdLite(a.answer || "").replace(/\[(\d+)\]/g, (m, n) => { const i = cites.findIndex((c, k) => numOf(c, k) === Number(n)); return i >= 0 ? chip(cites[i], i) : m; });
  const meetings = new Set(cites.map((c) => c.recording_id)).size;
  return `<section class="card aa rise" style="--i:3"><div class="ch"><span class="spark">${ico("spark", "sm")}</span><h2>Answer</h2>${cites.length ? `<span class="pill tint">${plural(cites.length, "source")} · ${plural(meetings, "meeting")}</span>` : ""}<span class="sp"></span>
      <button class="ib" type="button" data-copy-answer aria-label="Copy answer" title="Copy answer">${ico("copy")}</button><button class="ib" type="button" data-ask-again aria-label="Ask again" title="Ask again">${ico("retry")}</button></div>
    <div class="aa-body">${body || '<p class="muted">The model returned no answer.</p>'}</div></section>`;
}

function askSourcesCard(a) {
  const cites = a.citations || [], numOf = (c, i) => c.n ?? i + 1;
  const rows = cites.map((c, i) => {
    const rec = recOf(c.recording_id), at = `data-src="${esc(c.recording_id)}" data-ms="${c.start_ms}"`;
    return `<li class="src-r"><span class="src-n">${numOf(c, i)}</span><div class="src-b"><div class="src-h"><button class="src-title" type="button" ${at} title="${esc(nameOf(c.recording_id, c.name))}">${esc(nameOf(c.recording_id, c.name))}</button>${rec && rec.started ? `<span>${esc(dateLine(rec.started))}</span>` : ""}</div>
      <p class="quote">${esc(c.text || "")}</p></div><button class="ts" type="button" ${at}>${clock(c.start_ms / 1000)}</button></li>`;
  }).join("");
  return `<section class="card as rise" style="--i:4"><div class="ch"><h2>Sources</h2><span class="count">${num(cites.length)}</span>${cites.length ? '<span class="sub">Click a timestamp to open the meeting there</span>' : ""}</div>
    ${cites.length ? `<ol class="srcs">${rows}</ol>` : '<p class="src-none">This answer cites no meeting.</p>'}</section>`;
}

function paintAsk() {
  const out = $("#results");
  if (!out) return;
  const cur = S.askBusy || S.askError ? null : S.asks[0] || null, hist = S.asks.slice(cur ? 1 : 0);
  const older = hist.length ? `<section class="card ah rise" style="--i:5"><div class="ch"><h2>Earlier questions</h2></div>${hist.map((a) => `<button class="ah-r" type="button" data-hist="${S.asks.indexOf(a)}"><span class="ah-t"><b>${esc(a.q)}</b><span>${esc(dateLine(new Date(a.at).toISOString()))}</span></span><span class="pill">${plural((a.citations || []).length, "source")}</span><span class="pill tint">Show answer</span></button>`).join("")}</section>` : "";
  out.innerHTML = S.askBusy ? `<section class="card aa rise" style="--i:3"><div class="ch"><span class="spark">${ico("spark", "sm")}</span><h2>Answer</h2></div><div class="aa-body">${busyHtml("Reading your meetings&hellip;", true)}</div></section>${older}`
    : S.askError ? `<div class="banner err"><span>${esc(S.askError)}</span></div>${older}`
    : cur ? `${askAnswerCard(cur)}${askSourcesCard(cur)}${older}`
    : `<section class="card idle rise" style="--i:3">${queryEmptyHtml(true)}</section>`;
}

async function runAsk(q) {
  q = q.trim();
  if (!q) return;
  const rid = S.askScope === "this" ? S.selected : null;
  S.askBusy = true;
  S.askError = null;
  paintAsk();
  try {
    const res = await api("/api/ask", { method: "POST", body: rid ? { question: q, rid } : { question: q } });
    S.asks = [{ q, answer: res.answer || "", citations: res.citations || [], at: Date.now() }, ...S.asks.filter((a) => a.q !== q)].slice(0, 6);
    store("afterhear-asks", S.asks);
  } catch (e) { S.askError = e.message; }
  S.askBusy = false;
  if (S.view === "ask") paintAsk();
}

/* ---- open items ---- */

function paintOpenTab() {
  const n = S.openItems === false ? 0 : openItemList().length, tab = $("#tab-open");
  tab.hidden = S.openItems === false;
  $("#open-count").textContent = num(n);
  $("#open-count").hidden = !n;
}

async function showOpenItems() {
  setView("open");
  $("#main").className = "scr s-open";
  $("#main").innerHTML = '<div class="loading">Loading...</div>';
  const token = S.loadToken;
  await refreshOpenItems();
  if (token !== S.loadToken) return;
  if (S.openItems === false) return go("library");   // an older engine has no list: the page would only ever be empty
  paintOpenItems(true);
}

/* Items come from GET /api/actions?open=1 and carry no owner and no due date, so the page shows neither: only the text, the meeting and, when
   the engine knows it, the moment in the meeting. A checkbox sends the meeting's whole list of done marks (read just before), as PATCH expects. */
function paintOpenItems(first = false) {
  if (S.view !== "open") return;
  const items = openItemList(), groups = new Map(), rise = first ? " rise" : "";
  for (const x of items) { if (!groups.has(x.rid)) groups.set(x.rid, []); groups.get(x.rid).push(x); }
  const head = `<section class="card oh${rise}" style="--i:2"><div class="oh-top"><span class="ic-well">${ico("check")}</span><div class="oh-t"><h1>Open items</h1>
    <p>${items.length ? `${plural(items.length, "action item")} in ${plural(groups.size, "meeting")}. Check one off when it is done.` : "Nothing open. Every action item in every meeting is checked off."}</p></div></div></section>`;
  const cards = [...groups.entries()].map(([rid, list], i) => {
    const first = list[0];
    const rows = list.map((x) => `<li class="oi-r"><button class="ck" type="button" role="checkbox" aria-checked="false" aria-label="Mark done" data-oi-done="${x.index}" data-rid="${esc(rid)}"></button><p>${esc(x.text)}</p>${x.isMe ? '<span class="pill tint you">You</span>' : ""}${x.time_ms != null ? `<button class="ts" type="button" data-open="${esc(rid)}" data-ms="${x.time_ms}" title="Open meeting at ${clock(x.time_ms / 1000)}">${clock(x.time_ms / 1000)}</button>` : ""}</li>`).join("");
    return `<section class="card og${rise}" data-rid="${esc(rid)}" style="--i:${Math.min(i + 3, 8)}"><header class="og-h"><span class="well">${ico("doc")}</span>
      <div class="og-t"><button class="og-title" type="button" data-open-meeting="${esc(rid)}" title="${esc(nameOf(rid, first.meeting))}">${esc(nameOf(rid, first.meeting))}</button><span class="og-m">${esc(dateLine(first.started))}</span></div>
      <span class="pill tint">${num(list.length)} open</span><button class="btn sm" type="button" data-open-meeting="${esc(rid)}">Open meeting${ico("chev", "sm")}</button></header><ul class="oi">${rows}</ul></section>`;
  });
  $("#main").innerHTML = `${head}<div class="groups">${cards.join("")}</div>`;
}

/* Marks go one at a time (each reads the meeting's marks first), and the list is read again only when the last one has landed. */
let doneChain = Promise.resolve();
async function sendDone(rid, idx) {
  const detail = await api(`/api/recordings/${encodeURIComponent(rid)}`);
  const marks = (detail.summary || {}).actionItems || [];
  const done = new Set(marks.flatMap((a, i) => (a.done ? [i] : [])));
  done.add(idx);
  await api(`/api/recordings/${encodeURIComponent(rid)}`, { method: "PATCH", body: { actionsDone: [...done].sort((a, b) => a - b) } });
  if (S.detail && S.detail.id === rid) ((S.detail.summary || {}).actionItems || []).forEach((a, i) => { a.done = done.has(i); });
}

function markOpenDone(rid, idx) {
  S.openItems = openItemList().filter((x) => !(x.rid === rid && x.index === idx));   // the row leaves at once
  paintOpenTab();
  paintOpenItems();
  doneN++;
  doneChain = doneChain.then(() => sendDone(rid, idx)).catch((e) => toast(e.message, true)).then(() => (--doneN === 0 ? refreshOpenItems() : undefined));
}

/* ---------- settings ---------- */

/* Every setting saves by itself: the control that changed sends only its own key to PUT /api/settings, which merges it into settings.json.
   Text fields save when they are left (change), never per keystroke: the engine creates the recordings folder it is given, so a half-typed
   value must never reach it. The theme and Start at login are not engine settings and never touch it. */
const KEY_STATE = {
  stored: ["Saved in system keyring for this URL", "Never shown again or written to settings.json"],
  file: ["Using the local gateway key file", "Used only for 127.0.0.1 and localhost"],
  none: ["No key stored", "Paste a key below to keep it in the system keyring"],
};
const BACKENDS = [["qwen3-asr", "Qwen3-ASR"], ["faster-whisper", "Faster-Whisper"]];
const LANGS = [["auto-es-en", "Spanish + English"], ["es", "Spanish"], ["en", "English"], ["auto", "Auto-detect"]];
/* The GPU is NVIDIA CUDA or AMD ROCm; the engine's "auto" takes it when there is one. */
const GPUS = [["auto", "Auto"], ["cuda", "GPU"], ["cpu", "CPU"]];
const SAVE_STATE = { saving: ["", "Saving..."], saved: ["ok", "All changes saved"], error: ["warn", "Not saved"] };
const gb = (n) => { const g = n / 1e9; return n <= 0 ? "0 GB" : g >= 100 ? `${Math.round(g)} GB` : g >= 1 ? `${g.toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`; };

let saveChain = Promise.resolve();
function setSaveState(kind) {
  const el = $("#save-state");
  if (!el) return;
  const [tone, text] = SAVE_STATE[kind];
  el.className = `pill ${tone}`;
  el.innerHTML = `${kind === "saved" ? ico("check", "sm") : ""}${text}`;
}

/* One write at a time, in order. Resolves true when the engine kept it. */
function saveSetting(patch) {
  setSaveState("saving");
  saveChain = saveChain.then(async () => {
    try {
      S.settings = await api("/api/settings", { method: "PUT", body: patch });
      setChan("mic", S.settings.recorder.record_mic);
      setChan("system", S.settings.recorder.record_system);
      paintDevices();
      if ($("#side-x") && !$("#side-x").hidden) paintSideX();
      setSaveState("saved");
      return true;
    } catch (err) { setSaveState("error"); toast(err.message, true); return false; }
  });
  return saveChain;
}

/* The saved value is a device NAME the recorder matches exactly, else as a substring ("USB Microphone" finds
   "Microphone (USB Microphone)"), so the select resolves it the same way; an absent device stays visible, marked not found. */
function deviceSelect(id, list, current) {
  const bare = (n) => n.replace(/ \[Loopback\]$/, "");
  const none = current == null || current === "";
  const key = none || typeof current === "number" ? "" : bare(String(current)).toLowerCase();
  const hit = none ? null : typeof current === "number" ? list.find((d) => d.index === current)
    : list.find((d) => bare(d.name).toLowerCase() === key) || list.find((d) => bare(d.name).toLowerCase().includes(key));
  return `<span class="selw"><select class="fld" id="${id}"><option value=""${none ? " selected" : ""}>(System default)</option>
    ${!none && !hit ? `<option value="${esc(current)}" selected>${esc(current)} (not found)</option>` : ""}
    ${list.map((d) => `<option value="${esc(bare(d.name))}"${d === hit ? " selected" : ""}>${esc(bare(d.name))}${d.default ? " (default)" : ""}</option>`).join("")}</select>${ico("chevd", "sm")}</span>`;
}

const setRow = (label, hint, control, forId = "") => `<div class="srow"><div class="srow-l"><label${forId ? ` for="${forId}"` : ""}>${label}</label>${hint ? `<div class="hint">${hint}</div>` : ""}</div><div class="srow-c">${control}</div></div>`;
const setText = (id, value, ph = "", cls = "") => `<input class="fld ${cls}" type="text" id="${id}" value="${esc(value)}"${ph ? ` placeholder="${ph}"` : ""} spellcheck="false" autocomplete="off">`;
const setSwitch = (id, on, label) => `<button type="button" role="switch" class="tg" id="${id}" aria-checked="${!!on}" aria-label="${label}"></button>`;
const setSeg = (attr, opts, cur, label) => `<div class="seg" role="group" aria-label="${label}">${opts.map(([v, l]) => `<button type="button" data-${attr}="${v}" aria-pressed="${cur === v}">${l}</button>`).join("")}</div>`;
const setCard = (id, icon, title, sub, inner, tail = "") => `<section class="card scard rise" id="${id}"><div class="sc-h"><span class="ic-well">${ico(icon)}</span><div><h2>${title}</h2><p>${sub}</p></div>${tail}</div>${inner}</section>`;

function keyHtml(src, msg = "") {
  const [t, sub] = KEY_STATE[src] || KEY_STATE.none;
  const editing = src === "none" || S.keyEdit;
  return `<div id="key-state" class="keyst ${src}" data-source="${src}"><span class="well">${ico("lock")}</span><div class="kt"><b>${t}</b><span>${sub}</span></div>
    <div class="ka">${src === "none" ? "" : '<button id="key-replace" class="btn sm" type="button">Replace</button>'}${src === "stored" ? '<button id="key-remove" class="btn sm danger" type="button">Remove</button>' : ""}</div></div>
    <div class="key-edit"${editing ? "" : " hidden"}><input class="fld mono" type="password" id="s-key" placeholder="Paste the API key" autocomplete="off" spellcheck="false" aria-label="API key"><button id="key-save" class="btn" type="button">Save key</button></div>
    <p id="key-msg" class="hint" role="status">${esc(msg)}</p>`;
}
function paintKey(msg = "") {
  const box = $("#key-box");
  if (box) box.innerHTML = keyHtml(S.setUi.keySource, msg);
}

async function showSettings() {
  setView("settings");
  const main = $("#main");
  main.className = "main scr s-set";
  main.innerHTML = '<div class="loading">Loading...</div>';
  const token = S.loadToken;
  try { S.settings = await api("/api/settings"); } catch (e) { main.innerHTML = `<div class="banner err"><span>${esc(e.message)}</span></div>`; return; }
  const [devs, llmInfo, storage, autostart] = await Promise.allSettled([api("/api/devices"), api("/api/llm"), api("/api/storage"), IN_TAURI ? tauri("autostart_get") : Promise.resolve(null)]);
  if (token !== S.loadToken) return;
  S.keyEdit = false;
  S.setUi = {
    devices: devs.status === "fulfilled" ? devs.value : { inputs: [], outputs: [] }, deviceError: devs.status === "rejected" ? devs.reason.message : "",
    keySource: llmInfo.status === "fulfilled" ? llmInfo.value.key_source : "none",
    storage: storage.status === "fulfilled" ? storage.value : null,
    autostart: IN_TAURI && autostart.status === "fulfilled" ? !!autostart.value : null,   // null: not in the desktop app (or it could not tell)
  };
  paintSettings(true);
}

function paintSettings(first = false) {
  const { devices, deviceError, autostart } = S.setUi, s = S.settings, main = $("#main");
  const micRow = (n, id, list, cur, label, tag, hint) => `<div class="mic-row"><span class="mic-n">${n}</span><div class="mic-main"><div class="mic-top"><label for="${id}">${label}</label><span class="tag">${tag}</span></div>${deviceSelect(id, list, cur)}${hint ? `<span class="hint">${hint}</span>` : ""}</div></div>`;
  const themeNow = S.themeChoice || "system";
  const themeSeg = `<div class="seg" role="group" aria-label="Theme">${[["light", "Light", "sun"], ["dark", "Dark", "moon"], ["system", "System", "system"]]
    .map(([v, l, i]) => `<button type="button" data-theme-set="${v}" class="${themeNow === v ? "on" : ""}" aria-pressed="${themeNow === v}">${ico(i, "sm")}${l}</button>`).join("")}</div>`;
  const recording = setCard("set-rec", "mic", "Recording", "What Afterhear captures, and from where", `
    <div id="set-note" class="note-b"${S.live.recording ? "" : " hidden"}><i class="rdot"></i>Recording now. Device changes apply to the next recording.</div>
    ${deviceError ? `<div class="inline-error">Could not list audio devices: ${esc(deviceError)}</div>` : ""}
    <div class="grp-h"><b>Microphone priority</b><button id="mic-swap" class="btn sm ghost" type="button">${ico("swap", "sm")}Swap order</button></div>
    <div class="mics">${micRow(1, "s-mic1", devices.inputs || [], s.recorder.mic_device, "Microphone", "Preferred", "")}
      ${micRow(2, "s-mic2", devices.inputs || [], s.recorder.mic_fallback, "Fallback microphone", "Fallback", "Used when the first sends no audio in the first 1.5 seconds.")}
      <div class="mic-row fixed"><span class="mic-n">3</span><div class="mic-main"><div class="mic-top"><b>System default input</b><span class="tag">Fixed</span></div><span class="hint">Last resort.</span></div></div></div>
    ${setRow("System audio device", "System audio is captured from the output you pick here.", deviceSelect("s-out", devices.outputs || [], s.recorder.output_device), "s-out")}`);
  const general = setCard("set-general", "settings", "General", "App behaviour and look", `
    ${setRow("Your name", "Labels your microphone track.", setText("s-user", s.user_name), "s-user")}
    <div id="login-row">${setRow("Start at login", autostart === null ? "The browser version cannot register itself to start with the computer." : "Open in the tray when you sign in. Applies at once.", autostart === null ? '<span class="static">Desktop app only</span>' : setSwitch("s-login", autostart, "Start at login"), autostart === null ? "" : "s-login")}</div>
    ${setRow("Theme", "System follows your operating system. The choice stays in this browser or window.", themeSeg)}`);
  const asr = s.asr || {}, llm = s.llm || {}, emb = s.embeddings || {};
  const gpu = asr.device === "cuda" ? "GPU · CUDA" : asr.device === "auto" || !asr.device ? "Auto" : "CPU";
  const transcription = setCard("set-asr", "wave", "Transcription", "Speech to text, on this machine", `
    ${setRow("ASR backend", "The engine that turns speech into text.", setSeg("asr-backend", BACKENDS, asr.backend, "ASR backend"))}
    <div class="srow col"><div class="srow-l"><label>Device</label><div class="hint">Auto uses the GPU when there is one, NVIDIA or AMD, and the CPU otherwise.</div></div>${setSeg("asr-device", GPUS, asr.device || "auto", "Device")}</div>
    <div class="srow col"><div class="srow-l"><label>Language mode</label><div class="hint">Spanish + English picks the language of each passage.</div></div>${setSeg("lang", LANGS, asr.language_mode, "Language mode")}</div>
    <div class="srow two"><div><label for="s-model">Model</label>${setText("s-model", asr.model || "", "Backend default", "mono")}</div>
      <div><label for="s-fallback">If it cannot load, use</label><span class="selw"><select class="fld" id="s-fallback">${[["faster-whisper", "Faster-Whisper"], ["qwen3-asr", "Qwen3-ASR"], ["", "None"]].map(([v, l]) => `<option value="${v}"${(asr.fallback_backend || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select>${ico("chevd", "sm")}</span></div></div>
    ${setRow("Process when a recording stops", "Transcribe and write notes right away.", setSwitch("s-auto", (s.pipeline || {}).auto_process, "Process when a recording stops"), "s-auto")}
    ${setRow("Use the glossary", "Helps recognise names and technical terms from the correction rules.", setSwitch("s-gloss", asr.use_glossary, "Use the glossary"), "s-gloss")}
    <div class="srow col"><label for="s-rules">Custom correction rules (optional)</label>${setText("s-rules", (s.postprocess || {}).rules_path || "", "No custom rules", "mono")}<div class="hint">A Markdown file added to the bundled rules.</div></div>`,
  gpu ? `<span class="pill sc-tail">${esc(gpu)}</span>` : "");
  const model = setCard("set-llm", "llm", "Language model", "Writes summaries, decisions and answers", `
    <div class="srow col"><label for="s-url">Endpoint URL</label>${setText("s-url", llm.base_url || "", "", "mono")}<div class="hint">Any OpenAI-compatible server. 127.0.0.1 never leaves this machine.</div></div>
    <div class="srow two wide"><div><label for="s-llm-model">Model</label>${setText("s-llm-model", llm.model || "", "", "mono")}</div>
      <div class="to"><label for="s-timeout">Timeout</label><span class="unit"><input class="fld mono" type="text" inputmode="numeric" id="s-timeout" value="${esc(llm.timeout_s ?? 300)}" spellcheck="false" autocomplete="off"><i>s</i></span></div></div>
    <div class="srow col"><label>API key</label><div id="key-box">${keyHtml(S.setUi.keySource)}</div></div>
    <div class="srow test"><button id="key-test" class="btn" type="button">${ico("bolt", "sm")}Test connection</button><div id="test-result" class="testr" role="status" hidden></div></div>
    <details class="more"><summary id="more-sum">More: search embeddings and key file</summary>
      ${setRow("Search embeddings URL", "", setText("s-emb-url", emb.base_url || "", "", "mono"), "s-emb-url")}
      ${setRow("Search embeddings model", "", setText("s-emb-model", emb.model || "", "", "mono"), "s-emb-model")}
      ${setRow("Key file", "Used only for 127.0.0.1 and localhost.", setText("s-keyfile", llm.api_key_file || "", "", "mono"), "s-keyfile")}</details>`);
  const rise = first ? "" : " no-rise";
  main.innerHTML = `<div class="set-top"><div><h1>Settings</h1><p class="sub">Changes save as you make them. Everything stays on this machine.</p></div><span id="save-state" class="pill ok" role="status">${ico("check", "sm")}All changes saved</span></div>
    <div class="set-cols${rise}"><div class="set-col">${recording}${general}</div><div class="set-col">${transcription}${model}</div></div>`;
  paintSideX();
}

/* The Engine and Stored cards stand in the left column in place of the library while Settings is open. */
function paintSideX() {
  const s = S.settings, a = s.asr || {}, st = S.setUi.storage, box = $("#side-x");
  let host = location.host;
  if (IN_TAURI && API_BASE) { try { host = new URL(API_BASE).host; } catch (_) { /* keep the page's */ } }
  const used = st ? st.recordingsBytes : 0, share = st ? Math.max(0.8, Math.round((used / (used + st.freeBytes)) * 1000) / 10) : 0;
  box.innerHTML = `${setCard("engine-card", "chip", "Engine", "Runs on this machine", `
      <dl class="facts"><dt>Backend</dt><dd>${esc(a.backend || "")}</dd><dt>Model</dt><dd class="mono">${esc(a.model || "Backend default")}</dd><dt>Device</dt><dd>${esc((GPUS.find(([v]) => v === (a.device || "auto")) || [0, a.device])[1])}</dd><dt>Address</dt><dd class="mono">${esc(host)}</dd></dl>
      ${IN_TAURI ? '<div class="btns"><button class="btn sm" type="button" data-restart>' + ico("retry", "sm") + "Restart engine</button></div>" : ""}`,
    '<span class="pill ok sc-tail"><i class="sd"></i>Running</span>')}
    ${setCard("store-card", "lock", "Stored on this machine", "Nothing is uploaded anywhere", `
      ${st ? `<div class="usage"><div><span class="big mono">${gb(used)}</span><span class="hint">used by ${plural(S.recordings.length, "recording")}</span></div><div class="r"><span class="big mono">${gb(st.freeBytes)}</span><span class="hint">free on this disk</span></div></div>
      <div class="bar" role="progressbar" aria-label="Disk used by recordings" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(share)}"><b style="width:${share}%"></b></div>` : ""}
      <div class="path"><b>Recordings</b><span class="mono">${esc(st ? st.root : s.recordings_dir || "Default data folder")}</span></div>`)}`;
}

/* A text field or a select was left: save it under its own key. A value the engine cannot use goes back to what it held. */
function settingChanged(el) {
  const v = (el.value || "").trim(), saved = S.settings || {}, back = (value) => { el.value = value; };
  const put = (patch) => saveSetting(patch);
  switch (el.id) {
    case "s-mic1": return put({ recorder: { mic_device: v || null } });
    case "s-mic2": return put({ recorder: { mic_fallback: v || null } });
    case "s-out": return put({ recorder: { output_device: v || null } });
    case "s-fallback": return put({ asr: { fallback_backend: el.value } });
    case "s-model": return put({ asr: { model: v } });
    case "s-user": return put({ user_name: v });
    case "s-url":
      if (!v) { toast("The endpoint URL cannot be empty.", true); back(saved.llm.base_url); return; }
      put({ llm: { base_url: v } });
      return refreshKeyStatus();
    case "s-llm-model":
      if (!v) { toast("The model cannot be empty.", true); back(saved.llm.model); return; }
      return put({ llm: { model: v } });
    case "s-timeout": {
      const n = Number(v);
      if (!v || !Number.isFinite(n) || n < 1) { toast("Timeout must be a number of seconds, 1 or more.", true); back(saved.llm.timeout_s ?? 300); return; }
      return put({ llm: { timeout_s: Math.round(n) } });
    }
    case "s-emb-url": return put({ embeddings: { base_url: v } });
    case "s-rules": return put({ postprocess: { rules_path: v } });
    case "s-emb-model": return put({ embeddings: { model: v } });
    case "s-keyfile": return put({ llm: { api_key_file: v } });
  }
}

/* Where the key for the URL in the form would come from; the key itself never comes back. */
async function refreshKeyStatus() {
  const url = $("#s-url");
  if (!url) return;
  try {
    const info = await api("/api/llm?base_url=" + encodeURIComponent(url.value.trim()));
    S.setUi.keySource = info.key_source;
    S.keyEdit = false;
    paintKey();
  } catch (_) { /* leave the old state */ }
}

/* Save key / Replace / Remove key / Test connection, all for the URL and model currently in the form. */
async function keyAction(kind) {
  const url = $("#s-url").value.trim(), model = $("#s-llm-model").value.trim();
  const msg = (text, bad) => { const m = $("#key-msg"); if (m) { m.textContent = text; m.dataset.tone = bad ? "bad" : ""; } };
  if (kind === "replace") { S.keyEdit = true; paintKey(); $("#s-key").focus(); return; }
  if (kind === "save" && !$("#s-key").value.trim()) { msg("Type the API key first.", true); return; }
  if (kind === "remove") {
    const from = document.activeElement;
    const ok = await confirmDialog({ icon: "lock", title: "Remove the API key?", name: url, lead: "Afterhear stops using the stored key for this endpoint. You can save a new one at any time.", ok: "Remove key", hint: "The key leaves the system keyring." });
    if (from && from.isConnected) from.focus();
    if (!ok) return;
  }
  const buttons = $$("#key-save, #key-replace, #key-remove, #key-test");
  buttons.forEach((b) => { b.disabled = true; });
  const result = $("#test-result");
  if (kind === "test") { result.hidden = false; result.dataset.tone = ""; result.innerHTML = '<span class="spinner"></span><div><b>Testing...</b></div>'; }
  try {
    if (kind === "save") {
      await api("/api/llm/key", { method: "PUT", body: { api_key: $("#s-key").value, base_url: url } });
      $("#s-key").value = "";
      S.keyEdit = false;
      await refreshKeyStatus();
      msg("Key saved.", false);
    } else if (kind === "remove") {
      await api("/api/llm/key", { method: "DELETE", body: { base_url: url } });
      await refreshKeyStatus();
      msg("Key removed.", false);
    } else {
      const r = await api("/api/llm/test", { method: "POST", body: { base_url: url, model } });
      result.dataset.tone = r.ok ? "good" : "bad";
      result.innerHTML = r.ok ? `<span class="well">${ico("check")}</span><div><b>Connected · ${Math.round(r.latency_s * 1000)} ms</b><span>Answered by ${esc(r.served_model)}</span></div>`
        : `<span class="well">${ico("alert")}</span><div><b>Could not connect</b><span>${esc(r.error)}</span></div>`;
    }
  } catch (err) {
    if (kind === "test") { result.dataset.tone = "bad"; result.innerHTML = `<span class="well">${ico("alert")}</span><div><b>Could not connect</b><span>${esc(err.message)}</span></div>`; }
    else msg(err.message, true);
  }
  $$("#key-save, #key-replace, #key-remove, #key-test").forEach((b) => { b.disabled = false; });
}

/* Swapping the two microphones is one write, so the engine never holds the same device twice. */
function swapMics() {
  const a = $("#s-mic1").value || null, b = $("#s-mic2").value || null;
  saveSetting({ recorder: { mic_device: b, mic_fallback: a } }).then((ok) => { if (ok) paintSettings(); });
}

/* Clicks on the Settings page: segments, switches, the swap and the key buttons. Returns true when it handled the click. */
function settingsClick(t) {
  const seg = (sel, btn) => $$(sel).forEach((x) => x.setAttribute("aria-pressed", String(x === btn)));
  const backend = t.closest("[data-asr-backend]");
  if (backend) { seg("[data-asr-backend]", backend); saveSetting({ asr: { backend: backend.dataset.asrBackend } }); return true; }
  const lang = t.closest("[data-lang]");
  if (lang) { seg("[data-lang]", lang); saveSetting({ asr: { language_mode: lang.dataset.lang } }); return true; }
  const device = t.closest("[data-asr-device]");
  if (device) { seg("[data-asr-device]", device); saveSetting({ asr: { device: device.dataset.asrDevice } }); return true; }
  const tg = t.closest(".tg");
  if (tg) {
    const on = tg.getAttribute("aria-checked") !== "true";
    tg.setAttribute("aria-checked", String(on));
    if (tg.id === "s-auto") saveSetting({ pipeline: { auto_process: on } });
    else if (tg.id === "s-gloss") saveSetting({ asr: { use_glossary: on } });
    else if (tg.id === "s-login") {
      tauri("autostart_set", { enabled: on }).then(() => toast(on ? "Afterhear will start at login" : "Autostart is off"))
        .catch((err) => { tg.setAttribute("aria-checked", String(!on)); toast(`Could not change autostart: ${err}`, true); });
    }
    return true;
  }
  if (t.closest("#mic-swap")) { swapMics(); return true; }
  const key = t.closest("#key-save, #key-replace, #key-remove, #key-test");
  if (key) { keyAction(key.id.slice(4)); return true; }
  return false;
}

/* ---------- wiring ---------- */

function wire() {
  $("#rec-btn").addEventListener("click", toggleRecording);
  for (const key of ["mic", "system"]) {
    $(`#rec-${key}`).addEventListener("click", () => { setChan(key, !chanOn(key)); saveRecorderToggle(); });
  }
  DARK_QUERY.addEventListener("change", paintThemeButton);

  {
    const libList = $("#list");
    libList.addEventListener("scroll", () => { if (V.on && !V.raf) V.raf = requestAnimationFrame(() => { V.raf = 0; virtualPaint(false); }); }, { passive: true });
    libList.addEventListener("keydown", virtualKey);
    /* A new width changes the row heights (the root font size steps at 1800 and 2400 px) and the lines a passage takes. */
    let resizing = 0;
    window.addEventListener("resize", () => {
      cancelAnimationFrame(resizing);
      resizing = requestAnimationFrame(() => {
        if (V.on) {
          const at = virtualAt(libList.scrollTop), shift = libList.scrollTop - V.offs[at];
          V.h.clear(); V.sampled = {}; V.body = "";
          virtualLayout(); virtualPaint(true);
          libList.scrollTop = V.offs[at] + shift;
        }
        if (S.view === "search") fitPassages();
      });
    });
  }

  /* the player band sits outside #main, so it has its own handlers */
  const band = $("#playerband");
  band.addEventListener("click", (e) => {
    const t = e.target, a = $("#player");
    if (t.closest("#pl-play")) { if (a) { if (a.paused) a.play().catch(() => {}); else a.pause(); } return; }
    if (t.closest("#pl-rate")) { cycleRate(); return; }
    const notch = t.closest(".n[data-t]");
    if (notch) { S.selNotch = notch.dataset.n; renderNotches(); seek(Number(notch.dataset.t)); }
  });
  band.addEventListener("input", (e) => {
    if (e.target.id !== "pl-seek") return;
    seek((e.target.value / 1000) * total(), false);   // the playhead follows the drag before the audio reports back
  });

  document.addEventListener("click", (e) => {
    const t = e.target;
    const goto = t.closest("[data-go]");
    if (goto) { go(goto.dataset.go); return; }
    const retry = t.closest("[data-retry]");
    if (retry) { e.stopPropagation(); runAction("all", retry.dataset.retry); return; }
    const filter = t.closest("[data-filter]");
    if (filter) { setFilter(filter.dataset.filter); return; }
    const silence = t.closest("[data-silence]");
    if (silence) {
      if (silence.dataset.silence === "settings") go("settings");
      else { S.silenceDismissed = true; updateMicWarning(S.live.recording, 0); }
      return;
    }
    const rowAct = t.closest("[data-row-act]");
    if (rowAct) { e.stopPropagation(); runAction(rowAct.dataset.rowAct, rowAct.dataset.id); return; }
    const row = t.closest(".row");
    if (row) { select(row.dataset.id); return; }
    if (t.closest("[data-names-close]")) { $("#names").close(); return; }
    if (t.closest("[data-save-names]")) { saveNames(); return; }
  });
  $("#names").addEventListener("input", (e) => { if (e.target.dataset.voice !== undefined) noteUnnamed(); });
  $("#names").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.dataset.voice !== undefined) { e.preventDefault(); saveNames(); } });
  document.addEventListener("keydown", (e) => {
    trapTab(e);
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); return; }
    if (e.key === "Enter" && e.target.classList && e.target.classList.contains("row")) { select(e.target.dataset.id); return; }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    /* A modal dialog (the palette, a confirmation) owns the keyboard: R must not start a recording behind it. */
    const modal = !!document.querySelector("dialog[open]");
    if (!modal && trimKey(e)) return;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    if ((e.key === "r" || e.key === "R") && !typing && !modal && plain) toggleRecording();
    else if ((e.key === "t" || e.key === "T") && !typing && !modal && plain && S.view === "library" && S.detail) { e.preventDefault(); openTrim(); }
    else if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "e" && !modal && S.view === "library" && S.detail && hasResults(S.detail)) { e.preventDefault(); exportNotes(); }
  });
  /* the command palette is a dialog of its own: it types, moves and opens from here */
  const pal = $("#pal");
  pal.addEventListener("input", (e) => { if (e.target.id === "pal-q") palTyped(); });
  pal.addEventListener("keydown", (e) => { if (e.target.id === "pal-q") palKey(e); });
  pal.addEventListener("click", (e) => {
    const row = e.target.closest(".pr");
    if (row) palActivate(Number(row.dataset.i));
    else if (e.target === pal) pal.close();   // the dimmed app behind it is the backdrop
  });
  pal.addEventListener("close", () => {
    clearTimeout(S.pal.timer);
    S.palSeq++;
    const back = S.palFrom;
    S.palFrom = null;
    if (back && back.isConnected) back.focus();
  });

  const main = $("#main");
  main.addEventListener("click", (e) => {
    const t = e.target;
    if (S.view === "settings" && settingsClick(t)) return;
    /* search, ask and open items */
    const sf = t.closest("[data-sf]");
    if (sf) { S.sf = sf.dataset.sf; paintSearch(); return; }
    const when = t.closest("[data-when]");
    if (when) { S.when = when.dataset.when; paintSearch(); return; }
    const recent = t.closest("[data-recent]");
    if (recent) { $("#q").value = recent.dataset.recent; runSearch(recent.dataset.recent); return; }
    if (t.closest("[data-q-clear]")) { clearSearch(); return; }
    const copy = t.closest("[data-copy]");
    if (copy) { copyText(copy.closest(".phit").querySelector("p").textContent); return; }
    const more = t.closest("[data-more]");
    if (more) {
      const open = more.closest(".phit").classList.toggle("open");   // opens in place: it must not open the meeting, which a click on the row does
      more.setAttribute("aria-expanded", String(open));
      more.textContent = open ? "Show less" : "Show more";
      return;
    }
    if (t.closest("[data-copy-answer]")) { copyText((S.asks[0] || {}).answer || ""); return; }
    if (t.closest("[data-ask-again]")) { if (S.asks[0]) { $("#q").value = S.asks[0].q; runAsk(S.asks[0].q); } return; }
    const scope = t.closest("[data-scope]");
    if (scope) { S.askScope = scope.dataset.scope; $("#aq-top").innerHTML = askTop(); return; }
    const hist = t.closest("[data-hist]");
    if (hist) { const [a] = S.asks.splice(Number(hist.dataset.hist), 1); S.asks.unshift(a); store("afterhear-asks", S.asks); S.askBusy = false; S.askError = null; $("#q").value = a.q; paintAsk(); return; }
    const gcite = t.closest("[data-gcite]");
    if (gcite) { const c = ((S.asks[0] || {}).citations || [])[Number(gcite.dataset.gcite)]; if (c) select(c.recording_id, { ms: c.start_ms }); return; }
    const src = t.closest("[data-src]");
    if (src) { select(src.dataset.src, { ms: Number(src.dataset.ms) }); return; }
    const oiDone = t.closest("[data-oi-done]");
    if (oiDone) { markOpenDone(oiDone.dataset.rid, Number(oiDone.dataset.oiDone)); return; }
    if (t.closest("#trim-cancel")) { closeTrim(); return; }
    if (t.closest("#trim-go")) { doTrim(); return; }
    const phit = t.closest(".phit");
    if (phit) { select(phit.dataset.id, { ms: Number(phit.dataset.ms) }); return; }
    /* the meeting view */
    const ts = t.closest(".ts[data-t]");
    if (ts) {
      if (ts.dataset.n) { S.selNotch = ts.dataset.n; renderNotches(); }
      seek(Number(ts.dataset.t));
      return;
    }
    const done = t.closest("[data-done]");
    if (done) { toggleDone(Number(done.dataset.done)); return; }
    const spk = t.closest("[data-spk]");
    if (spk) { S.spk = spk.dataset.spk; $$("[data-spk]").forEach((b) => b.setAttribute("aria-pressed", String(b === spk))); paintTranscript(); return; }
    if (t.closest("[data-names]")) { openNames(); return; }
    if (t.closest("[data-tq-toggle]")) { S.tqOpen = !S.tqOpen; if (!S.tqOpen) S.tq = ""; buildRecordingView(); if (S.tqOpen) $("#tq").focus(); return; }
    if (t.closest("[data-rename]")) { const title = $("#title"); title.focus(); title.setSelectionRange(title.value.length, title.value.length); return; }
    if (t.closest("[data-ask]")) { askMeeting($("#ask-q").value.trim()); return; }
    const suggestion = t.closest("[data-ask-q]");
    if (suggestion) { $("#ask-q").value = suggestion.dataset.askQ; askMeeting(suggestion.dataset.askQ); return; }
    const chip = t.closest(".cite[data-cite]");
    if (chip) {
      const c = S.lastMeetCites[Number(chip.dataset.cite)];
      if (c && c.recording_id !== S.selected) select(c.recording_id, { ms: c.start_ms }); else if (c) seek(c.start_ms / 1000);
      return;
    }
    if (t.closest("[data-restart]")) { restartEngine(); return; }
    if (t.closest("[data-export]")) { exportNotes(); return; }
    const act = t.closest("[data-act]");
    if (act) { runAction(act.dataset.act); return; }
    const segRow = t.closest(".tl");
    if (segRow) { S.followHold = 0; seek(Number(segRow.dataset.t)); return; }
    const open = t.closest("[data-open]");
    if (open) { select(open.dataset.open, { ms: Number(open.dataset.ms) }); return; }
    const meeting = t.closest("[data-open-meeting]");
    if (meeting) { select(meeting.dataset.openMeeting); return; }
    const example = t.closest("[data-q]");
    if (example) { $("#q").value = example.dataset.q; if (S.view === "ask") runAsk(example.dataset.q); else runSearch(example.dataset.q); return; }
    const themeSet = t.closest("[data-theme-set]");
    if (themeSet) { chooseTheme(themeSet.dataset.themeSet); return; }
  });
  main.addEventListener("keydown", (e) => {
    if (e.target.id === "title" && e.key === "Enter") { e.preventDefault(); e.target.blur(); }
    if (e.target.id === "ask-q" && e.key === "Enter" && !e.isComposing) { e.preventDefault(); askMeeting(e.target.value.trim()); }
    /* the Ask box is a textarea: Enter sends the question, Shift+Enter starts a new line */
    if (e.target.id === "q" && e.target.tagName === "TEXTAREA" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $("#query-form").requestSubmit();
    }
    if (e.target.id === "q" && S.view === "search" && e.key === "Escape" && !S.trim) { e.preventDefault(); clearSearch(); }
  });
  main.addEventListener("focusout", (e) => { if (e.target.id === "title") rename(e.target); });
  /* a reader who scrolls the transcript by hand is not dragged back to the playing line for a while */
  const hold = (e) => { if (e.target.closest && e.target.closest("#tls")) S.followHold = Date.now() + 5000; };
  main.addEventListener("wheel", hold, { passive: true });
  main.addEventListener("touchmove", hold, { passive: true });
  main.addEventListener("submit", (e) => {
    if (e.target.id === "query-form") { e.preventDefault(); const q = $("#q").value.trim(); if (S.view === "ask") runAsk(q); else runSearch(q); }
  });
  main.addEventListener("input", (e) => {
    if (e.target.id === "trim-out") trimTyped(e.target);
    else if (e.target.id === "q" && S.view === "search") $("[data-q-clear]").hidden = !e.target.value;
    else if (e.target.id === "title") fitTitle(e.target);
    else if (e.target.id === "tq") { S.tq = e.target.value; paintTranscript(); }
  });
  /* Settings: a field or select that was left saves under its own key. */
  main.addEventListener("change", (e) => { if (S.view === "settings" && e.target.closest(".scard")) settingChanged(e.target); });
  $("#offline").addEventListener("click", (e) => {
    if (e.target.closest("#restart-engine")) restartEngine();
    else if (e.target.closest("#off-copy")) copyText($$("#off-log .ll").map((l) => l.textContent).join("\n"));
  });
}

/* Runs once, when the engine first answers. */
async function startApp(st) {
  const [settings] = await S.boot;   // started by tick(); a dead engine is reported by the poll
  if (settings) {
    S.settings = settings;
    setChan("mic", settings.recorder.record_mic);
    setChan("system", settings.recorder.record_system);
    paintDevices();
  }
  const hash = S.startHash || "";
  const m = hash.match(/^#\/r\/(.+)$/);
  const view = Object.keys(VIEW_HASH).find((v) => VIEW_HASH[v] === hash);
  const found = hash.match(/^#\/search\/(.+)$/);   // a search link: #/search/<words>
  if (m && S.recordings.some((r) => r.id === decodeURIComponent(m[1]))) await select(decodeURIComponent(m[1]));
  else if (found) { showSearch(); $("#q").value = decodeURIComponent(found[1]); await runSearch($("#q").value); }
  else if (view) await go(view);
  else await go("library");
  /* Dev only, with ?data=: &open=palette opens the command palette and &ask=answer asks one question on the fixtures, so a render, which
     cannot press keys, can capture those two states. */
  if (DEV_DATA) {
    const dev = new URLSearchParams(location.search);
    if (dev.get("ask") === "answer") { await go("ask"); await runAsk("When do we migrate the API, and who owns the rollback?"); }
    if (dev.get("open") === "palette") openPalette();
  }
  document.documentElement.dataset.ready = "1";   // the opening view is drawn: tests and renders wait on this, not on a timer
}

function init() {
  /* a saved choice wins; with none, the page follows the system (style.css) */
  let theme = null;
  theme = readStored("afterhear-theme");
  const forced = new URLSearchParams(location.search).get("theme");   // ?theme=dark|light, for screenshots; never saved
  if (forced === "dark" || forced === "light") setTheme(forced, false);
  else if (theme === "dark" || theme === "light") setTheme(theme, false);
  else paintThemeButton();
  const asks = stored("afterhear-asks"), recent = stored("afterhear-recent");
  S.asks = Array.isArray(asks) ? asks.filter((a) => a && a.q).slice(0, 6) : [];
  S.recent = Array.isArray(recent) ? recent.filter((w) => typeof w === "string").slice(0, 5) : [];
  buildRecorder();
  wire();
  S.startHash = location.hash;   // setView() rewrites the hash
  showLibraryEmpty();
  tick();
}

init();
