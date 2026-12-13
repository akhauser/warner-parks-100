// In-browser stand-in for the server, so the board can click through the site with no backend.
(function () {
  const goal = 100;
  const sample = [['Maya R.', 112.4], ['Tom Okafor', 104.0], ['Priya S.', 47.5], ['Jess & Ben', 39.1], ['Luis M.', 33.0], ['Hannah K.', 28.4], ['Sam W.', 21.7]];
  let person = null, nextId = 1;
  const round1 = (n) => Math.round(n * 10) / 10;
  const view = () => person && { ...person, miles: round1(person.entries.reduce((s, e) => s + e.park_miles, 0)),
    entries: [...person.entries].sort((a, b) => (a.date < b.date ? 1 : -1)).map((e) => ({ ...e, park_miles: round1(e.park_miles) })) };
  const fail = (m) => Promise.reject(new Error(m));

  const go = (h) => { location.hash = h; window.dispatchEvent(new HashChangeEvent('hashchange')); };
  window.WP100_API = {
    config: async () => ({ strava: true }),
    stravaSignIn: () => {
      person = person || { name: 'Drew Hauser', email: null, needsEmail: true, onLeaderboard: true, strava: false, stravaAvailable: true, goal, entries: [] };
      window.WP100_API.stravaConnect();
    },
    googleSignIn: () => { person = person || { name: 'Drew Hauser', email: 'drew@gmail.com', onLeaderboard: true, strava: false, stravaAvailable: true, goal, entries: [] }; go('#me'); },
    heat: async () => { // sample: busier on the main loops and blazed trails
      const T = window.WP_TRAILS, cells = new Map(); let seed = 3; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      const add = (ls, w) => ls.forEach((l, li) => { const busy = w * (0.3 + rnd()); l.forEach(([a, b]) => { const k = Math.round(a / 0.00045) + ':' + Math.round(b / 0.00055); cells.set(k, (cells.get(k) || 0) + Math.ceil(busy * (0.7 + rnd() * 0.6))); }); });
      add(T.paved, 40); add(T.other, 8); Object.values(T.blazed).forEach((ls) => add(ls, 22));
      return [...cells].map(([k, n]) => { const [i, j] = k.split(':').map(Number); return [i * 0.00045, j * 0.00055, n]; });
    },
    community: async (kind) => {
      const share = { walk: 0.33, run: 0.36, ride: 0.31 };
      const myMiles = !person ? 0 : kind ? person.entries.filter((e) => e.kind === kind).reduce((a, e) => a + e.park_miles, 0) : view().miles;
      const mine = person && person.onLeaderboard ? [[person.name, round1(myMiles)]] : [];
      const scaled = kind ? sample.map(([n, m], i) => [n, round1(m * share[kind] * (0.6 + ((i * 37) % 9) / 10))]) : sample;
      const board = scaled.concat(mine.filter((r) => r[1] > 0)).sort((a, b) => b[1] - a[1]).map(([name, miles]) => ({ name, miles }));
      return { people: 214 + (person ? 1 : 0), miles: 3812 + Math.round(person ? view().miles : 0), finishers: 6, leaderboard: board, goal, leaderboardNote: null };
    },
    me: async () => (person ? view() : fail('Please sign in.')),
    join: async ({ name, email, onLeaderboard }) => {
      if (!name || !/^\S+@\S+\.\S+$/.test(email || '')) return fail('Name and a valid email, please.');
      person = { name: name.trim(), email, onLeaderboard, strava: false, stravaAvailable: true, goal, entries: [] };
      return view();
    },
    login: async () => ({ ok: true }),
    signout: async () => { person = null; return { ok: true }; },
    settings: async (b) => { Object.assign(person, b); if (b.email) person.needsEmail = false; return view(); },
    upload: async (file, kind) => {
      if (!/\.gpx$/i.test(file.name)) return fail('The prototype reads .gpx files. The live site also takes .fit.');
      const text = await file.text(); const track = ParkMiles.parseGpx(text);
      const fk = ParkMiles.gpxActivityType(text); if (fk) kind = fk;
      if (track.length < 2) return fail('We couldn’t find a GPS track in that file.');
      const r = ParkMiles.measure(track, WARNER_PARKS);
      const date = track[0].t ? new Date(track[0].t).toISOString().slice(0, 10) : '2027-01-01';
      person.entries.push({ id: nextId++, source: 'upload', date, kind, park_miles: r.parkMiles, total_miles: r.totalMiles, flagged: r.maxMph > ParkMiles.MAX_MPH[kind],
        has_route: true, _route: track.map((p, i) => [p.lat, p.lng, r.inPark[i] ? 1 : 0]) });
      return { added: round1(r.parkMiles), total: round1(r.totalMiles), kind, kindFromFile: !!fk, me: view() };
    },
    route: async (id) => {
      const e = person.entries.find((x) => x.id === id);
      if (!e || !e._route) return fail('No route saved for this one.');
      return { route: e._route, parkMiles: round1(e.park_miles), totalMiles: round1(e.total_miles) };
    },
    remove: async (id) => { person.entries = person.entries.filter((e) => e.id !== id); return view(); },
    stravaConnect: () => {
      person.strava = true;
      person.entries.push({ id: nextId++, source: 'strava', date: '2027-01-01', kind: 'walk', park_miles: 4.1, flagged: false },
        { id: nextId++, source: 'strava', date: '2027-01-04', kind: 'ride', park_miles: 11.6, flagged: false });
      location.hash = '#me'; window.dispatchEvent(new HashChangeEvent('hashchange'));
    },
    stravaDisconnect: async () => { person = null; return { ok: true }; },
  };

  // A sample ride for people without a GPX file: in from Belle Meade, a lap of Percy Warner, back out.
  window.WP100_SAMPLE_GPX = (() => {
    const way = [[36.0950, -86.8620], [36.0880, -86.8700], [36.0800, -86.8760], [36.0700, -86.8800], [36.0600, -86.8780],
      [36.0540, -86.8850], [36.0560, -86.8950], [36.0640, -86.8990], [36.0740, -86.8900], [36.0820, -86.8800], [36.0880, -86.8700], [36.0950, -86.8620]];
    const pts = []; const t0 = Date.parse('2027-01-09T15:00:00Z');
    for (let i = 1; i < way.length; i++) for (let k = 0; k < 20; k++) {
      const f = k / 20; pts.push([way[i - 1][0] + (way[i][0] - way[i - 1][0]) * f, way[i - 1][1] + (way[i][1] - way[i - 1][1]) * f]);
    }
    pts.push(way[way.length - 1]);
    return `<?xml version="1.0"?><gpx><trk><trkseg>${pts.map(([la, lo], i) => `<trkpt lat="${la.toFixed(5)}" lon="${lo.toFixed(5)}"><time>${new Date(t0 + i * 9000).toISOString()}</time></trkpt>`).join('')}</trkseg></trk></gpx>`;
  })();
})();
