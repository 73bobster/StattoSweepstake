// Shared API-Football client for the home-PC tools (home IP: API-Football blocks shared cloud IPs). Paced, retries "slow down", counts calls.
import { makeSql } from '../functions/_lib/neon.js';

const ENT = { '&apos;': "'", '&#39;': "'", '&#x27;': "'", '&quot;': '"', '&amp;': '&' };
const unesc = (v) => typeof v === 'string' ? v.replace(/&(apos|#39|#x27|quot|amp);/g, (m) => ENT[m]) : Array.isArray(v) ? v.map(unesc) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unesc(x)])) : v;
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const stamp = () => new Date().toLocaleTimeString('en-GB');

export async function makeCtx() {
  const key = process.env.API_FOOTBALL_KEY, dbUrl = process.env.FOOTBALL_DATABASE_URL;
  if (!key || !dbUrl) { console.error('Set API_FOOTBALL_KEY and FOOTBALL_DATABASE_URL first.'); process.exit(1); }
  const limit = Number(process.env.API_DAILY_LIMIT) || 7500;
  const fsql = makeSql(dbUrl);
  // calls already used today (UTC) by any loader run, from the load log, plus this process's own
  const today = async () => Number((await fsql("select coalesce(sum(api_calls), 0)::text as n from ref.load_log where at >= date_trunc('day', now())"))[0].n);
  let base = await today(), baseAt = Date.now(), calls = 0, lastCall = 0;
  const request = async (path) => {
    for (let attempt = 0; ; attempt++) {
      const gap = Date.now() - lastCall; if (gap < 250) await wait(250 - gap);
      lastCall = Date.now(); calls++;
      const r = await fetch('https://v3.football.api-sports.io' + path, { headers: { 'x-apisports-key': key } });
      const j = await r.json().catch(() => ({}));
      const errs = j.errors && (Array.isArray(j.errors) ? j.errors : Object.values(j.errors));
      if (errs && errs.length) {
        const m = String(errs[0]);
        if (/too many requests|rate ?limit|per minute/i.test(m) && attempt < 8) { console.log(`  API says slow down - waiting 30s (attempt ${attempt + 1})`); await wait(30000); continue; }
        throw new Error(m);
      }
      return { response: unesc(j.response), paging: j.paging };
    }
  };
  return {
    fsql, limit, request,
    // the shared budget: today's logged calls (live-loop calls are logged in batches, so they are counted by the process counter too)
    usage: async () => { if (Date.now() - baseAt > 600000) { base = await today(); baseAt = Date.now(); calls = 0; } return base + calls; },
    api: async (p) => (await request(p)).response, apiRaw: request,
    calls: () => calls,
  };
}
