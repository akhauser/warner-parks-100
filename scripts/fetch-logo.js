// Downloads the Friends of Warner Parks logo during the build (runs after npm install).
// If it can't be fetched, the site simply shows no logo.
const fs = require('fs'), path = require('path');
const out = path.join(__dirname, '..', 'public', 'fwp-logo.webp');
const url = 'https://warnerparks.org/wp-content/uploads/2021/10/Logo.png'; // served as WebP
(async () => {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1000) throw new Error('too small');
    fs.writeFileSync(out, buf);
    console.log('fetched FWP logo', buf.length, 'bytes');
  } catch (e) { console.log('FWP logo not fetched:', e.message); }
})();
