-- Preliminary sources and cross-provider matching on import (issue #1489): an
-- official row recognises the preliminary row of the same athlete, stroke,
-- distance, pool and date (same time: duplicate; other time: pending change), a
-- preliminary row that matches an official one is skipped, rows of equal time
-- are paired first, nothing changes between two non-preliminary providers, and
-- only a preliminary row may be superseded by another provider. All users and
-- data here are synthetic.
begin;
create extension if not exists pgtap with schema extensions;
select plan(46);

insert into auth.users (id, email) values
  ('14890000-0000-4000-8000-0000000000a1', 'preliminary-guardian@example.test');
insert into public.athletes (id, first_name, last_name) values
  ('14890000-0000-4000-8000-0000000000e1', 'Athlete', 'Cross');
insert into public.athlete_managers (user_id, athlete_id, relation) values
  ('14890000-0000-4000-8000-0000000000a1', '14890000-0000-4000-8000-0000000000e1', 'guardian');
insert into public.authorization_texts (id, purpose, version, language, body) values
  ('14890000-0000-4000-8000-0000000000f1', 'import_official_results', 1, 'en-US', 'Synthetic import text v1');
insert into public.authorizations (athlete_id, purpose, text_id, accepted_at, user_id) values
  ('14890000-0000-4000-8000-0000000000e1', 'import_official_results', '14890000-0000-4000-8000-0000000000f1', '2026-10-01 10:00:00+00', '14890000-0000-4000-8000-0000000000a1');

-- Four sources: P preliminary, O and Q official, R a second preliminary one.
insert into public.organizations (id, type, country_code, name) values
  ('14890000-0000-4000-8000-0000000000b1', 'federation', 'ZZ', 'Federation Live'),
  ('14890000-0000-4000-8000-0000000000b2', 'federation', 'ZZ', 'Federation Official'),
  ('14890000-0000-4000-8000-0000000000b3', 'federation', 'ZZ', 'Federation Other'),
  ('14890000-0000-4000-8000-0000000000b4', 'federation', 'ZZ', 'Federation Live Two');
insert into public.results_import_sources (organization_id, provider) values
  ('14890000-0000-4000-8000-0000000000b1', 'zz-live'),
  ('14890000-0000-4000-8000-0000000000b2', 'zz-official'),
  ('14890000-0000-4000-8000-0000000000b3', 'zz-other'),
  ('14890000-0000-4000-8000-0000000000b4', 'zz-live-two');

select col_type_is('public', 'results_import_sources', 'preliminary', 'boolean', 'a source says whether it is preliminary');
select col_not_null('public', 'results_import_sources', 'preliminary', 'preliminary is never unknown');
select col_default_is('public', 'results_import_sources', 'preliminary', 'false', 'so a source that existed before is not preliminary');
select is(
  (select count(*) from public.results_import_sources where preliminary),
  0::bigint,
  'every source, existing and new, starts as not preliminary'
);
update public.results_import_sources set preliminary = true
  where provider in ('zz-live', 'zz-live-two');

-- One result of athlete e1. The date tells the scenarios apart.
create function pg_temp.res(key text, swum_on date, hundredths int, competition text default 'Synthetic Meet')
returns jsonb language sql as $$
  select jsonb_build_object(
    'sourceResultKey', key, 'stroke', 'FR', 'distance', '50m', 'pool', 'SCM',
    'hundredths', hundredths, 'swumOn', swum_on, 'competition', competition)
$$;
-- Imports through source b<n>; returns the counters without the import id.
create function pg_temp.imp(source int, variadic rows jsonb[])
returns jsonb language sql as $$
  select public.record_imported_results(
    '14890000-0000-4000-8000-0000000000e1',
    ('14890000-0000-4000-8000-0000000000b' || source)::uuid,
    '14890000-0000-4000-8000-0000000000a1',
    to_jsonb(rows)) - 'importId'
$$;
create function pg_temp.counts(inserted int, duplicates int, changes int)
returns jsonb language sql as $$
  select jsonb_build_object('inserted', inserted, 'duplicates', duplicates, 'changes', changes)
$$;
-- What the app shows for a date: the rows nothing supersedes.
create function pg_temp.visible(day date)
returns text language sql as $$
  select coalesce(string_agg(r.provider || ':' || r.source_result_key || ':' || r.hundredths, ' ' order by r.provider, r.source_result_key), '')
  from public.imported_results r
  where r.athlete_id = '14890000-0000-4000-8000-0000000000e1' and r.swum_on = day
    and not exists (select 1 from public.imported_results n where n.supersedes_id = r.id)
$$;
create function pg_temp.pending(day date)
returns uuid language sql as $$
  select c.id from public.imported_result_changes c
  where c.athlete_id = '14890000-0000-4000-8000-0000000000e1' and c.swum_on = day and c.status = 'pending'
$$;

-- 1. Official row, same time as the only preliminary row: a duplicate, even
-- when the competition is named differently.
select pg_temp.imp(1, pg_temp.res('p-1', '2026-09-01', 3000, 'Live Name'));
select is(pg_temp.imp(2, pg_temp.res('o-1', '2026-09-01', 3000)), pg_temp.counts(0, 1, 0),
  'an official row with the time of the preliminary row is a duplicate');
select is(pg_temp.visible('2026-09-01'), 'zz-live:p-1:3000', 'and creates no visible row');

-- 2. Official row, another time: a pending change on the preliminary row.
select pg_temp.imp(1, pg_temp.res('p-2', '2026-09-02', 3100));
select is(pg_temp.imp(2, pg_temp.res('o-2', '2026-09-02', 3090)), pg_temp.counts(0, 0, 1),
  'an official row with another time becomes a pending change');
select is(
  (select r.source_result_key || ' ' || c.source_result_key || ' ' || c.hundredths
   from public.imported_result_changes c join public.imported_results r on r.id = c.imported_result_id
   where c.id = pg_temp.pending('2026-09-02')),
  'p-2 o-2 3090',
  'on the preliminary row, keeping the key of the official result');
select is(pg_temp.imp(2, pg_temp.res('o-2', '2026-09-02', 3090)), pg_temp.counts(0, 1, 0),
  'the same official import again is a duplicate');
select is(pg_temp.imp(1, pg_temp.res('p-2', '2026-09-02', 3110)), pg_temp.counts(0, 1, 0),
  'a preliminary correction does not replace the pending official change');
select set_config('app.change', pg_temp.pending('2026-09-02')::text, true);

set local role authenticated;
set local request.jwt.claims = '{"sub": "14890000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
select lives_ok(
  format($$ select public.resolve_imported_result_change(%L, 'use_new') $$, current_setting('app.change')),
  'use_new accepts the official result');
reset role;

select is(pg_temp.visible('2026-09-02'), 'zz-official:o-2:3090', 'the official revision is the current one');
select is(
  (select r.revision || ' ' || p.source_result_key from public.imported_results r
   join public.imported_results p on p.id = r.supersedes_id where r.source_result_key = 'o-2'),
  '2 p-2',
  'as revision 2 of the preliminary row');
select is(pg_temp.imp(2, pg_temp.res('o-2', '2026-09-02', 3090)), pg_temp.counts(0, 1, 0),
  'the official import after accepting is a duplicate');
select is(pg_temp.imp(1, pg_temp.res('p-2', '2026-09-02', 3100)), pg_temp.counts(0, 1, 0),
  'the superseded preliminary row is a duplicate');
select is(pg_temp.imp(1, pg_temp.res('p-2', '2026-09-02', 3120)), pg_temp.counts(0, 1, 0),
  'also when the preliminary source changes it later');
select is(pg_temp.visible('2026-09-02'), 'zz-official:o-2:3090', 'and the official row stays alone');

-- 3. Preliminary row that matches an official one: skipped.
select pg_temp.imp(2, pg_temp.res('o-3', '2026-09-03', 3200));
select is(pg_temp.imp(1, pg_temp.res('p-3', '2026-09-03', 3250)), pg_temp.counts(0, 1, 0),
  'a preliminary row that matches an official row is a duplicate');
select is(pg_temp.visible('2026-09-03'), 'zz-official:o-3:3200', 'and is not stored');

-- 4. Two preliminary candidates: equal time pairs first, the rest is new.
select pg_temp.imp(1, pg_temp.res('p-4a', '2026-09-04', 3300), pg_temp.res('p-4b', '2026-09-04', 3400));
select is(
  pg_temp.imp(2, pg_temp.res('o-4x', '2026-09-04', 3390), pg_temp.res('o-4b', '2026-09-04', 3400)),
  pg_temp.counts(1, 1, 0),
  'with two candidates the equal time pairs and the other row is new');
select is(pg_temp.visible('2026-09-04'), 'zz-live:p-4a:3300 zz-live:p-4b:3400 zz-official:o-4x:3390',
  'no pending change guesses which candidate it was');
select is(
  pg_temp.imp(2, pg_temp.res('o-4x', '2026-09-04', 3390), pg_temp.res('o-4b', '2026-09-04', 3400)),
  pg_temp.counts(0, 2, 0),
  'and importing again changes nothing');
select pg_temp.imp(1, pg_temp.res('p-12a', '2026-09-12', 3300), pg_temp.res('p-12b', '2026-09-12', 3400));
select is(pg_temp.imp(2, pg_temp.res('o-12', '2026-09-12', 3390)), pg_temp.counts(1, 0, 0),
  'one official row of another time against two candidates is new, not a change');

-- 5. One candidate, two official rows: the equal time takes it, whatever the order.
select pg_temp.imp(1, pg_temp.res('p-5', '2026-09-05', 3500));
select is(
  pg_temp.imp(2, pg_temp.res('o-5x', '2026-09-05', 3600), pg_temp.res('o-5', '2026-09-05', 3500)),
  pg_temp.counts(1, 1, 0),
  'the leftover of a paired candidate is new, not a change of it');
select pg_temp.imp(1, pg_temp.res('p-13', '2026-09-13', 3500));
select is(
  pg_temp.imp(2, pg_temp.res('o-13a', '2026-09-13', 3490), pg_temp.res('o-13b', '2026-09-13', 3480)),
  pg_temp.counts(2, 0, 0),
  'two official rows of other times against one candidate are both new');

-- 6. The preliminary side pairs the same way.
select pg_temp.imp(2, pg_temp.res('o-6a', '2026-09-06', 3700), pg_temp.res('o-6b', '2026-09-06', 3800));
select is(
  pg_temp.imp(1, pg_temp.res('p-6x', '2026-09-06', 3790), pg_temp.res('p-6b', '2026-09-06', 3800)),
  pg_temp.counts(1, 1, 0),
  'with two official candidates a preliminary row of another time is new');
select pg_temp.imp(2, pg_temp.res('o-14', '2026-09-14', 3700));
select is(
  pg_temp.imp(1, pg_temp.res('p-14a', '2026-09-14', 3690), pg_temp.res('p-14b', '2026-09-14', 3680)),
  pg_temp.counts(2, 0, 0),
  'two preliminary rows of other times against one official row are both new');

-- 7. A kept change is not asked again.
select pg_temp.imp(1, pg_temp.res('p-7', '2026-09-07', 3900));
select pg_temp.imp(2, pg_temp.res('o-7', '2026-09-07', 3890));
select set_config('app.change', pg_temp.pending('2026-09-07')::text, true);
set local role authenticated;
set local request.jwt.claims = '{"sub": "14890000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
select public.resolve_imported_result_change(current_setting('app.change')::uuid, 'keep_current');
reset role;
select is(pg_temp.imp(2, pg_temp.res('o-7', '2026-09-07', 3890)), pg_temp.counts(0, 1, 0),
  'the kept official time is a duplicate');
select is(pg_temp.visible('2026-09-07'), 'zz-live:p-7:3900', 'and the preliminary row stays');

-- 8. A key that ends up inserted as its own row retires its cross change.
select pg_temp.imp(1, pg_temp.res('p-8', '2026-09-08', 4000));
select pg_temp.imp(2, pg_temp.res('o-8', '2026-09-08', 3990));
select set_config('app.change', pg_temp.pending('2026-09-08')::text, true);
select is(pg_temp.imp(2, pg_temp.res('o-8', '2026-09-09', 3990)), pg_temp.counts(1, 0, 0),
  'the official result moved to another date is a new row');
select is(
  (select status from public.imported_result_changes where id = current_setting('app.change')::uuid),
  'replaced',
  'and its pending change on the preliminary row is replaced');
select pg_temp.imp(1, pg_temp.res('p-15', '2026-09-15', 4000));
select pg_temp.imp(1, pg_temp.res('p-16', '2026-09-16', 4000));
select pg_temp.imp(2, pg_temp.res('o-15', '2026-09-15', 3990));
select set_config('app.change', pg_temp.pending('2026-09-15')::text, true);
select is(pg_temp.imp(2, pg_temp.res('o-15', '2026-09-16', 3990)), pg_temp.counts(0, 0, 1),
  'the official result moved onto another preliminary row is a change of that row');
select is(
  (select status from public.imported_result_changes where id = current_setting('app.change')::uuid),
  'replaced',
  'and one result never waits on two rows');

-- A correction that pairs by equal time retires the change the key was waiting on.
select pg_temp.imp(1, pg_temp.res('p-17', '2026-09-17', 4000));
select pg_temp.imp(1, pg_temp.res('p-18', '2026-09-18', 3990));
select pg_temp.imp(2, pg_temp.res('o-17', '2026-09-17', 3990));
select set_config('app.change', pg_temp.pending('2026-09-17')::text, true);
select pg_temp.imp(2, pg_temp.res('o-17', '2026-09-18', 3990));
select is(
  (select status from public.imported_result_changes where id = current_setting('app.change')::uuid),
  'replaced',
  'moved onto an equal time of another row, the old change is retired');
select pg_temp.imp(1, pg_temp.res('p-19', '2026-09-19', 4000));
select pg_temp.imp(2, pg_temp.res('o-19', '2026-09-19', 3990));
select set_config('app.change', pg_temp.pending('2026-09-19')::text, true);
select pg_temp.imp(2, pg_temp.res('o-19', '2026-09-19', 4000));
select is(
  (select status from public.imported_result_changes where id = current_setting('app.change')::uuid),
  'replaced',
  'and so is it when the result goes back to the preliminary time');
select pg_temp.imp(1, pg_temp.res('p-20', '2026-09-20', 4000));
select is(
  pg_temp.imp(2, pg_temp.res('o-20a', '2026-09-20', 4000), pg_temp.res('o-20b', '2026-09-20', 4000)),
  pg_temp.counts(1, 1, 0),
  'a candidate pairs with one row only');

-- 9. Two non-preliminary providers, and two preliminary ones: as before.
select pg_temp.imp(2, pg_temp.res('o-10', '2026-09-10', 4100));
select is(pg_temp.imp(3, pg_temp.res('q-10', '2026-09-10', 4100)), pg_temp.counts(1, 0, 0),
  'two official providers with the same time store two rows');
select is(pg_temp.imp(3, pg_temp.res('q-10b', '2026-09-10', 4090)), pg_temp.counts(1, 0, 0),
  'and with another time too, without a pending change');
select pg_temp.imp(1, pg_temp.res('p-11', '2026-09-11', 4200));
select is(pg_temp.imp(4, pg_temp.res('r-11', '2026-09-11', 4200)), pg_temp.counts(1, 0, 0),
  'two preliminary providers store two rows');

-- 10. Only a preliminary row may be superseded by another provider or key.
create function pg_temp.supersede(key text, source int, new_key text, step int default 1)
returns void language sql as $$
  with imp as (
    insert into public.results_imports (athlete_id, organization_id, provider, requested_by)
    select '14890000-0000-4000-8000-0000000000e1', s.organization_id, s.provider, '14890000-0000-4000-8000-0000000000a1'
    from public.results_import_sources s
    where s.organization_id = ('14890000-0000-4000-8000-0000000000b' || source)::uuid
    returning id, athlete_id, provider
  )
  insert into public.imported_results
    (import_id, athlete_id, provider, source_result_key, revision, supersedes_id, stroke, distance, pool, hundredths, swum_on)
  select imp.id, imp.athlete_id, imp.provider, new_key, r.revision + step, r.id, r.stroke, r.distance, r.pool, 1, r.swum_on
  from imp, public.imported_results r where r.source_result_key = key
$$;
select throws_ok($$ select pg_temp.supersede('o-10', 3, 'q-forged') $$, '23514', null,
  'another provider cannot supersede a non-preliminary row');
select throws_ok($$ select pg_temp.supersede('o-10', 2, 'o-forged') $$, '23514', null,
  'nor can another key of the same provider');
select throws_ok($$ select pg_temp.supersede('p-11', 2, 'o-11', 2) $$, '23514', null,
  'a cross-provider revision still has to be the next one');
select pg_temp.supersede('p-11', 2, 'o-11');
select throws_ok($$ select pg_temp.supersede('p-11', 3, 'q-11') $$, '23505', null,
  'a row is superseded only once');
select throws_ok(
  $$ insert into public.imported_result_changes
       (imported_result_id, athlete_id, import_id, source_result_key, stroke, distance, pool, swum_on)
     select id, athlete_id, import_id, '', stroke, distance, pool, swum_on
     from public.imported_results where source_result_key = 'p-1' $$,
  '23514', null,
  'a change never carries an empty result key');

-- 11. Replacing the functions kept their privileges and settings.
select ok(
  has_function_privilege('service_role', 'public.record_imported_results(uuid, uuid, uuid, jsonb)', 'execute')
    and not has_function_privilege('authenticated', 'public.record_imported_results(uuid, uuid, uuid, jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.record_imported_results(uuid, uuid, uuid, jsonb)', 'execute')
    and has_function_privilege('authenticated', 'public.resolve_imported_result_change(uuid, text)', 'execute')
    and not has_function_privilege('anon', 'public.resolve_imported_result_change(uuid, text)', 'execute')
    and not has_function_privilege('authenticated', 'public.imported_results_check()', 'execute')
    and not has_function_privilege('anon', 'public.imported_results_check()', 'execute'),
  'the grants of the replaced functions did not change'
);
select is(
  (select count(*) from pg_proc
   where pronamespace = 'public'::regnamespace
     and proname in ('record_imported_results', 'resolve_imported_result_change', 'imported_results_check')
     and prosecdef and proconfig = array['search_path=""']),
  3::bigint,
  'and they stay security definer with an empty search_path'
);

select * from finish();
rollback;
