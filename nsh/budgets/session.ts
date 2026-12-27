import { computed, context, linkedSignal, signal, type ViewRef } from 'nsh';
import type {
  BudgetAllocationDto,
  BudgetEnvelopeEvaluationDto,
  BudgetOverviewDto,
  CurrencyBudgetPoolDto,
  ProjectBudgetSummaryDto,
  ResolutionFilter,
} from '../api/types';
import { isZeroWire } from '../lib/decimal';
import { ledger, t } from '../store';

export type Envelope = BudgetEnvelopeEvaluationDto;
export type Snapshot = BudgetOverviewDto;
export type Pool = CurrencyBudgetPoolDto;
export type Project = ProjectBudgetSummaryDto;
export type PaymentFilter = Pick<ResolutionFilter, 'envelopeId' | 'transactionId' | 'status'>;

// Keep the overview that supplied the fields, even while the page refreshes.
export interface BudgetSource {
  readonly workspaceEpoch: number;
  readonly sourceVersion: number;
  readonly snapshot: Snapshot;
}

export type OpenBudgetDialog = BudgetDialog & { source: BudgetSource };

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

export interface Group {
  project: Project | null;
  name: string | null;
  section: number;
  rows: Envelope[];
  catchAll?: string;
}

function registerGroups(snap: Snapshot, currency: string | null, archived: boolean) {
  const buckets = new Map<string | null, Envelope[]>();
  const covered = new Map<string | null, Set<string>>();
  for (const env of snap.envelopes) {
    if ((env.archived && !archived) || (currency && currency !== env.currency)) continue;
    const rows = buckets.get(env.project);
    if (rows) rows.push(env);
    else buckets.set(env.project, [env]);
    if (!env.archived && env.matchAllOutflows) {
      const codes = covered.get(env.project);
      if (codes) codes.add(env.currency);
      else covered.set(env.project, new Set([env.currency]));
    }
  }
  // Keep the first eligible pool in snapshot order, independent of search.
  const missing = new Map<string | null, string>();
  for (const pool of snap.pools) {
    if (currency && pool.currency !== currency) continue;
    for (const { project } of pool.unbudgetedItems) {
      if (!missing.has(project) && !covered.get(project)?.has(pool.currency))
        missing.set(project, pool.currency);
    }
  }
  const result: Group[] = [];
  for (const project of [null, ...snap.projects]) {
    const name = project?.name ?? null;
    const rows = buckets.get(name) ?? [];
    if (currency && !rows.length) continue;
    const catchAll = missing.get(name);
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
  const selectedPane = signal<Pane>('envelopes');
  const dialog = ledger.budgetDialog;
  const open = (input: BudgetDialog, source?: BudgetSource) =>
    ledger.budgets.openDialog(input, source);
  const opened = () => ledger.openBudgetEnvelope;
  const payments = signal<PaymentFilter>({});
  const historyEnvelope = signal<number | undefined>();
  const query = signal('');
  const archived = signal(false);
  const allGroups = computed(() =>
    ledger.budgetOverview
      ? registerGroups(ledger.budgetOverview, ledger.selectedBudgetCurrency, archived())
      : [],
  );
  const keywords = new WeakMap<Envelope, string>();
  const groups = computed(() => {
    const search = query().trim().toLowerCase();
    if (!search) return allGroups();
    const result: Group[] = [];
    for (const group of allGroups()) {
      if ((group.name ?? t('General')).toLowerCase().includes(search)) {
        result.push(group);
        continue;
      }
      const rows = group.rows.filter((env) => {
        let text = keywords.get(env);
        if (text === undefined) {
          text = [env.name, env.currency, ...env.categories].join(' ').toLowerCase();
          keywords.set(env, text);
        }
        return text.includes(search);
      });
      if (rows.length) result.push({ ...group, rows });
    }
    return result;
  });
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
    selectedPane.set(view);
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
    selectedPane.set('envelopes');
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
    open({
      kind: 'allocation',
      currency: code ?? env?.currency ?? currency(),
      to: env?.id,
      amount: env && !isZeroWire(env.underfunded) ? env.underfunded : '',
    });
  }

  return {
    pane: () => (opened() == null ? selectedPane() : 'envelopes'),
    dialog,
    open,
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
