import type {
  NativeRegisterModule,
  RegisterFilterInput,
  RegisterPageResponse as TypedPage,
} from '../api/bridge';
import { isValidIsoDate } from '../lib/date';
import { clampFilterToMonth } from '../features/register/registerLayout';
import { createNativeLedgerClient } from '../api/nativeClient';
import type { AppEvent, NativeBridgeModule, WorkspaceSwitchOutcome } from '../api/bridge';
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

function withRates<T extends OverviewDto | CashflowAnalyticsDto>(data: T) {
  const income = 'totalIncome' in data ? data.totalIncome : data.monthlyIncome;
  const net = 'netSavings' in data ? data.netSavings : data.monthlyNetSavings;
  data.savingsRatePctExact = mockSavingsRate(net.amount, income.amount);
  for (const point of data.monthlySeries) {
    point.savingsRatePctExact = mockSavingsRate(point.netSavings.amount, point.income.amount);
    if ('savingsRatePct' in point)
      point.savingsRatePct =
        point.savingsRatePctExact == null ? null : Number(point.savingsRatePctExact);
  }
  if ('savingsRatePct' in data)
    data.savingsRatePct =
      data.savingsRatePctExact == null ? null : Number(data.savingsRatePctExact);
  return data;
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

// Keep the typed module and legacy commands on the same session across switches.
const sessions = new WeakMap<NativeBridgeModule, () => DemoLedgerBackend>();

export function mockRegisterModule(
  bridge: NativeBridgeModule = createMockNativeBridge(),
): NativeRegisterModule {
  const current = sessions.get(bridge);
  if (!current) throw Error('Expected a mock ledger bridge');
  const backend = current;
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
  return { kind: 'exchange-preview', postings: [...business, ...expected] };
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

export function createMockNativeBridge(): Required<NativeBridgeModule> {
  let backend = new DemoLedgerBackend();
  let nextId = 0;
  const listeners = new Map<number, (json: string) => void>();
  function publish(event: AppEvent) {
    const json = JSON.stringify(event);
    for (const listener of listeners.values()) listener(json);
  }
  function connect() {
    return backend.subscribeEvents({
      onSnapshotPublished: (payload) => publish({ type: 'snapshotPublished', payload }),
      onValidityChanged: (payload) => publish({ type: 'validityChanged', payload }),
      onGitBackupStatusChanged: (payload) => publish({ type: 'gitBackupStatusChanged', payload }),
    });
  }
  let disconnect = connect();

  // Decode the wire keys independently of the client, including positional arguments.
  function dispatch(command: string, json: string) {
    const args = JSON.parse(json);
    if (
      args.expectedVersion != null &&
      args.expectedVersion !== backend.getWorkspaceSummary().snapshotVersion
    )
      throw Error('STALE_SNAPSHOT refresh before saving');
    switch (command) {
      case 'get_workspace_summary':
        return backend.getWorkspaceSummary();
      case 'get_overview':
        return withRates(backend.getOverview(args));
      case 'get_account_tree':
        return backend.getAccountTree(args);
      case 'get_cashflow_analytics':
        return withRates(backend.getCashflowAnalytics(args));
      case 'get_hierarchy_breakdown':
        return backend.getHierarchyBreakdown(args);
      case 'get_net_worth_analytics':
        return backend.getNetWorthAnalytics(args);
      case 'get_activity_analytics':
        return backend.getActivityAnalytics(args);
      case 'get_fx_history':
        return backend.getFxHistory(args);
      case 'query_register':
        return mockRegister(backend, args.request);
      case 'get_register_archive_index':
        return backend.getRegisterArchiveIndex(args.request);
      case 'get_register_filter_options':
        return backend.getRegisterFilterOptions(args.filter, args.asOfDate);
      case 'get_autocomplete_catalog':
        return backend.getAutocompleteCatalog();
      case 'upsert_transaction':
        return backend.upsertTransaction(mockWrite(args.input), args.expectedVersion);
      case 'create_transactions_batch':
        return backend.createTransactionsBatch(
          prepareBatch(backend, args.input, args.expectedVersion),
          args.expectedVersion,
        );
      case 'delete_transaction':
        return backend.deleteTransaction(args.id, args.expectedVersion);
      case 'create_balance_assertion':
        return backend.createBalanceAssertion(args.input);
      case 'delete_balance_assertion':
        return backend.deleteBalanceAssertion(args.id);
      case 'undo_last_action':
        return backend.undoLastAction();
      case 'redo_last_action':
        return backend.redoLastAction();
      case 'reload_workspace':
        return backend.reloadWorkspace();
      case 'auto_balance_postings':
        return args.request.exchangePreflight
          ? exchangePreview(args.request.exchangePreflight)
          : backend.autoBalancePostings(args.request);
      case 'sync_latest_fx_rates':
        return backend.syncLatestFxRates();
      case 'get_git_backup_status':
        return backend.getGitBackupStatus();
      case 'init_git_backup':
        return backend.initGitBackup(args.allowNested);
      case 'update_git_backup_settings':
        return backend.updateGitBackupSettings(args.settings);
      case 'sync_git_backup_now':
        return backend.syncGitBackupNow();
      case 'resolve_git_conflict':
        return backend.resolveGitConflict(args.action);
      case 'open_workspace_in_terminal':
        return backend.openWorkspaceInTerminal();
      case 'open_workspace_in_folder':
        return backend.openWorkspaceInFolder();
      case 'get_budget_cash_flow':
        return mockCashFlow(backend, args.input);
      case 'get_budget_cash_activity':
        return mockCashActivity(backend, args.input);
      case 'get_budget_resolution_items':
        return backend.getBudgetResolutionItems(args.input);
      case 'preview_budget_resolution':
        return backend.previewBudgetResolution(args.input);
      case 'apply_budget_resolution':
        return backend.applyBudgetResolution(args.input);
      case 'preview_budget_impact':
        return backend.previewBudgetImpact(args.input);
      case 'get_budget_overview':
        return backend.getBudgetOverview(args);
      case 'get_budget_allocations':
        return backend.getBudgetAllocations(args.filter);
      case 'upsert_project':
        return backend.upsertProject(args.input);
      case 'upsert_project_with_caps':
        return backend.upsertProjectWithCaps(args.input);
      case 'preview_close_project':
        return backend.previewCloseProject(args.input);
      case 'close_project':
        return backend.closeProject(args.input, args.expectedVersion);
      case 'set_accounts_on_budget':
        return backend.setAccountsOnBudget(
          args.updates,
          args.budgetStartDate,
          args.expectedVersion,
        );
      case 'set_budget_start_date':
        return backend.setBudgetStartDate(args.startDate, args.expectedVersion);
      case 'upsert_budget_envelope':
        return backend.upsertBudgetEnvelope(args.input, args.expectedVersion);
      case 'delete_budget_envelope':
        return backend.deleteBudgetEnvelope(args.id, args.expectedVersion);
      case 'upsert_project_budget_cap':
        return backend.upsertProjectBudgetCap(args.input);
      case 'delete_project_budget_cap':
        return backend.deleteProjectBudgetCap(args.project, args.currency);
      case 'upsert_budget_allocation':
        return backend.upsertBudgetAllocation(args.input, args.expectedVersion);
      case 'delete_budget_allocation':
        return backend.deleteBudgetAllocation(args.id, args.expectedVersion);
      case 'create_budget_allocations_batch':
        return backend.createBudgetAllocationsBatch(
          { allocations: args.allocations, description: args.description },
          args.expectedVersion,
        );
      default:
        throw Error('Unknown native command ' + command);
    }
  }

  async function switchWorkspaceOutcome(path?: string | null): Promise<WorkspaceSwitchOutcome> {
    if (path == null) return 'cancelled';
    if (!path.trim()) throw Error('switch_workspace_outcome: workspace path cannot be empty');
    if (backend.workspacePath === path) return 'same_root';
    const next = new DemoLedgerBackend(path);
    disconnect();
    backend = next;
    disconnect = connect();
    if (path.endsWith('/locked')) backend.setDemoHealthMode('lkg-invalid');
    return 'switched';
  }

  const bridge: Required<NativeBridgeModule> = {
    init() {},
    callSync(command, json) {
      return JSON.stringify(dispatch(command, json) ?? null);
    },
    async callAsync(command, json) {
      return JSON.stringify(dispatch(command, json) ?? null);
    },
    switchWorkspaceOutcome,
    async switchWorkspace(path) {
      return (await switchWorkspaceOutcome(path)) === 'switched';
    },
    takeRestoreWarning: () => null,
    subscribe(listener) {
      listeners.set(++nextId, listener);
      return nextId;
    },
    unsubscribe(id) {
      listeners.delete(id);
    },
  };
  sessions.set(bridge, () => backend);
  return bridge;
}

export function createMockLedgerApi(
  bridge = createMockNativeBridge(),
  options?: Parameters<typeof createNativeLedgerClient>[1],
): LedgerStoreApi {
  const register = mockRegisterModule(bridge);
  const api: LedgerStoreApi = createNativeLedgerClient(bridge, options);
  api.queryRegister = async (request) => register.queryRegister(request);
  api.readRegisterWindow = async (request) => register.readWindow(request);
  const backend = sessions.get(bridge)!;
  const version = () => backend().getWorkspaceSummary().snapshotVersion;
  const checked = (expected?: number) => {
    if (expected != null && expected !== version())
      throw Error('STALE_SNAPSHOT refresh before saving');
  };
  api.getWorkspaceSnapshotVersion = async () => version();
  api.getWorkspaceHealth = async () => backend().getWorkspaceSummary().health;
  api.getWorkspaceWritable = async () =>
    !backend().getWorkspaceSummary().health.mutationsLocked &&
    !backend().getGitBackupStatus().mutationsLocked;
  api.readDashboard = async (req) => ({
    snapshotVersion: version(),
    overview: withRates(backend().getOverview(req)),
    ...(req?.includeAccountTree ? { accountTree: backend().getAccountTree(req) } : {}),
  });
  api.readCatalog = async (req) => ({
    snapshotVersion: version(),
    ...(req?.includeFilterOptions
      ? {
          filterOptions: backend().getRegisterFilterOptions(
            req.filter ?? EMPTY_REGISTER_FILTER,
            req.asOfDate ?? null,
          ),
        }
      : {}),
    ...(req?.includeAutocompleteCatalog
      ? { autocompleteCatalog: backend().getAutocompleteCatalog() }
      : {}),
  });
  api.readPreviewCloseProject = async (input) => ({
    snapshotVersion: version(),
    data: backend().previewCloseProject(input),
  });
  api.createBalanceAssertion = async (input, v) => {
    checked(v);
    return backend().createBalanceAssertion(input);
  };
  api.deleteBalanceAssertion = async (id, v) => {
    checked(v);
    return backend().deleteBalanceAssertion(id);
  };
  api.upsertProject = async (input, v) => {
    checked(v);
    return backend().upsertProject(input);
  };
  api.upsertProjectWithCaps = async (input, v) => {
    checked(v);
    return backend().upsertProjectWithCaps(input);
  };
  api.upsertProjectBudgetCap = async (input, v) => {
    checked(v);
    return backend().upsertProjectBudgetCap(input);
  };
  api.deleteProjectBudgetCap = async (project, currency, v) => {
    checked(v);
    return backend().deleteProjectBudgetCap(project, currency);
  };
  api.readActivityAnalyticsVersioned = async (req = { dimension: 'project' }) => ({
    snapshotVersion: version(),
    data: backend().getActivityAnalytics(req),
  });
  api.readNetWorthAnalyticsVersioned = async (req = { groupBy: 'category' }) => ({
    snapshotVersion: version(),
    data: backend().getNetWorthAnalytics(req),
  });
  api.readFxHistoryVersioned = async (req) => ({
    snapshotVersion: version(),
    data: backend().getFxHistory(req),
  });
  api.readCashflowAnalyticsVersioned = async (req) => ({
    snapshotVersion: version(),
    data: withRates(backend().getCashflowAnalytics(req)),
  });
  api.readHierarchyBreakdownVersioned = async (req) => ({
    snapshotVersion: version(),
    data: backend().getHierarchyBreakdown(req),
  });
  return api;
}

// NSH passes module function arguments as JSON between the test and app VMs.
// Use constants for synchronous members that don't need a cross-VM callback.
export function mockLedgerModule() {
  const bridge = createMockNativeBridge();
  const register = mockRegisterModule(bridge);
  const hooks = {
    'Register.queryRegister': register.queryRegister,
    'Register.readWindow': register.readWindow,
    'LedgerBridge.init': null,
    'LedgerBridge.takeRestoreWarning': null,
    'LedgerBridge.callSync': bridge.callSync,
    'LedgerBridge.callAsync': bridge.callAsync,
    'LedgerBridge.switchWorkspace': bridge.switchWorkspace,
    'LedgerBridge.switchWorkspaceOutcome': bridge.switchWorkspaceOutcome,
    'LedgerBridge.subscribe': 1,
    'LedgerBridge.unsubscribe': null,
  };

  // Existing app tests override individual legacy hooks. Route the VM's typed
  // exports to that same in-memory session; never fall through to a real host.
  const call = (name: string, args: object = {}) =>
    JSON.parse(hooks['LedgerBridge.callSync'](name, JSON.stringify(args)));
  const version = () => sessions.get(bridge)!().getWorkspaceSummary().snapshotVersion;
  const versioned =
    (name: string) =>
    (args: object = {}) => ({ snapshotVersion: version(), data: call(name, args) });
  const input = (name: string) => (input: object, expectedVersion?: number) =>
    call(name, { input, expectedVersion });
  const command = (name: string) => (args?: object) => call(name, args);
  return Object.assign(hooks, {
    'Workspace.init': null,
    'Workspace.takeRestoreWarning': null,
    'Workspace.subscribe': 1,
    'Workspace.unsubscribe': null,
    'Workspace.getSummary': command('get_workspace_summary'),
    'Workspace.getSnapshotVersion': version,
    'Workspace.getHealth': () => call('get_workspace_summary').health,
    'Workspace.getWritable': () =>
      !call('get_workspace_summary').health.mutationsLocked &&
      !call('get_git_backup_status').mutationsLocked,
    'Workspace.reload': command('reload_workspace'),
    'Workspace.switchOutcome': bridge.switchWorkspaceOutcome,
    'Workspace.openInTerminal': command('open_workspace_in_terminal'),
    'Workspace.openInFolder': command('open_workspace_in_folder'),
    'Dashboard.read': (req: import('../api/bridge').DashboardReadRequestInput = {}) => ({
      snapshotVersion: version(),
      overview:
        req.includeAccountTree && !req.month
          ? withRates(
              sessions.get(bridge)!().getOverview({
                asOfDate: req.asOfDate ?? undefined,
                filter: { ...EMPTY_REGISTER_FILTER, ...req.filter },
              }),
            )
          : call('get_overview', req),
      ...(req.includeAccountTree ? { accountTree: call('get_account_tree', req) } : {}),
    }),
    'Catalog.read': (req: import('../api/bridge').CatalogReadRequestInput = {}) => ({
      snapshotVersion: version(),
      ...(req.includeFilterOptions
        ? { filterOptions: call('get_register_filter_options', req) }
        : {}),
      ...(req.includeAutocompleteCatalog
        ? { autocompleteCatalog: call('get_autocomplete_catalog') }
        : {}),
    }),
    'Analytics.readCashflow': versioned('get_cashflow_analytics'),
    'Analytics.readHierarchy': versioned('get_hierarchy_breakdown'),
    'Analytics.readNetWorth': versioned('get_net_worth_analytics'),
    'Analytics.readActivity': versioned('get_activity_analytics'),
    'Analytics.readFxHistory': versioned('get_fx_history'),
    'Transactions.autoBalancePostings': (request: object) =>
      call('auto_balance_postings', { request }),
    'Transactions.upsert': command('upsert_transaction'),
    'Transactions.createBatch': command('create_transactions_batch'),
    'Transactions.delete': command('delete_transaction'),
    'Transactions.createBalanceAssertion': input('create_balance_assertion'),
    'Transactions.deleteBalanceAssertion': command('delete_balance_assertion'),
    'History.undo': command('undo_last_action'),
    'History.redo': command('redo_last_action'),
    'GitBackup.getStatus': command('get_git_backup_status'),
    'GitBackup.init': command('init_git_backup'),
    'GitBackup.updateSettings': (settings: object) =>
      call('update_git_backup_settings', { settings }),
    'GitBackup.syncNow': command('sync_git_backup_now'),
    'GitBackup.resolveConflict': command('resolve_git_conflict'),
    'FX.syncLatestRates': command('sync_latest_fx_rates'),
    'Budgets.getCashFlow': input('get_budget_cash_flow'),
    'Budgets.getCashActivity': input('get_budget_cash_activity'),
    'Budgets.getResolutionItems': input('get_budget_resolution_items'),
    'Budgets.previewResolution': input('preview_budget_resolution'),
    'Budgets.applyResolution': input('apply_budget_resolution'),
    'Budgets.previewImpact': input('preview_budget_impact'),
    'Budgets.readOverview': command('get_budget_overview'),
    'Budgets.getAllocations': (filter: object) => call('get_budget_allocations', { filter }),
    'Budgets.setAccountsOnBudget': command('set_accounts_on_budget'),
    'Budgets.setStartDate': command('set_budget_start_date'),
    'Budgets.upsertEnvelope': command('upsert_budget_envelope'),
    'Budgets.deleteEnvelope': command('delete_budget_envelope'),
    'Budgets.upsertAllocation': command('upsert_budget_allocation'),
    'Budgets.deleteAllocation': command('delete_budget_allocation'),
    'Budgets.createAllocationsBatch': command('create_budget_allocations_batch'),
    'Projects.upsert': input('upsert_project'),
    'Projects.upsertWithCaps': input('upsert_project_with_caps'),
    'Projects.previewClose': input('preview_close_project'),
    'Projects.readPreviewClose': (req: object) =>
      versioned('preview_close_project')({ input: req }),
    'Projects.close': command('close_project'),
    'Projects.upsertBudgetCap': input('upsert_project_budget_cap'),
    'Projects.deleteBudgetCap': command('delete_project_budget_cap'),
  });
}
