// Match data for the shared football-data database (see db/football-data/002_matches.sql): fixtures and results, league tables,
// injuries, and per-match events and line-ups. Same shape as footballdata.js: small idempotent steps that take a ctx
// { fsql, api, usage, limit }, so they run on the home PC (tools/load-matches.mjs) and are unit tested against a real Postgres.
// API-Football calls: fixtures 1 per league-season, standings 1, injuries 1, live 1 per cycle for ALL leagues, match detail 1 per game.
import { ALL_LEAGUES } from './footballdata.js';

const PROVIDER = 'api-football';
const int = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Math.trunc(Number(v)));
const POS = { G: 'GK', D: 'DEF', M: 'MID', F: 'ATT', Goalkeeper: 'GK', Defender: 'DEF', Midfielder: 'MID', Attacker: 'ATT' };

const FINISHED = new Set(['FT', 'AET', 'PEN']);
const LIVE = new Set(['1H', 'HT', '2H', 'ET', 'BT', 'P', 'LIVE', 'INT']);
const OFF = new Set(['PST', 'SUSP']);
const CANCELLED = new Set(['CANC', 'ABD', 'AWD', 'WO']);
export const statusOf = (short) => (FINISHED.has(short) ? 'finished' : LIVE.has(short) ? 'live' : OFF.has(short) ? 'postponed' : CANCELLED.has(short) ? 'cancelled' : (short === 'NS' || short === 'TBD') ? 'scheduled' : 'other');

/** The season API-Football calls "2026" for 2026/27: the year the season starts. */
export const currentSeason = (now = new Date()) => now.getUTCFullYear() - (now.getUTCMonth() < 6 ? 1 : 0);

/** One API fixture item -> flat row for FIXTURES_UPSERT. Pure. */
export function mapFixture(f) {
  return {
    fid: String(f.fixture.id), round: f.league?.round || null, kickoff: f.fixture.date, status: statusOf(f.fixture.status?.short), status_short: f.fixture.status?.short || null,
    minute: int(f.fixture.status?.elapsed), htid: String(f.teams.home.id), atid: String(f.teams.away.id),
    hname: f.teams.home.name, hlogo: f.teams.home.logo || null, aname: f.teams.away.name, alogo: f.teams.away.logo || null,
    hg: int(f.goals?.home), ag: int(f.goals?.away), hth: int(f.score?.halftime?.home), ath: int(f.score?.halftime?.away),
    venue: f.fixture.venue?.name || null, referee: f.fixture.referee || null,
  };
}

/** API events + line-ups of one fixture -> rows for our tables. Pure. */
export function mapDetail(f) {
  const side = (tid) => (String(f.teams.home.id) === String(tid) ? 'home' : String(f.teams.away.id) === String(tid) ? 'away' : null);
  const events = [];
  let seq = 0;
  for (const e of f.events || []) {
    const tid = String(e.team?.id ?? '');
    if (!side(tid)) continue;
    let type = 'other';
    const d = String(e.detail || '');
    if (e.type === 'Goal') type = /own goal/i.test(d) ? 'own_goal' : /missed/i.test(d) ? 'missed_penalty' : /penalty/i.test(d) ? 'penalty' : 'goal';
    else if (e.type === 'Card') type = /red|second yellow/i.test(d) ? 'red' : 'yellow';
    else if (e.type === 'subst') type = 'sub';
    else if (e.type === 'Var') type = 'var';
    events.push({ seq: seq++, minute: int(e.time?.elapsed), extra_minute: int(e.time?.extra), tid, type, detail: d || null,
      pid: e.player?.id != null ? String(e.player.id) : null, pname: e.player?.name || null, aid: e.assist?.id != null ? String(e.assist.id) : null, aname: e.assist?.name || null });
  }
  const lineups = [], players = [];
  for (const l of f.lineups || []) {
    const tid = String(l.team?.id ?? '');
    if (!side(tid)) continue;
    lineups.push({ tid, formation: l.formation || null, coach: l.coach?.name || null });
    const add = (it, starter) => players.push({ tid, name: it.player.name, pid: it.player.id != null ? String(it.player.id) : null, shirt: int(it.player.number), position: POS[it.player.pos] || null, starter, on_min: null, off_min: null });
    (l.startXI || []).forEach((it) => add(it, true));
    (l.substitutes || []).forEach((it) => add(it, false));
  }
  // substitutions: the player in `player` goes off, `assist` comes on
  for (const e of events) {
    if (e.type !== 'sub') continue;
    const off = players.find((p) => p.tid === e.tid && ((e.pid && p.pid === e.pid) || p.name === e.pname));
    const on = players.find((p) => p.tid === e.tid && ((e.aid && p.pid === e.aid) || p.name === e.aname));
    if (off) off.off_min = e.minute;
    if (on) on.on_min = e.minute;
  }
  return { events, lineups, players };
}

export function mapStandings(resp) {
  const groups = resp?.[0]?.league?.standings || [];
  const rows = [];
  for (const g of groups) for (const r of g) rows.push({
    tid: String(r.team.id), name: r.team.name, logo: r.team.logo || null, group: groups.length > 1 ? (r.group || '') : '', rank: int(r.rank), played: int(r.all?.played), won: int(r.all?.win), drawn: int(r.all?.draw), lost: int(r.all?.lose),
    gf: int(r.all?.goals?.for), ga: int(r.all?.goals?.against), gd: int(r.goalsDiff), points: int(r.points), form: r.form || null, note: r.description || null });
  return rows;
}

export function mapInjury(it) {
  return { tid: String(it.team.id), name: it.team.name, logo: it.team.logo || null, pid: it.player?.id != null ? String(it.player.id) : null, pname: it.player?.name || '',
    fid: it.fixture?.id != null ? String(it.fixture.id) : null, kind: it.player?.type || null, reason: it.player?.reason || null };
}

// ---------- SQL ----------
const CS = `(select id from ref.competition_seasons where competition_id = (select entity_id from ref.external_ids where entity = 'competition' and provider = '${PROVIDER}' and external_id = $2) and season = $3::int)`;

// Clubs seen in a fixture list, table or injury list that we do not have yet (cup opponents, newly promoted clubs): add name + badge only.
const CLUBS_ENSURE = `
with inp as (select distinct on (tid) * from jsonb_to_recordset($1::jsonb) as x(tid text, name text, logo text) order by tid),
new as materialized (select inp.*, nextval('ref.clubs_id_seq') as oid from inp where not exists (select 1 from ref.external_ids e where e.entity = 'club' and e.provider = '${PROVIDER}' and e.external_id = inp.tid)),
c as (insert into ref.clubs(id, name, short_name, logo_url, level) select oid, name, name, logo, 'pro' from new returning 1),
e as (insert into ref.external_ids(entity, entity_id, provider, external_id) select 'club', oid, '${PROVIDER}', tid from new returning 1)
select count(*)::text as added from new`;

const FIXTURES_UPSERT = `
with inp as (select * from jsonb_to_recordset($1::jsonb) as x(fid text, round text, kickoff timestamptz, status text, status_short text, minute int, htid text, atid text, hg int, ag int, hth int, ath int, venue text, referee text)),
prep as materialized (select inp.*, coalesce(e.entity_id, nextval('ref.fixtures_id_seq')) as oid, e.entity_id is not null as existed,
    (select entity_id from ref.external_ids where entity = 'club' and provider = '${PROVIDER}' and external_id = inp.htid) as hid,
    (select entity_id from ref.external_ids where entity = 'club' and provider = '${PROVIDER}' and external_id = inp.atid) as aid
  from inp left join ref.external_ids e on e.entity = 'fixture' and e.provider = '${PROVIDER}' and e.external_id = inp.fid),
ins as (insert into ref.fixtures(id, competition_season_id, round, kickoff, status, status_short, minute, home_club_id, away_club_id, home_goals, away_goals, ht_home, ht_away, venue_name, referee)
  select oid, ${CS}, round, kickoff, status, status_short, minute, hid, aid, hg, ag, hth, ath, venue, referee from prep where not existed and hid is not null and aid is not null returning 1),
ext as (insert into ref.external_ids(entity, entity_id, provider, external_id) select 'fixture', oid, '${PROVIDER}', fid from prep where not existed and hid is not null and aid is not null returning 1),
upd as (update ref.fixtures f set round = prep.round, kickoff = prep.kickoff, status = prep.status, status_short = prep.status_short, minute = prep.minute, home_goals = prep.hg, away_goals = prep.ag,
    ht_home = coalesce(prep.hth, f.ht_home), ht_away = coalesce(prep.ath, f.ht_away), venue_name = coalesce(prep.venue, f.venue_name), referee = coalesce(prep.referee, f.referee), updated_at = now()
  from prep where prep.existed and f.id = prep.oid returning 1)
select (select count(*) from prep)::text as total, (select count(*) from ins)::text as inserted, (select count(*) from upd)::text as updated`;

const STANDINGS_UPSERT = `
with inp as (select * from jsonb_to_recordset($1::jsonb) as x(tid text, "group" text, rank int, played int, won int, drawn int, lost int, gf int, ga int, gd int, points int, form text, note text)),
j as materialized (select inp.*, (select entity_id from ref.external_ids where entity = 'club' and provider = '${PROVIDER}' and external_id = inp.tid) as club_id from inp)
insert into ref.standings(competition_season_id, group_name, club_id, rank, played, won, drawn, lost, goals_for, goals_against, goal_diff, points, form, note)
select ${CS}, coalesce("group", ''), club_id, rank, played, won, drawn, lost, gf, ga, gd, points, form, note from j where club_id is not null
on conflict (competition_season_id, group_name, club_id) do update set rank = excluded.rank, played = excluded.played, won = excluded.won, drawn = excluded.drawn, lost = excluded.lost,
  goals_for = excluded.goals_for, goals_against = excluded.goals_against, goal_diff = excluded.goal_diff, points = excluded.points, form = excluded.form, note = excluded.note, updated_at = now()`;

const INJURIES_UPSERT = `
with inp as (select * from jsonb_to_recordset($1::jsonb) as x(tid text, pid text, pname text, fid text, kind text, reason text)),
j as materialized (select inp.*, (select entity_id from ref.external_ids where entity = 'club' and provider = '${PROVIDER}' and external_id = inp.tid) as club_id,
    (select entity_id from ref.external_ids where entity = 'player' and provider = '${PROVIDER}' and external_id = inp.pid) as player_id,
    (select entity_id from ref.external_ids where entity = 'fixture' and provider = '${PROVIDER}' and external_id = inp.fid) as fixture_id from inp)
insert into ref.injuries(competition_season_id, club_id, player_id, player_name, fixture_id, kind, reason)
select ${CS}, club_id, player_id, pname, fixture_id, kind, reason from j where club_id is not null and pname <> ''
on conflict (club_id, player_name, (coalesce(fixture_id, 0))) do update set kind = excluded.kind, reason = excluded.reason, player_id = excluded.player_id, competition_season_id = excluded.competition_season_id, updated_at = now()`;

// replace one fixture's events and line-ups ($1 = provider fixture id)
const FIXTURE_ID = `(select entity_id from ref.external_ids where entity = 'fixture' and provider = '${PROVIDER}' and external_id = $1)`;
const CLUB = (c) => `(select entity_id from ref.external_ids where entity = 'club' and provider = '${PROVIDER}' and external_id = ${c})`;
const PLAYER = (c) => `(select entity_id from ref.external_ids where entity = 'player' and provider = '${PROVIDER}' and external_id = ${c})`;
const EVENTS_REPLACE = [
  `delete from ref.fixture_events where fixture_id = ${FIXTURE_ID}`,
  `insert into ref.fixture_events(fixture_id, seq, minute, extra_minute, club_id, type, detail, player_id, player_name, assist_id, assist_name)
   select ${FIXTURE_ID}, x.seq, x.minute, x.extra_minute, ${CLUB('x.tid')}, x.type, x.detail, ${PLAYER('x.pid')}, x.pname, ${PLAYER('x.aid')}, x.aname
   from jsonb_to_recordset($2::jsonb) as x(seq int, minute int, extra_minute int, tid text, type text, detail text, pid text, pname text, aid text, aname text) where ${FIXTURE_ID} is not null`,
];
const LINEUPS_REPLACE = [
  `delete from ref.fixture_players where fixture_id = ${FIXTURE_ID}`,
  `delete from ref.fixture_lineups where fixture_id = ${FIXTURE_ID}`,
  `insert into ref.fixture_lineups(fixture_id, club_id, formation, coach)
   select ${FIXTURE_ID}, ${CLUB('x.tid')}, x.formation, x.coach from jsonb_to_recordset($2::jsonb) as x(tid text, formation text, coach text) where ${FIXTURE_ID} is not null and ${CLUB('x.tid')} is not null`,
  `insert into ref.fixture_players(fixture_id, club_id, player_name, player_id, shirt, position, starter, on_min, off_min)
   select distinct on (${CLUB('x.tid')}, x.name) ${FIXTURE_ID}, ${CLUB('x.tid')}, x.name, ${PLAYER('x.pid')}, x.shirt, x.position, x.starter, x.on_min, x.off_min
   from jsonb_to_recordset($2::jsonb) as x(tid text, name text, pid text, shirt int, position text, starter boolean, on_min int, off_min int) where ${FIXTURE_ID} is not null and ${CLUB('x.tid')} is not null`,
  `update ref.fixtures set lineups_at = now() where id = ${FIXTURE_ID}`,
];
export const SQL = { CLUBS_ENSURE, FIXTURES_UPSERT, STANDINGS_UPSERT, INJURIES_UPSERT };

const log = (ctx, action, params, calls, rows) => ctx.fsql('insert into ref.load_log(source, action, params, api_calls, rows_written) values ($1, $2, $3::jsonb, $4::int, $5::int)', [PROVIDER, action, JSON.stringify(params), calls, rows]);
const clubsIn = (rows) => rows.flatMap((r) => [{ tid: r.htid ?? r.tid, name: r.hname ?? r.name, logo: r.hlogo ?? r.logo }, ...(r.atid ? [{ tid: r.atid, name: r.aname, logo: r.alogo }] : [])]).filter((c) => c.tid);

async function check(league) { if (!ALL_LEAGUES[league]) throw new Error('Unknown league'); }
async function guard(ctx) { if ((await ctx.usage()) >= ctx.limit) throw new Error('Match loader paused: daily API limit reached'); }

/** Every fixture and result of one league-season (1 API call). */
export async function stepFixtures(ctx, league, season = currentSeason()) {
  await check(league); await guard(ctx);
  const rows = ((await ctx.api(`/fixtures?league=${league}&season=${season}&timezone=UTC`)) || []).map(mapFixture);
  let added = '0', res = [{ inserted: '0', updated: '0' }];
  if (rows.length) {
    added = (await ctx.fsql(CLUBS_ENSURE, [JSON.stringify(clubsIn(rows))]))[0].added;
    res = await ctx.fsql(FIXTURES_UPSERT, [JSON.stringify(rows), String(league), String(season)]);
  }
  await log(ctx, 'fixtures', { league, season }, 1, rows.length);
  return { league, season, fixtures: rows.length, inserted: Number(res[0].inserted), updated: Number(res[0].updated), newClubs: Number(added) };
}

/** The league table (1 API call). Cups with no table simply return nothing. */
export async function stepStandings(ctx, league, season = currentSeason()) {
  await check(league); await guard(ctx);
  const rows = mapStandings(await ctx.api(`/standings?league=${league}&season=${season}`));
  if (rows.length) {
    await ctx.fsql(CLUBS_ENSURE, [JSON.stringify(rows.map((r) => ({ tid: r.tid, name: r.name, logo: r.logo })))]);
    await ctx.fsql(STANDINGS_UPSERT, [JSON.stringify(rows), String(league), String(season)]);
  }
  await log(ctx, 'standings', { league, season }, 1, rows.length);
  return { league, season, rows: rows.length };
}

/** Injuries and suspensions for a league-season (1 API call, shown only where API-Football has them). Old entries are dropped. */
export async function stepInjuries(ctx, league, season = currentSeason()) {
  await check(league); await guard(ctx);
  const rows = ((await ctx.api(`/injuries?league=${league}&season=${season}`)) || []).map(mapInjury);
  const start = (await ctx.fsql('select now()::text as t'))[0].t;
  if (rows.length) {
    await ctx.fsql(CLUBS_ENSURE, [JSON.stringify(rows.map((r) => ({ tid: r.tid, name: r.name, logo: r.logo })))]);
    await ctx.fsql(INJURIES_UPSERT, [JSON.stringify(rows), String(league), String(season)]);
    // anything not in this answer is no longer injured
    await ctx.fsql(`delete from ref.injuries where competition_season_id = ${CS.replace('$2', '$1').replace('$3', '$2')} and updated_at < $3::timestamptz`, [String(league), String(season), start]);
  }
  await log(ctx, 'injuries', { league, season }, 1, rows.length);
  return { league, season, injuries: rows.length };
}

async function writeDetail(ctx, f, { lineups = true } = {}) {
  const fid = String(f.fixture.id);
  const d = mapDetail(f);
  await ctx.fsql(`update ref.fixtures set status = $2, status_short = $3, minute = $4::int, home_goals = $5::int, away_goals = $6::int, events_at = now(), updated_at = now()
    where id = ${FIXTURE_ID}`, [fid, statusOf(f.fixture.status?.short), f.fixture.status?.short || null, int(f.fixture.status?.elapsed), int(f.goals?.home), int(f.goals?.away)]);
  if (d.events.length || f.events) { for (const q of EVENTS_REPLACE) await ctx.fsql(q, q.includes('$2') ? [fid, JSON.stringify(d.events)] : [fid]); }
  if (lineups && d.lineups.length) {
    const [delPlayers, delLineups, insLineups, insPlayers, mark] = LINEUPS_REPLACE;
    await ctx.fsql(delPlayers, [fid]); await ctx.fsql(delLineups, [fid]);
    await ctx.fsql(insLineups, [fid, JSON.stringify(d.lineups)]); await ctx.fsql(insPlayers, [fid, JSON.stringify(d.players)]); await ctx.fsql(mark, [fid]);
  }
  return { fixture: fid, events: d.events.length, lineups: d.lineups.length, players: d.players.length };
}

/** Full detail (score, events, line-ups) of up to 20 games in ONE call. Used for games that have just finished, and for line-up checks. */
export async function stepDetail(ctx, ids) {
  await guard(ctx);
  const list = (ids || []).slice(0, 20).map(String).filter((s) => /^\d+$/.test(s));
  if (!list.length) return { games: 0 };
  const resp = (await ctx.api(`/fixtures?ids=${list.join('-')}`)) || [];
  const out = [];
  for (const f of resp) out.push(await writeDetail(ctx, f));
  await log(ctx, 'detail', { ids: list }, 1, out.length);
  return { games: out.length, detail: out };
}

/** ONE call for every game in play worldwide: update scores/minutes of the games we hold and replace their events. Returns the provider ids it saw. */
export async function stepLive(ctx) {
  await guard(ctx);
  const resp = ((await ctx.api('/fixtures?live=all')) || []).filter((f) => ALL_LEAGUES[f.league?.id]);
  const seen = [];
  for (const f of resp) {
    const w = await writeDetail(ctx, f, { lineups: false });
    seen.push(String(f.fixture.id));
    void w;
  }
  return { live: seen.length, seen };
}

/** Games that should be looked at now: in progress, or about to start, or just finished without detail. The live loop only wakes the API when this is non-empty. */
export async function stepWindow(ctx) {
  const r = await ctx.fsql(`select
    (select count(*) from ref.fixtures where status in ('scheduled','live','other') and kickoff between now() - interval '3 hours 30 minutes' and now() + interval '75 minutes')::text as active,
    (select coalesce(string_agg(e.external_id, ',' order by f.kickoff), '') from ref.fixtures f join ref.external_ids e on e.entity = 'fixture' and e.entity_id = f.id and e.provider = '${PROVIDER}'
       where f.status = 'live' and f.updated_at < now() - interval '3 minutes') as stale,
    (select coalesce(string_agg(e.external_id, ',' order by f.kickoff), '') from ref.fixtures f join ref.external_ids e on e.entity = 'fixture' and e.entity_id = f.id and e.provider = '${PROVIDER}'
       where f.lineups_at is null and f.status = 'scheduled' and f.kickoff between now() and now() + interval '75 minutes') as need_lineups,
    (select coalesce(string_agg(e.external_id, ',' order by f.kickoff), '') from ref.fixtures f join ref.external_ids e on e.entity = 'fixture' and e.entity_id = f.id and e.provider = '${PROVIDER}'
       where f.status = 'finished' and f.events_at is null and f.kickoff > now() - interval '2 days') as need_final`);
  const split = (s) => (s ? s.split(',') : []);
  return { active: Number(r[0].active), stale: split(r[0].stale), needLineups: split(r[0].need_lineups), needFinal: split(r[0].need_final) };
}

/** Leagues that have a game in the next 3 days or the last 6 hours: re-read their fixture list so moved kick-offs (TV picks, Monday nights) are caught. */
export async function upcomingLeagues(ctx) {
  const rows = await ctx.fsql(`select distinct ce.external_id as league, cs.season::text as season from ref.fixtures f
    join ref.competition_seasons cs on cs.id = f.competition_season_id join ref.external_ids ce on ce.entity = 'competition' and ce.entity_id = cs.competition_id and ce.provider = '${PROVIDER}'
    where f.kickoff between now() - interval '6 hours' and now() + interval '3 days' and f.status in ('scheduled','live','postponed','other')`);
  return rows.map((r) => ({ league: Number(r.league), season: Number(r.season) })).filter((r) => ALL_LEAGUES[r.league]);
}
