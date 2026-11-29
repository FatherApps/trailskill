import { ProviderUnavailableError } from '../../../port.ts';
import { parseEventPage } from '../eventPage.ts';
import { eventPage, row, splits } from './fixtures.ts';

const rowsOf = (html: string) => parseEventPage(html).event?.rows;

describe('parseEventPage', () => {
  it('reads the print date, the title and the rows, skipping splits and team scores', () => {
    const html = eventPage({
      title: 'Event 54  Boys 14 Year Olds 50 LC Meter Freestyle',
      lines: [row('1', 'Tomas Ficticio', 14, 'ABC', '26.75', '26.08', '515   10'), splits, row('--', 'Bruno Inventado', 14, 'XYZ', '27.27', 'X27.55')],
    });
    expect(parseEventPage(html)).toEqual({
      printedOn: '2026-03-02',
      event: {
        number: 54,
        gender: 'M',
        stroke: 'FR',
        distance: '50m',
        pool: 'LCM',
        rows: [
          { name: 'Tomas Ficticio', age: 14, club: 'ABC', hundredths: 2608 },
          { name: 'Bruno Inventado', age: 14, club: 'XYZ', hundredths: 2755 },
        ],
      },
    });
  });

  it.each([
    ['Event 1  Girls 14 Year Olds 400 LC Meter IM', 'F', 'IM', '400m', 'LCM'],
    ['Event 92  Men 21 & Over 1500 SC Meter Freestyle', 'M', 'FR', '1500m', 'SCM'],
    ['Event 3  Women 16-17 100 SC Meter Backstroke', 'F', 'BK', '100m', 'SCM'],
    ['Event 4  Women 14 & Under 200 LC Meter Breaststroke', 'F', 'BR', '200m', 'LCM'],
    ['Event 5  Men 100 LC Meter Butterfly', 'M', 'FL', '100m', 'LCM'],
  ])('reads «%s»', (title, gender, stroke, distance, pool) => {
    expect(parseEventPage(eventPage({ title })).event).toMatchObject({ gender, stroke, distance, pool });
  });

  it.each([
    'Event 41  Women 14-15 200 LC Meter Medley Relay',
    'Event 42  Men 4x50 LC Meter Freestyle Relay',
    'Event 79  Mixed 14-15 200 LC Meter Freestyle',
    'Event 2  Women 14 100 SC Yard Freestyle',
    'Event 2  Women 14 100 Yard Freestyle',
    'Event 6  Men 14 75 LC Meter Freestyle',
    'Event 7  Men 14 100 LC Meter Kick',
  ])('gives no rows for «%s»', (title) => {
    expect(parseEventPage(eventPage({ title, lines: [row('1', 'Tomas Ficticio', 14, 'ABC', 'NT', '26.08')] })).event).toBeNull();
  });

  it.each(['DQ', 'NS', 'SCR', 'DNF', 'XDQ', 'NT', '0.00'])('a result «%s» is a missing time, never 0', (result) => {
    expect(rowsOf(eventPage({ lines: [row('--', 'Tomas Ficticio', 14, 'ABC', '26.75', result)] }))).toEqual([{ name: 'Tomas Ficticio', age: 14, club: 'ABC', hundredths: null }]);
  });

  it.each([
    ['1:02.00', 6200],
    ['16:02.25', 96225],
    ['J26.08', 2608],
    ['26.08#', 2608],
  ])('reads the time «%s»', (result, hundredths) => {
    expect(rowsOf(eventPage({ lines: [row('*1', 'Tomas Ficticio', 14, 'ABC', 'NT', result)] }))?.[0].hundredths).toBe(hundredths);
  });

  it('reads a prelims page', () => {
    const html = eventPage({ columns: 'Seed    Prelims', lines: [row('1', 'Tomas Ficticio', 14, 'ABC', 'NT', '26.08')] });
    expect(rowsOf(html)).toHaveLength(1);
  });

  it('has no print date when the page does not print one', () => {
    expect(parseEventPage(eventPage({ printed: '' })).printedOn).toBeNull();
  });

  it.each([
    ['no event title', eventPage({ title: 'Combined Team Scores' })],
    ['other columns', eventPage({ columns: 'Finals    Points' })],
    ['a row without a result', eventPage({ lines: [row('1', 'Tomas Ficticio', 14, 'ABC', '26.75', '')] })],
    ['a result that is not a time', eventPage({ lines: [row('1', 'Tomas Ficticio', 14, 'ABC', '26.75', '515')] })],
    ['a row without an age', eventPage({ lines: ['  1 Tomas Ficticio       ABC                 26.75      26.08'] })],
  ])('is unavailable with %s', (_label, html) => {
    expect(() => parseEventPage(html)).toThrow(ProviderUnavailableError);
  });
});
