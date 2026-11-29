-- Two listings of the same user and year at once (issue #1493): exactly one takes the claim. A race needs two real connections whose
-- transactions overlap, so the data is committed through dblink and deleted again at the end (and before, so a failed earlier run
-- leaves nothing behind). All data is synthetic.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(2);

select set_config(
  'app.dblink_conn',
  format('dbname=%s user=postgres password=postgres host=%s port=%s',
    current_database(), coalesce(host(inet_server_addr()), '127.0.0.1'), current_setting('port')),
  true
);
select extensions.dblink_connect('admin', current_setting('app.dblink_conn'));
select extensions.dblink_connect('first', current_setting('app.dblink_conn'));
select extensions.dblink_connect('second', current_setting('app.dblink_conn'));
select extensions.dblink_exec('first', 'set role service_role');
select extensions.dblink_exec('second', 'set role service_role');

create function pg_temp.cleanup() returns void language plpgsql as $$
begin
  -- Replica mode skips the triggers that make authorization evidence undeletable (and the cascades); the deletes are in dependency order.
  perform extensions.dblink_exec('admin', $c$
    set local session_replication_role = replica;
    delete from public.results_import_listing_claims where user_id = '14930000-0000-4000-8000-0000000001a1';
    delete from public.authorizations where athlete_id = '14930000-0000-4000-8000-0000000001e1';
    delete from public.athlete_managers where athlete_id = '14930000-0000-4000-8000-0000000001e1';
    delete from public.athletes where id = '14930000-0000-4000-8000-0000000001e1';
    delete from public.authorization_texts where id = '14930000-0000-4000-8000-0000000001f1';
    delete from auth.users where id = '14930000-0000-4000-8000-0000000001a1';
  $c$);
end;
$$;

select pg_temp.cleanup();
select extensions.dblink_exec('admin', $c$
  insert into auth.users (id, email) values ('14930000-0000-4000-8000-0000000001a1', 'listing-race@example.test');
  insert into public.athletes (id, first_name, last_name) values ('14930000-0000-4000-8000-0000000001e1', 'Athlete', 'Race');
  insert into public.athlete_managers (user_id, athlete_id, relation)
    values ('14930000-0000-4000-8000-0000000001a1', '14930000-0000-4000-8000-0000000001e1', 'guardian');
  insert into public.authorization_texts (id, purpose, version, language, body)
    values ('14930000-0000-4000-8000-0000000001f1', 'import_official_results', 14931, 'zz-ZZ', 'Synthetic import text for the listing race');
  insert into public.authorizations (athlete_id, purpose, text_id, accepted_at, user_id)
    values ('14930000-0000-4000-8000-0000000001e1', 'import_official_results', '14930000-0000-4000-8000-0000000001f1', '2026-10-01 10:00:00+00', '14930000-0000-4000-8000-0000000001a1');
$c$);

-- The sleep sits in the same statement, after the call, so the first one still holds its transaction while the other one claims.
select extensions.dblink_send_query(connection, $c$
  select c.claimed_at, pg_sleep(2)::text
  from public.results_import_claim_listing('14930000-0000-4000-8000-0000000001e1', '14930000-0000-4000-8000-0000000001a1', 2026, interval '1 hour') c
$c$)
from unnest(array['first', 'second']) as connection;

create temp table outcomes as
  select claimed_at from extensions.dblink_get_result('first') as t(claimed_at timestamptz, s text)
  union all
  select claimed_at from extensions.dblink_get_result('second') as t(claimed_at timestamptz, s text);
select extensions.dblink_get_result('first') as drained_first;
select extensions.dblink_get_result('second') as drained_second;

select is((select count(*) from outcomes), 2::bigint, 'both claims answered');
select is((select count(claimed_at) from outcomes), 1::bigint, 'exactly one of them took the claim');

select pg_temp.cleanup();
select extensions.dblink_disconnect('admin');
select extensions.dblink_disconnect('first');
select extensions.dblink_disconnect('second');

select * from finish();
rollback;
