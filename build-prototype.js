// Builds prototype/index.html: the real front end, with the in-browser mock API, in one file.
const fs = require('fs');
const r = (f) => fs.readFileSync(__dirname + '/' + f, 'utf8');
let html = r('public/index.html')
  .replace('<link rel="stylesheet" href="/app.css">', `<meta name="claude:search" content="A clickable prototype of the Warner Parks 100 challenge site: sign up, add miles from a GPS file or by hand, connect Strava, and watch progress toward 100 miles. Clean single-column pages with a line drawing of the park outline. Sample data only.">\n<style>\n${r('public/app.css')}\n</style>`)
  .replace(/<script src="\/shared\/boundary.js"><\/script>[\s\S]*?<script src="\/app.js"><\/script>/,
    () => ['shared/boundary.js', ...(fs.existsSync(__dirname + '/shared/roads.js') ? ['shared/roads.js'] : []), 'shared/parkmiles.js', 'shared/trails.js', 'prototype/mock-api.js', 'public/app.js']
      .map((f) => `<script>\n${r(f)}\n</script>`).join('\n'))
  .replace('</body>', '<div class="proto">Prototype · sample data</div>\n</body>');
// embed the centennial logo so the prototype can show it
html = html.replace('/centennial-100.webp', 'data:image/webp;base64,' + fs.readFileSync(__dirname + '/public/centennial-100.webp').toString('base64'));
// embed the Strava button and logos (files in public/strava) so they show in the single-file prototype
for (const f of fs.readdirSync(__dirname + '/public/strava')) html = html.split('/strava/' + f).join('data:image/svg+xml;base64,' + fs.readFileSync(__dirname + '/public/strava/' + f).toString('base64'));
fs.writeFileSync(__dirname + '/prototype/index.html', html);
console.log('wrote prototype/index.html', html.length, 'bytes');
