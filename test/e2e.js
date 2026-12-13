// End-to-end test with a fake Strava API. Run: node test/e2e.js
const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// A loop inside Percy Warner, then out onto city streets.
function track(t0) {
  const pts = [];
  const add = (lat, lng) => pts.push({ lat, lng, t: t0 + pts.length * 10000 });
  for (let i = 0; i <= 60; i++) add(36.060 + i * 0.0002, -86.885);
  for (let i = 0; i <= 60; i++) add(36.072, -86.885 + i * 0.0006);
  return pts;
}
const T0 = Date.parse('2027-02-01T15:00:00Z');
const stravaTrack = track(T0);
let athlete = { id: 777, firstname: 'Pat', lastname: 'Rider' };
const mock = http.createServer((req, res) => {
  const send = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  req.on('data', () => {}); req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/oauth/token') return send({ access_token: 'A', refresh_token: 'R', expires_at: Date.now() / 1000 + 3600, athlete });
    if (u.pathname === '/oauth/deauthorize') return send({});
    if (u.pathname === '/api/v3/athlete') return send(athlete);
    if (u.pathname === '/api/v3/athlete/activities') return send(u.searchParams.get('page') === '1' ? [
      { id: 1, sport_type: 'Run', start_date: '2027-02-01T15:00:00Z', start_date_local: '2027-02-01T09:00:00Z' },
      { id: 2, sport_type: 'VirtualRide', start_date: '2027-02-02T15:00:00Z', start_date_local: '2027-02-02T09:00:00Z' }] : []);
    if (/^\/api\/v3\/activities\/(1|3)\/streams$/.test(u.pathname))
      return send({ latlng: { data: stravaTrack.map((p) => [p.lat, p.lng]) }, time: { data: stravaTrack.map((_, i) => i * 10) } });
    if (u.pathname === '/api/v3/activities/1') return send({ id: 1, name: 'Morning Run', sport_type: 'Run', start_date: '2027-02-01T15:00:00Z', start_date_local: '2027-02-01T09:00:00Z' });
    if (u.pathname === '/api/v3/activities/3') return send({ id: 3, sport_type: 'Ride', start_date: '2027-02-05T15:00:00Z', start_date_local: '2027-02-05T09:00:00Z' });
    send({ message: 'not found' }, 404);
  });
}).listen(4001);

process.env.DB_PATH = path.join(__dirname, 'test.sqlite');
for (const f of ['', '-wal', '-shm']) try { fs.unlinkSync(process.env.DB_PATH + f); } catch {}
Object.assign(process.env, { STRAVA_CLIENT_ID: '1', STRAVA_CLIENT_SECRET: 's', STRAVA_API_BASE: 'http://localhost:4001', ADMIN_KEY: 'k',
  PORT: '3999', BASE_URL: 'http://localhost:3999', LEADERBOARD_INCLUDES_STRAVA: 'true' });
const { app, db } = require('../server');
const { measure } = require('../shared/parkmiles');
const PARKS = require('../shared/boundary');
const srv = app.listen(3999);
const B = 'http://localhost:3999';
let cookie = '';
const req = async (m, p, body) => {
  const r = await fetch(B + p, { method: m, redirect: 'manual', headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  for (const sc of r.headers.getSetCookie()) {
    const [kv] = sc.split(';'); const [k, v] = kv.split('=');
    const jar = Object.fromEntries(cookie.split('; ').filter(Boolean).map((x) => x.split('=')));
    if (v === '' || /Expires=Thu, 01 Jan 1970/.test(sc)) delete jar[k]; else jar[k] = v;
    cookie = Object.entries(jar).map(([a, b]) => `${a}=${b}`).join('; ');
  }
  return { status: r.status, loc: r.headers.get('location'), json: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text() };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function stravaSignIn() {
  let r = await req('GET', '/strava/connect'); assert(r.loc.startsWith('http://localhost:4001/oauth/authorize'));
  const st = new URL(r.loc).searchParams.get('state');
  r = await req('GET', `/strava/callback?code=x&scope=read,activity:read_all&state=${st}`);
  await sleep(300);
  return r;
}

(async () => {
  // geometry
  const m = measure(track(T0), PARKS, null);
  console.log('synthetic track: total %s mi, in park %s mi', m.totalMiles.toFixed(2), m.parkMiles.toFixed(2));
  assert(m.parkMiles > 0.9 && m.parkMiles < m.totalMiles - 0.5);
  assert.strictEqual(measure([{ lat: 36.16, lng: -86.78 }, { lat: 36.161, lng: -86.78 }], PARKS).parkMiles, 0);
  const road = [[36.0595, -86.885], [36.0725, -86.885]];
  assert(measure(track(T0), PARKS, [road]).parkMiles < m.parkMiles - 0.7, 'excluded road not counted');
  assert(measure(track(T0).map((p) => ({ ...p, lng: p.lng + 0.0004 })), PARKS, [road]).parkMiles > m.parkMiles - 0.2, 'trail beside road counts');

  // removed features are gone
  for (const p of ['/api/join', '/api/upload', '/api/manual', '/api/login']) assert.strictEqual((await req('POST', p, {})).status, 404, p);

  // bad state is rejected
  let r = await req('GET', '/strava/connect');
  r = await req('GET', '/strava/callback?code=x&scope=read,activity:read_all&state=bogus'); assert(r.loc.includes('strava=failed'));

  // first Strava sign-in creates the account, names it from Strava, and backfills
  r = await stravaSignIn(); assert.strictEqual(r.loc, '/?strava=connected#me');
  let me = (await req('GET', '/api/me')).json;
  assert.strictEqual(me.name, 'Pat Rider'); assert(me.strava && me.needsEmail);
  assert.strictEqual(me.entries.length, 1, 'virtual ride skipped');
  r = await req('POST', '/api/me', { email: 'pat@test.dev' }); assert.strictEqual(r.json.email, 'pat@test.dev');

  // signing in again from a fresh browser returns to the same account; a Strava name change follows
  athlete = { ...athlete, firstname: 'Patricia' }; cookie = '';
  r = await stravaSignIn(); assert.strictEqual(r.loc, '/#me');
  me = (await req('GET', '/api/me')).json; assert.strictEqual(me.email, 'pat@test.dev'); assert.strictEqual(me.name, 'Patricia Rider');

  // route for a Strava activity is fetched live
  r = await req('GET', `/api/entries/${me.entries[0].id}/route`); assert.strictEqual(r.json.name, 'Morning Run'); assert(r.json.route.length > 3);

  // webhook: verify, create, delete
  r = await req('GET', '/strava/webhook?hub.mode=subscribe&hub.verify_token=wp100-verify&hub.challenge=xyz'); assert.strictEqual(r.json['hub.challenge'], 'xyz');
  await req('POST', '/strava/webhook', { object_type: 'activity', aspect_type: 'create', object_id: 3, owner_id: 777 }); await sleep(300);
  assert.strictEqual((await req('GET', '/api/me')).json.entries.length, 2);
  await req('POST', '/strava/webhook', { object_type: 'activity', aspect_type: 'delete', object_id: 3, owner_id: 777 }); await sleep(100);
  assert.strictEqual((await req('GET', '/api/me')).json.entries.length, 1);

  // leaderboard (Strava miles shown) and kinds; test accounts never count
  db.prepare("INSERT INTO people (name, email, session, on_leaderboard, test) VALUES ('Dummy', 'dummy@example.com', 'x1', 1, 1)").run();
  let c = (await req('GET', '/api/community')).json;
  console.log('community:', JSON.stringify(c));
  assert.strictEqual(c.people, 1); assert.strictEqual(c.leaderboard[0].name, 'Patricia Rider');
  assert.strictEqual((await req('GET', '/api/community?kind=run')).json.leaderboard.length, 1);
  assert.strictEqual((await req('GET', '/api/community?kind=ride')).json.leaderboard.length, 0);
  assert.strictEqual((await req('GET', '/api/community?kind=horse')).json.kind, 'other');

  // leaving deletes the account
  r = await req('POST', '/api/strava/disconnect'); assert(r.json.ok);
  assert.strictEqual((await req('GET', '/api/me')).status, 401);
  assert.strictEqual((await req('GET', '/api/community')).json.people, 0);

  // deauthorizing on Strava's side also deletes the account
  await stravaSignIn();
  await req('POST', '/strava/webhook', { object_type: 'athlete', aspect_type: 'update', object_id: 777, owner_id: 777, updates: { authorized: 'false' } }); await sleep(100);
  assert.strictEqual((await req('GET', '/api/me')).status, 401);

  console.log('\nALL TESTS PASSED');
  srv.close(); mock.close(); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
