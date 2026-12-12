-- 30_feud_player_fields.sql — more columns on a Feuds player, and the lists
-- their dropdowns pick from.
--
-- feud_players gets three new columns, each picked from a dropdown on the page:
--
--   swap_class   the class they switch to, from the same class list as `class`
--   meta_item    the item they run, from feud_choices (kind 'meta_item')
--   party_type   the kind of party they play in, from feud_choices
--                (kind 'party_type')
--
-- All three are optional and start empty (null).
--
-- `class` becomes optional too. Players can now be added in bulk from a
-- screenshot of a guild's member list, and that shows only names; the class is
-- filled in later. A player added without one has class null.
--
-- feud_choices holds the meta item and party type lists. Officers (the
-- 'attendance' capability) edit them on the Feuds page: add, rename, reorder,
-- remove. Renaming one renames it on every player who had it; removing one
-- leaves players who had it as they are. A player stores the name, not the
-- choice's id, so the page checks values against the list and the database
-- doesn't.
--
-- Each list is seeded with the guild's current choices, but only while it is
-- empty, so re-running this never brings back one an officer removed.
--
-- Locked down like every other table (migration 12): RLS on with no policies,
-- nothing granted to anon or authenticated.
--
-- Run this BEFORE deploying the code that uses it. Until then the Feuds page
-- answers "needs migration 30".
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

alter table feud_players add column if not exists swap_class text;
alter table feud_players add column if not exists meta_item text;
alter table feud_players add column if not exists party_type text;
alter table feud_players alter column class drop not null;

create table if not exists feud_choices (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('meta_item', 'party_type')),
  name text not null,
  position int not null default 0,
  created_by text,
  created_by_name text,
  created_at timestamptz not null default now()
);

create unique index if not exists feud_choices_kind_name_idx on feud_choices (kind, lower(name));

alter table feud_choices enable row level security;
revoke all on feud_choices from anon, authenticated;

insert into feud_choices (kind, name, position)
select 'meta_item', v.name, v.position
from (values ('Gravity', 0), ('Fear Wand', 1), ('Ramux GS', 2)) as v (name, position)
where not exists (select 1 from feud_choices where kind = 'meta_item');

insert into feud_choices (kind, name, position)
select 'party_type', v.name, v.position
from (values ('Point Party', 0), ('Kill Squad', 1), ('Range Party', 2), ('Melee Party', 3)) as v (name, position)
where not exists (select 1 from feud_choices where kind = 'party_type');
