import { NoFileError, ProviderUnavailableError, type LiveTournament } from '../../port.ts';
import { fetchBounded } from '../co-colombiaacuatica/lookup.ts';
import { parseEventIndex } from './evtindex.ts';

export const PROVIDER_KEY = 'co-fecna-meet';
export const MAX_FOLDERS = 200;
/** This many missing folders in a row end the walk (accepted in the design: a longer gap cuts the list). */
export const MAX_GAPS = 5;
/** The real indexes are a few tens of KB. */
export const MAX_INDEX_BYTES = 1024 * 1024;

// The only host the server ever asks, an exact constant. Nothing else in the codebase writes this name.
const HOST = 'meet.fecna.com.co';
const FOLDER = new RegExp(`^https://${HOST.replaceAll('.', '\\.')}/\\d{4}/\\d{3}/(?:evtindex\\.htm)?$`);

export const accepts = (url: string) => FOLDER.test(url.trim());

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The tournaments of a year, newest first: `/<year>/001/evtindex.htm` onwards, one request at a time, each with the rules of
 * `fetchBounded` (no redirects, a size limit, a deadline). A 404 is a gap; `MAX_GAPS` in a row end the walk. Any other answer,
 * an index that cannot be read, or `MAX_FOLDERS` read without that end, makes the whole list unavailable: a partial list would
 * look complete. Nothing is cached or logged.
 */
export function createFolderWalk(fetchImpl: FetchImpl = fetch) {
  // shortcut: no deadline for the whole walk (each request has its own); add one if a year grows past a few dozen folders.
  return async function liveTournaments(year: number): Promise<LiveTournament[]> {
    const found: LiveTournament[] = [];
    let gaps = 0;
    for (let number = 1; gaps < MAX_GAPS; number += 1) {
      if (number > MAX_FOLDERS) throw new ProviderUnavailableError('The year has more folders than the walk reads');
      const folder = String(number).padStart(3, '0');
      const sourceUrl = `https://${HOST}/${year}/${folder}/`;
      let page: Uint8Array;
      try {
        page = await fetchBounded(fetchImpl, `${sourceUrl}evtindex.htm`, MAX_INDEX_BYTES);
      } catch (error) {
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
