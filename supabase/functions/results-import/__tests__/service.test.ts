import { BirthDateRequiredError, NoFileError, ProviderUnavailableError, SourceUnreachableError, type NormalizedResult } from '../port.ts';
import { createProviderRegistry, type OrganizationData } from '../registry.ts';
import {
  CANDIDATE_TTL_MS,
  createResultsImport,
  InvalidSourceKeyError,
  LISTING_INTERVAL_MS,
  NotAuthorizedError,
  OrphanedConfirmationError,
  QUERY_INTERVAL_MS,
  RETRY_AFTER_FAILURE_MS,
  TOURNAMENT_REFRESH_INTERVAL_MS,
  type Claim,
  type Confirmations,
  type IdentityNumbers,
  type PendingStore,
  type QueryGate,
} from '../service.ts';
import { createFakeCatalog, createFakeListings, createFakePlatform, createFakeProvider, probing, TOURNAMENT_URL, tournamentEntry } from './fakeProvider.ts';

const ORG = 'fed';
const ATHLETE = 'athlete-1';
const USER = 'user-1';
const NUMBER = '0000000000-synthetic';
const PLATFORM_ORG = 'games';
const PROVIDER = 'zz-test';
const PLATFORM = 'zz-games';
// Half the query window: a wait that is still inside it.
const HALF_WINDOW_MS = QUERY_INTERVAL_MS / 2;
const chain: OrganizationData[] = [
  { id: ORG, type: 'federation', countryCode: 'ZZ', parentId: null, provider: PROVIDER },
  { id: PLATFORM_ORG, type: 'results_platform', countryCode: 'ZZ', parentId: null, provider: PLATFORM },
];
const federationOnly = chain.slice(0, 1).map((organization) => ({ ...organization, provider: null }));

const validResult: NormalizedResult = {
  sourceResultKey: 'r-1',
  stroke: 'FR',
  distance: '50m',
  pool: 'LCM',
  hundredths: 2890,
  swumOn: '2026-03-14',
  competition: 'Synthetic Open',
};

// Same rules as results_import_claim_query, results_import_claim_results_query and results_import_release_claim: authorized users only,
// one source query per athlete and provider per interval, a results query shares the claim of the search its user confirmed, and a release gives
// a claim back only while nobody consumed since. `order` stands for the microsecond ordering of the instants in the database: a
// confirmation counts only when it came after the claim, and the claim's `token` is the instant a release must present.
function createFakeGate(authorized = true) {
  let now = Date.parse('2026-10-28T10:00:00Z');
  let order = 0;
  const last = new Map<string, { at: number; order: number; by: string; token: string }>();
  const confirmed: { athleteId: string; userId: string; provider: string; order: number }[] = [];
  const windowOf = (athleteId: string, provider: string) => `${athleteId}|${provider}`;
  const claims: unknown[] = [];
  const releases: Parameters<QueryGate['release']>[0][] = [];
  let releaseFailure: Error | undefined;
  let releaseFailsSynchronously = false;
  const gate: QueryGate = {
    async claim(request): Promise<Claim> {
      claims.push(request);
      if (!authorized) return { status: 'not_authorized' };
      const previous = last.get(windowOf(request.athleteId, request.provider));
      const shared =
        request.searchTtlMs !== undefined &&
        previous !== undefined &&
        previous.by === request.userId &&
        now < previous.at + request.searchTtlMs &&
        confirmed.some((c) => c.athleteId === request.athleteId && c.userId === request.userId && c.provider === request.provider && c.order > previous.order);
      if (!shared && previous !== undefined && now < previous.at + request.intervalMs) {
        return { status: 'rate_limited', retryAt: new Date(previous.at + request.intervalMs).toISOString() };
      }
      const claimOrder = ++order;
      last.set(windowOf(request.athleteId, request.provider), { at: now, order: claimOrder, by: request.userId, token: String(claimOrder) });
      return { status: 'allowed', claimedAt: String(claimOrder) };
    },
    release(request) {
      releases.push(request);
      // A failure before any promise exists, like a client that throws while building its request.
      if (releaseFailure && releaseFailsSynchronously) throw releaseFailure;
      return giveBack(request);
    },
  };
  const giveBack = async (request: Parameters<QueryGate['release']>[0]) => {
    if (releaseFailure) throw releaseFailure;
    const previous = last.get(windowOf(request.athleteId, request.provider));
    if (!previous || previous.token !== request.claimedAt) return false;
    // Nobody can share a released claim; the wait runs from the release (the failure), as in the database: the next normal claim
    // is allowed `retryAfterMs` after it, however long the failed query took.
    last.set(windowOf(request.athleteId, request.provider), { ...previous, at: now - request.intervalMs + request.retryAfterMs, by: '' });
    return true;
  };
  return {
    gate,
    claims,
    releases,
    failRelease: (error: Error | undefined, synchronously = false) => {
      releaseFailure = error;
      releaseFailsSynchronously = synchronously;
    },
    advance: (ms: number) => (now += ms),
    now: () => now,
    // The confirmation the service records after a search.
    confirmed: (athleteId: string, userId: string, provider: string) => void confirmed.push({ athleteId, userId, provider, order: ++order }),
    lastQueryAt: (athleteId: string, provider = PROVIDER) => last.get(windowOf(athleteId, provider))?.at,
    lastToken: (athleteId: string, provider = PROVIDER) => last.get(windowOf(athleteId, provider))?.token,
  };
}

function createFakeIdentityNumbers(initial: string | null) {
  const saved: [string, string][] = [];
  const reads: string[] = [];
  let saveFailure: Error | undefined;
  return {
    saved,
    reads,
    failSave: (error: Error | undefined) => void (saveFailure = error),
    async read(athleteId: string) {
      reads.push(athleteId);
      return initial;
    },
    async keep(athleteId: string, identityNumber: string) {
      if (saveFailure) throw saveFailure;
      if (initial !== null) return initial === identityNumber;
      saved.push([athleteId, identityNumber]);
      return true;
    },
  } satisfies IdentityNumbers & Record<string, unknown>;
}


function createFakeConfirmations(onRecord: (input: Parameters<Confirmations['record']>[0]) => void = () => {}) {
  const recorded: Parameters<Confirmations['record']>[0][] = [];
  const recordedIds: string[] = [];
  const removed: string[] = [];
  const live = new Set<string>();
  let rejection: Error | undefined;
  let removeFailure: Error | undefined;
  return {
    recorded,
    recordedIds,
    removed,
    stored: () => [...live],
    reject: (error: Error | undefined) => void (rejection = error),
    failRemove: (error: Error | undefined) => void (removeFailure = error),
    async record(input: Parameters<Confirmations['record']>[0]) {
      if (rejection) throw rejection;
      const id = `confirmation-${recordedIds.length + 1}`;
      recorded.push(input);
      onRecord(input);
      recordedIds.push(id);
      live.add(id);
      return id;
    },
    async remove(id: string) {
      if (removeFailure) throw removeFailure;
      removed.push(id);
      live.delete(id);
    },
  } satisfies Confirmations & Record<string, unknown>;
}

// Same rules as results_import_pending_put / _take: single use, only for the user, athlete and kind that stored it, and not after it expires.
function createFakePending(now: () => number) {
  type Put = Parameters<PendingStore['put']>[0];
  const rows = new Map<string, Omit<Put, 'ttlMs' | 'id'> & { expiresAt: number }>();
  let issued = 0;
  const store: PendingStore = {
    async put({ ttlMs, id, ...entry }) {
      const key = id ?? `candidate-${++issued}`;
      rows.set(key, { ...entry, expiresAt: Math.min(now() + ttlMs, entry.restoreUntil ?? Infinity) });
      return key;
    },
    async take({ id, kind, userId, athleteId }) {
      const row = rows.get(id);
      if (!row || row.expiresAt <= now() || row.kind !== kind || row.userId !== userId || row.athleteId !== athleteId) return null;
      rows.delete(id);
      return row;
    },
  };
  return { store, rows };
}

function setup(
  options: {
    number?: string | null;
    authorized?: boolean;
    providerOptions?: Parameters<typeof createFakeProvider>[0];
    platformOptions?: Parameters<typeof createFakePlatform>[0];
    withProvider?: boolean;
    withPlatform?: boolean;
    /** A second results platform, held by its own organization. */
    secondPlatform?: Parameters<typeof createFakePlatform>[0];
    /** A third results platform of the same country, held by its own organization. */
    thirdPlatform?: Parameters<typeof createFakePlatform>[0];
    /** The country of the second platform's organization (its key must start with it); default `ZZ`. */
    secondCountry?: string;
    /** The platform organization hangs from the federation. */
    platformUnderFederation?: boolean;
    /** What the server reads of the athlete (name, birth date, gender); `null` is no such athlete. */
    athlete?: { firstName: string; lastName: string; birthDate: string | null; gender: 'F' | 'M' | null } | null;
  } = {},
) {
  const provider = createFakeProvider({ results: [validResult], ...options.providerOptions });
  const platform = createFakePlatform(options.platformOptions);
  const fakeGate = createFakeGate(options.authorized ?? true);
  const identityNumbers = createFakeIdentityNumbers(options.number === undefined ? NUMBER : options.number);
  const providerOfOrganization = (organizationId: string) => (organizationId === PLATFORM_ORG ? PLATFORM : PROVIDER);
  const confirmations = createFakeConfirmations(({ athleteId, userId, organizationId }) => fakeGate.confirmed(athleteId, userId, providerOfOrganization(organizationId)));
  const organizations = (federation: boolean, platformOrganization: boolean) => [
    ...(federation ? [chain[0]] : federationOnly),
    ...(platformOrganization ? [{ ...chain[1], parentId: options.platformUnderFederation ? ORG : null }] : []),
  ];
  let data = organizations(options.withProvider !== false, options.withPlatform !== false);
  const second = options.secondPlatform && createFakePlatform(options.secondPlatform);
  if (second) data = [...data, { ...chain[1], id: 'second-platform', countryCode: options.secondCountry ?? 'ZZ', provider: second.key }];
  const third = options.thirdPlatform && createFakePlatform(options.thirdPlatform);
  if (third) data = [...data, { ...chain[1], id: 'third-platform', provider: third.key }];
  let clock = Date.parse('2026-10-28T10:00:00Z');
  const pending = createFakePending(() => clock);
  const catalog = createFakeCatalog(() => clock);
  const athleteReads: string[] = [];
  const listings = createFakeListings(() => clock, options.authorized ?? true);
  const service = createResultsImport({
    listings: listings.gate,
    registry: createProviderRegistry([provider], [platform, ...(second ? [second] : []), ...(third ? [third] : [])]),
    gate: fakeGate.gate,
    identityNumbers,
    confirmations,
    organizationChain: async () => data,
    pending: pending.store,
    tournaments: catalog.catalog,
    athletes: {
      read: async (athleteId) => {
        athleteReads.push(athleteId);
        return options.athlete === undefined ? { firstName: 'Ana', lastName: 'Perez', birthDate: null, gender: null } : options.athlete;
      },
    },
    now: () => clock,
  });
  return {
    listings,
    athleteReads,
    catalog,
    provider,
    platform,
    second,
    third,
    fakeGate,
    identityNumbers,
    confirmations,
    pending,
    service,
    advanceClock: (ms: number) => void (clock += ms),
    removeProvider: () => void (data = organizations(false, true)),
    removePlatform: () => void (data = organizations(true, false)),
  };
}
const refresh = (s: ReturnType<typeof setup>) => s.service.refreshResults({ userId: USER, athleteId: ATHLETE, organizationId: ORG });
const search = (s: ReturnType<typeof setup>) =>
  s.service.findCandidates({ userId: USER, athleteId: ATHLETE, organizationId: ORG, firstName: 'Ana', lastName: 'Example' });
const unavailable = { ok: false, error: { code: 'unavailable' } };

describe('refreshResults', () => {
  it('uses the number returned by the identity read function and returns normalized results', async () => {
    const s = setup();
    expect(await refresh(s)).toEqual({ ok: true, value: [validResult] });
    expect(s.provider.calls).toEqual([{ method: 'fetchResults', argument: NUMBER }]);
  });

  it('is unavailable without a number and does not query the source', async () => {
    const s = setup({ number: null });
    expect(await refresh(s)).toEqual(unavailable);
    expect(s.provider.calls).toEqual([]);
    // The claim is spent first: authorization and the rate limit come before the number is read.
    expect(s.fakeGate.claims).toHaveLength(1);
  });

  it('does not tell an unauthorized caller whether a number exists', async () => {
    const withNumber = await refresh(setup({ authorized: false }));
    const withoutNumber = await refresh(setup({ authorized: false, number: null }));
    expect(withNumber).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(withoutNumber).toEqual(withNumber);
  });

  it.each([
    ['is the identity number', NUMBER],
    ['has a segment that is the identity number', `tournament|event|${NUMBER}`],
    ['has a segment that is the identity number once normalized', 'tournament|event|0000000000.SYNTHETIC'],
    ['has a segment that is the identity number once spaces and case are ignored', 'tournament| 0000000000 synthetic |1'],
  ])('is unavailable when a source result key %s, and never repeats the number', async (_name, sourceResultKey) => {
    const s = setup({ providerOptions: { results: [validResult, { ...validResult, sourceResultKey }] } });
    const outcome = await refresh(s);
    expect(outcome).toEqual(unavailable);
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
  });

  it('accepts a source result key that only holds the identity number inside a longer segment', async () => {
    const results = [{ ...validResult, sourceResultKey: `k-${NUMBER}-1` }, { ...validResult, sourceResultKey: `tournament|event|${NUMBER}0` }];
    expect(await refresh(setup({ providerOptions: { results } }))).toEqual({ ok: true, value: results });
  });

  it('claims with the athlete, the user, the provider, the interval and the time a confirmed search lends its claim', async () => {
    const s = setup();
    await refresh(s);
    expect(s.fakeGate.claims).toEqual([{ athleteId: ATHLETE, userId: USER, provider: PROVIDER, intervalMs: QUERY_INTERVAL_MS, searchTtlMs: CANDIDATE_TTL_MS }]);
  });

  it('does not query the source again within the interval and reports when to retry', async () => {
    const s = setup();
    const startedAt = s.fakeGate.now();
    await refresh(s);
    s.fakeGate.advance(QUERY_INTERVAL_MS / 2);
    const second = await refresh(s);
    expect(second).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(startedAt + QUERY_INTERVAL_MS).toISOString() } });
    expect(s.provider.calls).toHaveLength(1);
  });

  it('queries again after the interval', async () => {
    const s = setup();
    await refresh(s);
    s.fakeGate.advance(QUERY_INTERVAL_MS);
    expect((await refresh(s)).ok).toBe(true);
    expect(s.provider.calls).toHaveLength(2);
  });

  it('does not read the identity number nor query the source when import_official_results is not in force', async () => {
    const s = setup({ authorized: false });
    expect(await refresh(s)).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(s.identityNumbers.reads).toEqual([]);
    expect(s.provider.calls).toEqual([]);
  });

  it('answers no_provider without spending a claim', async () => {
    const s = setup({ withProvider: false });
    expect(await refresh(s)).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.fakeGate.claims).toEqual([]);
  });

  it('keeps a missing time as null', async () => {
    const s = setup({ providerOptions: { results: [{ ...validResult, hundredths: null }] } });
    expect(await refresh(s)).toEqual({ ok: true, value: [{ ...validResult, hundredths: null }] });
  });

  it('drops fields that are not part of a normalized result', async () => {
    const s = setup({ providerOptions: { results: [{ ...validResult, idNumber: NUMBER, birthDate: '2012-01-01' }] } });
    const outcome = await refresh(s);
    expect(outcome).toEqual({ ok: true, value: [validResult] });
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
    expect(JSON.stringify(outcome)).not.toContain('2012-01-01');
  });

  it('returns an empty list when the source has no results', async () => {
    const s = setup({ providerOptions: { results: undefined } });
    expect(await refresh(s)).toEqual({ ok: true, value: [] });
  });

  it.each<[string, Record<string, unknown>]>([
    ['unknown stroke', { stroke: 'XX' }],
    ['unknown distance', { distance: '33m' }],
    ['unknown pool', { pool: 'YDS' }],
    ['zero time', { hundredths: 0 }],
    ['negative time', { hundredths: -5 }],
    ['fractional time', { hundredths: 28.9 }],
    ['time as text', { hundredths: '2890' }],
    ['undefined time', { hundredths: undefined }],
    ['date in another format', { swumOn: '14/03/2026' }],
    ['date that does not exist', { swumOn: '2026-02-30' }],
    ['missing date', { swumOn: undefined }],
    ['empty source key', { sourceResultKey: '' }],
    ['numeric source key', { sourceResultKey: 12 }],
    ['competition of another type', { competition: 5 }],
    ['undefined competition', { competition: undefined }],
  ])('makes the whole call unavailable for %s', async (_name, override) => {
    const s = setup({ providerOptions: { results: [validResult, { ...validResult, ...override }] } });
    expect(await refresh(s)).toEqual(unavailable);
  });

  it('is unavailable when the source does not return a list or an item is not an object', async () => {
    expect(await refresh(setup({ providerOptions: { results: ['x'] } }))).toEqual(unavailable);
    expect(await refresh(setup({ providerOptions: { results: [null] } }))).toEqual(unavailable);
  });

  it.each([new ProviderUnavailableError('source down'), new Error('boom')])('maps an adapter throw to unavailable without leaking it', async (failWith) => {
    const s = setup({ providerOptions: { failWith } });
    const outcome = await refresh(s);
    expect(outcome).toEqual(unavailable);
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
  });
});

describe('findCandidates', () => {
  const candidate = { sourceAthleteKey: 'k-1', name: 'Ana Example', affiliations: [{ club: 'Synthetic Club', league: null, years: [2025, 2026] }], resultCount: 3 };
  const shown = { id: expect.any(String), name: 'Ana Example', affiliations: candidate.affiliations, resultCount: 3 };

  it('passes the stored number when there is one', async () => {
    const s = setup({ providerOptions: { candidates: [candidate] } });
    expect(await search(s)).toEqual({ ok: true, value: [shown] });
    expect(s.provider.calls).toEqual([{ method: 'findCandidates', argument: { firstName: 'Ana', lastName: 'Example', identityNumber: NUMBER } }]);
  });

  it('passes null when there is no stored number', async () => {
    const s = setup({ number: null, providerOptions: { candidates: [candidate] } });
    await search(s);
    expect(s.provider.calls).toEqual([{ method: 'findCandidates', argument: { firstName: 'Ana', lastName: 'Example', identityNumber: null } }]);
  });

  it('never returns the source reference to the device', async () => {
    const s = setup({ providerOptions: { candidates: [candidate, { ...candidate, sourceAthleteKey: 'k-2' }] } });
    const outcome = await search(s);
    expect(outcome.ok && outcome.value.every((c) => !('sourceAthleteKey' in c))).toBe(true);
    expect(JSON.stringify(outcome)).not.toMatch(/k-1|k-2/);
  });

  it('gives each candidate its own opaque id that does not contain the reference', async () => {
    const s = setup({ providerOptions: { candidates: [candidate, { ...candidate, sourceAthleteKey: 'k-2' }] } });
    const outcome = await search(s);
    if (!outcome.ok) throw new Error('expected candidates');
    const [first, second] = outcome.value;
    expect(first.id).not.toEqual(second.id);
    expect(first.id).not.toContain('k-1');
  });

  it('claims without a search time to live: a search is always an independent query', async () => {
    const s = setup({ providerOptions: { candidates: [candidate] } });
    await search(s);
    expect(s.fakeGate.claims).toEqual([{ athleteId: ATHLETE, userId: USER, provider: PROVIDER, intervalMs: QUERY_INTERVAL_MS }]);
  });

  it('shares the rate limit with refresh', async () => {
    const s = setup({ providerOptions: { candidates: [candidate] } });
    await search(s);
    const second = await refresh(s);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe('rate_limited');
    expect(s.provider.calls).toHaveLength(1);
  });

  it('does not query the source within the interval and queries again after it', async () => {
    const s = setup({ providerOptions: { candidates: [candidate] } });
    const startedAt = s.fakeGate.now();
    await search(s);
    expect(await search(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(startedAt + QUERY_INTERVAL_MS).toISOString() } });
    expect(s.provider.calls).toHaveLength(1);
    s.fakeGate.advance(QUERY_INTERVAL_MS);
    expect((await search(s)).ok).toBe(true);
    expect(s.provider.calls).toHaveLength(2);
  });

  it('does not query the source when the user is not authorized, nor without a provider', async () => {
    const denied = setup({ authorized: false });
    expect(await search(denied)).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(denied.identityNumbers.reads).toEqual([]);
    expect(denied.provider.calls).toEqual([]);
    const none = setup({ withProvider: false });
    expect(await search(none)).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(none.fakeGate.claims).toEqual([]);
  });

  it('keeps only the candidate fields', async () => {
    const s = setup({ providerOptions: { candidates: [{ ...candidate, idNumber: NUMBER, birthDate: '2012-01-01' }] } });
    const outcome = await search(s);
    expect(outcome).toEqual({ ok: true, value: [shown] });
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
    expect(JSON.stringify(outcome)).not.toContain('2012-01-01');
  });

  it.each<[string, Record<string, unknown>]>([
    ['empty key', { sourceAthleteKey: '' }],
    ['name of another type', { name: 7 }],
    ['affiliations not a list', { affiliations: 'x' }],
    ['club of another type', { affiliations: [{ club: 4, league: null, years: [] }] }],
    ['missing league', { affiliations: [{ club: null, years: [] }] }],
    ['fractional year', { affiliations: [{ club: null, league: null, years: [2025.5] }] }],
    ['negative count', { resultCount: -1 }],
    ['fractional count', { resultCount: 1.5 }],
  ])('makes the whole call unavailable for %s', async (_name, override) => {
    const s = setup({ providerOptions: { candidates: [{ ...candidate, ...override }] } });
    expect(await search(s)).toEqual(unavailable);
  });

  it('maps an adapter throw to unavailable', async () => {
    const s = setup({ providerOptions: { failWith: new ProviderUnavailableError('changed shape') } });
    expect(await search(s)).toEqual(unavailable);
  });
});

describe('confirmCandidate', () => {
  const candidate = { sourceAthleteKey: 'k-1', name: 'Ana Example', affiliations: [{ club: 'Synthetic Club', league: null, years: [2025, 2026] }], resultCount: 3 };

  async function searched(options: Parameters<typeof setup>[0] = {}) {
    const s = setup({ number: null, ...options, providerOptions: { candidates: [candidate] } });
    const outcome = await search(s);
    if (!outcome.ok) throw new Error('search failed');
    return { s, candidateId: outcome.value[0].id };
  }
  const confirm = (s: ReturnType<typeof setup>, candidateId: string, overrides: Partial<{ userId: string; athleteId: string; organizationId: string }> = {}) =>
    s.service.confirmCandidate({ userId: USER, athleteId: ATHLETE, organizationId: ORG, candidateId, ...overrides });

  it('records the evidence without the source reference, then saves the reference', async () => {
    const { s, candidateId } = await searched();
    expect(await confirm(s, candidateId)).toEqual({ ok: true, value: undefined });
    expect(s.confirmations.recorded).toEqual([
      {
        athleteId: ATHLETE,
        organizationId: ORG,
        userId: USER,
        evidence: { name: 'Ana Example', affiliations: candidate.affiliations, resultCount: 3 },
      },
    ]);
    expect(JSON.stringify(s.confirmations.recorded)).not.toContain('k-1');
    expect(s.identityNumbers.saved).toEqual([[ATHLETE, 'k-1']]);
    expect(s.confirmations.recorded).toHaveLength(1);
    expect(s.confirmations.removed).toEqual([]);
  });

  it('does not spend the rate-limit claim, so the first results query after confirming is allowed', async () => {
    const { s, candidateId } = await searched();
    const claimsBefore = s.fakeGate.claims.length;
    await confirm(s, candidateId);
    expect(s.fakeGate.claims).toHaveLength(claimsBefore);
  });

  it('rejects an id that findCandidates did not return, with nothing recorded or saved', async () => {
    const { s } = await searched();
    expect(await confirm(s, 'made-up-id')).toEqual({ ok: false, error: { code: 'unknown_id' } });
    expect(s.confirmations.recorded).toEqual([]);
    expect(s.identityNumbers.saved).toEqual([]);
  });

  it('never uses a candidate built by the caller: the source reference of the request is ignored', async () => {
    const { s, candidateId } = await searched();
    const forged = { userId: USER, athleteId: ATHLETE, organizationId: ORG, candidateId, candidate: { ...candidate, sourceAthleteKey: 'forged-key', name: 'Someone Else' } };
    await s.service.confirmCandidate(forged as unknown as Parameters<typeof s.service.confirmCandidate>[0]);
    expect(s.identityNumbers.saved).toEqual([[ATHLETE, 'k-1']]);
    expect(s.confirmations.recorded[0].evidence.name).toBe('Ana Example');
  });

  it.each<[string, Partial<{ userId: string; athleteId: string; organizationId: string }>]>([
    ['another user', { userId: 'user-2' }],
    ['another athlete', { athleteId: 'athlete-2' }],
    ['another organization', { organizationId: 'other-org' }],
  ])('rejects an id issued for %s', async (_name, overrides) => {
    const { s, candidateId } = await searched();
    expect(await confirm(s, candidateId, overrides)).toEqual({ ok: false, error: { code: 'unknown_id' } });
    expect(s.confirmations.recorded).toEqual([]);
  });

  it('rejects an id after its lifetime', async () => {
    const { s, candidateId } = await searched();
    s.advanceClock(CANDIDATE_TTL_MS + 1);
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'unknown_id' } });
  });

  it('accepts an id only once', async () => {
    const { s, candidateId } = await searched();
    await confirm(s, candidateId);
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'unknown_id' } });
    expect(s.confirmations.recorded).toHaveLength(1);
  });

  it('is not confirmed when import_official_results is not in force, and saves nothing', async () => {
    const { s, candidateId } = await searched();
    const readsBefore = s.identityNumbers.reads.length;
    s.confirmations.reject(new NotAuthorizedError());
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(s.identityNumbers.saved).toEqual([]);
    expect(s.identityNumbers.reads).toHaveLength(readsBefore);
  });

  it('answers no_provider when the organization lost its provider after the search', async () => {
    const { s, candidateId } = await searched();
    s.removeProvider();
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.confirmations.recorded).toEqual([]);
  });

  it('removes the evidence when saving the number fails, so none is left without a number', async () => {
    const { s, candidateId } = await searched();
    s.identityNumbers.failSave(new Error('database down'));
    await expect(confirm(s, candidateId)).rejects.toThrow('database down');
    expect(s.confirmations.recorded).toHaveLength(1);
    expect(s.confirmations.removed).toEqual(s.confirmations.recordedIds);
    expect(s.confirmations.stored()).toEqual([]);
  });

  it('can be retried after a failed save', async () => {
    const { s, candidateId } = await searched();
    s.identityNumbers.failSave(new Error('database down'));
    await expect(confirm(s, candidateId)).rejects.toThrow();
    s.identityNumbers.failSave(undefined);
    expect(await confirm(s, candidateId)).toEqual({ ok: true, value: undefined });
    expect(s.confirmations.stored()).toHaveLength(1);
  });

  it('reports the failure and the orphan when the compensation fails too', async () => {
    const { s, candidateId } = await searched();
    s.identityNumbers.failSave(new Error('database down'));
    s.confirmations.failRemove(new Error('also down'));
    await expect(confirm(s, candidateId)).rejects.toThrow(OrphanedConfirmationError);
  });

  it('keeps a stored number when it is the same one, without saving it again', async () => {
    const { s, candidateId } = await searched({ number: 'k-1' });
    expect(await confirm(s, candidateId)).toEqual({ ok: true, value: undefined });
    expect(s.identityNumbers.saved).toEqual([]);
    expect(s.confirmations.stored()).toHaveLength(1);
  });

  it('never replaces a different stored number: nothing is saved and the evidence is removed', async () => {
    const { s, candidateId } = await searched({ number: NUMBER });
    const outcome = await confirm(s, candidateId);
    expect(outcome).toEqual({ ok: false, error: { code: 'identity_number_conflict' } });
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
    expect(s.identityNumbers.saved).toEqual([]);
    expect(s.confirmations.stored()).toEqual([]);
  });

  it('leaves no pending entry after confirming', async () => {
    const { s, candidateId } = await searched();
    expect(s.pending.rows.has(candidateId)).toBe(true);
    await confirm(s, candidateId);
    expect(s.pending.rows.size).toBe(0);
  });

  it('keeps the source reference only in the pending entry, never in anything the device receives', async () => {
    const { s, candidateId } = await searched();
    expect(s.pending.rows.get(candidateId)).toMatchObject({ reference: 'k-1', provider: 'zz-test' });
  });

  it('rejects an entry of another provider than the organization resolves to now', async () => {
    const { s } = await searched();
    const id = await s.pending.store.put({
      kind: 'search', userId: USER, athleteId: ATHLETE, organizationId: ORG, provider: 'zz-other', reference: 'k-9',
      payload: { name: 'Ana Example', affiliations: [], resultCount: 1 }, ttlMs: 60_000,
    });
    expect(await confirm(s, id)).toEqual({ ok: false, error: { code: 'unknown_id' } });
    expect(s.confirmations.recorded).toEqual([]);
    expect(s.identityNumbers.saved).toEqual([]);
  });

  it('puts the entry back with the time it had left after a failure, never with a longer life', async () => {
    const { s, candidateId } = await searched();
    const expiresAt = s.pending.rows.get(candidateId)!.expiresAt;
    s.advanceClock(5 * 60 * 1000);
    s.identityNumbers.failSave(new Error('database down'));
    await expect(confirm(s, candidateId)).rejects.toThrow('database down');
    expect(s.pending.rows.get(candidateId)?.expiresAt).toBe(expiresAt);
  });

  it('asks the store not to let the restored entry live past the instant it was due to expire', async () => {
    const { s, candidateId } = await searched();
    const expiresAt = s.pending.rows.get(candidateId)!.expiresAt;
    s.identityNumbers.failSave(new Error('database down'));
    await expect(confirm(s, candidateId)).rejects.toThrow('database down');
    expect(s.pending.rows.get(candidateId)).toMatchObject({ restoreUntil: expiresAt });
  });

  it('removes the evidence and spends the entry when the source key is not a valid number: retrying cannot work', async () => {
    const { s, candidateId } = await searched();
    s.identityNumbers.failSave(new InvalidSourceKeyError());
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'unavailable' } });
    expect(s.confirmations.stored()).toEqual([]);
    expect(s.pending.rows.has(candidateId)).toBe(false);
  });

  it('answers not_authorized, with the evidence removed, when the authorization is withdrawn while keeping the number', async () => {
    const { s, candidateId } = await searched();
    s.identityNumbers.failSave(new NotAuthorizedError());
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(s.confirmations.stored()).toEqual([]);
    expect(s.pending.rows.has(candidateId)).toBe(true);
  });

  it.each([
    ['a conflicting number', { number: NUMBER }],
    ['a missing authorization', { number: null }],
  ])('keeps the id usable for another try after %s', async (name, options) => {
    const { s, candidateId } = await searched(options);
    if (name === 'a missing authorization') s.confirmations.reject(new NotAuthorizedError());
    expect((await confirm(s, candidateId)).ok).toBe(false);
    expect(s.pending.rows.has(candidateId)).toBe(true);
  });

  it('does not put the entry back after a success: the id cannot be reused', async () => {
    const { s, candidateId } = await searched();
    await confirm(s, candidateId);
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'unknown_id' } });
    expect(s.pending.rows.has(candidateId)).toBe(false);
  });

  it('records one piece of evidence when two requests confirm the same id at once, and the other gets unknown_id', async () => {
    const { s, candidateId } = await searched();
    const [first, second] = await Promise.all([confirm(s, candidateId), confirm(s, candidateId)]);
    expect([first, second].filter((outcome) => outcome.ok)).toHaveLength(1);
    expect([first, second].filter((outcome) => !outcome.ok && outcome.error.code === 'unknown_id')).toHaveLength(1);
    expect(s.confirmations.recorded).toHaveLength(1);
    expect(s.confirmations.stored()).toHaveLength(1);
    expect(s.identityNumbers.saved).toEqual([[ATHLETE, 'k-1']]);
  });
});

// Issue #836: search -> confirm -> results of the same person and athlete is one flow, one claim.
describe('search, confirm and results as one flow', () => {
  const candidate = { sourceAthleteKey: 'k-1', name: 'Ana Example', affiliations: [], resultCount: 1 };
  const THIRTY_SIX_SECONDS = 36_000;

  // The athlete's number is the candidate's key, so the refresh after confirming can read it.
  async function searchedAndConfirmed() {
    const s = setup({ number: 'k-1', providerOptions: { candidates: [candidate], results: [validResult] } });
    const startedAt = s.fakeGate.now();
    const outcome = await search(s);
    if (!outcome.ok) throw new Error('search failed');
    const confirmed = await s.service.confirmCandidate({ userId: USER, athleteId: ATHLETE, organizationId: ORG, candidateId: outcome.value[0].id });
    expect(confirmed.ok).toBe(true);
    return { s, startedAt };
  }

  it('lets the first results query after the confirmed search through, where it used to be rate limited', async () => {
    const { s } = await searchedAndConfirmed();
    s.fakeGate.advance(THIRTY_SIX_SECONDS);
    expect(await refresh(s)).toEqual({ ok: true, value: [validResult] });
    expect(s.provider.calls.map((call) => call.method)).toEqual(['findCandidates', 'fetchResults']);
  });

  it("spends the search's claim once: a second results query right after is rate limited from the moment the claim was used", async () => {
    const { s } = await searchedAndConfirmed();
    s.fakeGate.advance(THIRTY_SIX_SECONDS);
    const usedAt = s.fakeGate.now();
    await refresh(s);
    s.fakeGate.advance(1_000);
    expect(await refresh(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(usedAt + QUERY_INTERVAL_MS).toISOString() } });
    expect(s.provider.calls.map((call) => call.method)).toEqual(['findCandidates', 'fetchResults']);
  });

  it('keeps the limit of independent searches: a second search inside the interval is rate limited and does not move the window', async () => {
    const { s, startedAt } = await searchedAndConfirmed();
    s.fakeGate.advance(THIRTY_SIX_SECONDS);
    expect(await search(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(startedAt + QUERY_INTERVAL_MS).toISOString() } });
    expect(s.fakeGate.lastQueryAt(ATHLETE)).toBe(startedAt);
    // The refused search left the shared claim in place.
    expect((await refresh(s)).ok).toBe(true);
  });

  it("asks for a claim of its own past the search's time to live", async () => {
    const { s } = await searchedAndConfirmed();
    s.fakeGate.advance(CANDIDATE_TTL_MS + 1);
    const askedAt = s.fakeGate.now();
    expect((await refresh(s)).ok).toBe(true);
    // Not the shared path: the window moved to this query, so another one right after is refused.
    expect(s.fakeGate.lastQueryAt(ATHLETE)).toBe(askedAt);
    expect((await refresh(s)).ok).toBe(false);
  });

  it('does not share the claim of a search that was never confirmed', async () => {
    const s = setup({ number: 'k-1', providerOptions: { candidates: [candidate], results: [validResult] } });
    await search(s);
    s.fakeGate.advance(THIRTY_SIX_SECONDS);
    const outcome = await refresh(s);
    expect(!outcome.ok && outcome.error.code).toBe('rate_limited');
  });

  it('gives back the shared claim when the results query fails: a short wait, then the results query is allowed', async () => {
    const { s } = await searchedAndConfirmed();
    s.fakeGate.advance(THIRTY_SIX_SECONDS);
    const failedAt = s.fakeGate.now();
    s.provider.setFailure(new SourceUnreachableError());
    expect(await refresh(s)).toEqual(unavailable);
    s.fakeGate.advance(RETRY_AFTER_FAILURE_MS - 1_000);
    // The released claim is not shared again: it waits the short time, not the rest of the search's interval.
    expect(await refresh(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(failedAt + RETRY_AFTER_FAILURE_MS).toISOString() } });
    s.fakeGate.advance(1_000);
    s.provider.setFailure(undefined);
    expect(await refresh(s)).toEqual({ ok: true, value: [validResult] });
  });
});

// Issue #888: a source query that fails (timeout, 5xx, network) does not spend the whole window.
describe('a source query that fails', () => {
  const down = new SourceUnreachableError();
  const rateLimitedAt = (at: number) => ({ ok: false, error: { code: 'rate_limited', retryAt: new Date(at).toISOString() } });

  it('gives the search claim back: a short wait, then a search is allowed again', async () => {
    const s = setup({ providerOptions: { failWith: down } });
    const failedAt = s.fakeGate.now();
    expect(await search(s)).toEqual(unavailable);
    s.fakeGate.advance(59_000);
    expect(await search(s)).toEqual(rateLimitedAt(failedAt + RETRY_AFTER_FAILURE_MS));
    s.fakeGate.advance(1_000);
    s.provider.setFailure(undefined);
    expect((await search(s)).ok).toBe(true);
    expect(s.provider.calls.map((call) => call.method)).toEqual(['findCandidates', 'findCandidates']);
  });

  it('gives the refresh claim back: a short wait, then a refresh is allowed again', async () => {
    const s = setup({ providerOptions: { failWith: down } });
    const failedAt = s.fakeGate.now();
    expect(await refresh(s)).toEqual(unavailable);
    s.fakeGate.advance(59_000);
    expect(await refresh(s)).toEqual(rateLimitedAt(failedAt + RETRY_AFTER_FAILURE_MS));
    s.fakeGate.advance(1_000);
    s.provider.setFailure(undefined);
    expect(await refresh(s)).toEqual({ ok: true, value: [validResult] });
  });

  // The port tells a source that did not answer (network, timeout, 5xx) from one that answered something unusable (4xx, a changed page).
  it.each<[string, Error]>([
    ['an unavailable error that is not about reaching the source', new ProviderUnavailableError('changed shape')],
    ['any other error', new Error('boom')],
  ])('keeps the whole window when the adapter throws %s: retrying soon cannot work', async (_name, failWith) => {
    const s = setup({ providerOptions: { failWith } });
    const startedAt = s.fakeGate.now();
    expect(await refresh(s)).toEqual(unavailable);
    expect(s.fakeGate.releases).toEqual([]);
    s.fakeGate.advance(HALF_WINDOW_MS);
    expect(await refresh(s)).toEqual(rateLimitedAt(startedAt + QUERY_INTERVAL_MS));
    expect(await search(s)).toEqual(rateLimitedAt(startedAt + QUERY_INTERVAL_MS));
  });

  it('releases with the athlete, the provider, the exact claim it took, the interval and the short wait', async () => {
    const s = setup({ providerOptions: { failWith: down } });
    await refresh(s);
    expect(s.fakeGate.releases).toEqual([
      { athleteId: ATHLETE, provider: PROVIDER, claimedAt: s.fakeGate.lastToken(ATHLETE), intervalMs: QUERY_INTERVAL_MS, retryAfterMs: RETRY_AFTER_FAILURE_MS },
    ]);
  });

  it('keeps the whole window after a success: past the short wait the next query is still rate limited', async () => {
    const s = setup();
    const startedAt = s.fakeGate.now();
    expect((await refresh(s)).ok).toBe(true);
    s.fakeGate.advance(HALF_WINDOW_MS);
    expect(await refresh(s)).toEqual(rateLimitedAt(startedAt + QUERY_INTERVAL_MS));
    s.fakeGate.advance(QUERY_INTERVAL_MS - HALF_WINDOW_MS - 1_000);
    expect((await refresh(s)).ok).toBe(false);
    s.fakeGate.advance(1_000);
    expect((await refresh(s)).ok).toBe(true);
    expect(s.fakeGate.releases).toEqual([]);
  });

  it.each<[string, 'refresh' | 'search', Record<string, unknown[]>]>([
    ['a refresh whose results fail cleaning', 'refresh', { results: [validResult, { ...validResult, stroke: 'XX' }] }],
    ['a refresh whose result key has a segment that is the number', 'refresh', { results: [{ ...validResult, sourceResultKey: `t|e|${NUMBER}` }] }],
    ['a search whose list is not valid', 'search', { candidates: ['x'] }],
  ])('does not give the claim back when the source answered: %s', async (_name, action, providerOptions) => {
    const s = setup({ providerOptions });
    const startedAt = s.fakeGate.now();
    expect(await (action === 'refresh' ? refresh(s) : search(s))).toEqual(unavailable);
    expect(s.fakeGate.releases).toEqual([]);
    s.fakeGate.advance(HALF_WINDOW_MS);
    expect(await (action === 'refresh' ? refresh(s) : search(s))).toEqual(rateLimitedAt(startedAt + QUERY_INTERVAL_MS));
  });

  // Issue #907: a cleaner that throws is a failure on our side, not an answer from the source.
  const unreadable = () => {
    throw new Error('unreadable');
  };
  it.each<[string, 'refresh' | 'search', Record<string, unknown[]>]>([
    ['a list that throws while it is cleaned', 'refresh', { results: new Proxy([], { get: (_target, key) => (key === 'then' ? undefined : unreadable()) }) as unknown as unknown[] }],
    ['a result that throws while it is cleaned', 'refresh', { results: [Object.defineProperty({}, 'sourceResultKey', { get: unreadable, enumerable: true })] }],
    ['a candidate that throws while it is cleaned', 'search', { candidates: [Object.defineProperty({}, 'sourceAthleteKey', { get: unreadable, enumerable: true })] }],
  ])('is unavailable and gives the claim back for %s', async (_name, action, providerOptions) => {
    const s = setup({ providerOptions });
    const failedAt = s.fakeGate.now();
    const run = () => (action === 'refresh' ? refresh(s) : search(s));
    expect(await run()).toEqual(unavailable);
    expect(s.fakeGate.releases).toHaveLength(1);
    s.fakeGate.advance(RETRY_AFTER_FAILURE_MS - 1_000);
    expect(await run()).toEqual(rateLimitedAt(failedAt + RETRY_AFTER_FAILURE_MS));
  });

  it('does not give the claim back when there is no number: the source was never asked', async () => {
    const s = setup({ number: null });
    expect(await refresh(s)).toEqual(unavailable);
    expect(s.fakeGate.releases).toEqual([]);
  });

  it('does not give the claim back when the caller is not authorized or the claim is refused', async () => {
    const s = setup({ authorized: false, providerOptions: { failWith: down } });
    await refresh(s);
    expect(s.fakeGate.releases).toEqual([]);
  });

  it('is still unavailable when giving the claim back fails: the claim just stays spent', async () => {
    const s = setup({ providerOptions: { failWith: down } });
    const startedAt = s.fakeGate.now();
    s.fakeGate.failRelease(new Error('database down'));
    expect(await refresh(s)).toEqual(unavailable);
    s.fakeGate.advance(HALF_WINDOW_MS);
    expect(await refresh(s)).toEqual(rateLimitedAt(startedAt + QUERY_INTERVAL_MS));
  });

  it('is still unavailable when giving the claim back throws before it returns a promise', async () => {
    const s = setup({ providerOptions: { failWith: down } });
    s.fakeGate.failRelease(new Error('client broke'), true);
    expect(await refresh(s)).toEqual(unavailable);
    expect(s.fakeGate.releases).toHaveLength(1);
  });
});

// Issue #896: the results platform. The person pastes a tournament address; the platform is queried by the address and the
// number, its window is its own, and confirming it offers the tournament's rows.
describe('findInTournament', () => {
  const found = {
    found: true,
    athlete: { name: 'Ana Example', club: 'Synthetic Club' },
    results: [validResult, { ...validResult, sourceResultKey: 'r-2', distance: '100m' }],
  };
  const TYPED = '7654321';
  const tournament = (s: ReturnType<typeof setup>, overrides: Partial<Parameters<ReturnType<typeof setup>['service']['findInTournament']>[0]> = {}) =>
    s.service.findInTournament({ userId: USER, athleteId: ATHLETE, url: TOURNAMENT_URL, identityNumber: null, ...overrides } as Parameters<ReturnType<typeof setup>['service']['findInTournament']>[0]);
  const shown = { id: expect.any(String), name: 'Ana Example', club: 'Synthetic Club', resultCount: 2 };

  it('claims the window of the platform provider, never the federation one, and leaves the federation window untouched', async () => {
    const s = setup({ platformOptions: { search: found } });
    expect((await tournament(s)).ok).toBe(true);
    expect(s.fakeGate.claims).toEqual([{ athleteId: ATHLETE, userId: USER, provider: PLATFORM, intervalMs: QUERY_INTERVAL_MS }]);
    expect(s.fakeGate.lastQueryAt(ATHLETE, PROVIDER)).toBeUndefined();
    // The federation can be asked right away: the platform query did not spend its window.
    expect((await refresh(s)).ok).toBe(true);
    expect(s.provider.calls).toHaveLength(1);
  });

  it("does not spend the platform window when the federation was asked", async () => {
    const s = setup({ platformOptions: { search: found } });
    expect((await refresh(s)).ok).toBe(true);
    expect((await tournament(s)).ok).toBe(true);
    expect(s.fakeGate.claims.map((claim) => (claim as { provider: string }).provider)).toEqual([PROVIDER, PLATFORM]);
  });

  it('rate limits a second query to the platform from the first one, and reports when to retry', async () => {
    const s = setup({ platformOptions: { search: found } });
    const startedAt = s.fakeGate.now();
    await tournament(s);
    s.fakeGate.advance(QUERY_INTERVAL_MS / 2);
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(startedAt + QUERY_INTERVAL_MS).toISOString() } });
    expect(s.platform.calls).toHaveLength(1);
  });

  it('answers no_provider, with no claim and no request, for an address no platform accepts', async () => {
    const s = setup({ platformOptions: { search: found } });
    expect(await tournament(s, { url: 'https://other.example.test/tournament/1' })).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.fakeGate.claims).toEqual([]);
    expect(s.identityNumbers.reads).toEqual([]);
    expect(s.platform.calls).toEqual([]);
  });

  it('answers no_provider, with no claim and no request, when no organization holds the platform', async () => {
    const s = setup({ withPlatform: false, platformOptions: { search: found } });
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.fakeGate.claims).toEqual([]);
    expect(s.platform.calls).toEqual([]);
  });

  it('does not read the number nor query the platform when import_official_results is not in force', async () => {
    const s = setup({ authorized: false });
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(s.identityNumbers.reads).toEqual([]);
    expect(s.platform.calls).toEqual([]);
  });

  it('looks up with the stored number when there is one', async () => {
    const s = setup({ platformOptions: { search: found } });
    await tournament(s);
    expect(s.platform.calls).toEqual([{ url: TOURNAMENT_URL, identityNumber: NUMBER }]);
  });

  it('looks up with the typed number when none is stored', async () => {
    const s = setup({ number: null, platformOptions: { search: found } });
    await tournament(s, { identityNumber: TYPED });
    expect(s.platform.calls).toEqual([{ url: TOURNAMENT_URL, identityNumber: TYPED }]);
  });

  it('uses the stored number when the typed one is the same after normalizing', async () => {
    const s = setup({ number: '1234567', platformOptions: { search: found } });
    expect((await tournament(s, { identityNumber: '1.234.567' })).ok).toBe(true);
    expect(s.platform.calls).toEqual([{ url: TOURNAMENT_URL, identityNumber: '1234567' }]);
  });

  it('answers identity_number_conflict, without the number and without a request, when the typed number differs from the stored one', async () => {
    const s = setup({ platformOptions: { search: found } });
    const outcome = await tournament(s, { identityNumber: TYPED });
    expect(outcome).toEqual({ ok: false, error: { code: 'identity_number_conflict' } });
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
    expect(JSON.stringify(outcome)).not.toContain(TYPED);
    expect(s.platform.calls).toEqual([]);
    expect(s.pending.rows.size).toBe(0);
  });

  it('answers identity_number_required, with the claim spent, when there is no stored nor typed number', async () => {
    const s = setup({ number: null, platformOptions: { search: found } });
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'identity_number_required' } });
    expect(s.fakeGate.claims).toHaveLength(1);
    expect(s.platform.calls).toEqual([]);
    expect(s.fakeGate.releases).toEqual([]);
  });

  it('answers a null candidate, and keeps nothing, when the tournament does not have the number', async () => {
    const s = setup({ platformOptions: { search: { found: false } } });
    expect(await tournament(s)).toEqual({ ok: true, value: { organizationId: PLATFORM_ORG, candidate: null } });
    expect(s.pending.rows.size).toBe(0);
  });

  it('offers one candidate and keeps the tournament rows on the server, encrypted, with the number as the reference', async () => {
    const s = setup({ number: null, platformOptions: { search: found } });
    const outcome = await tournament(s, { identityNumber: TYPED });
    expect(outcome).toEqual({ ok: true, value: { organizationId: PLATFORM_ORG, candidate: shown } });
    if (!outcome.ok || !outcome.value.candidate) throw new Error('expected a candidate');
    expect(s.pending.rows.size).toBe(1);
    expect(s.pending.rows.get(outcome.value.candidate.id)).toEqual({
      kind: 'search',
      userId: USER,
      athleteId: ATHLETE,
      organizationId: PLATFORM_ORG,
      provider: PLATFORM,
      reference: TYPED,
      payload: { name: 'Ana Example', affiliations: [{ club: 'Synthetic Club', league: null, years: [] }], resultCount: 2, results: found.results, matchedBy: 'identity_number' },
      expiresAt: Date.parse('2026-10-28T10:00:00Z') + CANDIDATE_TTL_MS,
    });
    // The device gets the id, the name, the club and the count: no number, no key, no row.
    const shownText = JSON.stringify(outcome);
    for (const secret of [TYPED, 'r-1', 'r-2', 'Synthetic Open']) expect(shownText).not.toContain(secret);
  });

  it('keeps only the declared fields of what the platform answers', async () => {
    const extra = { ...found, athlete: { ...found.athlete, birthDate: '2012-01-01', license: NUMBER }, results: [{ ...validResult, idNumber: NUMBER, birthDate: '2012-01-01' }] };
    const s = setup({ platformOptions: { search: extra } });
    const outcome = await tournament(s);
    expect(outcome.ok).toBe(true);
    const [row] = [...s.pending.rows.values()];
    expect(row.payload).toEqual({ name: 'Ana Example', affiliations: [{ club: 'Synthetic Club', league: null, years: [] }], resultCount: 1, results: [validResult], matchedBy: 'identity_number' });
    expect(JSON.stringify(outcome)).not.toMatch(/2012-01-01|0000000000/);
  });

  it('accepts an athlete without a club', async () => {
    const s = setup({ platformOptions: { search: { ...found, athlete: { name: 'Ana Example', club: null } } } });
    expect(await tournament(s)).toEqual({ ok: true, value: { organizationId: PLATFORM_ORG, candidate: { ...shown, club: null } } });
  });

  it.each<[string, unknown]>([
    ['an answer that is not an object', 'x'],
    ['an answer without found', {}],
    ['found as text', { ...found, found: 'yes' }],
    ['no athlete', { found: true, results: [] }],
    ['a name of another type', { ...found, athlete: { name: 7, club: null } }],
    ['a club of another type', { ...found, athlete: { name: 'Ana', club: 4 } }],
    ['results that are not a list', { ...found, results: 'x' }],
    ['a result that is not valid', { ...found, results: [validResult, { ...validResult, stroke: 'XX' }] }],
  ])('is unavailable, and keeps nothing, for %s', async (_name, search) => {
    const s = setup({ platformOptions: { search } });
    expect(await tournament(s)).toEqual(unavailable);
    expect(s.pending.rows.size).toBe(0);
    // The platform answered something unusable: the window stays spent.
    expect(s.fakeGate.releases).toEqual([]);
  });

  it('is unavailable, with nothing kept, when a result key has a segment that is the number; a number inside a longer id is fine', async () => {
    const bad = setup({ platformOptions: { search: { ...found, results: [validResult, { ...validResult, sourceResultKey: `t|e|${NUMBER}` }] } } });
    const outcome = await tournament(bad);
    expect(outcome).toEqual(unavailable);
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
    expect(bad.pending.rows.size).toBe(0);
    const fine = setup({ platformOptions: { search: { ...found, results: [{ ...validResult, sourceResultKey: `t|e|${NUMBER}-1` }] } } });
    expect((await tournament(fine)).ok).toBe(true);
  });

  it('gives the platform claim back, with the platform provider, when the platform did not answer', async () => {
    const s = setup({ platformOptions: { failWith: new SourceUnreachableError() } });
    const failedAt = s.fakeGate.now();
    expect(await tournament(s)).toEqual(unavailable);
    expect(s.fakeGate.releases).toEqual([
      { athleteId: ATHLETE, provider: PLATFORM, claimedAt: s.fakeGate.lastToken(ATHLETE, PLATFORM), intervalMs: QUERY_INTERVAL_MS, retryAfterMs: RETRY_AFTER_FAILURE_MS },
    ]);
    s.fakeGate.advance(RETRY_AFTER_FAILURE_MS - 1_000);
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(failedAt + RETRY_AFTER_FAILURE_MS).toISOString() } });
    s.fakeGate.advance(1_000);
    s.platform.setFailure(undefined);
    expect((await tournament(s)).ok).toBe(true);
  });

  it.each<[string, Error]>([
    ['an unavailable error that is not about reaching the platform', new ProviderUnavailableError('changed shape')],
    ['any other error', new Error('boom')],
  ])('keeps the whole platform window when the adapter throws %s, and never repeats it', async (_name, failWith) => {
    const s = setup({ platformOptions: { failWith } });
    const startedAt = s.fakeGate.now();
    const outcome = await tournament(s);
    expect(outcome).toEqual(unavailable);
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
    expect(s.fakeGate.releases).toEqual([]);
    s.fakeGate.advance(HALF_WINDOW_MS);
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(startedAt + QUERY_INTERVAL_MS).toISOString() } });
  });

  it('answers the reason no_file when the tournament has no file, and keeps the whole platform window as before', async () => {
    const s = setup({ platformOptions: { failWith: new NoFileError() } });
    const startedAt = s.fakeGate.now();
    const outcome = await tournament(s);
    expect(outcome).toEqual({ ok: false, error: { code: 'unavailable', reason: 'no_file' } });
    expect(JSON.stringify(outcome)).not.toContain(NUMBER);
    expect(s.fakeGate.releases).toEqual([]);
    s.fakeGate.advance(HALF_WINDOW_MS);
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: new Date(startedAt + QUERY_INTERVAL_MS).toISOString() } });
  });

  it('answers no reason for any other platform failure, and none for a federation that reports no file', async () => {
    for (const failWith of [new SourceUnreachableError(), new ProviderUnavailableError('changed shape'), new Error('boom')]) {
      expect(await tournament(setup({ platformOptions: { failWith } }))).toStrictEqual(unavailable);
    }
    expect(await refresh(setup({ providerOptions: { failWith: new NoFileError() } }))).toStrictEqual(unavailable);
  });

  it('gives the claim back when an answer throws while it is cleaned: a failure on our side', async () => {
    const unreadable = Object.defineProperty({}, 'found', { get: () => { throw new Error('unreadable'); }, enumerable: true });
    const s = setup({ platformOptions: { search: unreadable } });
    expect(await tournament(s)).toEqual(unavailable);
    expect(s.fakeGate.releases).toHaveLength(1);
  });

  it('answers not_authorized when the authorization is withdrawn while keeping the candidate', async () => {
    const s = setup({ platformOptions: { search: found } });
    s.pending.store.put = async () => {
      throw new NotAuthorizedError();
    };
    expect(await tournament(s)).toEqual({ ok: false, error: { code: 'not_authorized' } });
  });
});

describe('confirming a candidate of the platform', () => {
  const TYPED = '7654321';
  const second = { ...validResult, sourceResultKey: 'r-2', distance: '100m' };
  const answer = { found: true, athlete: { name: 'Ana Example', club: 'Synthetic Club' }, results: [validResult, second] };
  const { sourceResultKey: _key, ...firstPayload } = validResult;
  const { sourceResultKey: _key2, ...secondPayload } = second;

  async function searched(options: Parameters<typeof setup>[0] = {}) {
    const s = setup({ number: null, platformOptions: { search: answer }, ...options });
    const outcome = await s.service.findInTournament({ userId: USER, athleteId: ATHLETE, url: TOURNAMENT_URL, identityNumber: TYPED });
    if (!outcome.ok || !outcome.value.candidate) throw new Error('search failed');
    return { s, candidateId: outcome.value.candidate.id };
  }
  const confirm = (s: ReturnType<typeof setup>, candidateId: string, organizationId = PLATFORM_ORG) =>
    s.service.confirmCandidate({ userId: USER, athleteId: ATHLETE, organizationId, candidateId });

  it('records the evidence without the rows or the key, and keeps the typed number', async () => {
    const { s, candidateId } = await searched();
    await confirm(s, candidateId);
    expect(s.confirmations.recorded).toEqual([
      {
        athleteId: ATHLETE,
        organizationId: PLATFORM_ORG,
        userId: USER,
        evidence: { name: 'Ana Example', affiliations: [{ club: 'Synthetic Club', league: null, years: [] }], resultCount: 2 },
      },
    ]);
    expect(JSON.stringify(s.confirmations.recorded)).not.toMatch(/"r-[12]"/);
    expect(s.identityNumbers.saved).toEqual([[ATHLETE, TYPED]]);
  });

  it('offers each row behind an opaque id and nothing else, and waits for the guardian to choose', async () => {
    const { s, candidateId } = await searched();
    const outcome = await confirm(s, candidateId);
    expect(outcome).toEqual({
      ok: true,
      value: { results: [{ id: expect.any(String), ...firstPayload }, { id: expect.any(String), ...secondPayload }] },
    });
    expect(JSON.stringify(outcome)).not.toMatch(/"r-[12]"/);
    if (!outcome.ok || !outcome.value) throw new Error('expected results');
    const [first, other] = outcome.value.results;
    expect(first.id).not.toEqual(other.id);
    // The entries are what `results` leaves for `import`: kind results, the key as the reference, the rest as the payload, 15 minutes.
    expect(s.pending.rows.get(first.id)).toEqual({
      kind: 'results',
      userId: USER,
      athleteId: ATHLETE,
      organizationId: PLATFORM_ORG,
      provider: PLATFORM,
      reference: 'r-1',
      payload: firstPayload,
      expiresAt: Date.parse('2026-10-28T10:00:00Z') + 15 * 60 * 1000,
    });
    expect(s.pending.rows.get(other.id)).toMatchObject({ kind: 'results', reference: 'r-2', payload: secondPayload });
    expect(s.pending.rows.size).toBe(2);
  });

  it('offers no rows when the athlete has none in the tournament, and still confirms', async () => {
    const { s, candidateId } = await searched({ platformOptions: { search: { ...answer, results: [] } } });
    expect(await confirm(s, candidateId)).toEqual({ ok: true, value: { results: [] } });
    expect(s.confirmations.stored()).toHaveLength(1);
  });

  it('does not spend the platform window: the confirmation asks the platform for nothing', async () => {
    const { s, candidateId } = await searched();
    const claims = s.fakeGate.claims.length;
    await confirm(s, candidateId);
    expect(s.fakeGate.claims).toHaveLength(claims);
    expect(s.platform.calls).toHaveLength(1);
  });

  it('offers nothing and removes the evidence when a different number is already stored', async () => {
    const s = setup({ number: NUMBER });
    const id = await s.pending.store.put({
      kind: 'search', userId: USER, athleteId: ATHLETE, organizationId: PLATFORM_ORG, provider: PLATFORM, reference: TYPED,
      payload: { name: 'Ana Example', affiliations: [], resultCount: 1, results: [validResult] }, ttlMs: 60_000,
    });
    expect(await confirm(s, id)).toEqual({ ok: false, error: { code: 'identity_number_conflict' } });
    expect(s.confirmations.stored()).toEqual([]);
    expect([...s.pending.rows.values()].filter((row) => row.kind === 'results')).toEqual([]);
  });

  it('answers unavailable, keeping the confirmation, when the rows cannot be put behind their ids', async () => {
    const { s, candidateId } = await searched();
    const put = s.pending.store.put;
    s.pending.store.put = async (entry) => {
      if (entry.kind === 'results') throw new Error('database down');
      return put(entry);
    };
    expect(await confirm(s, candidateId)).toEqual(unavailable);
    // The person is confirmed and the number kept; the entry is spent and they search the tournament again.
    expect(s.confirmations.stored()).toHaveLength(1);
    expect(s.identityNumbers.saved).toEqual([[ATHLETE, TYPED]]);
    expect(s.pending.rows.has(candidateId)).toBe(false);
  });

  it('answers unknown_id for an entry of another provider than the platform organization has now', async () => {
    const { s } = await searched();
    const id = await s.pending.store.put({
      kind: 'search', userId: USER, athleteId: ATHLETE, organizationId: PLATFORM_ORG, provider: 'zz-other', reference: TYPED,
      payload: { name: 'Ana Example', affiliations: [], resultCount: 1, results: [] }, ttlMs: 60_000,
    });
    expect(await confirm(s, id)).toEqual({ ok: false, error: { code: 'unknown_id' } });
    expect(s.confirmations.recorded).toEqual([]);
  });

  it('answers unknown_id for a platform entry confirmed against the federation organization', async () => {
    const { s, candidateId } = await searched();
    expect(await confirm(s, candidateId, ORG)).toEqual({ ok: false, error: { code: 'unknown_id' } });
    expect(s.confirmations.recorded).toEqual([]);
  });

  it('answers no_provider when the platform organization lost its provider after the search', async () => {
    const { s, candidateId } = await searched();
    s.removePlatform();
    expect(await confirm(s, candidateId)).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.confirmations.recorded).toEqual([]);
  });

  it('keeps a federation confirmation answering nothing', async () => {
    const s = setup({ number: null, providerOptions: { candidates: [{ sourceAthleteKey: 'k-1', name: 'Ana Example', affiliations: [], resultCount: 1 }] } });
    const outcome = await search(s);
    if (!outcome.ok) throw new Error('search failed');
    expect(await confirm(s, outcome.value[0].id, ORG)).toEqual({ ok: true, value: undefined });
    expect([...s.pending.rows.values()].filter((row) => row.kind === 'results')).toEqual([]);
  });
});

describe('refreshTournaments', () => {
  // Every year from the first of the catalog (2021) to the current one.
  const sinceCatalogStart = (last: number) => Array.from({ length: last - 2020 }, (_, index) => 2021 + index);
  const current = tournamentEntry('20261010');
  const earlier = tournamentEntry('20251011');
  const listing = { tournaments: [current, tournamentEntry('20260314'), earlier] };

  it('saves the tournaments of every year from 2021 to the current one, and only those, and answers how many platforms it refreshed', async () => {
    const s = setup({ platformOptions: { tournaments: [...listing.tournaments, tournamentEntry('20241012'), tournamentEntry('20201012')] } });
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
    expect(s.platform.listCalls).toEqual([sinceCatalogStart(2026)]);
    expect(s.catalog.rows().map((row) => [row.organizationId, row.dateKey, row.refreshedAt]).sort()).toEqual([
      [PLATFORM_ORG, '20241012', Date.parse('2026-10-28T10:00:00Z')],
      [PLATFORM_ORG, '20251011', Date.parse('2026-10-28T10:00:00Z')],
      [PLATFORM_ORG, '20260314', Date.parse('2026-10-28T10:00:00Z')],
      [PLATFORM_ORG, '20261010', Date.parse('2026-10-28T10:00:00Z')],
    ]);
  });

  it('starts the new year by itself: on 1 January it keeps the years that ended and takes the new one, with one read of the platform per refresh', async () => {
    const tournaments = [tournamentEntry('20201012'), tournamentEntry('20241012'), tournamentEntry('20251011'), tournamentEntry('20261010'), tournamentEntry('20270110')];
    const s = setup({ platformOptions: { tournaments } });
    s.advanceClock(Date.parse('2026-12-31T23:59:00Z') - Date.parse('2026-10-28T10:00:00Z'));
    await s.service.refreshTournaments();
    expect(s.platform.listCalls).toEqual([sinceCatalogStart(2026)]);
    expect(s.catalog.rows().map((row) => row.dateKey).sort()).toEqual(['20241012', '20251011', '20261010']);
    s.advanceClock(Date.parse('2027-01-01T00:00:00Z') - Date.parse('2026-12-31T23:59:00Z') + TOURNAMENT_REFRESH_INTERVAL_MS);
    await s.service.refreshTournaments();
    expect(s.platform.listCalls).toEqual([sinceCatalogStart(2026), sinceCatalogStart(2027)]);
    expect(s.catalog.rows().map((row) => row.dateKey).sort()).toEqual(['20241012', '20251011', '20261010', '20270110']);
  });

  it('is the UTC year that counts: one millisecond before and at midnight UTC', async () => {
    const s = setup({ platformOptions: { tournaments: [] } });
    s.advanceClock(Date.parse('2026-12-31T23:59:59.999Z') - Date.parse('2026-10-28T10:00:00Z'));
    await s.service.refreshTournaments();
    s.advanceClock(1 + TOURNAMENT_REFRESH_INTERVAL_MS);
    await s.service.refreshTournaments();
    expect(s.platform.listCalls).toEqual([sinceCatalogStart(2026), sinceCatalogStart(2027)]);
  });

  it.each(['SCM', 'LCM'] as const)('saves the pool length %s that the platform says, and a tournament without one', async (course) => {
    const s = setup({ platformOptions: { tournaments: [{ ...current, course }, tournamentEntry('20260314')] } });
    await s.service.refreshTournaments();
    expect(s.catalog.rows().map((row) => [row.dateKey, row.course]).sort()).toEqual([['20260314', null], ['20261010', course]]);
  });

  it('keeps the pool length already saved when a later read of the same day has none, and fills one that was missing', async () => {
    const s = setup({ platformOptions: { tournaments: [current, tournamentEntry('20260314', { course: 'SCM' })] } });
    s.catalog.seed(PLATFORM_ORG, { ...current, course: 'LCM' }, 1);
    s.catalog.seed(PLATFORM_ORG, tournamentEntry('20260314'), 1);
    await s.service.refreshTournaments();
    expect(s.catalog.rows().map((row) => [row.dateKey, row.course]).sort()).toEqual([['20260314', 'SCM'], ['20261010', 'LCM']]);
  });

  it('saves the fields of each tournament and nothing else the platform sent', async () => {
    const s = setup({ platformOptions: { tournaments: [{ ...current, idNumber: '1234567' } as typeof current] } });
    await s.service.refreshTournaments();
    expect(s.catalog.rows()).toEqual([{ ...current, organizationId: PLATFORM_ORG, refreshedAt: Date.parse('2026-10-28T10:00:00Z') }]);
  });

  it('updates a tournament already in the catalog: every field the platform sent and refreshed_at, and leaves the others alone', async () => {
    const changed = { ...current, name: 'Renamed Open', city: 'New City', discipline: 'SW', sourceUrl: 'https://games.example.test/t/moved' };
    const s = setup({ platformOptions: { tournaments: [changed] } });
    const stored = tournamentEntry('20261010', { name: 'Old Open', city: 'Old City', discipline: 'PO', sourceUrl: 'https://games.example.test/t/old' });
    s.catalog.seed(PLATFORM_ORG, stored, 1);
    s.catalog.seed(PLATFORM_ORG, earlier, 1);
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
    expect(s.catalog.rows().sort((a, b) => a.dateKey.localeCompare(b.dateKey))).toEqual([
      { ...earlier, organizationId: PLATFORM_ORG, refreshedAt: 1 },
      { ...changed, organizationId: PLATFORM_ORG, refreshedAt: Date.parse('2026-10-28T10:00:00Z') },
    ]);
  });

  it('does not ask the platform again before 24 hours, and asks again after them', async () => {
    const s = setup({ platformOptions: listing });
    await s.service.refreshTournaments();
    s.advanceClock(TOURNAMENT_REFRESH_INTERVAL_MS - 1);
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 0, skipped: 1 } });
    expect(s.platform.listCalls).toEqual([sinceCatalogStart(2026)]);
    s.advanceClock(1);
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
    expect(s.platform.listCalls).toEqual([sinceCatalogStart(2026), sinceCatalogStart(2026)]);
    expect(s.catalog.claims.every((claim) => claim.intervalMs === TOURNAMENT_REFRESH_INTERVAL_MS && claim.organizationId === PLATFORM_ORG)).toBe(true);
  });

  it('asks the platform once for two calls at the same moment', async () => {
    const s = setup({ platformOptions: listing });
    const outcomes = await Promise.all([s.service.refreshTournaments(), s.service.refreshTournaments()]);
    expect(s.platform.listCalls).toEqual([sinceCatalogStart(2026)]);
    expect(outcomes.map((outcome) => (outcome.ok ? outcome.value.refreshed : -1)).sort()).toEqual([0, 1]);
  });

  it('leaves the saved rows as they were and answers a typed error when the platform is unavailable, whatever the reason', async () => {
    for (const failure of [new ProviderUnavailableError(), new SourceUnreachableError(), new Error('boom')]) {
      const s = setup({ platformOptions: { tournaments: [] } });
      s.catalog.seed(PLATFORM_ORG, earlier, 1);
      s.platform.setFailure(failure);
      expect(await s.service.refreshTournaments()).toEqual(unavailable);
      expect(s.catalog.rows()).toEqual([{ ...earlier, organizationId: PLATFORM_ORG, refreshedAt: 1 }]);
    }
  });

  it('gives the claim back only when the platform did not answer, so the next call retries soon', async () => {
    const down = setup({ platformOptions: listing });
    down.platform.setFailure(new SourceUnreachableError());
    await down.service.refreshTournaments();
    expect(down.catalog.releases).toEqual([{ organizationId: PLATFORM_ORG, claimedAt: expect.any(String), intervalMs: TOURNAMENT_REFRESH_INTERVAL_MS, retryAfterMs: RETRY_AFTER_FAILURE_MS }]);
    down.platform.setFailure(undefined);
    down.advanceClock(RETRY_AFTER_FAILURE_MS);
    expect(await down.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });

    const changed = setup({ platformOptions: listing });
    changed.platform.setFailure(new ProviderUnavailableError());
    await changed.service.refreshTournaments();
    expect(changed.catalog.releases).toEqual([]);
    changed.advanceClock(RETRY_AFTER_FAILURE_MS);
    expect(await changed.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 0, skipped: 1 } });
  });

  it('saves nothing when the list is not valid: a tournament of another year, a bad key, a missing field or a course', async () => {
    const invalid = [
      tournamentEntry('20251010', { year: 2026 }),
      tournamentEntry('2026-10-10'),
      tournamentEntry('20261310'),
      { ...current, city: '' },
      { ...current, name: undefined },
      { ...current, course: '25m' },
      { ...current, sourceUrl: '' },
    ];
    for (const entry of invalid) {
      const s = setup({ platformOptions: { tournaments: [current, entry as never] } });
      expect(await s.service.refreshTournaments()).toEqual(unavailable);
      expect(s.catalog.rows()).toEqual([]);
    }
  });

  it('saves nothing and has nothing to ask when the platform lists no tournament of the years asked', async () => {
    const s = setup({ platformOptions: { tournaments: [tournamentEntry('20201012')] } });
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
    expect(s.catalog.rows()).toEqual([]);
  });

  it('is unavailable when the only platform with a list fails, whatever a platform that keeps no catalog answers', async () => {
    const s = setup({ platformOptions: listing, secondPlatform: { key: 'zz-live' } });
    s.platform.setFailure(new ProviderUnavailableError());
    expect(await s.service.refreshTournaments()).toEqual(unavailable);
  });

  it('does nothing when no organization holds a platform', async () => {
    const s = setup({ withPlatform: false, platformOptions: listing });
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 0, skipped: 0 } });
    expect(s.catalog.claims).toEqual([]);
    expect(s.platform.listCalls).toEqual([]);
  });

  it('gives the claim back and fails when the rows cannot be saved', async () => {
    const s = setup({ platformOptions: listing });
    s.catalog.failSave(new Error('db down'));
    await expect(s.service.refreshTournaments()).rejects.toThrow('db down');
    expect(s.catalog.releases).toHaveLength(1);
  });

  it('spends no athlete window and reads no identity number', async () => {
    const s = setup({ platformOptions: listing });
    await s.service.refreshTournaments();
    expect(s.fakeGate.claims).toEqual([]);
    expect(s.identityNumbers.reads).toEqual([]);
  });
});

describe('findInTournament by the key of a tournament of the list', () => {
  const KEY = '20260314';
  const found = { found: true, athlete: { name: 'Ana Example', club: 'Synthetic Club' }, results: [validResult] };
  const byKey = (s: ReturnType<typeof setup>, tournamentKey = KEY, identityNumber: string | null = null) =>
    s.service.findInTournament({ userId: USER, athleteId: ATHLETE, tournamentKey, identityNumber });
  const withCatalog = (options: Parameters<typeof setup>[0] = {}) => {
    const s = setup({ platformOptions: { search: found }, ...options });
    s.catalog.seed(PLATFORM_ORG, tournamentEntry(KEY));
    return s;
  };

  it('looks the tournament up by the year and key of the catalog, with the stored number, and offers the candidate as for an address', async () => {
    const s = withCatalog();
    expect(await byKey(s)).toEqual({ ok: true, value: { organizationId: PLATFORM_ORG, candidate: { id: expect.any(String), name: 'Ana Example', club: 'Synthetic Club', resultCount: 1 } } });
    expect(s.platform.calls).toEqual([{ year: 2026, dateKey: KEY, identityNumber: NUMBER }]);
    expect(s.fakeGate.claims).toEqual([{ athleteId: ATHLETE, userId: USER, provider: PLATFORM, intervalMs: QUERY_INTERVAL_MS }]);
  });

  it('keeps the rules of an address: the typed number, the conflict with the stored one, and the missing number', async () => {
    const typed = withCatalog({ number: null });
    await byKey(typed, KEY, '7654321');
    expect(typed.platform.calls).toEqual([{ year: 2026, dateKey: KEY, identityNumber: '7654321' }]);
    const conflict = withCatalog();
    expect(await byKey(conflict, KEY, '7654321')).toEqual({ ok: false, error: { code: 'identity_number_conflict' } });
    const missing = withCatalog({ number: null });
    expect(await byKey(missing)).toEqual({ ok: false, error: { code: 'identity_number_required' } });
  });

  it('answers what an unknown address answers, with no claim and no request, for a key that is not in the catalog', async () => {
    const s = withCatalog();
    const unknownAddress = await s.service.findInTournament({ userId: USER, athleteId: ATHLETE, url: 'https://other.example.test/tournament/1', identityNumber: null });
    expect(unknownAddress).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(await byKey(s, '20260315')).toEqual(unknownAddress);
    expect(s.fakeGate.claims).toEqual([]);
    expect(s.platform.calls).toEqual([]);
  });

  it('answers the same when the platform of the catalog row is no longer registered', async () => {
    const s = withCatalog();
    s.removePlatform();
    expect(await byKey(s)).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.platform.calls).toEqual([]);
  });

  it('answers the same for a key held by two platforms: never a guess', async () => {
    const s = withCatalog();
    s.catalog.seed('other-games', tournamentEntry(KEY));
    expect(await byKey(s)).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.platform.calls).toEqual([]);
  });

  it('is rate limited with the platform window, like an address', async () => {
    const s = withCatalog();
    await byKey(s);
    expect(await byKey(s)).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: expect.any(String) } });
    expect(s.platform.calls).toHaveLength(1);
  });

  it('is refused for a user who may not import, before the platform is asked', async () => {
    const s = withCatalog({ authorized: false });
    expect(await byKey(s)).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(s.platform.calls).toEqual([]);
  });
});

describe('backfillTournaments', () => {
  // The clock of `setup` is 2026-10-28 10:00 UTC.
  const days = (year: number, month: number, last: number) => Array.from({ length: last }, (_, index) => `${year}${String(month).padStart(2, '0')}${String(index + 1).padStart(2, '0')}`);

  it('asks the platform for the days of the month it does not hold, and never a future one', async () => {
    const s = setup({ platformOptions: { probe: probing({ '20261010': {} }) } });
    s.catalog.seed(PLATFORM_ORG, tournamentEntry('20261003'));
    s.catalog.seed('other-platform', tournamentEntry('20261004'));
    const outcome = await s.service.backfillTournaments({ year: 2026, month: 10 });
    expect(s.platform.probeCalls).toEqual([days(2026, 10, 28).filter((day) => day !== '20261003')]);
    expect(outcome).toEqual({ ok: true, value: { probed: 27, found: 1, saved: 1, next: null } });
  });

  it('asks nothing for a month that has not started', async () => {
    const s = setup({ platformOptions: { probe: probing({}) } });
    expect(await s.service.backfillTournaments({ year: 2026, month: 11 })).toEqual({ ok: true, value: { probed: 0, found: 0, saved: 0, next: null } });
    expect(s.platform.probeCalls).toEqual([]);
  });

  it.each([
    [2026, 9, 30, { year: 2026, month: 10 }],
    [2023, 1, 31, { year: 2023, month: 2 }],
    [2025, 12, 31, { year: 2026, month: 1 }],
    [2026, 10, 28, null],
  ])('answers the next month after %i-%i: %j', async (year, month, last, next) => {
    const s = setup({ platformOptions: { probe: probing({}) } });
    const outcome = await s.service.backfillTournaments({ year, month });
    expect(outcome).toEqual({ ok: true, value: { probed: last, found: 0, saved: 0, next } });
  });

  it('saves what it found with its own fields, the catalog way, and counts found apart from saved', async () => {
    const probe = () => ({ probed: 2, found: 3, entries: [{ ...tournamentEntry('20260901'), idNumber: '1234567' }, tournamentEntry('20260902')] });
    const s = setup({ platformOptions: { probe } });
    expect(await s.service.backfillTournaments({ year: 2026, month: 9 })).toEqual({ ok: true, value: { probed: 2, found: 3, saved: 2, next: { year: 2026, month: 10 } } });
    expect(s.catalog.rows()).toEqual([
      { ...tournamentEntry('20260901'), organizationId: PLATFORM_ORG, refreshedAt: Date.parse('2026-10-28T10:00:00Z') },
      { ...tournamentEntry('20260902'), organizationId: PLATFORM_ORG, refreshedAt: Date.parse('2026-10-28T10:00:00Z') },
    ]);
  });

  it('stops where the platform stopped: it answers stoppedBy and the same month, and keeps what was found before', async () => {
    const s = setup({ platformOptions: { probe: probing({ '20260905': {}, '20260915': {} }, '20260910') } });
    expect(await s.service.backfillTournaments({ year: 2026, month: 9 })).toEqual({ ok: true, value: { probed: 9, found: 1, saved: 1, next: { year: 2026, month: 9 }, stoppedBy: '20260910' } });
    expect(s.catalog.rows().map((row) => row.dateKey)).toEqual(['20260905']);
  });

  it('does a month again from the day it stopped at only for the days the catalog still lacks', async () => {
    const s = setup({ platformOptions: { probe: probing({ '20260905': {} }, '20260910') } });
    await s.service.backfillTournaments({ year: 2026, month: 9 });
    await s.service.backfillTournaments({ year: 2026, month: 9 });
    expect(s.platform.probeCalls[1]).toEqual(days(2026, 9, 30).filter((day) => day !== '20260905'));
  });

  it('leaves a platform that cannot probe alone', async () => {
    const s = setup();
    expect(await s.service.backfillTournaments({ year: 2026, month: 9 })).toEqual({ ok: true, value: { probed: 0, found: 0, saved: 0, next: { year: 2026, month: 10 } } });
  });

  it.each([
    ['an entry of a day that was not asked', () => ({ probed: 1, found: 1, entries: [tournamentEntry('20260801')] })],
    ['an entry that is not valid', () => ({ probed: 1, found: 1, entries: [tournamentEntry('20260901', { name: '' })] })],
    ['an entry with a pool length that is not one of the catalog', () => ({ probed: 1, found: 1, entries: [{ ...tournamentEntry('20260901'), course: '50m' }] })],
    ['an answer that is not one', () => 'nothing'],
    ['entries that are not a list', () => ({ probed: 1, found: 1, entries: 'x' })],
    ['counts that are not numbers', () => ({ probed: 'one', found: 1, entries: [] })],
  ])('is unavailable and saves nothing when the platform answers %s', async (_name, probe) => {
    const s = setup({ platformOptions: { probe } });
    expect(await s.service.backfillTournaments({ year: 2026, month: 9 })).toEqual(unavailable);
    expect(s.catalog.rows()).toEqual([]);
  });

  it('is unavailable when the platform throws', async () => {
    const s = setup({
      platformOptions: {
        probe: () => {
          throw new ProviderUnavailableError();
        },
      },
    });
    expect(await s.service.backfillTournaments({ year: 2026, month: 9 })).toEqual(unavailable);
  });

  it('does not ask the refresh claim of the platform', async () => {
    const s = setup({ platformOptions: { probe: probing({}) } });
    await s.service.backfillTournaments({ year: 2026, month: 9 });
    expect(s.catalog.claims).toEqual([]);
  });
});

describe('refreshTournaments probing the last 7 days', () => {
  const index = { tournaments: [tournamentEntry('20261025', { name: 'Listed Open' })] };

  it('asks for the last 7 days up to today that neither the index nor the catalog has', async () => {
    const s = setup({ platformOptions: { ...index, probe: probing({ '20261026': {} }) } });
    s.catalog.seed(PLATFORM_ORG, tournamentEntry('20261023'));
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
    expect(s.platform.probeCalls).toEqual([['20261022', '20261024', '20261026', '20261027', '20261028']]);
    expect(s.catalog.rows().map((row) => row.dateKey).sort()).toEqual(['20261023', '20261025', '20261026']);
  });

  it('reads the catalog of both years when the 7 days cross the new year', async () => {
    const s = setup({ platformOptions: { probe: probing({}) } });
    s.catalog.seed(PLATFORM_ORG, tournamentEntry('20261230'));
    s.advanceClock(Date.parse('2027-01-02T12:00:00Z') - Date.parse('2026-10-28T10:00:00Z'));
    await s.service.refreshTournaments();
    expect(s.platform.probeCalls).toEqual([['20261227', '20261228', '20261229', '20261231', '20270101', '20270102']]);
  });

  it('keeps the index and answers refreshed when the probe stops, and keeps what it found before', async () => {
    const s = setup({ platformOptions: { ...index, probe: probing({ '20261022': {} }, '20261027') } });
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
    expect(s.catalog.rows().map((row) => row.dateKey).sort()).toEqual(['20261022', '20261025']);
  });

  it.each([
    ['throws', () => { throw new SourceUnreachableError(); }],
    ['answers what is not valid', () => ({ probed: 1, found: 1, entries: [tournamentEntry('20200101')] })],
  ])('keeps the index and answers refreshed when the probe %s', async (_name, probe) => {
    const s = setup({ platformOptions: { ...index, probe } });
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
    expect(s.catalog.rows().map((row) => row.dateKey)).toEqual(['20261025']);
  });

  it('keeps the claim of the day when the probe fails: the index was refreshed', async () => {
    const s = setup({ platformOptions: { ...index, probe: () => { throw new SourceUnreachableError(); } } });
    await s.service.refreshTournaments();
    expect(s.catalog.releases).toEqual([]);
  });

  it('does not probe when the platform failed to list or the claim was fresh', async () => {
    const s = setup({ platformOptions: { ...index, probe: probing({}), failWith: new ProviderUnavailableError() } });
    expect(await s.service.refreshTournaments()).toEqual(unavailable);
    expect(s.platform.probeCalls).toEqual([]);
  });

  it('overwrites a day the probe completed with what the index lists later', async () => {
    const s = setup({ platformOptions: { tournaments: [tournamentEntry('20261026', { name: 'Listed Later', city: 'Listed City' })] } });
    s.catalog.seed(PLATFORM_ORG, tournamentEntry('20261026', { name: 'Probed Open', city: 'Probed City' }));
    await s.service.refreshTournaments();
    expect(s.catalog.rows().map((row) => [row.dateKey, row.name, row.city])).toEqual([['20261026', 'Listed Later', 'Listed City']]);
  });

  it('does not ask a platform that cannot probe anything', async () => {
    const s = setup({ platformOptions: index });
    expect(await s.service.refreshTournaments()).toEqual({ ok: true, value: { refreshed: 1, skipped: 0 } });
  });
});

// Issue #1482: a tournament with only a PDF has no identity numbers. The server reads the athlete (name, birth date, gender) and the adapter finds them by
// those; the person is confirmed without a number being kept, and when no source says the pool length the guardian picks it at the confirmation.
describe('a tournament read from its PDF', () => {
  const KEY = '20260314';
  const athlete = { firstName: 'Ana', lastName: 'Perez', birthDate: '2012-03-04', gender: 'F' as const };
  const row = { ...validResult, sourceResultKey: `${KEY}|pdf|1|6-3`, pool: null };
  const second = { ...row, sourceResultKey: `${KEY}|pdf|2|1-2`, distance: '100m' };
  const answer = (overrides: Record<string, unknown> = {}) => ({
    found: true,
    athlete: { name: 'PEREZ GOMEZ Ana', club: 'Synthetic Club' },
    results: [row, second],
    matchedBy: 'name_and_birth_date',
    course: null,
    ...overrides,
  });
  const withCatalog = (options: Parameters<typeof setup>[0] = {}, course: 'SCM' | 'LCM' | null = null) => {
    const s = setup({ athlete, platformOptions: { search: answer() }, ...options });
    s.catalog.seed(PLATFORM_ORG, tournamentEntry(KEY, { course }));
    return s;
  };
  const byKey = (s: ReturnType<typeof setup>, identityNumber: string | null = null) => s.service.findInTournament({ userId: USER, athleteId: ATHLETE, tournamentKey: KEY, identityNumber });
  const searched = async (s: ReturnType<typeof setup>) => {
    const outcome = await byKey(s);
    if (!outcome.ok || !outcome.value.candidate) throw new Error('search failed');
    return outcome.value.candidate;
  };
  const confirm = (s: ReturnType<typeof setup>, candidateId: string, course?: unknown) =>
    s.service.confirmCandidate({ userId: USER, athleteId: ATHLETE, organizationId: PLATFORM_ORG, candidateId, ...(course === undefined ? {} : { course }) });

  describe('looking the athlete up', () => {
    it('reads the athlete after the gate and hands the platform their name, birth date and gender, with the identity number the server holds', async () => {
      const s = withCatalog();
      expect((await byKey(s)).ok).toBe(true);
      expect(s.athleteReads).toEqual([ATHLETE]);
      expect(s.platform.athleteCalls).toEqual([{ name: { firstName: 'Ana', lastName: 'Perez' }, birthDate: '2012-03-04', gender: 'F' }]);
      expect(s.platform.calls).toEqual([{ year: 2026, dateKey: KEY, identityNumber: NUMBER }]);
    });

    it('does not read the athlete when the person may not import, nor when the tournament is not one of a platform', async () => {
      const denied = withCatalog({ authorized: false });
      expect(await byKey(denied)).toEqual({ ok: false, error: { code: 'not_authorized' } });
      const unknown = setup({ athlete });
      expect(await unknown.service.findInTournament({ userId: USER, athleteId: ATHLETE, url: 'https://other.example.test/t/1', identityNumber: null })).toEqual({ ok: false, error: { code: 'no_provider' } });
      expect(denied.athleteReads).toEqual([]);
      expect(unknown.athleteReads).toEqual([]);
    });

    it('does not read the athlete when the number is missing or in conflict (the rules of the number come first)', async () => {
      const missing = withCatalog({ number: null });
      expect(await byKey(missing)).toEqual({ ok: false, error: { code: 'identity_number_required' } });
      const conflict = withCatalog();
      expect(await byKey(conflict, '7654321')).toEqual({ ok: false, error: { code: 'identity_number_conflict' } });
      expect([missing.athleteReads, conflict.athleteReads]).toEqual([[], []]);
    });

    it('is unavailable when the athlete cannot be read', async () => {
      const s = withCatalog({ athlete: null });
      expect(await byKey(s)).toEqual({ ok: false, error: { code: 'unavailable' } });
      expect(s.platform.calls).toEqual([]);
    });

    it('answers unavailable with the reason birth_date_required when the platform needs a birth date the athlete has not saved, and spends the window', async () => {
      const s = withCatalog({ athlete: { ...athlete, birthDate: null }, platformOptions: { search: answer(), failWith: new BirthDateRequiredError() } });
      expect(await byKey(s)).toEqual({ ok: false, error: { code: 'unavailable', reason: 'birth_date_required' } });
      expect((await byKey(s)).ok).toBe(false);
      expect(s.platform.calls).toHaveLength(1);
    });

    it('keeps no_file and a plain unavailable as they were', async () => {
      const gone = withCatalog({ platformOptions: { search: answer(), failWith: new NoFileError() } });
      expect(await byKey(gone)).toEqual({ ok: false, error: { code: 'unavailable', reason: 'no_file' } });
      const down = withCatalog({ platformOptions: { search: answer(), failWith: new ProviderUnavailableError() } });
      expect(await byKey(down)).toEqual({ ok: false, error: { code: 'unavailable' } });
    });

    describe('when the catalog platform has no file for the tournament', () => {
      const noFile = { search: answer(), failWith: new NoFileError() };
      const live = { key: 'zz-live', search: answer() };
      const claimsOf = (s: ReturnType<typeof setup>) => (s.fakeGate.claims as { provider: string }[]).map((claim) => claim.provider);

      it('asks another platform of the country and keeps the rows under that platform\'s organization', async () => {
        const s = withCatalog({ platformOptions: noFile, secondPlatform: live });
        const outcome = await byKey(s);
        expect(outcome.ok && outcome.value.organizationId).toBe('second-platform');
        expect(outcome.ok && outcome.value.candidate?.resultCount).toBe(2);
        expect(s.second!.calls).toEqual([{ year: 2026, dateKey: KEY, identityNumber: NUMBER }]);
        expect(s.second!.athleteCalls).toEqual([{ name: { firstName: 'Ana', lastName: 'Perez' }, birthDate: '2012-03-04', gender: 'F' }]);
        expect([...s.pending.rows.values()].map((row) => [row.organizationId, row.provider])).toEqual([['second-platform', 'zz-live']]);
        expect(claimsOf(s)).toEqual([PLATFORM, 'zz-live']);
      });

      it('goes on to the next platform when one is limited by its claim, and never spends the claim of another', async () => {
        const s = withCatalog({ platformOptions: noFile, secondPlatform: live, thirdPlatform: { key: 'zz-third', search: answer() } });
        await s.fakeGate.gate.claim({ athleteId: ATHLETE, userId: USER, provider: 'zz-live', intervalMs: QUERY_INTERVAL_MS });
        const outcome = await byKey(s);
        expect(outcome.ok && outcome.value.organizationId).toBe('third-platform');
        expect(s.second!.calls).toEqual([]);
        expect(s.third!.calls).toHaveLength(1);
        expect(claimsOf(s)).toEqual(['zz-live', PLATFORM, 'zz-live', 'zz-third']);
      });

      it('answers no_file when no other platform finds the athlete, whether it has nothing, no file or is down', async () => {
        for (const options of [{ key: 'zz-live', search: { found: false } }, { key: 'zz-live', failWith: new NoFileError() }, { key: 'zz-live', failWith: new ProviderUnavailableError() }]) {
          const s = withCatalog({ platformOptions: noFile, secondPlatform: options });
          expect(await byKey(s)).toEqual({ ok: false, error: { code: 'unavailable', reason: 'no_file' } });
          expect(s.pending.rows.size).toBe(0);
        }
      });

      it('never asks a platform of another country', async () => {
        const s = withCatalog({ platformOptions: noFile, secondPlatform: { key: 'yy-live', search: answer() }, secondCountry: 'YY' });
        expect(await byKey(s)).toEqual({ ok: false, error: { code: 'unavailable', reason: 'no_file' } });
        expect(s.second!.calls).toEqual([]);
        expect(claimsOf(s)).toEqual([PLATFORM]);
      });

      it('asks no platform without the identity number', async () => {
        const s = withCatalog({ number: null, platformOptions: noFile, secondPlatform: live });
        expect(await byKey(s)).toEqual({ ok: false, error: { code: 'identity_number_required' } });
        expect([s.platform.calls, s.second!.calls]).toEqual([[], []]);
      });

      it('does not ask another platform for a pasted address, nor when the catalog platform answers', async () => {
        const pasted = setup({ athlete, platformOptions: noFile, secondPlatform: { ...live, accepts: () => false } });
        expect(await pasted.service.findInTournament({ userId: USER, athleteId: ATHLETE, url: TOURNAMENT_URL, identityNumber: null })).toEqual({ ok: false, error: { code: 'unavailable', reason: 'no_file' } });
        const answered = withCatalog({ secondPlatform: live });
        const outcome = await byKey(answered);
        expect(outcome.ok && outcome.value.organizationId).toBe(PLATFORM_ORG);
        expect([pasted.second!.calls, answered.second!.calls]).toEqual([[], []]);
      });
    });

    it('is not a find when the PDF has the person with no row to offer, and keeps nothing', async () => {
      const s = withCatalog({ platformOptions: { search: answer({ results: [] }) } });
      expect(await byKey(s)).toEqual({ ok: true, value: { organizationId: PLATFORM_ORG, candidate: null } });
      expect(s.pending.rows.size).toBe(0);
    });

    it.each([['a matchedBy it does not know', { matchedBy: 'guess' }], ['a pool length that is not one', { course: '25m' }], ['a row with a pool that is not one', { results: [{ ...row, pool: '25m' }] }]])(
      'is unavailable for an answer with %s',
      async (_label, overrides) => {
        const s = withCatalog({ platformOptions: { search: answer(overrides) } });
        expect(await byKey(s)).toEqual({ ok: false, error: { code: 'unavailable' } });
        expect(s.pending.rows.size).toBe(0);
      },
    );
  });

  describe('the pool length', () => {
    it('is asked of the guardian when neither the PDF nor the catalog says it, and the rows wait with none', async () => {
      const s = withCatalog();
      const candidate = await searched(s);
      expect(candidate).toEqual({ id: expect.any(String), name: 'PEREZ GOMEZ Ana', club: 'Synthetic Club', resultCount: 2, courseRequired: true });
      expect(s.pending.rows.get(candidate.id)).toMatchObject({
        kind: 'search',
        reference: KEY,
        payload: { name: 'PEREZ GOMEZ Ana', resultCount: 2, results: [row, second], matchedBy: 'name_and_birth_date' },
      });
    });

    it('is not asked when the PDF says it: the rows are offered with it', async () => {
      const s = withCatalog({ platformOptions: { search: answer({ course: 'LCM' }) } });
      const candidate = await searched(s);
      expect(candidate).not.toHaveProperty('courseRequired');
      expect(s.pending.rows.get(candidate.id)?.payload).toMatchObject({ results: [{ pool: 'LCM' }, { pool: 'LCM' }] });
    });

    it('is not asked when the catalog row of the tournament has it', async () => {
      const s = withCatalog({}, 'SCM');
      const candidate = await searched(s);
      expect(candidate).not.toHaveProperty('courseRequired');
      expect(s.pending.rows.get(candidate.id)?.payload).toMatchObject({ results: [{ pool: 'SCM' }, { pool: 'SCM' }] });
    });

    it('prefers what the PDF says to what the catalog holds', async () => {
      const s = withCatalog({ platformOptions: { search: answer({ course: 'LCM' }) } }, 'SCM');
      const candidate = await searched(s);
      expect(s.pending.rows.get(candidate.id)?.payload).toMatchObject({ results: [{ pool: 'LCM' }, { pool: 'LCM' }] });
    });

    it('keeps the pool a row already has (a Lenex row) and asks for nothing', async () => {
      const s = withCatalog({ platformOptions: { search: { found: true, athlete: { name: 'Ana Example', club: null }, results: [validResult] } } });
      const candidate = await searched(s);
      expect(candidate).toEqual({ id: expect.any(String), name: 'Ana Example', club: null, resultCount: 1 });
    });

    it('asks for it too when the address was pasted: the catalog is not consulted', async () => {
      const s = setup({ athlete, platformOptions: { search: answer() } });
      s.catalog.seed(PLATFORM_ORG, tournamentEntry(KEY, { course: 'SCM' }));
      const outcome = await s.service.findInTournament({ userId: USER, athleteId: ATHLETE, url: TOURNAMENT_URL, identityNumber: null });
      expect(outcome.ok && outcome.value.candidate).toMatchObject({ courseRequired: true });
    });

    it('leaves nothing but the name, the club, the count and the flag on the device side', async () => {
      const s = withCatalog();
      const json = JSON.stringify(await byKey(s));
      for (const secret of [NUMBER, '2012-03-04', KEY, 'pdf', 'Synthetic Open']) expect(json).not.toContain(secret);
    });
  });

  describe('confirming', () => {
    it('keeps no identity number for a person found by name: the evidence is recorded and nothing is saved', async () => {
      const s = withCatalog({ number: null }, 'SCM');
      // No number saved: the typed one is what the rule of the number asks for, and it is not kept for a person found by name.
      const typed = await s.service.findInTournament({ userId: USER, athleteId: ATHLETE, tournamentKey: KEY, identityNumber: '7654321' });
      if (!typed.ok || !typed.value.candidate) throw new Error('search failed');
      expect((await confirm(s, typed.value.candidate.id)).ok).toBe(true);
      expect(s.identityNumbers.saved).toEqual([]);
      expect(s.confirmations.recorded).toHaveLength(1);
    });

    it('keeps the number for a person found by it, as before', async () => {
      const s = setup({ number: null, platformOptions: { search: { found: true, athlete: { name: 'Ana Example', club: null }, results: [validResult] } } });
      const outcome = await s.service.findInTournament({ userId: USER, athleteId: ATHLETE, url: TOURNAMENT_URL, identityNumber: '7654321' });
      if (!outcome.ok || !outcome.value.candidate) throw new Error('search failed');
      await confirm(s, outcome.value.candidate.id);
      expect(s.identityNumbers.saved).toEqual([[ATHLETE, '7654321']]);
    });

    it('refuses a confirmation with no pool length when the rows need one, records nothing and keeps the entry for the retry', async () => {
      const s = withCatalog();
      const { id } = await searched(s);
      expect(await confirm(s, id)).toEqual({ ok: false, error: { code: 'bad_request' } });
      expect(s.confirmations.recorded).toEqual([]);
      expect((await confirm(s, id, 'LCM')).ok).toBe(true);
    });

    it.each([['25m'], [25], [null], ['scm'], ['']])('refuses the pool length %j, before the entry is taken', async (course) => {
      const s = withCatalog();
      const { id } = await searched(s);
      expect(await confirm(s, id, course)).toEqual({ ok: false, error: { code: 'bad_request' } });
      expect(s.confirmations.recorded).toEqual([]);
      expect((await confirm(s, id, 'SCM')).ok).toBe(true);
    });

    it('fills the pool of every row offered with the one chosen, and the rows keep their key as the reference', async () => {
      const s = withCatalog();
      const { id } = await searched(s);
      const outcome = await confirm(s, id, 'SCM');
      if (!outcome.ok || !outcome.value) throw new Error('expected results');
      const { sourceResultKey: _a, ...rest } = row;
      const { sourceResultKey: _b, ...restSecond } = second;
      expect(outcome.value.results).toEqual([{ id: expect.any(String), ...rest, pool: 'SCM' }, { id: expect.any(String), ...restSecond, pool: 'SCM' }]);
      expect(s.pending.rows.get(outcome.value.results[0].id)).toMatchObject({ kind: 'results', reference: `${KEY}|pdf|1|6-3`, payload: { pool: 'SCM' } });
    });

    it('keeps the choice for the tournament, only where the catalog has no length', async () => {
      const s = withCatalog();
      const { id } = await searched(s);
      await confirm(s, id, 'LCM');
      expect(s.catalog.courseCalls).toEqual([{ organizationId: PLATFORM_ORG, dateKey: KEY, course: 'LCM' }]);
      expect(s.catalog.rows().find((entry) => entry.dateKey === KEY)?.course).toBe('LCM');
    });

    it('does not replace a length the catalog got in the meantime, and still offers the rows with the one chosen', async () => {
      const s = withCatalog();
      const { id } = await searched(s);
      s.catalog.seed(PLATFORM_ORG, tournamentEntry(KEY, { course: 'SCM' }));
      const outcome = await confirm(s, id, 'LCM');
      expect(outcome.ok && outcome.value?.results.map((result) => result.pool)).toEqual(['LCM', 'LCM']);
      expect(s.catalog.rows().find((entry) => entry.dateKey === KEY)?.course).toBe('SCM');
    });

    it('still confirms and offers the rows when the length cannot be kept for the tournament', async () => {
      const s = withCatalog();
      const { id } = await searched(s);
      s.catalog.failSetCourse(new Error('db down'));
      const outcome = await confirm(s, id, 'SCM');
      expect(outcome.ok && outcome.value?.results).toHaveLength(2);
    });

    it('does not touch the catalog, and ignores a pool length nobody needed, when the rows already have it', async () => {
      const s = withCatalog({}, 'LCM');
      const { id } = await searched(s);
      const outcome = await confirm(s, id, 'SCM');
      expect(outcome.ok && outcome.value?.results.map((result) => result.pool)).toEqual(['LCM', 'LCM']);
      expect(s.catalog.courseCalls).toEqual([]);
    });

    it('does not need a pool length for a federation confirmation, and a federation entry ignores one', async () => {
      const s = setup({ providerOptions: { candidates: [{ sourceAthleteKey: NUMBER, name: 'Ana Example', affiliations: [], resultCount: 1 }] } });
      const searchedFederation = await s.service.findCandidates({ userId: USER, athleteId: ATHLETE, organizationId: ORG, firstName: 'Ana', lastName: 'Example' });
      if (!searchedFederation.ok) throw new Error('search failed');
      const [candidate] = searchedFederation.value;
      expect(await s.service.confirmCandidate({ userId: USER, athleteId: ATHLETE, organizationId: ORG, candidateId: candidate.id, course: 'SCM' })).toEqual({ ok: true, value: undefined });
      expect(s.catalog.courseCalls).toEqual([]);
    });
  });
});

describe('liveTournaments', () => {
  const tournament = { year: 2026, folder: '001', name: 'COPA INVENTADA', startDate: '2026-03-01', endDate: '2026-03-02', sourceUrl: 'https://live.example.test/2026/001/' };
  const later = { ...tournament, folder: '002', name: 'FESTIVAL FICTICIO', startDate: '2026-05-07', endDate: '2026-05-09', sourceUrl: 'https://live.example.test/2026/002/' };
  const live = (walk: (year: number) => Promise<unknown>, authorized = true) => {
    const asked: number[] = [];
    const s = setup({ authorized, platformOptions: { live: (year) => (asked.push(year), walk(year)) } });
    return { ...s, asked, list: (year = 2026, userId = USER) => s.service.liveTournaments({ userId, athleteId: ATHLETE, year }) };
  };

  it('lists the year in the order of the source, with only the declared fields', async () => {
    const s = live(async () => [{ ...later, birthDate: '2012-01-01' }, tournament]);
    expect(await s.list()).toEqual({ ok: true, value: { tournaments: [later, tournament] } });
    expect(s.asked).toEqual([2026]);
    expect(s.catalog.rows()).toEqual([]);
  });

  it('asks nothing of a user who may not import, and takes no claim', async () => {
    const s = live(async () => [tournament], false);
    expect(await s.list()).toEqual({ ok: false, error: { code: 'not_authorized' } });
    expect(s.asked).toEqual([]);
    expect(s.listings.held()).toEqual([]);
  });

  it('allows one listing per user and year a minute', async () => {
    const s = live(async (year) => [{ ...tournament, year }]);
    await s.list();
    s.advanceClock(LISTING_INTERVAL_MS - 1);
    expect(await s.list()).toEqual({ ok: false, error: { code: 'rate_limited', retryAt: '2026-10-28T10:01:00.000Z' } });
    expect(s.asked).toEqual([2026]);
    expect((await s.list(2025)).ok).toBe(true);
    expect((await s.list(2026, 'user-2')).ok).toBe(true);
    s.advanceClock(1);
    expect((await s.list()).ok).toBe(true);
    expect(s.asked).toEqual([2026, 2025, 2026, 2026]);
    expect(LISTING_INTERVAL_MS).toBe(60_000);
  });

  it('gives the claim back when the source does not answer', async () => {
    let down = true;
    const s = live(async () => {
      if (down) throw new SourceUnreachableError();
      return [tournament];
    });
    expect(await s.list()).toEqual(unavailable);
    down = false;
    expect((await s.list()).ok).toBe(true);
  });

  it.each([
    ['the source answers something unusable', async () => Promise.reject(new ProviderUnavailableError())],
    ['the adapter fails', async () => Promise.reject(new Error('boom'))],
    ['the list is not a list', async () => null],
    ['a tournament has another year', async () => [{ ...tournament, year: 2025 }]],
    ['a tournament has no name', async () => [{ ...tournament, name: '' }]],
    ['a tournament has a day that does not exist', async () => [{ ...tournament, startDate: '2026-02-30' }]],
    ['a tournament has no end', async () => [{ ...tournament, endDate: null }]],
    ['a tournament has no address', async () => [tournament, { ...later, sourceUrl: '' }]],
    ['a tournament has no folder', async () => [{ ...tournament, folder: 1 }]],
  ])('is unavailable and keeps the claim spent when %s', async (_case, walk) => {
    const s = live(walk);
    expect(await s.list()).toEqual(unavailable);
    expect(await s.list()).toMatchObject({ error: { code: 'rate_limited' } });
  });

  it('answers no_provider, with no claim, when no registered platform lists live', async () => {
    const s = setup();
    expect(await s.service.liveTournaments({ userId: USER, athleteId: ATHLETE, year: 2026 })).toEqual({ ok: false, error: { code: 'no_provider' } });
    expect(s.listings.held()).toEqual([]);
  });
});

describe('a platform organization under a federation', () => {
  it('confirms a person of that platform with the platform, not with the federation above it', async () => {
    const search = { found: true, athlete: { name: 'Ana Perez', club: 'ABC' }, results: [{ ...validResult, sourceResultKey: '20260314|meet|1|F' }], matchedBy: 'name_and_birth_date' };
    const s = setup({ platformUnderFederation: true, platformOptions: { search } });
    const found = await s.service.findInTournament({ userId: USER, athleteId: ATHLETE, identityNumber: null, url: 'https://games.example.test/t' });
    if (!found.ok || !found.value.candidate) throw new Error('No candidate');
    const confirmed = await s.service.confirmCandidate({ userId: USER, athleteId: ATHLETE, organizationId: PLATFORM_ORG, candidateId: found.value.candidate.id });
    expect(confirmed).toMatchObject({ ok: true, value: { results: [{ hundredths: validResult.hundredths }] } });
  });
});
