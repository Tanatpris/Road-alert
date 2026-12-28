/* Road Alert — Smart GPS Speed Limit Alerter (PWA) */
'use strict';

/* ================= Config ================= */
const CFG = {
  WARN_MARGIN: 5,          // warning zone starts this many km/h below the limit
  OVER_RESET_MARGIN: 4,    // over-limit alert re-arms only after dropping to limit - 4
  WARN_RESET_MARGIN: 8,    // warning chime re-arms only after dropping to limit - 8
  VISUAL_HYST: 2,          // km/h needed to leave a color zone (prevents color flicker)
  OVER_COOLDOWN_MS: 12000, // repeat over-limit alert every 12 s while still over
  MIN_REALERT_MS: 5000,    // never fire two over-limit alerts closer than this
  GPS_TIMEOUT_MS: 6000,    // no fix for this long => "waiting for GPS"
  GPS_WEAK_ACCURACY_M: 30,
  MIN_MOVING_KMH: 3,       // below this, show 0 (GPS jitter at standstill)
  SPEED_SMOOTH: 0.6,       // EMA factor for speed (1 = no smoothing)
  OSM_MIN_INTERVAL_MS: 10000,
  OSM_MIN_DISTANCE_M: 120,
  OSM_RADIUS_M: 30,
  SIM_DEFAULT_LIMIT: 90,
};

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const HIGHWAY_RE = '^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|road)$';

// Fallback (estimated) limits by road type when OSM has no maxspeed tag
const ESTIMATED_LIMITS = {
  motorway: 120, motorway_link: 80,
  trunk: 90, trunk_link: 60,
  primary: 90, primary_link: 60,
  secondary: 80, secondary_link: 60,
  tertiary: 80, tertiary_link: 60,
  unclassified: 60, road: 60,
  residential: 50, living_street: 30,
};
const ZONE_LIMITS = { 'th:urban': 80, 'th:rural': 90, 'th:motorway': 120, 'th:living_street': 30 };

/* ================= Pure logic (unit-testable) ================= */

/** Color zone with hysteresis so colors don't flicker around the limit. */
function computeZone(v, limit, prev) {
  if (v == null) return 'lost';
  if (limit == null) return 'normal';
  const wasOver = prev === 'over';
  const wasWarn = prev === 'warn' || wasOver;
  if (v > limit || (wasOver && v > limit - CFG.VISUAL_HYST)) return 'over';
  if (v >= limit - CFG.WARN_MARGIN || (wasWarn && v >= limit - CFG.WARN_MARGIN - CFG.VISUAL_HYST)) return 'warn';
  return 'normal';
}

/**
 * Two-stage alert state machine with hysteresis + cooldown.
 * level: 'none' -> 'warned' (soft chime) -> 'over' (strong alert, repeats on cooldown)
 * Returns the sound to play: null | 'chime' | 'over' | 'over-repeat'
 */
function createAlertMachine() {
  const s = { level: 'none', lastOverAt: -Infinity };
  return {
    get level() { return s.level; },
    step(v, limit, now) {
      if (v == null || limit == null) return null;

      if (v > limit) {
        if (s.level !== 'over') {
          s.level = 'over';
          if (now - s.lastOverAt >= CFG.MIN_REALERT_MS) { s.lastOverAt = now; return 'over'; }
          return null;
        }
        if (now - s.lastOverAt >= CFG.OVER_COOLDOWN_MS) { s.lastOverAt = now; return 'over-repeat'; }
        return null;
      }

      if (s.level === 'over') {
        // Stay armed-down until clearly below the limit (e.g. 99–101 oscillation => silent)
        if (v <= limit - CFG.WARN_RESET_MARGIN) s.level = 'none';
        else if (v <= limit - CFG.OVER_RESET_MARGIN) s.level = 'warned';
        return null;
      }

      if (v >= limit - CFG.WARN_MARGIN) {
        if (s.level === 'none') { s.level = 'warned'; return 'chime'; }
        return null;
      }

      if (s.level === 'warned' && v <= limit - CFG.WARN_RESET_MARGIN) s.level = 'none';
      return null;
    },
  };
}

function parseMaxspeed(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (ZONE_LIMITS[s]) return ZONE_LIMITS[s];
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?/);
  if (!m) return null;
  let v = parseFloat(m[1]);
  if (m[2] === 'mph') v *= 1.609;
  v = Math.round(v);
  return v >= 5 && v <= 200 ? v : null;
}

function distM(lat1, lon1, lat2, lon2) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Pick the nearest road (preferring ones aligned with heading) and derive its limit. */
function pickLimit(elements, lat, lon, heading) {
  const kx = Math.cos(lat * Math.PI / 180) * 111320, ky = 110540;
  let best = null;
  for (const w of elements) {
    if (w.type !== 'way' || !w.geometry || w.geometry.length < 2) continue;
    let minD = Infinity, segBearing = null;
    for (let i = 1; i < w.geometry.length; i++) {
      const ax = (w.geometry[i - 1].lon - lon) * kx, ay = (w.geometry[i - 1].lat - lat) * ky;
      const bx = (w.geometry[i].lon - lon) * kx, by = (w.geometry[i].lat - lat) * ky;
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const px = ax + t * dx, py = ay + t * dy, d = Math.hypot(px, py);
      if (d < minD) { minD = d; segBearing = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360; }
    }
    let score = minD;
    if (heading != null && segBearing != null) {
      let diff = Math.abs(heading - segBearing) % 180;
      diff = Math.min(diff, 180 - diff);
      if (diff > 40) score += 20;
    }
    if (!best || score < best.score) best = { score, tags: w.tags || {} };
  }
  if (!best) return null;
  const t = best.tags;
  let v = parseMaxspeed(t.maxspeed);
  if (v == null) {
    const f = parseMaxspeed(t['maxspeed:forward']), b = parseMaxspeed(t['maxspeed:backward']);
    v = f != null && b != null ? Math.min(f, b) : (f ?? b);
  }
  if (v != null) return { value: v, src: 'osm' };
  const est = ESTIMATED_LIMITS[t.highway];
  return est ? { value: est, src: 'est' } : null;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CFG, computeZone, createAlertMachine, parseMaxspeed, pickLimit, distM };
}

/* ================= App (browser only) ================= */
if (typeof document !== 'undefined') (function app() {
  const $ = (id) => document.getElementById(id);
  const el = {
    start: $('start'), startBtn: $('startBtn'), drive: $('drive'),
    speed: $('speed'), sign: $('sign'), limitVal: $('limitVal'), limitSrc: $('limitSrc'),
    message: $('message'), gpsPill: $('gpsPill'), gpsText: $('gpsText'),
    muteBtn: $('muteBtn'), simBtn: $('simBtn'), simBadge: $('simBadge'),
    simPanel: $('simPanel'), simSlider: $('simSlider'), simOut: $('simOut'),
    limits: $('limits'), themeColor: document.querySelector('meta[name="theme-color"]'),
  };

  const ZONE_BG = { normal: '#000000', lost: '#000000', warn: '#1E1400', over: '#8B0000' };
  const SRC_LABEL = {
    manual: 'ตั้งเอง', osm: 'Auto · แผนที่', est: 'Auto · ประมาณ',
    sim: 'Auto · ทดสอบ', none: 'Auto · ไม่มีข้อมูล',
  };
  const ICON_SOUND = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3Zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4ZM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6Z"/></svg>';
  const ICON_MUTED = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3Zm18.7 1.7-1.4-1.4L18 11.6l-2.3-2.3-1.4 1.4 2.3 2.3-2.3 2.3 1.4 1.4 2.3-2.3 2.3 2.3 1.4-1.4-2.3-2.3 2.3-2.3Z"/></svg>';

  const state = {
    started: false,
    sim: false,
    simSpeed: 0,
    speed: null,           // smoothed km/h; null = no signal
    lastFix: null,         // { lat, lon, t }
    lastFixTime: 0,
    accuracy: null,
    heading: null,
    gpsError: null,
    limitMode: 'auto',     // 'auto' | '60' | '80' | ...
    autoLimit: null,
    autoSource: null,      // 'osm' | 'est'
    pendingAuto: null,
    zone: 'lost',
    muted: localStorage.getItem('ra.muted') === '1',
    wakeLock: null,
    wakeSupported: 'wakeLock' in navigator,
  };
  const alerts = createAlertMachine();

  /* ---------- Audio (Web Audio + Web Speech) ---------- */
  const audio = (() => {
    let ctx = null;
    let thVoice = null, voicesKnown = false;
    const hasSpeech = 'speechSynthesis' in window;

    function loadVoices() {
      if (!hasSpeech) return;
      const vs = speechSynthesis.getVoices();
      if (vs.length) { voicesKnown = true; thVoice = vs.find((v) => /^th/i.test(v.lang)) || null; }
    }
    if (hasSpeech) { loadVoices(); speechSynthesis.addEventListener?.('voiceschanged', loadVoices); }

    function unlock() {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC && !ctx) ctx = new AC();
      if (ctx) {
        if (ctx.state === 'suspended') ctx.resume();
        const src = ctx.createBufferSource();        // silent buffer: iOS unlock
        src.buffer = ctx.createBuffer(1, 1, 22050);
        src.connect(ctx.destination);
        src.start(0);
      }
      if (hasSpeech) {
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        speechSynthesis.speak(u);
      }
    }

    function ready() {
      if (state.muted || !ctx) return false;
      if (ctx.state === 'suspended') ctx.resume();
      return true;
    }

    function tone(freq, start, dur, gain, type = 'sine') {
      const t0 = ctx.currentTime + start;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g).connect(ctx.destination);
      o.start(t0);
      o.stop(t0 + dur + 0.05);
    }

    function speak(thText, enText) {
      if (!hasSpeech || state.muted) return;
      const useEnglish = voicesKnown && !thVoice;
      const u = new SpeechSynthesisUtterance(useEnglish ? enText : thText);
      u.lang = useEnglish ? 'en-US' : 'th-TH';
      if (thVoice && !useEnglish) u.voice = thVoice;
      u.rate = 1.05;
      u.volume = 1;
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    }

    return {
      unlock,
      /** Stage 1: a single soft chime */
      chime() {
        if (!ready()) return;
        tone(1318.5, 0, 0.9, 0.16);
        tone(2637, 0, 0.45, 0.035);
      },
      /** Stage 2: clear two-tone alert + voice */
      over(limit, repeat) {
        if (!ready()) return;
        [[988, 0], [740, 0.24], [988, 0.48], [740, 0.72]].forEach(([f, s]) => tone(f, s, 0.22, 0.35, 'triangle'));
        setTimeout(() => {
          if (repeat) speak('ลดความเร็ว', 'Slow down');
          else speak(`เกินกำหนด ${limit}`, `Speed limit ${limit}`);
        }, 1050);
      },
      /** Tiny tap confirmation (eyes-free feedback) */
      click() {
        if (!ready()) return;
        tone(660, 0, 0.06, 0.12);
      },
    };
  })();

  /* ---------- Limit & speed helpers ---------- */
  function getLimit() {
    if (state.limitMode !== 'auto') return { value: Number(state.limitMode), src: 'manual' };
    if (state.autoLimit != null) return { value: state.autoLimit, src: state.autoSource };
    if (state.sim) return { value: CFG.SIM_DEFAULT_LIMIT, src: 'sim' };
    return { value: null, src: 'none' };
  }

  function displaySpeed() {
    const raw = state.sim ? state.simSpeed : state.speed;
    if (raw == null) return null;
    return raw < CFG.MIN_MOVING_KMH ? 0 : Math.round(raw);
  }

  /* ---------- Main update loop ---------- */
  function update() {
    if (!state.started) return;
    const v = displaySpeed();
    const lim = getLimit();
    state.zone = computeZone(v, lim.value, state.zone);
    const sound = alerts.step(v, lim.value, Date.now());
    if (sound === 'chime') audio.chime();
    else if (sound === 'over') audio.over(lim.value, false);
    else if (sound === 'over-repeat') audio.over(lim.value, true);
    render(v, lim);
  }

  function render(v, lim) {
    el.drive.dataset.zone = state.zone;
    el.speed.textContent = v == null ? '--' : String(v);
    if (el.themeColor) el.themeColor.content = ZONE_BG[state.zone];

    if (lim.value == null) {
      el.sign.dataset.state = 'unknown';
      el.sign.dataset.digits = '1';
      el.limitVal.textContent = '?';
    } else {
      el.sign.dataset.state = 'known';
      el.sign.dataset.digits = String(String(lim.value).length);
      el.limitVal.textContent = String(lim.value);
    }
    el.limitSrc.textContent = SRC_LABEL[lim.src] || '';

    // GPS status pill
    let gps, gpsText;
    if (state.sim) { gps = 'sim'; gpsText = 'จำลอง'; }
    else if (state.speed == null) { gps = 'lost'; gpsText = 'ไม่มี GPS'; }
    else if (state.accuracy != null && state.accuracy > CFG.GPS_WEAK_ACCURACY_M) { gps = 'weak'; gpsText = 'GPS อ่อน'; }
    else { gps = 'ok'; gpsText = 'GPS'; }
    el.gpsPill.dataset.gps = gps;
    el.gpsText.textContent = gpsText;

    // One status line, highest priority first
    let msg = '';
    if (!state.sim && state.gpsError) msg = state.gpsError;
    else if (v == null) msg = 'รอสัญญาณ GPS';
    else if (state.zone === 'over') msg = 'เกินกำหนด! ลดความเร็ว';
    else if (state.zone === 'warn') msg = 'ใกล้ถึงลิมิต';
    else if (lim.value == null) msg = 'ไม่มีข้อมูลลิมิต · แตะเลือกด้านล่าง';
    else if (!state.wakeSupported) msg = 'เบราว์เซอร์นี้ไม่รองรับกันจอดับ';
    if (el.message.textContent !== msg) el.message.textContent = msg;

    for (const b of el.limits.querySelectorAll('button')) {
      const active = b.dataset.limit === String(state.limitMode);
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    }

    el.muteBtn.innerHTML = state.muted ? ICON_MUTED : ICON_SOUND;
    el.muteBtn.setAttribute('aria-pressed', String(state.muted));
    el.simBtn.setAttribute('aria-pressed', String(state.sim));
    el.simBadge.hidden = !state.sim;
    el.simPanel.hidden = !state.sim;
  }

  /* ---------- GPS ---------- */
  function startGps() {
    if (!window.isSecureContext) { state.gpsError = 'ต้องเปิดผ่าน HTTPS เพื่อใช้ GPS'; return; }
    if (!('geolocation' in navigator)) { state.gpsError = 'อุปกรณ์นี้ไม่รองรับ GPS'; return; }
    navigator.geolocation.watchPosition(onPosition, onPositionError, {
      enableHighAccuracy: true, maximumAge: 0, timeout: 15000,
    });
  }

  function onPosition(p) {
    const { latitude: lat, longitude: lon, speed, accuracy, heading } = p.coords;
    const t = p.timestamp || Date.now();
    let kmh = null;

    if (speed != null && !Number.isNaN(speed) && speed >= 0) {
      kmh = speed * 3.6;                         // Doppler speed from the GPS chip
    } else if (state.lastFix && accuracy <= CFG.GPS_WEAK_ACCURACY_M) {
      const dt = (t - state.lastFix.t) / 1000;   // fallback: distance / time
      if (dt >= 0.5 && dt <= 10) kmh = (distM(state.lastFix.lat, state.lastFix.lon, lat, lon) / dt) * 3.6;
    }

    if (kmh != null) {
      state.speed = state.speed == null ? kmh : state.speed + CFG.SPEED_SMOOTH * (kmh - state.speed);
    }
    if (heading != null && !Number.isNaN(heading) && (state.speed ?? 0) > 5) state.heading = heading;

    state.lastFix = { lat, lon, t };
    state.lastFixTime = Date.now();
    state.accuracy = accuracy;
    state.gpsError = null;

    maybeQueryLimit(lat, lon);
    update();
  }

  function onPositionError(err) {
    if (err.code === 1) state.gpsError = 'ไม่ได้รับสิทธิ์ GPS · เปิดสิทธิ์ตำแหน่งในการตั้งค่า';
    // timeout / unavailable: the watchdog shows "รอสัญญาณ GPS"
    update();
  }

  // Watchdog: drives cooldown repeats and detects signal loss (tunnels etc.)
  setInterval(() => {
    if (!state.started) return;
    if (!state.sim && state.speed != null && Date.now() - state.lastFixTime > CFG.GPS_TIMEOUT_MS) {
      state.speed = null;    // never keep showing a stale speed
      state.lastFix = null;
    }
    update();
  }, 1000);

  /* ---------- Auto speed limit (OpenStreetMap / Overpass) ---------- */
  const osm = { busy: false, lastAt: 0, lat: null, lon: null };

  function maybeQueryLimit(lat, lon, force = false) {
    if (state.limitMode !== 'auto' || osm.busy || !navigator.onLine) return;
    const now = Date.now();
    if (!force) {
      if (now - osm.lastAt < CFG.OSM_MIN_INTERVAL_MS) return;
      const moved = osm.lat == null ? Infinity : distM(lat, lon, osm.lat, osm.lon);
      if (moved < CFG.OSM_MIN_DISTANCE_M && now - osm.lastAt < 60000) return;
    }
    osm.busy = true;
    osm.lastAt = now;
    fetchLimit(lat, lon, state.heading)
      .then((res) => { osm.lat = lat; osm.lon = lon; applyAutoLimit(res); update(); })
      .catch(() => { /* keep last known limit; retry on next interval */ })
      .finally(() => { osm.busy = false; });
  }

  async function fetchLimit(lat, lon, heading) {
    const q = `[out:json][timeout:8];way(around:${CFG.OSM_RADIUS_M},${lat.toFixed(6)},${lon.toFixed(6)})[highway~"${HIGHWAY_RE}"];out tags geom;`;
    for (const ep of OVERPASS_ENDPOINTS) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      try {
        const res = await fetch(ep, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(q),
          signal: ctrl.signal,
        });
        if (!res.ok) continue;
        const data = await res.json();
        return pickLimit(data.elements || [], lat, lon, heading);
      } catch (_) { /* try next endpoint */ } finally { clearTimeout(timer); }
    }
    throw new Error('Overpass unavailable');
  }

  // A changed limit must be seen twice in a row (avoids jumping at intersections/overpasses)
  function applyAutoLimit(res) {
    if (!res) return; // no road nearby: keep the previous limit
    const accept = state.autoLimit == null || res.value === state.autoLimit ||
      (state.pendingAuto && state.pendingAuto.value === res.value);
    if (accept) {
      state.autoLimit = res.value;
      state.autoSource = res.src;
      state.pendingAuto = null;
    } else {
      state.pendingAuto = res;
    }
  }

  /* ---------- Screen Wake Lock ---------- */
  async function requestWakeLock() {
    if (!state.wakeSupported) return;
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
    } catch (_) { /* e.g. low battery mode — try again on next visibility change */ }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !state.started) return;
    if (!state.wakeLock || state.wakeLock.released) requestWakeLock();
    update();
  });

  /* ---------- Interactions ---------- */
  el.startBtn.addEventListener('click', () => {
    // All three must happen inside this single user gesture
    audio.unlock();
    startGps();
    requestWakeLock();
    state.started = true;
    el.start.hidden = true;
    el.drive.hidden = false;
    update();
  });

  el.limits.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-limit]');
    if (!b) return;
    state.limitMode = b.dataset.limit;
    audio.click();
    if (state.limitMode === 'auto' && state.lastFix) maybeQueryLimit(state.lastFix.lat, state.lastFix.lon, true);
    update();
  });

  el.muteBtn.addEventListener('click', () => {
    state.muted = !state.muted;
    localStorage.setItem('ra.muted', state.muted ? '1' : '0');
    if (state.muted && 'speechSynthesis' in window) speechSynthesis.cancel();
    audio.click();
    update();
  });

  el.simBtn.addEventListener('click', () => {
    state.sim = !state.sim;
    state.simSpeed = Number(el.simSlider.value);
    update();
  });

  el.simSlider.addEventListener('input', () => {
    state.simSpeed = Number(el.simSlider.value);
    el.simOut.textContent = el.simSlider.value;
    update();
  });

  /* ---------- PWA ---------- */
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
})();
