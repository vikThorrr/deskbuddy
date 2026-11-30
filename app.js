'use strict';
// Deskbuddy: an always-on, landscape, full-screen desk display for an old Pixel.
// Plain browser JS, no build step. Data comes straight from keyless, CORS-open APIs:
// arrivelah (LTA bus arrivals), busrouter (the stop list) and Open-Meteo (weather).
// The dashboard is drawn on a fixed 1920×1080 stage (the size the mockups use) and
// scaled to fit the screen, so it always runs sideways and fills a 16:9 display.

const VERSION = '0.7.0';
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
  homeStops: [], // more stops around home to watch: [{ code, name, road, walk }]
  trips: [], // destinations: [{ name, to: [stop codes there], near }]
  stocks: [], // tickers for the stocks page
  finnhubKey: '', // the user's own free Finnhub key; lives only in this device's storage
  sleepIdle: true, // OLED care: after a quiet minute the screen goes black (and the phone may switch it off)
  wakeOn: 'tap', // in the app, what wakes the sleeping screen: 'tap' or 'bump' (the table), or 'shake' (the phone)
  autoUpdate: true, // look for updates by itself: the dashboard reloads into new releases, the app offers its own
};
const STAGE_W = 1920, STAGE_H = 1080;
const ALL_PAGES = ['clock', 'bus', 'weather', 'stocks'];
// The weather page joins once a forecast has loaded, the stocks page once you add tickers.
const pages = () => ALL_PAGES.filter((p) => (p === 'weather' ? wxOn() : p === 'stocks' ? stocksOn() : true));
const DWELL = { clock: 40000, bus: 20000, weather: 20000, stocks: 20000 }; // how long each page stays up while rotating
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
// Inside the Android app (android/ in the project) the user agent ends with "DeskbuddyApp/<version>".
// The app is already full screen and keeps the screen on by itself.
const APP_VERSION = (/\bDeskbuddyApp\/([\w.]+)/.exec(navigator.userAgent) || [])[1] || '';
const IN_APP = !!APP_VERSION;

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
  if (!Array.isArray(s.homeStops)) s.homeStops = [];
  if (!Array.isArray(s.trips)) s.trips = [];
  if (!Array.isArray(s.stocks)) s.stocks = [];
  if (typeof s.finnhubKey !== 'string') s.finnhubKey = '';
  if (typeof s.sleepIdle !== 'boolean') s.sleepIdle = true;
  if (!['tap', 'bump', 'shake'].includes(s.wakeOn)) s.wakeOn = 'tap';
  if (typeof s.autoUpdate !== 'boolean') s.autoUpdate = true;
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
  // Destinations, set up from the Mac with a one-time link (kept on the phone only):
  //   home=12345:2,12346:3   stops around home, each with its walk in minutes (first = main stop)
  //   trips=Office~11111.11112,Gym~22222   name~stops at that place
  if (p.has('home')) {
    const list = p.get('home').split(',').map((x) => x.trim().split(':')).filter(([c]) => /^\d{5}$/.test(c || ''))
      .map(([code, w]) => ({ code, name: '', road: '', walk: intIn(w, 0, 30) ?? S.walk }));
    if (list.length) {
      const [first, ...rest] = list;
      if (first.code !== S.stop) Object.assign(S, { stop: first.code, stopName: '', stopRoad: '', lat: null, lng: null, services: [] });
      S.walk = first.walk;
      S.homeStops = rest;
    }
  }
  if (p.has('trips')) {
    S.trips = p.get('trips').split(',').map((x) => {
      const [name, codes = ''] = x.split('~');
      return { name: name.trim(), to: codes.split('.').map((c) => c.trim()).filter((c) => /^\d{5}$/.test(c)) };
    }).filter((t) => t.name && t.to.length).slice(0, 4);
  }
  if (p.has('stocks')) S.stocks = parseTickers(p.get('stocks'));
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
// Held in a hand at the buddy's side: a long stick (column 6) with a hook, the canopy on top.
const UMBRELLA_SVG = '<svg viewBox="0 0 12 13" shape-rendering="crispEdges" aria-hidden="true">'
  + '<g fill="#0A84FF"><rect x="3" y="0" width="6" height="1"/><rect x="1" y="1" width="10" height="1"/><rect x="0" y="2" width="12" height="1"/>'
  + '<rect x="0" y="3" width="2" height="1"/><rect x="5" y="3" width="2" height="1"/><rect x="10" y="3" width="2" height="1"/></g>'
  + '<g fill="#C4C4C4"><rect x="6" y="4" width="1" height="9"/><rect x="7" y="12" width="1" height="1"/><rect x="8" y="11" width="1" height="1"/></g></svg>';

// Moods: idle, happy (hops now and then), excited (bouncing), run, rain (umbrella), sleep (zzz).
const buddies = {};
function addBuddy(name, container, { mood = 'idle', page: home = null, wander = false, walking = false } = {}) {
  container.insertAdjacentHTML('beforeend', `<div class="buddy${walking ? ' walking' : ''}" data-mood="${mood}" aria-hidden="true">`
    + '<div class="bd-say"></div>'
    // The umbrella sits inside the body's layers, so it hops, breathes and turns with the buddy.
    + `<div class="bd-hop"><div class="bd-breath"><div class="bd-flip"><div class="bd-umbrella">${UMBRELLA_SVG}</div>${BUDDY_SVG}</div></div></div>`
    + '<span class="bd-z">z</span><span class="bd-z">z</span><span class="bd-z">z</span></div>');
  buddies[name] = {
    name, el: container.lastElementChild, container, mood, home, wander, x: 0,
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
function say(name, text, ms = 10000) {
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
    if (Math.random() < 0.25) { hopOnce(b.name); continue; }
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

// Stops set by URL only have codes; fill in names and the main stop's position (used for
// weather). With destinations but no extra stops, also watch every stop within 220 m of
// the main one: buses in different directions leave from different sides of the road.
// (Since 0.6 you pick your stops in setup, so this only fills in names.)
async function resolveStopDetails() {
  const needNames = (S.stop && (!S.stopName || S.lat == null)) || S.homeStops.some((h) => !h.name);
  const needNearby = false;
  if (!needNames && !needNearby) return;
  try {
    const stops = await loadStops();
    const byCode = new Map(stops.map((s) => [s.code, s]));
    const st = byCode.get(S.stop);
    if (st) Object.assign(S, { stopName: st.name, stopRoad: st.road, lat: st.lat, lng: st.lng });
    for (const h of S.homeStops) {
      const x = byCode.get(h.code);
      if (x) Object.assign(h, { name: x.name, road: x.road });
    }
    if (needNearby && st) {
      S.homeStops = stops.filter((x) => x.code !== S.stop)
        .map((x) => ({ x, d: metres(st.lat, st.lng, x.lat, x.lng) })).filter(({ d }) => d <= 220)
        .sort((a, b) => a.d - b.d).slice(0, 5)
        .map(({ x, d }) => ({ code: x.code, name: x.name, road: x.road, walk: S.walk + Math.ceil(d / 80) }));
    }
    saveSettings();
    wxLastTry = 0;
    busLastTry = 0;
    reachKey = '';
    invalidate();
  } catch { /* cosmetic: try again next start */ }
}

/* ---------- destinations: which buses from your stops go where ---------- */

const SERVICES_URL = 'https://data.busrouter.sg/v1/services.min.json';
const MAX_STOPS_AWAY = 20; // ignore long loops that only get there eventually
const MIN_PER_STOP = 1.6; // rough minutes per stop, to compare a near stop with a far one
let routes = null, routesAt = 0, routesBusy = false, reach = null, reachKey = '';

const tripsMode = () => !!S.stop && S.trips.length > 0;
function origins() {
  if (!S.stop) return [];
  return [{ code: S.stop, name: S.stopName, road: S.stopRoad, walk: S.walk }, ...S.homeStops.filter((h) => h.code !== S.stop)];
}

// The route list (every service's stops, in order, both directions): ~250 KB, refreshed daily.
async function maybeLoadRoutes() {
  if (!tripsMode() || routesBusy || (routes && Date.now() - routesAt < 24 * 3600000)) return;
  routesBusy = true;
  try {
    routes = await fetchJSON(SERVICES_URL, { ms: 30000, cache: 'default' });
    routesAt = Date.now();
    reachKey = '';
  } catch { /* try again on a later tick */ } finally { routesBusy = false; }
}

// reach[stop][service] = { tripIndex: stops until that destination }
function ensureReach() {
  if (!routes) return null;
  const key = JSON.stringify([origins().map((o) => o.code), S.trips]);
  if (reach && key === reachKey) return reach;
  reach = {};
  for (const o of origins()) {
    const perSvc = {};
    for (const [no, svc] of Object.entries(routes)) {
      for (const r of (svc && svc.routes) || []) {
        r.forEach((code, i) => {
          if (code !== o.code) return;
          const after = r.slice(i + 1, i + 1 + MAX_STOPS_AWAY);
          S.trips.forEach((t, ti) => {
            const k = after.findIndex((c) => t.to.includes(c));
            if (k < 0) return;
            const m = (perSvc[no] = perSvc[no] || {});
            if (!(ti in m) || k + 1 < m[ti]) m[ti] = k + 1;
          });
        });
      }
    }
    reach[o.code] = perSvc;
  }
  reachKey = key;
  return reach;
}

/* ---------- bus ---------- */

let bus = { services: [], byStop: {}, fetchedAt: 0, error: '' };
let busBusy = false, busLastTry = 0, injectedUntil = 0;
let currentPlan = null, dismissed = null, alertFor = null;
const TAKEOVER_MS = 5 * 60000; // "Leave now" stays up at most this long per bus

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

// Arrivals for the main stop, or for every watched stop when you have destinations.
async function fetchBus() {
  const stop = S.stop;
  const codes = tripsMode() ? origins().map((o) => o.code) : stop ? [stop] : [];
  if (!codes.length) return;
  const got = await Promise.all(codes.map((c) => fetchJSON(BUS_URL + encodeURIComponent(c))
    .then((j) => [c, normalizeServices(j && j.services)]).catch((e) => [c, null, e])));
  if (stop !== S.stop || Date.now() < injectedUntil) return; // stop changed mid-flight, or test data is in use
  const ok = got.filter((g) => g[1]);
  if (ok.length) {
    const byStop = Object.fromEntries(ok.map(([c, s]) => [c, s]));
    bus = { services: byStop[stop] || [], byStop, fetchedAt: Date.now(), error: ok.length < got.length ? 'partial' : '' };
  } else {
    const e = got[0][2];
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
  if (tripsMode()) { renderTrips(now); return; }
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

  paintBus({ cls, label, big, svc, meta, hint, rows });
  react(p, nowMs, fresh ? first : null, '', p ? nextAfter(p) : null);
}

// With destinations: the big countdown is the next bus you can catch to any of them; the
// side rows show, per destination, the bus that gets you there soonest (a stop further
// away can win over a slow loop).
function renderTrips(now) {
  const nowMs = now.getTime();
  const lm = leaveMode(now);
  const r = ensureReach();
  const fresh = !!r && bus.fetchedAt > 0 && nowMs - bus.fetchedAt < 10 * 60000;
  const trips = S.trips;
  const cands = [];
  if (fresh) {
    for (const o of origins()) {
      const here = r[o.code] || {};
      for (const s of bus.byStop[o.code] || []) {
        const dests = here[s.no];
        if (!dests) continue;
        for (const a of s.arrivals) if (a.t - nowMs > -30000) cands.push({ ...a, no: s.no, stop: o, dests });
      }
    }
  }
  const canMake = (c) => (c.t - nowMs) / 60000 >= c.stop.walk - 0.25;
  const leaveOf = (c) => (c.t - nowMs) / 60000 - c.stop.walk - S.buffer;
  // Each destination's best bus is the one that gets you there soonest, so a direct bus from a
  // stop further away beats a slow loop from the nearest one. The big countdown is whichever of
  // those you have to leave for first, so it always matches one of the rows.
  const best = trips.map((t, ti) => {
    let pick = null, score = Infinity;
    for (const c of cands) {
      if (!(ti in c.dests) || !canMake(c)) continue;
      const sc = c.t + c.dests[ti] * MIN_PER_STOP * 60000;
      if (sc < score) { score = sc; pick = c; }
    }
    return pick && { ...pick, destName: t.name };
  });
  const picks = best.filter(Boolean).sort((a, b) => leaveOf(a) - leaveOf(b));
  const next = picks[0] || null;
  const leave = next ? leaveOf(next) : 0;
  const p = lm && next ? { ...next, leave, state: leave > 5 ? 'calm' : leave > 1.5 ? 'ready' : 'go' } : null;
  currentPlan = p;
  const modeNote = nowMs < tripUntil ? `Trip mode · ${Math.ceil((tripUntil - nowMs) / 60000)} min left · tap to stop`
    : inCommute(now) ? `Commute alerts until ${fmtHM(S.commuteEnd)}` : 'Tap to plan a trip';

  let cls = lm ? 'calm' : 'quiet', label = lm ? 'Leave in' : 'Next bus', big = '–', svc = '', meta = '', hint = modeNote;
  if (!fresh) {
    meta = !r ? 'Loading bus routes…' : bus.error ? 'Can’t reach bus data, retrying' : 'Loading arrivals…';
    hint = '';
  } else if (!next) {
    meta = 'No buses to your places right now';
  } else {
    const m = etaMin(next.t, nowMs), dest = esc(next.destName);
    const when = m <= 0 ? 'arriving now' : `in ${m} min`;
    if (p) {
      cls = p.state;
      if (p.state === 'go') { label = 'Leave'; big = 'Now'; }
      else if (leave >= 60) { label = 'Leave at'; big = fmtTime(nowMs + leave * 60000); }
      else big = `${Math.floor(leave)} min`;
      svc = `<span class="no">${esc(next.no)}</span><span>to <b>${dest}</b> · ${when}</span>`;
    } else {
      big = `${next.live ? '' : '~'}${m <= 0 ? 'Arr' : `${m} min`}`;
      svc = `<span class="no">${esc(next.no)}</span><span>to <b>${dest}</b></span>`;
    }
    meta = `from ${next.stop.name || next.stop.code} · ${next.stop.walk} min walk${next.live ? '' : ' · timetable time'}`;
  }

  let rows = '';
  if (fresh) {
    rows = trips.map((t, ti) => {
      const b = best[ti];
      if (!b) return `<div class="card row trip none" data-k="trip:${ti}"><span class="no">–</span><span class="dest"><b>${esc(t.name)}</b><small>no bus soon</small></span></div>`;
      const m = etaMin(b.t, nowMs), lv = Math.floor(leaveOf(b));
      return `<div class="card row trip" data-k="trip:${ti}"><span class="no">${esc(b.no)}</span>`
        + `<span class="dest"><b>${esc(t.name)}</b><small>from ${esc(b.stop.name || b.stop.code)}</small></span>`
        + `<span class="when"><b>${b.live ? '' : '~'}${m <= 0 ? 'Arr' : `${m} min`}</b><small>${lv <= 0 ? 'go now' : `leave in ${lv}`}</small></span></div>`;
    }).join('');
  }

  paintBus({ cls, label, big, svc, meta, hint, rows });
  react(p, nowMs, fresh ? next : null, next ? next.destName : '', p ? picks[1] || null : null);
}

function paintBus(v) {
  const key = [v.cls, S.stop, S.stopName, v.label, v.big, v.svc, v.meta, v.hint, v.rows].join('\u0001');
  if (key === lastBusKey) return; // nothing changed: leave the DOM alone
  lastBusKey = key;
  $('bus-main').className = `card main ${v.cls}`;
  $('bus-title').textContent = S.stop ? `Bus · ${S.stopName || `Stop ${S.stop}`}` : 'Bus';
  $('main-label').textContent = v.label;
  tickText($('main-big'), v.big);
  $('main-big').classList.toggle('long', v.big.length > 6);
  $('main-svc').innerHTML = v.svc;
  $('main-meta').textContent = v.meta;
  $('main-hint').textContent = v.hint;
  $('side-rows').innerHTML = v.rows;
  enterRows(false);
}

// The card buddy, the line under the clock and the takeover all follow the plan.
function react(p, nowMs, first, dest, alt) {
  const mood = !p ? 'idle' : p.state === 'calm' ? 'happy' : p.state === 'ready' ? 'excited' : 'run';
  if (setMood('card', mood)) {
    if (mood === 'excited') say('card', 'Get ready!');
    else if (mood === 'run') say('card', 'Go go go!');
  }
  renderClockLine(nowMs, first, dest);
  if (p && p.state === 'go' && !isDismissed(p) && $('settings').hidden) {
    if (!alertFor || alertFor.no !== p.no || Math.abs(alertFor.t - p.t) > 3 * 60000) alertFor = { no: p.no, t: p.t, since: nowMs };
    if (nowMs - alertFor.since >= TAKEOVER_MS) { dismissed = { no: p.no, t: p.t }; hideTakeover(); }
    else showTakeover(p, nowMs, alt);
  } else hideTakeover();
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
function renderClockLine(nowMs, first, dest = '') {
  const parts = [];
  if (!S.stop) parts.push('Press and hold anywhere to set up your bus stop');
  else if (first) {
    const m = etaMin(first.t, nowMs);
    parts.push(`Bus ${esc(first.no)}${dest ? ` to ${esc(dest)}` : ''} ${m <= 0 ? 'arriving' : `in ${m} min`}`);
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
    say('clock', m <= 0 ? `Bus ${first.no} is here!` : `Bus ${first.no} in ${m} min${dest ? ` to ${dest}` : ''}!`);
  }
}

function isDismissed(p) {
  return !!dismissed && dismissed.no === p.no && Math.abs(dismissed.t - p.t) < 3 * 60000;
}
function showTakeover(p, nowMs, alt) {
  const m = etaMin(p.t, nowMs);
  const load = LOAD[p.load];
  const st = p.stop || { name: S.stopName, walk: S.walk };
  const where = st.name || 'your stop';
  $('to-walk').textContent = st.walk ? `${st.walk} min walk to ${where}` : where;
  $('to-detail').textContent = `Bus ${p.no}${p.destName ? ` to ${p.destName}` : ''} ${m <= 0 ? 'is arriving' : `in ${m} min`}${load ? ` · ${load}` : ''}`;
  $('to-next').textContent = alt ? `Miss it? Next is ${alt.no} in ${Math.max(1, etaMin(alt.t, nowMs))} min` : '';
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
  const url = `${WEATHER_URL}?latitude=${lat}&longitude=${lng}`
    + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,is_day'
    + '&hourly=temperature_2m,precipitation_probability,weather_code,is_day'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max'
    + '&forecast_days=7&timezone=auto';
  try {
    const j = await fetchJSON(url);
    if (j && j.current) wx = j;
  } catch { /* keep showing the last forecast */ }
  renderWeather(new Date());
  renderDots(); // the weather page joins the rotation once there's a forecast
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
  partly: '<circle cx="7" cy="7" r="2.75"/><path d="M7 1v1.6M1 7h1.6M2.8 2.8l1.1 1.1M11.2 2.8l-1.1 1.1M2.8 11.2l1.1-1.1M11.4 7H13"/>'
    + '<path d="M9 20h9.5a3.5 3.5 0 0 0 0-7h-.6A5 5 0 0 0 9 14.5a2.75 2.75 0 0 0 0 5.5z"/>',
};
function wxIcon(code, isDay) {
  const kind = wxKind(code, isDay);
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
  renderForecast(now);
}

/* ---------- weather page: now, the next 12 hours and the week ---------- */

let lastForecastKey = '';
function wxOn() {
  return !!(wx && wx.current && wx.hourly && wx.daily && Array.isArray(wx.hourly.time) && Array.isArray(wx.daily.time));
}
function wxKind(code, isDay) {
  if (code === 0) return isDay ? 'sun' : 'moon';
  if (code <= 2) return isDay ? 'partly' : 'moon';
  if (code === 3) return 'cloud';
  if (code <= 48) return 'fog';
  if (code >= 95) return 'storm';
  return 'rain';
}
const wxGlyph = (code, isDay) => `<span class="ic ic-${wxKind(code, isDay)}" aria-hidden="true">${wxIcon(code, isDay)}</span>`;
// "3pm" with a small "pm" (or "15" on a 24-hour clock), so twelve hours fit across the card.
function hourLabel(ms) {
  const h = new Date(ms).getHours();
  return S.h12 ? `${h % 12 || 12}<small>${h < 12 ? 'am' : 'pm'}</small>` : pad(h);
}

// The big "now" picture, in slow small loops: the sun's rays turn, clouds drift, rain falls,
// lightning flickers, the moon rocks and stars twinkle, fog rolls. Paused whenever the page is
// off screen, and still with reduced motion.
const CLOUD_D = 'M30 74h46a14 14 0 0 0 1-28 20 20 0 0 0-38-5 13 13 0 0 0-9 33z';
// A soft palette: warm yellow sun with a faint halo, pale clouds, cyan rain.
const SUN = '#FFD60A', PALE = '#F2F2F7', DROP = '#64D2FF';
function sunG(cx, cy, r) {
  const rays = Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4, c = Math.cos(a), s = Math.sin(a);
    const p = (d) => `${(cx + c * d).toFixed(1)} ${(cy + s * d).toFixed(1)}`;
    return `M${p(r + 7)}L${p(r + 15)}`;
  }).join('');
  const o = `style="transform-origin:${cx}px ${cy}px"`;
  return `<circle cx="${cx}" cy="${cy}" r="${r + 20}" fill="${SUN}" opacity=".1"/>`
    + `<path class="sc-rays" ${o} d="${rays}" stroke="${SUN}" stroke-width="4" stroke-linecap="round"/>`
    + `<circle class="sc-core" ${o} cx="${cx}" cy="${cy}" r="${r}" fill="${SUN}"/>`;
}
const cloudG = (cls, dx, dy, s, fill) => `<g class="sc-cloud ${cls}"><path d="${CLOUD_D}" transform="translate(${dx} ${dy}) scale(${s})" fill="${fill}"/></g>`;
const dropsG = (xs, y) => `<g stroke="${DROP}" stroke-width="3.5" stroke-linecap="round">${xs
  .map((x) => `<path class="sc-drop" d="M${x} ${y}l-4 10"/>`).join('')}</g>`;
function sceneSvg(kind) {
  let body;
  if (kind === 'sun') body = sunG(60, 50, 18);
  else if (kind === 'partly') body = sunG(42, 36, 12) + cloudG('a', 16, 18, 0.95, '#E5E5EA');
  else if (kind === 'moon') {
    body = `<circle cx="58" cy="49" r="34" fill="${PALE}" opacity=".05"/>`
      + '<g class="sc-moon" style="transform-origin:58px 49px"><path transform="translate(30 20) scale(2.4)" '
      + `d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" fill="${PALE}"/></g><g fill="${PALE}">`
      + [[98, 18, 2.6], [106, 48, 2], [90, 78, 1.6]].map(([x, y, r]) => `<circle class="sc-star" cx="${x}" cy="${y}" r="${r}"/>`).join('') + '</g>';
  } else if (kind === 'cloud') body = cloudG('b', -8, 4, 0.85, '#636366') + cloudG('a', 16, 18, 0.95, '#D1D1D6');
  else if (kind === 'fog') {
    body = '<g stroke="#AEAEB2" stroke-width="5" stroke-linecap="round">'
      + [[22, 40, 96], [12, 58, 84], [26, 76, 100]].map(([a, y, b]) => `<path class="sc-fog" d="M${a} ${y}H${b}"/>`).join('') + '</g>';
  } else if (kind === 'storm') {
    body = cloudG('a', 6, -6, 1, '#8E8E93') + dropsG([36, 46, 80, 90], 74)
      + `<path class="sc-bolt" d="M62 62l-10 16h9l-5 14 15-20h-9l6-10z" fill="${SUN}"/>`;
  } else body = cloudG('a', 6, -6, 1, '#AEAEB2') + dropsG([38, 52, 66, 80], 74);
  return `<svg viewBox="0 0 120 100" aria-hidden="true">${body}</svg>`;
}

function renderForecast(now) {
  if (!wxOn()) return;
  const nowMs = now.getTime(), h = wx.hourly, d = wx.daily, c = wx.current;
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const i0 = h.time.findIndex((t) => Date.parse(t) + 3600000 > nowMs); // this hour
  const d0 = d.time.findIndex((t) => t >= today);
  if (i0 < 0 || d0 < 0) return;
  const pct = (p) => (p >= 30 ? `${p}%` : ''); // only chances of rain worth noticing
  const hours = h.time.slice(i0, i0 + 12).map((t, n) => {
    const i = i0 + n, p = (h.precipitation_probability || [])[i] ?? 0;
    return `<div class="hr${n ? '' : ' now'}"><span class="hr-t">${n ? hourLabel(Date.parse(t)) : 'Now'}</span>`
      + wxGlyph(h.weather_code[i], h.is_day ? h.is_day[i] : 1)
      + `<span class="hr-v num">${Math.round(h.temperature_2m[i])}°</span>`
      + `<span class="hr-p num">${pct(p)}</span></div>`;
  }).join('');
  // The week: each day's low-to-high bar on one shared scale, with a dot for now on today's.
  const idx = d.time.slice(d0, d0 + 7).map((_, n) => d0 + n);
  const lo = Math.min(...idx.map((i) => d.temperature_2m_min[i]));
  const hi = Math.max(...idx.map((i) => d.temperature_2m_max[i]));
  const at = (t) => Math.max(0, Math.min(100, ((t - lo) / (hi - lo || 1)) * 100));
  const days = idx.map((i) => {
    const day = d.time[i], tmin = d.temperature_2m_min[i], tmax = d.temperature_2m_max[i];
    const p = (d.precipitation_probability_max || [])[i] ?? 0;
    const isToday = day === today;
    const dot = isToday && c.temperature_2m >= tmin && c.temperature_2m <= tmax ? `<b style="left:${at(c.temperature_2m).toFixed(1)}%"></b>` : '';
    // One cool-to-warm gradient spans the whole scale; each bar shows its own slice of it.
    const l = at(tmin), w = Math.max(1, at(tmax) - l);
    const slice = `left:${l.toFixed(1)}%;width:${w.toFixed(1)}%;background-size:${(10000 / w).toFixed(0)}% 100%;`
      + `background-position:${(w < 100 ? (l / (100 - w)) * 100 : 0).toFixed(1)}% 0`;
    return `<div class="dy"><span class="dy-n">${isToday ? 'Today' : DAYS[new Date(`${day}T12:00:00`).getDay()].slice(0, 3)}</span>`
      + wxGlyph(d.weather_code[i], 1)
      + `<span class="dy-p num">${pct(p)}</span>`
      + `<span class="dy-lo num">${Math.round(tmin)}°</span>`
      + `<span class="dy-bar"><i style="${slice}"></i>${dot}</span>`
      + `<span class="dy-hi num">${Math.round(tmax)}°</span></div>`;
  }).join('');
  const kind = wxKind(c.weather_code, c.is_day);
  const r = rainOutlook(now);
  const feels = [c.apparent_temperature != null ? `Feels like ${Math.round(c.apparent_temperature)}°` : '',
    c.relative_humidity_2m != null ? `${Math.round(c.relative_humidity_2m)}% humidity` : ''].filter(Boolean).join(' · ');
  const outlook = r.rain ? r.short : r.text;
  const place = S.stopRoad || S.stopName || 'Singapore';
  // The "now" card wears a quiet sky for the conditions.
  const sky = kind === 'storm' || kind === 'rain' ? kind : !c.is_day ? 'night' : kind === 'cloud' || kind === 'fog' ? 'cloud' : 'day';
  const key = [kind, sky, Math.round(c.temperature_2m), c.weather_code, feels, outlook, hours, days, place].join('|');
  if (key === lastForecastKey) return;
  lastForecastKey = key;
  $('wx-main').className = `card wx-main sky-${sky}`;
  const scene = $('wx-scene');
  if (scene.dataset.kind !== kind) { scene.innerHTML = sceneSvg(kind); scene.dataset.kind = kind; }
  tickText($('wx-now-t'), `${Math.round(c.temperature_2m)}°`);
  $('wx-now-c').textContent = wxText(c.weather_code);
  $('wx-now-x').textContent = feels;
  $('wx-now-r').textContent = outlook ? outlook.charAt(0).toUpperCase() + outlook.slice(1) : '';
  $('wx-now-r').classList.toggle('rain', r.rain);
  $('wx-hours').innerHTML = hours;
  $('wx-days').innerHTML = days;
  $('wx-place').textContent = place;
  // The buddy dresses for it: umbrella when rain's about, a happy hop when it's fine.
  setMood('weather', r.rain ? 'rain' : kind === 'sun' || kind === 'partly' ? 'happy' : 'idle');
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
  for (const name of ALL_PAGES) {
    const el = $(`page-${name}`);
    el.classList.toggle('on', name === p);
    el.setAttribute('aria-hidden', String(name !== p));
  }
  renderDots();
  if (motionOK()) {
    to.animate([{ opacity: 0, transform: `translateX(${70 * dir}px) scale(.985)` }, { opacity: 1, transform: 'none' }], { duration: T_ENTER, easing: EASE_OUT });
    from.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${-70 * dir}px) scale(.985)` }], { duration: T_EXIT, easing: EASE_IN });
  }
  if (p === 'bus') enterRows(true);
  if (p === 'stocks') { lastStocksKey = ''; renderStocks(); }
  if (p === 'weather') { lastForecastKey = ''; renderForecast(new Date()); }
}
function choosePage(now) {
  if (S.stop && leaveMode(now)) return 'bus'; // commute or trip: keep the countdown up
  const list = pages();
  if (!list.includes(page)) return 'clock';
  const ms = now.getTime();
  if (ms < manualUntil || !S.rotate || reducedMotion.matches) return page;
  return ms - pageSince >= DWELL[page] ? list[(list.indexOf(page) + 1) % list.length] : page;
}
function renderDots() {
  const list = pages(), dots = $('dots');
  if (dots.children.length !== list.length) dots.innerHTML = list.map(() => '<i></i>').join('');
  [...dots.children].forEach((d, i) => d.classList.toggle('on', list[i] === page));
}

function stepPage(dir) {
  manualUntil = Date.now() + MANUAL_HOLD;
  const list = pages();
  showPage(list[(Math.max(0, list.indexOf(page)) + dir + list.length) % list.length], dir);
}

const isFullscreen = () => IN_APP || !!document.fullscreenElement || matchMedia('(display-mode: fullscreen)').matches;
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
  lastTouch = Date.now();
  if (sleeping) { wakeUp(false); suppressUntil = Date.now() + 600; press = null; return; } // this touch only wakes it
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
  if (sleeping) return;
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
  const kept = IN_APP || !!wakeLock;
  let level = 'ok';
  if (S.stop && bus.error && bus.error !== 'partial' && (!bus.fetchedAt || age > 2 * 60000)) level = 'bad';
  else if (!kept || (S.stop && bus.fetchedAt && age > 2 * 60000)) level = 'warn';
  const parts = [];
  if (bus.fetchedAt) parts.push(`bus data from ${fmtTime(bus.fetchedAt)}`);
  if (S.stop && bus.error) parts.push(bus.error === 'partial' ? 'some stops unreachable' : 'bus data unreachable');
  parts.push(IN_APP ? 'screen kept on by the app' : !canLock ? 'screen can sleep here: turn on Stay awake in Developer options' : wakeLock ? 'screen kept on' : 'screen may sleep');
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

// A kiosk never gets reopened, so with automatic updates on, look for a new release (a new ?v=
// on app.js) every 10 minutes and reload into it (not while Setup is open).
let lastVersionCheck = Date.now(), lastAppNudge = 0;
async function maybeCheckVersion() {
  if (!S.autoUpdate || !SCRIPT_V || Date.now() - lastVersionCheck < 10 * 60000) return;
  lastVersionCheck = Date.now();
  try {
    const r = await fetch(`./?vcheck=${Date.now()}`, { cache: 'no-store' });
    const m = /app\.js\?v=([\w.-]+)/.exec(await r.text());
    if (m && m[1] !== SCRIPT_V && $('settings').hidden) { location.reload(); return; }
  } catch { /* offline: try again later */ }
  // App 1.1 and later offer their own updates. App 1.0 doesn't look while it's open, so the
  // buddy mentions a new one now and then (Setup → Updates installs it).
  if (IN_APP && !hasApp('setAutoUpdate') && Date.now() - lastAppNudge > 6 * 3600000) {
    lastAppNudge = Date.now();
    const a = await fetchJSON(`app/version.json?t=${Date.now()}`).catch(() => null);
    if (a && isNewer(a.versionName, APP_VERSION)) say(page === 'bus' ? 'card' : page === 'weather' ? 'weather' : 'clock', `App ${a.versionName} is out!`);
  }
}

function registerSW() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ---------- updates ---------- */

// The dashboard (this page) and the app around it (the APK) update separately. With "Check for
// updates: Automatically", the dashboard reloads into a new release by itself (maybeCheckVersion)
// and the app offers its own updates. Setup → Updates shows what's installed, checks online and
// lists what's out. App 1.0 keeps links to this site inside the app, so downloads go via GitHub,
// which opens in the browser and serves the same file.
const APK_VIA_GITHUB = 'https://github.com/vikThorrr/deskbuddy/raw/main/app/deskbuddy.apk';
const upd = { busy: false, checkedAt: 0, error: false, web: null, app: null }; // web: a newer release, if any
function isNewer(a, b) { // "1.10" is newer than "1.9"
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}
async function checkForUpdates() {
  if (upd.busy) return;
  upd.busy = true;
  renderUpdates();
  try {
    const page = await (await fetch(`./?vcheck=${Date.now()}`, { cache: 'no-store' })).text();
    const m = /app\.js\?v=([\w.-]+)/.exec(page);
    upd.web = null;
    if (m && SCRIPT_V && m[1] !== SCRIPT_V) {
      const js = await (await fetch(`app.js?v=${m[1]}`, { cache: 'no-store' })).text();
      upd.web = { v: m[1], version: (/const VERSION = '([^']+)'/.exec(js) || [])[1] || 'A new version' };
    }
    upd.app = await fetchJSON(`app/version.json?t=${Date.now()}`).catch(() => null);
    upd.checkedAt = Date.now();
    upd.error = false;
  } catch {
    upd.error = true;
  }
  upd.busy = false;
  renderUpdates();
}
function renderUpdates() {
  const done = !!upd.checkedAt && !upd.busy;
  const state = (cls, html) => `<div class="upd-state ${cls}">${html}</div>`;
  const pending = upd.busy ? state('', 'Checking…') : upd.error ? state('', 'Couldn’t check. Online?') : '';
  const web = pending || (!done ? '' : upd.web
    ? state('new', `${esc(upd.web.version)} is out <button class="btn primary" type="button" data-act="reload">Update now</button>`)
    : state('ok', 'Up to date'));
  const a = upd.app, appNew = !!a && (!IN_APP || isNewer(a.versionName, APP_VERSION));
  const get = a ? `<a class="btn${IN_APP ? ' primary' : ''}" href="${APK_VIA_GITHUB}" rel="noopener">${IN_APP ? 'Install' : 'Download'} ${esc(a.versionName)}</a>` : '';
  const app = pending || (!done ? '' : !a ? state('', 'Couldn’t check') : !appNew ? state('ok', 'Up to date')
    : state('new', `${IN_APP ? `${esc(a.versionName)} is out ` : ''}${get}`));
  const notes = done && IN_APP && appNew && a.notes ? `<p class="upd-notes">What’s new: ${esc(a.notes)}</p>` : '';
  $('f-upd-rows').innerHTML = `<div class="upd-row"><div class="upd-main"><span class="upd-name">Dashboard</span>`
    + `<span class="upd-ver">${esc(VERSION)}</span></div>${web}</div>`
    + `<div class="upd-row"><div class="upd-main"><span class="upd-name">${IN_APP ? 'App' : 'Android app'}</span>`
    + `<span class="upd-ver">${IN_APP ? esc(APP_VERSION) : 'not on this device'}</span></div>${app}${notes}</div>`
    + `<p class="upd-checked">${upd.checkedAt ? `Last checked ${fmtTime(upd.checkedAt)}` : 'Not checked yet'}</p>`;
  $('f-upd').disabled = upd.busy;
}

/* ---------- setup sheet ---------- */

// The sheet edits a draft; Save copies it into the settings. Stops are a list: the first is
// the main one (weather, and the bus page when there are no places). Places are named groups
// of stops: the stop you pick plus everything within 250 m (both sides of the road, other exits).
let draft = null, chipsFor = '', locating = false;
const searchTimers = {}, searchLists = {};

function setErr(id, msg) { $(id).textContent = msg; }

function openSettings() {
  draft = JSON.parse(JSON.stringify(S));
  draft.stopsList = S.stop
    ? [{ code: S.stop, name: S.stopName, road: S.stopRoad, lat: S.lat, lng: S.lng, walk: S.walk }, ...S.homeStops.map((h) => ({ ...h }))]
    : [];
  $('f-buffer').value = draft.buffer;
  $('f-cd').value = draft.commuteDays;
  $('f-cs').value = draft.commuteStart;
  $('f-ce').value = draft.commuteEnd;
  $('f-ns').value = draft.nightStart;
  $('f-ne').value = draft.nightEnd;
  $('f-h12').value = draft.h12 ? '12' : '24';
  $('f-rotate').value = draft.rotate ? 'on' : 'off';
  $('f-sleep').value = draft.sleepIdle ? 'on' : 'off';
  $('f-wake').value = draft.wakeOn;
  $('f-wake-box').hidden = !IN_APP; // only the app can feel the table
  $('f-stocks').value = draft.stocks.join(', ');
  $('f-fhkey').value = draft.finnhubKey;
  for (const id of ['f-q', 'f-dq']) $(id).value = '';
  for (const id of ['f-results', 'f-dresults']) renderResults(id, []);
  for (const id of ['f-stop-err', 'f-dest-err', 'f-err']) setErr(id, '');
  $('f-auto').value = draft.autoUpdate ? 'on' : 'off';
  renderUpdates();
  if (!upd.busy && Date.now() - upd.checkedAt > 60000) checkForUpdates(); // show what's out
  renderStatus();
  renderStopsList();
  renderDestList();
  loadChips();
  hideTakeover();
  $('settings').hidden = false;
  $('settings').scrollTop = 0;
  loadStops().catch(() => {}); // warm up the searches
}

function closeSettings() {
  $('settings').hidden = true;
  draft = null;
}

const X_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function renderStopsList() {
  const list = draft.stopsList;
  $('f-stops').innerHTML = list.length
    ? list.map((s, i) => {
      const label = esc(s.name || `Stop ${s.code}`);
      return `<div class="item" data-i="${i}">`
        + `<div class="item-main"><span class="r-name">${label}</span>`
        + `<span class="r-meta">${s.road ? `${esc(s.road)} · ` : ''}${esc(s.code)}${i === 0 ? ' · main stop' : ''}</span></div>`
        + `<div class="step"><button type="button" class="step-btn" data-act="walk-" aria-label="Less walking time to ${label}">−</button>`
        + `<span class="step-val">${s.walk} min</span>`
        + `<button type="button" class="step-btn" data-act="walk+" aria-label="More walking time to ${label}">+</button></div>`
        + `<button type="button" class="icon-btn" data-act="del" aria-label="Remove ${label}">${X_ICON}</button></div>`;
    }).join('')
    : '<p class="hint">No stops yet. Search below, or use Near me while you’re at home.</p>';
}

function renderDestList() {
  $('f-dests').innerHTML = draft.trips.map((t, i) => `<div class="item" data-i="${i}">`
    + `<div class="item-main"><input class="dest-name" value="${esc(t.name)}" aria-label="Name for this place" maxlength="30">`
    + `<span class="r-meta">${t.to.length} stop${t.to.length === 1 ? '' : 's'}${t.near ? ` around ${esc(t.near)}` : ''}</span></div>`
    + `<button type="button" class="icon-btn" data-act="del" aria-label="Remove ${esc(t.name)}">${X_ICON}</button></div>`).join('');
  $('f-svcs-box').hidden = draft.trips.length > 0; // with places, buses are picked by where they go
}

function onStopsClick(e) {
  const btn = e.target.closest('button[data-act]');
  if (!btn || !draft) return;
  const i = +btn.closest('.item').dataset.i;
  const s = draft.stopsList[i];
  if (btn.dataset.act === 'del') {
    draft.stopsList.splice(i, 1);
    if (i === 0) { draft.services = []; loadChips(); }
  } else {
    s.walk = Math.max(0, Math.min(30, s.walk + (btn.dataset.act === 'walk+' ? 1 : -1)));
  }
  renderStopsList();
}

function onDestsClick(e) {
  const btn = e.target.closest('button[data-act="del"]');
  if (!btn || !draft) return;
  draft.trips.splice(+btn.closest('.item').dataset.i, 1);
  setErr('f-dest-err', '');
  renderDestList();
}

function onDestRename(e) {
  if (!draft || !e.target.classList.contains('dest-name')) return;
  draft.trips[+e.target.closest('.item').dataset.i].name = e.target.value;
}

function renderResults(id, list, empty = '') {
  searchLists[id] = list;
  $(id).innerHTML = list.length
    ? list.map((s, i) => `<button type="button" class="result" data-i="${i}"><span class="r-name">${esc(s.name || `Stop ${s.code}`)}</span>`
      + `<span class="r-meta">${s.road ? `${esc(s.road)} · ` : ''}${esc(s.code)}${s.dist != null ? ` · ${fmtDist(s.dist)}` : ''}</span></button>`).join('')
    : empty ? `<p class="hint">${esc(empty)}</p>` : '';
}

// Both searches (your stops, and places you go) look through the same stop list.
function onSearch(inputId, resultsId, errId) {
  clearTimeout(searchTimers[inputId]);
  searchTimers[inputId] = setTimeout(async () => {
    if (!draft) return;
    const q = $(inputId).value.trim();
    setErr(errId, '');
    if (q.length < 2) { renderResults(resultsId, []); return; }
    let stops;
    try {
      stops = await loadStops();
    } catch {
      if (/^\d{5}$/.test(q)) renderResults(resultsId, [{ code: q, name: '', road: '', lat: null, lng: null }]);
      else setErr(errId, 'Couldn’t load the stop list. Type the 5-digit code from the stop sign instead.');
      return;
    }
    if (!draft || q !== $(inputId).value.trim()) return; // closed, or still typing
    const ql = q.toLowerCase();
    const hits = /^\d+$/.test(q)
      ? stops.filter((s) => s.code.startsWith(q))
      : stops.filter((s) => s.name.toLowerCase().includes(ql) || s.road.toLowerCase().includes(ql));
    renderResults(resultsId, hits.slice(0, 8), 'No stops match that. Try the road name or the stop code.');
  }, 200);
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
      renderResults('f-results', stops.map((s) => ({ ...s, dist: metres(lat, lng, s.lat, s.lng) })).sort((a, b) => a.dist - b.dist).slice(0, 6));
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

function addStop(st) {
  if (!draft.stopsList.some((s) => s.code === st.code)) {
    // From "Near me" the distance gives a first guess at the walk (about 80 m a minute).
    const walk = st.dist != null ? Math.max(1, Math.ceil(st.dist / 80)) : 3;
    draft.stopsList.push({ code: st.code, name: st.name || '', road: st.road || '', lat: st.lat ?? null, lng: st.lng ?? null, walk });
    if (draft.stopsList.length === 1) { draft.services = []; loadChips(); }
  }
  $('f-q').value = '';
  renderResults('f-results', []);
  renderStopsList();
}

async function addDest(st) {
  if (draft.trips.length >= 4) { setErr('f-dest-err', 'Up to 4 places fit on the bus page. Remove one first.'); return; }
  let to = [st.code];
  try {
    const stops = await loadStops();
    if (st.lat != null) to = stops.filter((s) => metres(st.lat, st.lng, s.lat, s.lng) <= 250).map((s) => s.code);
  } catch { /* offline: just the one stop */ }
  if (!draft) return;
  const name = (st.name || `Stop ${st.code}`).replace(/^(Bef|Aft|Opp)\s+/i, '').replace(/\s+Exit\s+\w+$/i, '').trim();
  draft.trips.push({ name, to: [...new Set(to.concat(st.code))], near: st.name || st.code });
  $('f-dq').value = '';
  renderResults('f-dresults', []);
  renderDestList();
}

async function loadChips() {
  const box = $('f-svcs');
  const main = draft.stopsList[0];
  if (!main) { box.innerHTML = '<p class="hint">Add a stop first.</p>'; return; }
  const stop = main.code;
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

function parseTickers(v) {
  return [...new Set(String(v || '').toUpperCase().split(/[\s,]+/).map((x) => x.trim())
    .filter((x) => /^[A-Z0-9.\-^=]{1,15}$/.test(x)))].slice(0, 6);
}

function onSave(e) {
  e.preventDefault();
  if (!draft) return;
  const buffer = intIn($('f-buffer').value, 0, 10);
  const times = ['f-cs', 'f-ce', 'f-ns', 'f-ne'].map((id) => $(id).value);
  if (buffer === null) { setErr('f-err', 'Buffer must be a whole number of minutes, 0 to 10.'); return; }
  if (times.some((t) => parseHM(t) === null)) { setErr('f-err', 'Fill in all four times.'); return; }
  const trips = draft.trips.map((t) => ({ ...t, name: t.name.trim() })).filter((t) => t.to.length);
  if (trips.some((t) => !t.name)) { setErr('f-err', 'Give every place a name.'); return; }
  const { stopsList, ...rest } = draft;
  const [main, ...others] = stopsList;
  const stopsChanged = (main ? main.code : '') !== S.stop
    || others.map((o) => o.code).join() !== S.homeStops.map((h) => h.code).join();
  S = {
    ...rest,
    stop: main ? main.code : '', stopName: main ? main.name : '', stopRoad: main ? main.road : '',
    lat: main ? (main.lat ?? null) : null, lng: main ? (main.lng ?? null) : null, walk: main ? main.walk : S.walk,
    homeStops: others.map(({ code, name, road, walk }) => ({ code, name, road, walk })),
    trips, buffer,
    commuteDays: $('f-cd').value, commuteStart: times[0], commuteEnd: times[1],
    nightStart: times[2], nightEnd: times[3], h12: $('f-h12').value === '12',
    rotate: $('f-rotate').value === 'on',
    sleepIdle: $('f-sleep').value === 'on',
    wakeOn: $('f-wake').value,
    autoUpdate: $('f-auto').value === 'on',
    stocks: parseTickers($('f-stocks').value),
    finnhubKey: $('f-fhkey').value.trim(),
  };
  saveSettings();
  appCall('setWakeOn', S.wakeOn);
  appCall('setAutoUpdate', S.autoUpdate);
  closeSettings();
  if (stopsChanged) { bus = { services: [], byStop: {}, fetchedAt: 0, error: '' }; wxLastTry = 0; }
  reachKey = '';
  mkLastTry = 0;
  lastStocksKey = '';
  resolveStopDetails();
  busLastTry = 0;
  dismissed = null;
  invalidate();
  renderDots();
  renderStatus();
  renderStocks();
  tick();
  say(page === 'bus' ? 'card' : 'clock', 'Saved!');
}

function bindSetup() {
  $('set-close').addEventListener('click', closeSettings);
  $('set-form').addEventListener('submit', onSave);
  // Enter in a text box shouldn't save and close the whole sheet.
  $('set-form').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input')) e.preventDefault(); });
  $('set-form').addEventListener('input', (e) => { setErr('f-err', ''); onDestRename(e); });
  $('f-q').addEventListener('input', () => onSearch('f-q', 'f-results', 'f-stop-err'));
  $('f-dq').addEventListener('input', () => onSearch('f-dq', 'f-dresults', 'f-dest-err'));
  $('f-near').addEventListener('click', nearMe);
  $('f-upd').addEventListener('click', checkForUpdates);
  $('f-upd-rows').addEventListener('click', (e) => { if (e.target.closest('[data-act="reload"]')) location.reload(); });
  $('f-results').addEventListener('click', (e) => {
    const b = e.target.closest('.result');
    if (b && draft) addStop(searchLists['f-results'][+b.dataset.i]);
  });
  $('f-dresults').addEventListener('click', (e) => {
    const b = e.target.closest('.result');
    if (b && draft) addDest(searchLists['f-dresults'][+b.dataset.i]);
  });
  $('f-stops').addEventListener('click', onStopsClick);
  $('f-dests').addEventListener('click', onDestsClick);
  $('f-svcs').addEventListener('click', toggleChip);
}

/* ---------- stocks: Finnhub quotes, with your own free key kept only on this device ---------- */

const FINNHUB = 'https://finnhub.io/api/v1/';
const TICKS_KEY = 'deskbuddy.ticks'; // today's prices per ticker, for the charts (never rename)
let quotes = {}, market = null, mkBusy = false, mkLastTry = 0, mkError = '', mkSelected = 0, lastStocksKey = '';
let ticks = loadTicks();
const stocksOn = () => S.stocks.length > 0;

function loadTicks() {
  try {
    const t = JSON.parse(localStorage.getItem(TICKS_KEY) || 'null');
    if (t && t.bySym) return t;
  } catch { /* start fresh */ }
  return { day: '', bySym: {} };
}
function saveTicks() { try { localStorage.setItem(TICKS_KEY, JSON.stringify(ticks)); } catch { /* fine */ } }

// New York wall-clock time for a moment (Intl knows its daylight saving).
function etWall(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, wd: p.weekday };
}
// That New York date at h:mi, as a timestamp (using the offset in force at refMs).
function etMs(w, h, mi, refMs) {
  const r = etWall(refMs);
  const offset = Date.UTC(r.y, r.mo - 1, r.d, r.h, r.mi) - Math.floor(refMs / 60000) * 60000;
  return Date.UTC(w.y, w.mo - 1, w.d, h, mi) - offset;
}
function nextOpenMs(nowMs) {
  for (let i = 0; i < 8; i++) {
    const ref = nowMs + i * 86400000;
    const w = etWall(ref);
    if (w.wd === 'Sat' || w.wd === 'Sun') continue;
    const open = etMs(w, 9, 30, ref);
    if (open > nowMs) return open;
  }
  return null;
}
function marketText(nowMs) {
  if (!S.finnhubKey) return 'Add your key in setup';
  if (!market) return '';
  if (market.session === 'regular') return `Open · closes ${fmtTime(etMs(etWall(nowMs), 16, 0, nowMs))}`;
  if (market.session === 'pre-market') return 'Pre-market';
  if (market.session === 'post-market') return 'After hours';
  const open = nextOpenMs(nowMs);
  const when = open ? `${open - nowMs > 20 * 3600000 ? `${DAYS[new Date(open).getDay()].slice(0, 3)} ` : ''}${fmtTime(open)}` : '';
  return `${market.holiday ? `${market.holiday} · ` : ''}Closed${when ? ` · opens ${when}` : ''}`;
}

async function fetchStocks() {
  const key = S.finnhubKey;
  const syms = S.stocks.slice(0, 6);
  if (!key || !syms.length) return;
  const get = (path) => fetchJSON(`${FINNHUB}${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(key)}`);
  try { market = await get('stock/market-status?exchange=US'); } catch { /* keep the last status */ }
  const got = await Promise.all(syms.map((s) => get(`quote?symbol=${encodeURIComponent(s)}`).then((r) => [s, r]).catch((e) => [s, null, e])));
  const w = etWall(Date.now());
  const day = `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
  if (ticks.day !== day) ticks = { day, bySym: {} };
  let ok = 0, refused = false;
  for (const [s, r, e] of got) {
    if (e && /HTTP 40[13]/.test(e.message)) refused = true;
    if (!r || !(r.c > 0)) continue;
    quotes[s] = r;
    ok++;
    // Build today's chart from what we see while a session is on.
    if (market && market.session) {
      const list = (ticks.bySym[s] = ticks.bySym[s] || []);
      const last = list[list.length - 1];
      if (!last || Date.now() - last[0] >= 50000) list.push([Date.now(), r.c]);
      else last[1] = r.c;
      if (list.length > 420) list.splice(0, list.length - 420);
    }
  }
  mkError = refused ? 'key' : ok ? '' : 'offline';
  saveTicks();
  lastStocksKey = '';
  renderStocks();
}

function maybeFetchStocks(now) {
  if (!stocksOn() || !S.finnhubKey) return;
  const ms = now.getTime();
  const every = market && market.session ? 60000 : 15 * 60000; // a call per ticker; the free tier allows 60 a minute
  if (mkBusy || document.hidden || ms - mkLastTry < every) return;
  mkLastTry = ms;
  mkBusy = true;
  fetchStocks().finally(() => { mkBusy = false; });
}

function seriesFor(s) {
  const q = quotes[s];
  const pts = ticks.bySym[s] || [];
  return pts.length >= 2 ? pts : q ? [[0, q.pc], [1, q.c]] : []; // until today's ticks build up: yesterday's close → now
}
function linePath(pts, w, h, inset) {
  if (pts.length < 2) return '';
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const X = (x) => (x1 === x0 ? 0 : ((x - x0) / (x1 - x0)) * w);
  const Y = (y) => (y1 === y0 ? h / 2 : inset + (1 - (y - y0) / (y1 - y0)) * (h - inset * 2));
  return pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join(' ');
}
function chartSvg(pts, up) {
  const col = up ? '#30D158' : '#FF453A';
  const d = linePath(pts, 600, 220, 12);
  if (!d) return '';
  const [cx, cy] = d.slice(d.lastIndexOf('L') + 1).trim().split(' ');
  return `<defs><linearGradient id="mkg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity=".35"/>`
    + `<stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>`
    + `<path d="${d} L600 220 L0 220Z" fill="url(#mkg)"/>`
    + `<path d="${d}" fill="none" stroke="${col}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>`
    + `<circle cx="${cx}" cy="${cy}" r="8" fill="${col}"/>`;
}
function sparkSvg(pts, up) {
  const d = linePath(pts, 100, 30, 3);
  return d ? `<path d="${d}" fill="none" stroke="${up ? '#30D158' : '#FF453A'}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` : '';
}

const money = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pctOf = (q) => (q.dp != null ? q.dp : q.pc ? ((q.c - q.pc) / q.pc) * 100 : 0);
const signed = (v, s) => `${v >= 0 ? '+' : '−'}${s}`;

function renderStocks() {
  const syms = S.stocks.slice(0, 6);
  if (!syms.length) return;
  const nowMs = Date.now();
  mkSelected = Math.min(mkSelected, syms.length - 1);
  const sel = syms[mkSelected];
  const q = quotes[sel];
  const up = q ? q.c >= q.pc : true;
  let note = '';
  if (!S.finnhubKey) note = 'Prices need a free API key from finnhub.io. Press and hold anywhere, then add it under Stocks.';
  else if (mkError === 'key') note = 'Finnhub didn’t accept your key. Check it in setup.';
  else if (mkError === 'offline' && !Object.keys(quotes).length) note = 'Can’t reach Finnhub right now, retrying.';
  const rows = syms.map((s, i) => {
    const r = quotes[s];
    const u = r ? r.c >= r.pc : true;
    return `<div class="card mk-it${i === mkSelected ? ' on' : ''}" data-i="${i}" role="button" tabindex="0" aria-label="Show ${esc(s)}">`
      + `<span class="s1">${esc(s)}</span>`
      + `<svg class="sp" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">${r ? sparkSvg(seriesFor(s), u) : ''}</svg>`
      + `<span class="v num">${r ? money(r.c) : '–'}</span>`
      + `<span class="c num ${u ? 'up' : 'down'}">${r ? signed(pctOf(r), `${Math.abs(pctOf(r)).toFixed(2)}%`) : ''}</span></div>`;
  }).join('') + (note ? `<div class="mk-note">${esc(note)}</div>` : '');
  const chart = q ? chartSvg(seriesFor(sel), up) : '';
  const status = marketText(nowMs);
  const key = [sel, status, chart, rows].join('\u0001');
  if (key === lastStocksKey) return;
  lastStocksKey = key;
  $('mk-status').textContent = status;
  $('mk-sym').textContent = sel;
  tickText($('mk-px'), q ? `$${money(q.c)}` : '–');
  const ch = $('mk-ch');
  ch.textContent = q ? `${signed(q.c - q.pc, money(Math.abs(q.c - q.pc)))} (${signed(pctOf(q), `${Math.abs(pctOf(q)).toFixed(2)}%`)}) today` : S.finnhubKey ? 'Loading…' : '';
  ch.className = `mk-ch num ${up ? 'up' : 'down'}`;
  $('mk-svg').innerHTML = chart;
  $('mk-list').innerHTML = rows;
}

function onStocksTap(e) {
  const it = e.target.closest('.mk-it');
  if (!it) return;
  mkSelected = +it.dataset.i;
  manualUntil = Date.now() + MANUAL_HOLD;
  lastStocksKey = '';
  renderStocks();
}

/* ---------- battery ---------- */

// The Android app reports the battery itself (it calls window.dbBattery); browsers use the Battery API.
let battery = null; // { level: 0..1, charging }
function battSvg(level, charging) {
  return '<svg viewBox="0 0 46 26" aria-hidden="true">'
    + '<rect x="1.5" y="1.5" width="38" height="23" rx="5" fill="none" stroke="currentColor" stroke-width="3"/>'
    + '<rect x="41" y="8" width="4" height="10" rx="2" fill="currentColor"/>'
    + `<rect x="5.5" y="5.5" width="${Math.max(2, Math.round(30 * level))}" height="15" rx="2.5" fill="currentColor"/>`
    + (charging ? '<path d="M22 2.5l-8 12h6.5l-3 9 9.5-13H20.5l3.5-8z" fill="#000" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' : '')
    + '</svg>';
}
function renderBattery() {
  const pct = battery ? Math.round(battery.level * 100) : 0;
  const html = battery ? `${battSvg(battery.level, battery.charging)}<span class="num">${pct}%</span>` : '';
  for (const el of document.querySelectorAll('.batt')) {
    if (el.innerHTML !== html) el.innerHTML = html;
    el.classList.toggle('low', !!battery && pct <= 20 && !battery.charging);
    el.setAttribute('aria-label', battery ? `Battery ${pct}%${battery.charging ? ', charging' : ''}` : '');
  }
}
window.dbBattery = (pct, charging) => {
  battery = { level: Math.max(0, Math.min(100, +pct || 0)) / 100, charging: !!charging, fromApp: true };
  renderBattery();
};
async function watchBattery() {
  if (!navigator.getBattery) return;
  try {
    const b = await navigator.getBattery();
    const update = () => {
      if (battery && battery.fromApp) return; // the app's numbers win
      battery = { level: b.level, charging: b.charging };
      renderBattery();
    };
    b.addEventListener('levelchange', update);
    b.addEventListener('chargingchange', update);
    update();
  } catch { /* no battery info here */ }
}

/* ---------- screen sleep ---------- */

// After a quiet minute (no touch) the screen goes black and the phone may switch it off.
// A touch (or, in the app, a shake) brings it back. It stays on, and wakes, while something
// needs you: the "Leave now" alert, or the countdown during your commute or a trip.
const IDLE_MS = 60000;
let lastTouch = Date.now(), sleeping = false;
const hasApp = (fn) => !!(window.DeskbuddyApp && typeof window.DeskbuddyApp[fn] === 'function');
const appCall = (fn, ...args) => {
  try { if (hasApp(fn)) window.DeskbuddyApp[fn](...args); } catch { /* older app */ }
};
const needsYou = (now) => !$('takeover').hidden || (!!S.stop && leaveMode(new Date(now)));
function maybeSleep(nowMs) {
  if (needsYou(nowMs)) { if (sleeping) wakeUp(true); else lastTouch = nowMs; return; }
  if (!S.sleepIdle || sleeping || !$('settings').hidden) return;
  if (nowMs - lastTouch >= IDLE_MS) goToSleep();
}
function goToSleep() {
  sleeping = true;
  document.body.classList.add('is-asleep');
  $('sleep').hidden = false;
  appCall('setAwake', false); // the app stops holding the screen on; the phone's own timeout turns it off
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
function wakeUp(forAlert) {
  sleeping = false;
  lastTouch = Date.now();
  document.body.classList.remove('is-asleep');
  $('sleep').hidden = true;
  appCall('setAwake', true);
  if (forAlert) appCall('wake'); // switch the screen on if the phone had turned it off
  keepAwake();
  invalidate();
}
window.dbWake = () => { if (sleeping) wakeUp(false); else lastTouch = Date.now(); }; // the app calls this on a shake

/* ---------- main loop ---------- */

let lastMinute = '';
function tick() {
  const now = new Date();
  const night = nightNow(now);
  setNight(night);
  maybeSleep(now.getTime());
  const minute = `${now.getHours()}:${now.getMinutes()}`;
  if (minute !== lastMinute) {
    lastMinute = minute;
    renderClock(now);
    renderStatus();
    if (night) driftNight();
    else { shiftLayout(); renderWeather(now); }
    if (stocksOn()) { lastStocksKey = ''; renderStocks(); }
    maybeCheckVersion();
    // A fresh start once a day, while you sleep.
    if (night && navigator.onLine && Date.now() - BOOTED > 20 * 3600000) location.reload();
  }
  if (!night) {
    const want = choosePage(now);
    if (want !== page) showPage(want, 1);
    maybeLoadRoutes();
    renderBus(now);
    maybeFetchBus(now);
    maybeFetchWeather(now);
    maybeFetchStocks(now);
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

  bindSetup();
  $('mk-list').addEventListener('click', onStocksTap);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settings').hidden) closeSettings();
    else if ($('settings').hidden && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) stepPage(e.key === 'ArrowRight' ? 1 : -1);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (sleeping) wakeUp(false); // the screen came back on (power button or a shake)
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
    const services = normalizeServices(json && json.services);
    bus = { services, byStop: { [S.stop]: services }, fetchedAt: Date.now(), error: '' };
    injectedUntil = busLastTry = Date.now() + 10 * 60000; // keep live polls from overwriting it for a while
    invalidate();
    tick();
  },
  // Fake arrivals for several stops at once: deskbuddy.injectStops({ '12345': { services: [...] }, ... })
  injectStops(map) {
    const byStop = {};
    for (const [code, json] of Object.entries(map || {})) byStop[code] = normalizeServices(json && json.services);
    bus = { services: byStop[S.stop] || [], byStop, fetchedAt: Date.now(), error: '' };
    injectedUntil = busLastTry = Date.now() + 10 * 60000;
    invalidate();
    tick();
  },
  trip(min = TRIP_MINUTES) { tripUntil = Date.now() + min * 60000; invalidate(); tick(); },
  page(name) { if (pages().includes(name)) { manualUntil = Date.now() + MANUAL_HOLD; showPage(name, name === 'bus' ? 1 : -1); } },
  plan: () => plan(Date.now()),
  say,
  mood: setMood,
  // e.g. deskbuddy.quotes({ VOO: { c: 612.3, pc: 610, d: 2.3, dp: 0.38 } }, { session: 'regular' })
  quotes(map, status) { Object.assign(quotes, map || {}); if (status) market = status; lastStocksKey = ''; renderStocks(); },
  // e.g. deskbuddy.weather({ weather_code: 61 }) to see the rain look
  weather(patch) { if (wx && wx.current && patch) Object.assign(wx.current, patch); invalidate(); renderWeather(new Date()); tick(); return wx && wx.current; },
  sleep: () => goToSleep(),
  get asleep() { return sleeping; },
  ageAlert(ms) { if (alertFor) alertFor.since -= ms; tick(); }, // pretend "Leave now" has been up for ms longer
};

fitStage();
applyUrlParams();
addBuddy('clock', $('perch-clock'), { mood: 'happy', page: 'clock', wander: true });
addBuddy('card', $('floor-card'), { mood: 'idle', page: 'bus', wander: true });
addBuddy('night', $('perch-night'), { mood: 'sleep' });
addBuddy('weather', $('perch-wx'), { mood: 'idle', page: 'weather', wander: true });
addBuddy('takeover', $('to-track'), { mood: 'run', walking: true });
bindUI();
renderDots();
renderStocks();
watchBattery();
renderBattery();
appCall('setWakeOn', S.wakeOn); // tell the app how to listen for a wake-up
appCall('setAutoUpdate', S.autoUpdate);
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
  placeBuddy(buddies.weather, Math.random() * $('perch-wx').clientWidth, false);
  setTimeout(() => say(page === 'bus' ? 'card' : 'clock', 'Hi!'), 900);
});
