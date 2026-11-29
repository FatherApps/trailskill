-- Preliminary/official pairing without crossed replacements (issue #1499): an
-- equal-time pair is recorded, one official result claims a preliminary row, a
-- rejected preliminary value stays rejected, a preliminary key change keeps one
-- visible row and a repeated key never asks for the current values. All users
-- and data here are synthetic.
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

-- The migration's guard on the data it found: no preliminary source had rows.
select is(
  (select count(*) from public.imported_results r
   join public.results_imports i on i.id = r.import_id
   join public.results_import_sources s on s.organization_id = i.organization_id
   where s.preliminary),
  0::bigint,
  'the guard of the migration does not fire on the baseline data'
);

insert into auth.users (id, email) values
  ('14990000-0000-4000-8000-0000000000a1', 'pairing-guardian@example.test');
insert into public.athletes (id, first_name, last_name) values
  ('14990000-0000-4000-8000-0000000000e1', 'Athlete', 'Pairing');
insert into public.athlete_managers (user_id, athlete_id, relation) values
  ('14990000-0000-4000-8000-0000000000a1', '14990000-0000-4000-8000-0000000000e1', 'guardian');
insert into public.authorization_texts (id, purpose, version, language, body) values
  ('14990000-0000-4000-8000-0000000000f1', 'import_official_results', 1, 'en-US', 'Synthetic import text v1');
insert into public.authorizations (athlete_id, purpose, text_id, accepted_at, user_id) values
  ('14990000-0000-4000-8000-0000000000e1', 'import_official_results', '14990000-0000-4000-8000-0000000000f1', '2026-10-01 10:00:00+00', '14990000-0000-4000-8000-0000000000a1');

-- Four sources: 1 preliminary, 2 and 3 official, 4 a second preliminary one.
insert into public.organizations (id, type, country_code, name) values
  ('14990000-0000-4000-8000-0000000000b1', 'federation', 'ZZ', 'Federation Live'),
  ('14990000-0000-4000-8000-0000000000b2', 'federation', 'ZZ', 'Federation Official'),
  ('14990000-0000-4000-8000-0000000000b3', 'federation', 'ZZ', 'Federation Other'),
  ('14990000-0000-4000-8000-0000000000b4', 'federation', 'ZZ', 'Federation Live Two');
insert into public.results_import_sources (organization_id, provider, preliminary) values
  ('14990000-0000-4000-8000-0000000000b1', 'zz-pair-live', true),
  ('14990000-0000-4000-8000-0000000000b2', 'zz-pair-official', false),
  ('14990000-0000-4000-8000-0000000000b3', 'zz-pair-other', false),
  ('14990000-0000-4000-8000-0000000000b4', 'zz-pair-live-two', true);

create function pg_temp.res(key text, swum_on date, hundredths int, competition text default 'Synthetic Meet')
returns jsonb language sql as $$
  select jsonb_build_object(
    'sourceResultKey', key, 'stroke', 'FR', 'distance', '50m', 'pool', 'SCM',
    'hundredths', hundredths, 'swumOn', swum_on, 'competition', competition)
$$;
create function pg_temp.imp(source int, variadic rows jsonb[])
returns jsonb language sql as $$
  select public.record_imported_results(
    '14990000-0000-4000-8000-0000000000e1',
    ('14990000-0000-4000-8000-0000000000b' || source)::uuid,
    '14990000-0000-4000-8000-0000000000a1',
    to_jsonb(rows)) - 'importId'
$$;
create function pg_temp.counts(inserted int, duplicates int, changes int)
returns jsonb language sql as $$
  select jsonb_build_object('inserted', inserted, 'duplicates', duplicates, 'changes', changes)
$$;
-- What the app shows for a date: the rows nothing supersedes.
create function pg_temp.visible(day date)
returns text language sql as $$
  select coalesce(string_agg(r.source_result_key || ':' || r.hundredths, ' ' order by r.source_result_key), '')
  from public.imported_results r
  where r.athlete_id = '14990000-0000-4000-8000-0000000000e1' and r.swum_on = day
    and not exists (select 1 from public.imported_results n where n.supersedes_id = r.id)
$$;
-- The pending changes of a date, as "row<proposed key:time".
create function pg_temp.waiting(day date)
returns text language sql as $$
  select coalesce(string_agg(r.source_result_key || '<' || coalesce(c.source_result_key, '-') || ':' || c.hundredths, ' ' order by r.source_result_key), '')
  from public.imported_result_changes c join public.imported_results r on r.id = c.imported_result_id
  where c.athlete_id = '14990000-0000-4000-8000-0000000000e1' and c.swum_on = day and c.status = 'pending'
$$;
create function pg_temp.pending(day date)
returns uuid language sql as $$
  select c.id from public.imported_result_changes c
  where c.athlete_id = '14990000-0000-4000-8000-0000000000e1' and c.swum_on = day and c.status = 'pending'
$$;
create function pg_temp.status(change uuid)
returns text language sql as $$
  select status from public.imported_result_changes where id = change
$$;
-- The guardian chooses on the pending change of a date.
create function pg_temp.choose(day date, choice text)
returns void language plpgsql as $$
declare
  change uuid := pg_temp.pending(day);
begin
  perform set_config('request.jwt.claims', '{"sub": "14990000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
  perform public.resolve_imported_result_change(change, choice);
end;
$$;

-- 1. An equal-time pair is recorded: a later preliminary correction is a duplicate.
select pg_temp.imp(1, pg_temp.res('p-1', '2026-09-01', 3000, 'Live Name'));
select is(pg_temp.imp(2, pg_temp.res('o-1', '2026-09-01', 3000)), pg_temp.counts(0, 1, 0),
  'the equal official time is a duplicate');
select is(pg_temp.imp(1, pg_temp.res('p-1', '2026-09-01', 3010, 'Live Name')), pg_temp.counts(0, 1, 0),
  'a preliminary correction of a paired row is a duplicate');
select is(pg_temp.waiting('2026-09-01'), '', 'and leaves no pending change');
select is(pg_temp.imp(2, pg_temp.res('o-1', '2026-09-01', 3000)), pg_temp.counts(0, 1, 0),
  'the same official import again is a duplicate');
select is(pg_temp.visible('2026-09-01'), 'p-1:3000', 'and one row stays visible');
select is(pg_temp.imp(2, pg_temp.res('o-1', '2026-09-01', 2990)), pg_temp.counts(0, 0, 1),
  'the official source can still correct the row it paired with');
select is(pg_temp.waiting('2026-09-01'), 'p-1<o-1:2990', 'as a pending change on it');
select pg_temp.imp(2, pg_temp.res('o-1', '2026-09-01', 3000));
select is(pg_temp.waiting('2026-09-01'), '', 'which is stale once the source goes back to the paired time');

-- 2. A preliminary change waiting when the official time arrives cannot be used.
select pg_temp.imp(1, pg_temp.res('p-2', '2026-09-02', 3100));
select pg_temp.imp(1, pg_temp.res('p-2', '2026-09-02', 3150));
select set_config('app.change', pg_temp.pending('2026-09-02')::text, true);
select pg_temp.imp(2, pg_temp.res('o-2', '2026-09-02', 3100));
select is(pg_temp.status(current_setting('app.change')::uuid), 'replaced',
  'pairing replaces the preliminary change that waited');
set local role authenticated;
set local request.jwt.claims = '{"sub": "14990000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
select throws_ok(
  format($$ select public.resolve_imported_result_change(%L, 'use_new') $$, current_setting('app.change')),
  '55000', null, 'so use_new cannot apply it');
reset role;
select is(pg_temp.visible('2026-09-02'), 'p-2:3100', 'and the official time stays current');

-- 3. Two official results against one preliminary row.
select pg_temp.imp(1, pg_temp.res('p-3', '2026-09-03', 3200));
select pg_temp.imp(2, pg_temp.res('o-3', '2026-09-03', 3190));
select is(pg_temp.imp(3, pg_temp.res('q-3', '2026-09-03', 3180)), pg_temp.counts(1, 0, 0),
  'a second official provider is a new row');
select is(pg_temp.imp(2, pg_temp.res('o-3b', '2026-09-03', 3200)), pg_temp.counts(1, 0, 0),
  'a second official key is a new row, even with the preliminary time');
select is(pg_temp.waiting('2026-09-03'), 'p-3<o-3:3190', 'and the first pending change stays');
select is(pg_temp.visible('2026-09-03'), 'o-3b:3200 p-3:3200 q-3:3180', 'with the other two stored apart');
select pg_temp.imp(1, pg_temp.res('p-4', '2026-09-04', 3300));
select pg_temp.imp(2, pg_temp.res('o-4', '2026-09-04', 3300));
select is(pg_temp.imp(3, pg_temp.res('q-4', '2026-09-04', 3290)), pg_temp.counts(1, 0, 0),
  'a row paired by equal time takes no other official result');
select is(pg_temp.waiting('2026-09-04'), '', 'and gets no change from it');
-- The claim ends when its official key is stored as a row of its own.
select pg_temp.imp(1, pg_temp.res('p-5', '2026-09-05', 3400));
select pg_temp.imp(2, pg_temp.res('o-5', '2026-09-05', 3400));
select pg_temp.imp(2, pg_temp.res('o-5', '2026-09-06', 3400));
select is(pg_temp.imp(3, pg_temp.res('q-5', '2026-09-05', 3390)), pg_temp.counts(0, 0, 1),
  'a row whose official result moved away can be paired again');

-- 4. A rejected preliminary value is not asked again after an official change.
select pg_temp.imp(1, pg_temp.res('p-7', '2026-09-07', 3500));
select pg_temp.imp(1, pg_temp.res('p-7', '2026-09-07', 3550));
select pg_temp.choose('2026-09-07', 'keep_current');
select pg_temp.imp(2, pg_temp.res('o-7', '2026-09-07', 3490));
select pg_temp.choose('2026-09-07', 'keep_current');
select is(pg_temp.imp(1, pg_temp.res('p-7', '2026-09-07', 3550)), pg_temp.counts(0, 1, 0),
  'the rejected preliminary value is a duplicate');
select is(pg_temp.waiting('2026-09-07'), '', 'and is not pending again');
select is(pg_temp.imp(1, pg_temp.res('p-7', '2026-09-07', 3560)), pg_temp.counts(0, 0, 1),
  'a value never seen is still asked when the official one was rejected');

-- Nor when an official change replaced a newer value that was still waiting.
select pg_temp.imp(1, pg_temp.res('p-18', '2026-09-18', 3500));
select pg_temp.imp(1, pg_temp.res('p-18', '2026-09-18', 3550));
select pg_temp.choose('2026-09-18', 'keep_current');
select pg_temp.imp(1, pg_temp.res('p-18', '2026-09-18', 3560));
select pg_temp.imp(2, pg_temp.res('o-18', '2026-09-18', 3490));
select pg_temp.choose('2026-09-18', 'keep_current');
select is(pg_temp.imp(1, pg_temp.res('p-18', '2026-09-18', 3550)), pg_temp.counts(0, 1, 0),
  'also when the official change replaced a newer waiting one');
-- A rejected official time that the preliminary row takes later still pairs.
select pg_temp.imp(1, pg_temp.res('p-19', '2026-09-19', 3000));
select pg_temp.imp(2, pg_temp.res('o-19', '2026-09-19', 2990));
select pg_temp.choose('2026-09-19', 'keep_current');
select pg_temp.imp(1, pg_temp.res('p-19', '2026-09-19', 2990));
select pg_temp.choose('2026-09-19', 'use_new');
select pg_temp.imp(2, pg_temp.res('o-19', '2026-09-19', 2990));
select is(pg_temp.imp(1, pg_temp.res('p-19', '2026-09-19', 2995)), pg_temp.counts(0, 1, 0),
  'a record on a superseded row does not stop the pair with the current one');

-- 5. A preliminary key change with a pending change keeps one visible row.
select pg_temp.imp(1, pg_temp.res('p-8', '2026-09-08', 3600));
select pg_temp.imp(1, pg_temp.res('p-8', '2026-09-08', 3610));
select is(pg_temp.imp(1, pg_temp.res('p-8b', '2026-09-08', 3620)), pg_temp.counts(0, 0, 1),
  'the new key is a change of the row that waited');
select is(pg_temp.visible('2026-09-08') || ' | ' || pg_temp.waiting('2026-09-08'), 'p-8:3600 | p-8<p-8b:3620',
  'one visible row and one pending change, under the new key');
select is(pg_temp.imp(1, pg_temp.res('p-8b', '2026-09-08', 3620)), pg_temp.counts(0, 1, 0),
  'the new key again is a duplicate');
select pg_temp.choose('2026-09-08', 'use_new');
select is(pg_temp.visible('2026-09-08'), 'p-8b:3620', 'use_new stores the revision under the new key');
select pg_temp.imp(1, pg_temp.res('p-9', '2026-09-09', 3700));
select pg_temp.imp(1, pg_temp.res('p-9', '2026-09-09', 3710));
select pg_temp.imp(1, pg_temp.res('p-9b', '2026-09-09', 3720));
select pg_temp.choose('2026-09-09', 'keep_current');
select is(pg_temp.imp(1, pg_temp.res('p-9b', '2026-09-09', 3730)), pg_temp.counts(0, 0, 1),
  'after keeping, a correction of the new key still revises the same row');
select is(pg_temp.visible('2026-09-09'), 'p-9:3700', 'which stays the only visible one');
select pg_temp.imp(1, pg_temp.res('p-10', '2026-09-10', 3800));
select pg_temp.imp(1, pg_temp.res('p-10', '2026-09-10', 3810));
select is(pg_temp.imp(1, pg_temp.res('p-10b', '2026-09-10', 3800)), pg_temp.counts(0, 1, 0),
  'a new key with the current values is a duplicate');
select is(pg_temp.visible('2026-09-10') || ' | ' || pg_temp.waiting('2026-09-10'), 'p-10:3800 | ',
  'and retires the stale change');
select is(pg_temp.imp(1, pg_temp.res('p-10b', '2026-09-10', 3800)), pg_temp.counts(0, 1, 0),
  'also the next time');
select pg_temp.imp(1, pg_temp.res('p-11', '2026-09-11', 3900));
select pg_temp.imp(2, pg_temp.res('o-11', '2026-09-11', 3890));
select is(pg_temp.imp(1, pg_temp.res('p-11b', '2026-09-11', 3880)), pg_temp.counts(0, 1, 0),
  'a new key of a row with an official change waiting is a duplicate');
select pg_temp.imp(1, pg_temp.res('p-12', '2026-09-12', 4000));
select pg_temp.imp(2, pg_temp.res('o-12', '2026-09-12', 4000));
select is(pg_temp.imp(1, pg_temp.res('p-12b', '2026-09-12', 4010)), pg_temp.counts(0, 1, 0),
  'a new key of a paired row is a duplicate');
-- What is still a new row.
select pg_temp.imp(1, pg_temp.res('p-13', '2026-09-13', 4100));
select is(pg_temp.imp(1, pg_temp.res('p-13b', '2026-09-13', 4110)), pg_temp.counts(1, 0, 0),
  'a new key without a pending change is a new row, as before');
select pg_temp.imp(1, pg_temp.res('p-14', '2026-09-14', 4200));
select pg_temp.imp(1, pg_temp.res('p-14', '2026-09-14', 4210));
select is(pg_temp.imp(4, pg_temp.res('r-14', '2026-09-14', 4220)), pg_temp.counts(1, 0, 0),
  'another preliminary provider is a new row');
select is(
  pg_temp.imp(1, pg_temp.res('p-14b', '2026-09-14', 4230), pg_temp.res('p-14c', '2026-09-14', 4240)),
  pg_temp.counts(2, 0, 0),
  'and so are two incoming results of one swim');

-- 6. A key repeated in one payload never asks for the current values.
select pg_temp.imp(1, pg_temp.res('p-15', '2026-09-15', 4300));
select is(
  pg_temp.imp(2, pg_temp.res('o-15', '2026-09-15', 4300), pg_temp.res('o-15', '2026-09-15', 4300)),
  pg_temp.counts(0, 2, 0),
  'a repeated official key pairs once and is a duplicate');
select pg_temp.imp(1, pg_temp.res('p-16', '2026-09-16', 4400));
select is(
  pg_temp.imp(2, pg_temp.res('o-16', '2026-09-16', 4400), pg_temp.res('o-16', '2026-09-16', 4400, 'Other Name')),
  pg_temp.counts(0, 2, 0),
  'also when the two copies name the competition differently');
select pg_temp.imp(2, pg_temp.res('o-17', '2026-09-17', 4500));
select is(
  pg_temp.imp(1, pg_temp.res('p-17', '2026-09-17', 4500), pg_temp.res('p-17', '2026-09-17', 4500)),
  pg_temp.counts(0, 2, 0),
  'and on the preliminary side');
select pg_temp.imp(1, pg_temp.res('p-20', '2026-09-20', 4600));
select is(
  pg_temp.imp(2, pg_temp.res('o-20', '2026-09-20', 4590), pg_temp.res('o-20', '2026-09-20', 4600)),
  pg_temp.counts(0, 1, 1),
  'a repeated key ending on the current time pairs');
select is(pg_temp.waiting('2026-09-20'), '', 'and leaves nothing waiting');
select is(
  (select count(*) from public.imported_result_changes c
   join public.imported_results r on r.id = c.imported_result_id
   where c.athlete_id = '14990000-0000-4000-8000-0000000000e1' and c.status = 'pending'
     and c.hundredths is not distinct from r.hundredths),
  0::bigint,
  'no pending change proposes the time its row already has'
);

-- 7. Privileges and settings.
select ok(
  has_function_privilege('service_role', 'public.record_imported_results(uuid, uuid, uuid, jsonb)', 'execute')
    and not has_function_privilege('authenticated', 'public.record_imported_results(uuid, uuid, uuid, jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.record_imported_results(uuid, uuid, uuid, jsonb)', 'execute'),
  'the grants of record_imported_results did not change'
);
select ok(
  not has_function_privilege('authenticated', 'app.imported_result_claims(uuid)', 'execute')
    and not has_function_privilege('anon', 'app.imported_result_claims(uuid)', 'execute'),
  'clients cannot call the claims helper'
);
select is(
  (select count(*) from pg_proc
   where oid = 'public.record_imported_results(uuid, uuid, uuid, jsonb)'::regprocedure
     and prosecdef and proconfig = array['search_path=""']),
  1::bigint,
  'record_imported_results stays security definer with an empty search_path'
);

select * from finish();
rollback;
