import { isDistance, type DistanceCode, type PoolCode, type StrokeCode } from '../../../../../src/core/sport/catalogs.ts';
import { ProviderUnavailableError } from '../../port.ts';
import { hundredthsOf } from '../co-colombiaacuatica/pdfResults.ts';
import { isRealDay, plain } from '../co-colombiaacuatica/shared.ts';
import { decodeEntities } from '../co-fecna/html.ts';

// One event of a tournament as the meet software exports it: fixed-width text in a <pre>. The head line prints when the page was
// exported («d/mm/yyyy - HH:MM»), then the title («Event <n>  <sex> <age> <distance> LC|SC Meter <stroke>»), the column titles and
// one row per swimmer: place (or «--»), name cut to its column, age, team code, seed and result. Split lines and team scores are not rows.

const UNREADABLE = 'A tournament event page is not in the shape this reader knows';

const PRINTED = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\s+-\s+\d{1,2}:\d{2}/;
const TITLE = /^\s*Event\s+\d+\w*\s+(?:Women|Girls|Men|Boys|Mixed)\b/;
const EVENT = /^\s*Event\s+(\d+)\s+(Women|Girls|Men|Boys)\b.*?\b(\d+) (LC|SC) Meter (.+?)\s*$/;
const COLUMNS = /^\s*Name\s+Age\s+Team\b/;
// The second of the two time columns is the result of the round the page shows.
const TIME_COLUMNS = /^\s*Name\s+Age\s+Team\s+(?:Seed|Prelims?)(?: Time)?\s+(?:Finals|Prelims)\b/;
const PLACE = /^\s{0,4}(?:\*?\d{1,4}|--)\s+/;
const ROW = /^\s{0,4}(?:\*?\d{1,4}|--)\s+([^\d]*[^\d\s])\s+(\d{1,2})\s+(\S.*?)\s{2,}\S+\s+(\S+)(?:\s|$)/;
// J marks a judged time and X a swim out of competition: both are swum times. What trails a time is a record or qualifying mark.
const TIME = /^[JX]?((?:\d{1,2}:)?\d{1,2}\.\d{2})[^\s\d:.]{0,3}$/i;
const NO_TIME = /^X?(?:NT|DQ|NS|SCR|DNF|DFS|DNS)$/i;

const STROKES: Record<string, StrokeCode> = {
  freestyle: 'FR', free: 'FR', backstroke: 'BK', back: 'BK', breaststroke: 'BR', breast: 'BR', butterfly: 'FL', fly: 'FL', im: 'IM', medley: 'IM', 'individual medley': 'IM',
};

export type EventRow = {
  /** As printed, cut to the width of its column. */
  name: string;
  age: number;
  club: string;
  /** Null for DQ, NS, SCR and the like: a missing time, never 0. */
  hundredths: number | null;
};

export type EventPage = {
  /** The day the page was exported (`yyyy-mm-dd`), when it prints one that exists. */
  printedOn: string | null;
  /** Null for an event that gives no rows: a relay, a mixed event, yards, or a stroke or distance outside the catalogs. */
  event: { number: number; gender: 'F' | 'M'; stroke: StrokeCode; distance: DistanceCode; pool: PoolCode; rows: EventRow[] } | null;
};

function printedOn(lines: readonly string[]): string | null {
  const [, day, month, year] = lines.map((line) => PRINTED.exec(line)).find(Boolean) ?? [];
  return day && isRealDay(Number(year), Number(month), Number(day)) ? `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` : null;
}

function rowOf(line: string): EventRow {
  const [, name, age, club, result] = ROW.exec(line) ?? [];
  const time = TIME.exec(result ?? '')?.[1];
  if (!name || (!time && !NO_TIME.test(result))) throw new ProviderUnavailableError(UNREADABLE);
  return { name, age: Number(age), club, hundredths: time ? hundredthsOf(time) : null };
}

/** A page without an event title, or an individual event with other columns or a row this cannot read, is `ProviderUnavailableError`, never a silent skip. */
export function parseEventPage(html: string): EventPage {
  let lines: string[];
  try {
    lines = decodeEntities(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, '')).split(/\r?\n/);
  } catch {
    throw new ProviderUnavailableError(UNREADABLE);
  }
  const at = lines.findIndex((line) => TITLE.test(line));
  if (at < 0) throw new ProviderUnavailableError(UNREADABLE);
  const printed = printedOn(lines.slice(0, at));

  const [, number, sex, meters, course, rest] = EVENT.exec(lines[at]) ?? [];
  const stroke = STROKES[plain(rest ?? '')];
  const distance = `${meters}m`;
  if (!stroke || !isDistance(distance)) return { printedOn: printed, event: null };

  const header = lines.findIndex((line, index) => index > at && COLUMNS.test(line));
  if (header < 0 || !TIME_COLUMNS.test(lines[header])) throw new ProviderUnavailableError(UNREADABLE);
  const rows = lines.slice(header + 1).filter((line) => PLACE.test(line)).map(rowOf);
  return {
    printedOn: printed,
    event: { number: Number(number), gender: sex === 'Women' || sex === 'Girls' ? 'F' : 'M', stroke, distance, pool: course === 'LC' ? 'LCM' : 'SCM', rows },
  };
}
