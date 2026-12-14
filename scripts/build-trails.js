// Builds shared/trails.js from an OpenStreetMap export (osm-trails.json): trail lines colored by their official blaze,
// paved park roads and paths in gray, and other trails in a neutral color. Blaze colors per Metro Parks' Warner Park
// Nature Center "Maps and Trails" page.
const fs = require('fs');
const PARKS = require('../shared/boundary');
const { makeChecker } = require('../shared/parkmiles');
const inPark = makeChecker(PARKS, null);
const src = process.argv[2] || '/home/claude/osm-trails.json';
const d = JSON.parse(fs.readFileSync(src, 'utf8'));
const BLAZE = [ // name pattern -> blaze key
  [/mossy ridge/i, 'red'], [/warner woods/i, 'white'], [/harpeth woods|^blue trail$/i, 'blue'], [/cane connector/i, 'candy'],
  [/burch woods|meadow view spur|valley view spur/i, 'burch'],
  [/hungry hawk/i, 'purple'], [/little acorn/i, 'green'], [/nature loop/i, 'yellow'], [/amphitheater/i, 'brown'],
];
const out = { paved: [], other: [], blazed: {} };
const simplify = (pts) => { // drop points closer than ~6 m to the last kept one
  const keep = [pts[0]];
  for (const p of pts.slice(1)) { const q = keep[keep.length - 1]; if (Math.hypot((p[0] - q[0]) * 111000, (p[1] - q[1]) * 90000) > 6) keep.push(p); }
  if (keep[keep.length - 1] !== pts[pts.length - 1]) keep.push(pts[pts.length - 1]);
  return keep.map(([a, b]) => [+a.toFixed(5), +b.toFixed(5)]);
};
for (const e of d.elements) {
  if (e.type !== 'way' || !e.geometry || e.geometry.length < 2) continue;
  const t = e.tags || {};
  if (t.golf || t.golf_cart) continue;
  const share = e.geometry.filter((g) => inPark({ lat: g.lat, lng: g.lon })).length / e.geometry.length;
  if (share < 0.3) continue;
  const line = simplify(e.geometry.map((g) => [g.lat, g.lon]));
  const hw = t.highway, name = t.name || '';
  let blaze = (BLAZE.find(([re]) => re.test(name)) || [])[1];
  if (!blaze && (hw === 'bridleway' || /horse/i.test(name))) blaze = 'horse';
  if (!blaze && (hw === 'cycleway' || t['mtb:scale'])) blaze = 'mtb';
  const paved = /^(tertiary|secondary|unclassified|residential|service|living_street)$/.test(hw) || /asphalt|paved|concrete/.test(t.surface || '');
  if (blaze) (out.blazed[blaze] ||= []).push(line);
  else if (paved) out.paved.push(line);
  else if (/^(path|footway|track|bridleway|cycleway|steps)$/.test(hw)) out.other.push(line);
}
const js = `// Warner Parks trails and paved roads, from OpenStreetMap (© OpenStreetMap contributors). Blaze colors per Metro Parks.
(function (root) { const TRAILS = ${JSON.stringify(out)};
if (typeof module !== 'undefined' && module.exports) module.exports = TRAILS; else root.WP_TRAILS = TRAILS; })(typeof window !== 'undefined' ? window : globalThis);
`;
fs.writeFileSync(__dirname + '/../shared/trails.js', js);
console.log('paved', out.paved.length, 'other', out.other.length, Object.entries(out.blazed).map(([k, v]) => k + ':' + v.length).join(' '), 'bytes', js.length);
