-- Flashz cloud backup. Paste this into Supabase: SQL Editor -> New query -> Run.
-- Each person can only read and write their own rows (row level security).

create table if not exists public.decks (
  user_id    uuid   not null default auth.uid() references auth.users on delete cascade,
  id         text   not null,
  data       jsonb  not null default '{}',
  deleted    boolean not null default false,
  updated    bigint not null,            -- when the change was made, from the device (ms)
  synced_at  timestamptz not null default now(),  -- when the server received it
  primary key (user_id, id)
);

create table if not exists public.cards (
  user_id    uuid   not null default auth.uid() references auth.users on delete cascade,
  id         text   not null,
  data       jsonb  not null default '{}',
  deleted    boolean not null default false,
  updated    bigint not null,
  synced_at  timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.stats (
  user_id    uuid   primary key default auth.uid() references auth.users on delete cascade,
  data       jsonb  not null default '{}',
  updated    bigint not null,
  synced_at  timestamptz not null default now()
);

create index if not exists decks_sync on public.decks (user_id, synced_at);
create index if not exists cards_sync on public.cards (user_id, synced_at);

-- Stamp the server time on every change, so devices with wrong clocks still sync.
create or replace function public.touch_synced_at() returns trigger
language plpgsql set search_path = '' as $$ begin new.synced_at := now(); return new; end $$;

drop trigger if exists decks_touch on public.decks;
drop trigger if exists cards_touch on public.cards;
drop trigger if exists stats_touch on public.stats;
create trigger decks_touch before insert or update on public.decks for each row execute function public.touch_synced_at();
create trigger cards_touch before insert or update on public.cards for each row execute function public.touch_synced_at();
create trigger stats_touch before insert or update on public.stats for each row execute function public.touch_synced_at();

alter table public.decks enable row level security;
alter table public.cards enable row level security;
alter table public.stats enable row level security;

drop policy if exists "own decks" on public.decks;
drop policy if exists "own cards" on public.cards;
drop policy if exists "own stats" on public.stats;
create policy "own decks" on public.decks for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own cards" on public.cards for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own stats" on public.stats for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- Let signed-in users (including anonymous ones) reach these tables through the API.
-- Row level security above still limits each person to their own rows.
revoke all on public.decks, public.cards, public.stats from anon;
grant select, insert, update, delete on public.decks, public.cards, public.stats to authenticated;

-- Music search answers kept for a day, so YouTube's small daily allowance goes further.
-- Only the music-search Edge Function (service role) reads and writes it; nobody else can.
create table if not exists public.music_search_cache (
  key text primary key,
  items jsonb not null,
  at timestamptz not null default now()
);
alter table public.music_search_cache enable row level security;
revoke all on public.music_search_cache from anon, authenticated;
