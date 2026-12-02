-- 28_vod_no_auto_dms.sql — the bot no longer DMs about VODs on its own.
--
-- Migration 27 had the bot DM everyone who owed a VOD once a night was logged,
-- and again before the deadline. Both are gone: the bot DMs about a night only
-- when an officer presses DM the missing (or Remind on one member) on its
-- review. This drops what those two DMs needed:
--
--   vod_settings.dm_after          whether to DM after the night
--   vod_settings.remind_hours      how long before the deadline to remind
--   vod_nights.dm_sent_at          the claims that made each go out once
--   vod_nights.reminder_sent_at
--
-- Run this AFTER deploying the code that stopped reading them. The code before
-- it still selects these columns, and would fail to load the VOD settings (and
-- error in the bot's sweep every minute) if they went first. Needs 27.
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

alter table vod_settings drop column if exists dm_after;
alter table vod_settings drop column if exists remind_hours;
alter table vod_nights drop column if exists dm_sent_at;
alter table vod_nights drop column if exists reminder_sent_at;
