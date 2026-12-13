-- football-data 002: match data (fixtures, results, tables, injuries, events, line-ups). Additive only; nothing existing changes.
-- Written only by the loader (tools/load-matches.mjs, runs on the home PC). Apps read through a server function or the read-only role.
-- Same rules as 001: our ids everywhere (provider ids live in ref.external_ids, entity 'fixture'), nulls are honest.
alter table ref.external_ids drop constraint if exists external_ids_entity_check;
alter table ref.external_ids add constraint external_ids_entity_check check (entity in ('club','player','competition','fixture'));

create table if not exists ref.fixtures (
  id bigserial primary key,
  competition_season_id bigint not null references ref.competition_seasons(id),
  round text,
  kickoff timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled','live','finished','postponed','cancelled','other')),
  status_short text, minute int,
  home_club_id bigint not null references ref.clubs(id), away_club_id bigint not null references ref.clubs(id),
  home_goals int, away_goals int, ht_home int, ht_away int,
  venue_name text, referee text, extra jsonb,
  events_at timestamptz, lineups_at timestamptz,
  updated_at timestamptz not null default now());
create index if not exists fixtures_kickoff_idx on ref.fixtures(kickoff);
create index if not exists fixtures_home_idx on ref.fixtures(home_club_id, kickoff);
create index if not exists fixtures_away_idx on ref.fixtures(away_club_id, kickoff);
create index if not exists fixtures_compseason_idx on ref.fixtures(competition_season_id, kickoff);

create table if not exists ref.standings (
  competition_season_id bigint not null references ref.competition_seasons(id),
  group_name text not null default '',
  club_id bigint not null references ref.clubs(id),
  rank int, played int, won int, drawn int, lost int, goals_for int, goals_against int, goal_diff int, points int,
  form text, note text, updated_at timestamptz not null default now(),
  primary key (competition_season_id, group_name, club_id));

create table if not exists ref.injuries (
  id bigserial primary key,
  competition_season_id bigint references ref.competition_seasons(id),
  club_id bigint not null references ref.clubs(id),
  player_id bigint references ref.players(id), player_name text not null,
  fixture_id bigint references ref.fixtures(id),
  kind text, reason text, updated_at timestamptz not null default now());
create unique index if not exists injuries_uq on ref.injuries(club_id, player_name, (coalesce(fixture_id, 0)));
create index if not exists injuries_club_idx on ref.injuries(club_id);

create table if not exists ref.fixture_events (
  fixture_id bigint not null references ref.fixtures(id) on delete cascade, seq int not null,
  minute int, extra_minute int, club_id bigint references ref.clubs(id),
  type text not null check (type in ('goal','own_goal','penalty','missed_penalty','yellow','red','sub','var','other')),
  detail text, player_id bigint references ref.players(id), player_name text, assist_id bigint references ref.players(id), assist_name text,
  primary key (fixture_id, seq));

create table if not exists ref.fixture_lineups (
  fixture_id bigint not null references ref.fixtures(id) on delete cascade, club_id bigint not null references ref.clubs(id),
  formation text, coach text, updated_at timestamptz not null default now(), primary key (fixture_id, club_id));
create table if not exists ref.fixture_players (
  fixture_id bigint not null references ref.fixtures(id) on delete cascade, club_id bigint not null references ref.clubs(id),
  player_name text not null, player_id bigint references ref.players(id), shirt int, position text, starter boolean not null default false,
  on_min int, off_min int, primary key (fixture_id, club_id, player_name));

alter table ref.fixtures enable row level security;
alter table ref.standings enable row level security;
alter table ref.injuries enable row level security;
alter table ref.fixture_events enable row level security;
alter table ref.fixture_lineups enable row level security;
alter table ref.fixture_players enable row level security;

-- read-only role used by the MyTeamCompanion sync job
do $$ declare t text; begin
  if exists (select 1 from pg_roles where rolname = 'myteamcompanion_ro') then
    foreach t in array array['fixtures','standings','injuries','fixture_events','fixture_lineups','fixture_players'] loop
      execute format('grant select on ref.%I to myteamcompanion_ro', t);
      execute format('drop policy if exists myteamcompanion_ro_read on ref.%I', t);
      execute format('create policy myteamcompanion_ro_read on ref.%I for select to myteamcompanion_ro using (true)', t);
    end loop;
  end if;
end $$;
