// Runs the real match-data SQL against an in-process Postgres (PGlite) using the real schema files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import * as fd from '../functions/_lib/footballdata.js';
import * as fm from '../functions/_lib/footballmatches.js';

const db = new PGlite();
for (const f of ['001_schema.sql', '002_matches.sql']) await db.exec(readFileSync(new URL(`../db/football-data/${f}`, import.meta.url), 'utf8'));
const fsql = async (q, p = []) => (await db.query(q, p)).rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null ? null : String(v)])));

const iso = (mins) => new Date(Date.now() + mins * 60000).toISOString().replace(/\.\d+Z$/, '+00:00');
const team = (id, name) => ({ id, name, logo: `https://logo/${id}.png` });
const fx = (id, home, away, mins, short = 'NS', hg = null, ag = null, extra = {}) => ({
  fixture: { id, date: iso(mins), status: { short, elapsed: short === 'NS' ? null : 55 }, venue: { name: 'Ground' }, referee: 'A Ref' }, league: { id: 39, round: 'Regular Season - 18' },
  teams: { home: home, away: away }, goals: { home: hg, away: ag }, score: { halftime: { home: 0, away: 0 } }, ...extra });
const ARS = team(42, 'Arsenal'), CHE = team(49, 'Chelsea'), WRX = team(1000, 'Wrexham');

let calls = 0; const paths = [];
const evs = [
  { time: { elapsed: 12 }, team: { id: 42 }, player: { id: 7, name: 'B. Saka' }, assist: { id: 8, name: 'M. Odegaard' }, type: 'Goal', detail: 'Normal Goal' },
  { time: { elapsed: 30 }, team: { id: 49 }, player: { id: 9, name: 'C. Palmer' }, assist: { id: null, name: null }, type: 'Goal', detail: 'Penalty' },
  { time: { elapsed: 50 }, team: { id: 49 }, player: { id: 10, name: 'R. James' }, assist: {}, type: 'Card', detail: 'Yellow Card' },
  { time: { elapsed: 60 }, team: { id: 42 }, player: { id: 8, name: 'M. Odegaard' }, assist: { id: 11, name: 'K. Havertz' }, type: 'subst', detail: 'Substitution 1' },
];
const lineups = [
  { team: { id: 42 }, coach: { name: 'M. Arteta' }, formation: '4-3-3', startXI: [{ player: { id: 7, name: 'B. Saka', number: 7, pos: 'F' } }, { player: { id: 8, name: 'M. Odegaard', number: 8, pos: 'M' } }], substitutes: [{ player: { id: 11, name: 'K. Havertz', number: 29, pos: 'F' } }] },
  { team: { id: 49 }, coach: { name: 'E. Maresca' }, formation: '4-2-3-1', startXI: [{ player: { id: 9, name: 'C. Palmer', number: 20, pos: 'M' } }], substitutes: [] },
];
const fake = {
  '/leagues?id=39': [{ league: { id: 39, name: 'Premier League' }, country: { name: 'England', code: 'GB-ENG' }, seasons: [{ year: 2026, start: '2026-08-01', end: '2027-05-30', current: true }] }],
  '/leagues?id=41': [{ league: { id: 41, name: 'League Two' }, country: { name: 'England', code: 'GB-ENG' }, seasons: [] }], // wrong id for League One -> must be refused
  '/leagues?id=45': [{ league: { id: 45, name: 'FA Cup' }, country: { name: 'England', code: 'GB-ENG' }, seasons: [{ year: 2026, start: '2026-08-01', end: '2027-05-30', current: true }] }],
  '/fixtures?league=39&season=2026&timezone=UTC': [fx(1, ARS, CHE, -2000, 'FT', 2, 1), fx(2, CHE, ARS, 1500), fx(3, ARS, WRX, 20 * 60)],
  '/standings?league=39&season=2026': [{ league: { standings: [[{ rank: 1, team: ARS, points: 40, goalsDiff: 20, form: 'WWWDL', description: 'Champions League', all: { played: 18, win: 12, draw: 4, lose: 2, goals: { for: 35, against: 15 } } }, { rank: 2, team: CHE, points: 35, goalsDiff: 10, form: 'WLWDW', all: { played: 18, win: 10, draw: 5, lose: 3, goals: { for: 30, against: 20 } } }]] } }],
  '/injuries?league=39&season=2026': [{ team: ARS, player: { id: 7, name: 'B. Saka', type: 'Missing Fixture', reason: 'Knock' }, fixture: { id: 2 } }, { team: CHE, player: { id: 99, name: 'Someone New', type: 'Questionable', reason: 'Illness' }, fixture: { id: 2 } }],
  '/fixtures?live=all': [{ ...fx(2, CHE, ARS, -60, '2H', 1, 1), events: evs, league: { id: 39, round: 'Regular Season - 19' } }, { ...fx(500, team(1, 'X'), team(2, 'Y'), -60, '1H', 0, 0), league: { id: 9999 } }],
  '/fixtures?ids=1': [{ ...fx(1, ARS, CHE, -2000, 'FT', 2, 1), events: evs, lineups }],
};
const ctx = { fsql, limit: 7500, usage: async () => calls, api: async (p) => { calls++; paths.push(p); if (!(p in fake)) throw new Error('unexpected ' + p); return fake[p]; } };

// pure mappers
assert.deepEqual(['FT', 'NS', '2H', 'PST', 'CANC', 'XX'].map(fm.statusOf), ['finished', 'scheduled', 'live', 'postponed', 'cancelled', 'other']);
assert.equal(fm.currentSeason(new Date('2026-12-13T00:00:00Z')), 2026); assert.equal(fm.currentSeason(new Date('2027-03-01T00:00:00Z')), 2026); assert.equal(fm.currentSeason(new Date('2027-07-01T00:00:00Z')), 2027);
const det = fm.mapDetail({ ...fx(1, ARS, CHE, 0), events: evs, lineups });
assert.deepEqual(det.events.map((e) => [e.minute, e.type]), [[12, 'goal'], [30, 'penalty'], [50, 'yellow'], [60, 'sub']]);
assert.equal(det.players.find((p) => p.name === 'M. Odegaard').off_min, 60); assert.equal(det.players.find((p) => p.name === 'K. Havertz').on_min, 60);

// setup: a wrong league id is refused, right ones load
await assert.rejects(fd.stepLeague(ctx, 41), /not what was expected/);
await fd.stepLeague(ctx, 39); await fd.stepLeague(ctx, 45);
assert.equal((await fsql("select kind from ref.competitions where name = 'FA Cup'"))[0].kind, 'cup');
await fd.stepTeams(ctx, 39, 2026).catch(() => {}); // not faked here: clubs come from fixtures

// fixtures: clubs are created from the fixture list (Wrexham is new), idempotent on re-run
let r = await fm.stepFixtures(ctx, 39, 2026);
assert.deepEqual([r.fixtures, r.inserted, r.updated, r.newClubs], [3, 3, 0, 3]);
assert.equal((await fsql("select logo_url from ref.clubs c join ref.external_ids e on e.entity_id = c.id and e.entity = 'club' where e.external_id = '1000'"))[0].logo_url, 'https://logo/1000.png');
r = await fm.stepFixtures(ctx, 39, 2026);
assert.deepEqual([r.inserted, r.updated, r.newClubs], [0, 3, 0]);
assert.equal((await fsql('select count(*) as n from ref.fixtures'))[0].n, '3');
assert.equal((await fsql("select count(*) as n from ref.external_ids where entity = 'fixture'"))[0].n, '3');

// standings and injuries (injuries not in the new answer are dropped)
await fm.stepStandings(ctx, 39, 2026);
assert.equal((await fsql('select rank, points, form from ref.standings order by rank'))[0].points, '40');
await fm.stepInjuries(ctx, 39, 2026);
assert.equal((await fsql('select count(*) as n from ref.injuries'))[0].n, '2');
fake['/injuries?league=39&season=2026'] = [fake['/injuries?league=39&season=2026'][0]];
await fm.stepInjuries(ctx, 39, 2026);
assert.deepEqual((await fsql('select player_name, kind from ref.injuries')).map((x) => x.player_name), ['B. Saka']);

// live: one call, only competitions we cover, scores and events written
let w = await fm.stepWindow(ctx);
assert.equal(w.active, 0); // nothing kicks off in the next 75 min and nothing started in the last 3.5 h
await fsql("update ref.fixtures set kickoff = now() - interval '60 minutes' where id = (select entity_id from ref.external_ids where entity = 'fixture' and external_id = '2')");
w = await fm.stepWindow(ctx);
assert.equal(w.active, 1);
const live = await fm.stepLive(ctx);
assert.deepEqual(live, { live: 1, seen: ['2'] });
let f2 = (await fsql("select status, minute, home_goals, away_goals from ref.fixtures f join ref.external_ids e on e.entity_id = f.id and e.entity = 'fixture' where e.external_id = '2'"))[0];
assert.deepEqual(f2, { status: 'live', minute: '55', home_goals: '1', away_goals: '1' });
assert.equal((await fsql('select count(*) as n from ref.fixture_events'))[0].n, '4');
await fm.stepLive(ctx); // replaces, never duplicates
assert.equal((await fsql('select count(*) as n from ref.fixture_events'))[0].n, '4');
assert.equal((await fsql("select type from ref.fixture_events order by seq"))[1].type, 'penalty');

// detail of a finished game: events + line-ups + sub minutes, once; then it is no longer 'needs final'
assert.deepEqual((await fm.stepWindow(ctx)).needFinal, ['1']);
const d = await fm.stepDetail(ctx, ['1']);
assert.equal(d.games, 1);
assert.deepEqual((await fsql("select formation, coach from ref.fixture_lineups l join ref.clubs c on c.id = l.club_id where c.name = 'Arsenal'"))[0], { formation: '4-3-3', coach: 'M. Arteta' });
assert.deepEqual((await fsql("select starter, off_min, on_min from ref.fixture_players where player_name = 'M. Odegaard'"))[0], { starter: 'true', off_min: '60', on_min: null });
assert.deepEqual((await fsql("select starter, on_min from ref.fixture_players where player_name = 'K. Havertz'"))[0], { starter: 'false', on_min: '60' });
await fm.stepDetail(ctx, ['1']);
assert.equal((await fsql('select count(*) as n from ref.fixture_players'))[0].n, '4');
assert.deepEqual((await fm.stepWindow(ctx)).needFinal, []);

await fsql("update ref.fixtures set status = 'finished', events_at = now() where status = 'live'"); // the live game ends
// line-ups wanted in the 75 minutes before kick-off, only if not already stored
await fsql("update ref.fixtures set kickoff = now() + interval '30 minutes', status = 'scheduled', lineups_at = null where id = (select entity_id from ref.external_ids where entity = 'fixture' and external_id = '3')");
w = await fm.stepWindow(ctx);
assert.deepEqual(w.needLineups, ['3']); assert.equal(w.active, 1);

// a moved kick-off (a Monday-night TV pick) is caught by re-reading the league's fixture list
fake['/fixtures?league=39&season=2026&timezone=UTC'] = [fx(3, ARS, WRX, 24 * 60 + 20 * 60 - 14 * 60)];
await fm.stepFixtures(ctx, 39, 2026);
w = await fm.stepWindow(ctx);
assert.equal(w.active, 0);
assert.deepEqual(await fm.upcomingLeagues(ctx), [{ league: 39, season: 2026 }]);

// the daily limit stops the loader
await assert.rejects(fm.stepFixtures({ ...ctx, usage: async () => 7500 }, 39, 2026), /daily API limit/);
console.log('matches.test: ok');
