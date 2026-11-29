import { isDistance, isPool, isStroke, type PoolCode } from '../../../src/core/sport/catalogs.ts';
import { keyHasNumber, normalizeNumber } from './identityNumber.ts';
import { BirthDateRequiredError, NoFileError, SourceUnreachableError, type Affiliation, type Candidate, type LiveTournament, type MatchedBy, type NormalizedResult, type ResultsProvider, type TournamentAthlete, type TournamentEntry, type TournamentProvider, type TournamentResult, type TournamentSearch } from './port.ts';
import type { OrganizationData, ProviderRegistry } from './registry.ts';

// Decided by the maintainer on 2026-11-23: one source query per athlete and provider every minute, search and refresh alike.
// A results query right after a search the same user confirmed shares that search's claim (see `QueryGate`), so one
// search -> confirm -> results flow is one query.
export const QUERY_INTERVAL_MS = 60 * 1000;

// Short enough that a passing blip is retried within a minute, long enough that a source that is down is not hammered by repeated taps.
export const RETRY_AFTER_FAILURE_MS = 60 * 1000;

// The live listing of a year has its own limit: one per user and year in this time (it belongs to no athlete's query).
export const LISTING_INTERVAL_MS = 60 * 1000;

// A platform is asked for its list of tournaments at most once per day: the list changes a few times a month.
export const TOURNAMENT_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** The first year of the catalog: a refresh asks every year from this one to the current. */
export const FIRST_CATALOG_YEAR = 2021;

/**
 * The catalog of tournaments of a results platform, implemented by `public.results_import_claim_tournament_refresh`, `_release_tournament_refresh`
 * and `results_import_save_tournaments`, and a read of `results_import_tournaments`. A refresh claim is per platform: taken once per interval, and
 * `claimedAt` is the instant the database stored for it, an opaque token for `release`: never parse it.
 */
export interface TournamentCatalog {
  claim(request: { organizationId: string; intervalMs: number }): Promise<{ status: 'allowed'; claimedAt: string } | { status: 'fresh'; retryAt: string }>;
  /** Gives a claim back, only while nobody claimed since: the next one is allowed `retryAfterMs` after the failed one. */
  release(request: { organizationId: string; claimedAt: string; intervalMs: number; retryAfterMs: number }): Promise<boolean>;
  /** Saves by (platform, day), all or none, and never removes a tournament the list no longer has. Answers how many rows it saved. */
  save(organizationId: string, entries: TournamentEntry[]): Promise<number>;
  /** The days (`YYYYMMDD`) of that year the platform's catalog already has. */
  held(organizationId: string, year: number): Promise<string[]>;
  /** The platforms whose catalog has a tournament of this day (`YYYYMMDD`), with its year and the pool length the catalog knows for it (null when none). */
  find(dateKey: string): Promise<{ organizationId: string; year: number; course: PoolCode | null }[]>;
  /** Sets the pool length of a tournament only where the catalog has none (`public.results_import_set_tournament_course`); `true` when it did. */
  setCourse(organizationId: string, dateKey: string, course: PoolCode): Promise<boolean>;
}

/**
 * Implemented by service_role reads of `athletes` (names) and `athlete_private_details` (birth date and gender). It lives only in memory here and
 * goes to the adapter that looks the athlete up in a tournament; it never reaches the device or a log. `read` must only be called after the
 * gate confirmed `import_official_results` is in force, as for the identity number. Null when the athlete does not exist.
 */
export interface AthleteProfiles {
  read(athleteId: string): Promise<{ firstName: string; lastName: string; birthDate: string | null; gender: 'F' | 'M' | null } | null>;
}

// `claimedAt` is the instant the database stored for the claim, an opaque token for `QueryGate.release`: never parse it.
export type Claim = { status: 'allowed'; claimedAt: string } | { status: 'rate_limited'; retryAt: string } | { status: 'not_authorized' };

/**
 * Implemented by `public.results_import_claim_query(athlete, provider, requested_by, min_interval)`, which atomically checks
 * that the user manages the athlete with `import_official_results` in force and keeps the time of the last source query per
 * athlete and provider: asking the platform never spends the federation's window.
 */
export interface QueryGate {
  claim(request: {
    athleteId: string;
    userId: string;
    /** The provider key of the source about to be asked. */
    provider: string;
    intervalMs: number;
    /**
     * When given, a results query of the same user inside this time after a search they confirmed uses that search's claim;
     * implemented by `public.results_import_claim_results_query`. Otherwise it is a normal claim.
     */
    searchTtlMs?: number;
  }): Promise<Claim>;
  /**
   * Gives back a claim whose source query failed, atomically and only if nobody claimed since: the next query is allowed
   * `retryAfterMs` after that claim instead of a whole interval, and the claim can no longer be shared. `false` when it no
   * longer matches. Implemented by `public.results_import_release_claim`.
   */
  release(request: { athleteId: string; provider: string; claimedAt: string; intervalMs: number; retryAfterMs: number }): Promise<boolean>;
}

/**
 * Implemented by `public.results_import_claim_listing`, which atomically checks `results_import_access` and keeps one claim per user and
 * year, and `public.results_import_release_listing`. `claimedAt` is an opaque token, as in `Claim`.
 */
export interface ListingGate {
  claim(request: { athleteId: string; userId: string; year: number; intervalMs: number }): Promise<Claim>;
  /** Gives a claim back, only while nobody claimed since: the next one does not wait. */
  release(request: { userId: string; year: number; claimedAt: string }): Promise<boolean>;
}

/**
 * Implemented by #799's service_role functions `public.athlete_identity_number(athlete_id)` and
 * `public.athlete_identity_number(athlete_id)` and `public.results_import_keep_identity_number(athlete, identity_number)`. The number lives only in memory here.
 * Implementations pass the number only as a bound RPC parameter, never interpolated into SQL text, so it does not reach a
 * statement or the Postgres log. `read` must only be called after the gate confirmed `import_official_results` is in force,
 * because #799's read does not re-check it.
 */
export interface IdentityNumbers {
  read(athleteId: string): Promise<string | null>;
  /**
   * Keeps the number the source returned, in one database step: saves it when the athlete has none, `true` when the stored one is
   * the same, `false` when it differs (nothing is replaced). Throws `InvalidSourceKeyError` when the source's key is not a valid
   * number and `NotAuthorizedError` when `import_official_results` is no longer in force.
   */
  keep(athleteId: string, identityNumber: string): Promise<boolean>;
}

/** The source returned a key that is not an identity number; retrying the same entry can never work. */
export class InvalidSourceKeyError extends Error {
  constructor() {
    super('The source returned an invalid key');
    this.name = 'InvalidSourceKeyError';
  }
}

/**
 * Implemented by `public.record_results_import_confirmation(athlete, organization, confirmed_by, evidence)`, which rejects (42501)
 * unless the user manages the athlete with `import_official_results` in force. The evidence never includes the source reference.
 */
export interface Confirmations {
  /** Returns the id of the evidence. Throws `NotAuthorizedError` when the function rejects with 42501. */
  record(input: {
    athleteId: string;
    organizationId: string;
    userId: string;
    evidence: { name: string; affiliations: Affiliation[]; resultCount: number };
  }): Promise<string>;
  /** Deletes evidence recorded a moment ago (service_role may delete); used to leave nothing behind when the number cannot be saved. */
  remove(id: string): Promise<void>;
}

/** What `Confirmations.record` throws when the user does not manage the athlete or `import_official_results` is not in force. */
export class NotAuthorizedError extends Error {
  constructor() {
    super('Results import not authorized');
    this.name = 'NotAuthorizedError';
  }
}

/** The evidence was recorded, the number could not be saved, and the evidence could not be removed. Needs a person to clean up. */
export class OrphanedConfirmationError extends Error {
  constructor() {
    super('Confirmation recorded without an identity number and could not be removed');
    this.name = 'OrphanedConfirmationError';
  }
}

// A candidate id is good for one confirmation within this time; the database allows nothing longer.
export const CANDIDATE_TTL_MS = 15 * 60 * 1000;

export type PendingKind = 'search' | 'results';
export type PendingEntry = {
  kind: PendingKind;
  userId: string;
  athleteId: string;
  organizationId: string;
  provider: string;
  /** The source's key. Encrypted at rest; never leaves the server. */
  reference: string;
  payload: Record<string, unknown>;
};

/**
 * Implemented by `public.results_import_pending_put` / `_take` (service_role): what the source found waits there, encrypted,
 * for at most 15 minutes, and one `take` consumes it. The device only ever holds the id.
 */
export interface PendingStore {
  /**
   * Returns the id. With `id`, puts back a taken entry so the device's id keeps working; `ttlMs` is the time it had left and
   * `restoreUntil` the absolute instant it was due to expire, which the database never exceeds, whatever the clocks say.
   */
  put(entry: PendingEntry & { ttlMs: number; id?: string; restoreUntil?: number }): Promise<string>;
  /** Atomic and single-use: null for an id that is expired, already taken, never issued, or of another kind, user or athlete. */
  take(request: { id: string; kind: PendingKind; userId: string; athleteId: string }): Promise<(PendingEntry & { expiresAt: number }) | null>;
}

export type ImportError =
  | { code: 'not_authorized' }
  | { code: 'rate_limited'; retryAt: string }
  | { code: 'no_provider' }
  // `reason` only says why, for the tournament action; the code stays the same, so a client that does not know it treats it as any unavailable.
  | { code: 'unavailable'; reason?: 'no_file' | 'birth_date_required' }
  | { code: 'unknown_id' }
  // The confirmation of a tournament read from its PDF needs the pool length the guardian chose, or it was not one.
  | { code: 'bad_request' }
  | { code: 'identity_number_conflict' }
  | { code: 'identity_number_required' };

/** What the device sees of a candidate: an opaque id, never the source's reference. */
export type PublicCandidate = { id: string; name: string; affiliations: Affiliation[]; resultCount: number };

/** A result offered after a platform confirmation: an opaque id and the values, never the source key. */
export type OfferedResult = Omit<NormalizedResult, 'sourceResultKey'> & { id: string };

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: ImportError };

const fail = (error: ImportError): { ok: false; error: ImportError } => ({ ok: false, error });
const UNAVAILABLE = fail({ code: 'unavailable' });

type Record_ = Record<string, unknown>;
const isRecord = (value: unknown): value is Record_ => typeof value === 'object' && value !== null;
const isKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

function isRealDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

// Trust boundary: rebuild each item with only the declared fields, so anything else an adapter returns (an idNumber, a birthDate) is dropped.
// A tournament row may come without its pool length (a PDF that does not say it): `allowNoPool` lets that one through as null, and only there.
function cleanRow(raw: unknown, allowNoPool: boolean): TournamentResult | null {
  if (!isRecord(raw)) return null;
  const { sourceResultKey, stroke, distance, pool, hundredths, swumOn, competition } = raw;
  if (!isKey(sourceResultKey) || !isStroke(stroke) || !isDistance(distance) || !(isPool(pool) || (allowNoPool && pool === null))) return null;
  if (hundredths !== null && !(Number.isInteger(hundredths) && (hundredths as number) > 0)) return null;
  if (!isRealDate(swumOn) || !isTextOrNull(competition)) return null;
  return { sourceResultKey, stroke, distance, pool: pool as PoolCode | null, hundredths: hundredths as number | null, swumOn, competition };
}
const cleanResult = (raw: unknown) => cleanRow(raw, false) as NormalizedResult | null;

function cleanAffiliation(raw: unknown): Affiliation | null {
  if (!isRecord(raw)) return null;
  const { club, league, years } = raw;
  if (!isTextOrNull(club) || !isTextOrNull(league)) return null;
  if (!Array.isArray(years) || !years.every((year) => Number.isInteger(year))) return null;
  return { club, league, years: [...years] };
}

function cleanCandidate(raw: unknown): Candidate | null {
  if (!isRecord(raw)) return null;
  const { sourceAthleteKey, name, affiliations, resultCount } = raw;
  if (!isKey(sourceAthleteKey) || typeof name !== 'string' || !Array.isArray(affiliations)) return null;
  if (!Number.isInteger(resultCount) || (resultCount as number) < 0) return null;
  const clean = affiliations.map(cleanAffiliation);
  if (clean.some((affiliation) => affiliation === null)) return null;
  return { sourceAthleteKey, name, affiliations: clean as Affiliation[], resultCount: resultCount as number };
}

function cleanList<T>(raw: unknown, cleanItem: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) return null;
  const items = raw.map(cleanItem);
  return items.some((item) => item === null) ? null : (items as T[]);
}

// A tournament of a live listing, rebuilt with only the declared fields: of the year asked, with real days. Anything else spoils the list.
function cleanLive(raw: unknown, asked: number): LiveTournament | null {
  if (!isRecord(raw)) return null;
  const { year, folder, name, startDate, endDate, sourceUrl } = raw;
  if (year !== asked || !isKey(folder) || !isKey(name) || !isRealDate(startDate) || !isRealDate(endDate) || !isKey(sourceUrl)) return null;
  return { year: asked, folder, name, startDate, endDate, sourceUrl };
}

// What the platform's lookup answers once cleaned: how the person was found, the pool length the tournament itself states, and the rows.
type FoundSearch = { athlete: { name: string; club: string | null }; results: TournamentResult[]; matchedBy: MatchedBy; course: PoolCode | null };

// The platform's whole answer, rebuilt with only the declared fields: the athlete's name and club, and cleaned rows.
function cleanSearch(raw: unknown): ({ found: false } | ({ found: true } & FoundSearch)) | null {
  if (!isRecord(raw)) return null;
  if (raw.found === false) return { found: false };
  if (raw.found !== true || !isRecord(raw.athlete)) return null;
  const { name, club } = raw.athlete;
  const matchedBy = raw.matchedBy === undefined ? 'identity_number' : raw.matchedBy;
  const course = raw.course === undefined ? null : raw.course;
  if (matchedBy !== 'identity_number' && matchedBy !== 'name_and_birth_date') return null;
  if (course !== null && !isPool(course)) return null;
  const results = cleanList(raw.results, (row) => cleanRow(row, true));
  return typeof name === 'string' && isTextOrNull(club) && results !== null ? { found: true, athlete: { name, club }, results, matchedBy, course } : null;
}

// A tournament of the platform's list, rebuilt with only the declared fields: the key a real day of a year asked, text where text is
// due, and a pool length only if it is one of the catalog's (or none). One entry that is not valid makes the whole list unusable, never a partial catalog.
function cleanTournament(raw: unknown, years: readonly number[]): TournamentEntry | null {
  if (!isRecord(raw)) return null;
  const { dateKey, name, city, discipline, course, sourceUrl } = raw;
  const year = raw.year;
  if (typeof dateKey !== 'string' || !/^\d{8}$/.test(dateKey) || typeof year !== 'number' || !years.includes(year) || Number(dateKey.slice(0, 4)) !== year) return null;
  if (!isRealDate(`${dateKey.slice(0, 4)}-${dateKey.slice(4, 6)}-${dateKey.slice(6)}`)) return null;
  if (!isKey(name) || !isKey(city) || !isKey(discipline) || !isKey(sourceUrl) || (course !== null && !isPool(course))) return null;
  return { dateKey, year, name, city, discipline, course, sourceUrl };
}

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const dateKeyOf = (ms: number) => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');

type Probed = { probed: number; found: number; entries: TournamentEntry[]; stoppedBy?: string };

// What a platform's probe answered, rebuilt: counts, and entries (cleaned like the list's) only of the days asked. The stop must be a day asked too.
function cleanProbe(raw: unknown, asked: readonly string[]): Probed | null {
  if (!isRecord(raw) || !isCount(raw.probed) || !isCount(raw.found)) return null;
  const years = [...new Set(asked.map((key) => Number(key.slice(0, 4))))];
  const entries = cleanList(raw.entries, (entry) => {
    const clean = cleanTournament(entry, years);
    return clean && asked.includes(clean.dateKey) ? clean : null;
  });
  const { stoppedBy } = raw;
  if (entries === null || (stoppedBy !== undefined && !(typeof stoppedBy === 'string' && asked.includes(stoppedBy)))) return null;
  return { probed: raw.probed, found: raw.found, entries, ...(stoppedBy === undefined ? {} : { stoppedBy }) };
}

// Typed number against the stored one, as the sources compare them. One that does not normalize never matches.
function sameNumber(typed: string, stored: string): boolean {
  try {
    return normalizeNumber(typed) === normalizeNumber(stored);
  } catch {
    return false;
  }
}

type Dependencies = {
  registry: ProviderRegistry;
  gate: QueryGate;
  identityNumbers: IdentityNumbers;
  confirmations: Confirmations;
  /** Every organization with its provider key; the id is only a hint, because the registry walks the parents itself. */
  organizationChain: (organizationId?: string) => Promise<OrganizationData[]>;
  pending: PendingStore;
  tournaments: TournamentCatalog;
  athletes: AthleteProfiles;
  listings: ListingGate;
};

type Who = { userId: string; athleteId: string; organizationId: string };

export function createResultsImport({ registry, gate, identityNumbers, confirmations, organizationChain, pending, tournaments, athletes, listings, now = Date.now }: Dependencies & { now?: () => number }) {
  const providerFor = async (organizationId: string) => registry.resolve(await organizationChain(organizationId), organizationId);

  // What a pasted address or the key of a listed tournament picks: the platform, its organization, and how to ask it about one number.
  // `course` is the pool length the catalog holds for a tournament of the list (a pasted address names none).
  // `tournament` is the year and key of a tournament of the list: only such a tournament can be asked of another platform (a pasted address is the platform's own).
type Found = { provider: TournamentProvider; organizationId: string; course: PoolCode | null; tournament?: { year: number; dateKey: string }; lookup: (athlete: TournamentAthlete) => Promise<TournamentSearch> };
  const resolveUrl = (organizations: OrganizationData[], url: string): Found | null => {
    const resolved = registry.resolveUrl(organizations, url);
    return resolved && { ...resolved, course: null, lookup: (athlete) => resolved.provider.lookup(url, athlete) };
  };
  // The key is a `date_key` of the catalog. Held by exactly one platform that is registered it picks that one; held by none or by more than
  // one it picks nothing (the same answer as an address no platform accepts), never a guess.
  const resolveKey = async (organizations: OrganizationData[], dateKey: string): Promise<Found | null> => {
    const held = await tournaments.find(dateKey);
    if (held.length !== 1) return null;
    const [{ organizationId, year, course }] = held;
    const provider = registry.platformFor(organizations, organizationId);
    return provider && { provider, organizationId, course, tournament: { year, dateKey }, lookup: (athlete) => provider.lookup(year, dateKey, athlete) };
  };

  // Returns the claim taken or the reason it was refused. The window is the athlete's with this provider only.
  async function claim({ userId, athleteId }: Who, provider: string, searchTtlMs?: number): Promise<{ claimedAt: string } | { denied: ImportError }> {
    const result = await gate.claim({ athleteId, userId, provider, intervalMs: QUERY_INTERVAL_MS, ...(searchTtlMs === undefined ? {} : { searchTtlMs }) });
    if (result.status === 'allowed') return { claimedAt: result.claimedAt };
    return { denied: result.status === 'rate_limited' ? { code: 'rate_limited', retryAt: result.retryAt } : { code: 'not_authorized' } };
  }

  // Any adapter failure is the same typed "unavailable"; the error is dropped on purpose so no number or key can leak through it.
  // The adapter saying the source did not answer (`SourceUnreachableError`: network, timeout, 5xx) gives the claim back, so a
  // source that failed does not cost the whole window. So does a cleaner that throws on what the source sent (a failure on our
  // side, not an answer). Any other failure (the source answered something unusable: a 4xx, a changed page, an invalid list)
  // keeps it spent. A release that fails leaves the claim spent too.
  // `clean` takes the adapter's whole answer and returns the value rebuilt with only what the service declares, or null when it is invalid.
  async function query<T>(who: Who, provider: string, claimedAt: string, call: () => Promise<unknown>, clean: (raw: unknown) => T | null): Promise<Outcome<T>> {
    return ask(() => gate.release({ athleteId: who.athleteId, provider, claimedAt, intervalMs: QUERY_INTERVAL_MS, retryAfterMs: RETRY_AFTER_FAILURE_MS }), call, clean);
  }

  // The rules of `query` for any claim: `release` gives it back.
  async function ask<T>(release: () => Promise<unknown>, call: () => Promise<unknown>, clean: (raw: unknown) => T | null): Promise<Outcome<T>> {
    const giveBack = async () => {
      try {
        await release();
      } catch {
        // The claim simply stays spent.
      }
    };
    let raw: unknown;
    try {
      raw = await call();
    } catch (error) {
      if (error instanceof SourceUnreachableError) await giveBack();
      return UNAVAILABLE;
    }
    let value: T | null;
    try {
      value = clean(raw);
    } catch {
      await giveBack();
      return UNAVAILABLE;
    }
    return value === null ? UNAVAILABLE : { ok: true, value };
  }

  // Asks a platform about the days its catalog does not hold, and saves what it found, also before a stop. Null when the platform failed or
  // answered what is not valid (nothing is saved then); a platform that cannot probe has nothing to ask.
  async function probeDays(provider: TournamentProvider, organizationId: string, dateKeys: string[]): Promise<{ probed: number; found: number; saved: number; stoppedBy?: string } | null> {
    const none = { probed: 0, found: 0, saved: 0 };
    if (!provider.probeTournaments) return none;
    const held = new Set<string>();
    for (const year of new Set(dateKeys.map((key) => Number(key.slice(0, 4))))) for (const key of await tournaments.held(organizationId, year)) held.add(key);
    const asked = dateKeys.filter((key) => !held.has(key));
    if (asked.length === 0) return none;
    let raw: unknown;
    try {
      raw = await provider.probeTournaments(asked);
    } catch {
      return null;
    }
    const probed = cleanProbe(raw, asked);
    if (probed === null) return null;
    const saved = probed.entries.length > 0 ? await tournaments.save(organizationId, probed.entries) : 0;
    return { probed: probed.probed, found: probed.found, saved, ...(probed.stoppedBy === undefined ? {} : { stoppedBy: probed.stoppedBy }) };
  }

  return {
    // The operator's backfill of one month: asks each platform that can probe about the days of the month its catalog lacks (never a future
    // day, by the UTC date of `now`) and saves what it found. `next` is the following month for the operator's loop, null at the current
    // month, and the same month when a platform stopped (`stoppedBy` is that day): the days not asked are asked again from the catalog.
    async backfillTournaments({ year, month }: { year: number; month: number }): Promise<Outcome<{ probed: number; found: number; saved: number; next: { year: number; month: number } | null; stoppedBy?: string }>> {
      const today = dateKeyOf(now());
      const [thisYear, thisMonth] = [Number(today.slice(0, 4)), Number(today.slice(4, 6))];
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const dateKeys = Array.from({ length: last }, (_, index) => `${year}${String(month).padStart(2, '0')}${String(index + 1).padStart(2, '0')}`).filter((key) => key <= today);
      const total = { probed: 0, found: 0, saved: 0 };
      let stoppedBy: string | undefined;
      for (const { provider, organizationId } of registry.platformOrganizations(await organizationChain())) {
        const done = await probeDays(provider, organizationId, dateKeys);
        if (done === null) return UNAVAILABLE;
        total.probed += done.probed;
        total.found += done.found;
        total.saved += done.saved;
        stoppedBy = done.stoppedBy;
        if (stoppedBy !== undefined) break;
      }
      const next = stoppedBy !== undefined ? { year, month } : year * 12 + month >= thisYear * 12 + thisMonth ? null : month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
      return { ok: true, value: { ...total, next, ...(stoppedBy === undefined ? {} : { stoppedBy }) } };
    },

    // Asks every registered platform for the tournaments of every year from `FIRST_CATALOG_YEAR` to the current UTC year (so a new year starts
    // by itself and the catalog reaches back), in one read each, at most once per day each (the claim is per platform, never per
    // person: the refresh needs no athlete). What a platform lists is saved by day; a platform that fails, or whose list is not valid, leaves
    // the saved list as it was. A claim is given back only when the platform did not answer (as in `query`), so a platform that is down is
    // retried within a minute; a list the platform answered but we cannot use keeps the day. Unavailable only when nothing was refreshed.
    async refreshTournaments(): Promise<Outcome<{ refreshed: number; skipped: number }>> {
      const year = new Date(now()).getUTCFullYear();
      const years = Array.from({ length: year - FIRST_CATALOG_YEAR + 1 }, (_, index) => FIRST_CATALOG_YEAR + index);
      // `empty` counts the refreshed lists with nothing in them: a platform that keeps no catalog must not hide that another one failed.
      let [refreshed, skipped, failed, empty] = [0, 0, 0, 0];
      for (const { provider, organizationId } of registry.platformOrganizations(await organizationChain())) {
        const claimed = await tournaments.claim({ organizationId, intervalMs: TOURNAMENT_REFRESH_INTERVAL_MS });
        if (claimed.status === 'fresh') {
          skipped += 1;
          continue;
        }
        const giveBack = async () => {
          try {
            await tournaments.release({ organizationId, claimedAt: claimed.claimedAt, intervalMs: TOURNAMENT_REFRESH_INTERVAL_MS, retryAfterMs: RETRY_AFTER_FAILURE_MS });
          } catch {
            // The claim simply stays spent.
          }
        };
        let listed: TournamentEntry[] | null;
        try {
          listed = cleanList(await provider.listTournaments(years), (raw) => cleanTournament(raw, years));
        } catch (error) {
          if (error instanceof SourceUnreachableError) await giveBack();
          failed += 1;
          continue;
        }
        if (listed === null) {
          failed += 1;
          continue;
        }
        try {
          await tournaments.save(organizationId, listed);
        } catch (error) {
          await giveBack();
          throw error;
        }
        refreshed += 1;
        if (listed.length === 0) empty += 1;
        // The list lags: the last 7 days (up to today) that it and the catalog lack are asked of the platform. What this finds is a bonus: a stop,
        // a failure or an answer that is not valid leaves the refresh as it is, and the list overwrites a day the probe completed.
        const recent = Array.from({ length: 7 }, (_, index) => dateKeyOf(now() - (6 - index) * 24 * 60 * 60 * 1000));
        await probeDays(provider, organizationId, recent).catch(() => undefined);
      }
      return refreshed === empty && failed > 0 ? UNAVAILABLE : { ok: true, value: { refreshed, skipped } };
    },

    // The tournaments of a year a platform publishes live, for the registered platform that lists them (exactly one, never a guess). Asked
    // when the person asks and saved nowhere. The claim, per user and year, also checks that the user may import the athlete's results.
    async liveTournaments({ userId, athleteId, year }: { userId: string; athleteId: string; year: number }): Promise<Outcome<{ tournaments: LiveTournament[] }>> {
      const live = registry.platformOrganizations(await organizationChain()).filter(({ provider }) => provider.liveTournaments);
      if (live.length !== 1) return fail({ code: 'no_provider' });
      const [{ provider }] = live;
      const claimed = await listings.claim({ athleteId, userId, year, intervalMs: LISTING_INTERVAL_MS });
      if (claimed.status === 'rate_limited') return fail({ code: 'rate_limited', retryAt: claimed.retryAt });
      if (claimed.status === 'not_authorized') return fail({ code: 'not_authorized' });
      return ask(
        () => listings.release({ userId, year, claimedAt: claimed.claimedAt }),
        () => provider.liveTournaments!(year),
        (raw) => {
          const tournaments = cleanList(raw, (item) => cleanLive(item, year));
          return tournaments && { tournaments };
        },
      );
    },

    async findCandidates(who: Who & { firstName: string; lastName: string }): Promise<Outcome<PublicCandidate[]>> {
      const provider: ResultsProvider | null = await providerFor(who.organizationId);
      if (!provider) return fail({ code: 'no_provider' });
      const claimed = await claim(who, provider.key);
      if ('denied' in claimed) return fail(claimed.denied);
      const identityNumber = await identityNumbers.read(who.athleteId);
      const outcome = await query(who, provider.key, claimed.claimedAt, () => provider.findCandidates({ firstName: who.firstName, lastName: who.lastName, identityNumber }), (raw) => cleanList(raw, cleanCandidate));
      if (!outcome.ok) return outcome;
      const { userId, athleteId, organizationId } = who;
      const candidates: PublicCandidate[] = [];
      // The device gets the id of each pending entry; the source's key stays on the server, encrypted.
      for (const { sourceAthleteKey, name, affiliations, resultCount } of outcome.value) {
        try {
          const id = await pending.put({
            kind: 'search',
            userId,
            athleteId,
            organizationId,
            provider: provider.key,
            reference: sourceAthleteKey,
            payload: { name, affiliations, resultCount },
            ttlMs: CANDIDATE_TTL_MS,
          });
          candidates.push({ id, name, affiliations, resultCount });
        } catch (error) {
          if (error instanceof NotAuthorizedError) return fail({ code: 'not_authorized' });
          throw error;
        }
      }
      return { ok: true, value: candidates };
    },

    async refreshResults(who: Who): Promise<Outcome<NormalizedResult[]>> {
      const provider = await providerFor(who.organizationId);
      if (!provider) return fail({ code: 'no_provider' });
      // Authorize first, so a caller who may not import learns nothing about whether a number exists.
      // Right after a confirmed search this uses the search's claim instead of asking for a new one.
      const claimed = await claim(who, provider.key, CANDIDATE_TTL_MS);
      if ('denied' in claimed) return fail(claimed.denied);
      // Without a number the refresh is unavailable: never a hidden name search. The claim is already spent.
      const identityNumber = await identityNumbers.read(who.athleteId);
      if (identityNumber === null) return UNAVAILABLE;
      const outcome = await query(who, provider.key, claimed.claimedAt, () => provider.fetchResults(identityNumber), (raw) => cleanList(raw, cleanResult));
      // The result key syncs to the device: it must not carry the number (a segment of it, not just any substring of an id).
      if (outcome.ok && outcome.value.some((result) => keyHasNumber(result.sourceResultKey, identityNumber))) return UNAVAILABLE;
      return outcome;
    },

    // The person pasted a tournament address of a results platform. The address, not the organization chain, picks the platform and
    // its organization. The platform has its own window (`claim` is per provider), so asking it never spends the federation's.
    // The number is the stored one, else the typed one; a typed one that differs from the stored one is a conflict, found before
    // the platform is asked. Without either, the claim is already spent, as in `refreshResults`.
    // A tournament that publishes only a PDF has no identity numbers: the athlete is found there by name and birth date, which the server reads
    // (never the device, never logged) and only the adapter sees. `courseRequired` is true when no source says the pool length: the guardian picks it at `confirmCandidate`.
    async findInTournament({ userId, athleteId, identityNumber, ...target }: { userId: string; athleteId: string; identityNumber: string | null } & ({ url: string; tournamentKey?: undefined } | { tournamentKey: string; url?: undefined })): Promise<
      Outcome<{ organizationId: string; candidate: { id: string; name: string; club: string | null; resultCount: number; courseRequired?: true } | null }>
    > {
      const resolved = target.tournamentKey === undefined ? resolveUrl(await organizationChain(), target.url) : await resolveKey(await organizationChain(), target.tournamentKey);
      if (!resolved) return fail({ code: 'no_provider' });
      let { provider, organizationId } = resolved;
      const { lookup, course: catalogCourse, tournament } = resolved;
      const who = { userId, athleteId, organizationId };
      const claimed = await claim(who, provider.key);
      if ('denied' in claimed) return fail(claimed.denied);
      const stored = await identityNumbers.read(athleteId);
      if (identityNumber !== null && stored !== null && !sameNumber(identityNumber, stored)) return fail({ code: 'identity_number_conflict' });
      const number = stored ?? identityNumber;
      if (number === null) return fail({ code: 'identity_number_required' });
      // Read only now, after the gate confirmed access: the athlete's name and birth date go to the adapter and nowhere else.
      const profile = await athletes.read(athleteId);
      if (profile === null) return UNAVAILABLE;
      const asked = { identityNumber: number, name: { firstName: profile.firstName, lastName: profile.lastName }, birthDate: profile.birthDate, gender: profile.gender };
      // One platform asked under its own claim. `reason` is why the adapter had nothing to give, when it said so.
      const askPlatform = async (key: string, claimedAt: string, call: (athlete: TournamentAthlete) => Promise<TournamentSearch>) => {
        let reason: 'no_file' | 'birth_date_required' | undefined;
        const answer = await query(
          who,
          key,
          claimedAt,
          () =>
            call(asked).catch((error) => {
              reason = error instanceof NoFileError ? 'no_file' : error instanceof BirthDateRequiredError ? 'birth_date_required' : undefined;
              throw error;
            }),
          cleanSearch,
        );
        return { answer, reason };
      };
      let { answer: outcome, reason } = await askPlatform(provider.key, claimed.claimedAt, lookup);
      // The catalog's platform has no file for a tournament of the list: the other platforms of the same country may hold it live. Each has its
      // own claim, and one that is limited or finds nothing never stops the next. The rows are kept under the organization of the one that found the athlete.
      if (!outcome.ok && reason === 'no_file' && tournament) {
        const country = provider.key.split('-')[0];
        const others = registry.platformOrganizations(await organizationChain()).filter((other) => other.organizationId !== organizationId && other.provider.key.split('-')[0] === country);
        for (const other of others) {
          const otherClaim = await claim(who, other.provider.key);
          if ('denied' in otherClaim) continue;
          const { answer } = await askPlatform(other.provider.key, otherClaim.claimedAt, (athlete) => other.provider.lookup(tournament.year, tournament.dateKey, athlete));
          if (!answer.ok || !answer.value.found) continue;
          ({ provider, organizationId } = other);
          outcome = answer;
          break;
        }
      }
      if (!outcome.ok) return reason ? fail({ code: 'unavailable', reason }) : outcome;
      const search = outcome.value;
      if (!search.found) return { ok: true, value: { organizationId, candidate: null } };
      // The result key syncs to the device: it must not carry the number.
      if (search.results.some((result) => keyHasNumber(result.sourceResultKey, number))) return UNAVAILABLE;
      const byName = search.matchedBy === 'name_and_birth_date';
      // A person found by name has no number to keep: the reference is the tournament's day, the first segment of every key. A person with no rows to offer is not a find.
      const reference = byName ? search.results[0]?.sourceResultKey.split('|')[0] : number;
      if (reference === undefined) return { ok: true, value: { organizationId, candidate: null } };
      if (byName && !/^\d{8}$/.test(reference)) return UNAVAILABLE;
      // The pool length, in order: what the tournament says itself, then what the catalog holds for it; else the guardian picks it.
      const course = search.course ?? catalogCourse;
      const results = search.results.map((result) => ({ ...result, pool: result.pool ?? course }));
      const courseRequired = results.some((result) => result.pool === null);
      const { name, club } = search.athlete;
      const resultCount = results.length;
      try {
        // The number (or the day, for a PDF) is the reference, encrypted on the server; the rows wait there too, behind the one id the device gets.
        const id = await pending.put({
          kind: 'search',
          userId,
          athleteId,
          organizationId,
          provider: provider.key,
          reference,
          payload: { name, affiliations: [{ club, league: null, years: [] }], resultCount, results, matchedBy: search.matchedBy },
          ttlMs: CANDIDATE_TTL_MS,
        });
        return { ok: true, value: { organizationId, candidate: { id, name, club, resultCount, ...(courseRequired ? { courseRequired: true as const } : {}) } } };
      } catch (error) {
        if (error instanceof NotAuthorizedError) return fail({ code: 'not_authorized' });
        throw error;
      }
    },

    // The guardian confirmed "Is this person?". The candidate comes from the server's pending store by its opaque id, never from the request.
    // The id is consumed by one atomic take, so it works once, only for the user and athlete it was issued to.
    // Authorization is enforced by `record` (42501), which does not spend the rate-limit claim the next results query needs.
    // Evidence and number are all or nothing: if the number cannot be kept, the evidence is removed again.
    // Any failure before the end puts the entry back with the time it had left, so a retry does not cost another source query.
    // A platform entry also carries the tournament rows: once confirmed they are offered behind opaque ids, as `results` does.
    // A tournament read from a PDF that does not say its pool length needs `course` (25 m or 50 m, the guardian's pick); it fills the rows' pool and is
    // kept for the tournament only where none is known. A `course` that is not a pool, or none when it is needed, is refused with the entry put back.
    async confirmCandidate({ userId, athleteId, organizationId, candidateId, course }: Who & { candidateId: string; course?: unknown }): Promise<Outcome<{ results: OfferedResult[] } | undefined>> {
      if (course !== undefined && !isPool(course)) return fail({ code: 'bad_request' });
      const taken = await pending.take({ id: candidateId, kind: 'search', userId, athleteId });
      if (!taken) return fail({ code: 'unknown_id' });

      let confirmed = false;
      try {
        // The entry must belong to the organization asked for and to the provider that organization resolves to now:
        // a federation's, or the platform's when the organization is a results platform.
        if (taken.organizationId !== organizationId) return fail({ code: 'unknown_id' });
        const organizations = await organizationChain(organizationId);
        // The platform first: a platform organization may hang from a federation, whose adapter `resolve` would find by walking up.
        const provider = registry.platformFor(organizations, organizationId) ?? registry.resolve(organizations, organizationId);
        if (!provider) return fail({ code: 'no_provider' });
        if (taken.provider !== provider.key) return fail({ code: 'unknown_id' });

        const { name, affiliations, resultCount, results, matchedBy } = taken.payload as {
          name: string;
          affiliations: Affiliation[];
          resultCount: number;
          results?: TournamentResult[];
          matchedBy?: MatchedBy;
        };
        if (results?.some((result) => result.pool === null) && course === undefined) return fail({ code: 'bad_request' });
        let evidenceId: string;
        try {
          evidenceId = await confirmations.record({ athleteId, organizationId, userId, evidence: { name, affiliations, resultCount } });
        } catch (error) {
          if (error instanceof NotAuthorizedError) return fail({ code: 'not_authorized' });
          throw error;
        }

        const undo = async () => {
          try {
            await confirmations.remove(evidenceId);
          } catch {
            throw new OrphanedConfirmationError();
          }
        };
        try {
          // One database step: it saves a first number and never replaces another one, even when two confirmations race.
          // A person found by name and birth date has no number: the reference is the tournament's day, and nothing is kept.
          if (matchedBy !== 'name_and_birth_date' && !(await identityNumbers.keep(athleteId, taken.reference))) {
            await undo();
            return fail({ code: 'identity_number_conflict' });
          }
        } catch (error) {
          if (error instanceof OrphanedConfirmationError) throw error;
          await undo();
          if (error instanceof NotAuthorizedError) return fail({ code: 'not_authorized' });
          if (error instanceof InvalidSourceKeyError) {
            // The entry is spent: putting it back would only repeat the same failure until it expires.
            confirmed = true;
            return fail({ code: 'unavailable' });
          }
          throw error;
        }
        confirmed = true;
        if (!results) return { ok: true, value: undefined };
        try {
          // The guardian's pick also goes to the catalog, where the tournament has no length yet, so the next person is not asked. Only a shortcut: a failure here does not stop the import.
          if (course !== undefined && results.some((result) => result.pool === null)) await tournaments.setCourse(organizationId, taken.reference, course as PoolCode).catch(() => undefined);
          const offered = await Promise.all(
            results.map(async ({ sourceResultKey, pool, ...rest }) => {
              const values = { ...rest, pool: pool ?? (course as PoolCode) };
              const id = await pending.put({ kind: 'results', userId, athleteId, organizationId, provider: provider.key, reference: sourceResultKey, payload: values, ttlMs: CANDIDATE_TTL_MS });
              return { id, ...values };
            }),
          );
          return { ok: true, value: { results: offered } };
        } catch {
          // The person is confirmed and the number kept, and the entry is spent; the rows were never offered, so they search the tournament again.
          return UNAVAILABLE;
        }
      } finally {
        // Only the failure path puts the entry back. If this fails too, the person searches again.
        const { expiresAt, ...entry } = taken;
        if (!confirmed && expiresAt > now()) await pending.put({ ...entry, ttlMs: expiresAt - now(), restoreUntil: expiresAt, id: candidateId }).catch(() => undefined);
      }
    },
  };
}
