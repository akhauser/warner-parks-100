// Downloads the centerlines of roads that border or cut through the parks but don't count
// (Highway 100, Old Hickory Blvd, Page Rd, Chickering Rd) from OpenStreetMap, during the build.
// Writes shared/roads.js. If every source fails, an existing shared/roads.js is kept.
const fs = require('fs'), path = require('path');
const out = path.join(__dirname, '..', 'shared', 'roads.js');
const bbox = '36.035,-86.935,36.100,-86.855'; // south,west,north,east around the parks
const query = `[out:json][timeout:90];
(
  way["highway"]["name"~"Old Hickory|Page Road|Chickering|Highway 100",i](${bbox});
  way["highway"]["ref"~"(^|;| )(SR|TN|US)? ?100($|;)",i](${bbox});
);
out geom tags;`;
const endpoints = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter']; // last one is a retry
// Exactly these roads, and only actual roadways (never paths, trails, sidewalks or driveways).
const WANT = /^(old hickory (boulevard|blvd)|page road|chickering road|(state )?highway 100)$/i;
const ROADWAY = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential)(_link)?$/;
(async () => {
  for (const url of endpoints) {
    try {
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'warner-parks-100 (YFWP challenge site)' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      const roads = [];
      for (const w of data.elements || []) {
        const t = w.tags || {}, label = `${t.name || ''} ${t.ref || ''}`;
        if (!ROADWAY.test(t.highway || '')) continue;
        if (!WANT.test((t.name || '').trim()) && !/(^|;)\s*(SR|TN|US)?\s?100\s*($|;)/i.test(t.ref || '')) continue;
        if (!w.geometry || w.geometry.length < 2) continue;
        roads.push({ name: label.trim(), line: w.geometry.map((g) => [+g.lat.toFixed(6), +g.lon.toFixed(6)]) });
      }
      const found = ['old hickory', 'page road', 'chickering', '100'].filter((k) => roads.some((x) => x.name.toLowerCase().includes(k)));
      if (found.length < 4) throw new Error('only found: ' + found.join(', '));
      const names = [...new Set(roads.map((x) => x.name))];
      fs.writeFileSync(out, `// Roads that don't count (from OpenStreetMap, fetched ${new Date().toISOString().slice(0, 10)}): ${names.join(', ')}\n` +
        `(function (root) { const ROADS = ${JSON.stringify(roads.map((x) => x.line))};\n` +
        `if (typeof module !== 'undefined' && module.exports) module.exports = ROADS; else root.EXCLUDED_ROADS = ROADS; })(typeof window !== 'undefined' ? window : globalThis);\n`);
      console.log(`fetched ${roads.length} excluded road pieces from ${url}: ${names.join(', ')}`);
      return;
    } catch (e) { console.log(`roads: ${url} failed: ${e.message}`); }
  }
  if (fs.existsSync(out)) console.log('roads: using the existing shared/roads.js');
  else console.log('roads: WARNING no road exclusions available');
})();
