-- Match reschedule and postpone (rain, ground, teams' request).
-- * matches.status can be 'postponed': still to be played, new date to come.
-- * matches.schedule_note: a short line the fixtures show, e.g. "Moved from 3 Dec (rain)".
-- * notify_followers accepts ev 'schedule' so followers hear about a new date or a postponement.
-- Paste into Supabase: SQL Editor -> New query -> Run. Safe to run more than once.

alter table public.matches drop constraint if exists matches_status_check;
alter table public.matches add constraint matches_status_check
  check (status in ('scheduled', 'live', 'done', 'abandoned', 'postponed'));

alter table public.matches add column if not exists schedule_note text;
alter table public.matches drop constraint if exists matches_schedule_note_len;
alter table public.matches add constraint matches_schedule_note_len check (schedule_note is null or char_length(schedule_note) <= 160);

create or replace function public.notify_followers(m uuid, ev text, title text, body text, key text)
returns int
language plpgsql security definer set search_path = public as $$
declare
  mt public.matches;
  n int;
begin
  select * into mt from public.matches where id = m;
  if not found then raise exception 'Match not found.' using errcode = 'no_data_found'; end if;
  if not public.can_score(m) then
    raise exception 'Only the scorers of this match can send live alerts.' using errcode = 'insufficient_privilege';
  end if;
  if ev not in ('start', 'wicket', 'milestone', 'innings', 'result', 'schedule') then raise exception 'Unknown alert.' using errcode = 'check_violation'; end if;

  insert into public.notifications (user_id, kind, title, body, data, dedupe)
  select distinct f.user_id, 'live', left(title, 120), left(coalesce(body, ''), 300),
    jsonb_build_object('match', m, 'tournament', mt.tournament_id, 'ev', ev),
    'live:' || m || ':' || left(coalesce(key, ev), 60)
  from public.follows f
  where ((f.kind = 'match' and f.target = m)
      or (f.kind = 'team' and f.target in (mt.team1_id, mt.team2_id))
      or (f.kind = 'tournament' and f.target = mt.tournament_id))
    and f.user_id <> (select auth.uid())
  on conflict (user_id, dedupe) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

revoke execute on function public.notify_followers(uuid, text, text, text, text) from public, anon;
grant execute on function public.notify_followers(uuid, text, text, text, text) to authenticated;
