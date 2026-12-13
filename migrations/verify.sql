-- verify.sql — "is this database where the repo thinks it is?"
--
-- Paste into the Supabase SQL editor and run. Every row should say `ok`.
-- Anything reading false means that file didn't take, in whole or part. Each
-- row is labelled with the migration file that creates the thing it checks.
--
-- Safe to run any number of times: it only reads catalog tables and changes
-- nothing. Not a migration — it has no number and never needs applying.
--
-- Add a row here whenever a migration adds a table, column, function or bucket,
-- so this stays the single answer to "did that one land?".

-- ── 01_guild_and_access ─────────────────────────────────────────────────────
select '01 · guild_config.loa_notify_discord_id' as item,
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'guild_config' and column_name = 'loa_notify_discord_id') = 1 as ok
union all
select '01 · guild_config.calendar_channel_id',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'guild_config' and column_name = 'calendar_channel_id') = 1
union all
select '01 · guild_config.dst_active',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'guild_config' and column_name = 'dst_active') = 1
union all

-- ── 02_gear_and_builds ──────────────────────────────────────────────────────
select '02 · gear_levels.source',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'gear_levels' and column_name = 'source') = 1
union all
select '02 · gear_level_history.source',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'gear_level_history' and column_name = 'source') = 1
union all
select '02 · gear_screenshots table',
       to_regclass('public.gear_screenshots') is not null
union all
-- Private is the whole access-control story for gear screenshots: the app
-- serves them through short-lived signed URLs from a gated route. A public
-- bucket makes every member's screenshot readable by anyone who can guess a
-- Discord id, and the route gating becomes decoration.
select '02 · gear bucket exists AND is private',
       (select count(*) from storage.buckets where id = 'gear' and public = false) = 1
union all
select '02 · builds, build_history tables',
       to_regclass('public.builds') is not null
       and to_regclass('public.build_history') is not null
union all

-- ── 03_loot ─────────────────────────────────────────────────────────────────
-- Potentials carry no grade and no sub-category. Without these two, every
-- potential upsert in the Questlog sync fails one row at a time.
select '03 · questlog_items.grade is nullable',
       (select is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'questlog_items' and column_name = 'grade') = 'YES'
union all
select '03 · questlog_items.sub_category is nullable',
       (select is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'questlog_items' and column_name = 'sub_category') = 'YES'
union all
select '03 · questlog_items.main_category index',
       (select count(*) from pg_indexes
        where schemaname = 'public' and indexname = 'questlog_items_main_category_idx') = 1
union all
select '03 · shard_weapon_ranking table',
       to_regclass('public.shard_weapon_ranking') is not null
union all

-- ── 04_attendance ───────────────────────────────────────────────────────────
select '04 · events.roster_id',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'events' and column_name = 'roster_id') = 1
union all
select '04 · events.party_layout',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'events' and column_name = 'party_layout') = 1
union all
select '04 · event_attendance.source',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'event_attendance' and column_name = 'source') = 1
union all
select '04 · late_attendance_requests table',
       to_regclass('public.late_attendance_requests') is not null
union all
-- Fails at RUNTIME rather than at migration time if wrong. The 5-argument
-- save_event must be gone before the 7-argument one exists: `create or replace`
-- cannot change a signature, so a skipped drop leaves BOTH defined, and every
-- attendance save then dies with PGRST203 "could not choose the best candidate
-- function". Exactly one, taking seven arguments, is the pass.
select '04 · save_event is the 7-arg version only',
       (select count(*) from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'save_event') = 1
       and coalesce((select p.pronargs from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'save_event' limit 1), 0) = 7
union all
select '04 · attendance_history table',
       to_regclass('public.attendance_history') is not null
union all
select '04 · member_tenure table',
       to_regclass('public.member_tenure') is not null
union all
select '04 · member_tenure.discord_username',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'member_tenure' and column_name = 'discord_username') = 1
union all
-- Reads the constraint's text: the only catalog trace of which sources are
-- allowed. Without 'tlgm' every TLGM join date is refused at write time.
select '04 · member_tenure.source allows tlgm',
       coalesce((select pg_get_constraintdef(c.oid) ~ 'tlgm'
                 from pg_constraint c
                 where c.conrelid = to_regclass('public.member_tenure')
                   and c.conname = 'member_tenure_source_check'), false)
union all

-- ── 05_events_and_signups ───────────────────────────────────────────────────
-- Without this column every read of loa_entries in unavailableOn() fails, since
-- the select names it explicitly — so a missing column takes down the party
-- builder, the event page and the signup reminder sweep. `date[]`, not
-- `text[]`: a text column would accept "next tuesday" without complaint.
select '05 · loa_entries.skip_dates is date[]',
       (select data_type = 'ARRAY' and udt_name = '_date'
        from information_schema.columns
        where table_schema = 'public' and table_name = 'loa_entries'
          and column_name = 'skip_dates')
union all
select '05 · event_schedule.skip_dates is date[]',
       coalesce((select data_type = 'ARRAY' and udt_name = '_date'
        from information_schema.columns
        where table_schema = 'public' and table_name = 'event_schedule'
          and column_name = 'skip_dates'), false)
union all
select '05 · event_schedule.category, signup_events.category',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and column_name = 'category'
          and table_name in ('event_schedule', 'signup_events')) = 2
union all
select '05 · set_schedule_dst(boolean)',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'set_schedule_dst' and p.pronargs = 1) = 1
union all
select '05 · make_signup_weekly(uuid, int)',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'make_signup_weekly' and p.pronargs = 2) = 1
union all

-- ── 06_war_record ───────────────────────────────────────────────────────────
select '06 · wargame_matches.notes',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'wargame_matches' and column_name = 'notes') = 1
union all
select '06 · normalise_guild_name(text)',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'normalise_guild_name') = 1
union all
select '06 · normalise_player_name(text)',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'normalise_player_name') = 1
union all
-- Argument counts are checked, not just existence. Every function that means
-- "us" takes the guild alias list as a parameter on purpose — a zero-argument
-- version would be one with our names baked into its body, which is what stops
-- a page from following Guild Settings. Each is checked as "exactly one, with
-- this many arguments", for the PGRST203 trap described at save_event above:
-- each replaced an earlier version with a different argument list, and both
-- left defined means every call fails.
select '06 · get_guild_player_counts is the 1-arg version only',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'get_guild_player_counts') = 1
       and (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'get_guild_player_counts' and p.pronargs = 1) = 1
union all
select '06 · get_player_stats is the 1-arg version only',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'get_player_stats') = 1
       and (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'get_player_stats' and p.pronargs = 1) = 1
union all
select '06 · get_stats_summary is the 1-arg version only',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'get_stats_summary') = 1
       and (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'get_stats_summary' and p.pronargs = 1) = 1
union all
-- A body-only check, so weaker than the rest: it asserts the case-insensitive
-- name resolution is spelled that way, not that it works. Silently keeping a
-- case-SENSITIVE join is what forks one player into two Roster rows.
select '06 · get_player_stats folds case when resolving names',
       coalesce((select p.prosrc ~ 'lower\(normalise_player_name'
                 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public' and p.proname = 'get_player_stats'
                 limit 1), false)
union all

-- ── 07_loa_one_offs ─────────────────────────────────────────────────────────
select '07 · loa_entries.signup_event_id',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'loa_entries' and column_name = 'signup_event_id') = 1
union all

-- ── 08_build_class ──────────────────────────────────────────────────────────
select '08 · builds.class',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'builds' and column_name = 'class') = 1
union all

-- ── 09_build_key_stats_per_member ───────────────────────────────────────────
select '09 · builds.key_stats is text[]',
       coalesce((select data_type = 'ARRAY' and udt_name = '_text'
        from information_schema.columns
        where table_schema = 'public' and table_name = 'builds'
          and column_name = 'key_stats'), false)
union all
select '09 · guild-wide build_key_stats table is gone',
       to_regclass('public.build_key_stats') is null
union all

-- ── 10_event_schedule_biweekly ──────────────────────────────────────────────
select '10 · event_schedule.interval_weeks, anchor_date',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'event_schedule'
          and column_name in ('interval_weeks', 'anchor_date')) = 2
union all

-- ── 11_scouting ─────────────────────────────────────────────────────────────
select '11 · signup_events.opponent_guild, scouting_sent_at',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'signup_events'
          and column_name in ('opponent_guild', 'scouting_sent_at')) = 2
union all
-- Read by guildConfig.js on every load; a missing column fails that read.
select '11 · guild_config.scouting_channel_id',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'guild_config' and column_name = 'scouting_channel_id') = 1
union all

-- ── 13_war_games_details ────────────────────────────────────────────────────
select '13 · signup_events.war_maps, war_rules',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'signup_events'
          and column_name in ('war_maps', 'war_rules')) = 2
union all

-- ── 14_transfer_cooldowns ───────────────────────────────────────────────────
select '14 · transfer_cooldowns table',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'transfer_cooldowns'
          and column_name in ('discord_id', 'display_name', 'ends_at', 'updated_at')) = 4
union all

-- ── 15_roster_one_off_events ────────────────────────────────────────────────
select '15 · rosters.signup_event_id',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'rosters' and column_name = 'signup_event_id') = 1
union all

-- ── 16_shard_priority ───────────────────────────────────────────────────────
select '16 · shard_priority table',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'shard_priority'
          and column_name in ('requests', 'weapon_order', 'boss_order', 'posted_requests', 'posted_at',
                              'posted_by_name', 'posted_channel_id')) = 7
union all
select '16 · shard_need_confirmations table',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'shard_need_confirmations'
          and column_name in ('discord_id', 'boss', 'weapon', 'need', 'confirmed_by', 'confirmed_by_name', 'confirmed_at')) = 7
union all

-- ── 17_member_timezones ─────────────────────────────────────────────────────
select '17 · member_timezones table',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'member_timezones'
          and column_name in ('discord_id', 'timezone', 'updated_at')) = 3
union all

-- ── 18_in_house_channel ─────────────────────────────────────────────────────
-- Read by guildConfig.js on every load and written by Guild Settings.
select '18 · guild_config.in_house_channel_id',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'guild_config' and column_name = 'in_house_channel_id') = 1
union all

-- ── 19_polls ────────────────────────────────────────────────────────────────
select '19 · polls and poll_votes tables',
       (select count(*) from information_schema.tables
        where table_schema = 'public' and table_name in ('polls', 'poll_votes')) = 2
union all

-- ── 20_poll_write_ins ───────────────────────────────────────────────────────
select '20 · polls.write_in and poll_write_ins table',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'polls' and column_name = 'write_in') = 1
       and (select count(*) from information_schema.tables
        where table_schema = 'public' and table_name = 'poll_write_ins') = 1
union all

-- ── 21_questionnaires ───────────────────────────────────────────────────────
select '21 · questionnaires and questionnaire_responses tables',
       (select count(*) from information_schema.tables
        where table_schema = 'public' and table_name in ('questionnaires', 'questionnaire_responses')) = 2
union all

-- ── 22_raids ────────────────────────────────────────────────────────────────
select '22 · signup_events.raid_key, raid_segments, role_caps, raid_lead_name',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'signup_events'
          and column_name in ('raid_key', 'raid_segments', 'role_caps', 'raid_lead_name')) = 4
union all
select '22 · signup_entries.role, bench_kind',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'signup_entries'
          and column_name in ('role', 'bench_kind')) = 2
union all
-- The bench is a third status; without the widened check every overflow join fails.
select '22 · signup_entries.status allows bench',
       (select count(*) from pg_constraint
        where conname = 'signup_entries_status_check'
          and pg_get_constraintdef(oid) like '%bench%') = 1
union all
select '22 · raid_join(6), raid_withdraw(2), raid_move(3), raid_fill_role(2)',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and (
             (p.proname = 'raid_join' and p.pronargs = 6)
          or (p.proname = 'raid_withdraw' and p.pronargs = 2)
          or (p.proname = 'raid_move' and p.pronargs = 3)
          or (p.proname = 'raid_fill_role' and p.pronargs = 2))) = 4
union all

-- ── 23_raid_channel ─────────────────────────────────────────────────────────
-- Read by guildConfig.js on every load and written by Guild Settings.
select '23 · guild_config.raid_channel_id',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'guild_config' and column_name = 'raid_channel_id') = 1
union all

-- ── 24_raid_change_role ─────────────────────────────────────────────────────
-- Called by the Raids page's role buttons; missing, they answer 503.
select '24 · raid_change_role(3)',
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'raid_change_role' and p.pronargs = 3) = 1
union all

-- ── 25_war_maps ─────────────────────────────────────────────────────────────
-- Read and written by the War Map page's Save and Saved maps.
select '25 · war_maps table',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'war_maps'
          and column_name in ('id', 'name', 'storage_path', 'width', 'height', 'shapes',
                              'created_by', 'created_by_name', 'created_at',
                              'updated_by', 'updated_by_name', 'updated_at')) = 12
union all
-- Private for the same reason as the gear bucket: the gated image route is the
-- only way in. A public bucket makes every saved plan readable by path.
select '25 · war-maps bucket exists AND is private',
       (select count(*) from storage.buckets where id = 'war-maps' and public = false) = 1
union all

-- ── 26_feuds ────────────────────────────────────────────────────────────────
-- Read and written by the Feuds page, its Post to Discord button and the
-- Post scouting button on a signup.
select '26 · feud_guilds, feud_players, feud_parties, feud_party_members tables',
       (select count(*) from information_schema.tables
        where table_schema = 'public'
          and table_name in ('feud_guilds', 'feud_players', 'feud_parties', 'feud_party_members')) = 4
union all
-- Who added and last changed things is shown on the page; a missing column
-- fails every read that names it.
select '26 · feud_players carries class, notes and who added and changed it',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'feud_players'
          and column_name in ('guild_id', 'name', 'class', 'notes', 'created_by_name', 'updated_by_name', 'updated_at')) = 7
union all
-- Case-insensitive uniqueness, so "Iron Vow" can't be added twice as
-- "iron vow", and a guild can't list one player twice.
select '26 · unique lower(name) indexes on guilds, players and parties',
       (select count(*) from pg_indexes
        where schemaname = 'public'
          and indexname in ('feud_guilds_name_lower_idx', 'feud_players_guild_name_idx', 'feud_parties_guild_name_idx')) = 3
union all
-- The old scoreboard-derived Feuds. Nothing reads these any more.
select '26 · old enemy alias tables are gone',
       to_regclass('public.enemy_guild_aliases') is null
       and to_regclass('public.enemy_player_aliases') is null
union all
select '26 · old feud functions are gone',
       not exists (
         select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname in ('get_guild_feuds', 'get_guild_feud_coverage', 'get_guild_feud_matches',
                             'get_guild_feud_roster', 'get_guild_match_sides', 'get_player_guilds',
                             'get_player_search'))
union all

-- ── 27_vods ─────────────────────────────────────────────────────────────────
-- Read and written by the VODs pages, /vod and the officers' VOD DMs.
select '27 · vod_settings, vod_nights, vod_submissions tables',
       (select count(*) from information_schema.tables
        where table_schema = 'public'
          and table_name in ('vod_settings', 'vod_nights', 'vod_submissions')) = 3
union all
-- What the officers' settings card reads and saves.
select '27 · vod_settings carries the event types and deadline',
       (select count(*) from information_schema.columns
            where table_schema = 'public' and table_name = 'vod_settings'
              and column_name in ('categories', 'due_hours')) = 2
union all
-- A night's own switch and moved deadline.
select '27 · vod_nights carries the switch and deadline',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'vod_nights'
          and column_name in ('required', 'due_at')) = 2
union all
select '27 · vod_submissions carries the link and how it came in',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'vod_submissions'
          and column_name in ('event_id', 'discord_id', 'url', 'via', 'submitted_at', 'updated_at')) = 6
union all

-- ── 28_vod_no_auto_dms ──────────────────────────────────────────────────────
-- The automatic VOD DMs are gone, and so are the columns they used.
select '28 · automatic VOD DM columns are gone',
       (select count(*) from information_schema.columns
        where table_schema = 'public'
          and ((table_name = 'vod_settings' and column_name in ('dm_after', 'remind_hours'))
            or (table_name = 'vod_nights' and column_name in ('dm_sent_at', 'reminder_sent_at')))) = 0
union all

-- ── 29_questionnaire_lock_answers ───────────────────────────────────────────
-- Sent when an officer ticks "Answers are final"; missing, that post is refused.
select '29 · questionnaires.lock_answers',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'questionnaires' and column_name = 'lock_answers') = 1
union all

-- ── 30_feud_player_fields ───────────────────────────────────────────────────
-- Every Feuds read names these; missing, the whole page says "needs migration 30".
select '30 · feud_players carries swap class, meta item and party type',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'feud_players'
          and column_name in ('swap_class', 'meta_item', 'party_type')) = 3
union all
-- The Meta Item and Party Type dropdowns, and officers' edits to them.
select '30 · feud_choices table with its unique (kind, lower(name)) index',
       to_regclass('public.feud_choices') is not null
       and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'feud_choices_kind_name_idx')
union all
-- Players read off a screenshot are added with no class.
select '30 · feud_players.class is optional',
       coalesce((select is_nullable = 'YES' from information_schema.columns
        where table_schema = 'public' and table_name = 'feud_players' and column_name = 'class'), false)
union all

-- ── 31_feud_player_priority ─────────────────────────────────────────────────
-- Every Feuds player read names it, and the Discord post lists only ticked ones.
select '31 · feud_players.priority',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'feud_players' and column_name = 'priority') = 1
union all

-- ── 32_feud_player_caller ───────────────────────────────────────────────────
-- Every Feuds player read names it; the Discord post's Caller line reads it.
select '32 · feud_players.caller',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'feud_players' and column_name = 'caller') = 1
union all

-- ── 33_feud_player_meta_items ───────────────────────────────────────────────
-- Every Feuds player read names it. An array: a player carries any number.
select '33 · feud_players.meta_items is an array',
       coalesce((select data_type = 'ARRAY' from information_schema.columns
        where table_schema = 'public' and table_name = 'feud_players' and column_name = 'meta_items'), false)
union all
-- ── 34_feud_player_include ──────────────────────────────────────────────────
-- Every Feuds player read names it; the Discord post lists only included players.
select '34 · feud_players.include',
       (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'feud_players' and column_name = 'include') = 1
union all
-- Copied into meta_items and cleared; nothing reads the old column now.
select '33 · nothing left in the old feud_players.meta_item',
       not exists (select 1 from feud_players where meta_item is not null)
union all

-- ── 12_lock_down_anon ───────────────────────────────────────────────────────
-- These are standing checks, not one-offs: a table or function added by a
-- LATER migration without the same treatment turns its row false. Re-running
-- 12 fixes it. Extension-owned objects are excluded, as in 12.
select '12 · RLS on every public table',
       not exists (
         select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
           and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e'))
union all
select '12 · anon/authenticated hold no table privileges',
       not exists (
         select 1 from information_schema.role_table_grants
         where table_schema = 'public' and grantee in ('anon', 'authenticated'))
union all
select '12 · anon cannot run any public function',
       not exists (
         select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
           and (has_function_privilege('anon', p.oid, 'EXECUTE')
             or has_function_privilege('authenticated', p.oid, 'EXECUTE')))
union all
-- The other half: locking anon out must not lock the app out.
select '12 · service_role can run every public function',
       not exists (
         select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
           and not has_function_privilege('service_role', p.oid, 'EXECUTE'))
union all
select '12 · SECURITY DEFINER functions pin search_path',
       not exists (
         select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.prosecdef
           and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
           and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%'))
union all

-- ── BASE SCHEMA ─────────────────────────────────────────────────────────────
-- Predates tracked migrations, so no file of its own. The whole shard wishlist
-- (weapons, need, priority, Last Updated) lives in this one column; anything
-- but json/jsonb would refuse or flatten it on save.
select 'base · shard_counts.shards is json',
       coalesce((select data_type in ('json', 'jsonb')
        from information_schema.columns
        where table_schema = 'public' and table_name = 'shard_counts'
          and column_name = 'shards'), false)
order by item;
