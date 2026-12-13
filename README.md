# Statto Sweepstake

Pick a real football match, invite your mates, and the app deals everyone a random, evenly-balanced set of players
(starters spread across defence / midfield / attack, plus a sub, split across both teams). Goals, cards, assists etc.
score points live, and side prizes (first scorer, first booking, most scorers, most bookings...) are tracked too.

Live at **https://stattosweepstake.cobaltpinksoftware.com** (same look, login and Neon stack as MyTeamCompanion).

## Stack
| Part | What |
| --- | --- |
| Frontend | Static site in `public/` (no build step) - Manrope/Inter, light/dark theme, app colours |
| Login | Neon Auth (Managed Better Auth): email + password, Google, or **play as guest** (name only) |
| Database | Neon Postgres project `stattosweepstake`, accessed through the Neon Data API with row-level security (`db/schema.sql`) |
| Football data | `functions/api/football.js` (Cloudflare Pages Function) - reads the shared football-data database; this app never calls a football data provider |
| Hosting | Cloudflare Pages, auto-deploys from this repo |

## Where the football data comes from
Everything (match lists by date, team/league search, squads, injuries, line-ups, live score and events) is read from the shared football-data
database (`FOOTBALL_DATABASE_URL`). The football-data repo's loader is the only thing that talks to API-Football, so there is one set of calls
and one source of truth for every app. Only competitions football-data loads (UK and the main European leagues, plus their cups) appear.
Squads are used for the draw until line-ups are announced (about 1h before kick-off); the host can reopen and redraw then.

## Deploy (Cloudflare Pages)
1. Pages > Create > Connect to Git > `73bobster/StattoSweepstake`. Build command: none. Build output directory: `public`.
2. Settings > Variables and Secrets (Production): add **secrets** `DATABASE_URL` (Neon connection string) and
   `FOOTBALL_DATABASE_URL` (football-data connection string). `NEON_JWKS_URL` comes from `wrangler.toml`.
3. Custom domains: `stattosweepstake.cobaltpinksoftware.com`.
4. Neon: Auth > trusted origins must include that URL; Data API CORS must allow it (already set).

## Run locally
`cd public && python3 -m http.server 8000` - with `neonUrl` blanked in `public/config.js` it runs in demo mode
(one browser, simulated match). Tests: `node test/engine.test.mjs && node test/function.test.mjs`.

## Layout
`public/js/draw.js` balanced random draw - `public/js/scoring.js` points and prizes - `public/js/api.js` Neon and demo
backends - `public/js/app.js` screens - `db/schema.sql` tables, RLS and RPC functions - `functions/` server code.


## Football reference data
The shared football-data database (clubs, players, squads, fixtures, tables) is loaded by its own repository, **73bobster/football-data** (private), which holds the schema, the loaders, their tests and the PC launchers. This app only reads from it (everything, via `FOOTBALL_DATABASE_URL`).
