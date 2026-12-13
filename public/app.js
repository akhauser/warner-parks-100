(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n, d = 0) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const main = $('main');
  const KINDS = [['walk', 'Walk'], ['run', 'Run'], ['ride', 'Ride'], ['other', 'Other']];
  const kindLabel = (k) => (KINDS.find((x) => x[0] === k) || [k, k])[1];
  const chips = (items, on) => `<div class="chips" role="tablist">${items.map(([k, label, extra]) =>
    `<button type="button" role="tab" data-k="${k}" class="${k === on ? 'on' : ''}">${label}${extra != null ? `<span>${extra}</span>` : ''}</button>`).join('')}</div>`;

  // ---- API (the prototype swaps in an in-browser version) ----
  async function call(method, url, body) {
    const opts = { method, headers: {} };
    if (body instanceof FormData) opts.body = body;
    else if (body) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: r.status });
    return data;
  }
  const API = window.WP100_API || {
    config: () => call('GET', '/api/config'),
    stravaSignIn: () => { location.href = '/strava/connect'; },
    googleSignIn: () => { location.href = '/signin/google'; },
    community: (kind) => call('GET', '/api/community' + (kind ? '?kind=' + kind : '')),
    me: () => call('GET', '/api/me'),
    join: (b) => call('POST', '/api/join', b),
    login: (email) => call('POST', '/api/login', { email }),
    signout: () => call('POST', '/api/signout'),
    settings: (b) => call('POST', '/api/me', b),
    upload: (file, kind) => { const f = new FormData(); f.append('file', file); f.append('kind', kind); return call('POST', '/api/upload', f); },
    remove: (id) => call('DELETE', '/api/entries/' + id),
    route: (id) => call('GET', '/api/entries/' + id + '/route'),
    stravaConnect: () => { location.href = '/strava/connect'; },
    stravaDisconnect: () => call('POST', '/api/strava/disconnect'),
  };

  let person = null, config = {};
  async function loadMe() { try { person = await API.me(); } catch { person = null; } renderNav(); return person; }

  // ---- park outline ----
  function parkSvg({ track, inPark, stroke = 'var(--green)', width = 1.4 } = {}) {
    const P = window.WARNER_PARKS, rings = [];
    for (const k in P) for (const poly of P[k]) for (const r of poly) rings.push(r);
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    const kx = Math.cos(36.065 * Math.PI / 180);
    const pts = rings.flat().concat(track ? track.map((p) => [p.lng, p.lat]) : []);
    for (const [x, y] of pts) { x0 = Math.min(x0, x * kx); x1 = Math.max(x1, x * kx); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const W = 400, s = (W - 20) / Math.max(x1 - x0, (y1 - y0)), H = Math.round((y1 - y0) * s + 20);
    const pr = ([x, y]) => `${((x * kx - x0) * s + 10).toFixed(1)},${((y1 - y) * s + 10).toFixed(1)}`;
    let out = rings.map((r) => `<path d="M${r.map(pr).join('L')}Z" fill="${track ? 'rgba(127,174,134,.12)' : 'none'}" style="stroke:${stroke}" stroke-width="${width}" stroke-linejoin="round"/>`).join('');
    if (track) {
      let seg = [], segIn = null;
      const flush = () => { if (seg.length > 1) out += `<polyline points="${seg.join(' ')}" fill="none" style="stroke:${segIn ? 'var(--green)' : '#c62828'}" stroke-width="${segIn ? 2.4 : 2}" stroke-linecap="round" stroke-linejoin="round"/>`; };
      track.forEach((p, i) => {
        const pin = inPark[i];
        if (segIn !== null && pin !== segIn) { const last = seg[seg.length - 1]; flush(); seg = [last]; }
        segIn = pin; seg.push(pr([p.lng, p.lat]));
      });
      flush();
    }
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Map outline of Warner Parks">${out}</svg>`;
  }

  // ---- home artwork: the park's outline filled with topographic contour lines ----
  function parkArt() {
    const P = window.WARNER_PARKS, rings = [];
    for (const k in P) for (const poly of P[k]) for (const r of poly) rings.push(r);
    const kx = Math.cos(36.065 * Math.PI / 180);
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const r of rings) for (const [x, y] of r) { x0 = Math.min(x0, x * kx); x1 = Math.max(x1, x * kx); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const W = 520, pad = 14, s = (W - 2 * pad) / Math.max(x1 - x0, y1 - y0), H = Math.round((y1 - y0) * s + 2 * pad);
    const pr = ([x, y]) => [(x * kx - x0) * s + pad, (y1 - y) * s + pad];
    const outline = rings.map((r) => 'M' + r.map((p) => pr(p).map((v) => v.toFixed(1)).join(',')).join('L') + 'Z').join('');

    // A sparse forest: small tree marks scattered inside the boundary (deterministic, so it looks the same every visit).
    const inside = (px, py) => { // even-odd test in screen coordinates
      let c = false;
      for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const [xi, yi] = pr(r[i]), [xj, yj] = pr(r[j]);
        if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const trees = []; const cell = 21;
    for (let y = pad; y < H - pad; y += cell) for (let x = pad; x < W - pad; x += cell) {
      const tx = x + rnd() * cell, ty = y + rnd() * cell;
      const h = 9 + rnd() * 6, w = h * 0.6;
      if (rnd() < 0.3 || !inside(tx, ty) || !inside(tx, ty - h) || !inside(tx - w / 2, ty) || !inside(tx + w / 2, ty)) continue;
      const o = (0.35 + rnd() * 0.5).toFixed(2), i = trees.length;
      trees.push(`<path class="tree" style="--i:${i % 40}" d="M${tx.toFixed(1)},${(ty - h).toFixed(1)}L${(tx + w / 2).toFixed(1)},${ty.toFixed(1)}L${(tx - w / 2).toFixed(1)},${ty.toFixed(1)}Z" fill="${rnd() < 0.25 ? '#d4ecd8' : '#7fc493'}" fill-opacity="${o}"/>`);
    }

    return `<svg class="parkart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Outline of Warner Parks">
      <g>${trees.join('')}</g>
      <path d="${outline}" fill="none" stroke="#9fd3ad" stroke-width="1.3" stroke-linejoin="round"/>
    </svg>`;
  }

  // ---- route map (Leaflet + OpenStreetMap on the live site; plain outline if that can't load) ----
  let leafletReady;
  function loadLeaflet() {
    if (window.L) return Promise.resolve(true);
    return (leafletReady ||= new Promise((res) => {
      const css = document.createElement('link'); css.rel = 'stylesheet';
      css.href = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css'; document.head.appendChild(css);
      const js = document.createElement('script'); js.src = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js';
      js.onload = () => res(!!window.L); js.onerror = () => res(false); document.head.appendChild(js);
      setTimeout(() => res(!!window.L), 6000);
    }));
  }
  async function drawRoute(el, route) {
    const track = route.map(([lat, lng]) => ({ lat, lng })), inPark = route.map((p) => !!p[2]);
    if (!(await loadLeaflet())) { el.innerHTML = parkSvg({ track, inPark }); el.classList.add('svg'); return; }
    const map = L.map(el, { scrollWheelZoom: false, attributionControl: true, zoomSnap: 0.25 });
    // A quiet base map, with everything outside the park washed out so the park stands out.
    L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
      { maxZoom: 19, subdomains: 'abcd', attribution: '© OpenStreetMap contributors © CARTO' }).addTo(map);
    const P = window.WARNER_PARKS, parkRings = [];
    for (const k in P) for (const poly of P[k]) parkRings.push(poly[0].map(([x, y]) => [y, x]));
    const world = [[-89, -179], [-89, 179], [89, 179], [89, -179]];
    L.polygon([world, ...parkRings], { stroke: false, fillColor: '#eef0ed', fillOpacity: 0.82, interactive: false }).addTo(map);
    L.polygon(parkRings, { color: '#045231', weight: 1.5, opacity: .7, fill: false, interactive: false }).addTo(map);
    const parkBounds = L.latLngBounds(parkRings.flat());
    let seg = [], cur = null;
    const flush = () => { if (seg.length > 1) L.polyline(seg, cur ? { color: '#1a9737', weight: 5, opacity: .95 } : { color: '#c62828', weight: 4, opacity: .9 }).addTo(map); };
    route.forEach(([lat, lng, inp]) => { const v = !!inp; if (cur !== null && v !== cur) { const last = seg[seg.length - 1]; flush(); seg = [last]; } cur = v; seg.push([lat, lng]); });
    flush();
    const bounds = parkBounds.pad(0.03); // start focused on the park; pan or zoom out to follow a route that leaves it
    map.fitBounds(bounds);
    setTimeout(() => { map.invalidateSize(); map.fitBounds(bounds); }, 60); // after the panel has its final size
  }

  // Sign in / join with Strava or Google (shown only for the services that are set up)
  function oauthButtons() {
    if (!config.strava && !config.google) return '';
    return `<div class="oauth">${config.strava ? '<button type="button" class="btn strava" id="os">Continue with Strava</button>' : ''}
      ${config.google ? `<button type="button" class="btn google" id="og"><svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true"><path fill="#4285F4" d="M45 24.5c0-1.6-.1-3.1-.4-4.5H24v8.5h11.8c-.5 2.8-2.1 5.1-4.4 6.7v5.5h7.1c4.2-3.8 6.5-9.5 6.5-16.2z"/><path fill="#34A853" d="M24 46c5.9 0 10.9-2 14.5-5.3l-7.1-5.5c-2 1.3-4.5 2.1-7.4 2.1-5.7 0-10.5-3.8-12.2-9H4.5v5.7C8.1 41.2 15.5 46 24 46z"/><path fill="#FBBC05" d="M11.8 28.3c-.4-1.3-.7-2.8-.7-4.3s.3-2.9.7-4.3V14H4.5C3 17 2 20.4 2 24s1 7 2.5 10l7.3-5.7z"/><path fill="#EA4335" d="M24 10.7c3.2 0 6.1 1.1 8.4 3.3l6.3-6.3C34.9 4.1 29.9 2 24 2 15.5 2 8.1 6.8 4.5 14l7.3 5.7c1.7-5.2 6.5-9 12.2-9z"/></svg>Continue with Google</button>` : ''}
      </div><p class="or"><span>or use your email</span></p>`;
  }
  function bindOauth() {
    $('#os') && ($('#os').onclick = () => API.stravaSignIn());
    $('#og') && ($('#og').onclick = () => API.googleSignIn());
  }

  // ---- views ----
  const views = {
    async ''() {
      main.innerHTML = `<div class="wrap"><div class="hero">
        <div>
          <img class="centennial" src="/centennial-100.webp" alt="100 Years of Warner Parks, 1927–2027" width="640" height="464">
          <h1>100 Miles For 100 Years of Warner Parks</h1>
          <p class="lede">Walk, run or ride 100 miles inside Warner Parks during 2027.</p>
          <div class="actions">${person ? '<a class="btn" href="#me">See my miles</a>' : '<a class="btn" href="#join">Join the challenge</a>'}
            <a class="btn ghost" href="#how">How it works</a></div>
        </div>
        <div class="map">${parkArt()}</div>
      </div>
      <div class="statrow"><div class="stats" id="stats"></div>
        <a class="fwp" href="https://warnerparks.org" target="_blank" rel="noopener" aria-label="Friends of Warner Parks">
          <img src="/fwp-logo.webp" alt="Friends of Warner Parks" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'fwp-ph',textContent:'Friends of Warner Parks logo'}))"></a></div></div>`;
      const c = await API.community().catch(() => null);
      if (c) $('#stats').innerHTML = `<div><b>${fmt(c.miles)}</b>total miles</div>
        <div><b>${fmt(c.finishers)}<span class="of"> / ${fmt(c.people)}</span></b>participants finished</div>`;
    },

    async 'how'() {
      main.innerHTML = `<div class="wrap"><h2>How it works</h2>
        <p class="lede" style="margin-bottom:28px">Cover 100 miles inside Warner Parks in 2027. Sign up, get outside, and your miles add up as you go.</p>
        <dl class="facts">
          <div><dt>When</dt><dd>Any time from January 1 to December 31, 2027</dd></div>
          <div><dt>Where</dt><dd>Anywhere inside Warner Parks. Roads that border or cut through the park don’t count.</dd></div>
          <div><dt>How</dt><dd>Walk, run, or bike</dd></div>
          <div><dt>Tracking</dt><dd>Connect Strava and your miles add themselves, or upload a GPS file from your watch or app</dd></div>
          <div><dt>Goal</dt><dd>100 miles in the park</dd></div>
          <div><dt>Cost</dt><dd>Free</dd></div>
        </dl>
        <p style="margin:28px 0 44px"><a class="btn" href="#join">Sign up</a></p>
        <h3 class="faqh">Questions</h3>
        <details><summary>Which miles count?</summary><p>Anything inside Warner Parks: trails, paved roads, the steeplechase grounds. If you ride in from Belle Meade, only the part inside the parks is counted.</p></details>
        <details><summary>Getting a GPS file out of your watch or app</summary>
          <p><b>Strava:</b> easier to connect Strava, but you can also open the activity on strava.com, click the ⋯ menu, then Export GPX.</p>
          <p><b>Garmin Connect:</b> open the activity, tap the gear icon, then Export to GPX or Export Original.</p>
          <p><b>Apple Watch:</b> use a free app like HealthFit to export the workout as a GPX or FIT file.</p></details>
        <details><summary>No tracker?</summary><p>Every mile needs a GPS record so we can see it was inside the parks. Any free phone app that records your route works: Strava, Garmin, Apple Fitness, AllTrails and others.</p></details>
        <details><summary>What happens to my data?</summary><p>We keep your name, email and mileage. Routes are only ever shown to you: for uploaded files we keep a simplified copy of the route, and Strava routes are loaded from Strava when you open them and never stored. Nobody else sees where you went.</p></details>
        </div>`;
    },

    async 'join'() {
      if (person) return go('me');
      main.innerHTML = `<div class="wrap"><h2>Join the challenge</h2>
        <div style="max-width:400px">${oauthButtons()}</div>
        <form class="stack" id="f">
          <label>Your name<input type="text" name="name" autocomplete="name" required></label>
          <label>Email<input type="email" name="email" autocomplete="email" required></label>
          <label class="check"><input type="checkbox" name="board" checked> Show my name and miles on the leaderboard</label>
          <p class="error" id="err"></p>
          <div class="actions"><button class="btn">Sign me up</button><a class="small muted" href="#signin">Already signed up?</a></div>
        </form></div>`;
      bindOauth();
      $('#f').onsubmit = async (e) => {
        e.preventDefault(); const f = e.target;
        try { person = await API.join({ name: f.name.value, email: f.email.value, onLeaderboard: f.board.checked }); renderNav(); go('me'); }
        catch (x) { $('#err').textContent = x.message; }
      };
    },

    async 'signin'() {
      const failed = new URLSearchParams(location.search).get('google') === 'failed' || ['failed', 'scope'].includes(new URLSearchParams(location.search).get('strava'));
      main.innerHTML = `<div class="wrap"><h2>Sign in</h2>
        ${failed ? '<p class="error" style="margin:-6px 0 18px">That didn’t work. Try again.</p>' : ''}
        <div style="max-width:400px">${oauthButtons()}</div>
        <p class="muted">${config.strava || config.google ? '' : 'We’ll email you a link. No password needed.'}</p>
        <form class="stack" id="f"><label>Email<input type="email" name="email" required></label>
        <div class="actions"><button class="btn">Email me a link</button></div></form></div>`;
      bindOauth();
      $('#f').onsubmit = async (e) => {
        e.preventDefault(); await API.login(e.target.email.value).catch(() => {});
        main.querySelector('.wrap').innerHTML = `<h2>Check your email</h2><p class="muted">If that address is signed up, a sign-in link is on its way.</p>`;
      };
    },

    async 'me'() {
      if (!(await loadMe())) return go('join');
      const p = person, pct = Math.min(100, (p.miles / p.goal) * 100);
      const done = p.miles >= p.goal;
      const flash = { connected: 'Strava is connected. Your 2027 activities are being added now.', taken: 'That Strava account is already linked to another sign-up.', failed: 'Strava didn’t connect. Try again.', scope: 'To count your miles, allow access to your activities when Strava asks.' }[new URLSearchParams(location.search).get('strava')];
      main.innerHTML = `<div class="wrap">
        ${flash ? `<p class="small" style="margin:-24px 0 32px">${flash}</p>` : ''}
        <p class="muted" style="margin:0 0 6px">${done ? `You did it, ${esc(p.name.split(' ')[0])}.` : esc(p.name)}</p>
        <div class="progress-num">${fmt(p.miles, 1)}<span>of ${p.goal} miles</span></div>
        <div class="bar${done ? ' done' : ''}"><i style="width:0"></i></div>
        <div class="actions"><a class="btn" href="#add">Upload a GPS file</a>
          ${p.stravaAvailable && !p.strava ? '<button class="btn strava" id="sc">Connect with Strava</button>' : ''}</div>
        ${p.strava ? `<p class="small muted" style="margin-top:16px">Strava connected. New activities in the parks add themselves. <button class="link small" id="sd">Disconnect</button></p>` : ''}
        ${p.stravaAvailable || p.strava ? '<p class="small muted" style="margin-top:8px;font-size:12px">Powered by Strava</p>' : ''}
        ${p.needsEmail ? `<form class="addemail" id="ae"><label>Add your email so we can send you challenge updates and sign-in links
          <span class="row"><input type="email" name="email" required placeholder="you@example.com"><button class="btn ghost">Save</button></span></label><p class="error" id="aee"></p></form>` : ''}
        <div class="panel"><h3>Your activities</h3>${p.entries.length > 0 && new Set(p.entries.map((e) => e.kind)).size > 1 ? chips([['', 'All', fmt(p.miles, 1)],
          ...KINDS.filter(([k]) => p.entries.some((e) => e.kind === k)).map(([k, l]) => [k, l, fmt(p.entries.filter((e) => e.kind === k).reduce((a, e) => a + e.park_miles, 0), 1)])], '') : ''}
        ${p.entries.length ? `<table class="outings">${p.entries.map((e) => `<tr data-kind="${e.kind}" ${e.has_route ? `class="open" data-route="${e.id}" tabindex="0"` : ''}>
          <td>${new Date(e.date + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</td>
          <td>${kindLabel(e.kind)}<span class="tag">${{ strava: 'Strava', upload: 'GPS file', manual: 'logged' }[e.source]}${e.flagged ? ' · under review' : ''}</span></td>
          <td class="num">${fmt(e.park_miles, 1)} mi${e.has_route ? '<span class="chev">›</span>' : ''}</td>
          <td class="num" style="width:3em">${e.source !== 'strava' ? `<button class="link small" data-del="${e.id}" aria-label="Remove">✕</button>` : ''}</td></tr>`).join('')}</table>`
          : '<p class="muted">Nothing yet. Your first trip to the parks will show up here.</p>'}</div>
        <div class="panel small muted"><label class="check small"><input type="checkbox" id="lb" ${p.onLeaderboard ? 'checked' : ''}> Show me on the leaderboard</label>
          <p><button class="link small" id="so">Sign out</button></p></div></div>`;
      requestAnimationFrame(() => { $('.bar i').style.width = pct + '%'; });
      $('#sc') && ($('#sc').onclick = () => API.stravaConnect());
      $('#sd') && ($('#sd').onclick = async () => { person = await API.stravaDisconnect(); views['me'](); });
      $('#ae') && ($('#ae').onsubmit = async (e) => { e.preventDefault();
        try { person = await API.settings({ email: e.target.email.value }); views['me'](); } catch (x) { $('#aee').textContent = x.message; } });
      $('#lb').onchange = async (e) => { person = await API.settings({ onLeaderboard: e.target.checked }); };
      $('#so').onclick = async () => { await API.signout(); person = null; renderNav(); go(''); };
      main.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async (ev) => { ev.stopPropagation(); person = await API.remove(+b.dataset.del); views['me'](); }));
      main.querySelectorAll('.panel .chips button').forEach((b) => (b.onclick = () => {
        main.querySelectorAll('.panel .chips button').forEach((x) => x.classList.toggle('on', x === b));
        main.querySelectorAll('tr.detail').forEach((d) => { d.previousElementSibling.classList.remove('shown'); d.remove(); });
        main.querySelectorAll('table.outings tr[data-kind]').forEach((tr) => { tr.hidden = !!b.dataset.k && tr.dataset.kind !== b.dataset.k; });
      }));
      main.querySelectorAll('tr[data-route]').forEach((tr) => {
        const toggle = async () => {
          const next = tr.nextElementSibling;
          if (next && next.classList.contains('detail')) { next.remove(); tr.classList.remove('shown'); return; }
          // Only one map open at a time: close any other.
          main.querySelectorAll('tr.detail').forEach((d) => { d.previousElementSibling.classList.remove('shown'); d.remove(); });
          tr.classList.add('shown');
          const d = document.createElement('tr'); d.className = 'detail';
          d.innerHTML = '<td colspan="4"><div class="routemap"><p class="muted small" style="padding:16px">Loading route…</p></div><p class="small muted cap"></p></td>';
          tr.after(d);
          try {
            const r = await API.route(+tr.dataset.route);
            const box = d.querySelector('.routemap'); box.innerHTML = '';
            await drawRoute(box, r.route);
            d.querySelector('.cap').innerHTML = `${r.name ? esc(r.name) + ' · ' : ''}<b>${fmt(r.parkMiles, 1)}</b> of ${fmt(r.totalMiles, 1)} miles counted. <span class="key in"></span> in the parks <span class="key out"></span> outside`;
          } catch (x) { d.querySelector('.routemap').innerHTML = `<p class="muted small" style="padding:16px">${esc(x.message)}</p>`; }
        };
        tr.onclick = toggle; tr.onkeydown = (ev) => { if (ev.key === 'Enter') toggle(); };
      });
    },

    async 'add'() {
      if (!(await loadMe())) return go('join');
      const today = new Date().toISOString().slice(0, 10);
      main.innerHTML = `<div class="wrap"><h2>Upload a GPS file</h2>
        <div id="pane"></div><p style="margin-top:36px"><a class="small muted" href="#me">← Back to my miles</a></p></div>`;
      const kindSel = (v) => `<select name="kind">${[['walk', 'Walk'], ['run', 'Run'], ['ride', 'Bike ride'], ['other', 'Other']].map(([k, l]) => `<option value="${k}"${k === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
      const panes = {
        file() {
          $('#pane').innerHTML = `<form class="stack" id="f" style="max-width:460px">
            <label>Activity${kindSel('run')}<span class="small muted" style="margin-top:2px">If your file says what kind of activity it was, we’ll use that.</span></label>
            <label class="drop" id="drop"><input type="file" accept=".gpx,.fit"><span id="dl">Drop a .gpx or .fit file here, or tap to choose one</span></label>
            ${window.WP100_SAMPLE_GPX ? '<button class="link small" id="sample" type="button" style="justify-self:start">No file handy? Try a sample ride</button>' : ''}
            <p class="error" id="err"></p></form><div class="result" id="res"></div>`;
          const drop = $('#drop'), input = drop.querySelector('input');
          const handle = async (file) => {
            if (!file) return;
            $('#err').textContent = ''; $('#dl').textContent = 'Measuring ' + file.name + '…';
            let preview = '';
            if (/\.gpx$/i.test(file.name) && window.ParkMiles) {
              const text = await file.text();
              const fk = ParkMiles.gpxActivityType(text);
              if (fk) $('#f').kind.value = fk; // the file says what it was
              const track = ParkMiles.parseGpx(text);
              if (track.length > 1) preview = parkSvg({ track, inPark: ParkMiles.measure(track, WARNER_PARKS).inPark });
            }
            try {
              const r = await API.upload(file, $('#f').kind.value);
              person = r.me;
              const kname = { walk: 'walk', run: 'run', ride: 'bike ride', other: 'activity' }[r.kind || $('#f').kind.value];
              $('#res').innerHTML = `${preview}<p><b>${fmt(r.added, 1)} miles</b> of this ${fmt(r.total, 1)}-mile ${kname} were inside the parks. They’re added to your total.</p>
                ${r.kindFromFile ? `<p class="small muted">Activity type read from the file: ${kindLabel(r.kind)}.</p>` : ''}
                <div class="actions"><a class="btn" href="#me">See my miles</a><button class="link" id="again">Add another</button></div>`;
              $('#f').style.display = 'none';
              $('#again').onclick = panes.file;
            } catch (x) { $('#err').textContent = x.message; $('#dl').textContent = 'Drop a .gpx or .fit file here, or tap to choose one'; }
          };
          input.onchange = () => handle(input.files[0]);
          $('#sample') && ($('#sample').onclick = () => { $('#f').kind.value = 'ride'; handle(new File([window.WP100_SAMPLE_GPX], 'sample-ride.gpx')); });
          drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
          drop.ondragleave = () => drop.classList.remove('over');
          drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); handle(e.dataTransfer.files[0]); };
        }
      };
      panes.file();
    },

    async 'board'(kind = '') {
      main.innerHTML = `<div class="wrap"><h2>Leaderboard</h2>${chips([['', 'All'], ...KINDS.filter(([k]) => k !== 'other')], kind)}<div id="b" class="muted">Loading…</div></div>`;
      main.querySelectorAll('.chips button').forEach((b) => (b.onclick = () => views['board'](b.dataset.k)));
      const c = await API.community(kind || undefined);
      $('#b').className = '';
      const unit = kind ? ` ${kindLabel(kind).toLowerCase()} miles` : ' mi';
      $('#b').innerHTML = c.leaderboard.length ? `<table>${c.leaderboard.map((r, i) => `<tr class="${person && r.name === person.name ? 'you' : ''}">
          <td class="rank">${i + 1}</td><td>${esc(r.name)}</td><td class="num${!kind && r.miles >= c.goal ? ' done' : ''}">${!kind && r.miles >= c.goal ? '<span class="goal" title="Reached 100 miles" aria-label="Reached 100 miles">✓</span>' : ''}${fmt(r.miles, 1)}${unit}</td></tr>`).join('')}</table>
        ${c.leaderboardNote ? `<p class="small muted" style="margin-top:18px">${c.leaderboardNote}</p>` : ''}`
        : `<p class="muted">${kind ? 'No ' + kindLabel(kind).toLowerCase() + ' miles yet.' : 'No miles yet. Be the first.'}</p>`;
    },
  };

  function renderNav() {
    const r = route();
    $('nav').innerHTML = `<a href="#board" class="${r === 'board' ? 'on' : ''}">Leaderboard</a>` +
      (person ? `<a href="#me" class="${r === 'me' ? 'on' : ''}">My miles</a>` : `<a href="#signin" class="${r === 'signin' ? 'on' : ''}">Sign in</a>`);
  }
  const route = () => (location.hash.replace(/^#\/?/, '').split('?')[0]);
  const go = (r) => { if (route() === r) render(); else location.hash = '#' + r; };
  async function render() { const v = views[route()] || views['']; document.body.classList.toggle('home', !route()); renderNav(); window.scrollTo(0, 0); await v(); }

  window.addEventListener('hashchange', render);
  Promise.all([API.config ? API.config().then((c) => (config = c)).catch(() => {}) : null, loadMe()]).then(render);
})();
