import { Pressable, Text } from 'react-native';

import { t } from '../../../core/i18n';
import { useTheme } from '../../../core/theme';
import { Button, ChipRow, StateView } from '../../../core/ui';
import type { LiveTournament } from '../data/officialSearch';
import '../i18n';
import { formatTournamentDate } from './tournamentDates';

export type LiveTournamentList =
  | { status: 'loading' }
  | { status: 'ready'; tournaments: LiveTournament[] }
  | { status: 'unavailable' }
  // `time` is the countdown ("mm:ss"); `onRetry` appears only when it reaches zero.
  | { status: 'rate_limited'; time: string; onRetry?: () => void };

export type LiveTournamentPickerProps = {
  athleteName: string;
  years: number[];
  year: number;
  onChangeYear: (year: number) => void;
  list: LiveTournamentList;
  onPick: (tournament: LiveTournament) => void;
};

const dayOf = (isoDay: string) => formatTournamentDate(isoDay.replaceAll('-', ''));

/** «9 may 2026 – 10 may 2026», or one date for a tournament of one day. */
export function liveTournamentDates({ startDate, endDate }: LiveTournament): string {
  return startDate === endDate ? dayOf(startDate) : t('results_import.tournament.live.date_range', { start: dayOf(startDate), end: dayOf(endDate) });
}

// Presentational: the list of the chosen year and its events come from the container.
export function LiveTournamentPicker({ athleteName, years, year, onChangeYear, list, onPick }: LiveTournamentPickerProps) {
  const { colors, space, typography } = useTheme();

  return (
    <>
      <Text style={[typography.body, { color: colors.ink }]}>{t('results_import.tournament.live.intro', { name: athleteName })}</Text>
      <ChipRow
        accessibilityLabel={t('results_import.tournament.pick.year_group')}
        options={years.map((value) => ({ value: String(value), label: String(value) }))}
        value={String(year)}
        onChange={(value) => onChangeYear(Number(value))}
      />
      {list.status === 'loading' && <StateView kind="loading" />}
      {list.status === 'unavailable' && (
        <StateView kind="error" title={t('results_import.tournament.live.unavailable_title')} message={t('results_import.tournament.live.unavailable_message')} />
      )}
      {list.status === 'rate_limited' && (
        <>
          <StateView
            kind="empty"
            icon="timer"
            title={t('results_import.rate_limited.title')}
            message={list.onRetry ? t('results_import.rate_limited.ready') : t('results_import.rate_limited.message', { time: list.time })}
          />
          {/* Secondary, outside the state: «Buscar en el torneo» below is the lime action of this step. */}
          {list.onRetry && <Button variant="secondary" label={t('results_import.rate_limited.action')} onPress={list.onRetry} />}
        </>
      )}
      {list.status === 'ready' && list.tournaments.length === 0 && (
        <StateView kind="empty" title={t('results_import.tournament.pick.empty_title')} message={t('results_import.tournament.live.empty_message')} />
      )}
      {list.status === 'ready' &&
        list.tournaments.map((tournament) => (
          <Pressable
            key={tournament.sourceUrl}
            accessibilityRole="button"
            accessibilityLabel={t('results_import.tournament.live.row_label', { name: tournament.name, dates: liveTournamentDates(tournament) })}
            onPress={() => onPick(tournament)}
            style={{ backgroundColor: colors['surface-1'], padding: space[3], gap: space[1], borderWidth: 1, borderColor: colors['border-strong'] }}
          >
            <Text style={[typography['body-strong'], { color: colors.ink }]}>{tournament.name}</Text>
            <Text style={[typography.body, { color: colors['ink-muted'] }]}>{liveTournamentDates(tournament)}</Text>
          </Pressable>
        ))}
    </>
  );
}
