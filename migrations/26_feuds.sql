-- 26_feuds.sql — the Feuds page, kept by hand.
--
-- The Feuds page as a list the guild writes itself:
--
--   feud_guilds          a guild on the page. Officers (the 'attendance'
--                        capability) add, rename and remove these. `notes` is
--                        one shared block any member can edit.
--   feud_players         one of that guild's players: name, class, notes. Any
--                        member can add, edit or remove one.
--   feud_parties         players of that guild who usually play together. Any
--   feud_party_members   member can link or unlink them. A player can be in
--                        more than one party.
--
-- Every row keeps who added it (and, for players and notes, who last changed
-- it) by Discord id and the name they had at the time.
--
-- Names are unique case-insensitively: a guild's name across the page, a
-- player's and a party's within their guild. Deleting a guild takes its
-- players and parties with it; deleting a player takes them out of every
-- party (the backend then removes any party left with fewer than two).
--
-- Locked down like every other table (migration 12): RLS on with no policies,
-- nothing granted to anon or authenticated. Only the backend's service key
-- reads or writes these.
--
-- Run this BEFORE deploying the code that uses it. Until then the new Feuds
-- page answers "needs migration 26".
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

-- ── THE NEW TABLES ──────────────────────────────────────────────────────────
create table if not exists feud_guilds (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  notes text not null default '',
  notes_updated_by text,
  notes_updated_by_name text,
  notes_updated_at timestamptz,
  created_by text,
  created_by_name text,
  created_at timestamptz not null default now()
);

create unique index if not exists feud_guilds_name_lower_idx on feud_guilds (lower(name));

create table if not exists feud_players (
  id uuid primary key default gen_random_uuid(),
  guild_id uuid not null references feud_guilds (id) on delete cascade,
  name text not null,
  class text not null,
  notes text not null default '',
  created_by text,
  created_by_name text,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_by_name text,
  updated_at timestamptz not null default now()
);

create unique index if not exists feud_players_guild_name_idx on feud_players (guild_id, lower(name));

create table if not exists feud_parties (
  id uuid primary key default gen_random_uuid(),
  guild_id uuid not null references feud_guilds (id) on delete cascade,
  name text not null,
  created_by text,
  created_by_name text,
  created_at timestamptz not null default now()
);

create unique index if not exists feud_parties_guild_name_idx on feud_parties (guild_id, lower(name));

create table if not exists feud_party_members (
  party_id uuid not null references feud_parties (id) on delete cascade,
  player_id uuid not null references feud_players (id) on delete cascade,
  primary key (party_id, player_id)
);

create index if not exists feud_party_members_player_idx on feud_party_members (player_id);

alter table feud_guilds enable row level security;
alter table feud_players enable row level security;
alter table feud_parties enable row level security;
alter table feud_party_members enable row level security;
revoke all on feud_guilds, feud_players, feud_parties, feud_party_members from anon, authenticated;
