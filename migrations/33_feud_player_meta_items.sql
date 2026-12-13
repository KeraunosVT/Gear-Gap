-- 33_feud_player_meta_items.sql — a Feuds player can carry several meta items.
--
-- feud_players.meta_items: the meta items a player carries, any number of
-- them, each a name from the Meta Item list (feud_choices). It replaces
-- meta_item, which held one.
--
-- Each player's meta_item is copied in as their first and only item, then
-- meta_item is cleared, so re-running this never brings back an item someone
-- has since taken off. The meta_item column itself is left in place, unread
-- and unwritten, so the page keeps working in the minutes between running
-- this and the new code going live; a later migration can drop it.
--
-- Run this BEFORE deploying the code that uses it. Until then the Feuds page
-- answers "needs migration 33".
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

alter table feud_players add column if not exists meta_items text[] not null default '{}';

update feud_players
set meta_items = array[meta_item], meta_item = null
where meta_item is not null and meta_items = '{}';
