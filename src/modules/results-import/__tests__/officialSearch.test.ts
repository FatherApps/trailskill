import { supabase } from '../../../core/sync';
import {
  createInMemoryOfficialSearchRepository,
  createSupabaseImportSourcesRepository,
  createSupabaseOfficialSearchRepository,
  refreshTournaments,
  type FunctionsClient,
} from '../data/officialSearch';
import { createInMemoryTournamentCatalogRepository, groupTournaments } from '../data/tournamentCatalog';

jest.mock('../../../core/sync', () => ({ supabase: { from: jest.fn() } }));


const ids = { athleteId: 'athlete-1', organizationId: 'org-1' };
const candidate = { id: 'candidate-1', name: 'Ana Example', affiliations: [{ club: 'Synthetic Club', league: null, years: [2026] }], resultCount: 3 };

type Reply = { data?: unknown; error?: { name?: string; context?: { json(): Promise<unknown> } } | null };

function clientReplying(reply: Reply) {
  const calls: { name: string; body: unknown }[] = [];
  const client: FunctionsClient = {
    functions: {
      async invoke(name, { body }) {
        calls.push({ name, body });
        return { data: reply.data ?? null, error: reply.error ?? null };
      },
    },
  };
  return { client, calls };
}

const refusal = (body: unknown) => ({ error: { name: 'FunctionsHttpError', context: { json: async () => body } } });

describe('createSupabaseOfficialSearchRepository', () => {
  it('searches with the athlete, the organization and the name, and answers the candidates', async () => {
    const { client, calls } = clientReplying({ data: { ok: true, value: { candidates: [candidate] } } });
    const outcome = await createSupabaseOfficialSearchRepository(client).search({ ...ids, firstName: 'Ana', lastName: 'Example' });
    expect(outcome).toEqual({ ok: true, value: [candidate] });
    expect(calls).toEqual([{ name: 'results-import', body: { action: 'search', ...ids, firstName: 'Ana', lastName: 'Example' } }]);
  });

  it('confirms with the candidate id and nothing else about the candidate', async () => {
    const { client, calls } = clientReplying({ data: { ok: true, value: {} } });
    expect(await createSupabaseOfficialSearchRepository(client).confirm({ ...ids, candidateId: 'candidate-1' })).toEqual({ ok: true, value: undefined });
    expect(calls).toEqual([{ name: 'results-import', body: { action: 'confirm', ...ids, candidateId: 'candidate-1' } }]);
  });

  it.each([
    [{ code: 'not_authorized' }],
    [{ code: 'rate_limited', retryAt: '2026-10-28T10:10:00.000Z' }],
    [{ code: 'no_provider' }],
    [{ code: 'unavailable' }],
    [{ code: 'unknown_id' }],
    [{ code: 'identity_number_conflict' }],
  ])('keeps the typed refusal %j of the server', async (error) => {
    const { client } = clientReplying(refusal({ ok: false, error }));
    expect(await createSupabaseOfficialSearchRepository(client).search({ ...ids, firstName: 'Ana', lastName: 'Example' })).toEqual({ ok: false, error });
  });

  it.each([
    ['a rate limit without when to retry', { ok: false, error: { code: 'rate_limited' } }],
    ['a code it does not know', { ok: false, error: { code: 'internal' } }],
    ['a body without an error', { ok: true }],
  ])('treats %s as unexpected', async (_name, body) => {
    const { client } = clientReplying(refusal(body));
    expect(await createSupabaseOfficialSearchRepository(client).confirm({ ...ids, candidateId: 'c' })).toEqual({ ok: false, error: { code: 'unexpected' } });
  });

  it('treats a refusal whose body cannot be read as unexpected', async () => {
    const { client } = clientReplying({ error: { name: 'FunctionsHttpError', context: { json: async () => Promise.reject(new Error('not json')) } } });
    expect(await createSupabaseOfficialSearchRepository(client).confirm({ ...ids, candidateId: 'c' })).toEqual({ ok: false, error: { code: 'unexpected' } });
  });

  it('tells a missing connection from other failures', async () => {
    const offline = clientReplying({ error: { name: 'FunctionsFetchError' } }).client;
    const other = clientReplying({ error: { name: 'FunctionsRelayError' } }).client;
    expect(await createSupabaseOfficialSearchRepository(offline).confirm({ ...ids, candidateId: 'c' })).toEqual({ ok: false, error: { code: 'offline' } });
    expect(await createSupabaseOfficialSearchRepository(other).confirm({ ...ids, candidateId: 'c' })).toEqual({ ok: false, error: { code: 'unexpected' } });
  });
});

describe('createInMemoryOfficialSearchRepository', () => {
  it('records what it is asked and answers what it was given', async () => {
    const fake = createInMemoryOfficialSearchRepository({ candidates: [candidate] });
    expect(await fake.search({ ...ids, firstName: 'Ana', lastName: 'Example' })).toEqual({ ok: true, value: [candidate] });
    expect(await fake.confirm({ ...ids, candidateId: 'candidate-1' })).toEqual({ ok: true, value: undefined });
    expect(fake.searches).toHaveLength(1);
    expect(fake.confirmed).toEqual([{ ...ids, candidateId: 'candidate-1' }]);
  });

  it('can refuse', async () => {
    const fake = createInMemoryOfficialSearchRepository({ searchFailure: { code: 'unavailable' }, confirmFailure: { code: 'unknown_id' } });
    expect(await fake.search({ ...ids, firstName: 'A', lastName: 'B' })).toEqual({ ok: false, error: { code: 'unavailable' } });
    expect(await fake.confirm({ ...ids, candidateId: 'x' })).toEqual({ ok: false, error: { code: 'unknown_id' } });
  });
});

describe('createSupabaseImportSourcesRepository', () => {
  const answer = (result: { data: unknown; error: { code: string } | null }) =>
    (supabase.from as jest.Mock).mockReturnValue({ select: () => ({ order: async () => result }) });

  it('asks the sources in a fixed order, so the profile and the import route pick the same one', async () => {
    const order = jest.fn().mockResolvedValue({ data: [], error: null });
    (supabase.from as jest.Mock).mockReturnValue({ select: () => ({ order }) });
    await createSupabaseImportSourcesRepository().list();
    expect(order).toHaveBeenCalledWith('organization_id');
  });

  it('lists the sources, federation or platform by the type of its organization, with the name from data', async () => {
    answer({
      data: [
        { organization_id: 'org-1', provider: 'xx-one', organizations: { name: 'Synthetic Federation', type: 'federation' } },
        { organization_id: 'org-2', provider: 'xx-two', organizations: [{ name: 'Synthetic Platform', type: 'results_platform' }] },
        { organization_id: 'org-3', provider: 'xx-three', organizations: null },
      ],
      error: null,
    });
    expect(await createSupabaseImportSourcesRepository().list()).toEqual([
      { organizationId: 'org-1', name: 'Synthetic Federation', kind: 'federation', provider: 'xx-one' },
      { organizationId: 'org-2', name: 'Synthetic Platform', kind: 'platform', provider: 'xx-two' },
    ]);
    expect(supabase.from).toHaveBeenCalledWith('results_import_sources');
  });

  it('lists nothing when there is no source', async () => {
    answer({ data: [], error: null });
    expect(await createSupabaseImportSourcesRepository().list()).toEqual([]);
  });

  it('throws on an error, with only its code', async () => {
    answer({ data: null, error: { code: '42501' } });
    await expect(createSupabaseImportSourcesRepository().list()).rejects.toThrow('Reading the import sources failed (42501)');
  });
});

describe('tournament calls', () => {
  const url = 'https://example.test/torneo/2026/20260510/';
  const found = { organizationId: 'org-platform', candidate: { id: 'c1', name: 'Ana Example', club: 'Synthetic Club', resultCount: 3 } };

  it('asks the tournament action with the address, and sends the typed number only when there is one', async () => {
    const { client, calls } = clientReplying({ data: { ok: true, value: found } });
    const repository = createSupabaseOfficialSearchRepository(client);
    expect(await repository.tournament({ athleteId: 'athlete-1', url })).toEqual({ ok: true, value: found });
    await repository.tournament({ athleteId: 'athlete-1', url, identityNumber: '0000-synthetic' });
    expect(calls.map((c) => c.body)).toEqual([
      { action: 'tournament', athleteId: 'athlete-1', url },
      { action: 'tournament', athleteId: 'athlete-1', url, identityNumber: '0000-synthetic' },
    ]);
  });

  it('answers a tournament without the athlete as a found-nobody value, not as a failure', async () => {
    const { client } = clientReplying({ data: { ok: true, value: { organizationId: 'org-platform', candidate: null } } });
    expect(await createSupabaseOfficialSearchRepository(client).tournament({ athleteId: 'athlete-1', url })).toEqual({ ok: true, value: { organizationId: 'org-platform', candidate: null } });
  });

  it.each([['identity_number_required'], ['no_provider'], ['identity_number_conflict'], ['no_file']] as const)('keeps the typed error %s', async (code) => {
    const { client } = clientReplying(refusal({ ok: false, error: { code } }));
    expect(await createSupabaseOfficialSearchRepository(client).tournament({ athleteId: 'athlete-1', url })).toEqual({ ok: false, error: { code } });
  });

  it('reads the reason no_file of an unavailable answer as the no_file failure', async () => {
    const { client } = clientReplying(refusal({ ok: false, error: { code: 'unavailable', reason: 'no_file' } }));
    expect(await createSupabaseOfficialSearchRepository(client).tournament({ athleteId: 'athlete-1', url })).toEqual({ ok: false, error: { code: 'no_file' } });
  });

  it.each([[{ code: 'unavailable', reason: 'otro' }], [{ code: 'unavailable', reason: 7 }], [{ code: 'unavailable' }], [{ code: 'nuevo', reason: 'no_file' }]])(
    'keeps %j as unavailable or unexpected, never as no_file',
    async (error) => {
      const { client } = clientReplying(refusal({ ok: false, error }));
      const outcome = await createSupabaseOfficialSearchRepository(client).tournament({ athleteId: 'athlete-1', url });
      expect(outcome).toEqual({ ok: false, error: { code: error.code === 'unavailable' ? 'unavailable' : 'unexpected' } });
    },
  );

  it('confirms with the organization of the tournament and returns the results the server offers', async () => {
    const offered = [{ id: 'r1', stroke: 'FR', distance: '50m', pool: 'SCM', hundredths: 3012, swumOn: '2026-05-10', competition: 'Synthetic Open' }];
    const { client, calls } = clientReplying({ data: { ok: true, value: { results: offered } } });
    expect(await createSupabaseOfficialSearchRepository(client).confirmTournament({ athleteId: 'athlete-1', organizationId: 'org-platform', candidateId: 'c1' })).toEqual({ ok: true, value: offered });
    expect(calls[0].body).toEqual({ action: 'confirm', athleteId: 'athlete-1', organizationId: 'org-platform', candidateId: 'c1' });
  });

  it.each(['SCM', 'LCM'] as const)('sends the pool length the guardian picked (%s) with the confirmation, and only then', async (course) => {
    const { client, calls } = clientReplying({ data: { ok: true, value: { results: [] } } });
    await createSupabaseOfficialSearchRepository(client).confirmTournament({ athleteId: 'athlete-1', organizationId: 'org-platform', candidateId: 'c1', course });
    expect(calls[0].body).toEqual({ action: 'confirm', athleteId: 'athlete-1', organizationId: 'org-platform', candidateId: 'c1', course });
  });

  it('keeps the courseRequired of a candidate the server found in a PDF, and drops nothing else', async () => {
    const found = { organizationId: 'org-platform', candidate: { id: 'c1', name: 'Ana Example', club: 'Synthetic Club', resultCount: 2, courseRequired: true } };
    const { client } = clientReplying({ data: { ok: true, value: found } });
    expect(await createSupabaseOfficialSearchRepository(client).tournament({ athleteId: 'athlete-1', url })).toEqual({ ok: true, value: found });
  });

  it('reads the reason birth_date_required of an unavailable answer as its own failure', async () => {
    const { client } = clientReplying(refusal({ ok: false, error: { code: 'unavailable', reason: 'birth_date_required' } }));
    expect(await createSupabaseOfficialSearchRepository(client).tournament({ athleteId: 'athlete-1', url })).toEqual({ ok: false, error: { code: 'birth_date_required' } });
  });

  it('refuses a confirmation the server answers with bad_request as unexpected', async () => {
    const { client } = clientReplying(refusal({ ok: false, error: { code: 'bad_request' } }));
    expect(await createSupabaseOfficialSearchRepository(client).confirmTournament({ athleteId: 'athlete-1', organizationId: 'org-platform', candidateId: 'c1' })).toEqual({ ok: false, error: { code: 'unexpected' } });
  });
});

describe('tournament by tournamentKey', () => {
  const found = { organizationId: 'org-platform', candidate: { id: 'c1', name: 'Ana Example', club: 'Synthetic Club', resultCount: 3 } };

  it('sends the tournamentKey and no url, and the typed number only when there is one', async () => {
    const { client, calls } = clientReplying({ data: { ok: true, value: found } });
    const repository = createSupabaseOfficialSearchRepository(client);
    expect(await repository.tournament({ athleteId: 'athlete-1', tournamentKey: '20260510' })).toEqual({ ok: true, value: found });
    await repository.tournament({ athleteId: 'athlete-1', tournamentKey: '20260510', identityNumber: '0000-synthetic' });
    expect(calls.map((c) => c.body)).toEqual([
      { action: 'tournament', athleteId: 'athlete-1', tournamentKey: '20260510' },
      { action: 'tournament', athleteId: 'athlete-1', tournamentKey: '20260510', identityNumber: '0000-synthetic' },
    ]);
    expect(calls.every((c) => !('url' in (c.body as object)))).toBe(true);
  });

  it.each([['20260230'], ['20250229'], ['2026051'], ['2026-05-10'], ['']])('never sends the key %j that is not a real day', async (tournamentKey) => {
    const { client, calls } = clientReplying({ data: { ok: true, value: found } });
    expect(await createSupabaseOfficialSearchRepository(client).tournament({ athleteId: 'athlete-1', tournamentKey })).toEqual({ ok: false, error: { code: 'unexpected' } });
    expect(calls).toEqual([]);
  });

  it('is asked the same way through the fake, and the key of a listed tournament goes end to end', async () => {
    const catalog = createInMemoryTournamentCatalogRepository([
      { id: 't1', organizationId: 'org-platform', year: 2026, dateKey: '20260510', name: 'Copa Sintética', city: 'Ciudad Demo', discipline: 'swimming', course: null, sourceUrl: 'https://example.test/torneo', refreshedAt: '2026-11-21T10:00:00Z' },
    ]);
    const [picked] = groupTournaments(await catalog.list(), { text: 'demo', year: 2026 })[0].tournaments;
    const fake = createInMemoryOfficialSearchRepository({ tournament: found });
    expect(await fake.tournament({ athleteId: 'athlete-1', tournamentKey: picked.dateKey })).toEqual({ ok: true, value: found });
    expect(fake.tournaments).toEqual([{ athleteId: 'athlete-1', tournamentKey: '20260510' }]);
  });
});

describe('liveTournaments', () => {
  const tournaments = [{ year: 2026, folder: '001', name: 'COPA INVENTADA', startDate: '2026-03-01', endDate: '2026-03-02', sourceUrl: 'https://example.test/2026/001/' }];

  it('asks with the athlete and the year, and answers the list', async () => {
    const { client, calls } = clientReplying({ data: { ok: true, value: { tournaments } } });
    expect(await createSupabaseOfficialSearchRepository(client).liveTournaments('athlete-1', 2026)).toEqual({ ok: true, value: tournaments });
    expect(calls).toEqual([{ name: 'results-import', body: { action: 'liveTournaments', athleteId: 'athlete-1', year: 2026 } }]);
  });

  it.each([[{ code: 'unavailable' }], [{ code: 'rate_limited', retryAt: '2026-10-28T10:01:00.000Z' }], [{ code: 'not_authorized' }]])('translates the refusal %j', async (error) => {
    const { client } = clientReplying(refusal({ ok: false, error }));
    expect(await createSupabaseOfficialSearchRepository(client).liveTournaments('athlete-1', 2026)).toEqual({ ok: false, error });
  });

  it('is asked the same way through the fake', async () => {
    const fake = createInMemoryOfficialSearchRepository({ liveTournaments: tournaments });
    expect(await fake.liveTournaments('athlete-1', 2026)).toEqual({ ok: true, value: tournaments });
    expect(fake.listings).toEqual([{ athleteId: 'athlete-1', year: 2026 }]);
    const failing = createInMemoryOfficialSearchRepository({ liveTournamentsFailure: { code: 'unavailable' } });
    expect(await failing.liveTournaments('athlete-1', 2026)).toEqual({ ok: false, error: { code: 'unavailable' } });
  });
});

describe('refreshTournaments', () => {
  it('sends the refresh_tournaments action and nothing else', async () => {
    const { client, calls } = clientReplying({ data: { ok: true, value: { refreshed: 1, skipped: 0 } } });
    await refreshTournaments(client);
    expect(calls).toEqual([{ name: 'results-import', body: { action: 'refresh_tournaments' } }]);
  });

  it.each([
    ['a refusal', clientReplying(refusal({ ok: false, error: { code: 'rate_limited', retryAt: '2026-10-28T10:10:00.000Z' } })).client],
    ['no connection', clientReplying({ error: { name: 'FunctionsFetchError' } }).client],
    ['an action the server does not have yet', clientReplying(refusal({ ok: false, error: { code: 'internal' } })).client],
    ['a client that throws', { functions: { invoke: async () => Promise.reject(new Error('boom')) } } as FunctionsClient],
  ])('does not throw or reject on %s, and answers nothing', async (_name, client) => {
    await expect(refreshTournaments(client)).resolves.toBeUndefined();
  });
});
