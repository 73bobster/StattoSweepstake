import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/football.js';

// --- make an Ed25519 signed token + JWKS, like Neon Auth issues
const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'EdDSA' };
const b64u = (b) => Buffer.from(b).toString('base64url');
async function token(claims) {
  const h = b64u(JSON.stringify({ alg: 'EdDSA', kid: 'k1' })), p = b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}

const calls = [];
// fake football-data database: the view rows, injuries and squads the function asks for
const mkState = (id, short, extra = {}) => ({ id, kickoff: '2026-11-21T15:00:00+00:00', status: { short, long: short, elapsed: 30 }, league: { id: 179, name: 'Premiership', country: 'Scotland', logo: null, round: 'R1' },
  teams: { home: { id: 10, name: 'A', logo: 'a' }, away: { id: 11, name: 'B', logo: 'b' } }, goals: { home: 1, away: 0 },
  events: [{ x: 10, e: null, team: 10, pid: 5, pname: 'X', aid: null, aname: null, type: 'Goal', detail: 'Normal Goal' }], ...extra });
const states = { 1: mkState(1, '1H'), 2: mkState(2, 'NS', { lineups: { home: { formation: '4-4-2', coach: 'c', startXI: [101], subs: [], players: [{ id: 101, name: 'L1', number: 1, role: 'GK', bench: false }] }, away: { formation: '4-4-2', coach: 'd', startXI: [201], subs: [], players: [{ id: 201, name: 'L2', number: 2, role: 'DEF', bench: false }] } } }) };
const squad = (base) => Array.from({ length: 16 }, (_, i) => ({ pid: String(base + i), name: 'P' + (base + i), number: String(i + 1), position: i === 0 ? 'GK' : 'MID', photo_url: null, numbered: 16 }));
let injuries = [{ pid: '1001', reason: 'Knee' }], fdFail = false;
const fdCalls = [];
globalThis.fetch = async (url, init) => {
  url = String(url);
  const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (url.includes('jwks')) return ok({ keys: [jwk] });
  if (url.endsWith('/sql') && url.includes('ep-fd-')) {
    const { query, params } = JSON.parse(init.body);
    fdCalls.push(query.slice(0, 50));
    if (fdFail) return new Response('nope', { status: 500 });
    if (query.includes('from ref.v_fixture_state') && query.includes('Europe/London')) return ok({ rows: Object.values(states).map((s) => ({ state: JSON.stringify(s) })) });
    if (query.includes('from ref.v_fixture_state')) return ok({ rows: states[params[0]] ? [{ state: JSON.stringify(states[params[0]]) }] : [] });
    if (query.includes('ref.injuries')) return ok({ rows: injuries });
    if (query.includes('ref.squad_entries')) return ok({ rows: squad(params[0] === '10' ? 1001 : 2001) });
    if (query.includes('ref.clubs')) return ok({ rows: [{ id: '10', name: 'Rangers', logo: 'l', country: 'Scotland' }] });
    if (query.includes('ref.competitions')) return ok({ rows: [{ id: '179', name: 'Scottish Premiership', logo: null, country: 'Scotland' }] });
    throw new Error('unexpected football-data query ' + query);
  }
  if (url.endsWith('/sql')) { // this app's own database
    const { query } = JSON.parse(init.body);
    calls.push(query.slice(0, 40));
    return ok({ rows: [] });
  }
  throw new Error('unexpected fetch ' + url); // no football data provider is ever called from here
};

const env = { DATABASE_URL: 'postgresql://u:p@ep-x-pooler.c-2.eu-west-2.aws.neon.tech/neondb', FOOTBALL_DATABASE_URL: 'postgresql://u:p@ep-fd-pooler.c-2.eu-west-2.aws.neon.tech/neondb', NEON_JWKS_URL: 'https://x/jwks.json' };
const req = (body, tok) => new Request('https://x/api/football', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const good = await token({ sub: 'user1', exp: Math.floor(Date.now() / 1000) + 600 });
const post = async (b, e = env) => { const r = await onRequestPost({ request: req(b, good), env: e }); return [r.status, await r.json()]; };

let r = await onRequestPost({ request: req({ action: 'fixtures', date: '2026-11-21' }, 'garbage'), env });
assert.equal(r.status, 401);
r = await onRequestPost({ request: req({ action: 'fixtures', date: '2026-11-21' }, await token({ sub: 'u', exp: 1 })), env });
assert.equal(r.status, 401, 'expired token rejected');
assert.equal((await post({ action: 'fixtures', date: '2026-11-21' }, { ...env, FOOTBALL_DATABASE_URL: '' }))[0], 503);
assert.equal((await post({ action: 'fixtures', date: 'nope' }))[0], 400);

let [status, j] = await post({ action: 'fixtures', date: '2026-11-21' });
assert.equal(status, 200); assert.deepEqual(j.fixtures.map((f) => [f.id, f.teams.home.name, f.league.name, f.status.short]), [[1, 'A', 'Premiership', '1H'], [2, 'A', 'Premiership', 'NS']]); assert.equal(j.fixtures[0].events, undefined);

[status, j] = await post({ action: 'search', kind: 'team', q: 'rang' }); assert.deepEqual(j.results, [{ id: 10, name: 'Rangers', logo: 'l', country: 'Scotland' }]);
[status, j] = await post({ action: 'search', kind: 'league', q: 'scottish' }); assert.equal(j.results[0].id, 179);
[status, j] = await post({ action: 'search', kind: 'team', q: 'ra' }); assert.deepEqual(j.results, []);

// pool: no line-ups yet -> both squads, minus the player listed as missing
[status, j] = await post({ action: 'pool', fixtureId: 1, homeId: 10, awayId: 11 });
assert.equal(j.source, 'squads'); assert.equal(j.players.length, 31); assert.deepEqual(j.excluded, [{ id: 1001, name: 'P1001', reason: 'Knee' }]); assert.equal(j.players[0].role, 'MID'); assert.ok(j.players.every((p) => p.photo));
// pool: line-ups announced -> the line-ups; squadOnly still deals from the squads
[status, j] = await post({ action: 'pool', fixtureId: 2, homeId: 10, awayId: 11 }); assert.equal(j.source, 'lineups'); assert.deepEqual(j.players.map((p) => [p.id, p.side, p.teamId]), [[101, 'home', 10], [201, 'away', 11]]);
[status, j] = await post({ action: 'pool', fixtureId: 2, homeId: 10, awayId: 11, squadOnly: true }); assert.equal(j.source, 'squads');
injuries = []; // injuries unavailable never blocks the draw
[status, j] = await post({ action: 'pool', fixtureId: 1, homeId: 10, awayId: 11 }); assert.equal(j.players.length, 32);

// state: straight from football-data, events stamped, saved for the draw/scoring
[status, j] = await post({ action: 'state', fixtureId: 1 });
assert.equal(j.via, 'football-data'); assert.equal(j.state.status.short, '1H'); assert.equal(j.state.events[0].detail, 'Normal Goal'); assert.ok(j.state.events[0].at);
assert.ok(calls.some((c) => c.startsWith('insert into fixture_state')));
[status, j] = await post({ action: 'state', fixtureId: 99 }); assert.equal(status, 404);
assert.equal((await post({ action: 'state' }))[0], 400);
fdFail = true; // football-data down: an error, never a call to a provider
assert.equal((await post({ action: 'state', fixtureId: 1 }))[0], 500);
fdFail = false;
[status, j] = await post({ action: 'whoami' }); assert.equal(j.admin, false);
assert.equal((await post({ action: 'apiStatus' }))[0], 400); assert.equal((await post({ action: 'nope' }))[0], 400);
console.log('function tests passed;', fdCalls.length, 'football-data queries');
