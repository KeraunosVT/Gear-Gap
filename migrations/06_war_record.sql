-- 06_war_record.sql — matches, and the Roster / dashboard stats.
--
-- Replaces archive/005, 019, 020, 021, 023, 024, 025 and 026, keeping only the
-- final version of each function. See 01_guild_and_access.sql for how these
-- files work. Safe to re-run.
--
-- This file used to also create the scoreboard-derived Feuds functions and the
-- enemy_guild_aliases / enemy_player_aliases tables. They were taken out when
-- the Feuds page became a hand-kept list, and 26_feuds.sql drops them from a
-- database that already has them.
--
-- ── EVERY FUNCTION THAT MEANS "US" TAKES p_guild_names ──────────────────────
-- No function carries a guild name in its body. The alias list has one home,
-- guild_config, and one way in: this parameter. A zero-argument version would
-- be one with names baked in, which is how the Roster and Names page once
-- stopped following Guild Settings — verify.sql checks the arity of each.
--
-- ── TYPES FROM THE BASE SCHEMA ──────────────────────────────────────────────
-- Confirmed against information_schema: wargame_matches.id / match_id are TEXT,
-- match_date is TEXT (ISO YYYY-MM-DD — sorts correctly as text, and is never
-- cast to date, so one malformed value can't throw a whole function), and
-- kills is bigint, so sum() over it is NUMERIC and is cast back everywhere.

-- ── MATCHES (was 005, 026) ──────────────────────────────────────────────────
-- player_match_stats had a stale duplicate FK on match_id, typo'd as
-- "player_match.stats_match_id_fkey", with no cascade — deleting a match
-- failed, and PostgREST couldn't pick between two relationships. Dropped both
-- and recreated one, so the end state is the same from any starting point.
alter table player_match_stats drop constraint if exists "player_match.stats_match_id_fkey";
alter table player_match_stats drop constraint if exists player_match_stats_match_id_fkey;

alter table player_match_stats
  add constraint player_match_stats_match_id_fkey
  foreign key (match_id) references wargame_matches (id) on delete cascade;

-- Free-text context on a match (a scrim, a short-handed night). Written by a
-- plain UPDATE after save_match(), whose body predates tracked migrations and
-- isn't in this repo to extend.
alter table public.wargame_matches add column if not exists notes text;

-- ── OLD SIGNATURES ──────────────────────────────────────────────────────────
-- Each of these was replaced by a version with different arguments. Left
-- beside the new one, PostgREST can't choose between overloads and every call
-- fails with PGRST203.
drop function if exists get_guild_player_counts();
drop function if exists get_player_stats();
drop function if exists get_stats_summary();

-- ── NAME NORMALISING (was 019, 021) ─────────────────────────────────────────
-- Names arrive from OCR, so a stray double space is common. Collapsing here
-- means `Iron Vow` and `Iron  Vow` need no alias row.
create or replace function normalise_guild_name(p_name text)
returns text
language sql
immutable
as $$
  select nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
$$;

create or replace function normalise_player_name(p_name text)
returns text
language sql
immutable
as $$
  select nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
$$;

-- ── OUR NAMES ON THE SCOREBOARD (was 023) ───────────────────────────────────
-- The whole source of the Names page's Unmapped list. SECURITY DEFINER is
-- carried over from the original hand-made definition.
create or replace function get_guild_player_counts(p_guild_names text[])
returns table (player_name text, matches bigint)
language sql
security definer
as $$
  with ours_names as (
    select normalise_guild_name(x) as n
    from unnest(p_guild_names) x
    where normalise_guild_name(x) is not null
  )
  select s.player_name::text,
         count(distinct s.match_id)::bigint as matches
  from player_match_stats s
  where normalise_guild_name(s.guild_name) in (select n from ours_names)
    and s.player_name is not null
  group by s.player_name
  order by matches desc;
$$;

-- ── ROSTER: ALL-TIME PER-PLAYER TOTALS (was 024, 025) ───────────────────────
-- In-game names resolve to identities case-insensitively — the same rule as
-- identities.js — so `Shawarmashuffle` and `ShawarmaShuffle` are one row.
-- The case fold MUST happen inside name_map, before DISTINCT ON: that is what
-- guarantees one row per name, and without it an identity holding both `Vex`
-- and `VEX` would match each scoreboard row twice and double every stat.
create or replace function get_player_stats(p_guild_names text[])
returns table (
  player_name text,
  weapon_1 text,
  weapon_2 text,
  matches bigint,
  kills bigint,
  assists bigint,
  damage_dealt bigint,
  damage_taken bigint,
  healing bigint
)
language sql
security definer
as $$
  with name_map as (
    select distinct on (ingame_name) ingame_name, display_name
    from (
      select lower(normalise_player_name(display_name)) as ingame_name, display_name
        from public.player_identities
        where display_name is not null
      union all
      select lower(normalise_player_name(jsonb_array_elements_text(ingame_names))) as ingame_name, display_name
        from public.player_identities
        where ingame_names is not null
          and jsonb_typeof(ingame_names) = 'array'
    ) t
    where ingame_name is not null and ingame_name <> ''
    -- Deterministic winner when two identities collide on one folded name —
    -- still a data problem for the Names page, but the Roster won't reshuffle.
    order by ingame_name, display_name
  ),
  ours_names as (
    select normalise_guild_name(x) as n
    from unnest(p_guild_names) x
    where normalise_guild_name(x) is not null
  ),
  resolved as (
    select
      coalesce(nm.display_name, pms.player_name) as canonical_name,
      pms.*
    from public.player_match_stats pms
    left join name_map nm
      on lower(normalise_player_name(pms.player_name)) = nm.ingame_name
    where normalise_guild_name(pms.guild_name) in (select n from ours_names)
      and pms.player_name is not null
  )
  select
    canonical_name                                  as player_name,
    mode() within group (order by weapon_1)         as weapon_1,
    mode() within group (order by weapon_2)         as weapon_2,
    count(distinct match_id)::bigint                as matches,
    coalesce(sum(kills),        0)::bigint          as kills,
    coalesce(sum(assists),      0)::bigint          as assists,
    coalesce(sum(damage_dealt), 0)::bigint          as damage_dealt,
    coalesce(sum(damage_taken), 0)::bigint          as damage_taken,
    coalesce(sum(healing),      0)::bigint          as healing
  from resolved
  group by canonical_name
  order by sum(kills) desc nulls last;
$$;

-- ── DASHBOARD: ALL-TIME GUILD TOTALS (was 024) ──────────────────────────────
create or replace function get_stats_summary(p_guild_names text[])
returns table (total_kills bigint, total_damage bigint, total_healing bigint)
language sql
security definer
as $$
  with ours_names as (
    select normalise_guild_name(x) as n
    from unnest(p_guild_names) x
    where normalise_guild_name(x) is not null
  )
  select
    coalesce(sum(kills),        0)::bigint,
    coalesce(sum(damage_dealt), 0)::bigint,
    coalesce(sum(healing),      0)::bigint
  from public.player_match_stats
  where normalise_guild_name(guild_name) in (select n from ours_names);
$$;
