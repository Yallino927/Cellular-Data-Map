/*
 * Routing.
 *
 * Turns typed places into coordinates and asks a public routing service for
 * several different ways to make a trip. Scoring the options for reception is
 * done by js/signal.js.
 *
 * Services used (both free, both run on OpenStreetMap data):
 *   - Nominatim, for looking up addresses and place names
 *   - OSRM hosted by FOSSGIS, for the routes
 * Both ask for light use only, at most one request a second, so every request
 * here goes through a queue that keeps that pace. To use your own servers,
 * change ROUTER_URL and GEOCODER_URL below.
 */
(function (root) {
  'use strict';
  const Signal = root.Signal || require('./signal.js');

  const ROUTER_URL = 'https://routing.openstreetmap.de';
  const GEOCODER_URL = 'https://nominatim.openstreetmap.org/search';
  const PROFILES = {
    car: { path: 'routed-car', label: 'Car' },
    bike: { path: 'routed-bike', label: 'Bike' },
    foot: { path: 'routed-foot', label: 'Walk' },
  };
  // The area the cell data covers.
  const BOUNDS = { west: -79.70, south: 43.55, east: -79.08, north: 43.89 };
  const inBounds = p => p.lon >= BOUNDS.west && p.lon <= BOUNDS.east && p.lat >= BOUNDS.south && p.lat <= BOUNDS.north;

  const REQUEST_GAP_MS = 1100;  // pause between requests to one service
  const MAX_SLOWER = 1.5;       // drop options over 50% slower than the fastest
  const SAME_ROUTE_SHARE = 0.8; // two options sharing this much road are one route
  const VIA_OFFSET = 0.22;      // how far to each side to look for another way, as a share of the trip
  const MIN_VIA_TRIP_M = 1500;  // shorter trips only use the service's own alternatives
  const MAX_BACKTRACK_M = 150;  // drop options that double back on themselves farther than this

  // ---- Request queue: one request at a time per service, spaced out.
  const queues = new Map();
  function politeFetch(url, options) {
    const host = new URL(url).host;
    const state = queues.get(host) || { last: 0, tail: Promise.resolve() };
    queues.set(host, state);
    const run = async () => {
      const wait = state.last + REQUEST_GAP_MS - Date.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      if (options && options.signal && options.signal.aborted) throw abortError();
      state.last = Date.now();
      return fetch(url, options);
    };
    const result = state.tail.then(run, run);
    state.tail = result.catch(() => {});
    return result;
  }
  function abortError() {
    const e = new Error('Cancelled');
    e.name = 'AbortError';
    return e;
  }

  // ---- Places

  // "43.6426, -79.3871" typed directly.
  function parseLatLon(text) {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
    if (!m) return null;
    const lat = +m[1], lon = +m[2];
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lon, lat, label: lat.toFixed(4) + ', ' + lon.toFixed(4) };
  }

  // A short name for a search result: the place's own name, or "140 Bay Street".
  function shortLabel(hit) {
    const parts = hit.display_name.split(', ');
    if (hit.name) return hit.name;
    return /^\d/.test(parts[0]) && parts[1] ? parts[0] + ' ' + parts[1] : parts[0];
  }

  // Looks a place up inside the covered area. Resolves to { lon, lat, label } or null.
  async function geocode(text, signal) {
    const typed = parseLatLon(text);
    if (typed) return typed;
    const query = new URLSearchParams({
      format: 'jsonv2', limit: '1', countrycodes: 'ca', bounded: '1', q: text,
      viewbox: [BOUNDS.west, BOUNDS.north, BOUNDS.east, BOUNDS.south].join(','),
    });
    const res = await politeFetch(GEOCODER_URL + '?' + query, { signal });
    if (!res.ok) throw new Error('The address lookup service answered with an error (' + res.status + ').');
    const hits = await res.json();
    if (!hits.length) return null;
    return { lon: +hits[0].lon, lat: +hits[0].lat, label: shortLabel(hits[0]) };
  }

  // ---- Routes

  // The two roads that carry most of a route, for a label like "Highway 401, Allen Road".
  // Walking routes often come back without road names: then the list is short or empty.
  function mainRoads(legs) {
    const byName = new Map();
    for (const leg of legs) {
      for (const step of leg.steps || []) {
        const name = step.name || step.ref;
        if (name) byName.set(name, (byName.get(name) || 0) + step.distance);
      }
    }
    if (byName.size) return [...byName].sort((a, b) => b[1] - a[1]).slice(0, 2).map(entry => entry[0]);
    const summaries = legs.flatMap(leg => (leg.summary || '').split(', ')).filter(Boolean);
    return [...new Set(summaries)].slice(0, 2);
  }

  // One request to the routing service. Resolves to a list of routes:
  // { coords: [[lon, lat], …], duration (s), distance (m), legs: [m, …], roads: [name, …] }
  async function requestRoutes(points, profile, alternatives, signal) {
    const path = points.map(p => p.lon.toFixed(5) + ',' + p.lat.toFixed(5)).join(';');
    const url = ROUTER_URL + '/' + PROFILES[profile].path + '/route/v1/driving/' + path +
      '?overview=full&geometries=geojson&steps=true&alternatives=' + (alternatives || 'false');
    const res = await politeFetch(url, { signal });
    let data = null;
    try { data = await res.json(); } catch (e) { /* not JSON: handled below */ }
    if (!data || data.code !== 'Ok') {
      if (data && data.code === 'NoRoute') return [];
      throw new Error('The routing service answered with an error (' + ((data && data.code) || res.status) + ').');
    }
    return data.routes.map(r => ({
      coords: r.geometry.coordinates,
      duration: r.duration,
      distance: r.distance,
      legs: r.legs.map(leg => leg.distance),
      roads: mainRoads(r.legs),
    }));
  }

  // A point to each side of the straight line between the two ends, used to
  // pull the router onto a different corridor.
  function viaPoints(start, end) {
    const [ax, ay] = Signal.toXY(start.lon, start.lat);
    const [bx, by] = Signal.toXY(end.lon, end.lat);
    const dx = bx - ax, dy = by - ay, d = Math.hypot(dx, dy);
    if (d < MIN_VIA_TRIP_M) return [];
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    return [1, -1].map(side => {
      const off = side * VIA_OFFSET * d;
      const [lon, lat] = Signal.toLonLat(mx - dy / d * off, my + dx / d * off);
      return {
        lon: Math.max(BOUNDS.west, Math.min(BOUNDS.east, lon)),
        lat: Math.max(BOUNDS.south, Math.min(BOUNDS.north, lat)),
      };
    });
  }

  // The point `at` metres along a line of [lon, lat] pairs.
  function pointAt(coords, at) {
    let travelled = 0;
    for (let i = 1; i < coords.length; i++) {
      const [ax, ay] = Signal.toXY(coords[i - 1][0], coords[i - 1][1]);
      const [bx, by] = Signal.toXY(coords[i][0], coords[i][1]);
      const seg = Math.hypot(bx - ax, by - ay);
      if (seg > 0 && travelled + seg >= at) {
        const t = Math.max(0, (at - travelled) / seg);
        const [lon, lat] = Signal.toLonLat(ax + (bx - ax) * t, ay + (by - ay) * t);
        return { lon, lat };
      }
      travelled += seg;
    }
    const last = coords[coords.length - 1];
    return { lon: last[0], lat: last[1] };
  }

  const GRID_M = 60;
  const gridKey = p => {
    const [x, y] = Signal.toXY(p.lon, p.lat);
    return [Math.floor(x / GRID_M), Math.floor(y / GRID_M)];
  };

  // Share of route A (0–1) that runs along route B.
  function overlapShare(a, b) {
    const cells = new Set();
    for (const p of Signal.resample(b, 30)) cells.add(gridKey(p).join(','));
    const pts = Signal.resample(a, 60);
    let shared = 0;
    for (const p of pts) {
      const [gx, gy] = gridKey(p);
      let hit = false;
      for (let i = -1; i <= 1 && !hit; i++) for (let j = -1; j <= 1 && !hit; j++) hit = cells.has((gx + i) + ',' + (gy + j));
      if (hit) shared++;
    }
    return pts.length ? shared / pts.length : 1;
  }

  // Metres of a route spent going back over road it has already used, as
  // happens when a route dips into a side street and turns around.
  function backtrackM(coords) {
    const STEP = 25, CELL = 30, GAP = 250;
    const firstSeen = new Map();
    let total = 0;
    for (const p of Signal.resample(coords, STEP)) {
      const [x, y] = Signal.toXY(p.lon, p.lat);
      const key = Math.floor(x / CELL) + ',' + Math.floor(y / CELL);
      const seen = firstSeen.get(key);
      if (seen === undefined) firstSeen.set(key, p.at);
      else if (p.at - seen > GAP) total += STEP;
    }
    return total;
  }

  const sameRoute = (a, b) =>
    Math.min(overlapShare(a.coords, b.coords), overlapShare(b.coords, a.coords)) >= SAME_ROUTE_SHARE;

  /*
   * Collects distinct ways to make a trip.
   *
   * First the routing service's own alternatives, then one extra attempt on
   * each side of the straight line. Each extra attempt takes two requests:
   * one through a point off to the side, and a second that keeps only the
   * corridor that route found and lets the router tidy up around the point.
   *
   * `onUpdate(routes)` is called as options arrive, fastest first. Resolves
   * to the final list.
   */
  async function findRoutes(start, end, profile, onUpdate, signal) {
    let found = [];
    const publish = () => {
      found.sort((a, b) => a.duration - b.duration);
      const limit = found[0].duration * MAX_SLOWER;
      found = found.filter(r => r.duration <= limit);
      if (onUpdate) onUpdate(found.slice());
    };
    const consider = route => {
      if (!route || backtrackM(route.coords) > MAX_BACKTRACK_M) return;
      const twin = found.findIndex(r => sameRoute(r, route));
      if (twin === -1) found.push(route);
      else if (route.duration < found[twin].duration) found[twin] = route;
    };

    const direct = await requestRoutes([start, end], profile, 3, signal);
    if (!direct.length) return [];
    direct.forEach(consider);
    if (!found.length) found.push(direct[0]);
    publish();

    for (const via of viaPoints(start, end)) {
      try {
        const [rough] = await requestRoutes([start, via, end], profile, false, signal);
        if (!rough || rough.duration > found[0].duration * MAX_SLOWER * 1.2) continue;
        // Keep the corridor, drop the exact point: anchor on the rough route a
        // quarter of the way before and after the point and route again.
        const total = rough.legs[0] + rough.legs[1];
        const a = pointAt(rough.coords, rough.legs[0] - total * 0.25);
        const b = pointAt(rough.coords, rough.legs[0] + total * 0.25);
        const [tidy] = await requestRoutes([start, a, b, end], profile, false, signal);
        consider(tidy);
        publish();
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        // An extra option failing is not fatal: keep what we have.
      }
    }
    return found.slice();
  }

  const Routing = {
    BOUNDS, PROFILES, inBounds, parseLatLon, shortLabel, geocode, mainRoads, requestRoutes, viaPoints, pointAt,
    overlapShare, backtrackM, sameRoute, findRoutes,
  };
  if (typeof module === 'object' && module.exports) module.exports = Routing;
  else root.Routing = Routing;
})(typeof self !== 'undefined' ? self : this);
