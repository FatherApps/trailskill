import type { TournamentProvider } from '../../port.ts';
import { PROVIDER_KEY, accepts, createFolderWalk } from './folders.ts';

/** Live meet results as the federation's meet software exports them. Not a full adapter yet: `lookup` and the registration come with #1491. */
export function createCoFecnaMeet(fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch): Omit<TournamentProvider, 'lookup'> {
  return {
    key: PROVIDER_KEY,
    accepts,
    // Empty on purpose: `resolveKey` in `service.ts` refuses a `date_key` two organizations list, and the site names no city.
    listTournaments: async () => [],
    liveTournaments: createFolderWalk(fetchImpl),
  };
}
