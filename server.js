// Warner Parks 100 — challenge site.
// One small Node service: serves the site, stores entries in SQLite, and syncs from Strava.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const Database = require('better-sqlite3');
const PARKS = require('./shared/boundary');
const { measure, MAX_MPH } = require('./shared/parkmiles');

const cfg = {
  port: +process.env.PORT || 3000,
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  dbPath: process.env.DB_PATH || path.join(__dirname, 'data.sqlite'),
  goalMiles: +process.env.GOAL_MILES || 100,
  start: process.env.CHALLENGE_START || '2027-01-01',
  end: process.env.CHALLENGE_END || '2027-12-31',
  stravaClientId: process.env.STRAVA_CLIENT_SECRET ? process.env.STRAVA_CLIENT_ID : undefined, // Strava is on only when both are set
  stravaClientSecret: process.env.STRAVA_CLIENT_SECRET,
  stravaVerifyToken: process.env.STRAVA_VERIFY_TOKEN || 'wp100-verify',
  // Strava's API agreement limits showing one athlete's Strava data to other people.
  // Keep this false until Strava confirms the opt-in leaderboard is allowed.
  leaderboardIncludesStrava: process.env.LEADERBOARD_INCLUDES_STRAVA === 'true',
  adminKey: process.env.ADMIN_KEY,
  // Testing only: let uploads and hand-logged miles from any date count. Strava sync still uses the challenge dates.
  testAnyDate: process.env.TEST_ANY_DATE === 'true',
  resendKey: process.env.RESEND_API_KEY,
  mailFrom: process.env.MAIL_FROM || 'Warner Parks 100 <hello@warnerparks100.org>',
  stravaApi: process.env.STRAVA_API_BASE || 'https://www.strava.com',
};

// ---------- database ----------
const db = new Database(cfg.dbPath);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  session TEXT NOT NULL UNIQUE,
  on_leaderboard INTEGER NOT NULL DEFAULT 1,
  strava_athlete_id INTEGER UNIQUE,
  strava_access TEXT, strava_refresh TEXT, strava_expires INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  source TEXT NOT NULL,            -- upload | manual | strava
  source_ref TEXT,                 -- file hash or strava activity id (dedupe)
  date TEXT NOT NULL,              -- YYYY-MM-DD
  kind TEXT NOT NULL,              -- walk | run | ride | other
  park_miles REAL NOT NULL,
  total_miles REAL,
  flagged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(person_id, source, source_ref)
);
`);
// Uploaded files keep a simplified route (shown only to their owner). Strava routes are never stored:
// they're fetched from Strava when the owner opens the activity.
if (!db.prepare("SELECT 1 FROM pragma_table_info('entries') WHERE name='route'").get()) db.exec('ALTER TABLE entries ADD COLUMN route TEXT');
// Heat map: anonymous ~50 m grid squares each activity passed through inside the park. No routes, no times.
db.exec(`CREATE TABLE IF NOT EXISTS heat_cells (person_id INTEGER NOT NULL, ref TEXT NOT NULL, cell TEXT NOT NULL, UNIQUE(person_id, ref, cell))`);
const CELL_LAT = 0.00045, CELL_LNG = 0.00055;
const HEAT_MAP = process.env.HEAT_MAP === 'on'; // off: nothing is collected or shown
if (!HEAT_MAP) db.exec('DELETE FROM heat_cells');
function saveHeat(personId, ref, track, inPark) {
  if (!HEAT_MAP) return;
  const cells = new Set();
  track.forEach((p, i) => { if (inPark[i]) cells.add(`${Math.round(p.lat / CELL_LAT)}:${Math.round(p.lng / CELL_LNG)}`); });
  db.prepare('DELETE FROM heat_cells WHERE person_id=? AND ref=?').run(personId, String(ref));
  const ins = db.prepare('INSERT OR IGNORE INTO heat_cells VALUES (?,?,?)');
  db.transaction(() => { for (const c of cells) ins.run(personId, String(ref), c); })();
}

// Test accounts (any @example.com email) stay in the database for checks but never count in public numbers.
if (!db.prepare("SELECT 1 FROM pragma_table_info('people') WHERE name='test'").get()) db.exec('ALTER TABLE people ADD COLUMN test INTEGER NOT NULL DEFAULT 0');
db.exec("UPDATE people SET test = 1 WHERE email LIKE '%@example.com'");

const q = {
  personBySession: db.prepare('SELECT * FROM people WHERE session = ?'),
  personByEmail: db.prepare('SELECT * FROM people WHERE email = ?'),
  personByAthlete: db.prepare('SELECT * FROM people WHERE strava_athlete_id = ?'),
  insertPerson: db.prepare('INSERT INTO people (name, email, session, on_leaderboard) VALUES (?, ?, ?, ?)'),
  upsertEntry: db.prepare(`INSERT INTO entries (person_id, source, source_ref, date, kind, park_miles, total_miles, flagged, route)
    VALUES (@person_id, @source, @source_ref, @date, @kind, @park_miles, @total_miles, @flagged, @route)
    ON CONFLICT(person_id, source, source_ref) DO UPDATE SET date=excluded.date, kind=excluded.kind,
      park_miles=excluded.park_miles, total_miles=excluded.total_miles, flagged=excluded.flagged, route=excluded.route`),
  entriesFor: db.prepare(`SELECT id, source, CASE WHEN source = 'strava' THEN source_ref END AS strava_id, date, kind, park_miles, total_miles, flagged,
    (source = 'strava' OR route IS NOT NULL) AS has_route FROM entries WHERE person_id = ? ORDER BY date DESC, id DESC`),
  totalFor: db.prepare('SELECT COALESCE(SUM(park_miles),0) AS miles FROM entries WHERE person_id = ?'),
};

const kinds = ['walk', 'run', 'ride', 'other']; // hikes count as walks
const normKind = (k) => (k === 'hike' ? 'walk' : k === 'horse' ? 'other' : k);
db.exec("UPDATE entries SET kind = 'walk' WHERE kind = 'hike'"); // older entries
db.exec("UPDATE entries SET kind = 'other' WHERE kind = 'horse'");
const round1 = (n) => Math.round(n * 10) / 10;
const inWindow = (d) => d >= cfg.start && d <= cfg.end;
const uploadDateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && (cfg.testAnyDate || inWindow(d));

function publicPerson(p) {
  const miles = q.totalFor.get(p.id).miles;
  return {
    name: p.name, email: p.email.endsWith(NO_EMAIL) ? null : p.email, needsEmail: p.email.endsWith(NO_EMAIL), onLeaderboard: !!p.on_leaderboard,
    strava: !!p.strava_athlete_id, stravaAvailable: !!cfg.stravaClientId,
    miles: round1(miles), goal: cfg.goalMiles,
    entries: q.entriesFor.all(p.id).map((e) => ({ ...e, park_miles: round1(e.park_miles),
      total_miles: e.total_miles == null ? null : round1(e.total_miles), flagged: !!e.flagged, has_route: !!e.has_route })),
  };
}

// ---------- app ----------
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/shared', express.static(path.join(__dirname, 'shared')));

const COOKIE = 'wp100';
const cookieOpts = { httpOnly: true, sameSite: 'lax', secure: cfg.baseUrl.startsWith('https'), maxAge: 400 * 86400e3 };
function me(req) { const s = req.cookies[COOKIE]; return s ? q.personBySession.get(s) : null; }
function requireMe(req, res, next) { const p = me(req); if (!p) return res.status(401).json({ error: 'Please sign in.' }); req.person = p; next(); }

app.get('/api/config', (req, res) => res.json({ goal: cfg.goalMiles, start: cfg.start, end: cfg.end, strava: !!cfg.stravaClientId }));

// ---------- sign-in helpers (Strava and Google) ----------
const NO_EMAIL = '@no-email.invalid'; // placeholder for people who joined with Strava, which doesn't share email addresses
const OAUTH_COOKIE = 'wp100_oauth';
function startOAuth(res, kind) { // random state kept in a short-lived cookie, checked on the way back
  const state = kind + '.' + crypto.randomBytes(16).toString('hex');
  res.cookie(OAUTH_COOKIE, state, { httpOnly: true, sameSite: 'lax', secure: cfg.baseUrl.startsWith('https'), maxAge: 10 * 60e3 });
  return state;
}
function checkOAuth(req, res, kind) {
  const ok = req.query.state && req.cookies[OAUTH_COOKIE] === req.query.state && req.query.state.startsWith(kind + '.');
  res.clearCookie(OAUTH_COOKIE);
  return ok;
}
function signIn(res, person) { res.cookie(COOKIE, person.session, cookieOpts); }
function createPerson(name, email) {
  const session = crypto.randomBytes(24).toString('hex');
  q.insertPerson.run(String(name || 'Park friend').slice(0, 60), email, session, 1);
  if (email.endsWith('@example.com')) db.prepare('UPDATE people SET test = 1 WHERE email = ?').run(email);
  return q.personBySession.get(session);
}

// Community totals (aggregate only) + opt-in leaderboard
app.get('/api/community', (req, res) => {
  const kind = kinds.includes(normKind(req.query.kind)) ? normKind(req.query.kind) : null;
  const agg = db.prepare(`SELECT (SELECT COUNT(*) FROM people WHERE test = 0) AS people,
    (SELECT COALESCE(SUM(e.park_miles),0) FROM entries e JOIN people p ON p.id = e.person_id WHERE p.test = 0) AS miles`).get();
  const finishers = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT e.person_id FROM entries e JOIN people p ON p.id = e.person_id
    WHERE p.test = 0 GROUP BY e.person_id HAVING SUM(e.park_miles) >= ?)`).get(cfg.goalMiles).n;
  const sourceFilter = cfg.leaderboardIncludesStrava ? '' : "AND e.source != 'strava'";
  const board = db.prepare(`SELECT p.name, SUM(e.park_miles) AS miles FROM people p JOIN entries e ON e.person_id = p.id
    WHERE p.on_leaderboard = 1 AND p.test = 0 ${sourceFilter} ${kind ? 'AND e.kind = @kind' : ''} GROUP BY p.id ORDER BY miles DESC LIMIT 100`).all(...(kind ? [{ kind }] : []))
    .map((r) => ({ name: r.name, miles: round1(r.miles) }));
  res.json({ people: agg.people, miles: Math.round(agg.miles), finishers, leaderboard: board, goal: cfg.goalMiles, kind,
    leaderboardNote: cfg.leaderboardIncludesStrava ? null : 'Miles synced from Strava count toward your total but aren’t shown here.' });
});

app.get('/api/heat', (req, res) => {
  if (!HEAT_MAP) return res.status(404).json({ error: 'Not found' });
  const rows = db.prepare(`SELECT h.cell, COUNT(*) AS n FROM heat_cells h JOIN people p ON p.id = h.person_id WHERE p.test = 0 GROUP BY h.cell`).all();
  res.set('Cache-Control', 'public, max-age=300')
    .json(rows.map((r) => { const [i, j] = r.cell.split(':').map(Number); return [+(i * CELL_LAT).toFixed(5), +(j * CELL_LNG).toFixed(5), r.n]; }));
});

app.get('/api/me', requireMe, (req, res) => res.json(publicPerson(req.person)));
app.post('/api/me', requireMe, (req, res) => {
  if (typeof req.body.onLeaderboard === 'boolean') db.prepare('UPDATE people SET on_leaderboard=? WHERE id=?').run(req.body.onLeaderboard ? 1 : 0, req.person.id);
  if (typeof req.body.email === 'string') {
    const email = req.body.email.trim().toLowerCase().slice(0, 120);
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'That email doesn’t look right.' });
    const other = q.personByEmail.get(email);
    if (other && other.id !== req.person.id) return res.status(409).json({ error: 'That email is already used by another sign-up.' });
    db.prepare('UPDATE people SET email=? WHERE id=?').run(email, req.person.id);
  }
  res.json(publicPerson(q.personBySession.get(req.person.session)));
});
app.post('/api/signout', (req, res) => res.clearCookie(COOKIE).json({ ok: true }));

// Hand-logged miles are not allowed: every entry must come from a GPS file or Strava.

// Route for one of your own activities: [[lat, lng, inPark(0/1)], ...]
app.get('/api/entries/:id/route', requireMe, async (req, res) => {
  const e = db.prepare('SELECT * FROM entries WHERE id = ? AND person_id = ?').get(+req.params.id, req.person.id);
  if (!e) return res.status(404).json({ error: 'Not found.' });
  try {
    if (e.route) return res.json({ route: JSON.parse(e.route), parkMiles: round1(e.park_miles), totalMiles: round1(e.total_miles) });
    if (e.source === 'strava' && req.person.strava_athlete_id) {
      const a = await strava(req.person, `/activities/${e.source_ref}`);
      const st = a && await strava(req.person, `/activities/${e.source_ref}/streams?keys=latlng&key_by_type=true`);
      if (!st || !st.latlng) return res.status(404).json({ error: 'Strava has no GPS route for this activity.' });
      const track = st.latlng.data.map(([lat, lng]) => ({ lat, lng }));
      const r = measure(track, PARKS);
      return res.json({ route: simplifyRoute(track, r.inPark), parkMiles: round1(e.park_miles), totalMiles: round1(e.total_miles), name: a.name });
    }
    res.status(404).json({ error: 'No route saved for this one.' });
  } catch (x) { console.error(x); res.status(502).json({ error: 'Couldn’t load the route right now.' }); }
});

// The full GPS route, every point, with its in-park flag.
function simplifyRoute(track, inPark) {
  return track.map((p, i) => [+p.lat.toFixed(6), +p.lng.toFixed(6), inPark[i] ? 1 : 0]);
}

// ---------- Strava ----------
const STRAVA_TYPES = { Walk: 'walk', Hike: 'walk', Run: 'run', TrailRun: 'run', Ride: 'ride', MountainBikeRide: 'ride',
  GravelRide: 'ride', EBikeRide: 'ride', EMountainBikeRide: 'ride', VirtualRide: null, VirtualRun: null };

// One Strava flow does three jobs: connect Strava for someone signed in, sign in someone who connected before,
// or create an account for someone new. Every path also turns on activity sync.
app.get('/strava/connect', (req, res) => {
  if (!cfg.stravaClientId) return res.redirect('/#signin');
  const u = new URL(cfg.stravaApi + '/oauth/authorize');
  u.search = new URLSearchParams({ client_id: cfg.stravaClientId, response_type: 'code', approval_prompt: 'auto',
    redirect_uri: `${cfg.baseUrl}/strava/callback`, scope: 'activity:read_all', state: startOAuth(res, 'strava') }).toString();
  res.redirect(u.toString());
});

app.get('/strava/callback', async (req, res) => {
  let p = me(req);
  const back = p ? '#me' : '#signin';
  if (req.query.error) return res.redirect('/?strava=cancelled' + back);
  if (!checkOAuth(req, res, 'strava')) return res.redirect('/?strava=failed' + back);
  if (!String(req.query.scope || '').includes('activity:read')) return res.redirect('/?strava=scope' + back);
  try {
    const tok = await stravaToken({ grant_type: 'authorization_code', code: req.query.code });
    const owner = q.personByAthlete.get(tok.athlete.id);
    if (p && owner && owner.id !== p.id) return res.redirect('/?strava=taken#me');
    if (!p) p = owner || createPerson([tok.athlete.firstname, tok.athlete.lastname].filter(Boolean).join(' '), `strava-${tok.athlete.id}${NO_EMAIL}`);
    db.prepare('UPDATE people SET strava_athlete_id=?, strava_access=?, strava_refresh=?, strava_expires=? WHERE id=?')
      .run(tok.athlete.id, tok.access_token, tok.refresh_token, tok.expires_at, p.id);
    const stravaName = athleteName(tok.athlete);
    if (stravaName) db.prepare('UPDATE people SET name=? WHERE id=?').run(stravaName, p.id); // leaderboard shows the Strava name
    signIn(res, p);
    backfill(p.id).catch((e) => console.error('backfill', e));
    res.redirect(owner ? '/#me' : '/?strava=connected#me');
  } catch (e) { console.error(e); res.redirect('/?strava=failed' + back); }
});

// Leaving: disconnect from Strava and delete the account and all of its miles.
app.post('/api/strava/disconnect', requireMe, async (req, res) => {
  const p = req.person;
  if (p.strava_access) {
    try { await fetch(cfg.stravaApi + '/oauth/deauthorize', { method: 'POST', headers: { Authorization: `Bearer ${await accessToken(p)}` } }); } catch {}
  }
  deletePerson(p.id);
  res.clearCookie(COOKIE).json({ ok: true });
});

function deletePerson(personId) {
  db.prepare('DELETE FROM heat_cells WHERE person_id=?').run(personId);
  db.prepare('DELETE FROM entries WHERE person_id=?').run(personId);
  db.prepare('DELETE FROM people WHERE id=?').run(personId);
}

const athleteName = (a) => [a && a.firstname, a && a.lastname].filter(Boolean).join(' ').trim().slice(0, 60);

async function stravaToken(params) {
  const r = await fetch(cfg.stravaApi + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: cfg.stravaClientId, client_secret: cfg.stravaClientSecret, ...params }) });
  if (!r.ok) throw new Error('strava token ' + r.status);
  return r.json();
}

async function accessToken(p) {
  if (p.strava_expires > Date.now() / 1000 + 120) return p.strava_access;
  const tok = await stravaToken({ grant_type: 'refresh_token', refresh_token: p.strava_refresh });
  db.prepare('UPDATE people SET strava_access=?, strava_refresh=?, strava_expires=? WHERE id=?')
    .run(tok.access_token, tok.refresh_token, tok.expires_at, p.id);
  return tok.access_token;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function strava(p, pathname, tries = 0) {
  const r = await fetch(cfg.stravaApi + '/api/v3' + pathname, { headers: { Authorization: `Bearer ${await accessToken(p)}` } });
  if (r.status === 404) return null;
  // Rate limited: Strava's window is 15 minutes, so wait for the next one and carry on.
  if (r.status === 429 && tries < 8) {
    const now = new Date(), wait = (15 - (now.getMinutes() % 15)) * 60e3 - now.getSeconds() * 1000 + 5000;
    console.log(`[strava] rate limited; resuming in ${Math.round(wait / 1000)}s`);
    await sleep(wait);
    return strava(p, pathname, tries + 1);
  }
  if (!r.ok) throw new Error(`strava ${pathname} ${r.status}`);
  return r.json();
}

// Strava's encoded polyline -> [[lat,lng],...]. Used to skip activities that never came near the parks.
function decodePolyline(str) {
  const out = []; let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const k of [0, 1]) {
      let b, shift = 0, res = 0;
      do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = res & 1 ? ~(res >> 1) : res >> 1;
      if (k === 0) lat += d; else lng += d;
    }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}
const PARK_BOX = (() => { let a = 90, b = -90, c = 180, d = -180;
  for (const k in PARKS) for (const poly of PARKS[k]) for (const ring of poly) for (const [x, y] of ring) { a = Math.min(a, y); b = Math.max(b, y); c = Math.min(c, x); d = Math.max(d, x); }
  return { minLat: a - 0.003, maxLat: b + 0.003, minLng: c - 0.003, maxLng: d + 0.003 }; })();
function nearParks(activity) {
  const line = activity.map && (activity.map.summary_polyline || activity.map.polyline);
  if (!line) return true; // no map preview: check the full GPS stream to be safe
  return decodePolyline(line).some(([la, lo]) => la >= PARK_BOX.minLat && la <= PARK_BOX.maxLat && lo >= PARK_BOX.minLng && lo <= PARK_BOX.maxLng);
}

// Pull every activity since the challenge start.
async function backfill(personId) {
  const p = db.prepare('SELECT * FROM people WHERE id=?').get(personId);
  try { const a = await strava(p, '/athlete'); const n = athleteName(a); if (n) db.prepare('UPDATE people SET name=? WHERE id=?').run(n, p.id); } catch {}
  const after = Math.floor(Date.parse(cfg.start + 'T00:00:00-06:00') / 1000);
  for (let page = 1; page < 50; page++) {
    const list = await strava(p, `/athlete/activities?after=${after}&per_page=100&page=${page}`);
    if (!list || !list.length) break;
    for (const a of list) await importActivity(p, a.id, a);
    if (list.length < 100) break;
  }
}

async function importActivity(p, activityId, summary) {
  const a = summary || (await strava(p, `/activities/${activityId}`));
  if (!a) return removeActivity(p, activityId);
  const type = a.sport_type || a.type;
  const kind = STRAVA_TYPES[type] === undefined ? 'other' : STRAVA_TYPES[type];
  const date = String(a.start_date_local || a.start_date).slice(0, 10);
  if (!kind || a.manual || a.trainer || !inWindow(date) || !nearParks(a)) return removeActivity(p, activityId);
  const streams = await strava(p, `/activities/${activityId}/streams?keys=latlng,time&key_by_type=true`);
  if (!streams || !streams.latlng) return removeActivity(p, activityId);
  const t0 = Date.parse(a.start_date);
  const track = streams.latlng.data.map(([lat, lng], i) => ({ lat, lng, t: streams.time ? t0 + streams.time.data[i] * 1000 : undefined }));
  const r = measure(track, PARKS);
  if (r.parkMiles < 0.05) return removeActivity(p, activityId);
  q.upsertEntry.run({ person_id: p.id, source: 'strava', source_ref: String(activityId), date, kind,
    park_miles: r.parkMiles, total_miles: r.totalMiles, flagged: r.maxMph > MAX_MPH[kind] ? 1 : 0, route: null });
  saveHeat(p.id, activityId, track, r.inPark);
  // If the same activity was uploaded as a file, drop the upload so it isn't double counted.
  if (t0) db.prepare("DELETE FROM entries WHERE person_id=? AND source='upload' AND source_ref=?").run(p.id, `t${t0}`);
}

function removeActivity(p, activityId) {
  db.prepare('DELETE FROM heat_cells WHERE person_id=? AND ref=?').run(p.id, String(activityId));
  db.prepare("DELETE FROM entries WHERE person_id=? AND source='strava' AND source_ref=?").run(p.id, String(activityId));
}

// Webhook: Strava calls this when an athlete creates, edits or deletes an activity, or disconnects.
app.get('/strava/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === cfg.stravaVerifyToken)
    return res.json({ 'hub.challenge': req.query['hub.challenge'] });
  res.sendStatus(403);
});
app.post('/strava/webhook', (req, res) => {
  res.sendStatus(200); // must answer within 2 seconds; do the work afterwards
  const ev = req.body || {};
  const p = q.personByAthlete.get(ev.owner_id);
  if (!p) return;
  (async () => {
    if (ev.object_type === 'athlete' && ev.updates && ev.updates.authorized === 'false') return deletePerson(p.id);
    if (ev.object_type !== 'activity') return;
    if (ev.aspect_type === 'delete') return removeActivity(p, ev.object_id);
    await importActivity(p, ev.object_id);
  })().catch((e) => console.error('webhook', e));
});

// ---------- admin ----------
app.get('/admin/export.csv', (req, res) => {
  if (!cfg.adminKey || req.query.key !== cfg.adminKey) return res.sendStatus(403);
  const rows = db.prepare(`SELECT p.name, p.email, ROUND(COALESCE(SUM(e.park_miles),0),1) AS miles, COUNT(e.id) AS entries,
    SUM(e.flagged) AS flagged, p.strava_athlete_id IS NOT NULL AS strava, p.created_at
    FROM people p LEFT JOIN entries e ON e.person_id=p.id GROUP BY p.id ORDER BY miles DESC`).all();
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  res.type('text/csv').send(['name,email,miles,entries,flagged,strava,joined', ...rows.map((r) => Object.values(r).map(esc).join(','))].join('\n'));
});

app.get('/healthz', (req, res) => res.send('ok'));

// Make sure Strava is set to notify us about new activities (one subscription per app).
async function ensureStravaWebhook() {
  if (!cfg.stravaClientId) return;
  const callback = `${cfg.baseUrl}/strava/webhook`;
  const auth = `client_id=${cfg.stravaClientId}&client_secret=${encodeURIComponent(cfg.stravaClientSecret)}`;
  try {
    const list = await (await fetch(`${cfg.stravaApi}/api/v3/push_subscriptions?${auth}`)).json();
    const existing = Array.isArray(list) ? list[0] : null;
    if (existing && existing.callback_url === callback) return console.log('[strava] webhook already set');
    if (existing) await fetch(`${cfg.stravaApi}/api/v3/push_subscriptions/${existing.id}?${auth}`, { method: 'DELETE' });
    const r = await fetch(`${cfg.stravaApi}/api/v3/push_subscriptions`, { method: 'POST',
      body: new URLSearchParams({ client_id: cfg.stravaClientId, client_secret: cfg.stravaClientSecret, callback_url: callback, verify_token: cfg.stravaVerifyToken }) });
    console.log('[strava] webhook subscribe:', r.status, await r.text());
  } catch (e) { console.error('[strava] webhook setup failed', e.message); }
}

// Fill the heat map for Strava activities synced before it existed (gently, to respect Strava's rate limits).
async function fillMissingHeat() {
  if (!HEAT_MAP) return;
  const missing = db.prepare(`SELECT e.person_id, e.source_ref FROM entries e WHERE e.source='strava'
    AND NOT EXISTS (SELECT 1 FROM heat_cells h WHERE h.person_id=e.person_id AND h.ref=e.source_ref)`).all();
  for (const m of missing) {
    const p = db.prepare('SELECT * FROM people WHERE id=? AND strava_athlete_id IS NOT NULL').get(m.person_id);
    if (!p) continue;
    try {
      const st = await strava(p, `/activities/${m.source_ref}/streams?keys=latlng&key_by_type=true`);
      if (st && st.latlng) { const track = st.latlng.data.map(([lat, lng]) => ({ lat, lng })); saveHeat(p.id, m.source_ref, track, measure(track, PARKS).inPark); }
    } catch (e) { console.error('heat fill', e.message); }
    await sleep(1500);
  }
  if (missing.length) console.log(`[heat] filled ${missing.length} activities`);
}

if (require.main === module) app.listen(cfg.port, () => {
  console.log(`Warner Parks 100 on ${cfg.baseUrl}`);
  setTimeout(() => fillMissingHeat().catch((e) => console.error(e)), 8000);
  if (cfg.baseUrl.startsWith('https://')) setTimeout(ensureStravaWebhook, 5000);
});
module.exports = { app, db, cfg };
