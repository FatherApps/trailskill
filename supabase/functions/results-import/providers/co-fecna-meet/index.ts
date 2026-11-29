import type { TournamentProvider } from '../../port.ts';
import { PROVIDER_KEY, accepts, createFolderWalk } from './folders.ts';
import { createEventLookup } from './lookup.ts';

/** Live meet results as the federation's meet software exports them: unofficial, found by name, sex and age. */
export function createCoFecnaMeet(fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch): TournamentProvider {
  const liveTournaments = createFolderWalk(fetchImpl);
  return {
    key: PROVIDER_KEY,
    accepts,
    // Empty on purpose: `resolveKey` in `service.ts` refuses a `date_key` two organizations list, and the site names no city.
    listTournaments: async () => [],
    liveTournaments,
    lookup: createEventLookup(fetchImpl, liveTournaments),
  };
}
