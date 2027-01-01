/*
 * Tests for the signal model, route scoring and route helpers.
 *
 *   node tests/run.js
 *
 * No install needed and no network used: everything runs on the bundled data.
 */
const assert = require('assert');
const CELLS = require('../js/cells.js');
const Signal = require('../js/signal.js');
const Routing = require('../js/routing.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message); }
}
const near = (a, b, tolerance) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not within ${tolerance} of ${b}`);

const model = Signal.createModel(CELLS);
const PLACES = {
  'CN Tower': [-79.3871, 43.6426], 'Yonge & Bloor': [-79.3857, 43.6709], 'Pearson': [-79.6248, 43.6777],
  'Yonge & Sheppard': [-79.4109, 43.7615], 'Scarborough TC': [-79.2578, 43.7764],
  'High Park': [-79.4637, 43.6465], 'York University': [-79.5019, 43.7735],
};

test('the data has 5,443 cells, each [lon, lat, carrier, is5G]', () => {
  assert.strictEqual(CELLS.length, 5443);
  assert.ok(CELLS.every(c => c.length === 4 && [1, 2, 3].includes(c[2])));
});

// Values read from the page before the model was moved into js/signal.js:
// rounded dBm @ metres to the nearest cell, and the path-loss exponent.
test('estimates match the original page at seven landmarks, for every carrier', () => {
  const expected = {
    all: ['-75@58 3.8', '-69@39 3.8', '-87@291 3.2', '-56@24 3.5', '-61@33 3.5', '-73@178 2.9', '-71@93 3.2'],
    rogers: ['-80@79 3.8', '-78@68 3.8', '-98@662 3.2', '-77@92 3.5', '-92@250 3.5', '-73@178 2.9', '-71@93 3.2'],
    bt: ['-76@61 3.8', '-118@779 3.8', '-87@291 3.2', '-89@202 3.5', '-116@1200 3.5', '-98@1268 2.9', '-105@1110 3.2'],
    freedom: ['-75@58 3.8', '-69@39 3.8', '-102@841 3.2', '-56@24 3.5', '-61@33 3.5', '-94@922 2.9', '-98@633 3.2'],
  };
  for (const [carrier, list] of Object.entries(expected)) {
    const estimate = model.estimator({ carrier });
    Object.values(PLACES).forEach(([lon, lat], i) => {
      const e = estimate(lon, lat);
      assert.strictEqual(`${Math.round(e.rsrp)}@${Math.round(e.distance)} ${e.exponent}`, list[i], carrier + ' #' + i);
    });
  }
});

test('technology, frequency, environment and indoors change the estimate as the formula says', () => {
  const [lon, lat] = PLACES['CN Tower'];
  const base = model.estimator({})(lon, lat).rsrp;
  near(model.estimator({ indoors: true })(lon, lat).rsrp, base - 15, 1e-9);
  near(model.estimator({ freqMHz: 3500 })(lon, lat).rsrp, base - 20 * Math.log10(3500 / 1900), 1e-9);
  assert.ok(model.estimator({ environment: '2.9' })(lon, lat).rsrp > base, 'open area loses less than downtown');
  assert.strictEqual(model.select('all', 'NR').cells.length, 72);
  assert.strictEqual(model.select('all', 'LTE').cells.length, 5443 - 72);
});

test('no estimate when the nearest cell is more than 5 km away', () => {
  assert.strictEqual(model.estimator({})(-79.0, 43.2), null);  // out on Lake Ontario
});

test('resample walks a line in even steps and keeps both ends', () => {
  const line = [Signal.toLonLat(0, 0), Signal.toLonLat(1000, 0), Signal.toLonLat(1000, 230)];
  const points = Signal.resample(line, 50);
  assert.strictEqual(points.length, 26);                       // 0, 50 … 1200, then the end at 1230
  near(points[points.length - 1].at, 1230, 0.01);
  near(points[1].at - points[0].at, 50, 1e-9);
  const [x, y] = Signal.toXY(points[21].lon, points[21].lat);  // 1050 m along: 50 m up the second leg
  near(x, 1000, 0.01); near(y, 50, 0.01);
  assert.deepStrictEqual(Signal.resample([], 50), []);
});

test('point quality is 1 at −90 dBm or better, 0 at −125 or worse', () => {
  assert.strictEqual(Signal.quality(-60), 1);
  assert.strictEqual(Signal.quality(-90), 1);
  assert.strictEqual(Signal.quality(-125), 0);
  assert.strictEqual(Signal.quality(-140), 0);
  near(Signal.quality(-107.5), 0.5, 1e-9);
});

// A made-up 1 km line: strong for the first 600 m, then very weak.
const line1km = [Signal.toLonLat(0, 0), Signal.toLonLat(1000, 0)];
const stepDown = (lon) => ({ rsrp: Signal.toXY(lon, 43.7)[0] < 600 ? -70 : -120 });

test('scoreRoute reports score, weak share and the longest weak stretch', () => {
  const s = Signal.scoreRoute(line1km, stepDown);
  near(s.lengthM, 1000, 0.01);
  near(s.weakShare, 0.425, 0.001);          // samples at 600 … 1000 m stand for 575–1000 m
  near(s.longestWeakM, 425, 0.5);
  near(s.score, 100 * (0.575 + 0.425 * Signal.quality(-120)), 0.01);
  near(s.meanRsrp, -70 * 0.575 - 120 * 0.425, 0.01);
  assert.strictEqual(s.minRsrp, -120);
  near(s.bandShares.reduce((a, b) => a + b, 0), 1, 1e-9);
  near(s.bandShares[0], 0.575, 0.001);      // excellent
  near(s.bandShares[4], 0.425, 0.001);      // very weak
});

test('a route with no coverage scores 0 and is all weak', () => {
  const s = Signal.scoreRoute(line1km, () => null);
  assert.strictEqual(s.score, 0);
  assert.strictEqual(s.weakShare, 1);
  assert.strictEqual(s.meanRsrp, Signal.NO_SERVICE_DBM);
  near(s.longestWeakM, 1000, 0.01);
});

test('splitByBand cuts the line where the band changes and loses no length', () => {
  const s = Signal.scoreRoute(line1km, stepDown);
  const pieces = Signal.splitByBand(line1km, s.samples);
  assert.deepStrictEqual(pieces.map(p => p.band), [0, 4]);
  near(pieces[0].toM, 575, 0.01);
  near(pieces[1].fromM, 575, 0.01);
  near(pieces[1].toM, 1000, 0.01);
  assert.deepStrictEqual(pieces[0].line[pieces[0].line.length - 1], pieces[1].line[0]);
});

test('rankRoutes puts the best reception first, and breaks near-ties by time', () => {
  const r = (name, score, duration) => ({ name, duration, signal: { score } });
  const order = list => Signal.rankRoutes(list).map(x => x.name).join('');
  assert.strictEqual(order([r('A', 70, 600), r('B', 90, 900), r('C', 80, 500)]), 'BCA');
  assert.strictEqual(order([r('A', 99.6, 900), r('B', 99.1, 600), r('C', 80, 500)]), 'BAC');  // A and B tie: faster B leads
  assert.strictEqual(order([r('A', 95, 900), r('B', 93, 600)]), 'AB');                        // 2 points apart is not a tie
  assert.strictEqual(order([]), '');
});

test('on real data, a better-covered street beats a worse one for the chosen carrier', () => {
  // Two straight lines across downtown, scored for Bell + Telus.
  const estimate = model.estimator({ carrier: 'bt' });
  const a = Signal.scoreRoute([PLACES['CN Tower'], PLACES['Yonge & Bloor']], estimate);
  const b = Signal.scoreRoute([PLACES['Yonge & Bloor'], PLACES['Yonge & Sheppard']], estimate);
  assert.ok(a.score >= 0 && a.score <= 100 && b.score >= 0 && b.score <= 100);
  assert.ok(Math.abs(a.score - b.score) > 1, 'the two lines should not score the same');
  const any = Signal.scoreRoute([PLACES['CN Tower'], PLACES['Yonge & Bloor']], model.estimator({}));
  assert.ok(any.score >= a.score, 'any carrier is never worse than one carrier');
});

test('parseLatLon reads "lat, lon" and nothing else', () => {
  assert.deepStrictEqual(Routing.parseLatLon('43.6426, -79.3871'), { lon: -79.3871, lat: 43.6426, label: '43.6426, -79.3871' });
  assert.strictEqual(Routing.parseLatLon('100 Queen St W'), null);
  assert.strictEqual(Routing.parseLatLon('143.6, -79.3'), null);
});

test('shortLabel names a search result briefly', () => {
  assert.strictEqual(Routing.shortLabel({ name: 'Union Station', display_name: 'Union Station, 140, Bay Street, Toronto' }), 'Union Station');
  assert.strictEqual(Routing.shortLabel({ name: '', display_name: '100, Queen Street West, Toronto' }), '100 Queen Street West');
  assert.strictEqual(Routing.shortLabel({ display_name: 'Queen Street West, Toronto' }), 'Queen Street West');
});

test('mainRoads names the two longest roads, or falls back to the service summary', () => {
  const step = (name, distance, ref) => ({ name, ref, distance });
  assert.deepStrictEqual(Routing.mainRoads([{ steps: [step('Bay Street', 300), step('Highway 401', 9000), step('', 500), step('Allen Road', 4000), step('Bay Street', 200)] }]), ['Highway 401', 'Allen Road']);
  assert.deepStrictEqual(Routing.mainRoads([{ steps: [step('', 800, '401')] }]), ['401']);
  assert.deepStrictEqual(Routing.mainRoads([{ steps: [step('', 800)], summary: 'Spring Road' }, { steps: [], summary: '' }]), ['Spring Road']);
  assert.deepStrictEqual(Routing.mainRoads([{ steps: [step('', 800)], summary: '' }]), []);
});

test('inBounds accepts Toronto and rejects Montreal', () => {
  assert.ok(Routing.inBounds({ lon: -79.3871, lat: 43.6426 }));
  assert.ok(!Routing.inBounds({ lon: -73.5673, lat: 45.5017 }));
});

test('viaPoints gives one point on each side of the straight line, none for short trips', () => {
  const start = { lon: PLACES['CN Tower'][0], lat: PLACES['CN Tower'][1] };
  const end = { lon: PLACES['York University'][0], lat: PLACES['York University'][1] };
  const vias = Routing.viaPoints(start, end);
  assert.strictEqual(vias.length, 2);
  const [ax, ay] = Signal.toXY(start.lon, start.lat), [bx, by] = Signal.toXY(end.lon, end.lat);
  const side = p => { const [x, y] = Signal.toXY(p.lon, p.lat); return Math.sign((bx - ax) * (y - ay) - (by - ay) * (x - ax)); };
  assert.strictEqual(side(vias[0]) * side(vias[1]), -1);
  assert.ok(vias.every(Routing.inBounds));
  assert.deepStrictEqual(Routing.viaPoints(start, { lon: start.lon + 0.005, lat: start.lat }), []);
});

test('pointAt finds a point a given distance along a line', () => {
  const p = Routing.pointAt([Signal.toLonLat(0, 0), Signal.toLonLat(1000, 0), Signal.toLonLat(1000, 500)], 1200);
  const [x, y] = Signal.toXY(p.lon, p.lat);
  near(x, 1000, 0.01); near(y, 200, 0.01);
});

test('overlapShare and sameRoute tell shared road from different road', () => {
  const east = [Signal.toLonLat(0, 0), Signal.toLonLat(3000, 0)];
  const sameRoad = [Signal.toLonLat(0, 10), Signal.toLonLat(3000, 10)];       // 10 m to one side
  const parallel = [Signal.toLonLat(0, 800), Signal.toLonLat(3000, 800)];     // 800 m north
  assert.ok(Routing.overlapShare(east, sameRoad) > 0.95);
  assert.ok(Routing.overlapShare(east, parallel) < 0.05);
  assert.ok(Routing.sameRoute({ coords: east }, { coords: sameRoad }));
  assert.ok(!Routing.sameRoute({ coords: east }, { coords: parallel }));
});

test('backtrackM measures a there-and-back spur and ignores a plain crossing', () => {
  const spur = [[0, 0], [1000, 0], [1000, 600], [1000, 0], [2000, 0]].map(p => Signal.toLonLat(p[0], p[1]));
  const loop = [[0, 0], [1000, 0], [1000, 500], [500, 500], [500, -500]].map(p => Signal.toLonLat(p[0], p[1]));
  assert.ok(Routing.backtrackM(spur) > 300, 'the 600 m spur is driven twice');
  assert.ok(Routing.backtrackM(loop) < 100, 'crossing your own path once is not backtracking');
  assert.strictEqual(Routing.backtrackM(spur.slice(0, 2)), 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
