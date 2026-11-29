-- The claim of the `liveTournaments` listing (issue #1493): one per user and year per interval, only for a user who may import the
-- athlete's results, given back when the source did not answer, and nothing for a client. All data here is synthetic.
begin;
create extension if not exists pgtap with schema extensions;
select plan(17);

-- a1 manages e1 with the import authorization; a2 manages e2 with it; a3 manages nobody.
insert into auth.users (id, email) values
  ('14930000-0000-4000-8000-0000000000a1', 'listing-guardian-1@example.test'),
  ('14930000-0000-4000-8000-0000000000a2', 'listing-guardian-2@example.test'),
  ('14930000-0000-4000-8000-0000000000a3', 'listing-stranger@example.test');
insert into public.athletes (id, first_name, last_name) values
  ('14930000-0000-4000-8000-0000000000e1', 'Athlete', 'E1'),
  ('14930000-0000-4000-8000-0000000000e2', 'Athlete', 'E2'),
  ('14930000-0000-4000-8000-0000000000e3', 'Athlete', 'NoAuthorization');
insert into public.athlete_managers (user_id, athlete_id, relation) values
  ('14930000-0000-4000-8000-0000000000a1', '14930000-0000-4000-8000-0000000000e1', 'guardian'),
  ('14930000-0000-4000-8000-0000000000a2', '14930000-0000-4000-8000-0000000000e2', 'guardian'),
  ('14930000-0000-4000-8000-0000000000a1', '14930000-0000-4000-8000-0000000000e3', 'guardian');
insert into public.authorization_texts (id, purpose, version, language, body) values
  ('14930000-0000-4000-8000-0000000000f1', 'import_official_results', 1493, 'zz-ZZ', 'Synthetic import text');
insert into public.authorizations (athlete_id, purpose, text_id, accepted_at, user_id) values
  ('14930000-0000-4000-8000-0000000000e1', 'import_official_results', '14930000-0000-4000-8000-0000000000f1', '2026-10-01 10:00:00+00', '14930000-0000-4000-8000-0000000000a1'),
  ('14930000-0000-4000-8000-0000000000e2', 'import_official_results', '14930000-0000-4000-8000-0000000000f1', '2026-10-01 10:00:00+00', '14930000-0000-4000-8000-0000000000a2');

create function pg_temp.claim(athlete text, usr text, listing_year integer, min_interval interval default interval '1 minute')
returns table (retry_at timestamptz, claimed_at timestamptz) language sql as $$
  select c.retry_at, c.claimed_at from public.results_import_claim_listing(
    ('14930000-0000-4000-8000-0000000000' || athlete)::uuid, ('14930000-0000-4000-8000-0000000000' || usr)::uuid, listing_year, min_interval) c;
$$;

-- Shape and access.
select is(
  (select relrowsecurity from pg_class where oid = 'public.results_import_listing_claims'::regclass),
  true, 'row level security is on');
select ok(
  not has_table_privilege('anon', 'public.results_import_listing_claims', 'select')
    and not has_table_privilege('authenticated', 'public.results_import_listing_claims', 'select')
    and not has_table_privilege('authenticated', 'public.results_import_listing_claims', 'insert')
    and not has_table_privilege('authenticated', 'public.results_import_listing_claims', 'delete'),
  'no client reads or writes the claims');
select ok(
  not has_function_privilege('anon', 'public.results_import_claim_listing(uuid, uuid, integer, interval)', 'execute')
    and not has_function_privilege('authenticated', 'public.results_import_claim_listing(uuid, uuid, integer, interval)', 'execute')
    and not has_function_privilege('anon', 'public.results_import_release_listing(uuid, integer, timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'public.results_import_release_listing(uuid, integer, timestamptz)', 'execute')
    and has_function_privilege('service_role', 'public.results_import_claim_listing(uuid, uuid, integer, interval)', 'execute')
    and has_function_privilege('service_role', 'public.results_import_release_listing(uuid, integer, timestamptz)', 'execute'),
  'only the service role runs the two functions');

set local role service_role;
set local request.jwt.claims = '{"role": "service_role"}';

-- Only a user who may import the athlete's results claims, and a refused one takes nothing.
select throws_ok($$ select * from pg_temp.claim('e1', 'a3', 2026) $$, '42501', null, 'a user who does not manage the athlete is refused');
select throws_ok($$ select * from pg_temp.claim('e3', 'a1', 2026) $$, '42501', null, 'an athlete without the authorization is refused');
select is((select count(*) from public.results_import_listing_claims), 0::bigint, 'a refused claim leaves no row');

select throws_ok($$ select * from pg_temp.claim('e1', 'a1', 2026, interval '0') $$, '22023', null, 'the interval must be positive');
select throws_ok($$ select * from pg_temp.claim('e1', 'a1', 2026, null) $$, '22023', null, 'the interval is required');

create temp table first_claim as select * from pg_temp.claim('e1', 'a1', 2026);
select ok((select retry_at is null and claimed_at is not null from first_claim), 'the first claim is taken');
select results_eq(
  $$ select retry_at, claimed_at from pg_temp.claim('e1', 'a1', 2026) $$,
  $$ select claimed_at + interval '1 minute', null::timestamptz from first_claim $$,
  'a second one inside the minute is refused until a minute after the first');
select ok((select claimed_at is not null from pg_temp.claim('e1', 'a1', 2025)), 'the same user lists another year in that minute');
select ok((select claimed_at is not null from pg_temp.claim('e2', 'a2', 2026)), 'another user lists the same year');

update public.results_import_listing_claims set claimed_at = claimed_at - interval '1 minute'
  where user_id = '14930000-0000-4000-8000-0000000000a1' and year = 2026;
create temp table later_claim as select * from pg_temp.claim('e1', 'a1', 2026);
select ok((select retry_at is null and claimed_at is not null from later_claim), 'after the minute it is allowed again');

-- The release gives back only the claim still stored.
select is(
  public.results_import_release_listing('14930000-0000-4000-8000-0000000000a1', 2026, (select claimed_at from first_claim)),
  false, 'an older claim releases nothing');
select is(
  public.results_import_release_listing('14930000-0000-4000-8000-0000000000a1', 2026, (select claimed_at from later_claim)),
  true, 'the stored claim is given back');
select ok((select claimed_at is not null from pg_temp.claim('e1', 'a1', 2026)), 'and the next attempt does not wait');

-- Erasing the account takes its claims.
reset role;
delete from public.athlete_managers where user_id = '14930000-0000-4000-8000-0000000000a2';
set local session_replication_role = replica;
delete from public.authorizations where user_id = '14930000-0000-4000-8000-0000000000a2';
set local session_replication_role = origin;
delete from auth.users where id = '14930000-0000-4000-8000-0000000000a2';
select is(
  (select count(*) from public.results_import_listing_claims where user_id = '14930000-0000-4000-8000-0000000000a2'),
  0::bigint, 'the claims of a deleted user are gone');

select * from finish();
rollback;
