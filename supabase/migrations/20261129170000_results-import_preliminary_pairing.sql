-- Module: results-import. Issue #1499.
-- A preliminary value never replaces an official one. Only functions change; no
-- stored row is touched. A "cross change" is a change seen by an import of a
-- provider other than the one of its row: an official result on a preliminary row.

-- An equal-time pair made before this migration left no record, so a database
-- that already has preliminary results needs them looked at first.
do $$
begin
  if exists (
    select 1 from public.imported_results r
    join public.results_imports i on i.id = r.import_id
    join public.results_import_sources s on s.organization_id = i.organization_id
    where s.preliminary
  ) then
    raise exception 'preliminary results already stored: review them before this migration' using errcode = '55000';
  end if;
end;
$$;

-- The official results that claim a preliminary row: its cross changes that wait
-- for a choice or kept the row (an equal-time pair is one of the latter, with the
-- row's time). The claim ends once that result is stored as a row of its own.
create function app.imported_result_claims(result uuid)
returns table (provider text, source_result_key text, status text, hundredths int)
language sql
stable
security definer
set search_path = ''
as $$
  select i.provider, c.source_result_key, c.status, c.hundredths
  from public.imported_results r
  join public.imported_result_changes c on c.imported_result_id = r.id
  join public.results_imports i on i.id = c.import_id
  where r.id = result
    and i.provider <> r.provider
    and c.status in ('pending', 'kept_current')
    and not exists (
      select 1 from public.imported_results x
      where x.athlete_id = r.athlete_id and x.provider = i.provider and x.source_result_key = c.source_result_key
    )
$$;

revoke execute on function app.imported_result_claims(uuid) from public, anon, authenticated;

-- As in #1489, plus:
-- * an official result with the time of a preliminary row is recorded on it as a
--   change already resolved, and retires what waited there;
-- * a preliminary row claimed by one official result is no candidate for another,
--   and takes no preliminary correction once paired or waiting;
-- * a preliminary value the guardian rejected stays rejected whatever the official
--   source says afterwards;
-- * a preliminary result under a new key revises the one row of that swim that
--   waits for a choice (or already saw the key) instead of adding a second row.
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
  incoming_count int;
  seen boolean;
  seen_current boolean;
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
      -- A change waiting under this key with other values than these is stale,
      -- whatever happens to the result now: accepting it later would apply a
      -- value the source no longer reports, or store the swim twice.
      update public.imported_result_changes c
        set status = 'replaced', resolved_at = clock_timestamp()
        where c.athlete_id = record_imported_results.athlete
          and c.status = 'pending'
          and c.source_result_key = v_key
          and exists (select 1 from public.results_imports i where i.id = c.import_id and i.provider = src_provider)
          and (c.stroke, c.distance, c.pool, c.hundredths, c.swum_on, c.competition)
              is distinct from (v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition);

      -- This provider's result was already seen as a change of another row. Seen
      -- only on a superseded row, it may still pair with the current one below.
      select count(*) > 0,
             coalesce(bool_or(not exists (
               select 1 from public.imported_results n where n.supersedes_id = c.imported_result_id
             )), false)
      into seen, seen_current
      from public.imported_result_changes c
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
        and c.competition is not distinct from v_competition;
      if seen_current then
        duplicate_count := duplicate_count + 1;
        continue;
      end if;

      -- The current rows this result may be: those of the other kind of source
      -- for the same swim (for an official one, not claimed by another official
      -- result) and, for a preliminary one, its provider's claimed rows.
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
        and r.stroke = v_stroke
        and r.distance = v_distance
        and r.pool = v_pool
        and r.swum_on = v_swum_on
        and not exists (select 1 from public.imported_results n where n.supersedes_id = r.id)
        and (
          (
            r.provider <> src_provider
            and s.preliminary <> src_preliminary
            and (src_preliminary or not exists (
              select 1 from app.imported_result_claims(r.id) k
              where (k.provider, k.source_result_key) is distinct from (src_provider, v_key)
            ))
          )
          or (
            src_preliminary
            and r.provider = src_provider
            and exists (select 1 from app.imported_result_claims(r.id))
          )
        );

      if equal_candidate is not null then
        if src_preliminary then
          paired := paired || equal_candidate;
        else
          -- The record of the pair; what waited on the row is stale now.
          update public.imported_result_changes c
            set status = 'replaced', resolved_at = clock_timestamp()
            where c.imported_result_id = equal_candidate and c.status = 'pending';
          insert into public.imported_result_changes
            (imported_result_id, athlete_id, import_id, source_result_key,
             stroke, distance, pool, hundredths, swum_on, competition, status, resolved_at)
          values
            (equal_candidate, record_imported_results.athlete, new_import_id, v_key,
             v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition,
             'kept_current', clock_timestamp());
        end if;
        duplicate_count := duplicate_count + 1;
        continue;
      end if;

      if seen then
        duplicate_count := duplicate_count + 1;
        continue;
      end if;

      select count(distinct e.value ->> 'sourceResultKey') into incoming_count
      from jsonb_array_elements(record_imported_results.results) e
      where e.value ->> 'stroke' = v_stroke
        and e.value ->> 'distance' = v_distance
        and e.value ->> 'pool' = v_pool
        and (e.value ->> 'swumOn')::date = v_swum_on;

      if candidate_count = 1 and incoming_count = 1 then
        if src_preliminary then
          duplicate_count := duplicate_count + 1;
          continue;
        end if;
        update public.imported_result_changes c
          set status = 'replaced', resolved_at = clock_timestamp()
          where c.imported_result_id = only_candidate and c.status = 'pending';
        insert into public.imported_result_changes
          (imported_result_id, athlete_id, import_id, source_result_key,
           stroke, distance, pool, hundredths, swum_on, competition)
        values
          (only_candidate, record_imported_results.athlete, new_import_id, v_key,
           v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition);
        change_count := change_count + 1;
        continue;
      end if;

      -- A preliminary source changed the key of a result: the one unclaimed row
      -- of the swim that waits for a choice, or already saw this key, is it.
      if src_preliminary and incoming_count = 1 then
        select count(*), (array_agg(r.id))[1]
        into candidate_count, only_candidate
        from public.imported_results r
        where r.athlete_id = record_imported_results.athlete
          and r.provider = src_provider
          and r.stroke = v_stroke
          and r.distance = v_distance
          and r.pool = v_pool
          and r.swum_on = v_swum_on
          and not exists (select 1 from public.imported_results n where n.supersedes_id = r.id)
          and not exists (select 1 from app.imported_result_claims(r.id))
          and exists (
            select 1 from public.imported_result_changes c
            join public.results_imports i on i.id = c.import_id
            where c.imported_result_id = r.id
              and i.provider = src_provider
              and (c.status = 'pending' or c.source_result_key = v_key)
          );

        if candidate_count = 1 then
          select * into cur from public.imported_results r where r.id = only_candidate;
          update public.imported_result_changes c
            set status = 'replaced', resolved_at = clock_timestamp()
            where c.imported_result_id = cur.id and c.status = 'pending';
          -- With the row's own values there is nothing to ask: the change is
          -- stored resolved, so the new key is known from now on.
          if cur.hundredths is not distinct from v_hundredths
             and cur.competition is not distinct from v_competition then
            insert into public.imported_result_changes
              (imported_result_id, athlete_id, import_id, source_result_key,
               stroke, distance, pool, hundredths, swum_on, competition, status, resolved_at)
            values
              (cur.id, record_imported_results.athlete, new_import_id, v_key,
               v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition,
               'kept_current', clock_timestamp());
            duplicate_count := duplicate_count + 1;
          else
            insert into public.imported_result_changes
              (imported_result_id, athlete_id, import_id, source_result_key,
               stroke, distance, pool, hundredths, swum_on, competition)
            values
              (cur.id, record_imported_results.athlete, new_import_id, v_key,
               v_stroke, v_distance, v_pool, v_hundredths, v_swum_on, v_competition);
            change_count := change_count + 1;
          end if;
          continue;
        end if;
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
      else
        duplicate_count := duplicate_count + 1;
      end if;
      continue;
    end if;

    -- A preliminary result never competes with the official one: not once the
    -- official revision replaced its row, not while it waits for a choice, and
    -- not once the two paired with the same time.
    if src_preliminary and (
      exists (select 1 from public.imported_results n where n.supersedes_id = cur.id)
      or exists (
        select 1 from app.imported_result_claims(cur.id) k
        where k.status = 'pending' or k.hundredths is not distinct from cur.hundredths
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

    -- Different from the current revision: the source's own latest known
    -- difference decides whether this one is new. For a preliminary source, a
    -- change that something else replaced was never decided and does not count.
    select c.* into last_change
    from public.imported_result_changes c
    join public.results_imports i on i.id = c.import_id
    where c.imported_result_id = cur.id and i.provider = src_provider
      and (not src_preliminary or c.status <> 'replaced')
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
