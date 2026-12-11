// Warner Parks 100 — challenge site.
// One small Node service: serves the site, stores entries in SQLite, and syncs from Strava.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const Database = require('better-sqlite3');
const FitParser = require('fit-file-parser').default;
const PARKS = require('./shared/boundary');
const { measure, parseGpx, MAX_MPH } = require('./shared/parkmiles');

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
  kind TEXT NOT NULL,              -- walk | run | ride | hike | horse | other
  park_miles REAL NOT NULL,
  total_miles REAL,
  flagged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(person_id, source, source_ref)
);
CREATE TABLE IF NOT EXISTS login_links (token TEXT PRIMARY KEY, person_id INTEGER NOT NULL, expires INTEGER NOT NULL);
`);
// Uploaded files keep a simplified route (shown only to their owner). Strava routes are never stored:
// they're fetched from Strava when the owner opens the activity.
if (!db.prepare("SELECT 1 FROM pragma_table_info('entries') WHERE name='route'").get()) db.exec('ALTER TABLE entries ADD COLUMN route TEXT');

const q = {
  personBySession: db.prepare('SELECT * FROM people WHERE session = ?'),
  personByEmail: db.prepare('SELECT * FROM people WHERE email = ?'),
  personByAthlete: db.prepare('SELECT * FROM people WHERE strava_athlete_id = ?'),
  insertPerson: db.prepare('INSERT INTO people (name, email, session, on_leaderboard) VALUES (?, ?, ?, ?)'),
  upsertEntry: db.prepare(`INSERT INTO entries (person_id, source, source_ref, date, kind, park_miles, total_miles, flagged, route)
    VALUES (@person_id, @source, @source_ref, @date, @kind, @park_miles, @total_miles, @flagged, @route)
    ON CONFLICT(person_id, source, source_ref) DO UPDATE SET date=excluded.date, kind=excluded.kind,
      park_miles=excluded.park_miles, total_miles=excluded.total_miles, flagged=excluded.flagged, route=excluded.route`),
  entriesFor: db.prepare(`SELECT id, source, date, kind, park_miles, total_miles, flagged,
    (source = 'strava' OR route IS NOT NULL) AS has_route FROM entries WHERE person_id = ? ORDER BY date DESC, id DESC`),
  totalFor: db.prepare('SELECT COALESCE(SUM(park_miles),0) AS miles FROM entries WHERE person_id = ?'),
};

const kinds = ['walk', 'run', 'ride', 'hike', 'horse', 'other'];
const round1 = (n) => Math.round(n * 10) / 10;
const inWindow = (d) => d >= cfg.start && d <= cfg.end;
const uploadDateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && (cfg.testAnyDate || inWindow(d));

function publicPerson(p) {
  const miles = q.totalFor.get(p.id).miles;
  return {
    name: p.name, email: p.email, onLeaderboard: !!p.on_leaderboard,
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
const upload = multer({ limits: { fileSize: 25 * 1024 * 1024 } });

const COOKIE = 'wp100';
const cookieOpts = { httpOnly: true, sameSite: 'lax', secure: cfg.baseUrl.startsWith('https'), maxAge: 400 * 86400e3 };
function me(req) { const s = req.cookies[COOKIE]; return s ? q.personBySession.get(s) : null; }
function requireMe(req, res, next) { const p = me(req); if (!p) return res.status(401).json({ error: 'Please sign in.' }); req.person = p; next(); }

app.get('/api/config', (req, res) => res.json({ goal: cfg.goalMiles, start: cfg.start, end: cfg.end, strava: !!cfg.stravaClientId }));

// Community totals (aggregate only) + opt-in leaderboard
app.get('/api/community', (req, res) => {
  const agg = db.prepare(`SELECT (SELECT COUNT(*) FROM people) AS people, COALESCE(SUM(park_miles),0) AS miles FROM entries`).get();
  const finishers = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT person_id FROM entries GROUP BY person_id HAVING SUM(park_miles) >= ?)`).get(cfg.goalMiles).n;
  const sourceFilter = cfg.leaderboardIncludesStrava ? '' : "AND e.source != 'strava'";
  const board = db.prepare(`SELECT p.name, SUM(e.park_miles) AS miles FROM people p JOIN entries e ON e.person_id = p.id
    WHERE p.on_leaderboard = 1 ${sourceFilter} GROUP BY p.id ORDER BY miles DESC LIMIT 100`).all()
    .map((r) => ({ name: r.name, miles: round1(r.miles) }));
  res.json({ people: agg.people, miles: Math.round(agg.miles), finishers, leaderboard: board, goal: cfg.goalMiles,
    leaderboardNote: cfg.leaderboardIncludesStrava ? null : 'Miles synced from Strava count toward your total but aren’t shown here.' });
});

app.post('/api/join', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 120);
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Name and a valid email, please.' });
  if (q.personByEmail.get(email)) return res.status(409).json({ error: 'That email is already signed up. Use “Sign in” and we’ll email you a link.' });
  const session = crypto.randomBytes(24).toString('hex');
  q.insertPerson.run(name, email, session, req.body.onLeaderboard === false ? 0 : 1);
  res.cookie(COOKIE, session, cookieOpts).json(publicPerson(q.personBySession.get(session)));
});

app.get('/api/me', requireMe, (req, res) => res.json(publicPerson(req.person)));
app.post('/api/me', requireMe, (req, res) => {
  if (typeof req.body.onLeaderboard === 'boolean') db.prepare('UPDATE people SET on_leaderboard=? WHERE id=?').run(req.body.onLeaderboard ? 1 : 0, req.person.id);
  res.json(publicPerson(q.personBySession.get(req.person.session)));
});
app.post('/api/signout', (req, res) => res.clearCookie(COOKIE).json({ ok: true }));

// Magic-link sign in
app.post('/api/login', async (req, res) => {
  const p = q.personByEmail.get(String(req.body.email || '').trim().toLowerCase());
  if (p) {
    const token = crypto.randomBytes(24).toString('hex');
    db.prepare('INSERT INTO login_links VALUES (?,?,?)').run(token, p.id, Date.now() + 3600e3);
    await sendMail(p.email, 'Your Warner Parks 100 sign-in link',
      `Hi ${p.name},\n\nUse this link to sign in (good for one hour):\n${cfg.baseUrl}/auth/${token}\n\nSee you in the parks.`);
  }
  res.json({ ok: true }); // same reply either way, so emails can't be probed
});
app.get('/auth/:token', (req, res) => {
  const row = db.prepare('SELECT * FROM login_links WHERE token = ?').get(req.params.token);
  db.prepare('DELETE FROM login_links WHERE token = ? OR expires < ?').run(req.params.token, Date.now());
  if (!row || row.expires < Date.now()) return res.redirect('/#signin');
  const p = db.prepare('SELECT session FROM people WHERE id = ?').get(row.person_id);
  res.cookie(COOKIE, p.session, cookieOpts).redirect('/#me');
});

async function sendMail(to, subject, text) {
  if (!cfg.resendKey) { console.log(`[mail] to ${to}: ${subject}\n${text}`); return; }
  await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${cfg.resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: cfg.mailFrom, to, subject, text }),
  });
}

// File upload: GPX or FIT
app.post('/api/upload', requireMe, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose a .gpx or .fit file.' });
    const kind = kinds.includes(req.body.kind) ? req.body.kind : 'other';
    const name = req.file.originalname.toLowerCase();
    const track = name.endsWith('.fit') ? await parseFit(req.file.buffer) : parseGpx(req.file.buffer.toString('utf8'));
    if (track.length < 2) return res.status(400).json({ error: 'We couldn’t find a GPS track in that file.' });
    const date = track[0].t ? new Date(track[0].t).toISOString().slice(0, 10) : String(req.body.date || '').slice(0, 10);
    if (!uploadDateOk(date)) return res.status(400).json({ error: `Only activities from ${cfg.start} to ${cfg.end} count.` });
    const r = measure(track, PARKS);
    const hash = crypto.createHash('sha1').update(req.file.buffer).digest('hex');
    const startKey = track[0].t ? `t${track[0].t}` : hash; // same activity exported twice still dedupes
    const dupe = db.prepare("SELECT 1 FROM entries WHERE person_id=? AND source IN ('upload','strava') AND (source_ref=? OR source_ref=?)").get(req.person.id, startKey, hash);
    if (dupe) return res.status(409).json({ error: 'That activity is already counted.' });
    q.upsertEntry.run({ person_id: req.person.id, source: 'upload', source_ref: startKey, date, kind,
      park_miles: r.parkMiles, total_miles: r.totalMiles, flagged: r.maxMph > MAX_MPH[kind] ? 1 : 0,
      route: JSON.stringify(simplifyRoute(track, r.inPark)) });
    res.json({ added: round1(r.parkMiles), total: round1(r.totalMiles), me: publicPerson(req.person) });
  } catch (e) { console.error(e); res.status(400).json({ error: 'That file couldn’t be read.' }); }
});

function parseFit(buf) {
  return new Promise((resolve, reject) => {
    new FitParser({ force: true, mode: 'list' }).parse(buf, (err, data) => {
      if (err) return reject(err);
      resolve((data.records || []).filter((r) => r.position_lat != null && r.position_long != null)
        .map((r) => ({ lat: r.position_lat, lng: r.position_long, t: r.timestamp ? +new Date(r.timestamp) : undefined })));
    });
  });
}

// Manual entry (honor system)
app.post('/api/manual', requireMe, (req, res) => {
  const miles = +req.body.miles, date = String(req.body.date || '').slice(0, 10);
  const kind = kinds.includes(req.body.kind) ? req.body.kind : 'walk';
  if (!(miles > 0 && miles <= 50)) return res.status(400).json({ error: 'Enter between 0.1 and 50 miles.' });
  if (!uploadDateOk(date)) return res.status(400).json({ error: `Pick a date from ${cfg.start} to ${cfg.end}.` });
  q.upsertEntry.run({ person_id: req.person.id, source: 'manual', source_ref: crypto.randomUUID(), date, kind,
    park_miles: miles, total_miles: null, flagged: 0, route: null });
  res.json({ added: round1(miles), me: publicPerson(req.person) });
});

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

// Douglas-Peucker to ~5 m, keeping every point where the in-park flag changes.
function simplifyRoute(track, inPark, tolM = 5) {
  const n = track.length; if (n < 3) return track.map((p, i) => [+p.lat.toFixed(5), +p.lng.toFixed(5), inPark[i] ? 1 : 0]);
  const k = Math.cos((track[0].lat * Math.PI) / 180) * 111320;
  const X = track.map((p) => p.lng * k), Y = track.map((p) => p.lat * 110540);
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
  for (let i = 1; i < n; i++) if (inPark[i] !== inPark[i - 1]) keep[i - 1] = keep[i] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); if (b - a < 2) continue;
    const dx = X[b] - X[a], dy = Y[b] - Y[a], L = Math.hypot(dx, dy);
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = L < 1e-6 ? Math.hypot(X[i] - X[a], Y[i] - Y[a]) : Math.abs(dy * X[i] - dx * Y[i] + X[b] * Y[a] - Y[b] * X[a]) / L;
      if (d > md) { md = d; mi = i; }
    }
    if (md > tolM) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  const out = []; for (let i = 0; i < n; i++) if (keep[i]) out.push([+track[i].lat.toFixed(5), +track[i].lng.toFixed(5), inPark[i] ? 1 : 0]);
  return out;
}

app.delete('/api/entries/:id', requireMe, (req, res) => {
  db.prepare("DELETE FROM entries WHERE id = ? AND person_id = ? AND source != 'strava'").run(+req.params.id, req.person.id);
  res.json(publicPerson(req.person));
});

// ---------- Strava ----------
const STRAVA_TYPES = { Walk: 'walk', Hike: 'hike', Run: 'run', TrailRun: 'run', Ride: 'ride', MountainBikeRide: 'ride',
  GravelRide: 'ride', EBikeRide: 'ride', EMountainBikeRide: 'ride', VirtualRide: null, VirtualRun: null };

app.get('/strava/connect', (req, res) => {
  const p = me(req);
  if (!p || !cfg.stravaClientId) return res.redirect('/#me');
  const state = crypto.createHmac('sha256', cfg.stravaClientSecret).update(p.session).digest('hex').slice(0, 32);
  const u = new URL(cfg.stravaApi + '/oauth/authorize');
  u.search = new URLSearchParams({ client_id: cfg.stravaClientId, response_type: 'code', approval_prompt: 'auto',
    redirect_uri: `${cfg.baseUrl}/strava/callback`, scope: 'activity:read_all', state }).toString();
  res.redirect(u.toString());
});

app.get('/strava/callback', async (req, res) => {
  const p = me(req);
  if (!p || req.query.error) return res.redirect('/?strava=cancelled#me');
  const expected = crypto.createHmac('sha256', cfg.stravaClientSecret).update(p.session).digest('hex').slice(0, 32);
  if (req.query.state !== expected) return res.redirect('/?strava=failed#me');
  if (!String(req.query.scope || '').includes('activity:read')) return res.redirect('/?strava=scope#me');
  try {
    const tok = await stravaToken({ grant_type: 'authorization_code', code: req.query.code });
    const other = q.personByAthlete.get(tok.athlete.id);
    if (other && other.id !== p.id) return res.redirect('/?strava=taken#me');
    db.prepare('UPDATE people SET strava_athlete_id=?, strava_access=?, strava_refresh=?, strava_expires=? WHERE id=?')
      .run(tok.athlete.id, tok.access_token, tok.refresh_token, tok.expires_at, p.id);
    backfill(p.id).catch((e) => console.error('backfill', e));
    res.redirect('/?strava=connected#me');
  } catch (e) { console.error(e); res.redirect('/?strava=failed#me'); }
});

app.post('/api/strava/disconnect', requireMe, async (req, res) => {
  const p = req.person;
  if (p.strava_access) {
    try { await fetch(cfg.stravaApi + '/oauth/deauthorize', { method: 'POST', headers: { Authorization: `Bearer ${await accessToken(p)}` } }); } catch {}
  }
  forgetStrava(p.id);
  res.json(publicPerson(q.personBySession.get(p.session)));
});

// Strava requires removing Strava data when an athlete disconnects.
function forgetStrava(personId) {
  db.prepare("DELETE FROM entries WHERE person_id=? AND source='strava'").run(personId);
  db.prepare('UPDATE people SET strava_athlete_id=NULL, strava_access=NULL, strava_refresh=NULL, strava_expires=NULL WHERE id=?').run(personId);
}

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
  // If the same activity was uploaded as a file, drop the upload so it isn't double counted.
  if (t0) db.prepare("DELETE FROM entries WHERE person_id=? AND source='upload' AND source_ref=?").run(p.id, `t${t0}`);
}

function removeActivity(p, activityId) {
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
    if (ev.object_type === 'athlete' && ev.updates && ev.updates.authorized === 'false') return forgetStrava(p.id);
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

if (require.main === module) app.listen(cfg.port, () => {
  console.log(`Warner Parks 100 on ${cfg.baseUrl}`);
  if (cfg.baseUrl.startsWith('https://')) setTimeout(ensureStravaWebhook, 5000);
});
module.exports = { app, db, cfg };
