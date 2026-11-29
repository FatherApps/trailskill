import { NoFileError, ProviderUnavailableError, SourceUnreachableError, type LiveTournament } from '../../port.ts';
import { fetchBounded } from '../co-colombiaacuatica/lookup.ts';
import { parseEventIndex } from './evtindex.ts';

export const PROVIDER_KEY = 'co-fecna-meet';
export const MAX_FOLDERS = 200;
/** This many missing folders in a row end the walk (accepted in the design: a longer gap cuts the list). */
export const MAX_GAPS = 5;
/** The real indexes are a few tens of KB. */
export const MAX_INDEX_BYTES = 1024 * 1024;
/** The most a whole walk takes, however many folders the year has. */
export const WALK_TIMEOUT_MS = 15_000;
const TIMER_SLACK_MS = 50;

// The only host the server ever asks, an exact constant. Nothing else in the codebase writes this name.
const HOST = 'meet.fecna.com.co';
const FOLDER = new RegExp(`^https://${HOST.replaceAll('.', '\\.')}/(\\d{4})/(\\d{3})/(?:evtindex\\.htm)?$`);

/** The folder of a pasted address, built again here (the pasted text is never requested), or null when it is not one of the site. */
export function folderOf(url: string): string | null {
  const [, year, folder] = FOLDER.exec(url.trim()) ?? [];
  return year ? `https://${HOST}/${year}/${folder}/` : null;
}

export const accepts = (url: string) => folderOf(url) !== null;

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The tournaments of a year, newest first: `/<year>/001/evtindex.htm` onwards, one request at a time, each with the rules of
 * `fetchBounded` (no redirects, a size limit, a deadline). A 404 is a gap; `MAX_GAPS` in a row end the walk. Any other answer,
 * an index that cannot be read, or `MAX_FOLDERS` read without that end, makes the whole list unavailable: a partial list would
 * look complete. So does a walk past `WALK_TIMEOUT_MS`; only when not even the first folder answered in it is the source
 * unreachable (a site that answers but slowly would not do better on a retry). Nothing is cached or logged.
 */
export function createFolderWalk(fetchImpl: FetchImpl = fetch) {
  return async function liveTournaments(year: number): Promise<LiveTournament[]> {
    const found: LiveTournament[] = [];
    let gaps = 0;
    const deadline = Date.now() + WALK_TIMEOUT_MS;
    const tooSlow = () => new ProviderUnavailableError('The walk of the year took too long');
    for (let number = 1; gaps < MAX_GAPS; number += 1) {
      if (number > MAX_FOLDERS) throw new ProviderUnavailableError('The year has more folders than the walk reads');
      const folder = String(number).padStart(3, '0');
      const sourceUrl = `https://${HOST}/${year}/${folder}/`;
      const left = deadline - Date.now();
      if (left <= 0) throw tooSlow();
      let page: Uint8Array;
      try {
        page = await fetchBounded(fetchImpl, `${sourceUrl}evtindex.htm`, MAX_INDEX_BYTES, 'GET', left);
      } catch (error) {
        // A timer may fire a few ms before the wall clock reaches the deadline.
        if (error instanceof SourceUnreachableError && number > 1 && deadline - Date.now() < TIMER_SLACK_MS) throw tooSlow();
        if (!(error instanceof NoFileError)) throw error;
        gaps += 1;
        continue;
      }
      gaps = 0;
      const { name, startDate, endDate } = parseEventIndex(new TextDecoder('windows-1252').decode(page));
      found.push({ year, folder, name, startDate, endDate, sourceUrl });
    }
    return found.sort((a, b) => b.startDate.localeCompare(a.startDate) || b.folder.localeCompare(a.folder));
  };
}
