import { BirthDateRequiredError, NoFileError, ProviderUnavailableError, SourceUnreachableError, type TournamentAthlete } from '../../../port.ts';
import { createCoFecnaMeet } from '../index.ts';
import { MAX_IN_FLIGHT, TOTAL_TIMEOUT_MS } from '../lookup.ts';
import { eventPage, indexPage, latin, row } from './fixtures.ts';

const FOLDER = 'https://meet.fecna.com.co/2026/001/';

// Born in June 2011: 14 on the first day (1/03/2026), 15 by the difference of years.
const athlete: TournamentAthlete = { identityNumber: '99999999', name: { firstName: 'Lucía Sofía', lastName: 'Ficticia Prueba' }, birthDate: '2011-06-15', gender: 'F' };

const link = (page: string, label: string) => `<a href="${page}" target=main>${label} </a><br>`;
const FREE = 'Event 1  Girls 14 Year Olds 100 LC Meter Freestyle';
const BACK = 'Event 2  Girls 14 Year Olds 50 SC Meter Backstroke';
const mine = (result = '1:05.30', name = 'Lucia Ficticia', age = 14, team = 'ABC') => row('1', name, age, team, 'NT', result);

type Pages = Record<string, { label: string; html: string }>;
const two: Pages = {
  '260301F001.htm': { label: '#1 Women 14 100 Free', html: eventPage({ title: FREE, lines: [mine(), row('2', 'Otra Persona', 14, 'XYZ', 'NT', '1:10.00')] }) },
  '260301F002.htm': { label: '#2 Women 14 50 Back', html: eventPage({ title: BACK, lines: [mine('36.10')] }) },
};

/** A site with one tournament in folder 001 and the given pages; every other address is a 404. */
function site(pages: Pages, folders: Record<string, string> = { '001': '1/03/2026 - 2/03/2026' }) {
  return jest.fn(async (url: string, _init?: RequestInit) => {
    const [folder, file] = url.split('/').slice(4);
    const links = Object.entries(pages).map(([page, { label }]) => link(page, label)).join('\n');
    if (folders[folder] && file === 'evtindex.htm') return new Response(latin(indexPage('COPA INVENTADA', folders[folder], links)));
    return folders[folder] && pages[file] ? new Response(latin(pages[file].html)) : new Response(null, { status: 404 });
  });
}
const asked = (fetchImpl: ReturnType<typeof site>) => fetchImpl.mock.calls.map(([url]) => url.slice(FOLDER.length));
const look = (pages: Pages, who: TournamentAthlete = athlete) => createCoFecnaMeet(site(pages)).lookup(FOLDER, who);
const one = (html: string, label = '#1 Women 14 100 Free'): Pages => ({ '260301F001.htm': { label, html } });
const withName = (name: string, lastName: string) => look(one(eventPage({ title: FREE, lines: [mine('1:05.30', name)] })), { ...athlete, name: { firstName: 'Lucia', lastName } });

describe('lookup', () => {
  it('returns the athlete\'s two results, the name as the site prints it and keys without a name', async () => {
    const search = await look(two);
    expect(search).toEqual({
      found: true,
      athlete: { name: 'Lucia Ficticia', club: 'ABC' },
      matchedBy: 'name_and_birth_date',
      results: [
        { sourceResultKey: '20260301|meet|1|F', stroke: 'FR', distance: '100m', pool: 'LCM', hundredths: 6530, swumOn: '2026-03-01', competition: 'COPA INVENTADA' },
        { sourceResultKey: '20260301|meet|2|F', stroke: 'BK', distance: '50m', pool: 'SCM', hundredths: 3610, swumOn: '2026-03-01', competition: 'COPA INVENTADA' },
      ],
    });
  });

  it('keeps a prelims swim and a final of the same event as two results', async () => {
    const page = eventPage({ title: FREE, lines: [mine()] });
    const search = await look({ '260301P001.htm': { label: '#1 Women 14 100 Free', html: page }, '260301F001.htm': { label: '#1 Women 14 100 Free', html: page } });
    expect(search.found && search.results.map((result) => result.sourceResultKey)).toEqual(['20260301|meet|1|P', '20260301|meet|1|F']);
  });

  it('imports an event that only has prelims', async () => {
    const search = await look({ '260301P001.htm': { label: '#1 Women 14 100 Free', html: eventPage({ title: FREE, columns: 'Seed    Prelims', lines: [mine()] }) } });
    expect(search.found && search.results).toMatchObject([{ sourceResultKey: '20260301|meet|1|P', hundredths: 6530 }]);
  });

  it.each([
    ['a cut surname of 3 letters in a full column', 'Lucia Sofia Fic', 'Ficticia', true],
    ['a cut surname of 2 letters', 'Lucia Sofia  Fi', 'Ficticia', false],
    ['a short last word in a column that is not full', 'Lucia Fic', 'Ficticia', false],
    ['a cut word that is not the start of the surname', 'Lucia Sofia Fac', 'Ficticia', false],
    ['a cut word that is not the last one', 'Lucia Fic Sofia', 'Ficticia', false],
    ['a lost accent', 'Luc?a Ficticia', 'Ficticia', true],
    ['one word as both first name and surname', 'Lucia', 'Lucia', false],
    ['another spelling', 'Lusia Ficticia', 'Ficticia', false],
  ])('matches %s: %s', async (_label, printed, lastName, found) => {
    await expect(withName(printed, lastName)).resolves.toMatchObject({ found });
  });

  it.each([
    ['another club', mine('36.10', 'Lucia Ficticia', 14, 'XYZ')],
    ['another printed name', mine('36.10', 'Lucia Ficticia B')],
    ['the other accepted age', mine('36.10', 'Lucia Ficticia', 15)],
  ])('finds nobody when two people fit (%s)', async (_label, second) => {
    const pages: Pages = { ...two, '260301F002.htm': { label: '#2 Women 14 50 Back', html: eventPage({ title: BACK, lines: [second] }) } };
    await expect(look(pages)).resolves.toEqual({ found: false });
  });

  it.each([
    [13, false],
    [14, true],
    [15, true],
    [16, false],
  ])('accepts only the age on the first day or by the difference of years (%i: %s)', async (age, found) => {
    await expect(look(one(eventPage({ title: FREE, lines: [mine('1:05.30', 'Lucia Ficticia', age)] }), '#1 Women 13-16 100 Free'))).resolves.toMatchObject({ found });
  });

  it('never takes a row of an event of the other gender', async () => {
    const boys = eventPage({ title: 'Event 1  Boys 14 Year Olds 100 LC Meter Freestyle', lines: [mine()] });
    await expect(look(one(boys))).resolves.toEqual({ found: false });
    await expect(look(one(boys, '#1 Men 14 100 Free'), { ...athlete, gender: null })).resolves.toMatchObject({ found: true });
  });

  it('gives no rows for relays, Mixed or yards', async () => {
    const lines = [mine()];
    const pages: Pages = {
      '260301F001.htm': { label: '#1 something else', html: eventPage({ title: 'Event 1  Women 14 200 LC Meter Medley Relay', lines }) },
      '260301F002.htm': { label: '#2 something else', html: eventPage({ title: 'Event 2  Mixed 14 200 LC Meter Freestyle', lines }) },
      '260301F003.htm': { label: '#3 Women 14 100 Free', html: eventPage({ title: 'Event 3  Women 14 100 SC Yard Freestyle', lines }) },
    };
    await expect(look(pages)).resolves.toEqual({ found: false });
  });

  it.each(['DQ', 'NS', 'SCR'])('gives a null time for %s', async (status) => {
    const search = await look(one(eventPage({ title: FREE, lines: [mine(status)] })));
    expect(search.found && search.results).toMatchObject([{ hundredths: null }]);
  });

  it('asks only for the events of the athlete\'s gender and age, no more than 3 at a time', async () => {
    const labels = [
      '#1 Women 14 100 Free', '#2 Women 15 100 Free', '#3 Women 14-15 100 Free', '#4 Women 15&O 100 Free', '#5 Women 14&U 100 Free', '#6 Women 100 Free', '#7 Women 13 & Over 100 Free', '#8 Time trial',
      '#9 Men 14 100 Free', '#10 Mixed 14-15 4x50 Free Relay', '#11 Women 14-15 4x50 Free Relay', '#12 Women 13 100 Free', '#13 Women 16-17 100 Free', '#14 Women 16&O 100 Free', '#15 Girls 12&U 100 Free', '#16 Boys 14 100 Free',
    ];
    const pages: Pages = Object.fromEntries(labels.map((label, index) => [`260301F${String(index + 1).padStart(3, '0')}.htm`, { label, html: eventPage() }]));
    const inner = site(pages);
    let [flying, most] = [0, 0];
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      most = Math.max(most, (flying += 1));
      await new Promise((resolve) => setImmediate(resolve));
      flying -= 1;
      return inner(url, init);
    });
    await createCoFecnaMeet(fetchImpl).lookup(FOLDER, athlete);
    expect(asked(inner)).toEqual(['evtindex.htm', ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `260301F00${n}.htm`)]);
    expect(most).toBe(MAX_IN_FLIGHT);
    expect(MAX_IN_FLIGHT).toBe(3);
  });

  it.each(['1/03/2026 - 9:00 AM', '2/03/2026 - 15:50 PM'])('dates the swim on the first day, whenever the page was printed (%j)', async (printed) => {
    const search = await look(one(eventPage({ title: FREE, printed, lines: [mine()] })));
    expect(search.found && search.results[0].swumOn).toBe('2026-03-01');
  });

  it.each(['28/02/2026 - 15:50 PM', '3/03/2026 - 15:50 PM', '', '31/02/2026 - 15:50 PM'])('is unavailable when the page was printed outside the tournament (%j)', async (printed) => {
    await expect(look(one(eventPage({ title: FREE, printed, lines: [mine()] })))).rejects.toThrow(ProviderUnavailableError);
  });

  it('ignores the print date of a page without the athlete', async () => {
    const pages: Pages = { ...two, '260301F003.htm': { label: '#3 Women 14 200 Free', html: eventPage({ printed: '9/04/2026 - 8:00 AM' }) } };
    await expect(look(pages)).resolves.toMatchObject({ found: true });
  });

  it('is unavailable with two rows of the athlete in one event and round', async () => {
    await expect(look(one(eventPage({ title: FREE, lines: [mine(), mine('1:06.00')] })))).rejects.toThrow(ProviderUnavailableError);
  });

  it('asks for a birth date before any event', async () => {
    const fetchImpl = site(two);
    await expect(createCoFecnaMeet(fetchImpl).lookup(FOLDER, { ...athlete, birthDate: null })).rejects.toThrow(BirthDateRequiredError);
    expect(asked(fetchImpl)).toEqual(['evtindex.htm']);
  });

  it('never requests an address that is not a folder of the site', async () => {
    const fetchImpl = site(two);
    await expect(createCoFecnaMeet(fetchImpl).lookup('https://example.invalid/2026/001/', athlete)).rejects.toThrow(ProviderUnavailableError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is a missing file without an index, and unavailable when a linked page is missing', async () => {
    await expect(createCoFecnaMeet(site(two, {})).lookup(FOLDER, athlete)).rejects.toThrow(NoFileError);
    const inner = site(two);
    const missing = createCoFecnaMeet(async (url) => (url.endsWith('F002.htm') ? new Response(null, { status: 404 }) : inner(url)));
    const error = await missing.lookup(FOLDER, athlete).catch((caught) => caught);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).not.toBeInstanceOf(NoFileError);
  });

  it('gives the whole lookup 30 seconds', async () => {
    jest.useFakeTimers();
    try {
      const inner = site(two);
      const slow = createCoFecnaMeet(async (url) => {
        await new Promise((resolve) => setTimeout(resolve, 20_000));
        return inner(url);
      });
      const outcome = expect(slow.lookup(FOLDER, athlete)).rejects.toThrow(SourceUnreachableError);
      await jest.advanceTimersByTimeAsync(TOTAL_TIMEOUT_MS);
      await outcome;
      expect(TOTAL_TIMEOUT_MS).toBe(30_000);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('by year and date key', () => {
    it('reads the one folder that starts that day', async () => {
      const fetchImpl = site(two);
      await expect(createCoFecnaMeet(fetchImpl).lookup(2026, '20260301', athlete)).resolves.toMatchObject({ found: true, athlete: { name: 'Lucia Ficticia' } });
    });

    it.each([
      ['no folder starts that day', '20260302', { '001': '1/03/2026 - 2/03/2026' }],
      ['two folders start that day', '20260301', { '001': '1/03/2026 - 2/03/2026', '002': '1/03/2026 - 1/03/2026' }],
    ])('is not found when %s', async (_label, dateKey, folders) => {
      const fetchImpl = site(two, folders);
      await expect(createCoFecnaMeet(fetchImpl).lookup(2026, dateKey, athlete)).resolves.toEqual({ found: false });
      expect(asked(fetchImpl).some((url) => url.includes('260301F'))).toBe(false);
    });
  });
});
