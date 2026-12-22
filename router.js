/* Water route planner.
 *
 * Downloads NOAA's seafloor survey for the area between the boat and the destination as a grid,
 * marks every cell that is too shallow (or land) as blocked, and finds the shortest path through
 * the rest that prefers deeper water and keeps away from the edges of shallows.
 *
 * ChannelRouter.plan({ from:[lat,lon], to:[lat,lon], minDepth, tide, dem, datum }) -> Promise of
 *   { coords:[[lat,lon],...], meters, shallowest }   (rejects with Error('noroute' | 'start' | 'end' | 'data'))
 */
(function () {
  'use strict';
  var GAP = [-0.785, -0.755], GAPCLASS = 200;
  var R = 6378137, FT = 0.3048, STEP = 0.5, LOW = -3, HIGH = 40;   // depth classes: half-foot steps, -3..40 ft
  function mx(lon) { return R * lon * Math.PI / 180; }
  function my(lat) { return R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)); }
  function lonOf(x) { return x / R * 180 / Math.PI; }
  function latOf(y) { return (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * 180 / Math.PI; }

  // Ask the server to paint each depth class as its own red value, so depths can be read back from pixels.
  function classRule(datum) {
    var rng = [], out = [], cm = [], n = Math.round((HIGH - LOW) / STEP);
    function elev(ft) { return +(-(ft * FT + datum)).toFixed(3); }
    // GAP is the constant the survey uses where it has no measurement; give it its own class so it can be blocked.
    for (var i = 0; i < n; i++) {
      var lo = elev(LOW + (i + 1) * STEP), hi = elev(LOW + i * STEP); cm.push([i + 1, i + 1, 0, 0]);
      if (lo < GAP[0] && hi > GAP[1]) { rng.push(lo, GAP[0], GAP[1], hi); out.push(i + 1, i + 1); }
      else if (hi > GAP[0] && hi <= GAP[1]) { if (lo < GAP[0]) { rng.push(lo, GAP[0]); out.push(i + 1); } }
      else if (lo >= GAP[0] && lo < GAP[1]) { if (hi > GAP[1]) { rng.push(GAP[1], hi); out.push(i + 1); } }
      else { rng.push(lo, hi); out.push(i + 1); }
    }
    rng.push(GAP[0], GAP[1]); out.push(GAPCLASS); cm.push([GAPCLASS, GAPCLASS, 0, 0]);
    rng.push(-2000, elev(HIGH)); out.push(n + 1); cm.push([n + 1, n + 1, 0, 0]);
    return { rasterFunction: 'Colormap', rasterFunctionArguments: { Colormap: cm, Raster: {
      rasterFunction: 'Remap', rasterFunctionArguments: { InputRanges: rng, OutputValues: out, AllowUnmatched: false } } } };
  }

  function fetchGrid(o, box, W, H) {
    var body = new URLSearchParams({
      f: 'image', bbox: box.join(','), bboxSR: '3857', imageSR: '3857', size: W + ',' + H, format: 'png32',
      interpolation: 'RSP_BilinearInterpolation', renderingRule: JSON.stringify(classRule(o.datum))
    });
    return fetch(o.dem + '/exportImage', { method: 'POST', body: body })
      .then(function (r) { if (!r.ok) throw new Error('data'); return r.blob(); })
      .then(function (b) { return createImageBitmap(b); })
      .then(function (bmp) {
        var c = document.createElement('canvas'); c.width = W; c.height = H;
        var g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(bmp, 0, 0, W, H);
        var px = g.getImageData(0, 0, W, H).data, depth = new Float32Array(W * H);
        for (var i = 0; i < W * H; i++) {
          var cls = px[i * 4 + 3] > 200 ? px[i * 4] : 0;
          depth[i] = cls === GAPCLASS ? -50 : cls ? LOW + (cls - 1) * STEP + o.tide : -99;   // -50 = no measurement, -99 = land;     // lower edge of the class: the cautious reading
        }
        return depth;
      });
  }

  function Heap() { this.k = []; this.v = []; }
  Heap.prototype.push = function (key, val) {
    var k = this.k, v = this.v, i = k.length; k.push(key); v.push(val);
    while (i > 0) { var p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
    k[i] = key; v[i] = val;
  };
  Heap.prototype.pop = function () {
    var k = this.k, v = this.v, top = v[0], lk = k.pop(), lv = v.pop(), n = k.length;
    if (n) { var i = 0; for (;;) { var c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && k[c + 1] < k[c]) c++; if (k[c] >= lk) break; k[i] = k[c]; v[i] = v[c]; i = c; } k[i] = lk; v[i] = lv; }
    return top;
  };

  function nearestOpen(open, W, H, x, y, maxR) {
    if (x >= 0 && y >= 0 && x < W && y < H && open[y * W + x]) return [x, y];
    for (var r = 1; r <= maxR; r++) {
      var best = null, bd = Infinity;
      for (var dy = -r; dy <= r; dy++) for (var dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        var X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= W || Y >= H || !open[Y * W + X]) continue;
        var d = dx * dx + dy * dy; if (d < bd) { bd = d; best = [X, Y]; }
      }
      if (best) return best;
    }
    return null;
  }

  function simplify(pts, tol) {       // Douglas-Peucker
    if (pts.length < 3) return pts;
    var keep = new Uint8Array(pts.length), stack = [[0, pts.length - 1]]; keep[0] = keep[pts.length - 1] = 1;
    while (stack.length) {
      var s = stack.pop(), a = pts[s[0]], b = pts[s[1]], md = 0, mi = -1;
      var dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
      for (var i = s[0] + 1; i < s[1]; i++) { var d = Math.abs(dy * (pts[i][0] - a[0]) - dx * (pts[i][1] - a[1])) / len; if (d > md) { md = d; mi = i; } }
      if (md > tol) { keep[mi] = 1; stack.push([s[0], mi], [mi, s[1]]); }
    }
    return pts.filter(function (_, i) { return keep[i]; });
  }
  function smooth(pts) {              // Chaikin corner rounding, endpoints kept
    if (pts.length < 3) return pts;
    var out = [pts[0]];
    for (var i = 0; i < pts.length - 1; i++) {
      var a = pts[i], b = pts[i + 1];
      out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    out.push(pts[pts.length - 1]); return out;
  }

  function plan(o) {
    var ax = mx(o.from[1]), ay = my(o.from[0]), bx = mx(o.to[1]), by = my(o.to[0]);
    var span = Math.hypot(bx - ax, by - ay), pad = Math.max(2200, span * 0.4);
    var x0 = Math.min(ax, bx) - pad, x1 = Math.max(ax, bx) + pad, y0 = Math.min(ay, by) - pad, y1 = Math.max(ay, by) + pad;
    var cell = Math.max(9, Math.max(x1 - x0, y1 - y0) / 1800);          // Mercator metres per cell (about 8 m on the water at best)
    var W = Math.ceil((x1 - x0) / cell), H = Math.ceil((y1 - y0) / cell);
    x1 = x0 + W * cell; y0 = y1 - H * cell;
    var ground = cell * Math.cos(o.from[0] * Math.PI / 180);            // real metres per cell

    return fetchGrid(o, [x0, y0, x1, y1], W, H).then(function (depth) {
      var N = W * H, open = new Uint8Array(N), i, x, y;
      // Canals: the survey laser often cannot see the bottom of a narrow canal and records the water
      // surface instead, so it reads as "dry". A cell at about water level with land close by on two
      // opposite sides is treated as canal water of unknown depth: allowed, but only when needed.
      var canal = new Uint8Array(N), reach = Math.max(2, Math.ceil(70 / ground));
      var AX = [1, 0, 1, 1], AY = [0, 1, 1, -1];
      function landWithin(cx, cy, dx, dy) {
        for (var k = 1; k <= reach; k++) { var X = cx + dx * k, Y = cy + dy * k; if (X < 0 || Y < 0 || X >= W || Y >= H) return false; if (depth[Y * W + X] < -90) return true; }
        return false;
      }
      for (y = 0; y < H; y++) for (x = 0; x < W; x++) {
        i = y * W + x;
        if (depth[i] < -40 || depth[i] >= o.minDepth) continue;   // land, or already deep enough
        for (var a = 0; a < 4; a++) if (landWithin(x, y, AX[a], AY[a]) && landWithin(x, y, -AX[a], -AY[a])) { canal[i] = 1; break; }
      }
      for (i = 0; i < N; i++) open[i] = (depth[i] >= o.minDepth || canal[i]) ? 1 : 0;

      // Distance (in cells) from each open cell to the nearest blocked one, to keep the route off the edges.
      var edge = new Float32Array(N), BIG = 1e6;
      for (i = 0; i < N; i++) edge[i] = open[i] ? BIG : 0;
      for (y = 0; y < H; y++) for (x = 0; x < W; x++) { i = y * W + x; if (!edge[i]) continue;
        if (x > 0) edge[i] = Math.min(edge[i], edge[i - 1] + 1);
        if (y > 0) { edge[i] = Math.min(edge[i], edge[i - W] + 1); if (x > 0) edge[i] = Math.min(edge[i], edge[i - W - 1] + 1.414); if (x < W - 1) edge[i] = Math.min(edge[i], edge[i - W + 1] + 1.414); } }
      for (y = H - 1; y >= 0; y--) for (x = W - 1; x >= 0; x--) { i = y * W + x; if (!edge[i]) continue;
        if (x < W - 1) edge[i] = Math.min(edge[i], edge[i + 1] + 1);
        if (y < H - 1) { edge[i] = Math.min(edge[i], edge[i + W] + 1); if (x < W - 1) edge[i] = Math.min(edge[i], edge[i + W + 1] + 1.414); if (x > 0) edge[i] = Math.min(edge[i], edge[i + W - 1] + 1.414); } }

      var want = 25 / ground;          // try to stay about 25 m from anything too shallow
      var cost = new Float32Array(N);
      for (i = 0; i < N; i++) {
        if (!open[i]) continue;
        if (canal[i]) { cost[i] = 3; continue; }
        var c = 1, spare = depth[i] - o.minDepth;
        if (spare < 3) c += (3 - spare) * 0.9;                           // thin water costs more
        if (edge[i] < want) c += (want - edge[i]) / want * 3;            // hugging a shoal costs more
        cost[i] = c;
      }

      var snapR = Math.ceil(400 / ground);
      var s = nearestOpen(open, W, H, Math.floor((ax - x0) / cell), Math.floor((y1 - ay) / cell), snapR);
      var t = nearestOpen(open, W, H, Math.floor((bx - x0) / cell), Math.floor((y1 - by) / cell), snapR);
      if (!s) throw new Error('start');
      if (!t) throw new Error('end');
      var si = s[1] * W + s[0], ti = t[1] * W + t[0];

      // A* over the 8 neighbours of each cell.
      var g = new Float32Array(N).fill(Infinity), from = new Int32Array(N).fill(-1), done = new Uint8Array(N), heap = new Heap();
      var DX = [1, -1, 0, 0, 1, 1, -1, -1], DY = [0, 0, 1, -1, 1, -1, 1, -1], DL = [1, 1, 1, 1, 1.4142, 1.4142, 1.4142, 1.4142];
      function h(ix, iy) { var dx = Math.abs(ix - t[0]), dy = Math.abs(iy - t[1]); return Math.max(dx, dy) + 0.4142 * Math.min(dx, dy); }
      g[si] = 0; heap.push(h(s[0], s[1]), si);
      var found = false;
      while (heap.k.length) {
        var cur = heap.pop(); if (done[cur]) continue; done[cur] = 1;
        if (cur === ti) { found = true; break; }
        var cx = cur % W, cy = (cur - cx) / W;
        for (var d = 0; d < 8; d++) {
          var nx = cx + DX[d], ny = cy + DY[d]; if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          var ni = ny * W + nx; if (!open[ni] || done[ni]) continue;
          if (d > 3 && (!open[cy * W + nx] || !open[ny * W + cx])) continue;    // no squeezing diagonally past a blocked corner
          var ng = g[cur] + DL[d] * (cost[cur] + cost[ni]) / 2;
          if (ng < g[ni]) { g[ni] = ng; from[ni] = cur; heap.push(ng + h(nx, ny), ni); }
        }
      }
      if (!found) throw new Error('noroute');

      var cells = [], shallowest = 999, canalCells = 0;
      for (i = ti; i !== -1; i = from[i]) { cells.push([i % W, Math.floor(i / W)]); if (canal[i]) canalCells++; else if (depth[i] < shallowest) shallowest = depth[i]; }
      cells.reverse();
      var pts = smooth(smooth(simplify(cells, 0.9)));
      var coords = pts.map(function (p) { return [latOf(y1 - (p[1] + 0.5) * cell), lonOf(x0 + (p[0] + 0.5) * cell)]; });
      var meters = 0;
      for (i = 1; i < pts.length; i++) meters += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) * ground;
      return { coords: coords, meters: meters, shallowest: shallowest, canalMeters: canalCells * ground * 1.1, cellMeters: ground };
    });
  }

  window.ChannelRouter = { plan: plan };
})();
