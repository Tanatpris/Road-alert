// Quick logic tests: node test/logic.test.js
const assert = require('assert');
const {
  clampCustomLimit,
  clampWarnMargin,
  computeZone,
  createAlertMachine,
  parseMaxspeed,
  pickLimit,
} = require('../app.js');

// --- Clamping helpers ---
assert.strictEqual(clampCustomLimit('75'), 75);
assert.strictEqual(clampCustomLimit('3'), 10);
assert.strictEqual(clampCustomLimit('300'), 240);
assert.strictEqual(clampCustomLimit('abc', 85), 85);
assert.strictEqual(clampWarnMargin('0'), 0);
assert.strictEqual(clampWarnMargin('10'), 10);
assert.strictEqual(clampWarnMargin('-5'), 0);
assert.strictEqual(clampWarnMargin('99'), 50);

// --- Zones (default warnMargin = 5) ---
assert.strictEqual(computeZone(null, 100, 'normal'), 'lost');
assert.strictEqual(computeZone(80, 100, 'normal'), 'normal');
assert.strictEqual(computeZone(95, 100, 'normal'), 'warn');
assert.strictEqual(computeZone(101, 100, 'warn'), 'over');
assert.strictEqual(computeZone(99, 100, 'over'), 'over', 'visual hysteresis keeps red at 99');
assert.strictEqual(computeZone(98, 100, 'over'), 'warn');
assert.strictEqual(computeZone(94, 100, 'warn'), 'warn');
assert.strictEqual(computeZone(92, 100, 'warn'), 'normal');

// --- Zones (custom warnMargin = 10 and warnMargin = 0) ---
assert.strictEqual(computeZone(89, 100, 'normal', 10), 'normal');
assert.strictEqual(computeZone(90, 100, 'normal', 10), 'warn');
assert.strictEqual(computeZone(89, 100, 'warn', 10), 'warn', 'hysteresis at custom warnMargin=10');
assert.strictEqual(computeZone(87, 100, 'warn', 10), 'normal');
assert.strictEqual(computeZone(99, 100, 'normal', 0), 'normal', 'warnMargin=0 disables amber zone');
assert.strictEqual(computeZone(101, 100, 'normal', 0), 'over');
assert.strictEqual(computeZone(98, 100, 'over', 0), 'normal');

// --- Alerts: 99–101 oscillation must not spam ---
{
  const m = createAlertMachine();
  const sounds = [];
  let t = 0;
  for (const v of [90, 96, 99, 101, 99, 101, 100, 101, 99, 101]) { const s = m.step(v, 100, t); if (s) sounds.push([t, s]); t += 1000; }
  assert.deepStrictEqual(sounds.map((x) => x[1]), ['chime', 'over'], JSON.stringify(sounds));
}

// --- Cooldown repeat while still over ---
{
  const m = createAlertMachine();
  const sounds = [];
  for (let t = 0; t <= 30000; t += 1000) { const s = m.step(110, 100, t); if (s) sounds.push([t, s]); }
  assert.deepStrictEqual(sounds, [[0, 'over'], [12000, 'over-repeat'], [24000, 'over-repeat']]);
}

// --- Re-arm only after dropping >= 4 km/h below the limit ---
{
  const m = createAlertMachine();
  assert.strictEqual(m.step(105, 100, 0), 'over');
  assert.strictEqual(m.step(97, 100, 6000), null);       // not enough drop
  assert.strictEqual(m.step(105, 100, 7000), null);      // still same episode (cooldown not elapsed)
  assert.strictEqual(m.step(95, 100, 8000), null);       // re-armed
  assert.strictEqual(m.step(102, 100, 14000), 'over');   // new episode
  assert.strictEqual(m.step(80, 100, 15000), null);
  assert.strictEqual(m.level, 'none');
  assert.strictEqual(m.step(96, 100, 16000), 'chime');   // warning re-armed after drop of 8+
}

// --- Custom warnMargin = 10 & warnMargin = 0 ---
{
  const m10 = createAlertMachine();
  assert.strictEqual(m10.step(89, 100, 0, 10), null);
  assert.strictEqual(m10.step(90, 100, 1000, 10), 'chime'); // fires 10 km/h before 100
  assert.strictEqual(m10.step(88, 100, 2000, 10), null);    // not yet reset (needs <= 87)
  assert.strictEqual(m10.step(91, 100, 3000, 10), null);    // no duplicate chime
  assert.strictEqual(m10.step(87, 100, 4000, 10), null);    // resets (100 - (10 + 3) = 87)
  assert.strictEqual(m10.step(90, 100, 5000, 10), 'chime'); // chimes again

  const m0 = createAlertMachine();
  assert.strictEqual(m0.step(99, 100, 0, 0), null);         // no early chime when warnMargin=0
  assert.strictEqual(m0.step(100, 100, 1000, 0), null);
  assert.strictEqual(m0.step(101, 100, 2000, 0), 'over');
  assert.strictEqual(m0.step(96, 100, 8000, 0), null);      // resets after >= 4 km/h drop
  assert.strictEqual(m0.level, 'none');
}

// --- maxspeed parsing ---
assert.strictEqual(parseMaxspeed('90'), 90);
assert.strictEqual(parseMaxspeed('60 mph'), 97);
assert.strictEqual(parseMaxspeed('TH:urban'), 80);
assert.strictEqual(parseMaxspeed('80;60'), 80);
assert.strictEqual(parseMaxspeed('none'), null);

// --- Nearest road picking & HIGHWAY_LIMITS fallback ---
{
  const lat = 13.75, lon = 100.5;
  const geom = [{ lat: lat + 0.0002, lon: lon - 0.001 }, { lat: lat + 0.0002, lon: lon + 0.001 }];
  const els = [
    { type: 'way', tags: { highway: 'residential' }, geometry: geom },
    { type: 'way', tags: { highway: 'primary', maxspeed: '90' }, geometry: [{ lat: lat + 0.00003, lon: lon - 0.001 }, { lat: lat + 0.00003, lon: lon + 0.001 }] },
  ];
  assert.deepStrictEqual(pickLimit(els, lat, lon, 90), { value: 90, src: 'osm' });
  assert.deepStrictEqual(pickLimit([els[0]], lat, lon, null), { value: 45, src: 'est' });
  assert.deepStrictEqual(pickLimit([{ type: 'way', tags: { highway: 'motorway_link' }, geometry: geom }], lat, lon, null), { value: 120, src: 'est' });
  assert.deepStrictEqual(pickLimit([{ type: 'way', tags: { highway: 'secondary' }, geometry: geom }], lat, lon, null), { value: 60, src: 'est' });
  assert.deepStrictEqual(pickLimit([{ type: 'way', tags: { highway: 'service' }, geometry: geom }], lat, lon, null), { value: 30, src: 'est' });
  assert.deepStrictEqual(pickLimit([{ type: 'way', tags: { highway: 'road' }, geometry: geom }], lat, lon, null), { value: 80, src: 'est' });
}

console.log('All logic tests passed');
