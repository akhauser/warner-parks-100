// End-to-end test with a fake Strava API. Run: node test/e2e.js
const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// A loop inside Percy Warner, then out onto city streets and back.
function track(t0) {
  const pts = [];
  const add = (lat, lng) => pts.push({ lat, lng, t: t0 + pts.length * 10000 });
  for (let i = 0; i <= 60; i++) add(36.060 + i * 0.0002, -86.885);     // ~0.83 mi north, inside
  for (let i = 0; i <= 60; i++) add(36.072, -86.885 + i * 0.0006);     // east, exits park around -86.871
  return pts;
}
const gpx = (pts) => `<?xml version="1.0"?><gpx><trk><trkseg>${pts.map((p) => `<trkpt lat="${p.lat}" lon="${p.lng}"><time>${new Date(p.t).toISOString()}</time></trkpt>`).join('')}</trkseg></trk></gpx>`;

const T0 = Date.parse('2027-03-04T14:00:00Z');
const stravaTrack = track(Date.parse('2027-02-01T15:00:00Z'));
let deauthed = false;
const mock = http.createServer((req, res) => {
  const send = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/oauth/token') return send({ access_token: 'A', refresh_token: 'R', expires_at: Date.now() / 1000 + 3600, athlete: { id: 777, firstname: 'Pat', lastname: 'Rider' } });
    if (u.pathname === '/google/token') return send({ access_token: 'G' });
    if (u.pathname === '/google/userinfo') return send({ email: 'Ciara@Gmail.com', email_verified: true, name: 'Ciara A' });
    if (u.pathname === '/oauth/deauthorize') { deauthed = true; return send({}); }
    if (u.pathname === '/api/v3/athlete/activities') return send(u.searchParams.get('page') === '1' ? [
      { id: 1, sport_type: 'Run', start_date: '2027-02-01T15:00:00Z', start_date_local: '2027-02-01T09:00:00Z' },
      { id: 2, sport_type: 'VirtualRide', start_date: '2027-02-02T15:00:00Z', start_date_local: '2027-02-02T09:00:00Z' }] : []);
    if (u.pathname === '/api/v3/activities/1/streams' || u.pathname === '/api/v3/activities/3/streams')
      return send({ latlng: { data: stravaTrack.map((p) => [p.lat, p.lng]) }, time: { data: stravaTrack.map((_, i) => i * 10) } });
    if (u.pathname === '/api/v3/activities/1') return send({ id: 1, name: 'Morning Run', sport_type: 'Run', start_date: '2027-02-01T15:00:00Z', start_date_local: '2027-02-01T09:00:00Z' });
    if (u.pathname === '/api/v3/activities/3') return send({ id: 3, sport_type: 'Ride', start_date: '2027-02-05T15:00:00Z', start_date_local: '2027-02-05T09:00:00Z' });
    send({ message: 'not found' }, 404);
  });
}).listen(4001);

process.env.DB_PATH = path.join(__dirname, 'test.sqlite');
for (const f of ['', '-wal', '-shm']) try { fs.unlinkSync(process.env.DB_PATH + f); } catch {}
Object.assign(process.env, { GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs', GOOGLE_AUTH_URL: 'http://localhost:4001/google/auth',
  GOOGLE_TOKEN_URL: 'http://localhost:4001/google/token', GOOGLE_USERINFO_URL: 'http://localhost:4001/google/userinfo', STRAVA_CLIENT_ID: '1', STRAVA_CLIENT_SECRET: 's', STRAVA_API_BASE: 'http://localhost:4001', ADMIN_KEY: 'k', PORT: '3999', BASE_URL: 'http://localhost:3999' });
const { app } = require('../server');
const { measure } = require('../shared/parkmiles');
const PARKS = require('../shared/boundary');
const srv = app.listen(3999);
const B = 'http://localhost:3999';
let cookie = '';
const req = async (m, p, body, extra = {}) => {
  const r = await fetch(B + p, { method: m, redirect: 'manual', headers: { cookie, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) }, body: body instanceof FormData ? body : body && JSON.stringify(body), ...extra });
  for (const sc of r.headers.getSetCookie ? r.headers.getSetCookie() : []) {
    const [kv] = sc.split(';'); const [k, v] = kv.split('=');
    const jar = Object.fromEntries(cookie.split('; ').filter(Boolean).map((x) => x.split('=')));
    if (v === '' || /Expires=Thu, 01 Jan 1970/.test(sc)) delete jar[k]; else jar[k] = v;
    cookie = Object.entries(jar).map(([a, b]) => `${a}=${b}`).join('; ');
  }
  return { status: r.status, loc: r.headers.get('location'), json: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text() };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // geometry sanity
  const m = measure(track(T0), PARKS, null);
  console.log('synthetic track: total %s mi, in park %s mi, max %s mph', m.totalMiles.toFixed(2), m.parkMiles.toFixed(2), m.maxMph.toFixed(1));
  assert(m.parkMiles > 0.9 && m.parkMiles < m.totalMiles - 0.5, 'in-park should be a portion of the total');
  assert.strictEqual(measure([{ lat: 36.16, lng: -86.78 }, { lat: 36.161, lng: -86.78 }], PARKS).parkMiles, 0, 'downtown is not in the park');
  // A road running along the north leg of the track: riding on it shouldn't count.
  const road = [[36.0595, -86.885], [36.0725, -86.885]];
  const withRoad = measure(track(T0), PARKS, [road]);
  console.log('with an excluded road on the north leg: in park %s mi (was %s)', withRoad.parkMiles.toFixed(2), m.parkMiles.toFixed(2));
  assert(withRoad.parkMiles < m.parkMiles - 0.7, 'miles on an excluded road are not counted');
  const beside = measure(track(T0).map((p) => ({ ...p, lng: p.lng + 0.0004 })), PARKS, [road]); // ~36 m east of the road
  assert(beside.parkMiles > m.parkMiles - 0.2, 'a trail 36 m from the road still counts');

  let r = await req('POST', '/api/join', { name: 'Drew H', email: 'drew@test.dev' });
  assert.strictEqual(r.status, 200); assert(cookie);
  r = await req('POST', '/api/join', { name: 'Dup', email: 'DREW@test.dev' }); assert.strictEqual(r.status, 409);

  const fd = () => { const f = new FormData(); f.append('file', new Blob([gpx(track(T0))]), 'run.gpx'); f.append('kind', 'run'); return f; };
  r = await req('POST', '/api/upload', fd()); assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  console.log('upload: added %s of %s mi', r.json.added, r.json.total);
  r = await req('POST', '/api/upload', fd()); assert.strictEqual(r.status, 409, 'duplicate upload rejected');
  // activity type inside the file beats the dropdown
  const typed = (type, t0) => { const f = new FormData(); f.append('file', new Blob([gpx(track(t0)).replace('<trk>', `<trk><name>x</name><type>${type}</type>`)]), 'typed.gpx'); f.append('kind', 'walk'); return f; };
  r = await req('POST', '/api/upload', typed('cycling', T0 + 864e5)); assert.strictEqual(r.json.kind, 'ride'); assert(r.json.kindFromFile);
  r = await req('POST', '/api/upload', typed('9', T0 + 2 * 864e5)); assert.strictEqual(r.json.kind, 'run');
  r = await req('POST', '/api/upload', typed('trail_running', T0 + 3 * 864e5)); assert.strictEqual(r.json.kind, 'run');
  r = await req('POST', '/api/upload', typed('', T0 + 4 * 864e5)); assert.strictEqual(r.json.kind, 'walk', 'falls back to the dropdown'); assert(!r.json.kindFromFile);
  for (const e of (await req('GET', '/api/me')).json.entries.filter((e) => e.date > '2027-03-04')) await req('DELETE', '/api/entries/' + e.id);
  const { kindFromLabel } = require('../shared/parkmiles');
  assert.deepStrictEqual(['Hiking', 'road_biking', 'walking', 'Horseback Riding', 'swimming', '1'].map(kindFromLabel), ['walk', 'ride', 'walk', 'horse', null, 'ride']);

  r = await req('POST', '/api/manual', { miles: 3.5, date: '2027-03-10', kind: 'walk' }); assert.strictEqual(r.status, 404, 'hand entry is disabled');

  // Strava connect flow
  r = await req('GET', '/strava/connect'); assert(r.loc.startsWith('http://localhost:4001/oauth/authorize'));
  const state = new URL(r.loc).searchParams.get('state');
  r = await req('GET', `/strava/callback?code=abc&scope=read,activity:read_all&state=${state}`); assert.strictEqual(r.loc, '/?strava=connected#me');
  await sleep(300);
  r = await req('GET', '/api/me');
  console.log('after backfill:', r.json.entries.map((e) => `${e.source}:${e.kind}:${e.park_miles}`).join(', '), '| total', r.json.miles);
  assert(r.json.strava); assert.strictEqual(r.json.entries.filter((e) => e.source === 'strava').length, 1, 'virtual ride skipped');

  // webhook: validation + new activity + delete
  r = await req('GET', '/strava/webhook?hub.mode=subscribe&hub.verify_token=wp100-verify&hub.challenge=xyz'); assert.strictEqual(r.json['hub.challenge'], 'xyz');
  await req('POST', '/strava/webhook', { object_type: 'activity', aspect_type: 'create', object_id: 3, owner_id: 777 }); await sleep(300);
  r = await req('GET', '/api/me'); assert.strictEqual(r.json.entries.filter((e) => e.source === 'strava').length, 2, 'webhook activity added');
  await req('POST', '/strava/webhook', { object_type: 'activity', aspect_type: 'delete', object_id: 3, owner_id: 777 }); await sleep(100);
  r = await req('GET', '/api/me'); assert.strictEqual(r.json.entries.filter((e) => e.source === 'strava').length, 1, 'webhook delete');

  // routes: upload has a stored route, strava route is fetched live
  const ents = (await req('GET', '/api/me')).json.entries;
  const up = ents.find((e) => e.source === 'upload'), sv = ents.find((e) => e.source === 'strava');
  assert(up.has_route && sv.has_route && !ents.some((e) => e.source === 'manual'));
  r = await req('GET', `/api/entries/${up.id}/route`);
  assert(r.json.route.length > 3 && r.json.route.some((p) => p[2] === 1) && r.json.route.some((p) => p[2] === 0), 'upload route has in and out parts');
  console.log('upload route: %d points (from 122), %s of %s mi', r.json.route.length, r.json.parkMiles, r.json.totalMiles);
  r = await req('GET', `/api/entries/${sv.id}/route`); assert.strictEqual(r.json.name, 'Morning Run'); assert(r.json.route.length > 3);

  // leaderboard by activity type
  r = await req('GET', '/api/community?kind=run'); assert.strictEqual(r.json.kind, 'run'); assert(r.json.leaderboard.length === 1);
  r = await req('GET', '/api/community?kind=horse'); assert.strictEqual(r.json.leaderboard.length, 0);
  r = await req('GET', '/api/community?kind=bogus'); assert.strictEqual(r.json.kind, null);

  // test accounts (@example.com) don't count
  { const saved = cookie; cookie = '';
    await req('POST', '/api/join', { name: 'Dummy', email: 'dummy@example.com' });
    const c2 = (await req('GET', '/api/community')).json; assert.strictEqual(c2.people, 1, 'test account not counted');
    cookie = saved; }

  // community + leaderboard hides strava miles by default
  r = await req('GET', '/api/community');
  console.log('community:', JSON.stringify(r.json));
  const me = (await req('GET', '/api/me')).json;
  assert(r.json.leaderboard[0].miles < me.miles, 'leaderboard excludes strava miles');

  // deauthorize via webhook wipes strava data
  await req('POST', '/strava/webhook', { object_type: 'athlete', aspect_type: 'update', object_id: 777, owner_id: 777, updates: { authorized: 'false' } }); await sleep(100);
  r = await req('GET', '/api/me'); assert(!r.json.strava); assert.strictEqual(r.json.entries.filter((e) => e.source === 'strava').length, 0);

  // Sign in with Strava while signed out: athlete 777 is no longer linked, so a new account is made and synced
  { const saved = cookie; cookie = '';
    r = await req('GET', '/strava/connect'); const st = new URL(r.loc).searchParams.get('state');
    r = await req('GET', `/strava/callback?code=x&scope=read,activity:read_all&state=bogus`); assert(r.loc.includes('strava=failed'), 'bad state rejected');
    r = await req('GET', '/strava/connect'); const st2 = new URL(r.loc).searchParams.get('state');
    r = await req('GET', `/strava/callback?code=x&scope=read,activity:read_all&state=${st2}`); assert.strictEqual(r.loc, '/?strava=connected#me');
    await sleep(300);
    let mine = (await req('GET', '/api/me')).json; assert.strictEqual(mine.name, 'Pat Rider'); assert(mine.strava && mine.needsEmail && mine.email === null);
    r = await req('POST', '/api/me', { email: 'pat@test.dev' }); assert.strictEqual(r.json.email, 'pat@test.dev'); assert(!r.json.needsEmail);
    // signing in with Strava again (fresh browser) returns to the same account
    cookie = ''; r = await req('GET', '/strava/connect'); const st3 = new URL(r.loc).searchParams.get('state');
    r = await req('GET', `/strava/callback?code=x&scope=read,activity:read_all&state=${st3}`); assert.strictEqual(r.loc, '/#me');
    assert.strictEqual((await req('GET', '/api/me')).json.email, 'pat@test.dev');
    // Google: new person by email, then the same person again
    cookie = ''; r = await req('GET', '/signin/google'); console.log('google loc', r.status, r.loc); assert(r.loc.startsWith('http://localhost:4001/google/auth'));
    const gs = new URL(r.loc).searchParams.get('state');
    r = await req('GET', `/signin/google/callback?code=c&state=${gs}`); assert.strictEqual(r.loc, '/#me');
    mine = (await req('GET', '/api/me')).json; assert.strictEqual(mine.email, 'ciara@gmail.com'); assert.strictEqual(mine.name, 'Ciara A');
    cookie = ''; r = await req('GET', '/signin/google'); const gs2 = new URL(r.loc).searchParams.get('state');
    r = await req('GET', `/signin/google/callback?code=c&state=${gs2}`);
    const people = (await req('GET', '/api/community')).json.people; console.log('people after oauth sign-ins:', people);
    cookie = saved; }

  r = await req('GET', '/admin/export.csv?key=k'); console.log(r.json);
  console.log('\nALL TESTS PASSED');
  srv.close(); mock.close(); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
