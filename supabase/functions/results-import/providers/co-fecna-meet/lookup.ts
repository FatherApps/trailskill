import { BirthDateRequiredError, NoFileError, ProviderUnavailableError, SourceUnreachableError, type LiveTournament, type TournamentAthlete, type TournamentResult, type TournamentSearch } from '../../port.ts';
import { fetchBounded } from '../co-colombiaacuatica/lookup.ts';
import { firstWord, sameWord } from '../co-colombiaacuatica/pdfMatch.ts';
import { plain } from '../co-colombiaacuatica/shared.ts';
import { mapLimited } from '../co-fecna/source.ts';
import { parseEventIndex } from './evtindex.ts';
import { parseEventPage, type EventPage, type EventRow } from './eventPage.ts';
import { MAX_INDEX_BYTES, folderOf } from './folders.ts';

export const MAX_IN_FLIGHT = 3;
/** The most a whole lookup takes: the walk of the year (when asked by date), the index and the event pages. */
export const TOTAL_TIMEOUT_MS = 30_000;
/** The name column of an event page: a printed name of this length may have been cut. */
const NAME_WIDTH = 15;

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;
type Athlete = TournamentAthlete & { birthDate: string };

/** Whether the index label of an event («#3 Women 16-17 400 IM») can hold the athlete. What a label does not say never leaves an event out. */
function canHold(label: string, gender: TournamentAthlete['gender'], ages: readonly number[]): boolean {
  if (/\bmixed\b|\brelay\b|\d\s*x\s*\d/i.test(label)) return false;
  const [, sex, rest] = /^#\w+\s+(Women|Girls|Men|Boys)\b\s*(.*)$/i.exec(label) ?? [];
  if (!sex) return true;
  if (gender !== null && gender !== (/^(?:women|girls)$/i.test(sex) ? 'F' : 'M')) return false;
  const range = /^(\d{1,2})\s*-\s*(\d{1,2})\s/.exec(rest);
  const open = /^(\d{1,2})\s*&\s*([OU])/i.exec(rest);
  // One age is a number followed by the distance's number; a label of an open event starts with the distance alone.
  const single = /^(\d{1,2})\s+\d{2,4}\s/.exec(rest);
  const [low, high] = range
    ? [Number(range[1]), Number(range[2])]
    : open
      ? open[2].toUpperCase() === 'O'
        ? [Number(open[1]), Infinity]
        : [0, Number(open[1])]
      : single
        ? [Number(single[1]), Number(single[1])]
        : [0, Infinity];
  return ages.some((age) => age >= low && age <= high);
}

/** The age on the first day of the tournament, and the year of the tournament minus the birth year: meets use either. */
function acceptedAges(birthDate: string, startDate: string): number[] {
  const byYear = Number(startDate.slice(0, 4)) - Number(birthDate.slice(0, 4));
  return [byYear, startDate.slice(5) < birthDate.slice(5) ? byYear - 1 : byYear];
}

/**
 * The name and birth date rule of `searchPdf`, on a name printed «Names Surnames»: the first name and the first surname, no accents or
 * capitals, in two different words. The last word of a name that fills its column may be cut: it counts as the surname when it is at
 * least its first 3 letters.
 */
function isName(printed: string, { name }: TournamentAthlete): boolean {
  const [firstName, surname] = [firstWord(name.firstName), firstWord(name.lastName)];
  const words = plain(printed).split(/[ ,]+/);
  const cutAt = printed.length >= NAME_WIDTH ? words.length - 1 : -1;
  const isSurname = (word: string, at: number) => sameWord(surname, word) || (at === cutAt && word.length >= 3 && sameWord(surname.slice(0, word.length), word));
  return firstName !== '' && surname !== '' && words.some((word, at) => sameWord(firstName, word) && words.some((other, otherAt) => otherAt !== at && isSurname(other, otherAt)));
}

type Found = { page: EventPage; round: string; row: EventRow };

/**
 * The athlete's results in a tournament of the live site, found by name, sex and age: the site prints no identity number and no birth
 * date. Only the events whose label can hold the athlete are asked, `MAX_IN_FLIGHT` at a time. Two different printed names, clubs,
 * ages or sexes that fit are two people: it cannot be known which is the athlete, so nobody is found. The club never filters.
 * `swumOn` is the first day of the tournament, as the official sources date it, so an official import finds the same swim; the file
 * names carry that day too but the index is what states it, and the day a page was printed is not the day of the swim. That printed
 * day only checks the page: outside the tournament's days, the search is unavailable. Nothing is cached or logged.
 */
export function createEventLookup(fetchImpl: FetchImpl, liveTournaments: (year: number) => Promise<LiveTournament[]>) {
  async function search(folder: string, athlete: TournamentAthlete, deadline: number): Promise<TournamentSearch> {
    const read = async (file: string) => {
      const left = deadline - Date.now();
      if (left <= 0) throw new SourceUnreachableError();
      return new TextDecoder('windows-1252').decode(await fetchBounded(fetchImpl, `${folder}${file}`, MAX_INDEX_BYTES, 'GET', left));
    };
    const index = parseEventIndex(await read('evtindex.htm'));
    const { birthDate } = athlete;
    if (birthDate === null) throw new BirthDateRequiredError();
    const ages = acceptedAges(birthDate, index.startDate);
    const wanted: Athlete = { ...athlete, birthDate };
    const events = index.events.filter(({ label }) => canHold(label, wanted.gender, ages));

    const found = await mapLimited(events, MAX_IN_FLIGHT, async ({ page: file }): Promise<Found[]> => {
      const html = await read(file).catch((error) => {
        // The index links it, so this is not a tournament without results: a list without this event would look complete.
        throw error instanceof NoFileError ? new ProviderUnavailableError('An event page of the tournament is missing') : error;
      });
      const page = parseEventPage(html);
      if (page.event === null || (wanted.gender !== null && page.event.gender !== wanted.gender)) return [];
      return page.event.rows.filter((row) => ages.includes(row.age) && isName(row.name, wanted)).map((row) => ({ page, round: file[6], row }));
    });
    const rows = found.flat();
    if (rows.length === 0) return { found: false };
    if (new Set(rows.map(({ page, row }) => `${plain(row.name)}|${plain(row.club)}|${row.age}|${page.event!.gender}`)).size > 1) return { found: false };

    const dateKey = index.startDate.replaceAll('-', '');
    const results = new Map<string, TournamentResult>();
    for (const { page, round, row } of rows) {
      const { printedOn, event } = page;
      if (printedOn === null || printedOn < index.startDate || printedOn > index.endDate) throw new ProviderUnavailableError('An event page was not printed during the tournament');
      // The event and the round (F or P, from the file name). Never a name or a number of a person.
      const key = `${dateKey}|meet|${event!.number}|${round}`;
      if (results.has(key)) throw new ProviderUnavailableError('Two rows of the tournament have the same key');
      const { stroke, distance, pool } = event!;
      results.set(key, { sourceResultKey: key, stroke, distance, pool, hundredths: row.hundredths, swumOn: index.startDate, competition: index.name });
    }
    const { name, club } = rows[0].row;
    return { found: true, athlete: { name: name.replace(/\s+/g, ' '), club }, results: [...results.values()], matchedBy: 'name_and_birth_date' };
  }

  function lookup(url: string, athlete: TournamentAthlete): Promise<TournamentSearch>;
  function lookup(year: number, dateKey: string, athlete: TournamentAthlete): Promise<TournamentSearch>;
  async function lookup(...args: [string, TournamentAthlete] | [number, string, TournamentAthlete]): Promise<TournamentSearch> {
    const deadline = Date.now() + TOTAL_TIMEOUT_MS;
    try {
      if (typeof args[0] === 'string') {
        const folder = folderOf(args[0]);
        if (folder === null) throw new ProviderUnavailableError('The tournament address is not one this provider accepts');
        return await search(folder, args[1] as TournamentAthlete, deadline);
      }
      const [year, dateKey, athlete] = args as [number, string, TournamentAthlete];
      // Exactly one folder starts that day, or it cannot be known which tournament is meant.
      const starting = (await liveTournaments(year)).filter(({ startDate }) => startDate.replaceAll('-', '') === dateKey);
      return starting.length === 1 ? await search(starting[0].sourceUrl, athlete, deadline) : { found: false };
    } catch (error) {
      throw error instanceof ProviderUnavailableError ? error : new ProviderUnavailableError('The tournament could not be read');
    }
  }
  return lookup;
}
