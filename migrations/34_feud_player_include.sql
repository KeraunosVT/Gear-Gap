-- 34_feud_player_include.sql — an Include tick on each Feuds player.
--
-- feud_players.include: ticked on the Feuds page by an officer (the
-- 'attendance' capability). It decides who is in the Discord scouting post.
-- Priority, until now that switch, becomes officer-only too and means
-- "listed first, in bold, in their group" in the post.
--
-- When the column is first added, every player already ticked Priority is
-- ticked Include, so the next post lists the same players as the last one.
-- That happens only then: re-running this never re-includes a player an
-- officer has since taken out.
--
-- Run this BEFORE deploying the code that uses it. Until then the Feuds page
-- answers "needs migration 34".
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'feud_players' and column_name = 'include'
  ) then
    alter table feud_players add column include boolean not null default false;
    update feud_players set include = true where priority;
  end if;
end $$;
