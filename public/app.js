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
    community: (kind) => call('GET', '/api/community' + (kind ? '?kind=' + kind : '')),
    heat: () => call('GET', '/api/heat'),
    me: () => call('GET', '/api/me'),
    signout: () => call('POST', '/api/signout'),
    settings: (b) => call('POST', '/api/me', b),
    route: (id) => call('GET', '/api/entries/' + id + '/route'),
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

  // ---- home artwork: the park and its trails in an engraved style, or a heat map of where everyone has been ----
  function parkFrame() {
    const P = window.WARNER_PARKS, rings = [];
    for (const k in P) for (const poly of P[k]) for (const r of poly) rings.push(r);
    const kx = Math.cos(36.065 * Math.PI / 180);
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const r of rings) for (const [x, y] of r) { x0 = Math.min(x0, x * kx); x1 = Math.max(x1, x * kx); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const W = 520, pad = 14, s = (W - 2 * pad) / Math.max(x1 - x0, y1 - y0), H = Math.round((y1 - y0) * s + 2 * pad);
    const pt = (lat, lng) => [((lng * kx - x0) * s + pad).toFixed(1), ((y1 - lat) * s + pad).toFixed(1)];
    const outline = rings.map((r) => 'M' + r.map(([x, y]) => pt(y, x).join(',')).join('L') + 'Z').join('');
    return { W, H, pt, outline, s };
  }
  function parkArt(mode) {
    const f = parkFrame(), T = window.WP_TRAILS || { paved: [], other: [], blazed: {} };
    const line = (l) => 'M' + l.map(([a, b]) => f.pt(a, b).join(',')).join('L');
    const path = (ls, st) => ls.length ? `<path d="${ls.map(line).join('')}" fill="none" stroke-linecap="round" stroke-linejoin="round" ${st}/>` : '';
    const label = mode === 'heat' ? 'Heat map of where challengers have gone in Warner Parks' : 'Map of Warner Parks trails';
    if (mode === 'heat') return `<svg class="parkart" viewBox="0 0 ${f.W} ${f.H}" role="img" aria-label="${label}">
      <path d="${f.outline}" fill="rgba(0,0,0,.12)" stroke="#9fd3ad" stroke-width="1.3" stroke-linejoin="round"/><g id="heat"></g></svg>`;
    // Engraved style: hatched park, solid cream paved paths, dashed trails, dashed gold blazed trails, all cut off at the park boundary.
    // Hiking blazes are gold; horse, mountain bike and Burch Reserve trails are drawn like any other unpaved trail.
    const OWN = ['horse', 'mtb', 'burch'], blazed = Object.entries(T.blazed).filter(([k]) => !OWN.includes(k)).flatMap(([, ls]) => ls);
    const other = T.other.concat(...OWN.map((k) => T.blazed[k] || []));
    const inner = path(T.paved, 'stroke="#045231" stroke-width="4.4"') + path(T.paved, 'stroke="#eef1ea" stroke-width="1.6"') +
      path(other, 'stroke="#045231" stroke-width="3"') + path(other, 'stroke="#eef1ea" stroke-opacity=".85" stroke-width="1.1" stroke-dasharray="3 2.5"') +
      path(blazed, 'stroke="#045231" stroke-width="4.4"') + path(blazed, 'stroke="#f8be40" stroke-width="2" stroke-dasharray="5 3"');
    return `<svg class="parkart" viewBox="0 0 ${f.W} ${f.H}" role="img" aria-label="${label}"><defs>
      <pattern id="pk-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="5" stroke="#eef1ea" stroke-opacity=".45" stroke-width="1"/></pattern>
      <clipPath id="pk-clip"><path d="${f.outline}"/></clipPath></defs>
      <path d="${f.outline}" fill="url(#pk-hatch)"/><g class="trails" clip-path="url(#pk-clip)">${inner}</g>
      <path d="${f.outline}" fill="none" stroke="#7fc895" stroke-width="2.2" stroke-linejoin="round"/></svg>`;
  }
  async function drawHeat(el) {
    const g = el.querySelector('#heat'); if (!g) return;
    const cells = await API.heat().catch(() => []);
    if (!cells.length) { g.innerHTML = ''; el.querySelector('.heatnote').hidden = false; return; }
    const f = parkFrame(), max = Math.max(...cells.map((c) => c[2])), r = (0.00055 * 0.81 * f.s / 2 + 0.6).toFixed(1);
    const lerp = (c1, c2, t) => c1.map((v, i) => Math.round(v + (c2[i] - v) * t));
    const color = (t) => `rgb(${(t < 0.6 ? lerp([60, 160, 90], [248, 190, 64], t / 0.6) : lerp([248, 190, 64], [255, 246, 214], (t - 0.6) / 0.4)).join(',')})`;
    g.innerHTML = cells.sort((a, b) => a[2] - b[2]).map(([lat, lng, n]) => {
      const t = Math.sqrt(n / max), [x, y] = f.pt(lat, lng);
      return `<circle cx="${x}" cy="${y}" r="${r}" fill="${color(t)}" fill-opacity="${(0.35 + t * 0.65).toFixed(2)}"/>`;
    }).join('');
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
    // OpenStreetMap's standard map: full detail inside the park (trails, trail names, shelters, streams); everything
    // outside is lightly washed so the park stays the focus. Falls back to Esri's light gray map if OSM tiles fail.
    const base = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
    let errs = 0;
    base.on('tileerror', () => { if (++errs !== 4) return; map.removeLayer(base);
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: 19, maxNativeZoom: 16, attribution: 'Tiles © Esri — Esri, HERE, Garmin, © OpenStreetMap contributors' }).addTo(map).bringToBack(); });
    const P = window.WARNER_PARKS, parkRings = [];
    for (const k in P) for (const poly of P[k]) parkRings.push(poly[0].map(([x, y]) => [y, x]));
    const world = [[-89, -179], [-89, 179], [89, 179], [89, -179]];
    L.polygon([world, ...parkRings], { stroke: false, fillColor: '#f4f5f2', fillOpacity: 0.6, interactive: false }).addTo(map);
    L.polygon(parkRings, { color: '#045231', weight: 2, opacity: .8, fill: false, interactive: false }).addTo(map);
    const parkBounds = L.latLngBounds(parkRings.flat());
    let seg = [], cur = null;
    const flush = () => { if (seg.length < 2) return; // white casing keeps the route readable over the detailed map
      L.polyline(seg, { color: '#fff', weight: cur ? 8 : 7, opacity: .9, interactive: false }).addTo(map);
      L.polyline(seg, cur ? { color: '#0b7a3b', weight: 5, opacity: 1 } : { color: '#c62828', weight: 4, opacity: .95 }).addTo(map); };
    route.forEach(([lat, lng, inp]) => { const v = !!inp; if (cur !== null && v !== cur) { const last = seg[seg.length - 1]; flush(); seg = [last]; } cur = v; seg.push([lat, lng]); });
    flush();
    const bounds = parkBounds.pad(0.03); // start focused on the park; pan or zoom out to follow a route that leaves it
    map.fitBounds(bounds);
    setTimeout(() => { map.invalidateSize(); map.fitBounds(bounds); }, 60); // after the panel has its final size
  }

  // ---- views ----
  const views = {
    async ''() {
      main.innerHTML = `<div class="wrap"><div class="hero">
        <div>
          <h1>100 Miles for 100 Years of Warner Parks</h1>
          <div class="actions">${person ? '<a class="btn" href="#me">See my miles</a>' : '<a class="btn" href="#join">Join the challenge</a>'}
            <a class="btn ghost" href="#how">How it works</a></div>
        </div>
        <div class="map"><div id="art">${parkArt('trails')}</div></div>
      </div>
      <div class="statrow"><div class="stats" id="stats"></div>
        <div class="logos"><img class="centennial" src="/centennial-100.webp" alt="100 Years of Warner Parks, 1927–2027" width="640" height="464">
        <a class="fwp" href="https://warnerparks.org" target="_blank" rel="noopener" aria-label="Friends of Warner Parks">
          <img src="/fwp-logo.webp" alt="Friends of Warner Parks" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'fwp-ph',textContent:'Friends of Warner Parks logo'}))"></a></div></div></div>`;
      document.querySelectorAll('.maptoggle button').forEach((b) => b.onclick = () => {
        document.querySelectorAll('.maptoggle button').forEach((x) => x.classList.toggle('on', x === b));
        $('#art').innerHTML = parkArt(b.dataset.m); $('.heatnote').hidden = true;
        if (b.dataset.m === 'heat') drawHeat($('.map'));
      });
      const c = await API.community().catch(() => null);
      if (c) $('#stats').innerHTML = `<div><b>${fmt(c.miles)}</b>total miles</div>
        <div><b>${fmt(c.finishers)}<span class="of"> / ${fmt(c.people)}</span></b>participants finished</div>`;
    },

    async 'how'() {
      main.innerHTML = `<div class="wrap"><h2>How it works</h2>
        <p class="lede" style="margin-bottom:28px">Sign up with Strava, get outside, and your miles add up as you go.</p>
        <ul class="points">
          <li>Walk, run, or bike 100 miles inside Warner Parks.</li>
          <li>Go any time from January 1 to December 31, 2027.</li>
          <li>Sign up with Strava and your miles add themselves.</li>
          <li>Only miles inside the park boundaries count. It is okay for an activity to extend beyond the park boundaries, but the distance outside the park will not be included.</li>
          <li>It’s free.</li>
        </ul>
        <p style="margin:28px 0 44px">${person ? '<a class="btn" href="#me">See my miles</a>' : '<a class="btn" href="#join">Sign up</a>'}</p>
      </div>`;
    },

    async 'privacy'() {
      main.innerHTML = `<div class="wrap"><h2>Privacy</h2>
        <p class="lede">The Warner Parks 100 is a free challenge from Friends of Warner Parks. It keeps as little as it can.</p>
        <dl class="facts">
          <div><dt>What we keep</dt><dd>Your name as it appears on Strava, your Strava athlete ID, and for each activity: the date, the type (walk, run or ride) and how many miles were inside the park. If you add an email address, we keep that too, only to send challenge updates.</dd></div>
          <div><dt>What we don’t</dt><dd>We don’t store your GPS routes. When you open an activity map, the route is fetched from Strava, measured, shown to you and discarded. We never sell or share your information, and it isn’t used to train AI.</dd></div>
          <div><dt>Who sees it</dt><dd>Your map and activities are visible only to you. The leaderboard shows your name and in-park miles unless you check “Hide my information from the leaderboard” on your miles page. Hidden or not, your miles count toward the community total.</dd></div>
          <div><dt>Strava</dt><dd>Signing in with Strava lets the site read your activities so in-park miles add up on their own. Activity data comes from Strava and stays subject to <a href="https://www.strava.com/legal/privacy" target="_blank" rel="noopener">Strava’s privacy policy</a>.</dd></div>
          <div><dt>Leaving</dt><dd>Choose “Leave the challenge” on your miles page, or revoke access in Strava under Settings › My Apps. Either way, your account and all of your miles are deleted right away.</dd></div>
        </dl>
      </div>`;
    },

    async 'join'() { return views['signin'](true); },

    async 'signin'(joining) {
      if (person) return go('me');
      const q = new URLSearchParams(location.search).get('strava');
      const msg = { failed: 'That didn’t work. Try again.', cancelled: 'Strava sign-in was cancelled.', scope: 'To count your miles, allow access to your activities when Strava asks.' }[q];
      main.innerHTML = `<div class="wrap"><h2>${joining || location.hash === '#join' ? 'Join the challenge' : 'Sign in'}</h2>
        ${msg ? `<p class="error" style="margin:-6px 0 18px">${msg}</p>` : ''}
        <p class="lede" style="max-width:26em">The challenge runs on Strava. Continue with your Strava account and your activities in Warner Parks count automatically.</p>
        <div><button type="button" class="cws" id="os"><img src="/strava/btn_strava_connect_with_orange.svg" alt="Connect with Strava" width="237" height="48"></button></div>
        <p class="small muted" style="margin-top:14px">Don’t have a Strava account? Sign up for free at <a href="https://www.strava.com" target="_blank" rel="noopener">Strava.com</a>.</p></div>`;
      $('#os').onclick = () => API.stravaSignIn();
    },

    async 'me'() {
      if (!(await loadMe())) return go('join');
      const p = person, pct = Math.min(100, (p.miles / p.goal) * 100);
      // Right after joining, ask once for an email (Strava doesn't share it). Skipping leaves the smaller field below.
      if (p.needsEmail && !localStorage.getItem('wp100-email-skip')) {
        main.innerHTML = `<div class="wrap"><div class="welcome">
          <h2>Welcome${p.name ? ', ' + esc(p.name.split(' ')[0]) : ''}!</h2>
          <p class="lede">Where should we send challenge updates? Strava doesn’t share your email with us.</p>
          <form class="stack" id="we"><label>Email<input type="email" name="email" required autocomplete="email" placeholder="you@example.com"></label>
            <p class="error" id="wee"></p><button class="btn wide">Save and see my miles</button></form>
          <p style="margin-top:16px"><button class="link small" id="wsk">Skip for now</button></p>
          <p class="small muted" style="margin-top:24px">We only use it for the challenge and never share it. <a href="#privacy">Privacy</a></p></div></div>`;
        $('#we').onsubmit = async (e) => { e.preventDefault();
          try { person = await API.settings({ email: e.target.email.value }); views['me'](); } catch (x) { $('#wee').textContent = x.message; } };
        $('#wsk').onclick = () => { localStorage.setItem('wp100-email-skip', '1'); views['me'](); };
        return;
      }
      const done = p.miles >= p.goal;
      const flash = { connected: 'Strava is connected. Your 2027 activities are being added now.', taken: 'That Strava account is already linked to another sign-up.', failed: 'Strava didn’t connect. Try again.', scope: 'To count your miles, allow access to your activities when Strava asks.' }[new URLSearchParams(location.search).get('strava')];
      main.innerHTML = `<div class="wrap">
        ${flash ? `<p class="small" style="margin:-24px 0 32px">${flash}</p>` : ''}
        <div class="progress-num">${fmt(p.miles, 1)}<span>of ${p.goal} miles</span></div>
        <div class="bar${done ? ' done' : ''}"><i style="width:0"></i></div>
        ${p.needsEmail ? `<form class="addemail" id="ae"><label>Add your email for challenge updates (optional)
          <span class="row"><input type="email" name="email" required placeholder="you@example.com"><button class="btn ghost">Save</button></span></label><p class="error" id="aee"></p></form>` : ''}
        <div class="panel"><h3>Your activities</h3>${p.entries.length > 0 && new Set(p.entries.map((e) => e.kind)).size > 1 ? chips([['', 'All', fmt(p.miles, 1)],
          ...KINDS.filter(([k]) => p.entries.some((e) => e.kind === k)).map(([k, l]) => [k, l, fmt(p.entries.filter((e) => e.kind === k).reduce((a, e) => a + e.park_miles, 0), 1)])], '') : ''}
        ${p.entries.length ? `<table class="outings">${p.entries.map((e) => `<tr data-kind="${e.kind}" ${e.has_route ? `class="open" data-route="${e.id}" tabindex="0"` : ''}>
          <td>${new Date(e.date + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</td>
          <td>${kindLabel(e.kind)}${e.flagged ? '<span class="tag">under review</span>' : ''}${e.strava_id ? `<a class="vos" href="https://www.strava.com/activities/${encodeURIComponent(e.strava_id)}" target="_blank" rel="noopener">View on Strava</a>` : ''}</td>
          <td class="num">${fmt(e.park_miles, 1)} mi${e.has_route ? '<span class="chev">›</span>' : ''}</td>
          </tr>`).join('')}</table>`
          : '<p class="muted">Nothing yet. Your next Strava activity in the park will show up here.</p>'}</div>
        <div class="panel small muted"><label class="check small"><input type="checkbox" id="lb" ${p.onLeaderboard ? '' : 'checked'}> Hide my information from the leaderboard</label>
          <p><button class="link small" id="so">Sign out</button></p>
          <p id="leave"><button class="link small" id="sd">Leave the challenge</button></p></div></div>`;
      requestAnimationFrame(() => { $('.bar i').style.width = pct + '%'; });
      $('#sd').onclick = () => {
        $('#leave').innerHTML = `Leaving disconnects Strava and deletes your account and miles. <button class="link small" id="sdy">Yes, leave</button> · <button class="link small" id="sdn">Keep going</button>`;
        $('#sdy').onclick = async () => { await API.stravaDisconnect(); person = null; renderNav(); go(''); };
        $('#sdn').onclick = () => views['me']();
      };
      $('#ae') && ($('#ae').onsubmit = async (e) => { e.preventDefault();
        try { person = await API.settings({ email: e.target.email.value }); views['me'](); } catch (x) { $('#aee').textContent = x.message; } });
      $('#lb').onchange = async (e) => { person = await API.settings({ onLeaderboard: !e.target.checked }); };
      $('#so').onclick = async () => { await API.signout(); person = null; renderNav(); go(''); };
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
          d.innerHTML = '<td colspan="3"><div class="routemap"><p class="muted small" style="padding:16px">Loading route…</p></div><p class="small muted cap"></p></td>';
          tr.after(d);
          try {
            const r = await API.route(+tr.dataset.route);
            const box = d.querySelector('.routemap'); box.innerHTML = '';
            await drawRoute(box, r.route);
            d.querySelector('.cap').innerHTML = `${r.name ? esc(r.name) + ' · ' : ''}<b>${fmt(r.parkMiles, 1)}</b> of ${fmt(r.totalMiles, 1)} miles counted. <span class="key in"></span> in the parks <span class="key out"></span> outside`;
          } catch (x) { d.querySelector('.routemap').innerHTML = `<p class="muted small" style="padding:16px">${esc(x.message)}</p>`; }
        };
        tr.onclick = (ev) => { if (!ev.target.closest('a')) toggle(); }; tr.onkeydown = (ev) => { if (ev.key === 'Enter') toggle(); };
      });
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
  async function render() { const v = views[route()] || views['']; document.body.classList.toggle('home', !route()); const tc = document.querySelector('meta[name=theme-color]'); if (tc) tc.content = route() ? getComputedStyle(document.body).backgroundColor : '#045231'; renderNav(); window.scrollTo(0, 0); await v(); }

  window.addEventListener('hashchange', render);
  Promise.all([API.config ? API.config().then((c) => (config = c)).catch(() => {}) : null, loadMe()]).then(render);
})();
