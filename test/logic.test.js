// Quick logic tests: node test/logic.test.js
const assert = require('assert');
const { computeZone, createAlertMachine, parseMaxspeed, pickLimit } = require('../app.js');

// --- Zones ---
assert.strictEqual(computeZone(null, 100, 'normal'), 'lost');
assert.strictEqual(computeZone(80, 100, 'normal'), 'normal');
assert.strictEqual(computeZone(95, 100, 'normal'), 'warn');
assert.strictEqual(computeZone(101, 100, 'warn'), 'over');
assert.strictEqual(computeZone(99, 100, 'over'), 'over', 'visual hysteresis keeps red at 99');
assert.strictEqual(computeZone(98, 100, 'over'), 'warn');
assert.strictEqual(computeZone(94, 100, 'warn'), 'warn');
assert.strictEqual(computeZone(92, 100, 'warn'), 'normal');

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

// --- maxspeed parsing ---
assert.strictEqual(parseMaxspeed('90'), 90);
assert.strictEqual(parseMaxspeed('60 mph'), 97);
assert.strictEqual(parseMaxspeed('TH:urban'), 80);
assert.strictEqual(parseMaxspeed('80;60'), 80);
assert.strictEqual(parseMaxspeed('none'), null);

// --- Nearest road picking ---
{
  const lat = 13.75, lon = 100.5;
  const els = [
    { type: 'way', tags: { highway: 'residential' }, geometry: [{ lat: lat + 0.0002, lon: lon - 0.001 }, { lat: lat + 0.0002, lon: lon + 0.001 }] },
    { type: 'way', tags: { highway: 'primary', maxspeed: '90' }, geometry: [{ lat: lat + 0.00003, lon: lon - 0.001 }, { lat: lat + 0.00003, lon: lon + 0.001 }] },
  ];
  assert.deepStrictEqual(pickLimit(els, lat, lon, 90), { value: 90, src: 'osm' });
  assert.deepStrictEqual(pickLimit([els[0]], lat, lon, null), { value: 50, src: 'est' });
}

console.log('All logic tests passed');
