-- Module results-import: the limit of the `liveTournaments` action (issue #1493). Listing a year of a live source costs several
-- requests to an outside site and belongs to no athlete's query, so it has its own claim: one per user and year per interval, the same
-- shape as `results_import_claim_query`. A claim whose source did not answer is given back.
-- Additive: a new table and two new functions, nothing existing changes. Only service_role uses any of them.

create table public.results_import_listing_claims (
  user_id uuid not null references auth.users on delete cascade,
  year integer not null check (year between 1000 and 9999),
  claimed_at timestamptz not null,
  primary key (user_id, year)
);

alter table public.results_import_listing_claims enable row level security;
-- The default privileges grant every new table to anon and authenticated: no client reads or writes the claims.
revoke all on table public.results_import_listing_claims from anon, authenticated;
grant all on table public.results_import_listing_claims to service_role;

-- A marked account writes nothing (#1244), like every table of the public schema.
select app.guard_marked_account_writes('public.results_import_listing_claims');

-- Only for a user who may import the athlete's results (`results_import_access`, checked under the athlete's authorization lock, so a
-- withdrawal cannot race it). Taken: retry_at is null and claimed_at is the instant stored, the token the release needs. Refused:
-- retry_at is the next allowed instant and claimed_at is null. The conditional upsert locks the row (or, for the first claim, its unique
-- key), so a concurrent claim waits for this one and then finds the interval already spent.
create function public.results_import_claim_listing(
  athlete uuid, requested_by uuid, listing_year integer, min_interval interval,
  out retry_at timestamptz, out claimed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if results_import_claim_listing.min_interval is null or results_import_claim_listing.min_interval <= interval '0' then
    raise exception 'the minimum interval must be positive' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock_shared(
    hashtextextended(results_import_claim_listing.athlete::text || ':' || 'import_official_results', 0)
  );
  if not public.results_import_access(results_import_claim_listing.athlete, results_import_claim_listing.requested_by) then
    raise exception 'results import not allowed' using errcode = '42501';
  end if;

  insert into public.results_import_listing_claims as c (user_id, year, claimed_at)
  values (results_import_claim_listing.requested_by, results_import_claim_listing.listing_year, clock_timestamp())
  on conflict on constraint results_import_listing_claims_pkey do update
    set claimed_at = excluded.claimed_at
    where c.claimed_at + results_import_claim_listing.min_interval <= excluded.claimed_at
  returning c.claimed_at into claimed_at;
  if found then
    retry_at := null;
    return;
  end if;

  claimed_at := null;
  select c.claimed_at + results_import_claim_listing.min_interval into retry_at
  from public.results_import_listing_claims c
  where c.user_id = results_import_claim_listing.requested_by
    and c.year = results_import_claim_listing.listing_year;
end;
$$;

-- Gives back a claim when the source did not answer, only if `claimed_at` is still the stored instant (nobody claimed since): the next
-- attempt does not wait. No authorization check: it only returns what the service took; the next claim re-checks.
create function public.results_import_release_listing(requested_by uuid, listing_year integer, claimed_at timestamptz)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.results_import_listing_claims c
   where c.user_id = results_import_release_listing.requested_by
     and c.year = results_import_release_listing.listing_year
     and c.claimed_at = results_import_release_listing.claimed_at;
  return found;
end;
$$;

revoke execute on function
  public.results_import_claim_listing(uuid, uuid, integer, interval),
  public.results_import_release_listing(uuid, integer, timestamptz)
from public, anon, authenticated;

grant execute on function
  public.results_import_claim_listing(uuid, uuid, integer, interval),
  public.results_import_release_listing(uuid, integer, timestamptz)
to service_role;
