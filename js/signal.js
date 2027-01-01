/*
 * Signal model.
 *
 * Estimates cellular signal strength (RSRP, in dBm) at any point from the
 * distance to the nearest known cell, and scores a whole route with it.
 *
 * Nothing in this file touches the page, so it runs in the browser and in
 * Node (see tests/run.js).
 */
(function (root) {
  'use strict';

  // ---- Flat local map: longitude/latitude -> metres east/north of a point
  // near the city centre. Accurate to well under 1% across Toronto.
  const LON0 = -79.38, LAT0 = 43.70;
  const M_PER_DEG_LON = 111320 * Math.cos(LAT0 * Math.PI / 180);
  const M_PER_DEG_LAT = 110950;
  const toXY = (lon, lat) => [(lon - LON0) * M_PER_DEG_LON, (lat - LAT0) * M_PER_DEG_LAT];
  const toLonLat = (x, y) => [x / M_PER_DEG_LON + LON0, y / M_PER_DEG_LAT + LAT0];

  // ---- Model constants
  const TX_POWER_DBM = 30;      // assumed transmit power per resource element
  const INDOOR_LOSS_DB = 15;    // extra loss when "Indoors" is ticked
  const MIN_DISTANCE_M = 20;    // never treat a phone as closer than this to a cell
  const MAX_RANGE_M = 5000;     // no estimate when the nearest cell is farther away
  const NO_SERVICE_DBM = -140;  // value used along a route where there is no estimate
  const CARRIER_CODES = { rogers: 1, bt: 2, freedom: 3 };
  const DEFAULTS = { carrier: 'all', tech: '4g5g', freqMHz: 1900, environment: 'auto', indoors: false };

  // Signal bands, strongest first: the first band whose `min` the value reaches.
  const BANDS = [
    { min: -80, color: '#fde725', name: 'Excellent', label: 'Excellent (−80 or more)' },
    { min: -90, color: '#7ad151', name: 'Good', label: 'Good (−90)' },
    { min: -100, color: '#22a884', name: 'Fair', label: 'Fair (−100)' },
    { min: -110, color: '#2a788e', name: 'Weak', label: 'Weak (−110)' },
    { min: -125, color: '#414487', name: 'Very weak', label: 'Very weak (−125)' },
    { min: -Infinity, color: '#440154', name: 'No service', label: 'Likely no service' },
  ];
  const bandIndex = rsrp => BANDS.findIndex(b => rsrp >= b.min);
  const bandOf = rsrp => BANDS[bandIndex(rsrp)];

  // Path-loss exponent for each environment. "Auto" picks one from how many
  // cell sites stand within 500 m: more sites means a denser, more built-up area.
  const ENVIRONMENTS = { 2.9: 'open area', 3.2: 'suburban', 3.5: 'urban', 3.8: 'downtown' };
  const exponentFromDensity = n => (n >= 17 ? 3.8 : n >= 8 ? 3.5 : n >= 4 ? 3.2 : 2.9);

  // ---- Route scoring constants
  const SAMPLE_STEP_M = 50;     // a route is checked every 50 m
  const WEAK_DBM = -110;        // below this a stretch counts as "weak signal"
  const FULL_MARKS_DBM = -90;   // at or above this a point scores 1 ("Good" or better)
  const ZERO_MARKS_DBM = -125;  // at or below this a point scores 0 ("Likely no service")
  const TIE_POINTS = 1;         // routes this close to the best score count as equally good

  // ---- Spatial index: points bucketed into 500 m squares for fast lookups.
  const BUCKET_M = 500;
  const bucketKey = (bx, by) => bx + ',' + by;

  function buildIndex(points) {
    const buckets = new Map();
    for (const p of points) {
      const key = bucketKey(Math.floor(p.x / BUCKET_M), Math.floor(p.y / BUCKET_M));
      const list = buckets.get(key);
      if (list) list.push(p); else buckets.set(key, [p]);
    }
    return buckets;
  }

  // Nearest indexed point within maxR metres, searching outwards ring by ring.
  function nearest(index, x, y, maxR) {
    const bx = Math.floor(x / BUCKET_M), by = Math.floor(y / BUCKET_M);
    let best = null, bestD2 = maxR * maxR;
    for (let ring = 0; ring <= Math.ceil(maxR / BUCKET_M); ring++) {
      if (best && ((ring - 1) * BUCKET_M) ** 2 > bestD2) break;
      for (let i = -ring; i <= ring; i++) {
        for (let j = -ring; j <= ring; j++) {
          if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
          for (const p of index.get(bucketKey(bx + i, by + j)) || []) {
            const d2 = (p.x - x) ** 2 + (p.y - y) ** 2;
            if (d2 < bestD2) { bestD2 = d2; best = p; }
          }
        }
      }
    }
    return best && { point: best, distance: Math.sqrt(bestD2) };
  }

  /*
   * Builds the model from the cell list ([lon, lat, carrierCode, is5G] rows).
   *
   *   const model = Signal.createModel(CELLS);
   *   const estimate = model.estimator({ carrier: 'rogers', freqMHz: 1900 });
   *   estimate(-79.3871, 43.6426)  ->  { rsrp, distance, exponent } or null
   */
  function createModel(cells) {
    const points = cells.map(([lon, lat, carrier, is5G]) => {
      const [x, y] = toXY(lon, lat);
      return { x, y, lon, lat, carrier, is5G: !!is5G };
    });
    // One entry per ~100 m square, so several sectors on one mast count once.
    const sites = [...new Map(points.map(p => [Math.round(p.x / 100) + ',' + Math.round(p.y / 100), p])).values()];
    const siteIndex = buildIndex(sites);
    const selections = new Map();

    // Cells that match a carrier and technology, with their index.
    function select(carrier, tech) {
      const key = carrier + '|' + tech;
      if (!selections.has(key)) {
        const code = CARRIER_CODES[carrier];
        const matching = points.filter(p =>
          (!code || p.carrier === code) && (tech === '4g5g' || (tech === 'NR') === p.is5G));
        selections.set(key, { cells: matching, index: buildIndex(matching) });
      }
      return selections.get(key);
    }

    // Number of cell sites (any carrier) within 500 m.
    function density(x, y) {
      const bx = Math.floor(x / BUCKET_M), by = Math.floor(y / BUCKET_M);
      let count = 0;
      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          for (const p of siteIndex.get(bucketKey(bx + i, by + j)) || []) {
            if ((p.x - x) ** 2 + (p.y - y) ** 2 < BUCKET_M * BUCKET_M) count++;
          }
        }
      }
      return count;
    }

    /*
     * Returns a fast function (lon, lat) -> estimate for one group of settings.
     *
     *   RSRP = transmit power − path loss at 1 m − 10·n·log10(distance) − indoor loss
     */
    function estimator(settings) {
      const s = Object.assign({}, DEFAULTS, settings);
      const index = select(s.carrier, s.tech).index;
      const lossAt1m = 20 * Math.log10(s.freqMHz) - 27.55;
      const indoorLoss = s.indoors ? INDOOR_LOSS_DB : 0;
      const fixedExponent = s.environment === 'auto' ? null : +s.environment;
      return function estimate(lon, lat) {
        const [x, y] = toXY(lon, lat);
        const hit = nearest(index, x, y, MAX_RANGE_M);
        if (!hit) return null;
        const exponent = fixedExponent === null ? exponentFromDensity(density(x, y)) : fixedExponent;
        const d = Math.max(hit.distance, MIN_DISTANCE_M);
        const pathLoss = lossAt1m + 10 * exponent * Math.log10(d) + indoorLoss;
        return { rsrp: TX_POWER_DBM - pathLoss, distance: hit.distance, exponent };
      };
    }

    return { points, sites, select, density, estimator };
  }

  // ---- Routes

  // Points every `stepM` metres along a line of [lon, lat] pairs, always
  // including both ends. Each has `at`, its distance from the start in metres.
  function resample(coords, stepM) {
    const step = stepM || SAMPLE_STEP_M;
    const out = [];
    if (!coords.length) return out;
    let [px, py] = toXY(coords[0][0], coords[0][1]);
    let travelled = 0, next = step;
    out.push({ lon: coords[0][0], lat: coords[0][1], at: 0 });
    for (let i = 1; i < coords.length; i++) {
      const [x, y] = toXY(coords[i][0], coords[i][1]);
      const seg = Math.hypot(x - px, y - py);
      while (seg > 0 && next <= travelled + seg) {
        const t = (next - travelled) / seg;
        const [lon, lat] = toLonLat(px + (x - px) * t, py + (y - py) * t);
        out.push({ lon, lat, at: next });
        next += step;
      }
      travelled += seg;
      px = x; py = y;
    }
    const last = coords[coords.length - 1];
    if (travelled - out[out.length - 1].at > 1) out.push({ lon: last[0], lat: last[1], at: travelled });
    return out;
  }

  // How good one point is for the rider, from 0 (no service) to 1 (good or
  // better). Flat above "Good": a stronger bar there changes little in use.
  function quality(rsrp) {
    const q = (rsrp - ZERO_MARKS_DBM) / (FULL_MARKS_DBM - ZERO_MARKS_DBM);
    return Math.max(0, Math.min(1, q));
  }

  /*
   * Scores a route (a line of [lon, lat] pairs) with an estimate function.
   *
   * Returns:
   *   score          0–100, the average point quality along the route
   *   meanRsrp       average signal in dBm
   *   minRsrp        weakest point in dBm
   *   weakShare      share of the distance (0–1) below −110 dBm
   *   longestWeakM   longest unbroken weak stretch, in metres
   *   bandShares     share of the distance in each of BANDS
   *   lengthM        length of the line, in metres
   *   samples        the points checked: { lon, lat, at, rsrp }
   */
  function scoreRoute(coords, estimate, stepM) {
    const samples = resample(coords, stepM).map(p => {
      const e = estimate(p.lon, p.lat);
      return { lon: p.lon, lat: p.lat, at: p.at, rsrp: e ? e.rsrp : NO_SERVICE_DBM };
    });
    const n = samples.length;
    const bandShares = BANDS.map(() => 0);
    if (!n) return { score: 0, meanRsrp: NO_SERVICE_DBM, minRsrp: NO_SERVICE_DBM, weakShare: 1, longestWeakM: 0, bandShares, lengthM: 0, samples };

    const lengthM = samples[n - 1].at;
    let total = 0, sumRsrp = 0, sumQuality = 0, weak = 0, run = 0, longestWeakM = 0, minRsrp = Infinity;
    for (let i = 0; i < n; i++) {
      // Each point stands for the stretch halfway to its neighbours.
      const from = i ? (samples[i - 1].at + samples[i].at) / 2 : samples[i].at;
      const to = i < n - 1 ? (samples[i].at + samples[i + 1].at) / 2 : samples[i].at;
      const w = n === 1 ? 1 : to - from;
      const r = samples[i].rsrp;
      total += w;
      sumRsrp += w * r;
      sumQuality += w * quality(r);
      bandShares[bandIndex(r)] += w;
      if (r < minRsrp) minRsrp = r;
      if (r < WEAK_DBM) { weak += w; run += w; if (run > longestWeakM) longestWeakM = run; } else run = 0;
    }
    return {
      score: 100 * sumQuality / total,
      meanRsrp: sumRsrp / total,
      minRsrp,
      weakShare: weak / total,
      longestWeakM: n === 1 ? 0 : longestWeakM,
      bandShares: bandShares.map(v => v / total),
      lengthM,
      samples,
    };
  }

  // Best reception first. Routes within a point of the best score are as good
  // as each other in practice, so the fastest of those leads the list.
  // Each route needs `signal` (from scoreRoute) and `duration` (seconds).
  function rankRoutes(routes) {
    const sorted = routes.slice().sort((a, b) => (b.signal.score - a.signal.score) || (a.duration - b.duration));
    if (sorted.length < 2) return sorted;
    const top = sorted[0].signal.score;
    const pick = sorted.filter(r => top - r.signal.score <= TIE_POINTS).sort((a, b) => a.duration - b.duration)[0];
    return [pick].concat(sorted.filter(r => r !== pick));
  }

  // Cuts a route into stretches of one signal band each, for drawing it in
  // band colours. `samples` come from scoreRoute on the same line.
  // Returns [{ band: index into BANDS, line: [[lon, lat], …], fromM, toM }, …].
  function splitByBand(coords, samples, stepM) {
    const step = stepM || SAMPLE_STEP_M;
    if (!coords.length || !samples.length) return [];
    const bandAt = d => bandIndex(samples[Math.min(samples.length - 1, Math.round(d / step))].rsrp);
    const pieces = [];
    let piece = { band: bandAt(0), line: [coords[0]], fromM: 0, toM: 0 };
    pieces.push(piece);
    let [px, py] = toXY(coords[0][0], coords[0][1]);
    let travelled = 0;
    for (let i = 1; i < coords.length; i++) {
      const [x, y] = toXY(coords[i][0], coords[i][1]);
      const seg = Math.hypot(x - px, y - py);
      // A sample stands for the stretch halfway to its neighbours, so bands
      // can only change at 0.5, 1.5, 2.5 … steps along the route.
      let edge = (Math.floor(travelled / step + 0.5) + 0.5) * step;
      while (edge < travelled + seg) {
        const band = bandAt(edge + step / 2);
        if (band !== piece.band) {
          const t = (edge - travelled) / seg;
          const cut = toLonLat(px + (x - px) * t, py + (y - py) * t);
          piece.line.push(cut);
          piece.toM = edge;
          piece = { band, line: [cut], fromM: edge, toM: edge };
          pieces.push(piece);
        }
        edge += step;
      }
      piece.line.push(coords[i]);
      travelled += seg;
      piece.toM = travelled;
      px = x; py = y;
    }
    return pieces;
  }

  const Signal = {
    BANDS, ENVIRONMENTS, DEFAULTS, WEAK_DBM, NO_SERVICE_DBM, SAMPLE_STEP_M, MAX_RANGE_M,
    toXY, toLonLat, bandIndex, bandOf, createModel, resample, quality, scoreRoute, rankRoutes, splitByBand,
  };
  if (typeof module === 'object' && module.exports) module.exports = Signal;
  else root.Signal = Signal;
})(typeof self !== 'undefined' ? self : this);
