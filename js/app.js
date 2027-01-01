/*
 * The page: the map, its controls, and the route planner.
 *
 * Uses CELLS (js/cells.js), Signal (js/signal.js) and Routing (js/routing.js).
 */
(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const canvas = $('map'), g = canvas.getContext('2d');
  const BANDS = Signal.BANDS;
  const model = Signal.createModel(CELLS);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const LANDMARKS = [
    ['CN Tower', -79.3871, 43.6426], ['Yonge & Bloor', -79.3857, 43.6709], ['Pearson', -79.6248, 43.6777],
    ['Yonge & Sheppard', -79.4109, 43.7615], ['Scarborough TC', -79.2578, 43.7764],
    ['High Park', -79.4637, 43.6465], ['York University', -79.5019, 43.7735],
  ];

  // ---- Settings: the controls, and the estimate function built from them

  let estimate, shownCells;
  function applySettings() {
    const settings = {
      carrier: $('net').value,
      tech: $('tech').value,
      freqMHz: +$('freq').value,
      environment: $('env').value,
      indoors: $('in').checked,
    };
    estimate = model.estimator(settings);
    shownCells = model.select(settings.carrier, settings.tech).cells;
  }
  const chosenText = id => $(id).options[$(id).selectedIndex].text;

  // ---- Map view: centre in Web Mercator (0..1) and zoom level, the same grid street tiles use

  const merc = (lon, lat) => [(lon + 180) / 360, .5 - Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) / (2 * Math.PI)];
  const unmerc = (u, v) => [u * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * v))) * 180 / Math.PI];
  const ZMIN = 9, ZMAX = 17;
  let centreU, centreV, zoom, W = 0, H = 0;
  const worldPx = () => 256 * 2 ** zoom;
  const toScreen = (lon, lat) => {
    const [u, v] = merc(lon, lat);
    return [(u - centreU) * worldPx() + W / 2, (v - centreV) * worldPx() + H / 2];
  };
  const toLonLat = (px, py) => unmerc(centreU + (px - W / 2) / worldPx(), centreV + (py - H / 2) / worldPx());

  function limit() {
    const b = Routing.BOUNDS;
    const [west, north] = merc(b.west, b.north), [east, south] = merc(b.east, b.south);
    centreU = clamp(centreU, west, east);
    centreV = clamp(centreV, north, south);
  }
  function home() {
    [centreU, centreV] = merc(-79.38, 43.715);
    zoom = clamp(Math.log2(W / 256 * 360 / .56), ZMIN, ZMAX);
  }
  function zoomAt(px, py, dz) {
    const u = centreU + (px - W / 2) / worldPx(), v = centreV + (py - H / 2) / worldPx();
    zoom = clamp(zoom + dz, ZMIN, ZMAX);
    centreU = u - (px - W / 2) / worldPx();
    centreV = v - (py - H / 2) / worldPx();
    limit();
    redraw();
  }
  // Moves and zooms so every [lon, lat] in `points` is on screen.
  function fitTo(points) {
    let u0 = 1, v0 = 1, u1 = 0, v1 = 0;
    for (const [lon, lat] of points) {
      const [u, v] = merc(lon, lat);
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const pad = 48;
    centreU = (u0 + u1) / 2;
    centreV = (v0 + v1) / 2;
    zoom = clamp(Math.min(
      Math.log2((W - 2 * pad) / (256 * Math.max(u1 - u0, 1e-9))),
      Math.log2((H - 2 * pad) / (256 * Math.max(v1 - v0, 1e-9)))), ZMIN, ZMAX);
    limit();
  }

  // ---- Street map tiles, from OpenStreetMap's own tile server (free, no key).
  // It is meant for light use: see https://operations.osmfoundation.org/policies/tiles/

  const TILE_URL = 'https://tile.openstreetmap.org/';
  const tiles = new Map();
  let tilesLoaded = 0;
  function tile(tz, x, y) {
    const key = tz + '/' + x + '/' + y;
    let t = tiles.get(key);
    if (!t) {
      t = new Image();
      tiles.set(key, t);
      t.onload = () => { tilesLoaded++; $('mapnote').textContent = 'Scroll or pinch to zoom, drag to move.'; redraw(); };
      t.onerror = () => { if (!tilesLoaded) $('mapnote').textContent = 'Scroll or pinch to zoom, drag to move. The street map could not load: check that you are online.'; };
      t.src = TILE_URL + key + '.png';
    }
    return t;
  }
  function drawStreets() {
    const tz = Math.floor(zoom), n = 2 ** tz, s = worldPx() / n;
    const x0 = centreU * worldPx() - W / 2, y0 = centreV * worldPx() - H / 2;
    for (let x = Math.floor(x0 / s); x * s < x0 + W; x++) {
      for (let y = Math.floor(y0 / s); y * s < y0 + H; y++) {
        const t = tile(tz, x, y);
        if (t.complete && t.naturalWidth) g.drawImage(t, x * s - x0, y * s - y0, s + 1, s + 1);
      }
    }
  }

  // ---- Heatmap: one estimate per block of `cell` × `cell` pixels

  const heatCanvas = document.createElement('canvas'), hg = heatCanvas.getContext('2d');
  function drawHeat(cell) {
    const w = Math.ceil(W / cell), h = Math.ceil(H / cell);
    heatCanvas.width = w;
    heatCanvas.height = h;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const [lon, lat] = toLonLat((i + .5) * cell, (j + .5) * cell);
        const e = estimate(lon, lat);
        hg.fillStyle = e ? Signal.bandOf(e.rsrp).color : BANDS[BANDS.length - 1].color;
        hg.fillRect(i, j, 1, 1);
      }
    }
    g.save();
    g.globalAlpha = tilesLoaded ? $('alpha').value / 100 : 1;
    g.imageSmoothingEnabled = false;
    g.drawImage(heatCanvas, 0, 0, w * cell, h * cell);
    g.restore();
  }

  // ---- Routes on the map

  const trip = { start: null, end: null };  // each { lon, lat, label, text }
  let found = [];       // routes as the routing service returned them
  let routes = [];      // the same routes, scored and ranked: best reception first
  let chosen = null;    // the route drawn in colour
  let userChose = false;
  let picked = null;    // [lon, lat] of the inspected point

  function strokeLine(line, color, width) {
    g.beginPath();
    line.forEach((p, i) => {
      const [x, y] = toScreen(p[0], p[1]);
      if (i) g.lineTo(x, y); else g.moveTo(x, y);
    });
    g.strokeStyle = color;
    g.lineWidth = width;
    g.stroke();
  }
  function drawRoutes() {
    g.save();
    g.lineJoin = g.lineCap = 'round';
    for (const r of routes) {
      if (r === chosen) continue;
      strokeLine(r.coords, '#fff', 6);
      strokeLine(r.coords, '#5d6873', 3);
    }
    if (chosen) {
      // White and black edges keep the line readable on top of the heatmap,
      // which uses the same colours.
      strokeLine(chosen.coords, '#fff', 11);
      strokeLine(chosen.coords, '#000', 8);
      for (const piece of chosen.pieces) strokeLine(piece.line, BANDS[piece.band].color, 5);
    }
    g.restore();
  }
  function drawTripEnd(place, letter) {
    if (!place) return;
    const [x, y] = toScreen(place.lon, place.lat);
    g.beginPath();
    g.arc(x, y, 10, 0, 7);
    g.fillStyle = '#000';
    g.fill();
    g.lineWidth = 2;
    g.strokeStyle = '#fff';
    g.stroke();
    g.fillStyle = '#fff';
    g.font = '700 12px system-ui';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(letter, x, y + .5);
    g.textAlign = 'start';
    g.textBaseline = 'alphabetic';
  }

  function draw(cell) {
    g.fillStyle = '#e9ecef';
    g.fillRect(0, 0, W, H);
    drawStreets();
    if ($('heat').checked) drawHeat(cell);
    if ($('dots').checked) {
      g.fillStyle = 'rgba(0,0,0,.6)';
      const r = clamp((zoom - 10) * 1.2, 1, 6);
      for (const p of shownCells) {
        const [x, y] = toScreen(p.lon, p.lat);
        if (x > 0 && x < W && y > 0 && y < H) g.fillRect(x - r / 2, y - r / 2, r, r);
      }
    }
    drawRoutes();
    g.font = '600 12px system-ui';
    g.lineWidth = 3;
    g.strokeStyle = '#000';
    for (const [name, lon, lat] of LANDMARKS) {
      const [x, y] = toScreen(lon, lat);
      g.beginPath();
      g.arc(x, y, 3, 0, 7);
      g.stroke();
      g.fillStyle = '#fff';
      g.fill();
      g.strokeText(name, x + 6, y + 4);
      g.fillText(name, x + 6, y + 4);
    }
    drawTripEnd(trip.start, 'A');
    drawTripEnd(trip.end, 'B');
    if (picked) {
      const [x, y] = toScreen(picked[0], picked[1]);
      g.beginPath();
      g.arc(x, y, 7, 0, 7);
      g.strokeStyle = '#000';
      g.lineWidth = 4;
      g.stroke();
      g.strokeStyle = '#fff';
      g.lineWidth = 2;
      g.stroke();
    }
  }

  // Coarse while moving, sharp once the view settles.
  let queued = 0, settle = 0;
  function redraw() {
    clearTimeout(settle);
    settle = setTimeout(() => draw(3), 160);
    if (!queued) queued = requestAnimationFrame(() => { queued = 0; draw(9); });
  }
  function resize() {
    const w = canvas.clientWidth, h = Math.round(Math.max(360, w * .68));
    if (w === W) return;
    const first = !W;
    W = canvas.width = w;
    H = canvas.height = h;
    canvas.style.height = h + 'px';
    if (first) home();
    redraw();
  }

  // ---- Inspecting a point

  function report() {
    if (!picked) return;
    const e = estimate(picked[0], picked[1]);
    $('out').textContent = e
      ? `${Math.round(e.rsrp)} dBm. Nearest matching cell ${Math.round(e.distance)} m away. Environment: ${Signal.ENVIRONMENTS[e.exponent]} (n = ${e.exponent})${$('in').checked ? ', indoors' : ''}.`
      : 'No matching cell within 5 km.';
  }

  // ---- Route planner

  let picking = null;   // 'start' or 'end' while the next map click sets that end
  let search = null;    // AbortController of the search in progress
  const inputOf = which => $(which === 'start' ? 'from' : 'to');

  function status(text, isError) {
    $('tripStatus').textContent = text;
    $('tripStatus').className = isError ? 'error' : '';
  }
  function userError(message) {
    const e = new Error(message);
    e.forUser = true;
    return e;
  }

  function setPicking(which) {
    picking = which;
    $('pickFrom').setAttribute('aria-pressed', which === 'start');
    $('pickTo').setAttribute('aria-pressed', which === 'end');
    if (which) status(`Click the map where the trip ${which === 'start' ? 'starts' : 'ends'}. Press Escape to cancel.`);
  }
  function placeFromMap(which, lon, lat) {
    const text = lat.toFixed(5) + ', ' + lon.toFixed(5);
    inputOf(which).value = text;
    trip[which] = { lon, lat, label: lat.toFixed(4) + ', ' + lon.toFixed(4), text };
    setPicking(null);
    status('');
    clearRoutes();
    if ($('from').value.trim() && $('to').value.trim()) findRoutes();
    else redraw();
  }

  // A landmark name or "lat, lon" needs no lookup.
  function knownPlace(text) {
    const mark = LANDMARKS.find(m => m[0].toLowerCase() === text.toLowerCase());
    return mark ? { lon: mark[1], lat: mark[2], label: mark[0] } : Routing.parseLatLon(text);
  }
  async function resolveEnd(which, signal) {
    const text = inputOf(which).value.trim();
    if (trip[which] && trip[which].text === text) return trip[which];
    trip[which] = null;
    if (!text) throw userError(which === 'start' ? 'Enter where the trip starts.' : 'Enter where the trip ends.');
    const place = knownPlace(text) || await Routing.geocode(text, signal);
    if (!place) throw userError(`Could not find “${text}” in the Toronto area. Try a fuller address, or pick the point on the map.`);
    if (!Routing.inBounds(place)) throw userError(`“${text}” is outside the area this map covers.`);
    place.text = text;
    trip[which] = place;
    return place;
  }

  function clearRoutes() {
    if (search) search.abort();
    search = null;
    found = [];
    routes = [];
    chosen = null;
    userChose = false;
    renderRoutes();
  }

  // Scores the routes for the current settings and ranks them.
  function scoreRoutes() {
    for (const r of found) {
      r.signal = Signal.scoreRoute(r.coords, estimate);
      r.pieces = Signal.splitByBand(r.coords, r.signal.samples);
    }
    routes = Signal.rankRoutes(found);
    if (!userChose || !routes.includes(chosen)) { chosen = routes[0] || null; userChose = false; }
  }

  async function findRoutes() {
    if (search) search.abort();
    const mine = search = new AbortController();
    setPicking(null);
    found = [];
    routes = [];
    chosen = null;
    userChose = false;
    renderRoutes();
    try {
      status('Looking up the places…');
      const start = await resolveEnd('start', mine.signal);
      const end = await resolveEnd('end', mine.signal);
      const [sx, sy] = Signal.toXY(start.lon, start.lat), [ex, ey] = Signal.toXY(end.lon, end.lat);
      if (Math.hypot(ex - sx, ey - sy) < 50) throw userError('The start and the end are the same place.');
      fitTo([[start.lon, start.lat], [end.lon, end.lat]]);
      redraw();
      status('Finding routes…');
      let first = true;
      const all = await Routing.findRoutes(start, end, $('mode').value, soFar => {
        if (mine.signal.aborted) return;
        found = soFar;
        scoreRoutes();
        renderRoutes();
        if (first) { fitTo(found.flatMap(r => r.coords)); first = false; }
        status(`Found ${found.length} ${found.length === 1 ? 'route' : 'routes'}. Checking for other ways to go…`);
        redraw();
      }, mine.signal);
      if (mine.signal.aborted) return;
      search = null;
      found = all;
      scoreRoutes();
      renderRoutes();
      redraw();
      if (!routes.length) status('No route was found between these two places.', true);
      else describeResult();
    } catch (e) {
      if (e.name === 'AbortError' || mine.signal.aborted) return;
      if (e.forUser) status(e.message, true);
      else if (e instanceof TypeError) status('Could not reach the route or address service. Check that you are online and try again.', true);
      else status(e.message + ' Please try again in a moment.', true);
      redraw();
    } finally {
      if (search === mine) search = null;
    }
  }

  function describeResult() {
    if (!routes.length || search) return;
    const settings = [chosenText('net'), chosenText('tech'), chosenText('freq')].join(', ') + ($('in').checked ? ', indoors' : '');
    const count = routes.length === 1 ? 'Only one sensible route was found' : routes.length + ' routes';
    status(`${count} from ${trip.start.label} to ${trip.end.label}, scored for ${settings}. Best reception first.`);
  }

  // ---- Route cards

  const minutes = s => {
    const m = Math.max(1, Math.round(s / 60));
    return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
  };
  const distance = m => (m < 1000 ? Math.round(m / 10) * 10 + ' m' : (m / 1000).toFixed(1) + ' km');
  const dBm = v => (Math.round(v) + ' dBm').replace('-', '−');

  // A bar showing the signal band along the route, start on the left.
  function stripStyle(route) {
    const total = route.signal.lengthM || 1;
    const stops = route.pieces.map(p =>
      `${BANDS[p.band].color} ${(100 * p.fromM / total).toFixed(2)}% ${(100 * p.toM / total).toFixed(2)}%`);
    return `linear-gradient(to right, ${stops.join(', ')})`;
  }
  function span(className, text) {
    const el = document.createElement('span');
    el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function renderRoutes() {
    const list = $('routes');
    list.textContent = '';
    if (!routes.length) return;
    // Routes without road names are numbered by travel time, so a route
    // keeps its number when the ranking changes.
    const byTime = routes.slice().sort((a, b) => a.duration - b.duration);
    const fastest = byTime[0];
    routes.forEach((route, i) => {
      const s = route.signal;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'route';
      card.setAttribute('aria-pressed', route === chosen);

      const badges = span('badges');
      if (i === 0) badges.append(span('badge best', 'Best reception'));
      if (route === fastest) badges.append(span('badge', 'Fastest'));
      if (badges.childNodes.length) card.append(badges);

      card.append(span('name', route.roads.length ? 'Via ' + route.roads.join(' and ') : 'Route ' + (byTime.indexOf(route) + 1)));

      const slower = Math.round((route.duration - fastest.duration) / 60);
      card.append(span('facts', `${minutes(route.duration)} · ${distance(route.distance)}` +
        (slower >= 1 ? ` · ${slower} min longer than the fastest` : '')));

      const reception = span('facts');
      const score = document.createElement('b');
      score.textContent = Math.round(s.score);
      const weak = s.weakShare < .005
        ? 'no weak stretches'
        : `weak signal on ${Math.max(1, Math.round(s.weakShare * 100))}% of the way, longest stretch ${distance(s.longestWeakM)}`;
      reception.append('Reception ', score, ` out of 100 · average ${dBm(s.meanRsrp)} (${Signal.bandOf(s.meanRsrp).name.toLowerCase()}) · ${weak}`);
      card.append(reception);

      const strip = span('strip');
      strip.style.background = stripStyle(route);
      strip.setAttribute('role', 'img');
      strip.setAttribute('aria-label', 'Signal along the route: ' + BANDS
        .map((b, k) => [b.name.toLowerCase(), Math.round(s.bandShares[k] * 100)])
        .filter(pair => pair[1] > 0).map(pair => pair[1] + '% ' + pair[0]).join(', '));
      card.append(strip);

      card.onclick = () => { chosen = route; userChose = true; renderRoutes(); redraw(); };
      const item = document.createElement('li');
      item.append(card);
      list.append(item);
    });
  }

  // ---- Wiring

  $('key').innerHTML = BANDS.map(b => `<span><i style="background:${b.color}"></i>${b.label}</span>`).join('') + '<span>dBm</span>';
  for (const [name] of LANDMARKS) {
    $('go').add(new Option(name, name));
    $('places').append(new Option(name));
  }

  const pointers = new Map();
  let moved = false, downAt = null;
  const position = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  canvas.onpointerdown = e => {
    canvas.setPointerCapture(e.pointerId);
    const p = position(e);
    pointers.set(e.pointerId, p);
    if (pointers.size === 1) { moved = false; downAt = p; } else moved = true;
  };
  canvas.onpointermove = e => {
    const old = pointers.get(e.pointerId);
    if (!old) return;
    const p = position(e);
    if (pointers.size === 1) {
      if (!moved && Math.hypot(p[0] - downAt[0], p[1] - downAt[1]) < 5) return;
      moved = true;
      centreU -= (p[0] - old[0]) / worldPx();
      centreV -= (p[1] - old[1]) / worldPx();
      pointers.set(e.pointerId, p);
      limit();
      redraw();
    } else {
      const other = [...pointers].find(q => q[0] !== e.pointerId)[1];
      const d0 = Math.hypot(old[0] - other[0], old[1] - other[1]), d1 = Math.hypot(p[0] - other[0], p[1] - other[1]);
      pointers.set(e.pointerId, p);
      if (d0 && d1) zoomAt((p[0] + other[0]) / 2, (p[1] + other[1]) / 2, Math.log2(d1 / d0));
    }
  };
  canvas.onpointerup = e => {
    if (pointers.size === 1 && !moved) {
      const [lon, lat] = toLonLat(...position(e));
      if (picking) {
        if (Routing.inBounds({ lon, lat })) placeFromMap(picking, lon, lat);
        else status('That point is outside the area this map covers.', true);
      } else {
        picked = [lon, lat];
        report();
        redraw();
      }
    }
    pointers.delete(e.pointerId);
  };
  canvas.onpointercancel = e => pointers.delete(e.pointerId);
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const px = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    zoomAt(...position(e), clamp(-px * (e.ctrlKey ? .01 : .002), -.5, .5));
  }, { passive: false });

  $('zi').onclick = () => zoomAt(W / 2, H / 2, .7);
  $('zo').onclick = () => zoomAt(W / 2, H / 2, -.7);
  $('home').onclick = () => { home(); redraw(); };
  $('go').onchange = () => {
    const mark = LANDMARKS.find(m => m[0] === $('go').value);
    if (mark) { [centreU, centreV] = merc(mark[1], mark[2]); zoom = 14; redraw(); }
  };
  for (const id of ['net', 'tech', 'freq', 'env', 'in', 'dots', 'heat']) {
    $(id).onchange = () => {
      applySettings();
      report();
      if (found.length) { scoreRoutes(); renderRoutes(); describeResult(); }
      redraw();
    };
  }
  $('alpha').oninput = redraw;

  $('trip').onsubmit = e => { e.preventDefault(); findRoutes(); };
  $('pickFrom').onclick = () => setPicking(picking === 'start' ? null : 'start');
  $('pickTo').onclick = () => setPicking(picking === 'end' ? null : 'end');
  $('swap').onclick = () => {
    [$('from').value, $('to').value] = [$('to').value, $('from').value];
    [trip.start, trip.end] = [trip.end, trip.start];
    clearRoutes();
    if ($('from').value.trim() && $('to').value.trim()) findRoutes();
    else redraw();
  };
  $('clearTrip').onclick = () => {
    $('from').value = $('to').value = '';
    trip.start = trip.end = null;
    setPicking(null);
    clearRoutes();
    status('');
    redraw();
  };
  addEventListener('keydown', e => {
    if (e.key === 'Escape' && picking) { setPicking(null); status(''); }
  });
  addEventListener('resize', resize);

  applySettings();
  resize();
})();
