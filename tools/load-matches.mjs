// Match-data loader for the football-data database. Runs on YOUR computer (home IP), like the other loaders.
//   node tools/load-matches.mjs setup   one-off (resumable): competitions, clubs, badges, stadiums and squads for every league in ALL_LEAGUES
//   node tools/load-matches.mjs daily   fixtures, results, tables and injuries for every league (about 80 calls)
//   node tools/load-matches.mjs live    leave running: does "daily" once a day, re-reads leagues that have games soon (so moved kick-offs
//                                       are caught), then wakes up only around games: ONE live call per minute for ALL leagues, line-ups
//                                       ~75 minutes before kick-off, and full detail when a game finishes. Idle (every 5 minutes, no API calls) otherwise.
// Env: API_FOOTBALL_KEY, FOOTBALL_DATABASE_URL (owner role), optional API_DAILY_LIMIT (7500), LIVE_SECONDS (60), LOAD_RESERVE (1500 kept back from setup/daily for live games).
import { ALL_LEAGUES, MATCH_LEAGUES, LOADER_LEAGUES, LAST_SEASON, stepLeague, stepTeams, stepNumbers, plan } from '../functions/_lib/footballdata.js';
import { stepFixtures, stepStandings, stepInjuries, stepLive, stepDetail, stepWindow, upcomingLeagues, currentSeason } from '../functions/_lib/footballmatches.js';
import { makeCtx, wait, stamp } from './_api.mjs';

const mode = process.argv[2];
const say = (m) => console.log(`${stamp()}  ${m}`);
const RESERVE = Number(process.env.LOAD_RESERVE) || 1500;
const isCup = (l) => ALL_LEAGUES[l].kind === 'cup';
const EURO = new Set([2, 3, 848]);
const leagues = () => Object.keys(ALL_LEAGUES).map(Number);
const season = () => currentSeason();

async function setup(ctx) {
  const capped = { ...ctx, limit: ctx.limit - RESERVE };
  const have = new Set((await ctx.fsql("select external_id from ref.external_ids where entity = 'competition' and provider = 'api-football'")).map((r) => r.external_id));
  for (const l of leagues().filter((x) => !have.has(String(x)))) { say(`Setting up ${l}`); await stepLeague(capped, l); }
  for (const l of leagues().filter((x) => !isCup(x) && !EURO.has(x) && !(x in LOADER_LEAGUES))) { say(`Clubs of league ${l}`); await stepTeams(capped, l, Math.min(season(), LAST_SEASON)); }
  const p = await plan(capped);
  say(`Squads and shirt numbers for ${p.numbers.length} clubs`);
  let n = 0;
  for (const t of p.numbers) { n++; if (n % 20 === 0) say(`  squads ${n}/${p.numbers.length}`); await stepNumbers(capped, String(t)); }
  say(`Setup done (${ctx.calls()} API calls this run).`);
}

async function daily(ctx) {
  const capped = { ...ctx, limit: ctx.limit - RESERVE };
  const s = season();
  for (const l of leagues()) {
    try {
      const f = await stepFixtures(capped, l, s);
      if (!isCup(l) || EURO.has(l)) await stepStandings(capped, l, s);
      if (!isCup(l)) await stepInjuries(capped, l, s);
      say(`league ${l}: ${f.fixtures} fixtures (${f.inserted} new)`);
    } catch (e) { say(`! league ${l}: ${e.message}`); if (/daily API limit|budget/i.test(e.message)) throw e; }
  }
  await ctx.fsql("insert into ref.load_log(source, action, params, api_calls, rows_written) values ('api-football', 'daily-done', '{}'::jsonb, 0, 0)");
  say(`Daily load done (${ctx.calls()} API calls this run).`);
}

async function live(ctx) {
  const EVERY = Math.max(30, Number(process.env.LIVE_SECONDS) || 60) * 1000;
  let stop = false; process.on('SIGINT', () => { stop = true; say('Stopping after this cycle…'); });
  const lastDaily = (await ctx.fsql("select max(at)::text as t from ref.load_log where action = 'daily-done'"))[0]?.t;
  let dailyAt = lastDaily ? new Date(lastDaily + (lastDaily.endsWith('Z') || /[+-]\d\d(:?\d\d)?$/.test(lastDaily) ? '' : 'Z')).getTime() : 0;
  let upcomingAt = 0, cycle = 0, liveCycles = 0;
  say(`Live loop started. Daily load ${Date.now() - dailyAt > 20 * 3600e3 ? 'is due' : 'was done recently'}.`);
  while (!stop) {
    try {
      if (Date.now() - dailyAt > 20 * 3600e3) { await daily(ctx); dailyAt = Date.now(); upcomingAt = Date.now(); }
      else if (Date.now() - upcomingAt > 3 * 3600e3) {
        const ups = await upcomingLeagues(ctx);
        say(`Re-reading ${ups.length} leagues with games in the next 3 days (catches moved kick-offs)`);
        for (const u of ups) await stepFixtures(ctx, u.league, u.season);
        upcomingAt = Date.now();
      }
      if ((await ctx.usage()) >= ctx.limit) { say('Daily API limit reached - waiting 10 minutes'); await wait(600000); continue; }
      const w = await stepWindow(ctx);
      const busy = w.active > 0 || w.stale.length > 0;
      if (w.active > 0) {
        const r = await stepLive(ctx); liveCycles++;
        if (cycle % 5 === 0) say(`${r.live} game(s) in play across all leagues`);
      }
      const finishing = [...new Set([...w.stale, ...w.needFinal])];
      if (finishing.length) { const r = await stepDetail(ctx, finishing); say(`Final detail for ${r.games} game(s)`); }
      if (w.needLineups.length && cycle % 5 === 0) { await stepDetail(ctx, w.needLineups); say(`Checked line-ups for ${w.needLineups.length} game(s)`); }
      if (liveCycles >= 15) { await ctx.fsql("insert into ref.load_log(source, action, params, api_calls, rows_written) values ('api-football', 'live-cycles', '{}'::jsonb, $1::int, 0)", [liveCycles]); liveCycles = 0; }
      cycle++;
      await wait(busy ? EVERY : 300000);
    } catch (e) { say(`! ${e.message}`); await wait(60000); }
  }
}

const ctx = await makeCtx();
if (mode === 'setup') await setup(ctx);
else if (mode === 'daily') await daily(ctx);
else if (mode === 'live') await live(ctx);
else { console.log('Usage: node tools/load-matches.mjs setup | daily | live'); process.exit(1); }
