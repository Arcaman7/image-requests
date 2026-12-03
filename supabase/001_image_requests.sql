create table public.image_requests (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  prompt text not null check (char_length(btrim(prompt)) between 1 and 4000),
  input_path text,
  result_path text,
  status text not null default 'pending' check (status in ('draft','pending','processing','done','failed')),
  created_at timestamptz not null default now(),
  constraint image_request_input_path check (input_path is null or input_path ~ ('^'||owner_id::text||'/'||id::text||'[.](jpg|jpeg|png|webp|pdf|txt)$'))
);
create index image_requests_owner_time on public.image_requests (owner_id,created_at desc);
create index image_requests_pending on public.image_requests (created_at) where status='pending';
alter table public.image_requests enable row level security;
revoke all on public.image_requests from anon, authenticated;
grant select on public.image_requests to authenticated;
grant insert (id,prompt,input_path,status), update (status) on public.image_requests to authenticated;
grant all on public.image_requests to service_role;
create policy image_request_read on public.image_requests for select to authenticated using ((select auth.uid())=owner_id);
create policy image_request_submit on public.image_requests for insert to authenticated with check (
  (select auth.uid())=owner_id and result_path is null and
  ((status='draft' and input_path is not null) or (status='pending' and input_path is null))
);
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values
 ('image-request-inputs','image-request-inputs',false,10485760,array['image/png','image/jpeg','image/webp','application/pdf','text/plain']),
 ('image-request-results','image-request-results',false,10485760,array['image/png','image/jpeg','image/webp']);
create policy image_request_input_upload on storage.objects for insert to authenticated with check (
 bucket_id='image-request-inputs' and exists (
  select 1 from public.image_requests r where r.owner_id=(select auth.uid()) and r.input_path=name and r.status='draft'
 )
);
create policy image_request_input_read on storage.objects for select to authenticated using (
 bucket_id='image-request-inputs' and (storage.foldername(name))[1]=(select auth.uid())::text
);
create policy image_request_result_read on storage.objects for select to authenticated using (
 bucket_id='image-request-results' and (storage.foldername(name))[1]=(select auth.uid())::text
);
create policy image_request_confirm_upload on public.image_requests for update to authenticated
 using (owner_id=(select auth.uid()) and status='draft') with check (
 owner_id=(select auth.uid()) and status='pending' and exists (
   select 1 from storage.objects o where o.bucket_id='image-request-inputs' and o.name=input_path
 )
);
create function public.limit_image_requests() returns trigger language plpgsql set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.owner_id::text,0));
  if (select count(*) from public.image_requests r where r.owner_id=new.owner_id and r.created_at >= now()-interval '24 hours') >= 10 then
    raise exception 'daily_request_limit';
  end if;
  return new;
end;
$$;
revoke all on function public.limit_image_requests() from public, anon, authenticated;
create trigger image_request_limit before insert on public.image_requests for each row execute function public.limit_image_requests();
