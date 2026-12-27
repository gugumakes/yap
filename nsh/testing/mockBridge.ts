import type {
  NativeRegisterModule,
  RegisterFilterInput,
  RegisterPageResponse as TypedPage,
} from '../api/bridge';
import { isValidIsoDate } from '../lib/date';
import { clampFilterToMonth } from '../features/register/registerLayout';
import {
  createNativeLedgerClient,
  type TypedNativeModules,
  type NativeClientOptions,
} from '../api/nativeClient';
import type {
  BudgetEnvelopeInput,
  BudgetAllocationInput,
  WorkspaceHealth,
  WorkspaceAppEvent,
  TransactionInput,
  PostingInput,
  WorkspaceSummary,
  WorkspaceSwitchOutcome,
} from '../api/bridge';
import { clientFixture } from './nativeClientFixture';
import { EMPTY_REGISTER_FILTER } from '../api/types';
import type {
  OverviewDto,
  CashflowAnalyticsDto,
  PostingDto,
  CreateTransactionsBatchInput,
  UpsertTransactionInput,
  RegisterPageRequest,
  RegisterPageResponse,
  RegisterCurrencyStatsDto,
  RegisterFilter,
  RegisterRowDto,
  LedgerStoreApi,
  WorkspaceSummaryDto,
  WorkspaceHealthDto,
  BudgetPreview,
  BudgetOverviewDto,
  BudgetEnvelopeEvaluationDto,
  ResolutionStatus,
} from '../api/types';
import {
  absExact,
  addExact,
  compareExact,
  divRoundHalfToEven,
  formatExactDecimal,
  isNegativeExact,
  negExact,
  isValidCurrencyCode,
  isPositiveExact,
  isWithinI128,
  MAX_SCALE,
  parseExactDecimal,
  parsePostingAmount,
  pow10,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../lib/decimal';
import { accountRootType, applyAccountSign } from '../lib/ledger/account';
import { addBalanceMap, formatCurrencyMap } from '../lib/ledger/currency';
import {
  getBusinessPostings,
  resolvePostingActionLink,
  buildSourceTxWithLink,
} from '../lib/ledger/links';
import { DemoLedgerBackend } from './mockBackend';
import { mockCashFlow, mockCashActivity } from './mockCash';

export function mockSavingsRate(net: string | null, income: string | null) {
  const value = net !== null ? parseExactDecimal(net) : null;
  const base = income !== null ? parseExactDecimal(income) : null;
  if (!value || !base || base.mantissa <= 0n) return null;
  // A tenth of a percent is one thousandth of the unscaled ratio.
  const mantissa = divRoundHalfToEven(
    value.mantissa * pow10(base.scale + 3),
    base.mantissa * pow10(value.scale),
  );
  return formatExactDecimal({ mantissa, scale: 1 });
}

function monthRate<
  T extends OverviewDto['monthlySeries'][number] | CashflowAnalyticsDto['monthlySeries'][number],
>(point: T) {
  const savingsRatePctExact = mockSavingsRate(point.netSavings.amount, point.income.amount);
  return { ...point, savingsRatePctExact };
}
function dashboardRates(data: OverviewDto) {
  return {
    ...data,
    savingsRatePctExact: mockSavingsRate(data.monthlyNetSavings.amount, data.monthlyIncome.amount),
    monthlySeries: data.monthlySeries.map(monthRate),
  };
}
function cashflowRates(data: CashflowAnalyticsDto) {
  const savingsRatePctExact = mockSavingsRate(data.netSavings.amount, data.totalIncome.amount);
  const numeric = (rate: string | null) => (rate == null ? null : Number(rate));
  return {
    ...data,
    savingsRatePctExact,
    savingsRatePct: numeric(savingsRatePctExact),
    monthlySeries: data.monthlySeries.map((point) => {
      const month = monthRate(point);
      return { ...month, savingsRatePct: numeric(month.savingsRatePctExact) };
    }),
  };
}

// Mirror Rust's original posting offsets. The demo backend already applied
// transaction-level predicates and computed chronological running balances.
function matchRow(row: RegisterRowDto, filter: RegisterFilter) {
  const tx = row.transaction;
  if (!tx) return;
  const link = filter.link?.trim().replace(/^\^+/, '');
  const prefix = filter.accountPrefix;
  const changes = new Map<string, ExactDecimal>();
  const indices: number[] = [];
  tx.postings.forEach((posting, index) => {
    if (prefix && posting.account !== prefix && !posting.account.startsWith(prefix + ':')) return;
    if (filter.payee && posting.payee !== filter.payee) return;
    if (link && !posting.links?.includes(link)) return;
    if (
      filter.tag &&
      filter.tagScope !== 'transaction' &&
      !posting.tags.includes(filter.tag) &&
      !(filter.tagScope === 'effective' && tx.tags.includes(filter.tag))
    )
      return;
    indices.push(index);
    addBalanceMap(changes, posting.currency, parsePostingAmount(posting.amount)!.sum);
  });
  row.matchedPostingIndices = indices;
  row.matchedNet = formatCurrencyMap(changes, { padDisplayDecimals: false });
}

function average(net: ExactDecimal, months: number) {
  if (!months) return '0';
  for (let scale = MAX_SCALE; scale >= net.scale; scale--) {
    let mantissa = divRoundHalfToEven(net.mantissa * pow10(scale - net.scale), BigInt(months));
    if (isWithinI128(mantissa)) {
      while (scale > 0 && mantissa % 10n === 0n) {
        mantissa /= 10n;
        scale--;
      }
      return formatExactDecimal({ mantissa, scale });
    }
  }
  throw Error('monthly average overflow');
}

function currencyTotals() {
  return {
    postingCount: 0,
    net: ZERO_DECIMAL,
    inflow: ZERO_DECIMAL,
    outflow: ZERO_DECIMAL,
    months: new Map<string, ExactDecimal>(),
    days: new Map<string, RegisterCurrencyStatsDto['eod'][number]>(),
    payees: new Map<string, { amount: ExactDecimal; count: number }>(),
  };
}

function exactKeys(object: object, keys: string[]) {
  if (!object || typeof object !== 'object' || Array.isArray(object))
    throw Error('expected an object');
  for (const key of Object.keys(object))
    if (!keys.includes(key)) throw Error('unknown field ' + key);
}

function unsigned(n: number) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw Error('expected u32');
}

function entityId(n: number) {
  if (!Number.isSafeInteger(n) || n < 1) throw Error('expected positive safe integer');
}

function checkedFilter(filter: RegisterFilterInput, direction: string): RegisterFilter {
  const normalized: RegisterFilter = {
    dateFrom: filter.dateFrom ?? null,
    dateTo: filter.dateTo ?? null,
    accountPrefix: filter.accountPrefix ?? null,
    project: filter.project ?? null,
    tag: filter.tag ?? null,
    tagScope: filter.tagScope ?? 'effective',
    payee: filter.payee ?? null,
    link: filter.link ?? null,
    status: filter.status ?? null,
    kind: filter.kind ?? null,
    search: filter.search ?? null,
    txIds: filter.txIds ?? null,
  };
  exactKeys(filter, Object.keys(normalized));
  if (direction !== 'asc' && direction !== 'desc') throw Error('invalid sortDirection');
  for (const key of [
    'dateFrom',
    'dateTo',
    'accountPrefix',
    'project',
    'tag',
    'payee',
    'link',
    'search',
  ] as const) {
    const value = filter[key];
    if (
      value != null &&
      (typeof value !== 'string' ||
        ((key === 'dateFrom' || key === 'dateTo') && !isValidIsoDate(value)))
    )
      throw Error('invalid ' + key);
  }
  if (
    filter.tagScope !== undefined &&
    !['effective', 'posting', 'transaction'].includes(filter.tagScope)
  )
    throw Error('invalid tagScope');
  if (filter.kind != null && !['standard', 'exchange'].includes(filter.kind))
    throw Error('invalid kind');
  if (filter.status != null && !['pending', 'cleared'].includes(filter.status))
    throw Error('invalid status');
  if (filter.txIds != null) {
    if (!Array.isArray(filter.txIds)) throw Error('invalid txIds');
    for (const id of filter.txIds) entityId(id);
  }
  return normalized;
}

function typedRow(row: RegisterRowDto) {
  return {
    ...row,
    transaction: row.transaction && {
      ...row.transaction,
      postings: row.transaction.postings.map((p) => ({ ...p, links: p.links ?? [] })),
    },
  };
}

function typedPage(page: RegisterPageResponse): TypedPage {
  return { ...page, rows: page.rows.map(typedRow) };
}

function registerModule(backend: () => DemoLedgerBackend): NativeRegisterModule {
  const keys = ['filter', 'sortDirection', 'offset', 'limit'];
  return {
    queryRegister(request) {
      exactKeys(request, keys);
      unsigned(request.offset);
      unsigned(request.limit);
      return typedPage(
        mockRegister(backend(), {
          ...request,
          filter: checkedFilter(request.filter, request.sortDirection),
        }),
      );
    },
    readWindow(request) {
      exactKeys(request, [
        ...keys,
        'selectedId',
        'expandedMonths',
        'includeArchiveIndex',
        'includeAccountStats',
      ]);
      const {
        offset = 0,
        limit,
        sortDirection,
        expandedMonths = [],
        selectedId,
        includeArchiveIndex = false,
        includeAccountStats = false,
      } = request;
      const filter = checkedFilter(request.filter, sortDirection);
      unsigned(offset);
      unsigned(limit);
      if (selectedId != null) entityId(selectedId);
      if (typeof includeArchiveIndex !== 'boolean' || typeof includeAccountStats !== 'boolean')
        throw Error('expected boolean');
      if (!Array.isArray(expandedMonths) || expandedMonths.length > 3)
        throw Error('at most 3 expanded months');
      const seen = new Set<string>();
      let budget = limit;
      for (const month of expandedMonths) {
        exactKeys(month, ['yearMonth', 'offset', 'limit']);
        unsigned(month.limit);
        if (month.offset !== undefined) unsigned(month.offset);
        const ym = month.yearMonth;
        if (
          !month.limit ||
          typeof ym !== 'string' ||
          !/^(?!0000)\d{4}-(0[1-9]|1[012])$/.test(ym) ||
          seen.has(ym)
        )
          throw Error('expected distinct YYYY-MM and positive limit');
        seen.add(ym);
        budget += month.limit;
      }
      if (budget > 600) throw Error('combined limit exceeds 600 rows');
      const demo = backend();
      // In-memory only. No async gap between the index, selection and month slices.
      function read(filter: RegisterFilter, start: number, size: number, stats = false) {
        const page = mockRegister(
          demo,
          {
            filter,
            sortDirection,
            offset: 0,
            limit: Number.MAX_SAFE_INTEGER,
          },
          stats,
        );
        const offset = !size
          ? 0
          : start >= page.totalCount
            ? Math.floor(Math.max(0, page.totalCount - 1) / size) * size
            : start;
        const slice = typedPage({ ...page, offset, rows: page.rows.slice(offset, offset + size) });
        return { page, slice };
      }
      const { page, slice } = read(filter, offset, limit, includeAccountStats);
      const index =
        selectedId == null
          ? -1
          : page.rows.findIndex(
              (row) => (row.transaction?.id ?? row.balanceAssertion?.id) === selectedId,
            );
      const months = expandedMonths.map(({ yearMonth, offset = 0, limit }) => ({
        yearMonth,
        page: read(clampFilterToMonth(filter, yearMonth), offset, limit).slice,
      }));
      return {
        ...slice,
        months,
        ...(index < 0 ? {} : { selected: { index, row: typedRow(page.rows[index]) } }),
        ...(includeArchiveIndex
          ? { archiveIndex: demo.getRegisterArchiveIndex({ filter, sortDirection }) }
          : {}),
      };
    },
  };
}

function mockRegister(
  backend: DemoLedgerBackend,
  request: RegisterPageRequest,
  includeStats = true,
): RegisterPageResponse {
  const { filter, offset, limit, sortDirection } = request;
  const prefix = filter.accountPrefix;
  if (!prefix || !includeStats) {
    const page = backend.queryRegister(request);
    for (const row of page.rows) matchRow(row, filter);
    return page;
  }
  const page = backend.queryRegister({
    ...request,
    offset: 0,
    limit: Number.MAX_SAFE_INTEGER,
    sortDirection: 'asc',
  });
  const root = accountRootType(prefix);
  const totals = new Map<string, ReturnType<typeof currencyTotals>>();
  function get(code: string) {
    let value = totals.get(code);
    if (!value) {
      value = currencyTotals();
      totals.set(code, value);
    }
    return value;
  }
  let txCount = 0;
  let postingCount = 0;
  for (const row of page.rows) {
    const assertion = row.balanceAssertion;
    if (assertion) {
      const { date, currency, actual, passed } = assertion;
      const days = get(currency).days;
      const day = days.get(date) ?? { date, balance: actual, assertionOnly: true };
      day.assertionPassed = day.assertionPassed !== false && passed;
      days.set(date, day);
      continue;
    }
    matchRow(row, filter);
    const tx = row.transaction!;
    txCount++;
    for (const index of row.matchedPostingIndices!) {
      const posting = tx.postings[index];
      const c = get(posting.currency);
      const raw = parsePostingAmount(posting.amount)!.sum;
      const natural = applyAccountSign(raw, root, false);
      postingCount++;
      c.postingCount++;
      if (isPositiveExact(natural)) {
        c.inflow = addExact(c.inflow, raw);
        const name = posting.payee?.trim() || tx.memo.trim();
        const prev = c.payees.get(name) ?? { amount: ZERO_DECIMAL, count: 0 };
        c.payees.set(name, { amount: addExact(prev.amount, raw), count: prev.count + 1 });
      } else if (isNegativeExact(natural)) c.outflow = addExact(c.outflow, raw);
    }
    for (const { currency, amount } of row.matchedNet!) {
      const c = get(currency);
      const delta = parseExactDecimal(amount)!;
      c.net = addExact(c.net, delta);
      addBalanceMap(c.months, tx.date.slice(0, 7), delta);
      c.days.set(tx.date, { date: tx.date, balance: formatExactDecimal(c.net) });
    }
  }
  const currencies = [...totals.keys()].sort().map((currency) => {
    const c = get(currency);
    const outflow = formatExactDecimal(c.outflow);
    return {
      currency,
      postingCount: c.postingCount,
      net: formatExactDecimal(c.net),
      inflow: formatExactDecimal(c.inflow),
      outflow,
      refund: root === 'income' || root === 'expenses' ? outflow : '0',
      monthlyAverage: average(c.net, c.months.size),
      months: [...c.months].map(([month, value]) => ({ month, net: formatExactDecimal(value) })),
      eod: [...c.days.values()],
      topPayees: [...c.payees]
        .sort(
          ([a, x], [b, y]) =>
            compareExact(absExact(y.amount), absExact(x.amount)) || (a < b ? -1 : a > b ? 1 : 0),
        )
        .slice(0, 3)
        .map(([payee, { amount, count }]) => ({
          payee,
          amount: formatExactDecimal(amount),
          count,
        })),
    };
  });
  if (sortDirection === 'desc') page.rows.reverse();
  return {
    ...page,
    offset,
    rows: page.rows.slice(offset, offset + limit),
    accountStats: { txCount, postingCount, currencies },
  };
}

function exchangePreview(postings: PostingDto[]) {
  const business = postings.filter((p) => !p.autoTrading);
  const sums = new Map<string, ExactDecimal>();
  for (const p of business) {
    if (!p.account.trim() || p.account.trim() !== p.account || !isValidCurrencyCode(p.currency))
      throw Error('invalid exchange posting');
    if (/^Equity:Trading(:|$)/.test(p.account)) throw Error('reserved Equity:Trading account');
    const amount = parsePostingAmount(p.amount);
    if (!amount) throw Error('invalid exchange amount');
    addBalanceMap(sums, p.currency, amount.sum);
  }
  const values = [...sums.values()];
  if (!values.some(isPositiveExact) || !values.some(isNegativeExact))
    throw Error('Exchange needs +/- currencies');
  const expected = [...sums.keys()]
    .sort()
    .filter((code) => sums.get(code)!.mantissa !== 0n)
    .map((currency) => ({
      account: 'Equity:Trading:' + currency,
      currency,
      amount: formatExactDecimal(negExact(sums.get(currency)!)),
      payee: null,
      memo: null,
      tags: [],
      links: [],
      autoTrading: true,
    }));
  if (business.length + expected.length > 256) throw Error('too many exchange postings');
  const supplied = postings
    .filter((p) => p.autoTrading)
    .sort((a, b) => a.currency.localeCompare(b.currency));
  if (
    supplied.length &&
    (supplied.length !== expected.length ||
      supplied.some((p, i) => {
        const e = expected[i];
        return (
          p.currency !== e.currency ||
          p.amount !== e.amount ||
          p.account !== e.account ||
          p.payee != null ||
          p.memo != null ||
          p.tags?.length ||
          p.links?.length
        );
      }))
  )
    throw Error('invalid or duplicate auto-trading postings');
  return { kind: 'exchange-preview' as const, postings: [...business, ...expected] };
}

// The demo backend regenerates trading legs on write, after validating the supplied set.
function mockWrite(input: UpsertTransactionInput) {
  if (input.kind !== 'exchange') return input;
  const preview = exchangePreview(input.postings.map((p) => ({ autoTrading: false, ...p })));
  return { ...input, postings: preview.postings.filter((p) => !p.autoTrading) };
}

function prepareBatch(
  backend: DemoLedgerBackend,
  input: CreateTransactionsBatchInput,
  version: number,
) {
  const transactions = input.transactions.map(mockWrite);
  if (!input.refund) return { ...input, transactions };
  if (backend.getWorkspaceSummary().snapshotVersion !== version)
    throw Error('STALE_SNAPSHOT refresh before saving');
  const { sourceId, sourcePostingIndex, refundPostingIndex } = input.refund;
  if (transactions.length !== 1 || input.sourceTxUpdate)
    throw Error('refund requires one new transaction');
  const source = backend.queryRegister({
    filter: { ...EMPTY_REGISTER_FILTER, txIds: [sourceId] },
    sortDirection: 'asc',
    offset: 0,
    limit: 1,
  }).rows[0]?.transaction;
  if (!source || source.id !== sourceId) throw Error('SOURCE_CHANGED refund source not found');
  const business = getBusinessPostings(source);
  const original = business[sourcePostingIndex];
  const reverse = transactions[0].postings[refundPostingIndex];
  if (
    !original ||
    !reverse ||
    original.account !== reverse.account ||
    original.currency !== reverse.currency ||
    parsePostingAmount(original.amount)!.sum.mantissa *
      parsePostingAmount(reverse.amount)!.sum.mantissa >=
      0n
  )
    throw Error('refund must reverse the selected posting in its account and currency');
  const link = resolvePostingActionLink(source, sourcePostingIndex, 'rf');
  if (
    link === 'rf-' ||
    business.some((p, i) => i !== sourcePostingIndex && p.links?.includes(link))
  )
    throw Error('ambiguous refund link on source');
  if (
    transactions[0].postings.some((p, i) =>
      p.links?.some((k) => k.startsWith('rf-') && (i !== refundPostingIndex || k !== link)),
    )
  )
    throw Error('refund link does not match source');
  reverse.links = [...new Set([...(reverse.links ?? []), link])];
  return {
    ...input,
    transactions,
    sourceTxUpdate: buildSourceTxWithLink(source, sourcePostingIndex, link),
  };
}

function posting(p: PostingInput) {
  return { payee: null, memo: null, links: [], tags: [], autoTrading: false, ...p };
}
function transaction(input: TransactionInput): UpsertTransactionInput {
  return {
    id: null,
    kind: 'standard',
    status: 'cleared',
    memo: '',
    project: null,
    tags: [],
    ...input,
    postings: input.postings.map(posting),
  };
}
function health(h: WorkspaceHealthDto): WorkspaceHealth {
  return {
    ...h,
    diagnostics: h.diagnostics.map((d) => ({
      ...d,
      code:
        d.code === 'BALANCE_ASSERTION_FAILED'
          ? 'balance_assertion_mismatch'
          : d.code === 'SYNC_CONFLICT_DETECTED'
            ? 'sync_conflict'
            : 'load_error',
    })),
  };
}
function allocation(input: BudgetAllocationInput) {
  return { fromEnvelope: null, toEnvelope: null, memo: null, ...input };
}
function envelope(input: BudgetEnvelopeInput) {
  return {
    project: null,
    categories: [],
    matchAllOutflows: false,
    archived: false,
    ...input,
    autoAllocateRules: input.autoAllocateRules?.map((rule) => ({ target: null, ...rule })),
  };
}
function evaluation(e: BudgetEnvelopeEvaluationDto) {
  const c = e.cadence;
  return {
    autoAllocateRules: [],
    autoAllocations: [],
    autoAllocationShortfall: '0',
    ...e,
    archivedAt: e.archivedAt ?? undefined,
    cadence:
      c.kind === 'total'
        ? { kind: c.kind, start: c.start ?? undefined, end: c.end ?? undefined }
        : c,
  };
}
function overview(o: BudgetOverviewDto) {
  return { ...o, envelopes: o.envelopes.map(evaluation) };
}
function preview(p: BudgetPreview) {
  return { ...p, before: overview(p.before), after: overview(p.after) };
}
function lastUse<T extends { lastUsedDate?: string | null }>(item: T) {
  return { ...item, lastUsedDate: item.lastUsedDate ?? null };
}
function statusFilter(value?: string | null): ResolutionStatus | null {
  switch (value) {
    case null:
    case undefined:
      return null;
    case 'direct':
    case 'unbudgeted':
    case 'needsSplit':
    case 'needsValue':
    case 'settled':
    case 'needsReview':
    case 'refund':
    case 'refunded':
      return value;
    default:
      throw Error('Unknown resolution status');
  }
}
function summary(value: WorkspaceSummaryDto): WorkspaceSummary {
  return {
    ...value,
    health: health(value.health),
    hasAutoAllocateRules: value.hasAutoAllocateRules ?? false,
  };
}
function mutation<T extends { summary: WorkspaceSummaryDto }>(value: T) {
  return { ...value, summary: summary(value.summary) };
}
function reportParams<T extends { asOfDate?: string | null; filter?: RegisterFilterInput | null }>(
  req: T,
) {
  return {
    ...req,
    asOfDate: req.asOfDate ?? undefined,
    filter: req.filter ? checkedFilter(req.filter, 'asc') : null,
  };
}

// One in-memory session per builder. Reads, event subscriptions, and checked
// writes all follow the active backend, including after a folder change.
export function createMockTypedModules(initial = new DemoLedgerBackend()): TypedNativeModules {
  let backend = initial;
  const version = () => backend.getWorkspaceSummary().snapshotVersion;
  function checked(expected: number | null | undefined) {
    if (expected != null && expected !== version())
      throw Error('STALE_SNAPSHOT refresh before saving');
  }
  function read<T>(data: T) {
    return { snapshotVersion: version(), data };
  }
  const listeners = new Map<number, (event: WorkspaceAppEvent) => void>();
  let nextId = 0;
  function publish(event: WorkspaceAppEvent) {
    for (const listener of listeners.values()) listener(event);
  }
  function connect() {
    return backend.subscribeEvents({
      onSnapshotPublished: (payload) => publish({ type: 'snapshotPublished', payload }),
      onValidityChanged: (payload) =>
        publish({ type: 'validityChanged', payload: health(payload) }),
      onGitBackupStatusChanged: (payload) => publish({ type: 'gitBackupStatusChanged', payload }),
    });
  }
  let disconnect = connect();
  function replace(next: DemoLedgerBackend) {
    disconnect();
    backend = next;
    disconnect = connect();
  }
  async function switchOutcome(path?: string | null): Promise<WorkspaceSwitchOutcome> {
    if (path == null) return 'cancelled';
    if (!path.trim()) throw Error('workspace path cannot be empty');
    if (path === backend.workspacePath) return 'same_root';
    const next = new DemoLedgerBackend(path);
    if (path.endsWith('/locked')) next.setDemoHealthMode('lkg-invalid');
    replace(next);
    return 'switched';
  }
  const getStatus = async () => backend.getGitBackupStatus();
  return {
    Workspace: {
      init() {},
      openAt(root) {
        replace(new DemoLedgerBackend(root));
      },
      reset() {
        listeners.clear();
        replace(new DemoLedgerBackend());
      },
      takeRestoreWarning: () => null,
      getSummary: () => summary(backend.getWorkspaceSummary()),
      getSnapshotVersion: version,
      getHealth: () => health(backend.getWorkspaceSummary().health),
      getWritable: () =>
        !backend.getWorkspaceSummary().health.mutationsLocked &&
        !backend.getGitBackupStatus().mutationsLocked,
      getGitBackupStatus: getStatus,
      reload: () => summary(backend.reloadWorkspace()),
      switchOutcome,
      openInFolder: () => backend.openWorkspaceInFolder(),
      openInTerminal: () => backend.openWorkspaceInTerminal(),
      subscribe(listener) {
        listeners.set(++nextId, listener);
        return nextId;
      },
      unsubscribe(id) {
        listeners.delete(id);
      },
    },
    Register: registerModule(() => backend),
    Dashboard: {
      read(request) {
        const req = reportParams(request ?? {});
        return {
          snapshotVersion: version(),
          overview: dashboardRates(backend.getOverview({ ...req, month: req.month ?? undefined })),
          ...(req.includeAccountTree ? { accountTree: backend.getAccountTree(req) } : {}),
        };
      },
    },
    Catalog: {
      read(req) {
        const catalog = req?.includeAutocompleteCatalog ? backend.getAutocompleteCatalog() : null;
        return {
          snapshotVersion: version(),
          ...(req?.includeFilterOptions
            ? {
                filterOptions: backend.getRegisterFilterOptions(
                  checkedFilter(req.filter ?? {}, 'asc'),
                  req.asOfDate ?? null,
                ),
              }
            : {}),
          ...(catalog
            ? {
                autocompleteCatalog: {
                  ...catalog,
                  accounts: catalog.accounts.map(lastUse),
                  projects: catalog.projects.map(lastUse),
                  tags: catalog.tags.map(lastUse),
                  payees: catalog.payees.map(lastUse),
                },
              }
            : {}),
        };
      },
    },
    Analytics: {
      readCashflow: (req) =>
        read(cashflowRates(backend.getCashflowAnalytics(reportParams(req ?? {})))),
      readActivity: (req) => read(backend.getActivityAnalytics(reportParams(req))),
      readHierarchy: (req) => read(backend.getHierarchyBreakdown(reportParams(req))),
      readNetWorth: (req) => read(backend.getNetWorthAnalytics(reportParams(req))),
      readFxHistory: (req) =>
        read(backend.getFxHistory({ ...req, asOfDate: req.asOfDate ?? undefined })),
    },
    Transactions: {
      upsert: ({ input, expectedVersion }) =>
        mutation(backend.upsertTransaction(mockWrite(transaction(input)), expectedVersion)),
      createBatch({ input, expectedVersion }) {
        const batch = prepareBatch(
          backend,
          {
            ...input,
            refund: input.refund ?? undefined,
            transactions: input.transactions.map(transaction),
            sourceTxUpdate: input.sourceTxUpdate ? transaction(input.sourceTxUpdate) : null,
          },
          expectedVersion,
        );
        return mutation(backend.createTransactionsBatch(batch, expectedVersion));
      },
      delete: ({ id, expectedVersion }) => mutation(backend.deleteTransaction(id, expectedVersion)),
      createBalanceAssertion(input, v) {
        checked(v);
        return mutation(backend.createBalanceAssertion(input));
      },
      deleteBalanceAssertion({ id, expectedVersion }) {
        checked(expectedVersion);
        return mutation(backend.deleteBalanceAssertion(id));
      },
      autoBalancePostings(req) {
        const result =
          'exchangePreflight' in req
            ? exchangePreview(req.exchangePreflight.map(posting))
            : backend.autoBalancePostings(req);
        return result.kind === 'exchange-preview'
          ? { ...result, postings: result.postings.map(posting) }
          : result;
      },
    },
    History: {
      undo: () => mutation(backend.undoLastAction()),
      redo: () => mutation(backend.redoLastAction()),
    },
    Budgets: {
      getCashFlow: (input) => mockCashFlow(backend, input),
      getCashActivity: (input) => mockCashActivity(backend, input),
      getResolutionItems: ({
        pending,
        historyEnvelopeIds,
        refundFor,
        status,
        offset,
        limit,
        ...rest
      }) =>
        backend.getBudgetResolutionItems({
          ...rest,
          pending: pending ?? undefined,
          historyEnvelopeIds: historyEnvelopeIds ?? undefined,
          refundFor: refundFor ?? undefined,
          status: statusFilter(status),
          offset: offset ?? undefined,
          limit: limit ?? undefined,
        }),
      previewResolution: (input) => preview(backend.previewBudgetResolution(input)),
      applyResolution: (input) => mutation(backend.applyBudgetResolution(input)),
      previewImpact({ kind, payload: p, ...rest }) {
        if (
          kind !== 'transaction' &&
          kind !== 'allocation' &&
          kind !== 'envelope' &&
          kind !== 'accounts' &&
          kind !== 'startDate'
        )
          throw Error('Unknown impact kind');
        return preview(
          backend.previewBudgetImpact({
            ...rest,
            kind,
            payload: {
              deleteId: p.deleteId ?? undefined,
              allocation: p.allocation ? allocation(p.allocation) : undefined,
              transaction: p.transaction ? transaction(p.transaction) : undefined,
              envelope: p.envelope ? envelope(p.envelope) : undefined,
              startDate: p.startDate,
              updates: p.updates ?? undefined,
            },
          }),
        );
      },
      readOverview: (req) => overview(backend.getBudgetOverview(req ?? {})),
      getAllocations: (filter) => backend.getBudgetAllocations(filter),
      setAccountsOnBudget: ({ updates, budgetStartDate, expectedVersion }) =>
        mutation(backend.setAccountsOnBudget(updates, budgetStartDate, expectedVersion)),
      setStartDate: ({ startDate, expectedVersion }) =>
        mutation(backend.setBudgetStartDate(startDate ?? null, expectedVersion)),
      upsertEnvelope: ({ input, expectedVersion }) =>
        mutation(backend.upsertBudgetEnvelope(envelope(input), expectedVersion)),
      deleteEnvelope: ({ id, expectedVersion }) =>
        mutation(backend.deleteBudgetEnvelope(id, expectedVersion)),
      upsertAllocation: ({ input, expectedVersion }) =>
        mutation(backend.upsertBudgetAllocation(allocation(input), expectedVersion)),
      deleteAllocation: ({ id, expectedVersion }) =>
        mutation(backend.deleteBudgetAllocation(id, expectedVersion)),
      createAllocationsBatch: ({ allocations, description, expectedVersion }) =>
        mutation(
          backend.createBudgetAllocationsBatch(
            { allocations: allocations.map(allocation), description },
            expectedVersion,
          ),
        ),
    },
    Projects: {
      upsert(input, v) {
        checked(v);
        return mutation(backend.upsertProject({ status: 'active', ...input }));
      },
      upsertWithCaps({ project, caps }, v) {
        checked(v);
        return mutation(
          backend.upsertProjectWithCaps({
            project: { status: 'active', ...project },
            caps: caps ?? [],
          }),
        );
      },
      upsertBudgetCap(input, v) {
        checked(v);
        return mutation(backend.upsertProjectBudgetCap(input));
      },
      deleteBudgetCap({ project, currency, expectedVersion }) {
        checked(expectedVersion);
        return mutation(backend.deleteProjectBudgetCap(project, currency));
      },
      previewClose: (input) => backend.previewCloseProject(input).map(evaluation),
      readPreviewClose: (input) => read(backend.previewCloseProject(input).map(evaluation)),
      close: ({ input, expectedVersion }) => mutation(backend.closeProject(input, expectedVersion)),
    },
    FX: { syncLatestRates: async () => mutation(backend.syncLatestFxRates()) },
    GitBackup: {
      getStatus,
      init: async (input) => backend.initGitBackup(input?.allowNested),
      updateSettings: async (input) => backend.updateGitBackupSettings(input),
      syncNow: async () => backend.syncGitBackupNow(),
      resolveConflict: async ({ action }) => backend.resolveGitConflict(action),
    },
  };
}

export function createMockLedgerApi(
  modules = createMockTypedModules(),
  options: Pick<NativeClientOptions, 'pickFolder' | 'showAlert'> = {},
): LedgerStoreApi {
  const api: LedgerStoreApi = createNativeLedgerClient(undefined, { ...options, modules });
  // Remove this forwarding layer once the client accepts the checked arguments.
  api.readPreviewCloseProject = async (input) => modules.Projects.readPreviewClose(input);
  api.createBalanceAssertion = async (input, v) =>
    modules.Transactions.createBalanceAssertion(input, v);
  api.deleteBalanceAssertion = async (id, expectedVersion) =>
    modules.Transactions.deleteBalanceAssertion({ id, expectedVersion });
  api.upsertProject = async (input, v) => modules.Projects.upsert(input, v);
  api.upsertProjectWithCaps = async (input, v) => modules.Projects.upsertWithCaps(input, v);
  api.upsertProjectBudgetCap = async (input, v) => modules.Projects.upsertBudgetCap(input, v);
  api.deleteProjectBudgetCap = async (project, currency, expectedVersion) =>
    modules.Projects.deleteBudgetCap({ project, currency, expectedVersion });
  return api;
}

// NSH test VMs cannot pass callbacks across their boundary. In-process tests
// use the real typed event emitter above. VM startup hooks are synchronous.
export function mockLedgerModule(modules = createMockTypedModules()) {
  const {
    Workspace,
    Register,
    Dashboard,
    Catalog,
    Analytics,
    Transactions,
    History,
    Budgets,
    Projects,
    FX,
    GitBackup,
  } = modules;
  return {
    'Workspace.init': null,
    'Workspace.openAt': Workspace.openAt,
    'Workspace.reset': Workspace.reset,
    'Workspace.takeRestoreWarning': null,
    'Workspace.subscribe': 1,
    'Workspace.unsubscribe': null,
    'Workspace.reload': Workspace.reload,
    'Workspace.switchOutcome': Workspace.switchOutcome,
    'Workspace.openInTerminal': Workspace.openInTerminal,
    'Workspace.openInFolder': Workspace.openInFolder,
    'Workspace.getSummary': Workspace.getSummary,
    'Workspace.getHealth': Workspace.getHealth,
    'Workspace.getSnapshotVersion': Workspace.getSnapshotVersion,
    'Workspace.getWritable': Workspace.getWritable,
    'Workspace.getGitBackupStatus': Workspace.getGitBackupStatus,
    'Register.queryRegister': Register.queryRegister,
    'Register.readWindow': Register.readWindow,
    'Dashboard.read': Dashboard.read,
    'Catalog.read': Catalog.read,
    'Analytics.readCashflow': Analytics.readCashflow,
    'Analytics.readHierarchy': Analytics.readHierarchy,
    'Analytics.readNetWorth': Analytics.readNetWorth,
    'Analytics.readActivity': Analytics.readActivity,
    'Analytics.readFxHistory': Analytics.readFxHistory,
    'Transactions.upsert': Transactions.upsert,
    'Transactions.createBatch': Transactions.createBatch,
    'Transactions.delete': Transactions.delete,
    'Transactions.createBalanceAssertion': Transactions.createBalanceAssertion,
    'Transactions.deleteBalanceAssertion': Transactions.deleteBalanceAssertion,
    'Transactions.autoBalancePostings': Transactions.autoBalancePostings,
    'History.undo': History.undo,
    'History.redo': History.redo,
    'Budgets.readOverview': Budgets.readOverview,
    'Budgets.getCashFlow': Budgets.getCashFlow,
    'Budgets.getCashActivity': Budgets.getCashActivity,
    'Budgets.getResolutionItems': Budgets.getResolutionItems,
    'Budgets.previewResolution': Budgets.previewResolution,
    'Budgets.applyResolution': Budgets.applyResolution,
    'Budgets.previewImpact': Budgets.previewImpact,
    'Budgets.getAllocations': Budgets.getAllocations,
    'Budgets.setAccountsOnBudget': Budgets.setAccountsOnBudget,
    'Budgets.setStartDate': Budgets.setStartDate,
    'Budgets.upsertEnvelope': Budgets.upsertEnvelope,
    'Budgets.deleteEnvelope': Budgets.deleteEnvelope,
    'Budgets.upsertAllocation': Budgets.upsertAllocation,
    'Budgets.deleteAllocation': Budgets.deleteAllocation,
    'Budgets.createAllocationsBatch': Budgets.createAllocationsBatch,
    'Projects.upsert': Projects.upsert,
    'Projects.upsertWithCaps': Projects.upsertWithCaps,
    'Projects.previewClose': Projects.previewClose,
    'Projects.readPreviewClose': Projects.readPreviewClose,
    'Projects.close': Projects.close,
    'Projects.upsertBudgetCap': Projects.upsertBudgetCap,
    'Projects.deleteBudgetCap': Projects.deleteBudgetCap,
    'FX.syncLatestRates': FX.syncLatestRates,
    'GitBackup.getStatus': GitBackup.getStatus,
    'GitBackup.init': GitBackup.init,
    'GitBackup.updateSettings': GitBackup.updateSettings,
    'GitBackup.syncNow': GitBackup.syncNow,
    'GitBackup.resolveConflict': GitBackup.resolveConflict,
  };
}

// Temporary exports consumed only by api/nativeClient.test.ts.
export function createMockNativeBridge() {
  return clientFixture(createMockTypedModules());
}
export function mockRegisterModule(fixture?: ReturnType<typeof clientFixture>) {
  return fixture?.Register ?? createMockTypedModules().Register;
}
