-- 27_vods.sql — VOD submissions.
--
-- Officers pick which logged nights need a recording from everyone who was
-- there; members send a link (YouTube, Medal, Twitch…) from the My VODs page,
-- from the Send VOD button in the bot's DM, or with /vod. Nothing is uploaded:
-- the video stays where the member put it and this keeps the link.
--
--   vod_settings      one row. Which event types need VODs (keys from
--                     frontend/src/eventCategories.js), how long after
--                     attendance is taken they're due, whether the bot DMs
--                     everyone who owes one after the night, and how many
--                     hours before the deadline it reminds whoever still owes
--                     one (0 = no reminder). Starts with no event types, so
--                     nothing is asked of anyone until an officer turns it on.
--   vod_nights        per logged night (events), only once something is set:
--                     `required` overrides the event-type rule (null = follow
--                     it), `due_at` overrides the deadline (null = attendance
--                     time + due_hours), and dm_sent_at / reminder_sent_at are
--                     claimed with a conditional UPDATE so the sweep DMs each
--                     night once however many times it runs.
--   vod_submissions   one link per member per night, and how it came in
--                     ('site', 'dm' or 'command'). submitted_at is the first
--                     send and is what "late" is measured on; changing the
--                     link later moves updated_at only.
--
-- Who owes one is read from event_attendance, not stored: adding or removing
-- someone from a night changes who owes a VOD for it. Deleting a night takes
-- its VOD rows with it.
--
-- Locked down like every other table (migration 12): RLS on with no policies,
-- nothing granted to anon or authenticated. Only the backend's service key
-- reads or writes these.
--
-- Run this BEFORE deploying the code that uses it. Until then the VOD pages
-- answer "needs migration 27" and the bot sends no VOD DMs.
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

create table if not exists vod_settings (
  id int primary key default 1 check (id = 1),
  categories text[] not null default '{}',
  due_hours int not null default 48 check (due_hours between 1 and 336),
  remind_hours int not null default 6 check (remind_hours between 0 and 168),
  dm_after boolean not null default true,
  updated_by text,
  updated_by_name text,
  updated_at timestamptz not null default now()
);

insert into vod_settings (id) values (1) on conflict (id) do nothing;

create table if not exists vod_nights (
  event_id uuid primary key references events (id) on delete cascade,
  required boolean,
  due_at timestamptz,
  dm_sent_at timestamptz,
  reminder_sent_at timestamptz,
  updated_by text,
  updated_by_name text,
  updated_at timestamptz not null default now()
);

create table if not exists vod_submissions (
  event_id uuid not null references events (id) on delete cascade,
  discord_id text not null,
  display_name text,
  url text not null check (char_length(url) <= 500 and url ~* '^https?://'),
  via text not null check (via in ('site', 'dm', 'command')),
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (event_id, discord_id)
);

create index if not exists vod_submissions_member_idx on vod_submissions (discord_id);

alter table vod_settings enable row level security;
alter table vod_nights enable row level security;
alter table vod_submissions enable row level security;
revoke all on vod_settings, vod_nights, vod_submissions from anon, authenticated;
