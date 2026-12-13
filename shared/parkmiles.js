// In-park mileage: takes a GPS track and returns how much of it falls inside the Warner Parks.
// Works in the browser and in Node. A track is an array of {lat, lng, t?} (t = ms timestamp, optional).
(function (root) {
  const R = 6371008.8; // earth radius, m
  const M_PER_MI = 1609.344;
  const EDGE_TOLERANCE_M = 10;   // a point this close outside the boundary still counts (GPS drift)
  const ROAD_BUFFER_M = 18;      // a point this close to an excluded road never counts
  const MAX_GAP_M = 400;         // a jump longer than this between points is a pause/teleport, not movement
  const toRad = (d) => (d * Math.PI) / 180;

  function haversine(a, b) {
    const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  // Flatten the boundary into a list of rings, each [[lng,lat],...], plus a bounding box for a fast reject.
  function prepare(parks) {
    const rings = [];
    for (const name of Object.keys(parks)) for (const poly of parks[name]) for (const ring of poly) rings.push(ring);
    let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
    for (const r of rings) for (const [x, y] of r) {
      if (y < minLat) minLat = y; if (y > maxLat) maxLat = y;
      if (x < minLng) minLng = x; if (x > maxLng) maxLng = x;
    }
    const pad = 0.001; // ~100 m
    return { rings, box: [minLng - pad, minLat - pad, maxLng + pad, maxLat + pad] };
  }

  // Even-odd rule across all rings: correct for separate polygons and for holes.
  function inRings(lng, lat, rings) {
    let inside = false;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
      }
    }
    return inside;
  }

  function nearEdge(lng, lat, rings, tolM) {
    const kx = Math.cos(toRad(lat)) * 111320, ky = 110540;
    const px = lng * kx, py = lat * ky;
    for (const ring of rings) {
      for (let i = 1; i < ring.length; i++) {
        const ax = ring[i - 1][0] * kx, ay = ring[i - 1][1] * ky, bx = ring[i][0] * kx, by = ring[i][1] * ky;
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
        t = Math.max(0, Math.min(1, t));
        if (Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) <= tolM) return true;
      }
    }
    return false;
  }

  // Excluded roads: [[ [lat,lng], ... ], ...] -> rings in [lng,lat] form so nearEdge() can measure distance to them.
  function prepareRoads(roads) {
    if (!roads || !roads.length) return null;
    return roads.map((line) => line.map(([lat, lng]) => [lng, lat]));
  }

  function makeChecker(parks, roads) {
    const { rings, box } = prepare(parks);
    const roadLines = prepareRoads(roads === undefined ? defaultRoads() : roads);
    return function isInside(p) {
      if (p.lng < box[0] || p.lat < box[1] || p.lng > box[2] || p.lat > box[3]) return false;
      if (!(inRings(p.lng, p.lat, rings) || nearEdge(p.lng, p.lat, rings, EDGE_TOLERANCE_M))) return false;
      return !(roadLines && nearEdge(p.lng, p.lat, roadLines, ROAD_BUFFER_M));
    };
  }

  function defaultRoads() {
    if (typeof root !== 'undefined' && root.EXCLUDED_ROADS) return root.EXCLUDED_ROADS;
    if (typeof require === 'function') { try { return require('./roads'); } catch (e) { return null; } }
    return null;
  }

  // Returns { totalMiles, parkMiles, maxMph, inPark: [bool per point] }
  function measure(track, parks, roads) {
    const isInside = makeChecker(parks, roads);
    const inPark = track.map(isInside);
    let total = 0, park = 0, maxMph = 0;
    for (let i = 1; i < track.length; i++) {
      const d = haversine(track[i - 1], track[i]);
      if (d > MAX_GAP_M) continue;
      total += d;
      if (inPark[i - 1] && inPark[i]) {
        park += d;
        const a = track[i - 1].t, b = track[i].t;
        if (a && b && b > a && d > 30) {
          const mph = (d / M_PER_MI) / ((b - a) / 3600000);
          if (mph > maxMph) maxMph = mph;
        }
      }
    }
    return { totalMiles: total / M_PER_MI, parkMiles: park / M_PER_MI, maxMph, inPark };
  }

  // Speeds above these (sustained between GPS points inside the park) get flagged for review.
  const MAX_MPH = { walk: 9, hike: 9, run: 16, ride: 40, horse: 25, other: 40 };

  // GPX text -> track. Regex-based so it runs the same in Node and the browser.
  function parseGpx(text) {
    const pts = [];
    const re = /<(?:\w+:)?(?:trkpt|rtept)\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?(?:trkpt|rtept)>|<(?:\w+:)?(?:trkpt|rtept)\b([^>]*)\/>/g;
    let m;
    while ((m = re.exec(text))) {
      const attrs = m[1] || m[3] || '', body = m[2] || '';
      const lat = /lat\s*=\s*["']([-\d.]+)/.exec(attrs), lon = /lon\s*=\s*["']([-\d.]+)/.exec(attrs);
      if (!lat || !lon) continue;
      const tm = /<(?:\w+:)?time>([^<]+)</.exec(body);
      pts.push({ lat: +lat[1], lng: +lon[1], t: tm ? Date.parse(tm[1]) : undefined });
    }
    return pts;
  }

  // Activity type written in the file (GPX <type>, or a FIT file's sport) -> walk | run | ride | hike | horse, or null.
  function kindFromLabel(label) {
    if (label == null) return null;
    const t = String(label).trim().toLowerCase();
    if (!t) return null;
    const STRAVA_CODES = { 1: 'ride', 9: 'run', 10: 'walk' }; // Strava's numeric GPX types
    if (/^\d+$/.test(t)) return STRAVA_CODES[+t] || null;
    if (/horse|equestrian|riding_horse/.test(t)) return 'horse';
    if (/run|jog/.test(t)) return 'run';
    if (/cycl|bik|ride|mtb|gravel|velo/.test(t)) return 'ride';
    if (/hik|trek|mountaineer/.test(t)) return 'walk'; // hikes and walks are one type
    if (/walk/.test(t)) return 'walk';
    return null;
  }
  function gpxActivityType(text) {
    const trk = /<(?:\w+:)?trk\b[\s\S]*?<(?:\w+:)?trkseg/.exec(text); // the <type> that belongs to the track, before its points
    const m = /<(?:\w+:)?type>\s*([^<]+?)\s*<\/(?:\w+:)?type>/.exec(trk ? trk[0] : text);
    return kindFromLabel(m && m[1]);
  }

  const api = { measure, parseGpx, makeChecker, haversine, MAX_MPH, M_PER_MI, kindFromLabel, gpxActivityType };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ParkMiles = api;
})(typeof window !== 'undefined' ? window : globalThis);
