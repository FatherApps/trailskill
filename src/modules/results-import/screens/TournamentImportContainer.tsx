import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isValidIdentityNumber, normalizeIdentityNumber, type IdentityDocumentRepository } from '../../accounts';
import { t } from '../../../core/i18n';
import type { PoolCode } from '../../../core/sport';
import type { OfficialResultsService } from '../data/officialResults';
import type { ImportSource, ImportSourcesRepository, LiveTournament, OfficialSearchRepository, SearchFailure, TournamentCandidate } from '../data/officialSearch';
import '../i18n';
import { useRetryCountdown } from '../retryCountdown';
import { liveTournamentDates, type LiveTournamentList } from '../components/LiveTournamentPicker';
import { formatTournamentDate } from '../components/tournamentDates';
import { catalogYears, countByDateKey, shiftMonth, yearOfKey, type CalendarMonth } from '../data/tournamentCalendar';
import { groupTournaments, type TournamentCatalogEntry, type TournamentCatalogRepository } from '../data/tournamentCatalog';
import { ConfirmPersonScreen, type ConfirmPersonView, type NumberHint } from './ConfirmPersonScreen';

export type TournamentImportContainerProps = {
  athlete: { id: string; firstName: string };
  // import_official_results in force for this athlete, decided by the route.
  authorized: boolean;
  online: boolean;
  sources: ImportSourcesRepository;
  // The tournaments the device has synced; read offline.
  catalog: TournamentCatalogRepository;
  // Asks the server to refresh the catalog; never awaited by the screen and never rejects its result into the UI.
  refreshCatalog: () => Promise<void>;
  // Changes when a sync finishes (the last synced time): the list is read again, so rows a sync brings show without reopening.
  syncedAt?: number;
  search: OfficialSearchRepository;
  results: Pick<OfficialResultsService, 'importChosen'>;
  identityDocuments: Pick<IdentityDocumentRepository, 'hint'>;
  onGoToAuthorizations: () => void;
  onDone: () => void;
  onBack: () => void;
};

type Loaded = { status: 'loading' } | { status: 'error' } | { status: 'ready'; sources: ImportSource[]; hint: NumberHint };

type Step =
  | { kind: 'start'; message?: string }
  // The server found the person in the tournament: nothing is saved until the guardian confirms.
  | { kind: 'candidate'; organizationId: string; candidate: TournamentCandidate }
  | { kind: 'empty' }
  | { kind: 'no_file' }
  | { kind: 'done'; imported: number }
  // Confirmed, but saving the offered results failed: retrying repeats only the import.
  | { kind: 'import_failed'; offered: string[] }
  | { kind: 'rate_limited'; retryAt: string }
  | { kind: 'unauthorized' }
  | { kind: 'unavailable' }
  | { kind: 'offline' };

const URL_MAX_LENGTH = 500;
// The first year the live source can be asked for.
const LIVE_FIRST_YEAR = 2020;

// The tournament picked from a list and how the server is asked for it: a catalog day, or the address the live source listed.
type Chosen = { name: string; date: string; target: { tournamentKey: string } | { url: string } };

// What the server answered for one year of the live list; a year without an answer is loading.
type LiveAnswer = { status: 'ready'; tournaments: LiveTournament[] } | { status: 'unavailable' } | { status: 'rate_limited'; retryAt: string };

// The address of one tournament of a results platform: the guardian pastes it, the server decides which platform it belongs to.
// "Is this person?" is asked for each tournament, and only after the guardian answers yes are its results imported.
export function TournamentImportContainer({
  athlete,
  authorized,
  online,
  sources,
  catalog,
  refreshCatalog,
  syncedAt,
  search,
  results,
  identityDocuments,
  onGoToAuthorizations,
  onDone,
  onBack,
}: TournamentImportContainerProps) {
  const [answer, setAnswer] = useState<{ key: string; result: Loaded }>();
  const [step, setStep] = useState<Step>({ kind: 'start' });
  const [url, setUrl] = useState('');
  const [number, setNumber] = useState('');
  const [numberInvalid, setNumberInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  // The pool length the guardian picked for the candidate that asks for it; a new candidate starts without one.
  const [course, setCourse] = useState<PoolCode | null>(null);
  const [attempt, setAttempt] = useState(0);
  const countdown = useRetryCountdown(step.kind === 'rate_limited' ? step.retryAt : null);
  const [entries, setEntries] = useState<TournamentCatalogEntry[] | null>(null);
  // Counts the refreshes that finished: each one reads the list again.
  const [refreshes, setRefreshes] = useState(0);
  const [text, setText] = useState('');
  const [year, setYear] = useState<number | null>(null);
  const [dateKey, setDateKey] = useState<string | null>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [shownMonth, setShownMonth] = useState<CalendarMonth>();
  const [chosen, setChosen] = useState<Chosen | null>(null);
  // «¿No está en la lista?» opens only from the picker's link: the live list, with the pasted address below it.
  const [pasting, setPasting] = useState(false);
  const [currentYear] = useState(() => new Date().getFullYear());
  const [liveYear, setLiveYear] = useState(currentYear);
  // Kept by year while the screen is open: the server allows one listing per year a minute.
  const [liveAnswers, setLiveAnswers] = useState<Partial<Record<number, LiveAnswer>>>({});
  // The years asked for and not answered yet: coming back to one does not ask twice.
  const liveAsked = useRef(new Set<number>());
  const liveAnswer = liveAnswers[liveYear];
  const liveCountdown = useRetryCountdown(liveAnswer?.status === 'rate_limited' ? liveAnswer.retryAt : null);
  // The cities the guardian opened by hand; they all start folded.
  const [openCities, setOpenCities] = useState<string[]>([]);
  const filtering = text.trim() !== '' || year !== null || dateKey !== null;
  // Clearing the filters folds the cities again, including the ones opened by hand.
  const [wasFiltering, setWasFiltering] = useState(false);
  if (filtering !== wasFiltering) {
    setWasFiltering(filtering);
    if (!filtering) setOpenCities([]);
  }

  const athleteName = athlete.firstName.trim();
  const requestKey = `${athlete.id}|${attempt}`;
  const loaded = useMemo<Loaded>(() => (answer?.key === requestKey ? answer.result : { status: 'loading' }), [answer, requestKey]);

  useEffect(() => {
    if (!authorized || !online) return;
    let current = true;
    Promise.all([sources.list(), identityDocuments.hint(athlete.id)]).then(
      ([list, hint]) => current && setAnswer({ key: requestKey, result: { status: 'ready', sources: list, hint } }),
      // Not knowing whether a number is saved is a load error, not a form: offering to type a number blindly could replace it.
      () => current && setAnswer({ key: requestKey, result: { status: 'error' } }),
    );
    return () => {
      current = false;
    };
  }, [authorized, online, sources, identityDocuments, athlete.id, requestKey]);

  useEffect(() => {
    let current = true;
    catalog.list().then(
      (list) => current && setEntries(list),
      () => current && setEntries([]),
    );
    return () => {
      current = false;
    };
  }, [catalog, syncedAt, refreshes]);

  // Fire and forget: the list is whatever the device already has, and a slow or failed refresh never blocks it.
  useEffect(() => {
    if (!authorized || !online) return;
    let current = true;
    refreshCatalog().then(
      () => current && setRefreshes((count) => count + 1),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [authorized, online, refreshCatalog]);

  const listingLive = authorized && online && pasting && !chosen && step.kind === 'start' && liveAnswer === undefined;
  useEffect(() => {
    if (!listingLive || liveAsked.current.has(liveYear)) return;
    const asked = liveAsked.current;
    asked.add(liveYear);
    // An answer is kept even if the guardian moved to another year meanwhile: it already spent the server's limit.
    const keep = (next: LiveAnswer) => {
      asked.delete(liveYear);
      setLiveAnswers((now) => ({ ...now, [liveYear]: next }));
    };
    search.liveTournaments(athlete.id, liveYear).then(
      (outcome) => {
        if (outcome.ok) return keep({ status: 'ready', tournaments: outcome.value });
        if (outcome.error.code === 'rate_limited') return keep({ status: 'rate_limited', retryAt: outcome.error.retryAt });
        if (outcome.error.code === 'not_authorized') {
          asked.delete(liveYear);
          return setStep({ kind: 'unauthorized' });
        }
        keep({ status: 'unavailable' });
      },
      () => keep({ status: 'unavailable' }),
    );
  }, [listingLive, liveYear, search, athlete.id]);

  // Forgetting an answer makes the year be asked for again.
  const forgetLive = (year: number) => setLiveAnswers((now) => ({ ...now, [year]: undefined }));

  const fail = useCallback((error: SearchFailure, onUnexpected: Step) => {
    switch (error.code) {
      case 'rate_limited':
        return setStep({ kind: 'rate_limited', retryAt: error.retryAt });
      case 'not_authorized':
        return setStep({ kind: 'unauthorized' });
      case 'no_provider':
        return setStep({ kind: 'start', message: t('results_import.errors.tournament_unknown') });
      case 'identity_number_required':
        return setStep({ kind: 'start', message: t('results_import.errors.number_required') });
      case 'identity_number_conflict':
        return setStep({ kind: 'start', message: t('results_import.errors.number_conflict') });
      case 'birth_date_required':
        return setStep({ kind: 'start', message: t('results_import.errors.birth_date_required', { name: athlete.firstName.trim() }) });
      case 'no_file':
        return setStep({ kind: 'no_file' });
      case 'unavailable':
        return setStep({ kind: 'unavailable' });
      case 'offline':
        return setStep({ kind: 'offline' });
      default:
        return setStep(onUnexpected);
    }
  }, [athlete.firstName]);

  if (!authorized) {
    return <ConfirmPersonScreen view={{ kind: 'unauthorized', athleteName, onGoToAuthorizations }} onBack={onBack} />;
  }

  if (step.kind === 'start' && !chosen && !pasting) {
    if (entries === null) return <ConfirmPersonScreen view={{ kind: 'loading' }} onBack={onBack} />;
    const newest = entries.reduce((latest, entry) => (entry.dateKey > latest ? entry.dateKey : latest), '');
    const month = shownMonth ?? (newest ? { year: yearOfKey(newest), month: Number(newest.slice(4, 6)) } : { year: new Date().getFullYear(), month: new Date().getMonth() + 1 });
    const groups = groupTournaments(entries, { text, year, dateKey });
    const pick: ConfirmPersonView = {
      kind: 'tournament_pick',
      athleteName,
      online,
      text,
      onChangeText: setText,
      years: catalogYears(entries),
      year,
      onChangeYear: (next) => {
        setYear(next);
        // A day of another year would leave the list empty by itself: the chip wins.
        if (dateKey && next !== null && yearOfKey(dateKey) !== next) setDateKey(null);
      },
      calendarOpen,
      onToggleCalendar: () => setCalendarOpen((open) => !open),
      month,
      counts: countByDateKey(entries),
      dateKey,
      onSelectDay: (day) => {
        if (day === dateKey) return setDateKey(null);
        setDateKey(day);
        setYear(yearOfKey(day));
      },
      onClearDay: () => setDateKey(null),
      onPreviousMonth: () => setShownMonth(shiftMonth(month, -1)),
      onNextMonth: () => setShownMonth(shiftMonth(month, 1)),
      groups,
      // With a filter every section that has results is open: the guardian asked to see them.
      openCities: filtering ? groups.map((group) => group.city) : openCities,
      onToggleCity: (city) => setOpenCities((now) => (now.includes(city) ? now.filter((open) => open !== city) : [...now, city])),
      onPick: (entry) => setChosen({ name: entry.name, date: formatTournamentDate(entry.dateKey), target: { tournamentKey: entry.dateKey } }),
      onPasteUrl: () => setPasting(true),
    };
    return <ConfirmPersonScreen view={pick} onBack={onBack} />;
  }
  if (!online) return <ConfirmPersonScreen view={{ kind: 'offline' }} onBack={onBack} />;
  if (loaded.status === 'loading') return <ConfirmPersonScreen view={{ kind: 'loading' }} onBack={onBack} />;
  if (loaded.status === 'error') {
    return <ConfirmPersonScreen view={{ kind: 'loading_error', onRetry: () => setAttempt((n) => n + 1) }} onBack={onBack} />;
  }

  const { hint } = loaded;
  // The name comes from the platform's organization row; the address alone never names it.
  const nameOf = (organizationId: string) => loaded.sources.find((source) => source.organizationId === organizationId)?.name ?? t('results_import.tournament.generic_source');

  // Not a hook: `busy` guards a second press while the first request is out.
  async function guarded(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  }

  async function runSearch() {
    const address = url.trim();
    if (!chosen && (address === '' || address.length > URL_MAX_LENGTH)) return setStep({ kind: 'start', message: t('results_import.errors.tournament_unknown') });
    // The number is sent with the request only when none is saved; the server keeps it once the person is confirmed.
    let identityNumber: string | undefined;
    if (!hint.present) {
      const typed = normalizeIdentityNumber(number);
      if (typed === '') return setStep({ kind: 'start', message: t('results_import.errors.number_required') });
      if (!isValidIdentityNumber(typed)) return setNumberInvalid(true);
      identityNumber = typed;
    }
    // A tournament of the catalog is asked for by its day (`tournamentKey`); a live or pasted one by its address (`url`).
    const target = chosen ? chosen.target : { url: address };
    const outcome = await search.tournament({ athleteId: athlete.id, ...target, ...(identityNumber ? { identityNumber } : {}) });
    // «Aún sin resultados» is the list's message; a pasted address keeps today's generic one.
    if (!outcome.ok) return fail(outcome.error.code === 'no_file' && !chosen ? { code: 'unavailable' } : outcome.error, { kind: 'start', message: t('results_import.errors.unexpected') });
    // Found or not, the typed number is no longer needed on the screen.
    setNumber('');
    const { organizationId, candidate } = outcome.value;
    setCourse(null);
    setStep(candidate ? { kind: 'candidate', organizationId, candidate } : { kind: 'empty' });
  }

  async function confirm(organizationId: string, candidate: TournamentCandidate) {
    setConfirmingId(candidate.id);
    try {
      // The pool length travels only for a candidate that asked for it: the server refuses a confirmation without it.
      const confirmed = await search.confirmTournament({ athleteId: athlete.id, organizationId, candidateId: candidate.id, ...(candidate.courseRequired && course ? { course } : {}) });
      if (!confirmed.ok) {
        if (confirmed.error.code === 'unknown_id') return setStep({ kind: 'start', message: t('results_import.errors.expired') });
        return fail(confirmed.error, { kind: 'candidate', organizationId, candidate });
      }
      // Only now, after "Is this person?" was answered yes, is anything saved: exactly the results the server offered for this person.
      const offered = confirmed.value.map((result) => result.id);
      if (offered.length === 0) return setStep({ kind: 'done', imported: 0 });
      await importOffered(offered);
    } finally {
      setConfirmingId(null);
    }
  }

  async function importOffered(offered: string[]) {
    const imported = await results.importChosen(athlete.id, offered);
    if (!imported.ok) return setStep(imported.error.code === 'not_authorized' ? { kind: 'unauthorized' } : { kind: 'import_failed', offered });
    setStep({ kind: 'done', imported: imported.value.inserted });
  }

  const goToStart = () => setStep({ kind: 'start' });
  const changeTournament = () => {
    setChosen(null);
    setStep({ kind: 'start' });
  };

  const liveList = (): LiveTournamentList => {
    if (!liveAnswer) return { status: 'loading' };
    if (liveAnswer.status !== 'rate_limited') return liveAnswer;
    return { status: 'rate_limited', time: liveCountdown.text, onRetry: liveCountdown.ready ? () => forgetLive(liveYear) : undefined };
  };

  const view = ((): ConfirmPersonView => {
    switch (step.kind) {
      case 'start': {
        const form = {
          hint,
          url,
          number,
          numberInvalid,
          busy,
          message: step.message,
          onChangeUrl: setUrl,
          onChangeNumber: (text: string) => {
            setNumber(text);
            setNumberInvalid(false);
          },
          onSearch: () => void guarded(runSearch),
        };
        if (chosen) return { kind: 'tournament_start', athleteName, ...form, chosen: { name: chosen.name, date: chosen.date, onChange: changeTournament } };
        return {
          kind: 'tournament_live',
          ...form,
          live: {
            athleteName,
            years: Array.from({ length: currentYear - LIVE_FIRST_YEAR + 1 }, (_, index) => currentYear - index),
            year: liveYear,
            onChangeYear: (next) => {
              // A year that failed is asked for again when chosen; a listed or limited one is not.
              if (liveAnswers[next]?.status === 'unavailable') forgetLive(next);
              setLiveYear(next);
            },
            list: liveList(),
            onPick: (tournament) => {
              // A search that is out answers for what it asked: the chosen tournament must not change under it.
              if (busy) return;
              setChosen({ name: tournament.name, date: liveTournamentDates(tournament), target: { url: tournament.sourceUrl } });
              setStep({ kind: 'start' });
            },
          },
        };
      }
      case 'candidate':
        return {
          kind: 'candidates',
          athleteName,
          sourceName: nameOf(step.organizationId),
          // Only the name and the club of the person found in this tournament: no birth date reaches the device.
          candidates: [
            {
              id: step.candidate.id,
              name: step.candidate.name,
              affiliations: [{ club: step.candidate.club, league: null, years: [] }],
              resultCount: step.candidate.resultCount,
            },
          ],
          confirmingId,
          onNone: goToStart,
          course: step.candidate.courseRequired ? { value: course, onChange: setCourse } : undefined,
          // Never without the pick: the button already says so, and this keeps a second press from reaching the server.
          onConfirm: () => {
            if (step.candidate.courseRequired && course === null) return;
            void guarded(() => confirm(step.organizationId, step.candidate));
          },
        };
      case 'empty':
        return { kind: 'tournament_empty', athleteName, onRetry: goToStart };
      case 'no_file':
        return { kind: 'tournament_no_file', onChange: changeTournament };
      case 'done':
        return { kind: 'tournament_done', athleteName, imported: step.imported, onDone };
      case 'import_failed':
        return { kind: 'tournament_import_failed', onRetry: () => void guarded(() => importOffered(step.offered)) };
      case 'rate_limited':
        return { kind: 'rate_limited', time: countdown.text, onRetry: countdown.ready ? goToStart : undefined };
      case 'unauthorized':
        return { kind: 'unauthorized', athleteName, onGoToAuthorizations };
      case 'unavailable':
        return { kind: 'unavailable' };
      case 'offline':
        return { kind: 'offline' };
    }
  })();

  return <ConfirmPersonScreen view={view} onBack={onBack} />;
}
