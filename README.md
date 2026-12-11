# Warner Parks 100

The challenge site: sign-up, GPS file upload (GPX/FIT), manual entry, progress pages, a leaderboard, and Strava auto-sync. Only miles inside Percy and Edwin Warner Parks count. GPS tracks are measured and discarded, never stored.

## Run it locally

```
npm install
npm start            # http://localhost:3000
npm test             # end-to-end test with a fake Strava API
```

## Deploy (about 30 minutes)

Any host that runs Node with a persistent disk works. Render is the simplest:

1. Push this folder to a GitHub repo.
2. On Render: New → Web Service → pick the repo. Build `npm install`, start `npm start`.
3. Add a persistent disk mounted at `/data`, and set `DB_PATH=/data/wp100.sqlite`.
4. Set the environment variables below, then point the domain (e.g. warnerparks100.org) at the service.

| Variable | What it is |
|---|---|
| `BASE_URL` | `https://warnerparks100.org` |
| `DB_PATH` | `/data/wp100.sqlite` |
| `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET` | From the Strava API app (below) |
| `STRAVA_VERIFY_TOKEN` | Any random string; used once when subscribing to the webhook |
| `RESEND_API_KEY`, `MAIL_FROM` | For sign-in emails (resend.com, free tier is plenty). Without it, links are only logged |
| `ADMIN_KEY` | Any random string. CSV of everyone: `/admin/export.csv?key=...` |
| `LEADERBOARD_INCLUDES_STRAVA` | Leave `false` until Strava approves showing synced miles on the leaderboard |
| `CHALLENGE_START`, `CHALLENGE_END`, `GOAL_MILES` | Defaults: 2027-01-01, 2027-12-31, 100 |
| `TEST_ANY_DATE` | Testing only. `true` lets uploads and hand-logged miles from any date count. Remove before launch |

## Strava setup

1. **Create the API app** at strava.com/settings/api, ideally from a YFWP Strava account rather than a personal one.
   Name "Warner Parks 100", website = the site, **Authorization Callback Domain = the bare domain** (e.g. `warnerparks100.org`; use `localhost` while testing).
2. Copy the Client ID and Client Secret into the env vars and redeploy.
3. **Subscribe to the webhook** (once, after the site is live):
   ```
   curl -X POST https://www.strava.com/api/v3/push_subscriptions \
     -F client_id=ID -F client_secret=SECRET \
     -F callback_url=https://warnerparks100.org/strava/webhook \
     -F verify_token=YOUR_VERIFY_TOKEN
   ```
4. **Request more athlete capacity.** New apps allow 10 connected athletes. Submit the app for review from the API settings page, and say plainly what it does:
   a nonprofit challenge that reads activities, keeps only in-park mileage, stores no GPS data, and deletes Strava data on disconnect.
   Ask specifically whether an opt-in leaderboard of names and in-park mile totals is allowed. If yes, set `LEADERBOARD_INCLUDES_STRAVA=true`.

Until capacity is raised, everyone else can use file upload or manual entry. When Strava sync opens up, connecting pulls in every activity since January 1, so nobody loses miles.

## How it works

- `shared/boundary.js`: park boundary from Metro Nashville's Park Boundary open data, simplified to ~8 m. Replace the coordinates to change what counts.
- `shared/parkmiles.js`: counts distance only between GPS points that are both inside the boundary (with 25 m of slack for GPS drift), ignores jumps over 400 m, and flags implausible speeds for review.
- `server.js`: Express + SQLite. Strava: OAuth (`/strava/connect`), backfill on connect, webhook for new/edited/deleted activities and disconnects. Virtual, trainer and manual Strava activities are skipped.
- `public/`: the site. `npm run prototype` rebuilds the clickable, backend-free prototype in `prototype/index.html`.
