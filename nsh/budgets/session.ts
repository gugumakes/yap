import { batch, computed, context, signal, untracked } from 'nsh';
import { createNavStack } from 'nsh/base';
import type { LedgerApi } from '../api/nativeClient';
import type {
  AutocompleteCatalogDto,
  BudgetEnvelopeEvaluationDto,
  BudgetOverviewDto,
  BudgetPeriodScope,
  CurrencyBudgetPoolDto,
  EntityId,
  IsoDate,
  OverviewDto,
  ProjectBudgetSummaryDto,
  ResolutionFilter,
  WorkspaceSummaryDto,
} from '../api/types';
import { blocked } from '../controls';
import { todayIso } from '../lib/date';
import { isZeroWire } from '../lib/decimal';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import type { ActiveModal, AppPage, LedgerStore } from '../ledgerStore';
import { LoadingFrame } from '../runtime';
import { ledger, t } from '../store';
import {
  createBudgetOperations,
  type BudgetOperationsApi,
  type BudgetOperationsHost,
} from './operations';
import type { BudgetDialog, BudgetSource, OpenBudgetDialog } from './types';

export type Envelope = BudgetEnvelopeEvaluationDto;
export type Snapshot = BudgetOverviewDto;
export type Pool = CurrencyBudgetPoolDto;
export type Project = ProjectBudgetSummaryDto;
export type PaymentFilter = Pick<ResolutionFilter, 'envelopeId' | 'transactionId'> & {
  status?: 'all' | 'pending' | 'settled' | 'needsValue' | 'needsReview' | 'needsSplit';
};

export type { BudgetDialog, OpenBudgetDialog, BudgetSource } from './types';

type BudgetReadApi = Pick<
  LedgerApi,
  | 'getBudgetOverview'
  | 'getBudgetAllocations'
  | 'getBudgetResolutionItems'
  | 'getBudgetCashActivity'
  | 'getBudgetCashFlow'
  | 'readEnvelopeDetail'
  | 'readPaymentBalance'
  | 'previewBudgetImpact'
  | 'readFxHistory'
  | 'queryRegister'
>;

type BudgetCatalog = Pick<AutocompleteCatalogDto, 'accounts' | 'projects' | 'currencies'>;
type BudgetFxOverview = Pick<OverviewDto, 'asOfDate' | 'displayCurrency' | 'fxQuotes'>;

export interface BudgetHost extends BudgetOperationsHost {
  readonly api: BudgetOperationsApi & BudgetReadApi;
  readonly activePage: AppPage;
  readonly snapshotVersion: number;
  readonly switchingWorkspace: boolean;
  readonly activeModal: Pick<ActiveModal, 'kind'>;
  readonly summary: Pick<
    WorkspaceSummaryDto,
    'snapshotVersion' | 'displayCurrency' | 'hasBudgetResolutions'
  > | null;
  readonly catalog: BudgetCatalog;
  readonly overview: BudgetFxOverview | null;
  readonly errMsg: LedgerStore['errMsg'];
  readonly readAccountTree: LedgerStore['readAccountTree'];
  readonly bindBudgetPage: LedgerStore['bindBudgetPage'];
  readonly pushRoute: LedgerStore['pushRoute'];
  readonly goBack: LedgerStore['goBack'];
  readonly setPageModal: LedgerStore['setPageModal'];
}

interface BudgetRegisterBridge {
  focusRow(id: number): void;
  reveal(project: string | null): void;
  visible(): Envelope[];
}

export type BudgetIntent =
  | 'project'
  | { envelope: Pick<Envelope, 'id' | 'project' | 'currency'>; asOfDate: IsoDate };

export type Pane = 'envelopes' | 'cash' | 'history' | 'payments';

class BudgetOptions {
  project: string | null = null;
  currency: string | null = null;
  search = '';
  archived = false;
  payments: PaymentFilter = {};
  historyEnvelope?: EntityId;
  cashCurrency: string | null = null;
  horizon = 90;
  chartDays = 0;
  historyScope = 'general';
  historyCurrency = '';
  period: { date: IsoDate; scope: BudgetPeriodScope } | null = null;
}

export interface BudgetLocation {
  options: BudgetOptions;
  route: Pane | EntityId;
  date: IsoDate;
}

export function createSession(host: BudgetHost = ledger) {
  const workspaceEpoch = host.workspaceEpoch;
  const modalOwner = {};
  let disposed = false;
  const active = () =>
    !disposed && host.workspaceEpoch === workspaceEpoch && host.activePage === 'budgets';

  const overview = signal<Snapshot | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const asOfDate = signal<IsoDate>(todayIso());
  const options = signal(new BudgetOptions());
  function option<K extends keyof BudgetOptions>(key: K) {
    const value = computed(() => options()[key]);
    const set = (next: BudgetOptions[K]) =>
      options.set({ ...options(), ...(key === 'currency' && { cashCurrency: null }), [key]: next });
    return {
      value,
      set,
      onChange(next: BudgetOptions[K]) {
        if (value() === next) return;
        host.pushRoute();
        set(next);
      },
    };
  }
  const selectedProject = option('project');
  const selectedCurrency = option('currency');
  const loadedRevision = signal(host.refreshSeq);

  const deps = {
    get api(): BudgetReadApi {
      return host.api;
    },
    get catalog() {
      return host.catalog;
    },
    get overview() {
      return host.overview;
    },
    get hasBudgetResolutions() {
      return Boolean(host.summary?.hasBudgetResolutions);
    },
    readAccountTree: host.readAccountTree.bind(host),
  };

  // Keep the register under the detail pane so native Back can restore row focus.
  const stack = createNavStack<Pane | EntityId>(['envelopes']);
  const route = () => stack.routes().at(-1)!;
  const opened = () => {
    const top = route();
    return typeof top === 'number' ? top : null;
  };
  const pane = (): Pane => {
    const top = route();
    return typeof top === 'number' ? 'envelopes' : top;
  };
  function setRoute(next: Pane | EntityId) {
    if (route() === next) return;
    if (next === 'envelopes') stack.popToRoot();
    else if (route() === 'envelopes') stack.push(next);
    else stack.replace(next);
  }

  const dialog = signal<OpenBudgetDialog | null>(null);
  const setDialog = (next: OpenBudgetDialog | null) => {
    dialog.set(next);
    host.setPageModal(
      modalOwner,
      next !== null && !disposed && host.workspaceEpoch === workspaceEpoch,
    );
  };

  const frame = new LoadingFrame();

  let pending: { date: IsoDate; version: number; revision: number; promise: Promise<void> } | null =
    null;

  const isStale = computed(() => {
    const snap = overview();
    return (
      !!error() ||
      (!!snap &&
        (snap.asOfDate !== asOfDate() ||
          snap.snapshotVersion < host.snapshotVersion ||
          loadedRevision() !== host.refreshSeq))
    );
  });

  const isLocked = () => host.isMutationsLocked || isStale() || loading() || host.busy;

  function captureSource(snapshot: Snapshot): BudgetSource {
    return {
      snapshot,
      sourceVersion: snapshot.snapshotVersion,
      workspaceEpoch,
    };
  }

  function open(input: BudgetDialog, source?: BudgetSource) {
    const snapshot = overview();
    if (!snapshot) return;
    setDialog({ ...input, source: source ?? captureSource(snapshot) });
  }

  function sourceChanged({ snapshot, sourceVersion, workspaceEpoch: sourceEpoch }: BudgetSource) {
    const current = overview();
    return (
      disposed ||
      host.switchingWorkspace ||
      sourceEpoch !== workspaceEpoch ||
      sourceEpoch !== host.workspaceEpoch ||
      sourceVersion !== host.summary?.snapshotVersion ||
      sourceVersion !== current?.snapshotVersion ||
      snapshot.asOfDate !== asOfDate() ||
      snapshot.asOfDate !== current.asOfDate
    );
  }

  function conflictMessage() {
    return t('The budget changed. Reopen this dialog to review the latest values.');
  }

  const ops = createBudgetOperations({
    host,
    workspaceEpoch,
    isDisposed: () => disposed,
    isActive: active,
    overview,
    asOfDate,
    isStale,
    sourceChanged,
    conflictMessage,
  });

  // Reconcile a deep link or historical selection only against its loaded overview.
  function reconcileEnvelope(snap: Snapshot) {
    const current = opened();
    if (current !== null && !snap.envelopes.some((env) => env.id === current))
      setRoute('envelopes');
  }

  function cancelReads() {
    ops.cancelSettlement();
    pending = null;
    loading.set(false);
  }

  async function activate(intent?: BudgetIntent) {
    if (intent && intent !== 'project') {
      selectedCurrency.set(intent.envelope.currency);
      details(intent.envelope);
      selectDate(intent.asOfDate);
    }
    await ensureOverview();
    if (intent === 'project' && active() && !dialog() && !isStale()) open({ kind: 'project' });
  }

  function ensureOverview() {
    if (
      pending?.date === asOfDate() &&
      pending.version === host.snapshotVersion &&
      pending.revision === host.refreshSeq
    )
      return pending.promise;
    const snap = overview();
    if (!snap || isStale()) return refreshOverview();
    reconcileEnvelope(snap);
    return Promise.resolve();
  }

  function refreshOverview() {
    const date = asOfDate();
    const revision = host.refreshSeq;
    const version = host.snapshotVersion;
    // Only the latest request on the same ledger revision may publish.
    const current = () =>
      pending?.promise === promise &&
      !disposed &&
      workspaceEpoch === host.workspaceEpoch &&
      revision === host.refreshSeq;
    const cancel = frame.schedule(() => {
      if (current()) loading.set(true);
    });
    const promise: Promise<void> = host.api
      .getBudgetOverview({ asOfDate: date })
      .then((snap) => {
        if (!current()) return;
        if (
          snap.asOfDate !== date ||
          (host.snapshotVersion > 0 && snap.snapshotVersion !== host.snapshotVersion) ||
          snap.snapshotVersion < (overview()?.snapshotVersion ?? 0)
        )
          throw Error('STALE_SNAPSHOT Refresh budget');
        batch(() => {
          error.set(null);
          overview.set(snap);
          loadedRevision.set(revision);
          reconcileEnvelope(snap);
          if (!snap.projects.some((p) => p.name === selectedProject.value()))
            selectedProject.set(null);
          if (snap.pools.length && !snap.pools.some((p) => p.currency === selectedCurrency.value()))
            selectedCurrency.set(null);
        });
      })
      .catch((err) => {
        if (current()) error.set(host.errMsg(err));
      })
      .finally(() => {
        cancel();
        if (pending?.promise === promise) {
          pending = null;
          loading.set(false);
        }
      });
    pending = { date, version, revision, promise };
    return promise;
  }

  function selectDate(date: IsoDate, remember = false) {
    const trimmed = date.trim();
    if (!isValidPersistedIsoDate(trimmed) || trimmed === asOfDate()) return;
    if (remember && active()) host.pushRoute();
    cancelReads();
    asOfDate.set(trimmed);
    options.set({ ...options(), period: null });
    if (overview()?.asOfDate === trimmed) error.set(null);
  }

  async function setAsOfDate(date: IsoDate) {
    selectDate(date, true);
    if (host.activePage === 'budgets') await ensureOverview();
  }

  function connect() {
    const unregister = host.bindBudgetPage({
      refresh: refreshOverview,
      activate,
      captureNavigation: () => ({ options: options(), route: route(), date: asOfDate() }),
      closeDetail(previous) {
        if (opened() === null || previous?.route === opened()) return false;
        show('envelopes');
        return true;
      },
      restoreNavigation(target) {
        selectDate(target.date);
        options.set(target.options);
        setRoute(target.route);
      },
    });
    if (host.activePage === 'budgets') void untracked(activate);
    return () => {
      unregister();
      disposed = true;
      host.setPageModal(modalOwner, false);
      frame.cancel();
      cancelReads();
      dialog.set(null);
    };
  }

  const canNavigate = computed(
    () =>
      active() &&
      !blocked() &&
      !host.switchingWorkspace &&
      !dialog() &&
      host.activeModal.kind === 'none',
  );
  const registerView = signal<BudgetRegisterBridge | null>(null);
  function bindRegister(bridge: BudgetRegisterBridge) {
    registerView.set(bridge);
    return () => {
      if (registerView() === bridge) registerView.set(null);
    };
  }
  const visibleEnvelopes = () => registerView()?.visible() ?? [];

  const currency = () =>
    selectedCurrency.value() ??
    overview()?.pools[0]?.currency ??
    host.summary?.displayCurrency ??
    'CNY';

  function show(view: Pane, patch: Partial<BudgetOptions> = {}) {
    const previous = opened();
    if (view !== pane() && active()) host.pushRoute();
    options.set({
      ...options(),
      historyEnvelope: undefined,
      payments: {},
      ...(view === 'history' && {
        historyScope: selectedProject.value() ? 'project:' + selectedProject.value() : 'general',
        historyCurrency: selectedCurrency.value() ?? '',
      }),
      ...patch,
    });
    setRoute(view);
    if (view === 'envelopes' && previous != null && canNavigate())
      registerView()?.focusRow(previous);
  }
  function review(payments: PaymentFilter = {}) {
    show('payments', { payments });
  }
  function history(env?: Envelope) {
    show('history', { historyEnvelope: env?.id });
  }
  function details(env: Pick<Envelope, 'id' | 'project'>) {
    options.set({ ...options(), project: env.project, period: null, chartDays: 0 });
    setRoute(env.id);
  }
  function reveal(project: string | null, code?: string) {
    show('envelopes', {
      project,
      currency: selectedCurrency.value() === code ? code : null,
      search: '',
    });
    registerView()?.reveal(project);
  }
  function newEnvelope(
    project: string | null = null,
    preset?: Extract<BudgetDialog, { kind: 'envelope' }>['preset'],
  ) {
    selectedProject.set(project);
    open({ kind: 'envelope', preset });
  }
  function allocate(env?: Envelope, code?: string, amount?: string) {
    open({
      kind: 'allocation',
      currency: code ?? env?.currency ?? currency(),
      to: env?.id,
      amount: amount ?? (env && !isZeroWire(env.underfunded) ? env.underfunded : ''),
    });
  }

  return {
    deps,
    overview,
    loading,
    error,
    asOfDate,
    setAsOfDate,
    isStale,
    locked: isLocked,
    refreshOverview,
    option,
    selectedProject,
    selectedCurrency,
    stack,
    opened,
    back: () => void host.goBack(),
    captureSource,
    sourceChanged,
    conflictMessage,
    connect,
    bindRegister,
    visibleEnvelopes,
    pane,
    dialog: () => dialog(),
    open,
    canNavigate,
    currency,
    show,
    review,
    history,
    details,
    reveal,
    newEnvelope,
    allocate,
    dismiss: () => setDialog(null),
    ...ops,
  };
}

export type BudgetSession = ReturnType<typeof createSession>;

export const Session = context<BudgetSession | undefined>(undefined);
export function budget() {
  const session = Session();
  if (!session) throw Error('Budget controls require an active budget session.');
  return session;
}
