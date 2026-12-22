/* Channel Nav — live NOAA charts with a GPS-following boat marker. */
(function () {
  'use strict';

  // ---- Area covered: Clearwater -> Anna Maria, Gulf (few miles out) -> downtown Tampa
  var HOME = [27.688, -82.722];                    // Tierra Verde
  var AREA = L.latLngBounds([27.33, -83.10], [28.10, -82.33]);

  var NOAA = 'https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/';
  var WMS = {
    enc: NOAA + 'ENCOnline/MapServer/exts/MaritimeChartService/WMSServer',
    paper: NOAA + 'NOAAChartDisplay/MapServer/exts/MaritimeChartService/WMSServer'
  };
  var SAT = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  var FT = 0.3048;
  var DEM = 'https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_all/ImageServer';
  var DATUM = 0.45;        // metres: NAVD88 sits this far above chart datum (MLLW) at St. Petersburg
  var mode = 'drive', tideFt = null, tideName = '';
  var GAP = [-0.785, -0.755];   // metres NAVD88: the survey's "no measurement here" fill value
  function isGap(ft) { return ft > 0.99 && ft < 1.1; }   // the same sliver as depth below low tide, in feet

  // Water colours by depth, from NOAA's high-resolution seafloor survey (about 10 ft per pixel).
  // [shallowest ft, deepest ft, colour]; depths are below low tide, or below the current tide level.
  var BANDS = [[30, 999, [20, 60, 120]], [15, 30, [24, 84, 150]], [9, 15, [28, 110, 175]], [6, 9, [30, 140, 190]],
    [4, 6, [40, 170, 195]], [3, 4, [70, 195, 190]], [2, 3, [120, 215, 190]], [1, 2, [175, 230, 185]],
    [0, 1, [225, 235, 170]]];
  // Anything the survey puts at or above low-tide level is left clear so the satellite photo shows:
  // that is either a drying flat or, in canals, water the survey laser could not see the bottom of.
  function tideUsed() { return (S.tide === 'now' && tideFt !== null) ? Math.round(tideFt * 2) / 2 : 0; }
  function depthQuery() {
    var t = tideUsed(), rng = [], out = [], cm = [];
    function elev(ft) { return +(-((ft - t) * FT + DATUM)).toFixed(3); }
    // The survey fills places it has no measurement for with one constant value (GAP). Cut that sliver
    // out of whichever colour band it falls in and paint it grey instead of pretending it is 1 ft deep.
    BANDS.forEach(function (b, i) {
      var lo = b[1] > 900 ? -500 : elev(b[1]), hi = elev(b[0]);
      cm.push([i + 1].concat(b[2]));
      if (lo < GAP[0] && hi > GAP[1]) { rng.push(lo, GAP[0], GAP[1], hi); out.push(i + 1, i + 1); }
      else if (hi > GAP[0] && hi <= GAP[1]) { if (lo < GAP[0]) { rng.push(lo, GAP[0]); out.push(i + 1); } }
      else if (lo >= GAP[0] && lo < GAP[1]) { if (hi > GAP[1]) { rng.push(GAP[1], hi); out.push(i + 1); } }
      else { rng.push(lo, hi); out.push(i + 1); }
    });
    rng.push(GAP[0], GAP[1]); out.push(BANDS.length + 1); cm.push([BANDS.length + 1, 150, 160, 168]);
    var rule = { rasterFunction: 'Colormap', rasterFunctionArguments: { Colormap: cm, Raster: {
      rasterFunction: 'Remap', rasterFunctionArguments: { InputRanges: rng, OutputValues: out, AllowUnmatched: false } } } };
    return DEM + '/exportImage?f=image&bboxSR=3857&imageSR=3857&size=512,512&format=png32' +
      '&interpolation=RSP_BilinearInterpolation&renderingRule=' + encodeURIComponent(JSON.stringify(rule));
  }
  // Depth below low tide (ft) at a point, from the same survey. cb(null) if unavailable or dry land.
  function fetchDepth(lat, lon, cb) {
    fetch(DEM + '/identify?geometry=' + lon + ',' + lat + '&geometryType=esriGeometryPoint&sr=4326&returnGeometry=false&returnCatalogItems=false&f=json')
      .then(function (r) { return r.json(); })
      .then(function (d) { var v = parseFloat(d.value); cb(isNaN(v) ? null : (-v - DATUM) / FT); })
      .catch(function () { cb(null); });
  }

  // ---- Saved settings
  var defaults = { chart: 'depth', overlay: false, color: '0', depth: '2', safety: '6',
                   speed: 'kt', track: true, awake: true, look: true, notes: false, tide: 'now', draft: '3' };
  var S = Object.assign({}, defaults, load('cn.settings', {}));
  // One-time switch for people who opened the earlier version: survey depth map and tide-adjusted depths.
  if (!S.v2) { S.chart = 'depth'; S.tide = 'now'; S.v2 = true; try { localStorage.setItem('cn.settings', JSON.stringify(S)); } catch (e) {} }
  if (!S.v3) { S.draft = '3'; S.v3 = true; try { localStorage.setItem('cn.settings', JSON.stringify(S)); } catch (e) {} }
  function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function $(id) { return document.getElementById(id); }

  // ---- Map
  var last = load('cn.view', null);
  var map = L.map('map', {
    zoomControl: false, attributionControl: true, minZoom: 9, maxZoom: 19,
    zoomSnap: 0.5, maxBounds: AREA.pad(0.6), maxBoundsViscosity: 0.8,
    center: last ? last.c : HOME, zoom: last ? last.z : 14
  });
  map.attributionControl.setPrefix(false);
  L.control.scale({ metric: false, imperial: true, position: 'bottomleft' }).addTo(map);
  document.querySelector('.leaflet-bottom.leaflet-left').style.marginBottom = '40px';

  var chartLayer = null, satLayer = null;

  function displayParams() {
    // Chart depth contours are metric (1.8 m, 3.6 m…); sit just under the chosen depth so water
    // that starts exactly at it is not hatched as shallow.
    var safetyM = (+S.safety * FT - 0.1).toFixed(2);
    return JSON.stringify({ ECDISParameters: { version: '10.9.1', DynamicParameters: { Parameter: [
      { name: 'ColorScheme', value: +S.color },
      { name: 'AreaSymbolizationType', value: 1 },   // plain boundaries: no pattern clutter over the water
      { name: 'DisplayDepthUnits', value: +S.depth },
      { name: 'ShallowContour', value: +(+S.safety * FT / 2).toFixed(2) },
      { name: 'SafetyContour', value: +safetyM },
      { name: 'SafetyDepth', value: +safetyM },
      { name: 'DeepContour', value: +(Math.max(+S.safety * 2, 12) * FT).toFixed(2) },
      { name: 'TwoDepthShades', value: 1 },   // 1 = four shades of blue, easier to read channels
      { name: 'DisplayLightSectors', value: 2 },
      { name: 'DisplayNOBJNM', value: 2 },
      { name: 'DisplaySafeSoundings', value: 2 }
    ] } } });
  }

  function makeChart(kind, transparent, layers) {
    return L.tileLayer.wms(WMS[kind], {
      layers: layers || (S.notes ? '0,1,2,3,4,5,6,7,9,10,11' : '0,1,2,3,4,6,7,9,10,11'), format: 'image/png', version: '1.3.0',
      transparent: !!transparent, opacity: transparent ? 0.75 : 1,
      tileSize: 512, detectRetina: false, maxZoom: 19, keepBuffer: 3,
      display_params: displayParams(),
      attribution: 'Charts: NOAA Office of Coast Survey'
    });
  }

  var DepthLayer = L.TileLayer.extend({
    getTileUrl: function (c) {
      var R = 20037508.342789244, w = 2 * R / Math.pow(2, c.z + this.options.zoomOffset), x0 = -R + c.x * w, y1 = R - c.y * w;
      return this._url + '&bbox=' + [x0, y1 - w, x0 + w, y1].join(',');
    }
  });
  var depthLayer = null;
  function rebuildLayers() {
    document.body.classList.toggle('depthchart', S.chart === 'depth');
    if (typeof chartSoundings === 'function') setTimeout(chartSoundings, 0);
    if (depthLayer) { map.removeLayer(depthLayer); depthLayer = null; }
    if (S.chart === 'depth') {
      if (chartLayer) { map.removeLayer(chartLayer); chartLayer = null; }
      if (satLayer) { map.removeLayer(satLayer); }
      satLayer = L.tileLayer(SAT, { maxZoom: 19, maxNativeZoom: 18, attribution: 'Imagery: Esri' }).addTo(map);
      depthLayer = new DepthLayer(depthQuery(), { tileSize: 512, zoomOffset: -1, maxZoom: 19, maxNativeZoom: 17, opacity: 0.9,
        attribution: 'Depths: NOAA NCEI' }).addTo(map);
      // Markers, obstructions, bridges and names from the chart on top; depth areas and land left out.
      chartLayer = makeChart('paper', true, '3,4,6,7,9,10,11').addTo(map);
      chartLayer.setOpacity(1);
      document.body.classList.toggle('night', false);
      return;
    }
    if (chartLayer) { map.removeLayer(chartLayer); chartLayer = null; }
    if (satLayer) { map.removeLayer(satLayer); satLayer = null; }
    var wantSat = S.chart === 'sat' || S.overlay;
    if (wantSat) {
      satLayer = L.tileLayer(SAT, { maxZoom: 19, maxNativeZoom: 18, attribution: 'Imagery: Esri' }).addTo(map);
    }
    if (S.chart !== 'sat') {
      chartLayer = makeChart(S.chart, S.overlay).addTo(map);
      chartLayer.on('tileerror', function () { chartErrors++; refreshStatus(); });
      chartLayer.on('tileload', function () { chartErrors = 0; chartLoaded = true; refreshStatus(); });
    }
    document.body.classList.toggle('night', S.color === '2');
  }
  var chartErrors = 0, chartLoaded = false;

  // ---- Boat marker, accuracy ring, heading line, track
  var boatIcon = L.divIcon({ className: '', iconSize: [0, 0], html:
    '<div class="boat" id="boat"><svg viewBox="0 0 44 44">' +
    '<path d="M22 3 L34 38 L22 31 L10 38 Z" fill="#e8262d" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/></svg></div>' });
  var boat = null, accRing = null;
  var headLine = L.polyline([], { color: '#e8262d', weight: 3, dashArray: '2 8', interactive: false }).addTo(map);
  var track = load('cn.track', []);
  var trackLine = L.polyline(track, { color: '#ff2fd0', weight: 3, opacity: 0.85, interactive: false });
  if (S.track) trackLine.addTo(map);

  var follow = true, fix = null, fixTime = 0, course = null, lastSpd = null;

  function paintFollow() {
    var b = $('btnFollow');
    b.classList.toggle('on', follow);
    b.textContent = (follow && S.look) ? '⇧' : '◎';
    $('btnRecenter').hidden = follow || !fix;
    $('cross').hidden = follow;
  }
  function setFollow(on) {
    follow = on;
    paintFollow();
    if (on && fix) recenter(true, true);
  }
  // Keep the map on the boat. With look-ahead on, the boat sits toward the
  // trailing edge of the screen so most of the chart shown is in front of you.
  function recenter(animate, zoomIn) {
    var z = zoomIn ? Math.max(map.getZoom(), 15) : map.getZoom();
    var center = L.latLng(fix.lat, fix.lon);
    if (S.look && course !== null && lastSpd !== null && lastSpd > 0.5) {
      var size = map.getSize(), r = course * Math.PI / 180;
      var px = map.project(center, z);
      center = map.unproject(L.point(px.x + Math.sin(r) * size.x * 0.28, px.y - Math.cos(r) * size.y * 0.28), z);
    }
    map.setView(center, z, { animate: animate });
  }
  map.on('dragstart', function () { if (follow) setFollow(false); });
  map.on('moveend', function () {
    var c = map.getCenter(); save('cn.view', { c: [c.lat, c.lng], z: map.getZoom() });
  });

  function dest(lat, lon, bearing, meters) {      // point at bearing/distance
    var R = 6371000, d = meters / R, b = bearing * Math.PI / 180;
    var p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180;
    var p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    var l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return [p2 * 180 / Math.PI, l2 * 180 / Math.PI];
  }
  function bearing(a, b) {
    var p1 = a[0] * Math.PI / 180, p2 = b[0] * Math.PI / 180, dl = (b[1] - a[1]) * Math.PI / 180;
    var y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  function fmtCoord(v, pos, neg) {
    var h = v >= 0 ? pos : neg; v = Math.abs(v); var d = Math.floor(v), m = (v - d) * 60;
    return d + '°' + (m < 10 ? '0' : '') + m.toFixed(3) + "'" + h;
  }

  function onFix(p) {
    var c = p.coords, prev = fix;
    fix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, spd: c.speed };
    fixTime = Date.now();
    var ll = [fix.lat, fix.lon];

    // Speed: use GPS speed; fall back to distance between fixes.
    var spd = (typeof c.speed === 'number' && c.speed >= 0) ? c.speed : null;
    if (spd === null && prev && prev.t) {
      var dt = (fixTime - prev.t) / 1000;
      if (dt > 0.3) spd = map.distance([prev.lat, prev.lon], ll) / dt;
    }
    fix.t = fixTime; lastSpd = spd;
    // Course: only trust it when actually moving (> ~1 kt), otherwise hold the last one.
    if (spd !== null && spd > 0.5) {
      if (typeof c.heading === 'number' && !isNaN(c.heading)) course = c.heading;
      else if (prev && map.distance([prev.lat, prev.lon], ll) > 2) course = bearing([prev.lat, prev.lon], ll);
    }

    if (!boat) {
      boat = L.marker(ll, { icon: boatIcon, interactive: false, zIndexOffset: 1000 }).addTo(map);
      accRing = L.circle(ll, { radius: fix.acc, color: '#1677ff', weight: 1, fillOpacity: 0.12, interactive: false }).addTo(map);
    } else { boat.setLatLng(ll); accRing.setLatLng(ll); accRing.setRadius(fix.acc); }
    var el = $('boat'); if (el && course !== null) el.style.transform = 'rotate(' + course + 'deg)';

    // Dotted line = where you'll be in the next 60 seconds on this course.
    if (course !== null && spd !== null && spd > 0.5) headLine.setLatLngs([ll, dest(fix.lat, fix.lon, course, spd * 60)]);
    else headLine.setLatLngs([]);

    if (S.track) {
      var lastPt = track[track.length - 1];
      if (!lastPt || map.distance(lastPt, ll) > Math.max(5, fix.acc / 2)) {
        track.push(ll); if (track.length > 20000) track.splice(0, 2000);
        trackLine.addLatLng(ll);
        if (track.length % 10 === 0) save('cn.track', track);
      }
    }

    $('spd').textContent = spd === null ? '--' : (spd * (S.speed === 'kt' ? 1.94384 : 2.23694)).toFixed(1);
    $('cog').textContent = course === null ? '---' : ('00' + Math.round(course) % 360).slice(-3);
    $('acc').textContent = '±' + Math.round(fix.acc / FT);
    $('coords').textContent = fmtCoord(fix.lat, 'N', 'S') + '  ' + fmtCoord(fix.lon, 'E', 'W');

    if (mode === 'chart') { if (follow) recenter(false); else $('btnRecenter').hidden = false; }
    driveUpdate(spd);
    updateNav();
    refreshStatus();
  }

  var gpsError = null;
  function onGpsError(e) {
    gpsError = e.code === 1 ? 'Location is blocked — allow location for this page in your browser settings'
             : 'No GPS signal';
    refreshStatus();
  }

  function refreshStatus() {
    var el = $('status'), msg = '', cls = 'ok';
    var age = fix ? (Date.now() - fixTime) / 1000 : Infinity;
    if (!('geolocation' in navigator)) { msg = 'This device has no GPS available to the browser'; cls = 'bad'; }
    else if (!fix) { msg = gpsError || 'Waiting for GPS…'; cls = gpsError ? 'bad' : 'warn'; }
    else if (age > 10) { msg = 'GPS LOST — position is ' + Math.round(age) + ' s old'; cls = 'bad'; }
    else if (fix.acc > 30) { msg = 'Poor GPS: ±' + Math.round(fix.acc / FT) + ' ft — do not trust position'; cls = 'bad'; }
    else if (fix.acc > 12) { msg = 'GPS accuracy reduced: ±' + Math.round(fix.acc / FT) + ' ft'; cls = 'warn'; }
    else if (!AREA.contains([fix.lat, fix.lon])) { msg = 'You are outside the Tampa Bay chart area'; cls = 'warn'; }
    else if (!navigator.onLine) { msg = 'Offline — new chart areas will not load'; cls = 'warn'; }
    else if (S.chart !== 'sat' && chartErrors > 3) { msg = 'Chart server not responding'; cls = 'bad'; }
    if (fix && age <= 10) gpsError = null;
    el.textContent = msg; el.className = cls;
    var b = $('boat'); if (b) b.style.opacity = age > 10 ? 0.4 : 1;
  }
  setInterval(refreshStatus, 2000);
  window.addEventListener('online', refreshStatus);
  window.addEventListener('offline', refreshStatus);

  function startGps() {
    if (!('geolocation' in navigator)) { refreshStatus(); return; }
    navigator.geolocation.watchPosition(onFix, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  }

  // ---- Keep the screen awake
  var wake = null;
  function wakeOn() {
    if (!S.awake || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(function (w) { wake = w; }).catch(function () {});
  }
  function wakeOff() { if (wake) { wake.release().catch(function () {}); wake = null; } }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') wakeOn();
    else save('cn.track', track);
  });
  window.addEventListener('pagehide', function () { save('cn.track', track); });

  // ---- Controls
  function seg(id, key, after) {
    var box = $(id);
    function paint() { [].forEach.call(box.children, function (b) { b.classList.toggle('on', b.dataset.v === String(S[key])); }); }
    box.addEventListener('click', function (e) {
      var v = e.target.dataset && e.target.dataset.v; if (!v) return;
      S[key] = v; save('cn.settings', S); paint(); if (after) after();
    });
    paint();
  }
  function check(id, key, after) {
    var el = $(id); el.checked = !!S[key];
    el.addEventListener('change', function () { S[key] = el.checked; save('cn.settings', S); if (after) after(); });
  }
  seg('segChart', 'chart', rebuildLayers);
  seg('segColor', 'color', rebuildLayers);
  seg('segDepth', 'depth', rebuildLayers);
  seg('segSpeed', 'speed', function () { $('spdUnit').textContent = S.speed; updateNav(); });
  check('optOverlay', 'overlay', rebuildLayers);
  check('optNotes', 'notes', rebuildLayers);
  check('optTrack', 'track', function () { if (S.track) trackLine.addTo(map); else map.removeLayer(trackLine); });
  check('optAwake', 'awake', function () { if (S.awake) wakeOn(); else wakeOff(); });
  $('optDraft').value = S.draft;
  $('optDraft').addEventListener('change', function () { S.draft = this.value; save('cn.settings', S); updateNav(); });
  $('optSafety').value = S.safety;
  $('optSafety').addEventListener('change', function () { S.safety = this.value; save('cn.settings', S); rebuildLayers(); });
  $('spdUnit').textContent = S.speed;

  $('btnFollow').addEventListener('click', function () {
    wakeOn();
    if (!follow) { setFollow(true); return; }
    S.look = !S.look; save('cn.settings', S); $('optLook').checked = S.look; paintFollow();
    if (fix) recenter(true);
    toast(S.look ? 'Look-ahead: more chart in front of the boat' : 'Boat centered');
  });
  $('btnRecenter').addEventListener('click', function () { setFollow(true); });
  check('optLook', 'look', function () { paintFollow(); if (follow && fix) recenter(true); });
  $('btnZoomIn').addEventListener('click', function () { if (mode === 'drive') driveZoom(0.5); else map.zoomIn(1); });
  $('btnZoomOut').addEventListener('click', function () { if (mode === 'drive') driveZoom(-0.5); else map.zoomOut(1); });
  $('btnMenu').addEventListener('click', function () { closeSheets('panel'); $('panel').hidden = !$('panel').hidden; });
  $('btnClose').addEventListener('click', function () { $('panel').hidden = true; });
  $('btnClearTrack').addEventListener('click', function () { track = []; trackLine.setLatLngs([]); save('cn.track', track); });
  $('btnHome').addEventListener('click', function () { setFollow(false); map.setView(HOME, 14); $('panel').hidden = true; });
  document.addEventListener('click', wakeOn, { once: true });

  // ---- Waypoints
  var TYPES = [
    { k: 'wpt', e: '📍', n: 'Waypoint', c: '#ff8a00' }, { k: 'fish', e: '🎣', n: 'Fishing', c: '#0e7fd6' },
    { k: 'dock', e: '🛥️', n: 'Tie-up dock', c: '#5b6b7a' }, { k: 'ramp', e: '🚤', n: 'Ramp', c: '#5b6b7a' },
    { k: 'food', e: '🍔', n: 'Restaurant', c: '#c2410c' }, { k: 'fuel', e: '⛽', n: 'Fuel', c: '#b91c1c' },
    { k: 'anchor', e: '⚓', n: 'Anchorage', c: '#1e3a8a' }, { k: 'sand', e: '🏖️', n: 'Sandbar', c: '#c79a2b' },
    { k: 'rock', e: '⚠️', n: 'Rocks', c: '#111111' }, { k: 'shallow', e: '〰️', n: 'Shallow', c: '#7c2d12' },
    { k: 'dolphin', e: '🐬', n: 'Wildlife', c: '#0f766e' }, { k: 'dive', e: '🤿', n: 'Snorkel', c: '#0369a1' },
    { k: 'swim', e: '🏊', n: 'Swim', c: '#0891b2' }, { k: 'view', e: '🌅', n: 'Scenic', c: '#9d174d' },
    { k: 'star', e: '⭐', n: 'Favorite', c: '#6d28d9' }
  ];
  function typeOf(w) { for (var i = 0; i < TYPES.length; i++) if (TYPES[i].k === w.type) return TYPES[i]; return TYPES[0]; }
  var wpts = load('cn.wpts', []);            // {id, name, lat, lon, type, note}
  var goId = load('cn.go', null), openId = null, arrived = false;
  var wptMarkers = {};
  var routeLine = L.polyline([], { color: '#12a150', weight: 4, opacity: 0.9, interactive: false }).addTo(map);

  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(function () { t.hidden = true; }, 2200);
  }
  function closeSheets(except) {
    ['panel', 'wptPanel', 'wptSheet'].forEach(function (id) { if (id !== except) $(id).hidden = true; });
    if (except !== 'wptSheet') openId = null;
  }
  function findWpt(id) { for (var i = 0; i < wpts.length; i++) if (wpts[i].id === id) return wpts[i]; return null; }
  function fmtDist(m) {
    if (m < 300) return Math.round(m / FT) + ' ft';
    return S.speed === 'kt' ? (m / 1852).toFixed(m < 18520 ? 2 : 1) + ' nm' : (m / 1609.344).toFixed(m < 16093 ? 2 : 1) + ' mi';
  }
  function wptIcon(w) {
    var d = document.createElement('div'); d.className = 'wpt' + (w.id === goId ? ' active' : '');
    var t = typeOf(w);
    d.innerHTML = '<span class="dot"></span><span class="tag"></span>';
    d.querySelector('.dot').textContent = t.e; d.querySelector('.dot').style.background = t.c;
    d.querySelector('.tag').textContent = w.name;
    return L.divIcon({ className: '', iconSize: [0, 0], html: d });
  }
  function drawWpts() {
    Object.keys(wptMarkers).forEach(function (k) { map.removeLayer(wptMarkers[k]); });
    wptMarkers = {};
    wpts.forEach(function (w) {
      var m = L.marker([w.lat, w.lon], { icon: wptIcon(w), zIndexOffset: 500 }).addTo(map);
      m.on('click', function () { openWpt(w.id); });
      wptMarkers[w.id] = m;
    });
  }
  function saveWpts() { save('cn.wpts', wpts); save('cn.go', goId); drawWpts(); drivePins(); drawList(); updateNav(); }
  function addWpt(lat, lon) {
    var n = 1; while (wpts.some(function (w) { return w.name === 'Pin ' + n; })) n++;
    var w = { id: 'w' + Date.now(), name: 'Pin ' + n, lat: lat, lon: lon, type: 'wpt', note: '' };
    wpts.push(w); saveWpts(); openWpt(w.id);
  }
  function wptInfo(w) {
    var s = fmtCoord(w.lat, 'N', 'S') + '  ' + fmtCoord(w.lon, 'E', 'W');
    if (fix) s += '  ·  ' + fmtDist(map.distance([fix.lat, fix.lon], [w.lat, w.lon])) + ' at ' +
      ('00' + Math.round(bearing([fix.lat, fix.lon], [w.lat, w.lon])) % 360).slice(-3) + '°';
    return s;
  }
  function openWpt(id) {
    var w = findWpt(id); if (!w) return;
    closeSheets('wptSheet'); openId = id;
    $('wName').value = w.name; $('wNote').value = w.note || ''; paintTypes(w); $('wInfo').textContent = wptInfo(w);
    $('wGo').textContent = id === goId ? 'Stop going here' : 'Go to';
    $('wGo').classList.toggle('active', id === goId);
    $('wptSheet').hidden = false;
  }
  function paintTypes(w) {
    var box = $('wTypes'); box.textContent = '';
    TYPES.forEach(function (t) {
      var b = document.createElement('button'), i = document.createElement('b');
      i.textContent = t.e; b.appendChild(i); b.appendChild(document.createTextNode(t.n));
      if (typeOf(w).k === t.k) b.className = 'on';
      b.addEventListener('click', function () {
        var auto = /^Pin \d+$/.test(w.name) || TYPES.some(function (x) { return w.name === x.n; });
        w.type = t.k; if (auto && t.k !== 'wpt') { w.name = t.n; $('wName').value = w.name; }
        save('cn.wpts', wpts); drawWpts(); drivePins(); updateNav(); paintTypes(w);
      });
      box.appendChild(b);
    });
  }
  function drawList() {
    var box = $('wptList'); box.textContent = '';
    if (!wpts.length) { var p = document.createElement('p'); p.className = 'fine'; p.textContent = 'No pins yet.'; box.appendChild(p); return; }
    wpts.forEach(function (w) {
      var r = document.createElement('div'); r.className = 'wrow' + (w.id === goId ? ' active' : '');
      var e = document.createElement('div'); e.className = 'e'; e.textContent = typeOf(w).e; r.appendChild(e);
      var n = document.createElement('div'); n.className = 'n'; n.textContent = w.name;
      var d = document.createElement('div'); d.className = 'd';
      d.textContent = fix ? fmtDist(map.distance([fix.lat, fix.lon], [w.lat, w.lon])) : '';
      r.appendChild(n); r.appendChild(d);
      r.addEventListener('click', function () {
        if (follow) setFollow(false);
        map.setView([w.lat, w.lon], Math.max(map.getZoom(), 14)); openWpt(w.id);
      });
      box.appendChild(r);
    });
  }
  // ---- Routing: a path over water deep enough for the boat (see router.js)
  var route = null, routeKey = '', routeBusy = false, routeFail = '', routeAt = 0, navLine = null;
  function routeParams(w) { return w.id + '|' + w.lat + '|' + w.lon + '|' + S.draft + '|' + tideUsed(); }
  function planRoute(w, quiet) {
    if (routeBusy || !fix || !window.ChannelRouter) return;
    var key = routeParams(w);
    routeBusy = true; routeAt = Date.now();
    if (!quiet) toast('Finding a route through deep water…');
    ChannelRouter.plan({ from: [fix.lat, fix.lon], to: [w.lat, w.lon], minDepth: +S.draft, tide: tideUsed(), dem: DEM, datum: DATUM })
      .then(function (r) {
        routeBusy = false; if (goId !== w.id) return;
        route = r; routeKey = key; routeFail = '';
        if (!quiet) toast('Route: ' + fmtDist(r.meters) + (r.shallowest < 900 ? ' · shallowest about ' + Math.max(0, r.shallowest).toFixed(1) + ' ft' : '') +
          (r.canalMeters > 30 ? ' · includes ' + fmtDist(r.canalMeters) + ' of canal with no depth data' : ''));
        updateNav();
      })
      .catch(function (e) {
        routeBusy = false; if (goId !== w.id) return;
        route = null; routeKey = key;
        routeFail = e.message === 'start' ? 'Your position is not in water deep enough to start a route'
          : e.message === 'end' ? 'That pin is not in water at least ' + S.draft + ' ft deep'
          : e.message === 'noroute' ? 'No route with at least ' + S.draft + ' ft of water — showing a straight line'
          : 'Could not load depth data — showing a straight line';
        toast(routeFail); updateNav();
      });
  }
  function clearRoute() { route = null; routeKey = ''; routeFail = ''; }
  // Where the boat is along the route: nearest point, distance off it, metres left, and a point a little ahead.
  function progress(coords, lat, lon, ahead) {
    var kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540, best = { d: Infinity, i: 0, t: 0 };
    for (var i = 0; i < coords.length - 1; i++) {
      var ax = (coords[i][1] - lon) * kx, ay = (coords[i][0] - lat) * ky, bx = (coords[i + 1][1] - lon) * kx, by = (coords[i + 1][0] - lat) * ky;
      var dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
      var d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best.d) best = { d: d, i: i, t: t };
    }
    function seg(i) { return Math.hypot((coords[i + 1][1] - coords[i][1]) * kx, (coords[i + 1][0] - coords[i][0]) * ky); }
    function at(i, t) { return [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t, coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t]; }
    var left = seg(best.i) * (1 - best.t), look = null, run = left;
    if (run >= ahead) look = at(best.i, best.t + ahead / seg(best.i));
    for (var j = best.i + 1; j < coords.length - 1; j++) {
      var sl = seg(j);
      if (!look && run + sl >= ahead) look = at(j, (ahead - run) / sl);
      run += sl; left += sl;
    }
    return { off: best.d, left: left, on: at(best.i, best.t), rest: coords.slice(best.i + 1), look: look || coords[coords.length - 1] };
  }
  function updateNav() {
    var w = goId ? findWpt(goId) : null;
    if (!w) { $('navbar').hidden = true; routeLine.setLatLngs([]); navLine = null; clearRoute(); driveNav(null); return; }
    $('navbar').hidden = false; $('nbName').textContent = 'TO ' + w.name;
    if (!fix) { $('nbInfo').textContent = 'Waiting for GPS…'; routeLine.setLatLngs([]); navLine = null; driveNav(w, null); return; }
    var a = [fix.lat, fix.lon], b = [w.lat, w.lon], dist = map.distance(a, b), brg = bearing(a, b), note = '';
    if (routeKey !== routeParams(w)) { route = null; routeFail = ''; planRoute(w); }
    if (route) {
      var p = progress(route.coords, fix.lat, fix.lon, Math.max(70, (lastSpd || 0) * 12));
      // Strayed well off the line: work out a new route from here (at most every 10 s).
      if (p.off > Math.max(60, fix.acc * 3) && Date.now() - routeAt > 10000) planRoute(w, true);
      navLine = [a, p.on].concat(p.rest);
      dist = p.left + p.off; brg = bearing(a, p.look);
      routeLine.setStyle({ dashArray: null });
    } else {
      navLine = [a, b]; note = routeBusy ? 'Finding route…' : 'Straight line — not a safe route';
      routeLine.setStyle({ dashArray: '4 10' });
    }
    routeLine.setLatLngs(navLine);
    var s = fmtDist(dist) + '  ·  ' + ('00' + Math.round(brg) % 360).slice(-3) + '°';
    if (lastSpd !== null && lastSpd > 0.5) {
      var min = dist / lastSpd / 60;
      s += '  ·  ' + (min < 1 ? '<1 min' : min < 90 ? Math.round(min) + ' min' : (min / 60).toFixed(1) + ' hr');
    }
    $('nbInfo').textContent = note && !route ? s + '  ·  ' + (routeBusy ? 'routing…' : 'straight line') : s;
    driveNav(w, dist, brg, note);
    var near = map.distance(a, b) < Math.max(30, fix.acc * 2);
    if (near && !arrived) toast('Arrived at ' + w.name);
    arrived = near;
    if (openId && !$('wptSheet').hidden) { var o = findWpt(openId); if (o) $('wInfo').textContent = wptInfo(o); }
  }

  map.on('contextmenu', function (e) {
    if (e.originalEvent) e.originalEvent.preventDefault();
    addWpt(e.latlng.lat, e.latlng.lng); toast('Pin dropped');
  });
  $('btnWpt').addEventListener('click', function () {
    var open = $('wptPanel').hidden; closeSheets(); if (open) { drawList(); $('wptPanel').hidden = false; }
  });
  $('wClose').addEventListener('click', function () { $('wptPanel').hidden = true; });
  $('wAddCenter').addEventListener('click', function () {
    if (mode === 'drive') {      // no crosshair in drive view: open the chart so a spot can be picked
      closeSheets(); setMode('chart'); setFollow(false);
      toast('Slide the chart until the + is on the spot, then tap ⚑ again'); return;
    }
    var c = map.getCenter(); addWpt(c.lat, c.lng);
  });
  $('wAddBoat').addEventListener('click', function () {
    if (!fix) { toast('No GPS position yet'); return; }
    addWpt(fix.lat, fix.lon);
  });
  $('wName').addEventListener('input', function () {
    var w = findWpt(openId); if (!w) return;
    w.name = this.value.trim() || 'Pin'; save('cn.wpts', wpts); drawWpts(); drivePins(); updateNav();
  });
  $('wNote').addEventListener('input', function () {
    var w = findWpt(openId); if (!w) return; w.note = this.value; save('cn.wpts', wpts);
  });
  $('wGo').addEventListener('click', function () {
    goId = (goId === openId) ? null : openId; arrived = false;
    saveWpts(); $('wptSheet').hidden = true; openId = null;
  });
  $('wDelete').addEventListener('click', function () {
    var id = openId; wpts = wpts.filter(function (w) { return w.id !== id; });
    if (goId === id) goId = null;
    saveWpts(); $('wptSheet').hidden = true; openId = null; toast('Pin deleted');
  });
  $('wDone').addEventListener('click', function () { $('wptSheet').hidden = true; openId = null; });
  $('nbStop').addEventListener('click', function () { goId = null; saveWpts(); });

  // ---- Tide (nearest NOAA station), used for "right now" depths
  var STATIONS = [['8726520', 'St. Petersburg', 27.7606, -82.6269], ['8726724', 'Clearwater Beach', 27.9783, -82.8317],
    ['8726384', 'Port Manatee', 27.6387, -82.5621], ['8726607', 'Old Port Tampa', 27.8578, -82.5528], ['8726674', 'East Bay', 27.9230, -82.4214]];
  function fetchTide() {
    var p = fix ? [fix.lat, fix.lon] : HOME, best = STATIONS[0], bd = Infinity;
    STATIONS.forEach(function (st) { var d = map.distance(p, [st[2], st[3]]); if (d < bd) { bd = d; best = st; } });
    fetch('https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?date=latest&station=' + best[0] +
      '&product=water_level&datum=MLLW&units=english&time_zone=lst_ldt&format=json&application=channelnav')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var v = d && d.data && parseFloat(d.data[0].v); if (isNaN(v)) throw 0;
        var before = tideUsed(); tideFt = v; tideName = best[1];
        $('tideInfo').textContent = 'Tide now: ' + (v >= 0 ? '+' : '') + v.toFixed(1) + ' ft above low-tide level (' + tideName + ' gauge)';
        if (tideUsed() !== before) refreshDepth(); else updateTideTag();
      })
      .catch(function () { if (tideFt === null) $('tideInfo').textContent = 'Tide: not available right now'; });
  }
  function updateTideTag() {
    $('dTideTag').textContent = 'Depths in ft · ' + (S.tide === 'now' && tideFt !== null ? 'right now (tide ' + (tideFt >= 0 ? '+' : '') + tideFt.toFixed(1) + ')' : 'at low tide');
  }
  function refreshDepth() {
    if (S.chart === 'depth') rebuildLayers();
    updateTideTag();
    if (dmap && dmap.getSource('depth')) dmap.getSource('depth').setTiles([depthQuery() + '&bbox={bbox-epsg-3857}']);
    dDepthAt = 0; dDepthPos = null; if (fix) driveUpdate(lastSpd, true);
  }
  seg('segTide', 'tide', refreshDepth);
  fetchTide(); setInterval(fetchTide, 6 * 60000);

  // Survey depth numbers on the look-around depth map: a grid that tightens as you zoom in.
  var cSound = L.layerGroup().addTo(map), cSoundKey = '';
  function chartSoundings() {
    if (S.chart !== 'depth' || mode !== 'chart' || map.getZoom() < 12.5) { cSound.clearLayers(); cSoundKey = ''; return; }
    var b = map.getBounds(), span = b.getEast() - b.getWest();
    var step = [0.016, 0.008, 0.004, 0.002, 0.001, 0.0005, 0.00025, 0.000125].filter(function (x) { return span / x <= 7; })
      .pop() || 0.016;
    var sl = step * 0.9, pts = [];
    for (var la = Math.ceil(b.getSouth() / sl) * sl; la <= b.getNorth(); la += sl)
      for (var lo = Math.ceil(b.getWest() / step) * step; lo <= b.getEast(); lo += step) pts.push([+lo.toFixed(6), +la.toFixed(6)]);
    if (!pts.length || pts.length > 200) return;
    var key = step + '|' + pts[0] + '|' + pts[pts.length - 1] + '|' + tideUsed() + '|' + S.safety;
    if (key === cSoundKey) return;
    cSoundKey = key;
    fetch(DEM + '/getSamples?f=json&returnFirstValueOnly=true&geometryType=esriGeometryMultipoint&geometry=' +
      encodeURIComponent(JSON.stringify({ points: pts, spatialReference: { wkid: 4326 } })))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (key !== cSoundKey) return;
        cSound.clearLayers();
        (d.samples || []).forEach(function (sm) {
          var v = parseFloat(sm.value); if (isNaN(v)) return;
          if ((-v - DATUM) / FT < 0.25 || isGap((-v - DATUM) / FT)) return;
          var ft = (-v - DATUM) / FT + tideUsed(); if (ft < 0.5) return;
          var cls = 'dsound' + (ft < +S.safety / 2 ? ' bad' : ft < +S.safety ? ' warn' : '');
          L.marker([sm.location.y, sm.location.x], { interactive: false, icon: L.divIcon({ className: '', iconSize: [0, 0],
            html: '<span class="' + cls + '" style="position:absolute;transform:translate(-50%,-50%)">' + Math.floor(ft) + '</span>' }) }).addTo(cSound);
        });
      }).catch(function () { cSoundKey = ''; });
  }
  map.on('moveend', chartSoundings);

  // Tap the chart for the surveyed depth at that spot.
  map.on('click', function (e) {
    fetchDepth(e.latlng.lat, e.latlng.lng, function (ft) {
      if (ft === null) { toast('No depth data here'); return; }
      if (ft < -2.5) { toast('Dry land'); return; }
      if (isGap(ft)) { toast('No depth measurement here (grey = gap in the survey). Treat as shallow.'); return; }
      if (ft < 0.25) { toast('No depth here: a canal the survey could not see into, or a flat that dries at low tide'); return; }
      var msg = 'About ' + Math.max(0, ft).toFixed(1) + ' ft at low tide';
      if (tideFt !== null) msg += ' · ' + Math.max(0, ft + tideFt).toFixed(1) + ' ft right now';
      toast(msg);
    });
  });

  // ---- Drive view: 3D chase camera behind the boat, water coloured by real depth
  var dmap = null, dZoom = 17, dMarkers = [], dLast = null, dDepthAt = 0, dDepthPos = null;
  var EMPTY = { type: 'FeatureCollection', features: [] };
  function line(coords) { return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} }; }
  function initDrive() {
    if (!window.maplibregl) return false;
    try {
      dmap = new maplibregl.Map({
        container: 'drive', interactive: false, attributionControl: { compact: true }, maxPitch: 80,
        center: [fix ? fix.lon : HOME[1], fix ? fix.lat : HOME[0]], zoom: dZoom, pitch: 70, bearing: course || 0, padding: { top: Math.round(window.innerHeight * 0.5), bottom: 0, left: 0, right: 0 },
        style: { version: 8,
          sources: {
            sat: { type: 'raster', tiles: [SAT], tileSize: 256, maxzoom: 18, attribution: 'Imagery: Esri' },
            depth: { type: 'raster', tiles: [depthQuery() + '&bbox={bbox-epsg-3857}'], tileSize: 512, maxzoom: 16, attribution: 'Depths: NOAA NCEI' },
            land: { type: 'raster', tiles: [landQuery() + '&bbox={bbox-epsg-3857}'], tileSize: 512, maxzoom: 16 },
            aids: { type: 'raster', tileSize: 512, minzoom: 12, maxzoom: 17, attribution: 'Markers: NOAA',
              tiles: [WMS.paper + '?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=6&STYLES=&CRS=EPSG:3857&WIDTH=512&HEIGHT=512&FORMAT=image/png&TRANSPARENT=true&BBOX={bbox-epsg-3857}'] },
            track: { type: 'geojson', data: EMPTY }, route: { type: 'geojson', data: EMPTY }
          },
          layers: [
            { id: 'sat', type: 'raster', source: 'sat', paint: { 'raster-saturation': 0.5, 'raster-contrast': 0.1, 'raster-brightness-min': 0.08 } },
            { id: 'land', type: 'raster', source: 'land', paint: { 'raster-opacity': 0.62 } },
            { id: 'depth', type: 'raster', source: 'depth', paint: { 'raster-opacity': 0.95 } },
            { id: 'track', type: 'line', source: 'track', paint: { 'line-color': '#ff2fd0', 'line-width': 3, 'line-opacity': 0.8 } },
            { id: 'routeCase', type: 'line', source: 'route', layout: { 'line-cap': 'round' }, paint: { 'line-color': '#1a1300', 'line-width': 12, 'line-opacity': 0.55 } },
            { id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round' }, paint: { 'line-color': '#ffe14a', 'line-width': 7 } },
            { id: 'aids', type: 'raster', source: 'aids' }
          ],
          sky: { 'sky-color': '#3d8fe6', 'horizon-color': '#ffcfa3', 'fog-color': '#ffe3c4',
                 'sky-horizon-blend': 0.7, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.55, 'atmosphere-blend': 0.6 }
        }
      });
      dmap.on('load', function () { drivePins(); driveView(); });
      window._dmap = dmap;
      return true;
    } catch (e) { dmap = null; return false; }
  }
  // Stylised land (sand at the waterline, greens above) painted over the satellite photo.
  function landQuery() {
    var rule = { rasterFunction: 'Colormap', rasterFunctionArguments: {
      Colormap: [[1, 246, 228, 172], [2, 190, 220, 128], [3, 120, 188, 96], [4, 84, 164, 84]],
      Raster: { rasterFunction: 'Remap', rasterFunctionArguments: {
        InputRanges: [0.05, 0.8, 0.8, 1.6, 1.6, 4, 4, 900], OutputValues: [1, 2, 3, 4], AllowUnmatched: false } } } };
    return DEM + '/exportImage?f=image&bboxSR=3857&imageSR=3857&size=512,512&format=png32' +
      '&interpolation=RSP_BilinearInterpolation&renderingRule=' + encodeURIComponent(JSON.stringify(rule));
  }
  // Depth numbers on the water ahead of and around the boat, on a fixed ~90 m grid.
  var dSound = [], dSoundKey = '', GL = 0.0008, GO = 0.0009;
  function driveSoundings() {
    if (!dmap || !fix || mode !== 'drive') return;
    var gi = Math.round(fix.lat / GL), gj = Math.round(fix.lon / GO), sector = course === null ? -1 : Math.round(course / 45);
    var key = gi + ',' + gj + ',' + sector + ',' + tideUsed() + ',' + S.safety;
    if (key === dSoundKey) return;
    dSoundKey = key;
    var pts = [], r = (course || 0) * Math.PI / 180;
    for (var a = -10; a <= 10; a++) for (var b = -10; b <= 10; b++) {
      var lat = (gi + a) * GL, lon = (gj + b) * GO;
      var dn = (lat - fix.lat) * 111320, de = (lon - fix.lon) * 111320 * Math.cos(fix.lat * Math.PI / 180);
      var d = Math.sqrt(dn * dn + de * de), ahead = dn * Math.cos(r) + de * Math.sin(r);
      var cross = Math.abs(-dn * Math.sin(r) + de * Math.cos(r));
      if (d < 35 || d > 850) continue;
      if (course !== null && (ahead < -90 || cross > 330)) continue;
      if (course === null && d > 450) continue;
      pts.push([+lon.toFixed(6), +lat.toFixed(6)]);
    }
    var mine = key;
    fetch(DEM + '/getSamples?f=json&returnFirstValueOnly=true&geometryType=esriGeometryMultipoint&geometry=' +
      encodeURIComponent(JSON.stringify({ points: pts, spatialReference: { wkid: 4326 } })))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (mine !== dSoundKey || !dmap) return;
        dSound.forEach(function (m) { m.remove(); }); dSound = [];
        (d.samples || []).forEach(function (sm) {
          var v = parseFloat(sm.value); if (isNaN(v)) return;
          if ((-v - DATUM) / FT < 0.25 || isGap((-v - DATUM) / FT)) return;
          var ft = (-v - DATUM) / FT + tideUsed(); if (ft < 0.5) return;
          var el = document.createElement('div');
          el.className = 'dsound' + (ft < +S.safety / 2 ? ' bad' : ft < +S.safety ? ' warn' : '');
          el.textContent = Math.floor(ft);
          dSound.push(new maplibregl.Marker({ element: el }).setLngLat([sm.location.x, sm.location.y]).addTo(dmap));
        });
      }).catch(function () { dSoundKey = ''; });
  }
  // Looking around in drive view: drag sideways to swing the camera, up/down to tilt, pinch to zoom.
  // Tap the compass to go back to straight behind the boat.
  var dBase = 0, dLook = 0, dPitch = 70;
  function driveSky() {
    // Where the horizon falls on screen for this tilt (camera focal length is 1.5 x screen height,
    // and the boat sits three quarters of the way down).
    var H = window.innerHeight, y = 0.761 * H - 1.5 * H * Math.tan((90 - dPitch) * Math.PI / 180);
    $('dSky').style.height = Math.max(0, Math.round(y)) + 'px';
    $('dGlint').style.top = Math.max(0, Math.round(y)) + 'px';
  }
  function driveView() {
    if (!dmap) return;
    if (fix) { driveUpdate(lastSpd, true); return; }
    dmap.jumpTo({ bearing: dBase + dLook, pitch: dPitch, zoom: dZoom, padding: { top: Math.round(window.innerHeight * 0.5), bottom: 0, left: 0, right: 0 } });
    $('dCompassSvg').style.transform = 'rotate(' + (-(dBase + dLook)) + 'deg)';
    $('boatTurn').style.transform = 'rotate(' + (-dLook) + 'deg)';
    $('dCompass').classList.toggle('off', Math.abs(dLook) > 1 || Math.abs(dPitch - 70) > 1);
    driveSky();
  }
  (function () {
    var el = $('drive'), pts = {}, lastDist = 0;
    function n() { return Object.keys(pts).length; }
    var holdT = null, holdAt = null;
    function cancelHold() { clearTimeout(holdT); holdT = null; }
    el.addEventListener('pointerdown', function (e) {
      cancelHold(); holdAt = [e.clientX, e.clientY];
      // Press and hold on the water to drop a pin there.
      holdT = setTimeout(function () {
        if (!dmap || n() !== 1) return;
        var r = el.getBoundingClientRect(), ll = dmap.unproject([holdAt[0] - r.left, holdAt[1] - r.top]);
        addWpt(ll.lat, ll.lng); toast('Pin dropped');
      }, 650);
    });
    el.addEventListener('pointerdown', function (e) { pts[e.pointerId] = [e.clientX, e.clientY]; lastDist = 0; try { el.setPointerCapture(e.pointerId); } catch (x) {} });
    el.addEventListener('pointermove', function (e) {
      var p = pts[e.pointerId]; if (!p) return;
      if (holdAt && Math.hypot(e.clientX - holdAt[0], e.clientY - holdAt[1]) > 8) cancelHold();
      var dx = e.clientX - p[0], dy = e.clientY - p[1]; pts[e.pointerId] = [e.clientX, e.clientY];
      if (n() === 1) {
        dLook = ((dLook - dx * 0.35 + 540) % 360) - 180;
        dPitch = Math.max(35, Math.min(78, dPitch - dy * 0.15));
        driveView();
      } else if (n() === 2) {
        var k = Object.keys(pts), a = pts[k[0]], b = pts[k[1]], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (lastDist) { dZoom = Math.max(13.5, Math.min(18.5, dZoom + Math.log2(d / lastDist))); driveView(); }
        lastDist = d;
      }
    });
    function up(e) { cancelHold(); delete pts[e.pointerId]; lastDist = 0; }
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    $('dCompass').addEventListener('click', function () { dLook = 0; dPitch = 70; driveView(); toast('View reset: behind the boat'); });
  })();
  function driveZoom(d) { dZoom = Math.max(13.5, Math.min(18.5, dZoom + d)); driveView(); }
  function drivePins() {
    if (!dmap) return;
    dMarkers.forEach(function (m) { m.remove(); }); dMarkers = [];
    wpts.forEach(function (w) {
      var t = typeOf(w), el = document.createElement('div'); el.className = 'dpin' + (w.id === goId ? ' active' : '');
      var dot = document.createElement('div'); dot.className = 'dot'; dot.textContent = t.e; dot.style.background = t.c;
      var tag = document.createElement('div'); tag.className = 'tag'; tag.textContent = w.name;
      el.appendChild(dot); el.appendChild(tag);
      el.addEventListener('click', function () { openWpt(w.id); });
      dMarkers.push(new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([w.lon, w.lat]).addTo(dmap));
    });
  }
  function driveUpdate(spd, snap) {
    var moving = spd !== null && spd !== undefined && spd > 0.5;
    $('dSpd').textContent = (spd === null || spd === undefined) ? '--' : (spd * (S.speed === 'kt' ? 1.94384 : 2.23694)).toFixed(1);
    $('dSpdU').textContent = S.speed;
    $('boat3d').classList.toggle('moving', moving);
    if (!goId) { $('dEta').textContent = course === null ? '---°' : ('00' + Math.round(course) % 360).slice(-3) + '°'; $('dEtaL').textContent = 'course'; }
    if (!dmap || mode !== 'drive' || !fix) return;
    if (course !== null) dBase = course;
    var view = { center: [fix.lon, fix.lat], zoom: dZoom, pitch: dPitch, bearing: dBase + dLook,
                 padding: { top: Math.round(window.innerHeight * 0.5), bottom: 0, left: 0, right: 0 } };
    if (snap || !dLast) dmap.jumpTo(view);
    else { view.duration = Math.min(1500, Math.max(300, Date.now() - dLast)); view.easing = function (t) { return t; }; dmap.easeTo(view); }
    dLast = Date.now();
    $('dCompassSvg').style.transform = 'rotate(' + (-view.bearing) + 'deg)';
    $('boatTurn').style.transform = 'rotate(' + (-dLook) + 'deg)';
    $('dCompass').classList.toggle('off', Math.abs(dLook) > 1 || Math.abs(dPitch - 70) > 1);
    driveSky();
    if (dmap.getSource('track')) {
      dmap.getSource('track').setData(S.track && track.length > 1 ? line(track.slice(-3000).map(function (p) { return [p[1], p[0]]; })) : EMPTY);
      var w = goId ? findWpt(goId) : null;
      dmap.getSource('route').setData(w && navLine ? line(navLine.map(function (p) { return [p[1], p[0]]; })) : EMPTY);
    }
    driveSoundings();
    updateTideTag();
    // Surveyed depth under the boat (not a depth sounder): refresh every few seconds while moving.
    var here = [fix.lat, fix.lon];
    if (Date.now() - dDepthAt > 4000 && (!dDepthPos || map.distance(dDepthPos, here) > 8)) {
      dDepthAt = Date.now(); dDepthPos = here;
      fetchDepth(fix.lat, fix.lon, function (ft) {
        $('dDepth').textContent = (ft === null || ft < 0.25 || isGap(ft)) ? '--' : '~' + Math.max(0, ft + tideUsed()).toFixed(0);
      });
    }
  }
  function driveNav(w, dist, brg, note) {
    $('dNav').hidden = !w; $('dStop').hidden = !w;
    if (!w) return;
    if (dist === null || dist === undefined) { $('dNavDist').textContent = '--'; $('dNavHint').textContent = w.name; return; }
    $('dNavDist').textContent = fmtDist(dist).toUpperCase();
    var hint = note ? note + ' · ' + w.name : w.name, rot = 0;
    if (course !== null && lastSpd !== null && lastSpd > 0.5) {
      var diff = ((brg - course + 540) % 360) - 180, a = Math.abs(diff), side = diff > 0 ? 'right' : 'left';
      rot = diff;
      hint = a < 10 ? 'Straight ahead' : a < 45 ? 'Bear ' + side : a < 135 ? 'Turn ' + side : 'Behind you';
      hint = (note || hint) + ' · ' + w.name;
      var min = dist / lastSpd / 60;
      $('dEta').textContent = min < 1 ? '<1' : min < 90 ? String(Math.round(min)) : (min / 60).toFixed(1);
      $('dEtaL').textContent = min < 90 ? 'min' : 'hr';
    } else { $('dEta').textContent = '--'; $('dEtaL').textContent = 'min'; }
    $('dArrow').style.transform = 'rotate(' + rot + 'deg)';
    $('dNavHint').textContent = hint;
  }
  function setMode(m) {
    if (m === 'drive' && !dmap && !initDrive()) { m = 'chart'; toast('3D view is not available on this device'); }
    mode = m;
    document.body.classList.toggle('drive', m === 'drive');
    $('btnMode').textContent = m === 'drive' ? '🗺️' : '🚤';
    if (m === 'drive') { dmap.resize(); driveUpdate(lastSpd, true); }
    else { map.invalidateSize(); if (fix) setFollow(true); else paintFollow(); chartSoundings(); }
  }
  $('btnMode').addEventListener('click', function () { closeSheets(); setMode(mode === 'drive' ? 'chart' : 'drive'); wakeOn(); });
  $('dStop').addEventListener('click', function () { goId = null; saveWpts(); });
  window.addEventListener('resize', function () { if (dmap && mode === 'drive') { dmap.resize(); driveUpdate(lastSpd, true); } });

  drawWpts(); updateNav(); paintFollow();
  setMode('drive');
  rebuildLayers();
  startGps();
  wakeOn();
  refreshStatus();
})();
