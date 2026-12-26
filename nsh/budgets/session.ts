import {
  cleanup,
  computed,
  context,
  effect,
  linkedSignal,
  signal,
  untracked,
  type ViewRef,
} from 'nsh';
import type {
  BudgetAllocationDto,
  BudgetEnvelopeEvaluationDto,
  BudgetOverviewDto,
  CurrencyBudgetPoolDto,
  ProjectBudgetSummaryDto,
  ResolutionFilter,
} from '../../src/api/types';
import { isZeroWire } from '../../src/lib/decimal';
import { ledger, t } from '../store';

export type Envelope = BudgetEnvelopeEvaluationDto;
export type Snapshot = BudgetOverviewDto;
export type Pool = CurrencyBudgetPoolDto;
export type Project = ProjectBudgetSummaryDto;
export type PaymentFilter = Pick<ResolutionFilter, 'envelopeId' | 'transactionId' | 'status'>;

export type BudgetDialog =
  | { kind: 'project'; project?: Project }
  | { kind: 'close'; project: Project }
  | {
      kind: 'envelope';
      initial?: Envelope;
      preset?: Partial<Pick<Envelope, 'currency' | 'name' | 'categories' | 'matchAllOutflows'>>;
    }
  | {
      kind: 'allocation';
      initial?: BudgetAllocationDto;
      to?: number;
      currency: string;
      amount?: string;
    }
  | { kind: 'settings' }
  | { kind: 'accounts' }
  | { kind: 'payment'; id: number }
  | { kind: 'confirm'; title: string; message: string; submit: () => Promise<boolean> };

export const locked = () =>
  ledger.isMutationsLocked || ledger.budgetSnapshotStale || ledger.budgetLoading || ledger.busy;

export type Pane = 'envelopes' | 'cash' | 'history' | 'payments';
let lastProjectRequest = 0;

export interface Group {
  project: Project | null;
  name: string | null;
  section: number;
  rows: Envelope[];
  catchAll?: string;
}

function registerGroups(
  snap: Snapshot,
  currency: string | null,
  archived: boolean,
  search: string,
) {
  const buckets = new Map<string | null, Envelope[]>();
  for (const env of snap.envelopes) {
    if ((env.archived && !archived) || (currency && currency !== env.currency)) continue;
    if (!buckets.has(env.project)) buckets.set(env.project, []);
    buckets.get(env.project)!.push(env);
  }
  const result: Group[] = [];
  for (const project of [null, ...snap.projects]) {
    const name = project?.name ?? null;
    const matches = (name ?? t('General')).toLowerCase().includes(search);
    const all = buckets.get(name) ?? [];
    const rows = all.filter(
      (env) =>
        matches ||
        [env.name, env.currency, ...env.categories].join(' ').toLowerCase().includes(search),
    );
    if (!rows.length && (!matches || currency)) continue;
    const catchAll = snap.pools.find(
      (p) =>
        (!currency || p.currency === currency) &&
        p.unbudgetedItems.some((item) => item.project === name) &&
        !all.some((env) => !env.archived && env.matchAllOutflows && env.currency === p.currency),
    )?.currency;
    const closed = project && project.status !== 'active';
    const outside =
      project &&
      ((project.startDate && project.startDate > snap.asOfDate) ||
        (snap.budgetStartDate &&
          (snap.budgetStartDate > snap.asOfDate ||
            (project.endDate && project.endDate < snap.budgetStartDate))));
    result.push({ project, name, rows, catchAll, section: closed ? 2 : outside ? 1 : 0 });
  }
  return result.sort((a, b) => a.section - b.section);
}

export function createSession() {
  const pane = signal<Pane>('envelopes');
  const dialog = signal<BudgetDialog | null>(null);
  const opened = () => ledger.openBudgetEnvelope;
  const payments = signal<PaymentFilter>({});
  const historyEnvelope = signal<number | undefined>();
  const query = signal('');
  const archived = signal(false);
  const groups = computed(() =>
    ledger.budgetOverview
      ? registerGroups(
          ledger.budgetOverview,
          ledger.selectedBudgetCurrency,
          archived(),
          query().trim().toLowerCase(),
        )
      : [],
  );
  type Folds = Map<string | null, { section: number; hidden: boolean }>;
  const overrides = signal<Folds>(new Map());
  const matches = linkedSignal<Folds>(() => {
    void query();
    return new Map();
  });
  function folded(group: Group) {
    const searching = !!query().trim();
    const setting = (searching ? matches : overrides)().get(group.name);
    return setting?.section === group.section ? setting.hidden : !searching && group.section !== 0;
  }
  function setFolded(items: Group[], hidden: boolean) {
    const state = query().trim() ? matches : overrides;
    const next = new Map(state());
    for (const { name, section } of items) next.set(name, { section, hidden });
    state.set(next);
  }
  const visible = computed(() => groups().flatMap((g) => (folded(g) ? [] : g.rows)));
  const refs = new Map<number, ViewRef>();
  const focused = signal<number | null>(null);
  let returning: number | null = null;
  function focusRow(id: number) {
    const row = refs.get(id);
    row?.focus();
    row?.reveal({ vertical: 'nearest', animated: false });
  }
  function registerRow(id: number, node: ViewRef) {
    refs.set(id, node);
    if (returning === id) {
      returning = null;
      focusRow(id);
    }
  }
  function unregisterRow(id: number) {
    refs.delete(id);
    if (focused() === id) focused.set(null);
  }
  const currency = () =>
    ledger.selectedBudgetCurrency ??
    ledger.budgetOverview?.pools[0]?.currency ??
    ledger.summary?.displayCurrency ??
    'CNY';

  function show(view: Pane) {
    returning = view === 'envelopes' && visible().some((e) => e.id === opened()) ? opened() : null;
    pane.set(view);
    ledger.openBudgetEnvelope = null;
    historyEnvelope.set(undefined);
    payments.set({});
  }
  function review(filter: PaymentFilter = {}) {
    show('payments');
    payments.set(filter);
  }
  function history(env?: Envelope) {
    show('history');
    historyEnvelope.set(env?.id);
  }
  function details(env: Envelope) {
    ledger.selectedBudgetProject = env.project;
    ledger.openBudgetEnvelope = env.id;
    pane.set('envelopes');
  }
  function reveal(project: string | null, code?: string) {
    show('envelopes');
    ledger.selectedBudgetProject = project;
    if (ledger.selectedBudgetCurrency !== code) ledger.selectedBudgetCurrency = null;
    query.set('');
    setFolded(
      groups().filter((g) => g.name === project),
      false,
    );
  }
  function allocate(env?: Envelope, code?: string) {
    dialog.set({
      kind: 'allocation',
      currency: code ?? env?.currency ?? currency(),
      to: env?.id,
      amount: env && !isZeroWire(env.underfunded) ? env.underfunded : '',
    });
  }

  effect(() => {
    const id = opened();
    const request = ledger.budgetProjectModalSignal;
    const loaded = !!ledger.budgetOverview;
    untracked(() => {
      if (id != null) pane.set('envelopes');
      if (loaded && request !== lastProjectRequest) {
        lastProjectRequest = request;
        dialog.set({ kind: 'project' });
      }
    });
  });
  effect(() => {
    const active = !!dialog();
    untracked(() => {
      ledger.budgetModalOpen = active;
    });
  });
  cleanup(() => {
    ledger.openBudgetEnvelope = null;
    ledger.budgetModalOpen = false;
  });

  return {
    pane,
    dialog,
    opened,
    payments,
    historyEnvelope,
    query,
    archived,
    folded,
    currency,
    groups,
    visible,
    setFolded,
    focused,
    focusRow,
    registerRow,
    unregisterRow,
    show,
    review,
    history,
    details,
    reveal,
    allocate,
    dismiss: () => dialog.set(null),
  };
}

export const Session = context<ReturnType<typeof createSession> | undefined>(undefined);
export function budget() {
  const session = Session();
  if (!session) throw Error('Budget controls require an active budget session.');
  return session;
}
