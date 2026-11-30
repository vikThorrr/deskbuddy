'use strict';
// Deskbuddy: an always-on, landscape, full-screen desk display for an old Pixel.
// Plain browser JS, no build step. Data comes straight from keyless, CORS-open APIs:
// arrivelah (LTA bus arrivals), busrouter (the stop list) and Open-Meteo (weather).
// The dashboard is drawn on a fixed 1920×1080 stage (the size the mockups use) and
// scaled to fit the screen, so it always runs sideways and fills a 16:9 display.

const VERSION = '0.3.0';
const SETTINGS_KEY = 'deskbuddy.settings'; // never rename: the phone would lose its setup
const DEFAULTS = {
  stop: '', stopName: '', stopRoad: '', lat: null, lng: null,
  services: [], // pinned service numbers; empty shows every service at the stop
  walk: 4, // minutes from your desk to the stop
  buffer: 1, // extra minutes of margin
  commuteDays: 'weekdays', commuteStart: '07:30', commuteEnd: '09:30',
  nightStart: '23:30', nightEnd: '06:00',
  h12: true,
  rotate: true, // switch between the clock and bus pages on its own
};
const STAGE_W = 1920, STAGE_H = 1080;
const PAGES = ['clock', 'bus'];
const DWELL = { clock: 40000, bus: 20000 }; // how long each page stays up while rotating
const MANUAL_HOLD = 2 * 60000; // after you switch page yourself, rotation waits this long
const SG_CENTER = { lat: 1.3521, lng: 103.8198 };
const BUS_URL = 'https://arrivelah2.busrouter.sg/?id=';
const STOPS_URL = 'https://data.busrouter.sg/v1/stops.min.json';
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast';
const TRIP_MINUTES = 45;
const LOAD = { SEA: 'seats', SDA: 'standing', LSD: 'crowded' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SCRIPT_V = document.currentScript ? new URL(document.currentScript.src).searchParams.get('v') : null;
const BOOTED = Date.now();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// Motion tokens, shared with style.css (ui-ux-pro-max: one rhythm, spring in, quicker out).
const EASE_OUT = 'cubic-bezier(.22,1,.36,1)';
const EASE_IN = 'cubic-bezier(.4,0,1,1)';
const SPRING = 'cubic-bezier(.34,1.56,.64,1)';
const T_ENTER = 480, T_EXIT = 320;
const motionOK = () => !reducedMotion.matches && typeof Element.prototype.animate === 'function';

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const norm = (s) => String(s).trim().toUpperCase();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- settings ---------- */

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; } catch { /* corrupt or blocked: start fresh */ }
  const s = { ...DEFAULTS, ...saved };
  if (!Array.isArray(s.services)) s.services = [];
  if (typeof s.rotate !== 'boolean') s.rotate = true;
  return s;
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(S)); } catch { /* storage blocked: keep running from memory */ }
}
let S = loadSettings();

function intIn(v, min, max) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

// Set up from another device: open …/?stop=83139&walk=4&svc=15,150 once on the phone.
function applyUrlParams() {
  const p = new URLSearchParams(location.search);
  if (![...p.keys()].length) return;
  const stop = p.get('stop');
  if (stop && /^\d{5}$/.test(stop) && stop !== S.stop) {
    Object.assign(S, { stop, stopName: '', stopRoad: '', lat: null, lng: null, services: [] });
  }
  const walk = intIn(p.get('walk'), 0, 30);
  if (walk !== null) S.walk = walk;
  if (p.has('svc')) S.services = p.get('svc').split(',').map((x) => x.trim()).filter(Boolean);
  saveSettings();
  history.replaceState(null, '', location.pathname);
}

/* ---------- time ---------- */

function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s || '');
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
}
function inWindow(mins, start, end) {
  if (start === null || end === null || start === end) return false;
  return start < end ? mins >= start && mins < end : mins >= start || mins < end;
}
const minutesOf = (d) => d.getHours() * 60 + d.getMinutes();
function clockParts(d) {
  const h = d.getHours(), m = pad(d.getMinutes());
  if (!S.h12) return { hm: `${pad(h)}:${m}`, ap: '' };
  return { hm: `${h % 12 || 12}:${m}`, ap: h < 12 ? 'am' : 'pm' };
}
function fmtTime(ms) {
  const c = clockParts(new Date(ms));
  return c.ap ? `${c.hm} ${c.ap}` : c.hm;
}
function fmtHM(hm) {
  const v = parseHM(hm);
  if (v === null) return hm;
  const d = new Date();
  d.setHours(Math.floor(v / 60), v % 60, 0, 0);
  return fmtTime(d.getTime());
}
function fmtHour(ms) {
  const h = new Date(ms).getHours();
  return S.h12 ? `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}` : `${pad(h)}:00`;
}

function isNight(now) { return inWindow(minutesOf(now), parseHM(S.nightStart), parseHM(S.nightEnd)); }
function inCommute(now) {
  if (S.commuteDays === 'off') return false;
  if (S.commuteDays === 'weekdays' && (now.getDay() === 0 || now.getDay() === 6)) return false;
  return inWindow(minutesOf(now), parseHM(S.commuteStart), parseHM(S.commuteEnd));
}
let tripUntil = 0; // "heading out" mode, switched on by tapping the countdown card
let peekUntil = 0; // tapping the night screen shows the dashboard for a few minutes
const leaveMode = (now) => now.getTime() < tripUntil || inCommute(now);
const nightNow = (now) => isNight(now) && now.getTime() >= peekUntil;

/* ---------- motion helpers ---------- */

// Swap text with a little springy pop (numbers that change: clock minutes, the countdown).
function tickText(el, text) {
  if (el.textContent === text) return;
  el.textContent = text;
  if (motionOK()) el.animate([{ transform: 'translateY(14%) scale(.96)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 420, easing: SPRING });
}

/* ---------- buddy: the pixel mascot from the mockups ---------- */

const BUDDY_SVG = '<svg class="bd-svg" viewBox="0 0 10 7" shape-rendering="crispEdges" aria-hidden="true">'
  + '<g class="bd-body"><rect x="1" y="0" width="8" height="5"/><rect x="0" y="2" width="10" height="2"/>'
  + '<g class="bd-eyes"><rect class="bd-eye" x="3" y="2" width="1" height="1"/><rect class="bd-eye" x="6" y="2" width="1" height="1"/></g></g>'
  + '<g class="bd-legs-a"><rect x="1" y="5" width="1" height="2"/><rect x="6" y="5" width="1" height="2"/></g>'
  + '<g class="bd-legs-b"><rect x="3" y="5" width="1" height="2"/><rect x="8" y="5" width="1" height="2"/></g></svg>';
const UMBRELLA_SVG = '<svg viewBox="0 0 12 8" shape-rendering="crispEdges" aria-hidden="true">'
  + '<g fill="#0A84FF"><rect x="3" y="0" width="6" height="1"/><rect x="1" y="1" width="10" height="1"/><rect x="0" y="2" width="12" height="1"/>'
  + '<rect x="0" y="3" width="2" height="1"/><rect x="5" y="3" width="2" height="1"/><rect x="10" y="3" width="2" height="1"/></g>'
  + '<g fill="#C4C4C4"><rect x="6" y="3" width="1" height="4"/><rect x="5" y="7" width="1" height="1"/></g></svg>';

// Moods: idle, happy (hops now and then), excited (bouncing), run, rain (umbrella), sleep (zzz).
const buddies = {};
function addBuddy(name, container, { mood = 'idle', page: home = null, wander = false, walking = false } = {}) {
  container.insertAdjacentHTML('beforeend', `<div class="buddy${walking ? ' walking' : ''}" data-mood="${mood}">`
    + '<div class="bd-say"></div>'
    + `<div class="bd-umbrella">${UMBRELLA_SVG}</div>`
    + `<div class="bd-hop"><div class="bd-breath"><div class="bd-flip">${BUDDY_SVG}</div></div></div>`
    + '<span class="bd-z">z</span><span class="bd-z">z</span><span class="bd-z">z</span></div>');
  buddies[name] = {
    el: container.lastElementChild, container, mood, home, wander, x: 0,
    walkTimer: 0, sayTimer: 0, nextMove: Date.now() + 4000 + Math.random() * 6000,
  };
}
function setMood(name, mood) {
  const b = buddies[name];
  if (!b || b.mood === mood) return false;
  b.mood = mood;
  b.el.dataset.mood = mood;
  return true;
}
function say(name, text, ms = 3200) {
  const b = buddies[name];
  if (!b) return;
  const bubble = b.el.querySelector('.bd-say');
  bubble.textContent = text;
  bubble.classList.add('on');
  clearTimeout(b.sayTimer);
  b.sayTimer = setTimeout(() => bubble.classList.remove('on'), ms);
}
function hopOnce(name) {
  const b = buddies[name];
  if (!b || !motionOK()) return;
  b.el.querySelector('.bd-hop').animate([
    { transform: 'none' }, { transform: 'translateY(0) scale(1.08,.9)', offset: 0.12 },
    { transform: 'translateY(-64px) scale(.95,1.06)', offset: 0.45 }, { transform: 'translateY(0) scale(1.06,.92)', offset: 0.82 },
    { transform: 'none' }], { duration: 650, easing: 'ease-out' });
}
// Stand the clock buddy exactly on the top edge of the digits, whatever font the device has
// (Roboto on the Pixel, SF on a Mac): baseline minus the digits' real ink height.
function perchOnDigits() {
  const el = $('sb-time');
  const cs = getComputedStyle(el);
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const m = ctx.measureText('0123456789');
  if (!m.fontBoundingBoxAscent || !m.actualBoundingBoxAscent) return; // keep the CSS fallback
  const lineH = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize);
  const baseline = (lineH - (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent)) / 2 + m.fontBoundingBoxAscent;
  $('perch-clock').style.top = `${Math.round(baseline - m.actualBoundingBoxAscent)}px`;
}

function placeBuddy(b, x, walk) {
  const max = Math.max(0, b.container.clientWidth - b.el.offsetWidth);
  x = Math.round(Math.max(0, Math.min(max, x)));
  const dist = Math.abs(x - b.x);
  if (walk && dist < 24) return;
  const secs = walk && motionOK() ? dist / 150 : 0;
  if (walk) b.el.classList.toggle('left', x < b.x);
  b.el.classList.toggle('walking', secs > 0);
  b.el.style.transitionDuration = `${secs}s`;
  b.el.style.transform = `translateX(${x}px)`;
  b.x = x;
  clearTimeout(b.walkTimer);
  if (secs) b.walkTimer = setTimeout(() => b.el.classList.remove('walking'), secs * 1000);
}
// Every so often a visible buddy strolls somewhere new (also keeps OLED pixels changing).
function wanderBuddies(nowMs) {
  if (!motionOK() || nightOn) return;
  for (const b of Object.values(buddies)) {
    if (!b.wander || b.home !== page || nowMs < b.nextMove) continue;
    b.nextMove = nowMs + 7000 + Math.random() * 9000;
    if (b.mood === 'run' || b.mood === 'excited') continue;
    if (Math.random() < 0.25) { hopOnce(b === buddies.clock ? 'clock' : 'card'); continue; }
    placeBuddy(b, Math.random() * b.container.clientWidth, true);
  }
}

/* ---------- network ---------- */

async function fetchJSON(url, { ms = 10000, cache = 'no-store' } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { cache, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

let stopsPromise = null;
function loadStops() {
  if (!stopsPromise) {
    stopsPromise = fetchJSON(STOPS_URL, { ms: 20000, cache: 'default' })
      .then((j) => Object.entries(j).map(([code, v]) => ({ code, lng: v[0], lat: v[1], name: String(v[2] || ''), road: String(v[3] || '') })))
      .catch((e) => { stopsPromise = null; throw e; });
  }
  return stopsPromise;
}

// A stop set by URL only has its code; fill in its name and position (used for weather).
async function resolveStopDetails() {
  if (!S.stop || (S.stopName && S.lat != null)) return;
  try {
    const st = (await loadStops()).find((s) => s.code === S.stop);
    if (!st) return;
    Object.assign(S, { stopName: st.name, stopRoad: st.road, lat: st.lat, lng: st.lng });
    saveSettings();
    wxLastTry = 0;
    invalidate();
  } catch { /* cosmetic: try again next start */ }
}

/* ---------- bus ---------- */

let bus = { services: [], fetchedAt: 0, error: '' };
let busBusy = false, busLastTry = 0, injectedUntil = 0;
let currentPlan = null, dismissed = null;

function normalizeServices(list) {
  return (Array.isArray(list) ? list : []).map((s) => {
    const seen = new Set(), arrivals = [];
    for (const k of ['next', 'subsequent', 'next2', 'next3']) {
      const a = s && s[k];
      const t = a ? Date.parse(a.time) : NaN;
      if (!Number.isFinite(t) || seen.has(t)) continue;
      seen.add(t);
      arrivals.push({ t, load: a.load || '', live: a.monitored !== 0 });
    }
    arrivals.sort((x, y) => x.t - y.t);
    return { no: s && s.no != null ? String(s.no) : '', arrivals };
  }).filter((s) => s.no);
}

async function fetchBus() {
  const stop = S.stop;
  if (!stop) return;
  try {
    const j = await fetchJSON(BUS_URL + encodeURIComponent(stop));
    if (stop !== S.stop || Date.now() < injectedUntil) return; // stop changed mid-flight, or test data is in use
    bus = { services: normalizeServices(j && j.services), fetchedAt: Date.now(), error: '' };
  } catch (e) {
    bus.error = e && e.name === 'AbortError' ? 'timeout' : 'offline';
  }
  renderStatus();
  renderBus(new Date());
}

function maybeFetchBus(now) {
  const ms = now.getTime();
  const every = !S.stop || nightNow(now) ? 0 : leaveMode(now) ? 20000 : 60000;
  if (!every || busBusy || document.hidden || ms - busLastTry < every) return;
  busLastTry = ms;
  busBusy = true;
  fetchBus().finally(() => { busBusy = false; });
}

function shownServices() {
  const pins = S.services || [];
  if (!pins.length) return bus.services;
  return pins.map((p) => bus.services.find((s) => norm(s.no) === norm(p)) || { no: p, arrivals: [] });
}

// Every arrival still to come at the stop, soonest first.
function upcoming(nowMs) {
  const list = [];
  for (const s of shownServices()) for (const a of s.arrivals) if (a.t - nowMs > -30000) list.push({ no: s.no, ...a });
  return list.sort((x, y) => x.t - y.t);
}

// The earliest bus you can still make, and how long until you have to leave for it.
function plan(nowMs) {
  let best = null;
  for (const it of upcoming(nowMs)) {
    const eta = (it.t - nowMs) / 60000;
    if (eta < S.walk - 0.25) continue; // it'll be gone before you get there
    best = { ...it, eta };
    break;
  }
  if (!best) return null;
  const leave = best.eta - S.walk - S.buffer;
  return { ...best, leave, state: leave > 5 ? 'calm' : leave > 1.5 ? 'ready' : 'go' };
}

const etaMin = (t, nowMs) => Math.floor((t - nowMs) / 60000);
function thenMin(item, nowMs) {
  const s = shownServices().find((x) => x.no === item.no);
  const n = s && s.arrivals.find((a) => a.t > item.t + 30000);
  return n ? Math.max(1, etaMin(n.t, nowMs)) : null;
}
function nextAfter(p) {
  let n = null;
  for (const s of shownServices()) {
    for (const a of s.arrivals) if (a.t > p.t + 30000 && (!n || a.t < n.t)) n = { no: s.no, t: a.t };
  }
  return n;
}

let lastBusKey = '', lastLine = '', prevRowKeys = new Set();
function invalidate() { lastBusKey = ''; lastLine = ''; lastMinute = ''; }

function renderBus(now) {
  const nowMs = now.getTime();
  const lm = leaveMode(now);
  const age = nowMs - bus.fetchedAt;
  const fresh = bus.fetchedAt > 0 && age < 10 * 60000;
  const p = S.stop && lm && fresh ? plan(nowMs) : null;
  currentPlan = p;
  const list = S.stop && fresh ? upcoming(nowMs) : [];
  const first = list[0] || null;
  const where = S.stopRoad || S.stopName || 'your stop';
  const walkMeta = S.walk ? `${S.walk} min walk · ${where}` : where;
  const modeNote = nowMs < tripUntil ? `Trip mode · ${Math.ceil((tripUntil - nowMs) / 60000)} min left · tap to stop`
    : inCommute(now) ? `Commute alerts until ${fmtHM(S.commuteEnd)}` : 'Tap to plan a trip';

  let cls, label = '', big = '', svc = '', meta = '', hint = '', shown = null;
  if (!S.stop) {
    cls = 'empty'; label = 'Get started'; big = 'Set up';
    meta = 'Tap here to pick your bus stop'; hint = 'Or press and hold anywhere';
  } else if (!fresh) {
    cls = lm ? 'calm' : 'quiet'; label = lm ? 'Leave in' : 'Next bus'; big = '–';
    meta = bus.error ? 'Can’t reach bus data, retrying' : 'Loading arrivals…';
  } else if (lm) {
    cls = p ? p.state : 'calm';
    if (p) {
      shown = p;
      const m = etaMin(p.t, nowMs), then = thenMin(p, nowMs);
      if (p.state === 'go') { label = 'Leave'; big = 'Now'; }
      else if (p.leave >= 60) { label = 'Leave at'; big = fmtTime(nowMs + p.leave * 60000); }
      else { label = 'Leave in'; big = `${Math.floor(p.leave)} min`; }
      svc = `<span class="no">${esc(p.no)}</span><span>${m <= 0 ? 'arriving now' : `arrives in <b>${m} min</b>`}${then ? ` · then ${then}` : ''}</span>`;
      meta = walkMeta + (p.live ? '' : ' · timetable time, not live');
    } else {
      label = 'Leave in'; big = '–'; meta = 'No bus you can make right now';
    }
    hint = modeNote;
  } else {
    cls = 'quiet'; label = 'Next bus';
    if (first) {
      shown = first;
      const m = etaMin(first.t, nowMs), then = thenMin(first, nowMs), load = LOAD[first.load];
      big = `${first.live ? '' : '~'}${m <= 0 ? 'Arr' : `${m} min`}`;
      svc = `<span class="no">${esc(first.no)}</span><span>${[load, then ? `then ${then} min` : ''].filter(Boolean).join(' · ')}</span>`;
      meta = walkMeta;
    } else {
      big = '–'; meta = 'No buses running right now';
    }
    hint = modeNote;
  }

  let rows = '';
  if (!S.stop) rows = '<div class="side-note">Your next buses will show here.</div>';
  else if (fresh) {
    const rest = list.filter((it) => !(shown && it.no === shown.no && it.t === shown.t)).slice(0, 4);
    const nth = {};
    rows = rest.map((it) => {
      const m = etaMin(it.t, nowMs);
      const missed = lm && (it.t - nowMs) / 60000 < S.walk - 0.25;
      const load = LOAD[it.load];
      nth[it.no] = (nth[it.no] || 0) + 1;
      return `<div class="card row${missed ? ' missed' : ''}" data-k="${esc(it.no)}:${nth[it.no]}"><span class="no">${esc(it.no)}</span>`
        + `<span class="nm">${m <= 0 ? 'arriving' : `in ${it.live ? '' : '~'}${m} min`}</span>`
        + `${load ? `<span class="pill ${load}">${load}</span>` : ''}</div>`;
    }).join('');
    const off = (S.services || []).filter((no) => !list.some((it) => norm(it.no) === norm(no)));
    rows += off.slice(0, Math.max(0, 4 - rest.length))
      .map((no) => `<div class="card row off" data-k="${esc(no)}:off"><span class="no">${esc(no)}</span><span class="nm">not running now</span></div>`).join('');
    if (!rows) rows = '<div class="side-note">No other buses due.</div>';
  }

  const key = [cls, S.stop, S.stopName, label, big, svc, meta, hint, rows].join('\u0001');
  if (key !== lastBusKey) {
    lastBusKey = key;
    $('bus-main').className = `card main ${cls}`;
    $('bus-title').textContent = S.stop ? `Bus · ${S.stopName || `Stop ${S.stop}`}` : 'Bus';
    $('main-label').textContent = label;
    tickText($('main-big'), big);
    $('main-big').classList.toggle('long', big.length > 6);
    $('main-svc').innerHTML = svc;
    $('main-meta').textContent = meta;
    $('main-hint').textContent = hint;
    $('side-rows').innerHTML = rows;
    enterRows(false);
  }

  // The card buddy reacts to the countdown.
  const mood = !p ? 'idle' : p.state === 'calm' ? 'happy' : p.state === 'ready' ? 'excited' : 'run';
  if (setMood('card', mood)) {
    if (mood === 'excited') say('card', 'Get ready!');
    else if (mood === 'run') say('card', 'Go go go!');
  }

  renderClockLine(nowMs, fresh ? first : null);

  if (p && p.state === 'go' && !isDismissed(p) && $('settings').hidden) showTakeover(p, nowMs);
  else hideTakeover();
}

// New rows slide in one after another; with all=true, every row does (when the bus page arrives).
function enterRows(all) {
  const els = [...$('side-rows').children];
  if (motionOK() && page === 'bus') {
    let i = 0;
    for (const r of els) {
      if (!all && (!r.dataset.k || prevRowKeys.has(r.dataset.k))) continue;
      r.animate([{ opacity: 0, transform: 'translateX(32px)' }, { opacity: 1, transform: 'none' }],
        { duration: 380, delay: (all ? 140 : 0) + i++ * 45, easing: EASE_OUT, fill: 'backwards' });
    }
  }
  prevRowKeys = new Set(els.map((r) => r.dataset.k).filter(Boolean));
}

// The one line under the StandBy clock: next bus, weather, rain warning. The clock buddy
// holds an umbrella when rain is coming, and now and then calls out the next bus.
let nextChat = Date.now() + 90000;
function renderClockLine(nowMs, first) {
  const parts = [];
  if (!S.stop) parts.push('Press and hold anywhere to set up your bus stop');
  else if (first) {
    const m = etaMin(first.t, nowMs);
    parts.push(`Bus ${esc(first.no)} ${m <= 0 ? 'arriving' : `in ${m} min`}`);
  }
  let rain = false;
  if (wx && wx.current) {
    parts.push(`${Math.round(wx.current.temperature_2m)}° ${wxText(wx.current.weather_code).toLowerCase()}`);
    const r = rainOutlook(new Date(nowMs));
    rain = r.rain;
    if (r.rain) parts.push(`<span class="rain">${esc(r.short)}</span>`);
  }
  const html = parts.join(' · ');
  if (html !== lastLine) { lastLine = html; $('sb-line').innerHTML = html; }

  if (setMood('clock', rain ? 'rain' : 'happy') && rain) say('clock', 'Umbrella today!');
  if (first && page === 'clock' && nowMs > nextChat) {
    nextChat = nowMs + 4 * 60000;
    const m = etaMin(first.t, nowMs);
    say('clock', m <= 0 ? `Bus ${first.no} is here!` : `Bus ${first.no} in ${m} min!`);
  }
}

function isDismissed(p) {
  return !!dismissed && dismissed.no === p.no && Math.abs(dismissed.t - p.t) < 3 * 60000;
}
function showTakeover(p, nowMs) {
  const m = etaMin(p.t, nowMs);
  const load = LOAD[p.load];
  const n = nextAfter(p);
  const where = S.stopName || 'your stop';
  $('to-walk').textContent = S.walk ? `${S.walk} min walk to ${where}` : where;
  $('to-detail').textContent = `Bus ${p.no} ${m <= 0 ? 'is arriving' : `in ${m} min`}${load ? ` · ${load}` : ''}`;
  $('to-next').textContent = n ? `Miss it? Next is ${n.no} in ${Math.max(1, etaMin(n.t, nowMs))} min` : '';
  $('takeover').hidden = false;
}
function hideTakeover() { $('takeover').hidden = true; }

function onMainTap() {
  if (!S.stop) { openSettings(); return; }
  const now = new Date();
  if (now.getTime() < tripUntil) { tripUntil = 0; say('card', 'Okay, never mind!'); }
  else if (!inCommute(now)) { tripUntil = now.getTime() + TRIP_MINUTES * 60000; hopOnce('card'); say('card', 'Trip time!'); }
  busLastTry = 0; // refresh right away
  invalidate();
  tick();
}

/* ---------- weather ---------- */

let wx = null, wxBusy = false, wxLastTry = 0;

async function fetchWeather() {
  const lat = S.lat ?? SG_CENTER.lat, lng = S.lng ?? SG_CENTER.lng;
  const url = `${WEATHER_URL}?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code,is_day`
    + '&hourly=precipitation_probability&forecast_days=2&timezone=auto';
  try {
    const j = await fetchJSON(url);
    if (j && j.current) wx = j;
  } catch { /* keep showing the last forecast */ }
  renderWeather(new Date());
}

function maybeFetchWeather(now) {
  const ms = now.getTime();
  if (wxBusy || document.hidden || ms - wxLastTry < 15 * 60000) return;
  wxLastTry = ms;
  wxBusy = true;
  fetchWeather().finally(() => { wxBusy = false; });
}

function wxText(code) {
  if (code === 0) return 'Clear';
  if (code === 1) return 'Mostly clear';
  if (code === 2) return 'Partly cloudy';
  if (code === 3) return 'Cloudy';
  if (code <= 48) return 'Fog';
  if (code <= 57) return 'Drizzle';
  if (code <= 67) return 'Rain';
  if (code <= 77) return 'Snow';
  if (code <= 82) return 'Showers';
  if (code <= 86) return 'Snow showers';
  return 'Thunderstorm';
}

const ICONS = {
  sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 1.5V4M12 20v2.5M1.5 12H4M20 12h2.5M4.6 4.6l1.8 1.8M17.6 17.6l1.8 1.8M4.6 19.4l1.8-1.8M17.6 6.4l1.8-1.8"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  cloud: '<path d="M18 10h-1.3A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
  rain: '<path d="M20 16.6A5 5 0 0 0 18 7h-1.3A8 8 0 1 0 4 15.3"/><path d="M8 13v8M12 15v8M16 13v8"/>',
  storm: '<path d="M19 16.9A5 5 0 0 0 18 7h-1.3a8 8 0 1 0-11.6 9"/><path d="M13 11l-4 6h6l-4 6"/>',
  fog: '<path d="M3 8h18M5 12h14M3 16h18M7 20h10"/>',
};
function wxIcon(code, isDay) {
  const kind = code <= 1 ? (isDay ? 'sun' : 'moon') : code <= 3 ? 'cloud' : code <= 48 ? 'fog' : code >= 95 ? 'storm' : 'rain';
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[kind]}</svg>`;
}

function rainOutlook(now) {
  if (wx.current.weather_code >= 51) return { text: 'raining now, take an umbrella', short: 'raining now', rain: true };
  const h = wx.hourly;
  if (!h || !Array.isArray(h.time)) return { text: '', short: '', rain: false };
  const nowMs = now.getTime();
  for (let i = 0; i < h.time.length; i++) {
    const t = Date.parse(h.time[i]); // local time, same zone as the phone
    if (t + 3600000 <= nowMs) continue; // that hour is over
    if (t > nowMs + 12 * 3600000) break;
    if ((h.precipitation_probability[i] ?? 0) >= 50) {
      const when = t <= nowMs ? 'this hour' : `from ${fmtHour(t)}`;
      return { text: `rain likely ${when}, take an umbrella`, short: `rain likely ${when}`, rain: true };
    }
  }
  return { text: 'dry for the next 12 hours', short: '', rain: false };
}

function renderWeather(now) {
  if (!wx || !wx.current) { $('wx-row').hidden = true; return; }
  const c = wx.current, r = rainOutlook(now);
  $('wx-icon').innerHTML = wxIcon(c.weather_code, c.is_day);
  $('wx-text').textContent = `${Math.round(c.temperature_2m)}° ${wxText(c.weather_code).toLowerCase()} · ${r.text}`;
  $('wx-row').classList.toggle('rain', r.rain);
  $('wx-row').hidden = false;
}

/* ---------- stage, pages and gestures ---------- */

function fitStage() {
  // +1px so rounding never leaves a hairline gap at the screen edge.
  const k = Math.min((innerWidth + 1) / STAGE_W, (innerHeight + 1) / STAGE_H);
  document.documentElement.style.setProperty('--k', String(k));
}

// Pages slide in the direction you'd expect: forward = from the right.
let page = 'clock', pageSince = Date.now(), manualUntil = 0;
function showPage(p, dir = 1) {
  if (p === page) return;
  const from = $(`page-${page}`), to = $(`page-${p}`);
  page = p;
  pageSince = Date.now();
  for (const name of PAGES) {
    const el = $(`page-${name}`);
    el.classList.toggle('on', name === p);
    el.setAttribute('aria-hidden', String(name !== p));
  }
  [...$('dots').children].forEach((d, i) => d.classList.toggle('on', PAGES[i] === p));
  if (motionOK()) {
    to.animate([{ opacity: 0, transform: `translateX(${70 * dir}px) scale(.985)` }, { opacity: 1, transform: 'none' }], { duration: T_ENTER, easing: EASE_OUT });
    from.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${-70 * dir}px) scale(.985)` }], { duration: T_EXIT, easing: EASE_IN });
  }
  if (p === 'bus') enterRows(true);
}
function choosePage(now) {
  if (S.stop && leaveMode(now)) return 'bus'; // commute or trip: keep the countdown up
  const ms = now.getTime();
  if (ms < manualUntil || !S.rotate || reducedMotion.matches) return page;
  return ms - pageSince >= DWELL[page] ? PAGES[(PAGES.indexOf(page) + 1) % PAGES.length] : page;
}
function stepPage(dir) {
  manualUntil = Date.now() + MANUAL_HOLD;
  showPage(PAGES[(PAGES.indexOf(page) + dir + PAGES.length) % PAGES.length], dir);
}

const isFullscreen = () => !!document.fullscreenElement || matchMedia('(display-mode: fullscreen)').matches;
// Full screen needs a tap, so the first touch does it (hiding Android's status and nav bars)
// and locks landscape. Installed from the home screen, the manifest already opens it that way.
function enterFullscreen() {
  if (isFullscreen() || !document.documentElement.requestFullscreen) return false;
  document.documentElement.requestFullscreen({ navigationUI: 'hide' })
    .then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape'))
    .catch(() => {});
  return true;
}

// Press and hold anywhere opens setup; swipe sideways switches page.
let press = null, pressTimer = 0, suppressUntil = 0, longPressed = false;
function onPointerDown(e) {
  if (e.pointerType === 'touch' && enterFullscreen()) suppressUntil = Date.now() + 600; // this tap only goes full screen
  if (!wakeLock) keepAwake();
  press = { x: e.clientX, y: e.clientY };
  longPressed = false;
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => { press = null; longPressed = true; openSettings(); }, 700);
}
function onPointerMove(e) {
  if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 12) clearTimeout(pressTimer);
}
// Listened for on the whole document: after a long press the finger lifts over the setup sheet.
function onPointerUp(e) {
  clearTimeout(pressTimer);
  if (longPressed) { longPressed = false; suppressUntil = Date.now() + 400; return; } // swallow the release's click only
  if (!press) return;
  const dx = e.clientX - press.x, dy = e.clientY - press.y;
  press = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy) && !nightOn) {
    suppressUntil = Date.now() + 400;
    stepPage(dx < 0 ? 1 : -1);
  }
}
function onPointerCancel() { clearTimeout(pressTimer); press = null; longPressed = false; }

/* ---------- screen care: burn-in, night, wake lock ---------- */

// Nudge everything a few pixels every minute so no pixel shows the same thing for months.
const SHIFTS = [[0, 0], [10, 4], [-6, 10], [12, -6], [-10, -4], [4, 12], [-12, 2], [6, -10], [0, -12], [-4, 6]];
let shiftIdx = 0;
function shiftLayout() {
  shiftIdx = (shiftIdx + 1) % SHIFTS.length;
  const [x, y] = SHIFTS[shiftIdx];
  document.documentElement.style.setProperty('--sx', `${x}px`);
  document.documentElement.style.setProperty('--sy', `${y}px`);
}

let nightOn = null;
function setNight(on) {
  if (on === nightOn) return;
  nightOn = on;
  document.body.classList.toggle('is-night', on);
  $('night').hidden = !on;
  if (on) { hideTakeover(); driftNight(); }
}
function driftNight() {
  const el = $('night-group');
  const w = Math.max(0, STAGE_W - el.offsetWidth - 80);
  const h = Math.max(0, STAGE_H - el.offsetHeight - 80);
  el.style.transform = `translate(${Math.round(40 + Math.random() * w)}px, ${Math.round(40 + Math.random() * h)}px)`;
}

let wakeLock = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; renderStatus(); });
  } catch {
    wakeLock = null;
  }
  renderStatus();
}

// Status dot on the bus page (green fine, amber worth a look, red no data) and the
// same thing in words at the bottom of setup.
function renderStatus() {
  const age = Date.now() - bus.fetchedAt;
  const canLock = 'wakeLock' in navigator;
  let level = 'ok';
  if (S.stop && bus.error && (!bus.fetchedAt || age > 2 * 60000)) level = 'bad';
  else if (!wakeLock || (S.stop && bus.fetchedAt && age > 2 * 60000)) level = 'warn';
  const parts = [];
  if (bus.fetchedAt) parts.push(`bus data from ${fmtTime(bus.fetchedAt)}`);
  if (S.stop && bus.error) parts.push('bus data unreachable');
  parts.push(!canLock ? 'screen can sleep here: turn on Stay awake in Developer options' : wakeLock ? 'screen kept on' : 'screen may sleep');
  const text = parts.join(' · ');
  const dot = $('status-dot');
  dot.className = `dot ${level}`;
  dot.setAttribute('aria-label', `Status: ${text}`);
  $('f-status').textContent = `Status: ${text}`;
}

function renderClock(now) {
  const c = clockParts(now);
  tickText($('sb-time'), c.hm);
  $('sb-date').textContent = `${DAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}`;
  $('top-time').textContent = fmtTime(now.getTime());
  $('night-time').textContent = c.hm;
}

// A kiosk never gets reopened, so look for a new deploy (a new ?v= on app.js) and reload into it.
let lastVersionCheck = Date.now();
async function maybeCheckVersion() {
  if (!SCRIPT_V || Date.now() - lastVersionCheck < 10 * 60000) return;
  lastVersionCheck = Date.now();
  try {
    const r = await fetch(`./?vcheck=${Date.now()}`, { cache: 'no-store' });
    const m = /app\.js\?v=([\w.-]+)/.exec(await r.text());
    if (m && m[1] !== SCRIPT_V) location.reload();
  } catch { /* offline: try again later */ }
}

function registerSW() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ---------- setup sheet ---------- */

let draft = null, results = [], searchTimer = 0, chipsFor = '', locating = false;

function setErr(id, msg) { $(id).textContent = msg; }

function openSettings() {
  draft = JSON.parse(JSON.stringify(S));
  $('f-walk').value = draft.walk;
  $('f-buffer').value = draft.buffer;
  $('f-cd').value = draft.commuteDays;
  $('f-cs').value = draft.commuteStart;
  $('f-ce').value = draft.commuteEnd;
  $('f-ns').value = draft.nightStart;
  $('f-ne').value = draft.nightEnd;
  $('f-h12').value = draft.h12 ? '12' : '24';
  $('f-rotate').value = draft.rotate ? 'on' : 'off';
  $('f-q').value = '';
  renderResults([]);
  setErr('f-stop-err', '');
  setErr('f-err', '');
  $('f-version').textContent = `Deskbuddy ${VERSION}`;
  renderStatus();
  renderPicked();
  loadChips();
  hideTakeover();
  $('settings').hidden = false;
  $('settings').scrollTop = 0;
  loadStops().catch(() => {}); // warm up the search
}

function closeSettings() {
  $('settings').hidden = true;
  draft = null;
}

function renderPicked() {
  const el = $('f-picked');
  if (!draft.stop) { el.className = 'hint'; el.textContent = 'No stop picked yet.'; return; }
  el.className = 'picked';
  el.innerHTML = `<span class="r-name">${esc(draft.stopName || `Stop ${draft.stop}`)}</span>`
    + `<span class="r-meta">${draft.stopRoad ? `${esc(draft.stopRoad)} · ` : ''}${esc(draft.stop)}</span>`;
}

function renderResults(list, empty = '') {
  results = list;
  $('f-results').innerHTML = list.length
    ? list.map((s, i) => `<button type="button" class="result" data-i="${i}"><span class="r-name">${esc(s.name || `Stop ${s.code}`)}</span>`
      + `<span class="r-meta">${s.road ? `${esc(s.road)} · ` : ''}${esc(s.code)}${s.dist != null ? ` · ${fmtDist(s.dist)}` : ''}</span></button>`).join('')
    : empty ? `<p class="hint">${esc(empty)}</p>` : '';
}

function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 200);
}

async function runSearch() {
  if (!draft) return;
  const q = $('f-q').value.trim();
  setErr('f-stop-err', '');
  if (q.length < 2) { renderResults([]); return; }
  let stops;
  try {
    stops = await loadStops();
  } catch {
    if (/^\d{5}$/.test(q)) renderResults([{ code: q, name: '', road: '', lat: null, lng: null }]);
    else setErr('f-stop-err', 'Couldn’t load the stop list. Type the 5-digit code from the stop sign instead.');
    return;
  }
  if (!draft || q !== $('f-q').value.trim()) return; // closed, or still typing
  const ql = q.toLowerCase();
  const hits = /^\d+$/.test(q)
    ? stops.filter((s) => s.code.startsWith(q))
    : stops.filter((s) => s.name.toLowerCase().includes(ql) || s.road.toLowerCase().includes(ql));
  renderResults(hits.slice(0, 8), 'No stops match that. Try the road name or the stop code.');
}

function nearMe() {
  if (locating) return;
  setErr('f-stop-err', '');
  if (!('geolocation' in navigator)) { setErr('f-stop-err', 'This browser can’t share your location. Search by name instead.'); return; }
  locating = true;
  $('f-near').textContent = 'Locating…';
  const done = () => { locating = false; $('f-near').textContent = 'Near me'; };
  navigator.geolocation.getCurrentPosition(async (pos) => {
    done();
    try {
      const { latitude: lat, longitude: lng } = pos.coords;
      const stops = await loadStops();
      if (!draft) return;
      renderResults(stops.map((s) => ({ ...s, dist: metres(lat, lng, s.lat, s.lng) })).sort((a, b) => a.dist - b.dist).slice(0, 6));
    } catch {
      setErr('f-stop-err', 'Couldn’t load the stop list. Try again in a moment.');
    }
  }, (err) => {
    done();
    setErr('f-stop-err', err.code === 1 ? 'Location is blocked for this page. Search by name instead.' : 'Couldn’t get your location. Search by name instead.');
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
}

function metres(lat1, lng1, lat2, lng2) {
  const k = Math.PI / 180;
  const x = (lng2 - lng1) * k * Math.cos(((lat1 + lat2) / 2) * k);
  const y = (lat2 - lat1) * k;
  return Math.round(Math.hypot(x, y) * 6371000);
}
const fmtDist = (m) => (m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`);

function pickStop(st) {
  Object.assign(draft, { stop: st.code, stopName: st.name || '', stopRoad: st.road || '', lat: st.lat ?? null, lng: st.lng ?? null, services: [] });
  $('f-q').value = '';
  renderResults([]);
  renderPicked();
  loadChips();
}

async function loadChips() {
  const box = $('f-svcs');
  if (!draft.stop) { box.innerHTML = '<p class="hint">Pick a stop first.</p>'; return; }
  const stop = draft.stop;
  chipsFor = stop;
  box.innerHTML = '<p class="hint">Loading services…</p>';
  let nos = [];
  try { nos = normalizeServices((await fetchJSON(BUS_URL + encodeURIComponent(stop))).services).map((s) => s.no); } catch { /* show pins only */ }
  if (!draft || chipsFor !== stop) return;
  for (const p of draft.services) if (!nos.some((n) => norm(n) === norm(p))) nos.push(p); // keep pins that aren't running right now
  nos.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  box.innerHTML = nos.length
    ? nos.map((n) => {
      const on = draft.services.some((p) => norm(p) === norm(n));
      return `<button type="button" class="chip${on ? ' on' : ''}" data-no="${esc(n)}" aria-pressed="${on}">${esc(n)}</button>`;
    }).join('')
    : '<p class="hint">No buses are running at this stop right now, so there’s nothing to pick. Every service will be shown.</p>';
}

function toggleChip(e) {
  const chip = e.target.closest('.chip');
  if (!chip || !draft) return;
  const no = chip.dataset.no;
  const i = draft.services.findIndex((p) => norm(p) === norm(no));
  if (i >= 0) draft.services.splice(i, 1); else draft.services.push(no);
  chip.classList.toggle('on', i < 0);
  chip.setAttribute('aria-pressed', String(i < 0));
}

function onSave(e) {
  e.preventDefault();
  if (!draft) return;
  const walk = intIn($('f-walk').value, 0, 30);
  const buffer = intIn($('f-buffer').value, 0, 10);
  const times = ['f-cs', 'f-ce', 'f-ns', 'f-ne'].map((id) => $(id).value);
  if (walk === null) { setErr('f-err', 'Walk time must be a whole number of minutes, 0 to 30.'); return; }
  if (buffer === null) { setErr('f-err', 'Buffer must be a whole number of minutes, 0 to 10.'); return; }
  if (times.some((t) => parseHM(t) === null)) { setErr('f-err', 'Fill in all four times.'); return; }
  const stopChanged = draft.stop !== S.stop;
  S = {
    ...draft, walk, buffer,
    commuteDays: $('f-cd').value, commuteStart: times[0], commuteEnd: times[1],
    nightStart: times[2], nightEnd: times[3], h12: $('f-h12').value === '12',
    rotate: $('f-rotate').value === 'on',
  };
  saveSettings();
  closeSettings();
  if (stopChanged) { bus = { services: [], fetchedAt: 0, error: '' }; wxLastTry = 0; }
  busLastTry = 0;
  dismissed = null;
  invalidate();
  renderStatus();
  tick();
  say(page === 'bus' ? 'card' : 'clock', 'Saved!');
}

/* ---------- main loop ---------- */

let lastMinute = '';
function tick() {
  const now = new Date();
  const night = nightNow(now);
  setNight(night);
  const minute = `${now.getHours()}:${now.getMinutes()}`;
  if (minute !== lastMinute) {
    lastMinute = minute;
    renderClock(now);
    renderStatus();
    if (night) driftNight();
    else { shiftLayout(); renderWeather(now); }
    maybeCheckVersion();
    // A fresh start once a day, while you sleep.
    if (night && navigator.onLine && Date.now() - BOOTED > 20 * 3600000) location.reload();
  }
  if (!night) {
    const want = choosePage(now);
    if (want !== page) showPage(want, 1);
    renderBus(now);
    maybeFetchBus(now);
    maybeFetchWeather(now);
    wanderBuddies(now.getTime());
  }
}

function bindUI() {
  const vp = $('viewport');
  vp.addEventListener('pointerdown', onPointerDown);
  vp.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp, true);
  document.addEventListener('pointercancel', onPointerCancel, true);
  vp.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('click', (e) => {
    if (Date.now() < suppressUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  $('page-clock').addEventListener('click', () => stepPage(1));
  $('dots').addEventListener('click', () => stepPage(1));
  const card = $('bus-main');
  card.addEventListener('click', onMainTap);
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onMainTap(); } });
  $('takeover').addEventListener('click', () => {
    if (currentPlan) dismissed = { no: currentPlan.no, t: currentPlan.t };
    hideTakeover();
  });
  $('night').addEventListener('click', () => {
    peekUntil = Date.now() + 5 * 60000;
    busLastTry = 0;
    invalidate();
    tick();
  });

  $('set-close').addEventListener('click', closeSettings);
  $('set-form').addEventListener('submit', onSave);
  $('set-form').addEventListener('input', () => setErr('f-err', ''));
  $('f-q').addEventListener('input', onSearchInput);
  $('f-near').addEventListener('click', nearMe);
  $('f-results').addEventListener('click', (e) => {
    const b = e.target.closest('.result');
    if (b && draft) pickStop(results[+b.dataset.i]);
  });
  $('f-svcs').addEventListener('click', toggleChip);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settings').hidden) closeSettings();
    else if ($('settings').hidden && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) stepPage(e.key === 'ArrowRight' ? 1 : -1);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    keepAwake();
    busLastTry = 0;
    tick();
    say(page === 'bus' ? 'card' : 'clock', 'Hi again!');
  });
  addEventListener('resize', fitStage);
  document.addEventListener('fullscreenchange', fitStage);
}

// Handle for poking at it from the console, e.g. deskbuddy.inject(fixture), deskbuddy.trip(10), deskbuddy.page('bus').
window.deskbuddy = {
  get settings() { return S; },
  inject(json) {
    bus = { services: normalizeServices(json && json.services), fetchedAt: Date.now(), error: '' };
    injectedUntil = busLastTry = Date.now() + 10 * 60000; // keep live polls from overwriting it for a while
    invalidate();
    tick();
  },
  trip(min = TRIP_MINUTES) { tripUntil = Date.now() + min * 60000; invalidate(); tick(); },
  page(name) { if (PAGES.includes(name)) { manualUntil = Date.now() + MANUAL_HOLD; showPage(name, name === 'bus' ? 1 : -1); } },
  plan: () => plan(Date.now()),
  say,
  mood: setMood,
  // e.g. deskbuddy.weather({ weather_code: 61 }) to see the rain look
  weather(patch) { if (wx && wx.current && patch) Object.assign(wx.current, patch); invalidate(); renderWeather(new Date()); tick(); return wx && wx.current; },
};

fitStage();
applyUrlParams();
addBuddy('clock', $('perch-clock'), { mood: 'happy', page: 'clock', wander: true });
addBuddy('card', $('floor-card'), { mood: 'idle', page: 'bus', wander: true });
addBuddy('night', $('perch-night'), { mood: 'sleep' });
addBuddy('takeover', $('to-track'), { mood: 'run', walking: true });
bindUI();
renderStatus();
keepAwake();
registerSW();
resolveStopDetails();
tick();
setInterval(tick, 1000);
// Start each buddy somewhere random, then say hello.
perchOnDigits();
if (document.fonts && document.fonts.ready) document.fonts.ready.then(perchOnDigits);
requestAnimationFrame(() => {
  placeBuddy(buddies.clock, Math.random() * $('perch-clock').clientWidth, false);
  placeBuddy(buddies.card, Math.random() * $('floor-card').clientWidth, false);
  setTimeout(() => say(page === 'bus' ? 'card' : 'clock', 'Hi!'), 900);
});
