// Cloudflare Pages Function: POST /api/football
// Every bit of football data comes from the shared football-data database (FOOTBALL_DATABASE_URL, loaded by the football-data repo).
// This app never calls a football data provider itself, so there is nothing here to over-use or to disagree with the other apps.
//
// Secrets (Cloudflare Pages > Settings > Variables and Secrets): DATABASE_URL (this app's own database), FOOTBALL_DATABASE_URL (shared football-data DB)
// Plain variable (wrangler.toml): NEON_JWKS_URL
import { verifyJwt } from '../_lib/jwt.js';
import { makeSql } from '../_lib/neon.js';
import { stamp } from '../_lib/normalize.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const photoOf = (id) => `https://media.api-sports.io/football/players/${id}.png`; // image host only, not an API call

export async function onRequestPost({ request, env }) {
  try {
    if (!env.DATABASE_URL || !env.FOOTBALL_DATABASE_URL || !env.NEON_JWKS_URL) return json({ error: 'Server is not configured yet (missing secrets)' }, 503);
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    let claims; try { claims = await verifyJwt(token, env.NEON_JWKS_URL); } catch { return json({ error: 'Please sign in again' }, 401); }
    const isAdmin = String(env.ADMIN_USER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean).includes(claims.sub); // the owner only: set in wrangler.toml

    const sql = makeSql(env.DATABASE_URL); // this app's own database
    const fd = makeSql(env.FOOTBALL_DATABASE_URL); // shared football-data (read only use)
    const body = await request.json().catch(() => ({}));

    /** A team's current squad from football-data. Throws if the club isn't loaded there. */
    async function squadFor(teamId) {
      const rows = await fd(`select pe.external_id as pid, coalesce(p.known_as, p.full_name) as name, se.shirt_number::text as number, se.position, p.photo_url, count(se.shirt_number) over ()::int as numbered
        from ref.external_ids ce join ref.squad_entries se on se.club_id = ce.entity_id and se.season = (select max(season) from ref.squad_entries where club_id = ce.entity_id)
        join ref.players p on p.id = se.player_id join ref.external_ids pe on pe.entity = 'player' and pe.entity_id = p.id and pe.provider = 'api-football'
        where ce.entity = 'club' and ce.provider = 'api-football' and ce.external_id = $1`, [String(teamId)]);
      // The season's squad rows include players since sold or loaned out. Once the current squad has shirt numbers, anyone without one has left.
      const current = rows.length && rows[0].numbered >= 15 ? rows.filter((r) => r.number != null) : rows;
      if (current.length < 11) throw new Error("That team's squad isn't in the football data yet");
      return current.map((r) => ({ id: Number(r.pid), name: r.name, number: r.number == null ? null : Number(r.number), photo: r.photo_url || photoOf(r.pid), role: ['GK', 'DEF', 'MID', 'ATT'].includes(r.position) ? r.position : 'MID' }));
    }

    /** Full state of one match (score, minute, events, line-ups) in the compact shape the app uses; null if football-data doesn't have it. */
    async function matchState(id) {
      const row = (await fd('select state::text as state from ref.v_fixture_state where fixture_id = $1', [String(id)]))[0];
      return row ? JSON.parse(row.state) : null;
    }

    const { action } = body;

    if (action === 'fixtures') {
      const date = String(body.date || '').match(/^\d{4}-\d{2}-\d{2}$/)?.[0];
      if (!date) return json({ error: 'Bad date' }, 400);
      const rows = await fd("select state::text as state from ref.v_fixture_state where (kickoff at time zone 'Europe/London')::date = $1::date order by kickoff, fixture_id", [date]);
      const fixtures = rows.map((r) => { const s = JSON.parse(r.state); return { id: s.id, kickoff: s.kickoff, status: s.status, league: s.league, teams: s.teams, goals: s.goals, cards: (s.events || []).some((e) => e.type === 'Card') }; });
      return json({ fixtures, fetchedAt: new Date().toISOString() });
    }

    if (action === 'search') { // find a team or league by name for favourites
      const kind = body.kind === 'league' ? 'league' : 'team';
      const q = String(body.q || '').replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (q.length < 3) return json({ results: [] });
      const rows = kind === 'league'
        ? await fd(`select e.external_id as id, c.name, null as logo, coalesce(n.name, '') as country from ref.competitions c join ref.external_ids e on e.entity = 'competition' and e.provider = 'api-football' and e.entity_id = c.id
            left join ref.nations n on n.code = c.nation_code where c.name ilike $1 order by length(c.name), c.name limit 15`, ['%' + q + '%'])
        : await fd(`select e.external_id as id, c.name, c.logo_url as logo, coalesce(n.name, '') as country from ref.clubs c join ref.external_ids e on e.entity = 'club' and e.provider = 'api-football' and e.entity_id = c.id
            left join ref.nations n on n.code = c.nation_code where c.name ilike $1 order by length(c.name), c.name limit 15`, ['%' + q + '%']);
      return json({ results: rows.map((r) => ({ id: Number(r.id), name: r.name, logo: r.logo, country: r.country })) });
    }

    if (action === 'pool') {
      // Player pool for the draw: confirmed lineups if announced, otherwise the two squads.
      const id = Number(body.fixtureId), home = Number(body.homeId), away = Number(body.awayId);
      if (!id || !home || !away) return json({ error: 'Missing ids' }, 400);
      let lineups = null, fetchedAt = null; // body.squadOnly: deal from the full squads even if line-ups are out
      if (!body.squadOnly) {
        const st = await matchState(id);
        if (st?.lineups?.home && st?.lineups?.away) { lineups = st.lineups; fetchedAt = new Date().toISOString(); }
      }
      let players, source;
      if (lineups) {
        source = 'lineups';
        players = ['home', 'away'].flatMap((side) => lineups[side].players.filter((p) => p.id).map((p) => ({ ...p, side, teamId: side === 'home' ? home : away })));
      } else {
        source = 'squads';
        players = [];
        for (const [side, teamId] of [['home', home], ['away', away]]) (await squadFor(teamId)).forEach((p) => players.push({ ...p, bench: null, side, teamId }));
      }
      // Leave out players listed as missing this fixture through injury/suspension ("Missing Fixture"; "Questionable" players stay in).
      // Line-ups already exclude them. Best effort: if the look-up fails we simply don't filter.
      let excluded = [], injuriesError = null;
      if (source === 'squads') {
        try {
          const inj = await fd(`select pe.external_id as pid, i.reason from ref.injuries i join ref.external_ids fe on fe.entity = 'fixture' and fe.provider = 'api-football' and fe.entity_id = i.fixture_id
            join ref.external_ids pe on pe.entity = 'player' and pe.provider = 'api-football' and pe.entity_id = i.player_id where fe.external_id = $1 and i.kind = 'Missing Fixture'`, [String(id)]);
          const out = new Map(inj.map((i) => [Number(i.pid), i.reason || 'Injured']));
          excluded = players.filter((p) => out.has(p.id)).map((p) => ({ id: p.id, name: p.name, reason: out.get(p.id) }));
          players = players.filter((p) => !out.has(p.id));
        } catch (e) { injuriesError = String(e.message || e).slice(0, 120); /* keep everyone */ }
      }
      players.forEach((p) => { p.photo = p.photo || photoOf(p.id); });
      return json({ source, players, excluded, injuriesError, fetchedAt });
    }

    if (action === 'state') {
      const id = Number(body.fixtureId);
      if (!id) return json({ error: 'Missing fixtureId' }, 400);
      const ex = (await sql('select state::text as state from fixture_state where fixture_id = $1', [id]))[0];
      const prev = ex ? JSON.parse(ex.state) : null;
      const fresh = await matchState(id);
      if (!fresh) { if (prev) return json({ state: prev, fetchedAt: null, via: 'saved' }); return json({ error: 'That match is not in the football data yet' }, 404); }
      const st = stamp(prev, fresh);
      await sql('insert into fixture_state(fixture_id, state, updated_at) values ($1, $2::jsonb, now()) on conflict (fixture_id) do update set state = excluded.state, updated_at = now()', [id, JSON.stringify(st)]);
      return json({ state: st, fetchedAt: new Date().toISOString(), via: 'football-data' });
    }

    if (action === 'whoami') return json({ admin: isAdmin });

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: e.message || 'Server error' }, 500);
  }
}

export const onRequest = () => json({ error: 'POST only' }, 405);
