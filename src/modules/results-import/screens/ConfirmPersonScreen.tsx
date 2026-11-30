import { ScrollView, Text, View } from 'react-native';

import { t } from '../../../core/i18n';
import { useTheme } from '../../../core/theme';
import type { PoolCode } from '../../../core/sport';
import { Banner, Button, ColorHeader, Segmented, StateView, TextField } from '../../../core/ui';
import { LiveTournamentPicker, type LiveTournamentPickerProps } from '../components/LiveTournamentPicker';
import { TournamentPicker, type TournamentPickerProps } from '../components/TournamentPicker';
import type { SearchCandidate } from '../data/officialSearch';
import '../i18n';

export type NumberHint = { present: boolean; lastThree: string | null };

// The address (or the chosen tournament) and the number, up to «Buscar en el torneo».
type TournamentFormProps = {
  // Only asked when no number is saved.
  hint: NumberHint;
  // Set when the tournament was picked from a list: it replaces the address field.
  chosen?: { name: string; date: string; onChange: () => void };
  url: string;
  // What is being typed; held in memory only and shown as dots.
  number: string;
  numberInvalid: boolean;
  busy: boolean;
  message?: string;
  onChangeUrl: (text: string) => void;
  onChangeNumber: (text: string) => void;
  onSearch: () => void;
};

export type ConfirmPersonView =
  | { kind: 'loading' }
  | { kind: 'loading_error'; onRetry: () => void }
  | { kind: 'unauthorized'; athleteName: string; onGoToAuthorizations: () => void }
  | { kind: 'offline' }
  | { kind: 'unavailable' }
  // `time` is the countdown ("mm:ss"); `onRetry` appears only when it reaches zero.
  | { kind: 'rate_limited'; time: string; onRetry?: () => void }
  | {
      kind: 'start';
      athleteName: string;
      sourceName: string;
      hint: NumberHint;
      // What is being typed; held in memory only and shown as dots.
      number: string;
      numberInvalid: boolean;
      busy: boolean;
      message?: string;
      onChangeNumber: (text: string) => void;
      onSearchStored: () => void;
      onSaveAndSearch: () => void;
      onSearchByName: () => void;
    }
  | {
      kind: 'candidates';
      athleteName: string;
      sourceName: string;
      candidates: SearchCandidate[];
      confirmingId: string | null;
      onConfirm: (candidateId: string) => void;
      onNone: () => void;
      // Only when no source says the pool length: the guardian picks it, and cannot confirm before. `value` is null until then.
      course?: { value: PoolCode | null; onChange: (pool: PoolCode) => void };
    }
  | ({ kind: 'tournament_pick' } & TournamentPickerProps)
  // The tournament picked from the list has no published file yet.
  | { kind: 'tournament_no_file'; onChange: () => void }
  | ({ kind: 'tournament_start'; athleteName: string } & TournamentFormProps)
  // «¿No está en la lista?»: the tournaments of the live source, with the address field below them.
  | ({ kind: 'tournament_live'; live: LiveTournamentPickerProps } & Omit<TournamentFormProps, 'chosen'>)
  | { kind: 'tournament_done'; athleteName: string; imported: number; onDone: () => void }
  | { kind: 'tournament_empty'; athleteName: string; onRetry: () => void }
  // The confirmation is already saved; only the import of the offered results failed.
  | { kind: 'tournament_import_failed'; onRetry: () => void }
  | { kind: 'empty'; athleteName: string; sourceName: string; onRetry: () => void }
  | { kind: 'confirmed'; athleteName: string; sourceName: string; onDone: () => void };

export type ConfirmPersonScreenProps = { view: ConfirmPersonView; onBack: () => void };

const affiliationLine = ({ club, league }: SearchCandidate['affiliations'][number]) =>
  club && league ? t('results_import.candidates.club_and_league', { club, league }) : (club ?? league);

// Presentational: no network, database or repository; the container supplies everything and handles the events.
export function ConfirmPersonScreen({ view, onBack }: ConfirmPersonScreenProps) {
  const { colors, space, typography } = useTheme();
  const padded = { paddingHorizontal: space[4], paddingVertical: space[4], gap: space[3] };
  const frame = (title: string, children: React.ReactNode) => (
    <View style={{ alignSelf: 'stretch', flex: 1 }}>
      <ColorHeader color="sky" title={title} onBack={onBack} />
      <ScrollView contentContainerStyle={padded}>{children}</ScrollView>
    </View>
  );
  const state = (title: string, node: React.ReactNode) => frame(title, node);
  const tournamentForm = (form: TournamentFormProps) => (
    <>
      {form.message && <Banner variant="warn" icon="error">{form.message}</Banner>}
      {form.chosen ? (
        <View style={{ backgroundColor: colors['surface-1'], padding: space[3], gap: space[1], borderWidth: 1, borderColor: colors['border-strong'] }}>
          <Text style={[typography.caption, { color: colors['ink-muted'] }]}>{t('results_import.tournament.pick.chosen_label')}</Text>
          <Text style={[typography['body-strong'], { color: colors.ink }]}>{form.chosen.name}</Text>
          <Text style={[typography.body, { color: colors['ink-muted'] }]}>{form.chosen.date}</Text>
          <Button variant="ghost" label={t('results_import.tournament.pick.change')} onPress={form.chosen.onChange} />
        </View>
      ) : (
        <TextField
          label={t('results_import.tournament.url_label')}
          help={t('results_import.tournament.url_help')}
          value={form.url}
          onChangeText={form.onChangeUrl}
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={500}
        />
      )}
      {!form.hint.present && (
        <TextField
          label={t('results_import.tournament.number_label')}
          help={t('results_import.start.number_help')}
          error={form.numberInvalid ? t('results_import.start.number_invalid') : undefined}
          value={form.number}
          onChangeText={form.onChangeNumber}
          secureTextEntry
          autoCapitalize="characters"
          autoCorrect={false}
          maxLength={40}
        />
      )}
      <Button
        label={t('results_import.tournament.search')}
        loading={form.busy}
        loadingLabel={t('results_import.tournament.searching')}
        onPress={form.onSearch}
      />
    </>
  );

  switch (view.kind) {
    case 'loading':
      return frame(t('results_import.start.title'), <StateView kind="loading" />);
    case 'loading_error':
      return state(
        t('results_import.start.title'),
        <StateView
          kind="error"
          title={t('results_import.loading_error.title')}
          message={t('results_import.loading_error.message')}
          action={{ label: t('results_import.loading_error.action'), onPress: view.onRetry }}
        />,
      );
    case 'unauthorized':
      return state(
        t('results_import.start.title'),
        <StateView
          kind="denied"
          title={t('results_import.unauthorized.title')}
          message={t('results_import.unauthorized.message', { name: view.athleteName })}
          action={{ label: t('results_import.unauthorized.action'), onPress: view.onGoToAuthorizations }}
        />,
      );
    case 'offline':
      return state(
        t('results_import.start.title'),
        <StateView
          kind="offline"
          title={t('results_import.offline.title')}
          message={t('results_import.offline.message')}
        />,
      );
    case 'unavailable':
      return state(
        t('results_import.start.title'),
        <StateView
          kind="error"
          title={t('results_import.unavailable.title')}
          message={t('results_import.unavailable.message')}
        />,
      );
    case 'rate_limited':
      return state(
        t('results_import.start.title'),
        <StateView
          kind="empty"
          icon="timer"
          title={t('results_import.rate_limited.title')}
          message={view.onRetry ? t('results_import.rate_limited.ready') : t('results_import.rate_limited.message', { time: view.time })}
          action={view.onRetry ? { label: t('results_import.rate_limited.action'), onPress: view.onRetry } : undefined}
        />,
      );
    case 'empty':
      return state(
        t('results_import.candidates.title'),
        <StateView
          kind="empty"
          title={t('results_import.empty.title')}
          message={t('results_import.empty.message', { source: view.sourceName, name: view.athleteName })}
          action={{ label: t('results_import.empty.action'), onPress: view.onRetry }}
        />,
      );
    case 'tournament_empty':
      return state(
        t('results_import.tournament.title'),
        <StateView
          kind="empty"
          title={t('results_import.empty.title')}
          message={t('results_import.tournament.empty.message', { name: view.athleteName })}
          action={{ label: t('results_import.empty.action'), onPress: view.onRetry }}
        />,
      );
    case 'tournament_pick':
      return frame(t('results_import.tournament.title'), <TournamentPicker {...view} />);
    case 'tournament_no_file':
      return state(
        t('results_import.tournament.title'),
        <StateView
          kind="empty"
          title={t('results_import.tournament.pick.no_file.title')}
          message={t('results_import.tournament.pick.no_file.message')}
          action={{ label: t('results_import.tournament.pick.change'), onPress: view.onChange }}
        />,
      );
    case 'tournament_import_failed':
      return state(
        t('results_import.tournament.title'),
        <StateView
          kind="error"
          title={t('results_import.tournament.import_failed.title')}
          message={t('results_import.tournament.import_failed.message')}
          action={{ label: t('results_import.tournament.import_failed.action'), onPress: view.onRetry }}
        />,
      );
    case 'confirmed':
      return state(
        t('results_import.start.title'),
        <StateView
          kind="empty"
          icon="check_circle"
          title={t('results_import.confirmed.title')}
          message={t('results_import.confirmed.message', { source: view.sourceName, name: view.athleteName })}
          action={{ label: t('results_import.confirmed.action'), onPress: view.onDone }}
        />,
      );
    case 'candidates':
      return frame(
        t('results_import.candidates.title'),
        <>
          <Text style={[typography.body, { color: colors.ink }]}>
            {t('results_import.candidates.intro', { source: view.sourceName, name: view.athleteName })}
          </Text>
          <Banner variant="info" icon="info">
            {t('results_import.candidates.affiliation_note')}
          </Banner>
          {view.candidates.map((candidate) => (
            <View
              key={candidate.id}
              style={{ backgroundColor: colors['surface-1'], padding: space[3], gap: space[2], borderWidth: 1, borderColor: colors['border-strong'] }}
            >
              <Text style={[typography['body-strong'], { color: colors.ink }]}>{candidate.name}</Text>
              {candidate.affiliations.length === 0 ? (
                <Text style={[typography.body, { color: colors['ink-muted'] }]}>{t('results_import.candidates.no_affiliation')}</Text>
              ) : (
                candidate.affiliations.map((affiliation, index) => (
                  <View key={index}>
                    {affiliationLine(affiliation) && (
                      <Text style={[typography.body, { color: colors.ink }]}>{affiliationLine(affiliation)}</Text>
                    )}
                    {affiliation.years.length > 0 && (
                      <Text style={[typography.body, { color: colors['ink-muted'] }]}>
                        {t('results_import.candidates.years', { years: affiliation.years.join(', ') })}
                      </Text>
                    )}
                  </View>
                ))
              )}
              <Text style={[typography.body, { color: colors['ink-muted'] }]}>
                {t('results_import.candidates.results', { count: candidate.resultCount })}
              </Text>
              {view.course && (
                <View style={{ gap: space[2] }}>
                  <Text style={[typography['body-strong'], { color: colors.ink }]}>{t('results_import.course.label')}</Text>
                  <Text style={[typography.body, { color: colors['ink-muted'] }]}>{t('results_import.course.help')}</Text>
                  <Segmented
                    accessibilityLabel={t('results_import.course.label')}
                    options={[
                      { value: 'SCM', label: t('results_import.course.scm') },
                      { value: 'LCM', label: t('results_import.course.lcm') },
                    ]}
                    // Nothing is selected until the guardian picks: no option has the empty value.
                    value={(view.course.value ?? '') as PoolCode}
                    onChange={view.course.onChange}
                  />
                </View>
              )}
              <Button
                label={t('results_import.candidates.confirm')}
                loading={view.confirmingId === candidate.id}
                loadingLabel={t('results_import.candidates.confirming')}
                disabledReason={view.course && view.course.value === null ? t('results_import.course.required') : undefined}
                onPress={() => view.onConfirm(candidate.id)}
              />
            </View>
          ))}
          <Button variant="ghost" label={t('results_import.candidates.none')} onPress={view.onNone} />
        </>,
      );
    case 'tournament_done':
      return state(
        t('results_import.tournament.title'),
        <StateView
          kind="empty"
          icon="check_circle"
          title={t('results_import.tournament.done.title')}
          message={
            view.imported === 0
              ? t('results_import.tournament.done.message_none', { name: view.athleteName })
              : t('results_import.tournament.done.message', { count: view.imported, name: view.athleteName })
          }
          action={{ label: t('results_import.tournament.done.action'), onPress: view.onDone }}
        />,
      );
    case 'tournament_start':
      return frame(
        t('results_import.tournament.title'),
        <>
          {!view.chosen && <Text style={[typography.body, { color: colors.ink }]}>{t('results_import.tournament.intro', { name: view.athleteName })}</Text>}
          {tournamentForm(view)}
        </>,
      );
    case 'tournament_live':
      return frame(
        t('results_import.tournament.title'),
        <>
          <LiveTournamentPicker {...view.live} />
          {tournamentForm(view)}
        </>,
      );
    case 'start':
      return frame(
        t('results_import.start.title'),
        <>
          <Text style={[typography.body, { color: colors.ink }]}>
            {t('results_import.start.intro', { name: view.athleteName, source: view.sourceName })}
          </Text>
          {view.message && <Banner variant="warn" icon="error">{view.message}</Banner>}
          {view.hint.present ? (
            <>
              <Text style={[typography.body, { color: colors.ink }]}>
                {view.hint.lastThree
                  ? t('results_import.start.number_saved_ending', { ending: view.hint.lastThree })
                  : t('results_import.start.number_saved')}
              </Text>
              <Button
                label={t('results_import.start.search_stored')}
                loading={view.busy}
                loadingLabel={t('results_import.start.searching')}
                onPress={view.onSearchStored}
              />
            </>
          ) : (
            <>
              <TextField
                label={t('results_import.start.number_label')}
                help={t('results_import.start.number_help')}
                error={view.numberInvalid ? t('results_import.start.number_invalid') : undefined}
                value={view.number}
                onChangeText={view.onChangeNumber}
                secureTextEntry
                autoCapitalize="characters"
                autoCorrect={false}
                // Room for the spaces, dots and hyphens that are removed before the 20-character limit.
                maxLength={40}
              />
              <Button
                label={t('results_import.start.save_and_search')}
                loading={view.busy}
                loadingLabel={t('results_import.start.searching')}
                onPress={view.onSaveAndSearch}
              />
              <Button variant="secondary" label={t('results_import.start.by_name')} onPress={view.onSearchByName} />
            </>
          )}
        </>,
      );
  }
}
