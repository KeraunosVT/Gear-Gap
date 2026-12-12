-- 31_feud_player_priority.sql — a Priority tick on each Feuds player.
--
-- feud_players.priority: ticked on the Feuds page by any member. The Discord
-- scouting post (Post to Discord on the Feuds page, Post scouting on a signup)
-- lists only ticked players: its player list, class count and party lines.
--
-- Off for every existing player, so the first post after this lists nobody
-- until someone ticks the players worth calling out.
--
-- Run this BEFORE deploying the code that uses it. Until then the Feuds page
-- answers "needs migration 31".
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

alter table feud_players add column if not exists priority boolean not null default false;
