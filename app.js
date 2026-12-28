/* Road Alert — Smart GPS Speed Limit Alerter (PWA) */
'use strict';

/* ================= Config ================= */
const CFG = {
  WARN_MARGIN: 5,          // default warning margin (km/h below limit); user-configurable 0..50
  OVER_RESET_MARGIN: 4,    // over-limit alert re-arms only after dropping to limit - 4
  WARN_RESET_EXTRA: 3,     // warning chime re-arms after dropping this many km/h below warn threshold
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
  MIN_CUSTOM_LIMIT: 10,
  MAX_CUSTOM_LIMIT: 240,
  MAX_WARN_MARGIN: 50,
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

function clampCustomLimit(val, fallback = 80) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(CFG.MAX_CUSTOM_LIMIT, Math.max(CFG.MIN_CUSTOM_LIMIT, n));
}

function clampWarnMargin(val, fallback = CFG.WARN_MARGIN) {
  if (val === '' || val == null) return fallback;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(CFG.MAX_WARN_MARGIN, Math.max(0, n));
}

/** Color zone with hysteresis so colors don't flicker around the limit. */
function computeZone(v, limit, prev, warnMargin = CFG.WARN_MARGIN) {
  if (v == null) return 'lost';
  if (limit == null) return 'normal';
  const wm = Math.max(0, warnMargin);
  const wasOver = prev === 'over';
  const wasWarn = prev === 'warn' || wasOver;
  if (v > limit || (wasOver && v > limit - CFG.VISUAL_HYST)) return 'over';
  if (wm > 0 && (v >= limit - wm || (wasWarn && v >= limit - wm - CFG.VISUAL_HYST))) return 'warn';
  return 'normal';
}

/**
 * Two-stage alert state machine with hysteresis + cooldown.
 * level: 'none' -> 'warned' (soft chime) -> 'over' (strong alert, repeats on cooldown)
 * warnMargin = 0 disables the early warning chime stage cleanly.
 * Returns the sound to play: null | 'chime' | 'over' | 'over-repeat'
 */
function createAlertMachine() {
  const s = { level: 'none', lastOverAt: -Infinity };
  return {
    get level() { return s.level; },
    reset() { s.level = 'none'; },
    step(v, limit, now, warnMargin = CFG.WARN_MARGIN) {
      if (v == null || limit == null) return null;
      const wm = Math.max(0, warnMargin);
      const warnReset = wm > 0 ? Math.max(CFG.OVER_RESET_MARGIN + 1, wm + CFG.WARN_RESET_EXTRA) : CFG.OVER_RESET_MARGIN;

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
        if (wm <= 0) {
          if (v <= limit - CFG.OVER_RESET_MARGIN) s.level = 'none';
        } else if (v <= limit - warnReset) {
          s.level = 'none';
        } else if (v <= limit - CFG.OVER_RESET_MARGIN) {
          s.level = 'warned';
        }
        return null;
      }

      if (wm > 0 && v >= limit - wm) {
        if (s.level === 'none') { s.level = 'warned'; return 'chime'; }
        return null;
      }

      if (s.level === 'warned' && (wm <= 0 || v <= limit - warnReset)) s.level = 'none';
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
  module.exports = {
    CFG,
    clampCustomLimit,
    clampWarnMargin,
    computeZone,
    createAlertMachine,
    parseMaxspeed,
    pickLimit,
    distM,
  };
}

/* ================= App (browser only) ================= */
if (typeof document !== 'undefined') (function app() {
  const $ = (id) => document.getElementById(id);
  const el = {
    start: $('start'), startBtn: $('startBtn'), drive: $('drive'),
    speed: $('speed'), sign: $('sign'), limitVal: $('limitVal'), limitSrc: $('limitSrc'),
    message: $('message'), gpsPill: $('gpsPill'), gpsText: $('gpsText'),
    pipBtn: $('pipBtn'), settingsBtn: $('settingsBtn'),
    muteBtn: $('muteBtn'), simBtn: $('simBtn'),
    simPanel: $('simPanel'), simSlider: $('simSlider'), simOut: $('simOut'),
    limits: $('limits'), customLimitBtn: $('customLimitBtn'),
    settingsModal: $('settingsModal'), customLimitInput: $('customLimitInput'),
    applyCustomBtn: $('applyCustomBtn'), warnPresets: $('warnPresets'),
    warnMarginInput: $('warnMarginInput'), warnPreview: $('warnPreview'),
    sheetPipBtn: $('sheetPipBtn'), bgHint: $('bgHint'),
    stopDriveBtn: $('stopDriveBtn'), closeSettingsBtn: $('closeSettingsBtn'),
    pipCanvas: $('pipCanvas'), pipVideo: $('pipVideo'),
    themeColor: document.querySelector('meta[name="theme-color"]'),
  };

  const IS_NATIVE = typeof window !== 'undefined' && Boolean(window.AndroidBridge);

  const ZONE_BG = { normal: '#000000', lost: '#000000', warn: '#1E1400', over: '#8B0000' };
  const SRC_LABEL = {
    manual: 'ตั้งเอง', osm: 'Auto · แผนที่', est: 'Auto · ประมาณ',
    sim: 'Auto · ทดสอบ', none: 'Auto · ไม่มีข้อมูล',
  };
  const ICON_SOUND = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3Zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4ZM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6Z"/></svg>';
  const ICON_MUTED = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3Zm18.7 1.7-1.4-1.4L18 11.6l-2.3-2.3-1.4 1.4 2.3 2.3-2.3 2.3 1.4 1.4 2.3-2.3 2.3 2.3 1.4-1.4-2.3-2.3 2.3-2.3Z"/></svg>';

  const savedCustom = localStorage.getItem('ra.customLimit');
  const savedWarn = localStorage.getItem('ra.warnMargin');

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
    notice: '',            // transient feedback (e.g. PiP unsupported)
    noticeUntil: 0,
    limitMode: 'auto',     // 'auto' | 'custom' | '60' | '80' | ...
    customLimit: savedCustom != null ? clampCustomLimit(savedCustom, 80) : null,
    warnMargin: savedWarn != null ? clampWarnMargin(savedWarn, CFG.WARN_MARGIN) : CFG.WARN_MARGIN,
    autoLimit: null,
    autoSource: null,      // 'osm' | 'est'
    pendingAuto: null,
    zone: 'lost',
    muted: localStorage.getItem('ra.muted') === '1',
    pipActive: false,
    wakeLock: null,
    wakeSupported: IS_NATIVE || ('wakeLock' in navigator),
  };
  const alerts = createAlertMachine();

  function nativeConfigPayload() {
    let manualLimit = null;
    if (state.limitMode === 'custom') manualLimit = state.customLimit ?? 80;
    else if (state.limitMode !== 'auto') manualLimit = Number(state.limitMode);
    return JSON.stringify({
      limitMode: state.limitMode,
      manualLimit,
      warnMargin: state.warnMargin,
      muted: state.muted,
      sim: state.sim,
      simSpeed: state.simSpeed,
    });
  }

  function syncNative() {
    if (!IS_NATIVE || !state.started) return;
    try { window.AndroidBridge.syncConfig(nativeConfigPayload()); } catch (_) {}
  }

  function showNotice(text, ms = 5000) {
    state.notice = text;
    state.noticeUntil = Date.now() + ms;
    update();
  }

  /* ---------- Audio (Web Audio tones only — no speech/TTS, plus Sub-audible Keep-Alive) ---------- */
  const audio = (() => {
    let ctx = null;
    let keepAliveStarted = false;

    function startKeepAlive() {
      if (!ctx || keepAliveStarted) return;
      try {
        // Ultra-quiet oscillator keeps AudioContext active in background/PiP without pausing music/Maps voice
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 1;
        gain.gain.value = 0.00001;
        osc.connect(gain).connect(ctx.destination);
        osc.start();
        keepAliveStarted = true;
      } catch (_) { /* ignore */ }
    }

    function unlock() {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC && !ctx) {
        ctx = new AC();
        ctx.addEventListener?.('statechange', () => {
          if (state.started && ctx.state === 'suspended') ctx.resume().catch(() => {});
        });
      }
      if (ctx) {
        if (ctx.state === 'suspended') ctx.resume();
        const src = ctx.createBufferSource();        // silent buffer: iOS unlock
        src.buffer = ctx.createBuffer(1, 1, 22050);
        src.connect(ctx.destination);
        src.start(0);
        startKeepAlive();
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

    return {
      unlock,
      /** Stage 1 (Approaching limit): single soft chime */
      chime() {
        if (!ready()) return;
        tone(1318.5, 0, 0.75, 0.16, 'sine');
        tone(2637, 0, 0.35, 0.035, 'sine');
      },
      /** Stage 2 (Over limit): clear automotive alert beeps, no voice */
      over(repeat = false) {
        if (!ready()) return;
        const pattern = repeat
          ? [[1046.5, 0], [880, 0.22]]
          : [[1046.5, 0], [1046.5, 0.2], [1318.5, 0.4]];
        for (const [f, s] of pattern) {
          tone(f, s, 0.16, 0.34, 'triangle');
          tone(f * 2, s, 0.12, 0.08, 'sine');
        }
      },
      /** Tiny tap confirmation (eyes-free feedback) */
      click() {
        if (IS_NATIVE) {
          if (!state.muted) {
            try { window.AndroidBridge.playClick(); } catch (_) {}
          }
          return;
        }
        if (!ready()) return;
        tone(660, 0, 0.06, 0.12, 'sine');
      },
    };
  })();

  /* ---------- Picture-in-Picture (PiP) Floating HUD for Google Maps ---------- */
  const pip = (() => {
    const canvas = el.pipCanvas || document.createElement('canvas');
    canvas.width = 380;
    canvas.height = 200;
    const c = canvas.getContext('2d');
    let streamAttached = false;
    const isIOSStandalone = Boolean(window.navigator.standalone);

    function hasWebkitPip() {
      return Boolean(
        el.pipVideo &&
        typeof el.pipVideo.webkitSupportsPresentationMode === 'function' &&
        el.pipVideo.webkitSupportsPresentationMode('picture-in-picture') &&
        typeof el.pipVideo.webkitSetPresentationMode === 'function'
      );
    }

    function hasStdPip() {
      return Boolean(el.pipVideo && document.pictureInPictureEnabled && el.pipVideo.requestPictureInPicture);
    }

    function supported() {
      if (!c || typeof canvas.captureStream !== 'function' || !el.pipVideo) return false;
      return hasStdPip() || hasWebkitPip();
    }

    function draw(v, lim) {
      if (!c) return;
      const W = canvas.width, H = canvas.height;
      c.fillStyle = ZONE_BG[state.zone] || '#000000';
      c.fillRect(0, 0, W, H);

      if (state.zone === 'warn' || state.zone === 'over') {
        c.strokeStyle = state.zone === 'over' ? '#FF1744' : '#FFB300';
        c.lineWidth = 12;
        c.strokeRect(6, 6, W - 12, H - 12);
      }

      // Traffic speed-limit sign on the left
      const cx = 86, cy = 100, r = 56;
      c.beginPath();
      c.arc(cx, cy, r, 0, Math.PI * 2);
      c.fillStyle = '#FFFFFF';
      c.fill();
      c.lineWidth = 14;
      c.strokeStyle = lim.value == null ? '#6B6B6B' : '#D50000';
      c.stroke();

      const limText = lim.value == null ? '?' : String(lim.value);
      c.fillStyle = lim.value == null ? '#6B6B6B' : '#000000';
      c.font = `800 ${limText.length >= 3 ? 38 : 46}px system-ui, -apple-system, "Segoe UI", Arial, sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(limText, cx, cy + 2);

      // Primary speed readout on the right
      const speedText = v == null ? '--' : String(v);
      c.fillStyle = state.zone === 'warn' ? '#FFC233' : (state.zone === 'lost' ? '#666666' : '#FFFFFF');
      c.font = '800 96px system-ui, -apple-system, "Segoe UI", Arial, sans-serif';
      c.fillText(speedText, 265, 92);

      let sub = 'km/h';
      if (state.zone === 'over') sub = 'เกินกำหนด!';
      else if (state.zone === 'warn') sub = 'ใกล้ถึงลิมิต';
      else if (v == null) sub = 'รอสัญญาณ GPS';
      c.fillStyle = state.zone === 'warn' ? '#FFB300' : 'rgba(255,255,255,0.75)';
      c.font = '700 22px system-ui, -apple-system, "Segoe UI", Arial, sans-serif';
      c.fillText(sub, 265, 158);
    }

    function warmup() {
      if (!supported()) return;
      try {
        draw(displaySpeed(), getLimit());
        if (!streamAttached) {
          el.pipVideo.srcObject = canvas.captureStream(2);
          streamAttached = true;
        }
        // Keep video playing muted so readyState >= 2 and PiP can fire synchronously on tap (required by iOS WebKit)
        const p = el.pipVideo.play();
        if (p && p.catch) p.catch(() => {});
      } catch (_) { /* ignore */ }
    }

    function failNotice() {
      if (isIOSStandalone) {
        showNotice('บน iPhone หากเพิ่มลงหน้าจอหลักจะเปิดหน้าต่างลอยไม่ได้ · ให้เปิดในแอป Safari โดยตรง', 7000);
      } else {
        showNotice('เปิดหน้าต่างลอยไม่ได้ · บน Android แนะนำใช้โหมดแบ่งหน้าจอคู่กับแผนที่', 6000);
      }
    }

    function toggle() {
      if (IS_NATIVE) {
        try { window.AndroidBridge.togglePip(); } catch (_) {}
        return;
      }
      if (!supported()) {
        failNotice();
        return;
      }
      try {
        if (document.pictureInPictureElement) {
          document.exitPictureInPicture().catch(() => {});
          return;
        }
        if (el.pipVideo.webkitPresentationMode === 'picture-in-picture') {
          el.pipVideo.webkitSetPresentationMode('inline');
          return;
        }
        if (!streamAttached) {
          draw(displaySpeed(), getLimit());
          el.pipVideo.srcObject = canvas.captureStream(2);
          streamAttached = true;
        }
        draw(displaySpeed(), getLimit());
        if (el.pipVideo.paused) {
          const p = el.pipVideo.play();
          if (p && p.catch) p.catch(() => {});
        }
        // Must invoke synchronously inside user tap without awaiting play() first (iOS Safari requirement)
        if (hasWebkitPip()) {
          el.pipVideo.webkitSetPresentationMode('picture-in-picture');
        } else if (hasStdPip()) {
          el.pipVideo.requestPictureInPicture().catch(failNotice);
        }
      } catch (_) {
        failNotice();
      }
    }

    if (el.pipVideo) {
      el.pipVideo.addEventListener('enterpictureinpicture', () => {
        state.pipActive = true;
        draw(displaySpeed(), getLimit());
        update();
      });
      el.pipVideo.addEventListener('leavepictureinpicture', () => {
        state.pipActive = false;
        update();
      });
      el.pipVideo.addEventListener('webkitpresentationmodechanged', () => {
        state.pipActive = el.pipVideo.webkitPresentationMode === 'picture-in-picture';
        update();
      });
    }

    return { supported, draw, warmup, toggle };
  })();

  /* ---------- Limit & speed helpers ---------- */
  function getLimit() {
    if (state.limitMode === 'custom') {
      return { value: state.customLimit ?? 80, src: 'manual' };
    }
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
    state.zone = computeZone(v, lim.value, state.zone, state.warnMargin);
    if (!IS_NATIVE) {
      const sound = alerts.step(v, lim.value, Date.now(), state.warnMargin);
      if (sound === 'chime') audio.chime();
      else if (sound === 'over') audio.over(false);
      else if (sound === 'over-repeat') audio.over(true);
    }
    render(v, lim);
    if (!IS_NATIVE) pip.draw(v, lim);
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
    const baseSrc = SRC_LABEL[lim.src] || '';
    const warnTag = state.warnMargin > 0 ? `เตือน −${state.warnMargin}` : 'เตือนเมื่อเกิน';
    el.limitSrc.textContent = baseSrc ? `${baseSrc} · ${warnTag}` : warnTag;

    // GPS status pill
    let gps, gpsText;
    if (state.sim) { gps = 'sim'; gpsText = 'ทดสอบ'; }
    else if (state.speed == null) { gps = 'lost'; gpsText = 'ไม่มี GPS'; }
    else if (state.accuracy != null && state.accuracy > CFG.GPS_WEAK_ACCURACY_M) { gps = 'weak'; gpsText = 'GPS อ่อน'; }
    else { gps = 'ok'; gpsText = 'GPS'; }
    el.gpsPill.dataset.gps = gps;
    el.gpsText.textContent = gpsText;

    // One status line, highest priority first
    let msg = '';
    if (state.notice && Date.now() < state.noticeUntil) msg = state.notice;
    else if (!state.sim && state.gpsError) msg = state.gpsError;
    else if (v == null) msg = 'รอสัญญาณ GPS';
    else if (state.zone === 'over') msg = 'เกินกำหนด! ลดความเร็ว';
    else if (state.zone === 'warn') msg = `ใกล้ถึงลิมิต (อีก ${Math.max(0, (lim.value ?? 0) - v)} km/h)`;
    else if (lim.value == null) msg = 'ไม่มีข้อมูลลิมิต · แตะป้ายหรือปุ่มด้านล่าง';
    else if (IS_NATIVE) msg = 'ทำงานเบื้องหลังอัตโนมัติ · สลับไปเปิดแผนที่ได้';
    else if (state.pipActive) msg = 'โหมดหน้าต่างลอยทำงานอยู่ · เปิดแผนที่ได้';
    else if (!state.wakeSupported) msg = 'เบราว์เซอร์นี้ไม่รองรับกันจอดับ';
    if (el.message.textContent !== msg) el.message.textContent = msg;

    el.customLimitBtn.textContent = state.customLimit != null ? `เอง ${state.customLimit}` : 'กำหนดเอง';

    for (const b of el.limits.querySelectorAll('button')) {
      const active = b.dataset.limit === String(state.limitMode);
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    }

    el.muteBtn.innerHTML = state.muted ? ICON_MUTED : ICON_SOUND;
    el.muteBtn.setAttribute('aria-pressed', String(state.muted));
    el.pipBtn.setAttribute('aria-pressed', String(state.pipActive));
    el.simBtn.setAttribute('aria-pressed', String(state.sim));
    el.simPanel.hidden = !state.sim;
  }

  /* ---------- Settings Sheet (Custom Limit & Early Warning Config) ---------- */
  function draftCustomValue() {
    return clampCustomLimit(el.customLimitInput.value, state.customLimit ?? getLimit().value ?? 80);
  }

  function syncSettingsUI() {
    const draftLim = draftCustomValue();
    el.applyCustomBtn.textContent = `ใช้ลิมิต ${draftLim} km/h`;

    for (const b of el.warnPresets.querySelectorAll('button[data-warn]')) {
      const active = Number(b.dataset.warn) === state.warnMargin;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    }

    const refLimit = getLimit().value ?? draftLim;
    if (state.warnMargin <= 0) {
      el.warnPreview.textContent = `ตัวอย่างลิมิต ${refLimit}: ไม่เตือนล่วงหน้า · ร้องเตือนเมื่อเกิน ${refLimit} km/h`;
    } else {
      const warnAt = Math.max(0, refLimit - state.warnMargin);
      el.warnPreview.textContent = `ตัวอย่างลิมิต ${refLimit}: เตือนเบาๆ ที่ ${warnAt} km/h · เตือนเกินที่ >${refLimit} km/h`;
    }

    el.sheetPipBtn.textContent = state.pipActive
      ? 'ปิดหน้าต่างลอย (PiP)'
      : 'เปิดหน้าต่างลอย (PiP) ทับแผนที่';
    if (el.bgHint && IS_NATIVE) {
      el.bgHint.textContent = 'แอปทำงานเบื้องหลังอัตโนมัติ! สลับไปเปิด Google Maps เต็มจอหรือปิดหน้าจอได้เลย';
    }
    if (el.stopDriveBtn) {
      el.stopDriveBtn.hidden = !IS_NATIVE;
    }
  }

  function openSettings() {
    const initial = state.customLimit ?? getLimit().value ?? 80;
    el.customLimitInput.value = String(clampCustomLimit(initial, 80));
    el.warnMarginInput.value = String(state.warnMargin);
    syncSettingsUI();
    el.settingsModal.hidden = false;
  }

  function closeSettings() {
    // Persist any valid edits made to warnMarginInput before closing
    setWarnMargin(clampWarnMargin(el.warnMarginInput.value, state.warnMargin));
    if (state.limitMode === 'custom') {
      const val = draftCustomValue();
      state.customLimit = val;
      localStorage.setItem('ra.customLimit', String(val));
    }
    el.settingsModal.hidden = true;
    syncNative();
    update();
  }

  function applyCustomLimit() {
    const val = draftCustomValue();
    state.customLimit = val;
    state.limitMode = 'custom';
    localStorage.setItem('ra.customLimit', String(val));
    alerts.reset();
    audio.click();
    el.settingsModal.hidden = true;
    syncNative();
    update();
  }

  function setWarnMargin(val) {
    const wm = clampWarnMargin(val, state.warnMargin);
    state.warnMargin = wm;
    el.warnMarginInput.value = String(wm);
    localStorage.setItem('ra.warnMargin', String(wm));
    syncSettingsUI();
    syncNative();
    update();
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

  // Watchdog: drives cooldown repeats, refreshes PiP HUD, and detects signal loss
  setInterval(() => {
    if (!state.started) return;
    if (!IS_NATIVE && !state.sim && state.speed != null && Date.now() - state.lastFixTime > CFG.GPS_TIMEOUT_MS) {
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
    if (!state.started) return;
    if (document.visibilityState === 'visible') {
      if (!state.wakeLock || state.wakeLock.released) requestWakeLock();
      update();
    }
  });

  /* ---------- Interactions ---------- */
  el.startBtn.addEventListener('click', () => {
    state.started = true;
    el.start.hidden = true;
    el.drive.hidden = false;
    if (IS_NATIVE) {
      try { window.AndroidBridge.startDriving(nativeConfigPayload()); } catch (_) {}
    } else {
      // Browser PWA: unlock audio, request GPS & Screen Wake Lock inside this single tap
      audio.unlock();
      startGps();
      requestWakeLock();
      pip.warmup();
    }
    update();
  });

  if (el.stopDriveBtn) {
    el.stopDriveBtn.addEventListener('click', () => {
      audio.click();
      el.settingsModal.hidden = true;
      if (IS_NATIVE) {
        try { window.AndroidBridge.stopDriving(); } catch (_) {}
      }
    });
  }

  el.limits.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-limit]');
    if (!b) return;
    const mode = b.dataset.limit;
    if (mode === 'custom') {
      // If not set yet, or already on custom, open settings sheet to enter/change the number
      if (state.customLimit == null || state.limitMode === 'custom') {
        audio.click();
        openSettings();
        return;
      }
    }
    state.limitMode = mode;
    alerts.reset();
    audio.click();
    syncNative();
    if (!IS_NATIVE && state.limitMode === 'auto' && state.lastFix) {
      maybeQueryLimit(state.lastFix.lat, state.lastFix.lon, true);
    }
    update();
  });

  // Tapping the speed limit sign or settings icon opens the custom limit & warning sheet
  el.sign.addEventListener('click', () => { audio.click(); openSettings(); });
  el.settingsBtn.addEventListener('click', () => { audio.click(); openSettings(); });
  el.closeSettingsBtn.addEventListener('click', () => { audio.click(); closeSettings(); });
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettings();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.settingsModal.hidden) closeSettings();
  });

  // Custom limit stepper & input
  el.settingsModal.addEventListener('click', (e) => {
    const limitStep = e.target.closest('button[data-limit-step]');
    if (limitStep) {
      const next = clampCustomLimit(draftCustomValue() + Number(limitStep.dataset.limitStep), 80);
      el.customLimitInput.value = String(next);
      audio.click();
      syncSettingsUI();
      return;
    }
    const warnStep = e.target.closest('button[data-warn-step]');
    if (warnStep) {
      audio.click();
      setWarnMargin(state.warnMargin + Number(warnStep.dataset.warnStep));
      return;
    }
    const warnPreset = e.target.closest('button[data-warn]');
    if (warnPreset) {
      audio.click();
      setWarnMargin(Number(warnPreset.dataset.warn));
    }
  });

  el.customLimitInput.addEventListener('input', syncSettingsUI);
  el.customLimitInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); applyCustomLimit(); }
  });
  el.applyCustomBtn.addEventListener('click', applyCustomLimit);

  el.warnMarginInput.addEventListener('input', () => {
    if (el.warnMarginInput.value === '') return;
    const wm = clampWarnMargin(el.warnMarginInput.value, state.warnMargin);
    state.warnMargin = wm;
    localStorage.setItem('ra.warnMargin', String(wm));
    syncSettingsUI();
    syncNative();
    update();
  });
  el.warnMarginInput.addEventListener('blur', () => setWarnMargin(el.warnMarginInput.value));

  // Picture-in-Picture buttons (topbar + inside settings sheet)
  el.pipBtn.addEventListener('click', () => { audio.click(); pip.toggle(); });
  el.sheetPipBtn.addEventListener('click', () => {
    audio.click();
    el.settingsModal.hidden = true;
    pip.toggle();
  });

  el.muteBtn.addEventListener('click', () => {
    state.muted = !state.muted;
    localStorage.setItem('ra.muted', state.muted ? '1' : '0');
    syncNative();
    audio.click();
    update();
  });

  el.simBtn.addEventListener('click', () => {
    state.sim = !state.sim;
    state.simSpeed = Number(el.simSlider.value);
    syncNative();
    update();
  });

  el.simSlider.addEventListener('input', () => {
    state.simSpeed = Number(el.simSlider.value);
    el.simOut.textContent = el.simSlider.value;
    syncNative();
    update();
  });

  /* ---------- Native Android ForegroundService Callbacks ---------- */
  if (IS_NATIVE) {
    window.__onNativeState = (s) => {
      if (!s) return;
      state.speed = typeof s.speed === 'number' ? s.speed : null;
      state.accuracy = typeof s.accuracy === 'number' ? s.accuracy : null;
      state.autoLimit = typeof s.autoLimit === 'number' ? s.autoLimit : null;
      state.autoSource = typeof s.autoSource === 'string' ? s.autoSource : null;
      state.gpsError = null;
      if (!state.started && s.running) {
        state.started = true;
        el.start.hidden = true;
        el.drive.hidden = false;
      }
      update();
    };
    window.__onNativeGpsDenied = () => {
      state.gpsError = 'ไม่ได้รับสิทธิ์ GPS · เปิดสิทธิ์ตำแหน่งในการตั้งค่าแอป';
      update();
    };
    window.__onNativePip = (active) => {
      state.pipActive = Boolean(active);
      update();
    };
    window.__onNativeStopped = () => {
      state.started = false;
      state.speed = null;
      el.settingsModal.hidden = true;
      el.drive.hidden = true;
      el.start.hidden = false;
    };
    try {
      if (window.AndroidBridge.isServiceRunning()) {
        state.started = true;
        el.start.hidden = true;
        el.drive.hidden = false;
        syncNative();
        update();
      }
    } catch (_) {}
  }

  /* ---------- PWA ---------- */
  if (!IS_NATIVE && 'serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
})();
