-- Add numbered extra attachments without breaking existing single-file clients.
alter table public.image_requests
  add column extra_input_paths text[] not null default '{}'::text[],
  add constraint image_request_extra_paths check (
    cardinality(extra_input_paths) <= 4 and
    (cardinality(extra_input_paths)=0 or (
      input_path is not null and array_ndims(extra_input_paths)=1 and
      array_lower(extra_input_paths,1)=1 and array_position(extra_input_paths,null) is null and
      (cardinality(extra_input_paths)<1 or extra_input_paths[1] ~ ('^'||owner_id::text||'/'||id::text||'-2[.](jpg|jpeg|png|webp|pdf|txt)$')) and
      (cardinality(extra_input_paths)<2 or extra_input_paths[2] ~ ('^'||owner_id::text||'/'||id::text||'-3[.](jpg|jpeg|png|webp|pdf|txt)$')) and
      (cardinality(extra_input_paths)<3 or extra_input_paths[3] ~ ('^'||owner_id::text||'/'||id::text||'-4[.](jpg|jpeg|png|webp|pdf|txt)$')) and
      (cardinality(extra_input_paths)<4 or extra_input_paths[4] ~ ('^'||owner_id::text||'/'||id::text||'-5[.](jpg|jpeg|png|webp|pdf|txt)$'))
    ))
  );
grant insert (extra_input_paths) on public.image_requests to authenticated;

alter policy image_request_input_upload on storage.objects with check (
  bucket_id='image-request-inputs' and exists (
    select 1 from public.image_requests r where r.owner_id=(select auth.uid())
      and r.status='draft' and (objects.name=r.input_path or objects.name=any(r.extra_input_paths))
  )
);
alter policy image_request_confirm_upload on public.image_requests with check (
  owner_id=(select auth.uid()) and status='pending' and input_path is not null and not exists (
    select from unnest(array_prepend(input_path,extra_input_paths)) as f(expected_path)
      where not exists (select from storage.objects o where o.bucket_id='image-request-inputs' and o.name=f.expected_path)
  )
);

CREATE OR REPLACE FUNCTION bureau_private.can_access_job_file(b text, n text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select exists(select 1 from bureau_private.queue_worker w where w.user_id=(select auth.uid())) and
 exists(select 1 from public.image_requests q where q.status='processing' and q.worker_until>now() and
  ((b='image-request-inputs' and (n=q.input_path or n=any(q.extra_input_paths))) or
   (b='image-request-results' and n=q.owner_id::text||'/'||q.id::text||'.png')));
$function$;

CREATE OR REPLACE FUNCTION bureau_private.claim_job()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare q public.image_requests;
begin
 if not exists(select 1 from bureau_private.queue_worker w where w.user_id=(select auth.uid())) then
  raise exception 'not a queue worker' using errcode='42501';
 end if;
 if not pg_catalog.pg_try_advisory_xact_lock(128007440,97153) then return null; end if;
 select r.* into q from public.image_requests r where r.status='processing'
  and (r.worker_until is null or r.worker_until<=now()) and exists(select from storage.objects s
   where s.bucket_id='image-request-results' and s.name=r.owner_id::text||'/'||r.id::text||'.png'
   and (s.metadata->>'size')::bigint>0)
  order by r.created_at,r.id limit 1 for update of r;
 if found then
  update public.image_requests r set result_path=q.owner_id::text||'/'||q.id::text||'.png', status='done',worker_until=null,worker_lease=null where r.id=q.id;
  return pg_catalog.jsonb_build_object('recovered',true,'id',q.id);
 end if;
 update public.image_requests r set status=case when r.worker_attempts>=2 then 'failed' else 'pending' end,
  worker_until=null,worker_lease=null
  where r.status='processing' and (r.worker_until is null or r.worker_until<=now());
 if exists(select from public.image_requests where status='processing') then return null; end if;
 if (select count(*) from public.image_requests where worker_started_at>now()-interval '24 hours')>=6 then return null; end if;
 select r.* into q from public.image_requests r where r.status='pending' and r.worker_attempts<2
  and not exists(select from bureau_private.queue_worker w where w.user_id=r.owner_id)
  order by r.created_at,r.id limit 1 for update of r skip locked;
 if not found then return null; end if;
 update public.image_requests r set status='processing',worker_lease=pg_catalog.gen_random_uuid(),
  worker_until=now()+interval '20 minutes', worker_attempts=r.worker_attempts+1,worker_started_at=now()
  where r.id=q.id returning * into q;
 return pg_catalog.jsonb_build_object('id',q.id,'lease',q.worker_lease,'prompt',q.prompt,'input_path',q.input_path,'extra_input_paths',q.extra_input_paths,
  'result_path',q.owner_id::text||'/'||q.id::text||'.png');
end;
$function$;

