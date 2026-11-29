import { ProviderUnavailableError, SourceUnreachableError } from '../../../port.ts';
import { parseEventIndex } from '../evtindex.ts';
import { createCoFecnaMeet } from '../index.ts';
import { indexPage, latin } from './fixtures.ts';

const HOST = 'meet.fecna.com.co';
const page = (name = 'COPA INVENTADA', dates = '1/03/2026 - 2/03/2026') => new Response(latin(indexPage(name, dates)));
const status = (code: number) => new Response(null, { status: code });

/** A site with the given folders (by number); every other folder is a 404. */
const site = (folders: Record<number, () => Response>) =>
  jest.fn(async (url: string, _init?: RequestInit) => (folders[Number(url.split('/')[4])] ?? (() => status(404)))());

const walk = (fetchImpl: ReturnType<typeof site>) => createCoFecnaMeet(fetchImpl).liveTournaments!(2026);

describe('accepts', () => {
  const { accepts } = createCoFecnaMeet(site({}));

  it.each([`https://${HOST}/2026/001/`, `https://${HOST}/2026/001/evtindex.htm`, ` https://${HOST}/2025/200/\n`])('accepts %j', (url) => {
    expect(accepts(url)).toBe(true);
  });

  it.each([
    'https://example.invalid/2026/001/',
    `https://${HOST}.example.invalid/2026/001/`,
    `https://${HOST}@example.invalid/2026/001/`,
    `http://${HOST}/2026/001/`,
    `https://${HOST}:443/2026/001/`,
    `https://${HOST}/`,
    `https://${HOST}/2026/`,
    `https://${HOST}/2026/001`,
    `https://${HOST}/2026/01/`,
    `https://${HOST}/26/001/`,
    `https://${HOST}/otro/2026/001/`,
    `https://${HOST}/2026/001/sub/`,
    `https://${HOST}/2026/001/260301F001.htm`,
    `https://${HOST}/2026/001/?x=1`,
    `https://${HOST}/2026/001/#x`,
    '',
    'not an address',
  ])('rejects %j', (url) => {
    expect(accepts(url)).toBe(false);
  });
});

describe('listTournaments', () => {
  it('is empty on purpose and asks nothing', async () => {
    const fetchImpl = site({ 1: page });
    await expect(createCoFecnaMeet(fetchImpl).listTournaments([2026])).resolves.toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('liveTournaments', () => {
  it('lists the folders newest first and stops after 5 gaps in a row', async () => {
    const fetchImpl = site({
      1: () => page('COPA INVENTADA', '1/03/2026 - 2/03/2026'),
      2: () => page('FESTIVAL FICTICIO', '7/05/2026 - 9/05/2026'),
      4: () => page('TORNEO DE PRUEBA', '4/04/2026 - 4/04/2026'),
      10: () => page(),
    });
    const list = await walk(fetchImpl);
    expect(list).toEqual([
      { year: 2026, folder: '002', name: 'FESTIVAL FICTICIO', startDate: '2026-05-07', endDate: '2026-05-09', sourceUrl: `https://${HOST}/2026/002/` },
      { year: 2026, folder: '004', name: 'TORNEO DE PRUEBA', startDate: '2026-04-04', endDate: '2026-04-04', sourceUrl: `https://${HOST}/2026/004/` },
      { year: 2026, folder: '001', name: 'COPA INVENTADA', startDate: '2026-03-01', endDate: '2026-03-02', sourceUrl: `https://${HOST}/2026/001/` },
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(
      ['001', '002', '003', '004', '005', '006', '007', '008', '009'].map((folder) => `https://${HOST}/2026/${folder}/evtindex.htm`),
    );
  });

  it('is empty for a year with no folders', async () => {
    const fetchImpl = site({});
    await expect(walk(fetchImpl)).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('never asks past folder 200, and a list the cap cuts is unavailable', async () => {
    const fetchImpl = jest.fn(async (_url: string, _init?: RequestInit) => page());
    await expect(walk(fetchImpl)).rejects.toThrow(ProviderUnavailableError);
    expect(fetchImpl).toHaveBeenCalledTimes(200);
    expect(fetchImpl.mock.calls[199][0]).toBe(`https://${HOST}/2026/200/evtindex.htm`);
  });

  it('is complete when the fifth gap in a row is folder 200', async () => {
    const fetchImpl = jest.fn(async (url: string, _init?: RequestInit) => (Number(url.split('/')[4]) <= 195 ? page() : status(404)));
    await expect(walk(fetchImpl)).resolves.toHaveLength(195);
    expect(fetchImpl).toHaveBeenCalledTimes(200);
  });

  it('asks one folder at a time and never follows a redirect', async () => {
    let [open, most] = [0, 0];
    const fetchImpl = jest.fn(async (url: string, _init?: RequestInit) => {
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, 1));
      open -= 1;
      return url.includes('/001/') ? page() : status(404);
    });
    await walk(fetchImpl);
    expect(most).toBe(1);
    expect(fetchImpl.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
  });

  it.each([
    [500, SourceUnreachableError],
    [301, ProviderUnavailableError],
    [403, ProviderUnavailableError],
    [204, ProviderUnavailableError],
  ])('gives no partial list when a folder answers %i', async (code, error) => {
    const fetchImpl = site({ 1: page, 2: () => status(code), 3: page });
    await expect(walk(fetchImpl)).rejects.toThrow(error);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('gives no partial list when the site does not answer', async () => {
    const fetchImpl = site({
      1: page,
      2: () => {
        throw new TypeError('offline');
      },
    });
    await expect(walk(fetchImpl)).rejects.toThrow(SourceUnreachableError);
  });

  it('gives no partial list when an index has no readable dates', async () => {
    const fetchImpl = site({ 1: page, 2: () => page('SIN FECHAS', 'por definir') });
    await expect(walk(fetchImpl)).rejects.toThrow(ProviderUnavailableError);
  });

  it('reads accents in windows-1252', async () => {
    const [tournament] = await walk(site({ 1: () => page('COPA NIÑOS DE BOGOTÁ &amp; MÁS') }));
    expect(tournament.name).toBe('COPA NIÑOS DE BOGOTÁ & MÁS');
  });
});

describe('the 15 s of a whole walk', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const slow = (ms: number, answer: () => Response) => () => new Promise<Response>((done) => setTimeout(() => done(answer()), ms));
  const run = async (fetchImpl: jest.Mock, ms: number) => {
    const outcome = createCoFecnaMeet(fetchImpl).liveTournaments!(2026).then(
      (list) => list,
      (error: unknown) => error,
    );
    await jest.advanceTimersByTimeAsync(ms);
    return outcome;
  };

  it('is unavailable, not unreachable, when the site answers but the walk does not end in time, and stops asking', async () => {
    const fetchImpl = jest.fn((_url: string, _init?: RequestInit) => slow(4_000, page)());
    const outcome = await run(fetchImpl, 15_000);
    expect(outcome).toBeInstanceOf(ProviderUnavailableError);
    expect(outcome).not.toBeInstanceOf(SourceUnreachableError);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl.mock.calls[3][1]?.signal?.aborted).toBe(true);
  });

  it('is still too slow when the timer fires a few ms before the clock reaches the deadline', async () => {
    const fetchImpl = jest.fn((url: string, _init?: RequestInit) => (url.includes('/001/') ? slow(1_000, page)() : new Promise<Response>(() => undefined)));
    const real = Date.now;
    // The clock reads 10 ms behind the timers from the second request on.
    const clock = jest.spyOn(Date, 'now');
    const start = real();
    clock.mockImplementation(() => {
      const now = real();
      return now - start >= 15_000 ? now - 10 : now;
    });
    const outcome = await run(fetchImpl, 15_000);
    clock.mockRestore();
    expect(outcome).toBeInstanceOf(ProviderUnavailableError);
    expect(outcome).not.toBeInstanceOf(SourceUnreachableError);
  });

  it('is unreachable when the first folder gets no answer in that time', async () => {
    const fetchImpl = jest.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => undefined));
    expect(await run(fetchImpl, 15_000)).toBeInstanceOf(SourceUnreachableError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('lists a walk that ends inside the time', async () => {
    const fetchImpl = jest.fn((url: string, _init?: RequestInit) => slow(2_000, url.includes('/001/') ? page : () => status(404))());
    expect(await run(fetchImpl, 14_000)).toHaveLength(1);
  });
});

describe('parseEventIndex', () => {
  it('reads the title, the dates and one link per event', () => {
    const links = [
      '<a href="260301F001.htm" target=main>#1 Women 14 400 IM </a><br>',
      '<a href="260301P002.htm" target=main>#2 Men 15 100 Free Prelims </a><br>',
      '<a href="260302F002.htm" target=main>#2 Men 21&O 100 Free </a><br>',
    ].join('\n');
    expect(parseEventIndex(indexPage('COPA INVENTADA', '1/03/2026 - 12/03/2026', links))).toEqual({
      name: 'COPA INVENTADA',
      startDate: '2026-03-01',
      endDate: '2026-03-12',
      events: [
        { page: '260301F001.htm', label: '#1 Women 14 400 IM' },
        { page: '260301P002.htm', label: '#2 Men 15 100 Free Prelims' },
        { page: '260302F002.htm', label: '#2 Men 21&O 100 Free' },
      ],
    });
  });

  it('reads the one date of a one-day tournament, under the title', () => {
    expect(parseEventIndex(indexPage('COPA INVENTADA', '1/03/2026'))).toMatchObject({ startDate: '2026-03-01', endDate: '2026-03-01' });
  });

  it('accepts a tournament with no events yet', () => {
    expect(parseEventIndex(indexPage('COPA INVENTADA', '1/03/2026 - 2/03/2026', '')).events).toEqual([]);
  });

  it.each([
    ['no title', indexPage('', '1/03/2026 - 2/03/2026')],
    ['only a session date', indexPage('COPA INVENTADA', '')],
    ['a day that does not exist', indexPage('COPA INVENTADA', '30/02/2026 - 2/03/2026')],
    ['an end before the start', indexPage('COPA INVENTADA', '2/03/2026 - 1/03/2026')],
    ['an unknown entity', indexPage('COPA &raro; INVENTADA', '1/03/2026 - 2/03/2026')],
    ['another page', '<html><body>Mantenimiento</body></html>'],
  ])('is unavailable with %s', (_case, html) => {
    expect(() => parseEventIndex(html)).toThrow(ProviderUnavailableError);
  });
});
