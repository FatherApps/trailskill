-- Module: results-import. Issue #1489.
-- A source can be preliminary (live times, unofficial). When the official
-- results of the same swim arrive through another provider they revise the
-- preliminary row instead of storing it twice. No value is written here: the
-- release runbook marks the preliminary source. Between two sources of the same
-- kind (both official or both preliminary) nothing changes.

alter table public.results_import_sources add column preliminary boolean not null default false;

-- The key of the result at the provider that saw the change, only for a change
-- that comes from the cross-provider match: "use the new value" stores the
-- revision under it. Null: the key of the changed row (same provider). It names
-- a result, never a person.
alter table public.imported_result_changes
  add column source_result_key text check (length(source_result_key) > 0);

-- One successor per row. Existing rows comply by construction: the unique key
-- (athlete, provider, key, revision) plus "same provider and key, revision =
-- previous + 1" never allowed two. A cross-provider revision needs it explicit.
create unique index imported_results_supersedes_id_idx on public.imported_results (supersedes_id);

-- As before, except that a revision of a row from a preliminary source may come
-- from another provider and key.
create or replace function public.imported_results_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  imp public.results_imports;
  prev public.imported_results;
begin
  select * into imp from public.results_imports where id = new.import_id;
  if not found or imp.athlete_id <> new.athlete_id or imp.provider <> new.provider then
    raise exception 'the result does not match its import' using errcode = '23514';
  end if;
  if new.supersedes_id is not null then
    select * into prev from public.imported_results where id = new.supersedes_id;
    if not found
       or prev.athlete_id <> new.athlete_id
       or prev.revision <> new.revision - 1
       or (
         (prev.provider <> new.provider or prev.source_result_key <> new.source_result_key)
         and not exists (
           select 1 from public.results_imports i
           join public.results_import_sources s on s.organization_id = i.organization_id
           where i.id = prev.import_id and s.preliminary
         )
       ) then
      raise exception 'the revision does not supersede the previous one' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

-- As before for a result this provider already stored. A result it has not
-- stored is first matched, for the same athlete, stroke, distance, pool and
-- date, with the current rows of the other kind of source (official with
-- preliminary): the same time pairs one to one and counts as a duplicate. With
-- exactly one such row and one incoming result, another time is a pending change
-- on the preliminary row (official import) or a duplicate (preliminary import).
-- Anything else is a new row.
create or replace function public.record_imported_results(
  athlete uuid, organization uuid, requested_by uuid, results jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  src_provider text;
  src_preliminary boolean;
  new_import_id uuid;
  item jsonb;
  v_key text;
  v_stroke text;
  v_distance text;
  v_pool text;
  v_hundredths int;
  v_swum_on date;
  v_competition text;
  cur public.imported_results;
  last_change public.imported_result_changes;
  candidate_count int;
  only_candidate uuid;
  equal_candidate uuid;
  paired uuid[] := '{}';
  affected int;
  inserted_count int := 0;
  duplicate_count int := 0;
  change_count int := 0;
begin
  if jsonb_typeof(record_imported_results.results) is distinct from 'array' then
    raise exception 'results must be an array' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(record_imported_results.athlete::text || ':results-import', 0));

  select s.provider, s.preliminary into src_provider, src_preliminary
  from public.results_import_sources s
  where s.organization_id = record_imported_results.organization;
  if not found then
    raise exception 'no results source for that organization' using errcode = '22023';
  end if;

  insert into public.results_imports (athlete_id, organization_id, provider, requested_by)
  values (
    record_imported_results.athlete, record_imported_results.organization,
    src_provider, record_imported_results.requested_by
  )
  returning id into new_import_id;

  for item in select value from jsonb_array_elements(record_imported_results.results) loop
    v_key := item ->> 'sourceResultKey';
    v_stroke := item ->> 'stroke';
    v_distance := item ->> 'distance';
    v_pool := item ->> 'pool';
    v_hundredths := (item ->> 'hundredths')::int;
    v_swum_on := (item ->> 'swumOn')::date;
    v_competition := item ->> 'competition';
    if coalesce(v_key, '') = '' or v_stroke is null or v_distance is null or v_pool is null or v_swum_on is null then
      raise exception 'an imported result needs a key, stroke, distance, pool and date' using errcode = '22023';
    end if;

    select * into cur
    from public.imported_results r
    where r.athlete_id = record_imported_results.athlete
      and r.provider = src_provider
      and r.source_result_key = v_key
    order by r.revision desc
    limit 1;

    if not found then
      -- This provider's result was already seen as a change of another row.
      if exists (
        select 1 from public.imported_result_changes c
        join public.results_imports i on i.id = c.import_id
        where c.athlete_id = record_imported_results.athlete
          and i.provider = src_provider
          and c.source_result_key = v_key
          and c.status in ('pending', 'kept_current')
          and c.stroke is not distinct from v_stroke
          and c.distance is not distinct from v_distance
          and c.pool is not distinct from v_pool
          and c.hundredths is not distinct from v_hundredths
          and c.swum_on is not distinct from v_swum_on
          and c.competition is not distinct from v_competition
      ) then
        duplicate_count := duplicate_count + 1;
        continue;
      end if;

      -- The current rows of the other kind of source for the same swim.
      select count(*),
             (array_agg(r.id))[1],
             (array_agg(r.id order by r.id) filter (
               where r.hundredths is not distinct from v_hundredths and r.id <> all (paired)
             ))[1]
      into candidate_count, only_candidate, equal_candidate
      from public.imported_results r
      join public.results_imports i on i.id = r.import_id
      join public.results_import_sources s on s.organization_id = i.organization_id
      where r.athlete_id = record_imported_results.athlete
        and r.provider <> src_provider
        and s.preliminary <> src_preliminary
        and r.stroke = v_stroke
        and r.distance = v_distance
        and r.pool = v_pool
        and r.swum_on = v_swum_on
        and not exists (select 1 from public.imported_results n where n.supersedes_id = r.id);

      if equal_candidate is not null then
        paired := paired || equal_candidate;
        duplicate_count := duplicate_count + 1;
        continue;
      end if;

      if candidate_count = 1 and 1 = (
        select count(distinct e.value ->> 'sourceResultKey')
        from jsonb_array_elements(record_imported_results.results) e
        where e.value ->> 'stroke' = v_stroke
          and e.value ->> 'distance' = v_distance
          and e.value ->> 'pool' = v_pool
          and (e.value ->> 'swumOn')::date = v_swum_on
      ) then
        if src_preliminary then
          duplicate_count := duplicate_count + 1;
          continue;
        end if;
        update public.imported_result_changes c
          set status = 'replaced', resolved_at = clock_timestamp()
          where c.athlete_id = record_imported_results.athlete
            and c.status = 'pending'
            and (
              c.imported_result_id = only_candidate
              or (c.source_result_key = v_key
                  and exists (select 1 from public.results_imports i where i.id = c.import_id and i.provider = src_provider))
            );
        insert into public.imported_result_changes
          (imported_result_id, athlete_id, import_id, source_result_key,
           stroke, distance, pool, hundredths, swum_on, competition)
        values
          (only_candidate, record_imported_results.athlete, new_import_id, v_key,
           v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition);
        change_count := change_count + 1;
        continue;
      end if;

      insert into public.imported_results
        (import_id, athlete_id, provider, source_result_key, stroke, distance, pool, hundredths, swum_on, competition)
      values
        (new_import_id, record_imported_results.athlete, src_provider, v_key,
         v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition)
      on conflict (athlete_id, provider, source_result_key, revision) do nothing;
      get diagnostics affected = row_count;
      if affected = 1 then
        inserted_count := inserted_count + 1;
        -- It has its own row now: a pending change under its key would store it twice.
        update public.imported_result_changes c
          set status = 'replaced', resolved_at = clock_timestamp()
          where c.athlete_id = record_imported_results.athlete
            and c.status = 'pending'
            and c.source_result_key = v_key
            and exists (select 1 from public.results_imports i where i.id = c.import_id and i.provider = src_provider);
      else
        duplicate_count := duplicate_count + 1;
      end if;
      continue;
    end if;

    -- A preliminary result never competes with the official one: not once the
    -- official revision replaced its row, nor while it waits for a choice.
    if src_preliminary and (
      exists (select 1 from public.imported_results n where n.supersedes_id = cur.id)
      or exists (
        select 1 from public.imported_result_changes c
        where c.imported_result_id = cur.id and c.status = 'pending' and c.source_result_key is not null
      )
    ) then
      duplicate_count := duplicate_count + 1;
      continue;
    end if;

    if cur.stroke is not distinct from v_stroke
       and cur.distance is not distinct from v_distance
       and cur.pool is not distinct from v_pool
       and cur.hundredths is not distinct from v_hundredths
       and cur.swum_on is not distinct from v_swum_on
       and cur.competition is not distinct from v_competition then
      duplicate_count := duplicate_count + 1;
      continue;
    end if;

    -- Different from the current revision: the source's latest known difference
    -- decides whether this one is new.
    select * into last_change
    from public.imported_result_changes c
    where c.imported_result_id = cur.id
    order by c.created_at desc, c.id desc
    limit 1;

    if found
       and last_change.status in ('pending', 'kept_current')
       and last_change.stroke is not distinct from v_stroke
       and last_change.distance is not distinct from v_distance
       and last_change.pool is not distinct from v_pool
       and last_change.hundredths is not distinct from v_hundredths
       and last_change.swum_on is not distinct from v_swum_on
       and last_change.competition is not distinct from v_competition then
      duplicate_count := duplicate_count + 1;
      continue;
    end if;

    update public.imported_result_changes c
      set status = 'replaced', resolved_at = clock_timestamp()
      where c.imported_result_id = cur.id and c.status = 'pending';

    insert into public.imported_result_changes
      (imported_result_id, athlete_id, import_id, stroke, distance, pool, hundredths, swum_on, competition)
    values
      (cur.id, record_imported_results.athlete, new_import_id,
       v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition);
    change_count := change_count + 1;
  end loop;

  return jsonb_build_object(
    'importId', new_import_id, 'inserted', inserted_count,
    'duplicates', duplicate_count, 'changes', change_count
  );
end;
$$;

-- As before, except that "use the new value" takes the provider from the import
-- that saw the change, and the key from the change when it carries one.
create or replace function public.resolve_imported_result_change(change uuid, choice text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  chg_athlete uuid;
  chg public.imported_result_changes;
  cur public.imported_results;
  new_id uuid;
begin
  if resolve_imported_result_change.choice is distinct from 'use_new'
     and resolve_imported_result_change.choice is distinct from 'keep_current' then
    raise exception 'choice must be use_new or keep_current' using errcode = '22023';
  end if;

  select c.athlete_id into chg_athlete from public.imported_result_changes c
  where c.id = resolve_imported_result_change.change;
  if uid is null
     or not found
     or not exists (
       select 1 from public.athlete_managers m
       where m.user_id = uid and m.athlete_id = chg_athlete
     ) then
    raise exception 'results import not allowed' using errcode = '42501';
  end if;

  -- The lock of record_imported_results (taken before any row lock, same order
  -- there): a concurrent refresh cannot attach a change to a revision that this
  -- call is superseding.
  perform pg_advisory_xact_lock(hashtextextended(chg_athlete::text || ':results-import', 0));

  select * into chg from public.imported_result_changes c
  where c.id = resolve_imported_result_change.change for update;
  if not found
     or not app.authorization_in_force_at(chg.athlete_id, 'import_official_results', 'infinity', 'infinity') then
    raise exception 'results import not allowed' using errcode = '42501';
  end if;
  if chg.status <> 'pending' then
    raise exception 'the change is already resolved' using errcode = '55000';
  end if;

  select * into cur from public.imported_results r where r.id = chg.imported_result_id;
  new_id := cur.id;

  if resolve_imported_result_change.choice = 'use_new' then
    insert into public.imported_results
      (import_id, athlete_id, provider, source_result_key, revision, supersedes_id,
       stroke, distance, pool, hundredths, swum_on, competition)
    values
      (chg.import_id, cur.athlete_id,
       (select i.provider from public.results_imports i where i.id = chg.import_id),
       coalesce(chg.source_result_key, cur.source_result_key), cur.revision + 1, cur.id,
       chg.stroke, chg.distance, chg.pool, chg.hundredths, chg.swum_on, chg.competition)
    returning id into new_id;
  end if;

  update public.imported_result_changes c
    set status = case when resolve_imported_result_change.choice = 'use_new' then 'used_new' else 'kept_current' end,
        resolved_by = uid,
        resolved_at = clock_timestamp()
    where c.id = chg.id;
  return new_id;
end;
$$;
