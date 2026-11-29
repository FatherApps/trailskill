import { isPool } from '../../../src/core/sport/catalogs.ts';
import type { ImportRecorder } from './actions.ts';
import type { OrganizationData } from './registry.ts';
import { InvalidSourceKeyError, NotAuthorizedError, type AthleteProfiles, type Claim, type Confirmations, type IdentityNumbers, type ListingGate, type PendingStore, type QueryGate, type TournamentCatalog } from './service.ts';

// The message is typed so it can be seen and dropped: errors built here never repeat it.
export type DbError = { code?: string; message?: string };

/**
 * The service_role client, reduced to what these adapters use. Every value travels as a bound parameter of the call
 * (PostgREST arguments), never inside SQL text, so none reaches a statement or the Postgres log.
 */
export interface Db {
  rpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: DbError | null }>;
  /** `equals` narrows the rows to those whose columns hold exactly these values; each value travels as a bound parameter. */
  select(table: string, columns: string, equals?: Record<string, string | number>): Promise<{ data: Record<string, unknown>[] | null; error: DbError | null }>;
  deleteById(table: string, id: string): Promise<{ error: DbError | null }>;
}

const NOT_AUTHORIZED = '42501';
const NOT_IN_FORCE = '55000';
const INVALID_VALUE = '22023';

// An error carries the Postgres code and nothing else: the message of a failed call could echo an argument.
const failure = (what: string, error: DbError | null) => new Error(`${what} failed${error ? ` (${error.code ?? 'unknown'})` : ''}`);

// The answer of a claim function, `{ retry_at, claimed_at }` or 42501. `claimed_at` stays the string the database wrote.
function claimFrom(what: string, data: unknown, error: DbError | null): Claim {
  if (error?.code === NOT_AUTHORIZED) return { status: 'not_authorized' };
  if (error) throw failure(what, error);
  // PostgREST answers one object for OUT parameters; a one-element list is accepted too.
  const row = Array.isArray(data) && data.length === 1 ? data[0] : data;
  const { retry_at: retryAtValue, claimed_at: claimedAt } = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
  if (retryAtValue === null && typeof claimedAt === 'string' && claimedAt !== '') return { status: 'allowed', claimedAt };
  const retryAt = typeof retryAtValue === 'string' ? new Date(retryAtValue) : null;
  if (!retryAt || Number.isNaN(retryAt.getTime())) throw failure(what, null);
  return { status: 'rate_limited', retryAt: retryAt.toISOString() };
}

/** `public.results_import_claim_listing` / `_release_listing`: the live listing's claim, per user and year. */
export function createListingGate(db: Db): ListingGate {
  return {
    async claim({ athleteId, userId, year, intervalMs }) {
      const { data, error } = await db.rpc('results_import_claim_listing', { athlete: athleteId, requested_by: userId, listing_year: year, min_interval: `${intervalMs / 1000} seconds` });
      return claimFrom('Claiming the listing', data, error);
    },
    async release({ userId, year, claimedAt }) {
      const { data, error } = await db.rpc('results_import_release_listing', { requested_by: userId, listing_year: year, claimed_at: claimedAt });
      if (error || typeof data !== 'boolean') throw failure('Releasing the listing', error);
      return data;
    },
  };
}

/**
 * `public.results_import_claim_query` (or `results_import_claim_results_query` when `searchTtlMs` is given), per athlete and provider, answers
 * `{ retry_at, claimed_at }`: `retry_at` null and the instant taken (claim taken or shared with a confirmed search), or the
 * instant of the next allowed query and no `claimed_at`; or raises 42501. `claimed_at` stays the string the database wrote:
 * a `Date` would drop its microseconds and `results_import_release_claim` would never match it.
 */
export function createQueryGate(db: Db): QueryGate {
  return {
    async claim({ athleteId, userId, provider, intervalMs, searchTtlMs }): Promise<Claim> {
      const args = { athlete: athleteId, provider, requested_by: userId, min_interval: `${intervalMs / 1000} seconds` };
      const { data, error } =
        searchTtlMs === undefined
          ? await db.rpc('results_import_claim_query', args)
          : await db.rpc('results_import_claim_results_query', { ...args, search_ttl: `${searchTtlMs / 1000} seconds` });
      return claimFrom('Claiming the source query', data, error);
    },
    async release({ athleteId, provider, claimedAt, intervalMs, retryAfterMs }) {
      const { data, error } = await db.rpc('results_import_release_claim', {
        athlete: athleteId,
        provider,
        claimed_at: claimedAt,
        min_interval: `${intervalMs / 1000} seconds`,
        retry_after: `${retryAfterMs / 1000} seconds`,
      });
      if (error || typeof data !== 'boolean') throw failure('Releasing the source query', error);
      return data;
    },
  };
}

/** #799's service_role functions and this issue's `keep`. `read` must only follow a check that `import_official_results` is in force. */
export function createIdentityNumbers(db: Db): IdentityNumbers {
  return {
    async read(athleteId) {
      const { data, error } = await db.rpc('athlete_identity_number', { athlete_id: athleteId });
      if (error || (data !== null && typeof data !== 'string')) throw failure('Reading the identity number', error);
      return data;
    },
    async keep(athleteId, identityNumber) {
      const { data, error } = await db.rpc('results_import_keep_identity_number', { athlete: athleteId, identity_number: identityNumber });
      if (error?.code === INVALID_VALUE) throw new InvalidSourceKeyError();
      if (error?.code === NOT_IN_FORCE) throw new NotAuthorizedError();
      if (error || typeof data !== 'boolean') throw failure('Keeping the identity number', error);
      return data;
    },
  };
}

export function createConfirmations(db: Db): Confirmations {
  return {
    async record({ athleteId, organizationId, userId, evidence }) {
      const { data, error } = await db.rpc('record_results_import_confirmation', {
        athlete: athleteId,
        organization: organizationId,
        confirmed_by: userId,
        evidence,
      });
      if (error?.code === NOT_AUTHORIZED) throw new NotAuthorizedError();
      if (error || typeof data !== 'string') throw failure('Recording the confirmation', error);
      return data;
    },
    async remove(id) {
      const { error } = await db.deleteById('results_import_confirmations', id);
      if (error) throw failure('Removing the confirmation', error);
    },
  };
}

/** All organizations with the provider key their results source assigns to them; the registry walks up the parents itself, so no id is needed. */
export function createOrganizationChain(db: Db) {
  return async (_organizationId?: string): Promise<OrganizationData[]> => {
    const [organizations, sources] = await Promise.all([
      db.select('organizations', 'id,type,country_code,parent_organization_id'),
      db.select('results_import_sources', 'organization_id,provider'),
    ]);
    if (organizations.error || !organizations.data) throw failure('Reading the organizations', organizations.error);
    if (sources.error || !sources.data) throw failure('Reading the results sources', sources.error);
    const providers = new Map(sources.data.map((source) => [source.organization_id as string, source.provider as string]));
    return organizations.data.map((row) => ({
      id: row.id as string,
      type: row.type as OrganizationData['type'],
      countryCode: (row.country_code as string | null) ?? null,
      parentId: (row.parent_organization_id as string | null) ?? null,
      provider: providers.get(row.id as string) ?? null,
    }));
  };
}

/** `public.results_import_pending_put` / `_take`: the source's key is encrypted inside the database; here it is only a bound parameter. */
export function createPendingStore(db: Db): PendingStore {
  return {
    async put({ kind, userId, athleteId, organizationId, provider, reference, payload, ttlMs, id, restoreUntil }) {
      const { data, error } = await db.rpc('results_import_pending_put', {
        kind,
        requested_by: userId,
        athlete: athleteId,
        organization: organizationId,
        provider,
        reference,
        payload,
        ttl: `${ttlMs / 1000} seconds`,
        pending_id: id ?? null,
        restore_until: restoreUntil === undefined ? null : new Date(restoreUntil).toISOString(),
      });
      if (error?.code === NOT_AUTHORIZED) throw new NotAuthorizedError();
      if (error || typeof data !== 'string') throw failure('Storing the pending entry', error);
      return data;
    },
    async take({ id, kind, userId, athleteId }) {
      const { data, error } = await db.rpc('results_import_pending_take', { pending: id, kind, requested_by: userId, athlete: athleteId });
      if (error) throw failure('Taking the pending entry', error);
      if (!Array.isArray(data) || data.length === 0) return null;
      const row = data[0] as Record<string, unknown>;
      const expiresAt = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : Number.NaN;
      const { organization_id: organizationId, provider, reference, payload } = row;
      if (
        typeof organizationId !== 'string' || typeof provider !== 'string' || typeof reference !== 'string' ||
        typeof payload !== 'object' || payload === null || Number.isNaN(expiresAt)
      ) {
        throw failure('Taking the pending entry', null);
      }
      return { kind, userId, athleteId, organizationId, provider, reference, payload: payload as Record<string, unknown>, expiresAt };
    },
  };
}

/** `public.results_import_access`: the user manages the athlete and `import_official_results` is in force. It spends no rate limit. */
export function createAccess(db: Db) {
  return {
    async allowed({ userId, athleteId }: { userId: string; athleteId: string }): Promise<boolean> {
      const { data, error } = await db.rpc('results_import_access', { athlete: athleteId, requested_by: userId });
      if (error || typeof data !== 'boolean') throw failure('Checking the import access', error);
      return data;
    },
  };
}

/**
 * `public.results_import_latest_confirmation`: the newest "is this the person?" confirmation of the athlete, or null. With an
 * organization, the newest of that organization; with `null`, the newest of a federation (a platform confirmation never counts).
 */
export function createConfirmationReader(db: Db) {
  return {
    async latest(athleteId: string, organizationId: string | null): Promise<{ organizationId: string; confirmedAt: string; candidateName: string } | null> {
      const { data, error } = await db.rpc('results_import_latest_confirmation', { athlete: athleteId, organization: organizationId });
      if (error || !Array.isArray(data)) throw failure('Reading the confirmation', error);
      if (data.length === 0) return null;
      const { organization_id: confirmedOrganization, confirmed_at: confirmedAt, candidate_name: candidateName } = data[0] as Record<string, unknown>;
      if (typeof confirmedOrganization !== 'string' || typeof confirmedAt !== 'string' || typeof candidateName !== 'string') throw failure('Reading the confirmation', null);
      return { organizationId: confirmedOrganization, confirmedAt: new Date(confirmedAt).toISOString(), candidateName };
    },
  };
}

/** `public.record_imported_results`: one import with its provenance; the differences become pending changes inside the database. */
export function createImportRecorder(db: Db): ImportRecorder {
  return {
    async record({ athleteId, organizationId, requestedBy, results }) {
      const { data, error } = await db.rpc('record_imported_results', {
        athlete: athleteId,
        organization: organizationId,
        requested_by: requestedBy,
        results,
      });
      if (error?.code === NOT_AUTHORIZED) throw new NotAuthorizedError();
      const summary = data as Record<string, unknown> | null;
      if (
        error || typeof summary !== 'object' || summary === null || typeof summary.importId !== 'string' ||
        typeof summary.inserted !== 'number' || typeof summary.duplicates !== 'number' || typeof summary.changes !== 'number'
      ) {
        throw failure('Recording the imported results', error);
      }
      return { importId: summary.importId, inserted: summary.inserted, duplicates: summary.duplicates, changes: summary.changes };
    },
  };
}

/**
 * `public.results_import_claim_tournament_refresh` answers `{ retry_at, claimed_at }` like the query claim: taken (`retry_at` null, `claimed_at` the instant
 * stored, kept as the string the database wrote so `release` matches it) or refused (the instant it can be taken again). `results_import_save_tournaments`
 * saves what a platform listed by (platform, day) and answers how many rows. `find` reads the catalog table: which platform holds a day, and its year; `held`, which days of a year a platform holds.
 */
export function createTournamentCatalog(db: Db): TournamentCatalog {
  return {
    async claim({ organizationId, intervalMs }) {
      const { data, error } = await db.rpc('results_import_claim_tournament_refresh', { organization: organizationId, min_interval: `${intervalMs / 1000} seconds` });
      if (error) throw failure('Claiming the tournament refresh', error);
      const row = Array.isArray(data) && data.length === 1 ? data[0] : data;
      const { retry_at: retryAtValue, claimed_at: claimedAt } = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
      if (retryAtValue === null && typeof claimedAt === 'string' && claimedAt !== '') return { status: 'allowed', claimedAt };
      const retryAt = typeof retryAtValue === 'string' ? new Date(retryAtValue) : null;
      if (!retryAt || Number.isNaN(retryAt.getTime())) throw failure('Claiming the tournament refresh', null);
      return { status: 'fresh', retryAt: retryAt.toISOString() };
    },
    async release({ organizationId, claimedAt, intervalMs, retryAfterMs }) {
      const { data, error } = await db.rpc('results_import_release_tournament_refresh', {
        organization: organizationId,
        claimed_at: claimedAt,
        min_interval: `${intervalMs / 1000} seconds`,
        retry_after: `${retryAfterMs / 1000} seconds`,
      });
      if (error || typeof data !== 'boolean') throw failure('Releasing the tournament refresh', error);
      return data;
    },
    async save(organizationId, entries) {
      const rows = entries.map(({ year, dateKey, name, city, discipline, course, sourceUrl }) => ({ year, date_key: dateKey, name, city, discipline, course, source_url: sourceUrl }));
      const { data, error } = await db.rpc('results_import_save_tournaments', { organization: organizationId, rows });
      if (error || typeof data !== 'number') throw failure('Saving the tournaments', error);
      return data;
    },
    async held(organizationId, year) {
      const { data, error } = await db.select('results_import_tournaments', 'date_key', { organization_id: organizationId, year });
      if (error || !data) throw failure('Reading the tournaments', error);
      return data.map(({ date_key: dateKey }) => {
        if (typeof dateKey !== 'string') throw failure('Reading the tournaments', null);
        return dateKey;
      });
    },
    async find(dateKey) {
      const { data, error } = await db.select('results_import_tournaments', 'organization_id,year,course', { date_key: dateKey });
      if (error || !data) throw failure('Reading the tournaments', error);
      return data.map(({ organization_id: organizationId, year, course }) => {
        if (typeof organizationId !== 'string' || !Number.isInteger(year) || (course !== null && !isPool(course))) throw failure('Reading the tournaments', null);
        return { organizationId, year: year as number, course };
      });
    },
    async setCourse(organizationId, dateKey, course) {
      const { data, error } = await db.rpc('results_import_set_tournament_course', { platform: organizationId, date_key: dateKey, course });
      if (error || typeof data !== 'boolean') throw failure('Saving the tournament pool length', error);
      return data;
    },
  };
}

/**
 * Service_role reads of `athletes` (first name and surname) and `athlete_private_details` (birth date and gender, when saved). Every filter value travels as a
 * bound parameter. Only the athlete id selects the rows, so what is read is that athlete's alone. `undisclosed` and any other value are no gender.
 */
export function createAthleteProfiles(db: Db): AthleteProfiles {
  return {
    async read(athleteId) {
      const [names, details] = await Promise.all([
        db.select('athletes', 'first_name,last_name', { id: athleteId }),
        db.select('athlete_private_details', 'birth_date,gender', { athlete_id: athleteId }),
      ]);
      if (names.error || !names.data) throw failure('Reading the athlete', names.error);
      if (details.error || !details.data) throw failure('Reading the athlete details', details.error);
      if (names.data.length === 0) return null;
      const { first_name: firstName, last_name: lastName } = names.data[0];
      const { birth_date: birthDate, gender } = details.data[0] ?? {};
      if (typeof firstName !== 'string' || typeof lastName !== 'string') throw failure('Reading the athlete', null);
      return {
        firstName,
        lastName,
        birthDate: typeof birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(birthDate) ? birthDate : null,
        gender: gender === 'F' || gender === 'M' ? gender : null,
      };
    },
  };
}
