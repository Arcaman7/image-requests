-- Write-only diagnostics for request owners; read from the Supabase dashboard.
create table public.image_request_events (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.image_requests(id) on delete cascade,
  recorded_at timestamptz not null default clock_timestamp(),
  event text not null,
  attempt_id uuid,
  step smallint,
  attachment_no smallint,
  error_kind text,
  http_status smallint,
  previous_status text,
  request_status text,
  constraint event_shape check (
    (attempt_id is null and step is null and attachment_no is null and error_kind is null and http_status is null and
     request_status is not null and request_status in ('draft','pending','processing','done','failed') and
     ((event = 'request_created' and previous_status is null) or
      (event = 'status_changed' and previous_status is not null and previous_status in ('draft','pending','processing','done','failed') and previous_status <> request_status)))
    or
    (attempt_id is not null and step is not null and step between 1 and 32 and
     previous_status is null and request_status is null and
     ((event in ('submission_started','submission_resumed','confirmation_started','confirmation_failed') and attachment_no is null) or
      (event in ('file_read_started','file_upload_started','file_uploaded','file_failed') and attachment_no is not null and attachment_no between 1 and 5)) and
     ((event in ('file_failed','confirmation_failed') and error_kind is not null and error_kind in
       ('http','timeout','network_or_cors','file_read','session','not_confirmed','unknown')) or
      (event not in ('file_failed','confirmation_failed') and error_kind is null)) and
     (http_status is null or (error_kind is not null and error_kind = 'http' and http_status between 400 and 599)))
  ),
  unique (request_id, attempt_id, step)
);
create index image_request_events_timeline on public.image_request_events(request_id, recorded_at, id);
alter table public.image_request_events enable row level security;
revoke all on public.image_request_events from public, anon, authenticated;
revoke all on sequence public.image_request_events_id_seq from public, anon, authenticated;
grant usage on sequence public.image_request_events_id_seq to authenticated;
grant insert (request_id,event,attempt_id,step,attachment_no,error_kind,http_status)
  on public.image_request_events to authenticated;
create policy image_request_events_owner_insert on public.image_request_events for insert to authenticated
  with check (
    attempt_id is not null and exists (
      select 1 from public.image_requests r where r.id = request_id and r.owner_id = (select auth.uid())
    )
  );

-- Bound browser telemetry per request without granting the browser read access.
create function bureau_private.cap_image_request_events() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from public.image_requests r where r.id=new.request_id and r.owner_id=(select auth.uid())
  ) then
    return new; -- normal RLS denial
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.request_id::text, 617411));
  if (select count(*) from public.image_request_events e where e.request_id=new.request_id and e.attempt_id is not null) >= 160 then
    return null;
  end if;
  return new;
end;
$$;
revoke all on function bureau_private.cap_image_request_events() from public, anon, authenticated;
create trigger cap_image_request_browser_events before insert on public.image_request_events
  for each row when (new.attempt_id is not null) execute function bureau_private.cap_image_request_events();

-- Status changes are server-side facts, independent of the browser and queue worker.
create function bureau_private.audit_image_request_status() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if TG_OP='INSERT' then
    insert into public.image_request_events(request_id,event,request_status)
      values(new.id,'request_created',new.status);
  elsif new.status is distinct from old.status then
    insert into public.image_request_events(request_id,event,previous_status,request_status)
      values(new.id,'status_changed',old.status,new.status);
  end if;
  return new;
exception when others then
  raise warning 'Image request status audit unavailable (SQLSTATE %)', SQLSTATE;
  return new;
end;
$$;
revoke all on function bureau_private.audit_image_request_status() from public, anon, authenticated;
create trigger audit_image_request_status after insert or update of status on public.image_requests
  for each row execute function bureau_private.audit_image_request_status();
