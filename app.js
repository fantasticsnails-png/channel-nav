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

  // ---- Saved settings
  var defaults = { chart: 'paper', overlay: false, color: '0', depth: '2', safety: '6',
                   speed: 'kt', track: true, awake: true, look: true, notes: false };
  var S = Object.assign({}, defaults, load('cn.settings', {}));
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

  function makeChart(kind, transparent) {
    return L.tileLayer.wms(WMS[kind], {
      layers: S.notes ? '0,1,2,3,4,5,6,7,9,10,11,12' : '0,1,2,3,4,6,7,9,10,11,12', format: 'image/png', version: '1.3.0',
      transparent: !!transparent, opacity: transparent ? 0.75 : 1,
      tileSize: 512, detectRetina: false, maxZoom: 19, keepBuffer: 3,
      display_params: displayParams(),
      attribution: 'Charts: NOAA Office of Coast Survey'
    });
  }

  function rebuildLayers() {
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

    if (follow) recenter(false); else $('btnRecenter').hidden = false;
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
  $('btnZoomIn').addEventListener('click', function () { map.zoomIn(1); });
  $('btnZoomOut').addEventListener('click', function () { map.zoomOut(1); });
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
  function saveWpts() { save('cn.wpts', wpts); save('cn.go', goId); drawWpts(); drawList(); updateNav(); }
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
        save('cn.wpts', wpts); drawWpts(); updateNav(); paintTypes(w);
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
  function updateNav() {
    var w = goId ? findWpt(goId) : null;
    if (!w) { $('navbar').hidden = true; routeLine.setLatLngs([]); return; }
    $('navbar').hidden = false; $('nbName').textContent = 'TO ' + w.name;
    if (!fix) { $('nbInfo').textContent = 'Waiting for GPS…'; routeLine.setLatLngs([]); return; }
    var a = [fix.lat, fix.lon], b = [w.lat, w.lon], dist = map.distance(a, b);
    routeLine.setLatLngs([a, b]);
    var s = fmtDist(dist) + '  ·  ' + ('00' + Math.round(bearing(a, b)) % 360).slice(-3) + '°';
    if (lastSpd !== null && lastSpd > 0.5) {
      var min = dist / lastSpd / 60;
      s += '  ·  ' + (min < 1 ? '<1 min' : min < 90 ? Math.round(min) + ' min' : (min / 60).toFixed(1) + ' hr');
    }
    $('nbInfo').textContent = s;
    var near = dist < Math.max(30, fix.acc * 2);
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
  $('wAddCenter').addEventListener('click', function () { var c = map.getCenter(); addWpt(c.lat, c.lng); });
  $('wAddBoat').addEventListener('click', function () {
    if (!fix) { toast('No GPS position yet'); return; }
    addWpt(fix.lat, fix.lon);
  });
  $('wName').addEventListener('input', function () {
    var w = findWpt(openId); if (!w) return;
    w.name = this.value.trim() || 'Pin'; save('cn.wpts', wpts); drawWpts(); updateNav();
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

  drawWpts(); updateNav(); paintFollow();
  rebuildLayers();
  startGps();
  wakeOn();
  refreshStatus();
})();
