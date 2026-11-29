import { ProviderUnavailableError } from '../../port.ts';
import { isRealDay } from '../co-colombiaacuatica/shared.ts';
import { cellText } from '../co-fecna/html.ts';

const UNREADABLE = 'The tournament index could not be read';

const TITLE = /<h2[^>]*>([\s\S]*?)<\/h2>/i;
// The range under the title. A session heading prints one date only, so it never matches.
const RANGE = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\s*-\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\b/;
// A one-day tournament may print one date there instead: the paragraph right under the title.
const ONE_DAY = /<\/h2>\s*(?:<\/font>\s*)?<p[^>]*>\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*<br/i;
// F is a final and P a prelims page.
const EVENT = /<a href="(\d{6}[FP]\d{3}\.htm)"[^>]*>([^<]*)<\/a>/gi;

export type EventIndex = {
  name: string;
  /** yyyy-mm-dd */
  startDate: string;
  /** yyyy-mm-dd */
  endDate: string;
  /** `page` is the file next to the index; `label` is the site's own text («#1 Women 14 400 IM»). */
  events: { page: string; label: string }[];
};

function isoDay(day: string, month: string, year: string): string {
  if (!isRealDay(Number(year), Number(month), Number(day))) throw new ProviderUnavailableError(UNREADABLE);
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** The `evtindex.htm` of a tournament: its title, its dates (day first) and one link per event. A page without a title or readable dates is unavailable, never guessed. */
export function parseEventIndex(html: string): EventIndex {
  try {
    const name = cellText(TITLE.exec(html)?.[1] ?? '');
    const oneDay = ONE_DAY.exec(html)?.slice(1) ?? [];
    const dates = RANGE.exec(html) ?? (oneDay.length > 0 ? ['', ...oneDay, ...oneDay] : null);
    if (!name || !dates) throw new ProviderUnavailableError(UNREADABLE);
    const startDate = isoDay(dates[1], dates[2], dates[3]);
    const endDate = isoDay(dates[4], dates[5], dates[6]);
    if (endDate < startDate) throw new ProviderUnavailableError(UNREADABLE);
    return { name, startDate, endDate, events: Array.from(html.matchAll(EVENT), ([, page, label]) => ({ page, label: cellText(label) })) };
  } catch (error) {
    // An unknown entity is a page this does not read either.
    throw error instanceof ProviderUnavailableError ? error : new ProviderUnavailableError(UNREADABLE);
  }
}
