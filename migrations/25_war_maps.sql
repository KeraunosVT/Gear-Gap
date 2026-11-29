-- 25_war_maps.sql — saved War Map plans.
--
-- One row per saved map: its name, the map image's size, and the drawings on
-- it. Shared by every officer who can open the War Map page (the 'parties'
-- capability); there is no per-officer ownership, only who made and who last
-- saved it.
--
-- `shapes` is the drawing list exactly as the page holds it, in the map
-- image's own pixel space: [{ id, type, color, ... }]. The backend cleans it
-- on every save (backend/warMaps.js), so nothing but known shape types with
-- finite numbers is stored.
--
-- `updated_at` is also the edit check: a save says which version it started
-- from, and is refused if someone else saved in between, rather than one
-- officer's plan silently replacing another's.
--
-- Locked down like every other table (migration 12): RLS on with no policies,
-- nothing granted to anon or authenticated. Only the backend's service key
-- reads or writes it.
--
-- Run this BEFORE deploying the code that uses it. Until then the War Map
-- page still draws, but Save and Saved maps answer "needs migration 25".
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

create table if not exists war_maps (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  -- Path within the private 'war-maps' bucket, not a URL — same reasoning as
  -- gear_screenshots.storage_path (migration 02): the image is only ever
  -- served through a gated backend route.
  storage_path text not null,
  width int not null check (width > 0),
  height int not null check (height > 0),
  shapes jsonb not null default '[]',
  created_by text,
  created_by_name text,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_by_name text,
  updated_at timestamptz not null default now()
);

create index if not exists war_maps_updated_at_idx on war_maps (updated_at desc);

alter table war_maps enable row level security;
revoke all on war_maps from anon, authenticated;

-- ── THE BUCKET ──────────────────────────────────────────────────────────────
-- PRIVATE. The page loads each image through /api/admin/war-maps/:id/image,
-- which is behind the same 'parties' check as the rest of the page, so a plan
-- can't be read by anyone who guesses a path. 15 MB matches the upload limit
-- in backend/admin/helpers.js.
--
-- No storage policies, deliberately, as with the 'gear' bucket: the server's
-- service_role key is the only thing that touches it.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('war-maps', 'war-maps', false, 15728640, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;
