-- 32_feud_player_caller.sql — a Caller tick on each Feuds player.
--
-- feud_players.caller: ticked on the Feuds page by any member, for a player
-- who calls for their guild. The Discord scouting post lists ticked callers
-- under Caller in its Interests area (as well as under their class).
--
-- Off for every existing player.
--
-- Run this BEFORE deploying the code that uses it. Until then the Feuds page
-- answers "needs migration 32".
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

alter table feud_players add column if not exists caller boolean not null default false;
