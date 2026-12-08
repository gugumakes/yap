/**
 * Full-featured in-memory v3.0 Ledger Engine for standalone Vite browser mode.
 * Mirrors every Rust `ledger-core` invariant using BigInt ExactDecimal (zero JS floats).
 */

import {
  addExact,
  compareExact,
  convertDisplayFx,
  DecimalOverflowError,
  defaultDisplayDecimals,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isValidCurrencyCode,
  isZeroExact,
  negExact,
  parseExactDecimal,
  parseExactDecimalResult,
  parsePostingAmount,
  parsePostingAmountResult,
  roundDisplayDecimal,
  subExact,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../lib/decimal';
import { currentMonthIso, daysBetweenIso, isValidIsoDate, todayIso } from '../lib/date';
import { evaluateAutoBalanceDraft } from '../features/entry-form/autoBalance';
import type {
  AccountDto,
  AccountRootType,
  AccountTreeNodeDto,
  AutoBalanceOutcome,
  AutoBalanceRequest,
  AutocompleteCatalogDto,
  BatchMutationResultDto,
  BalanceAssertionStatusDto,
  CreateBalanceAssertionInput,
  CreateTransactionsBatchInput,
  CurrencyAmount,
  DashboardCategoryItemDto,
  DashboardMonthPointDto,
  DiagnosticDto,
  EntityId,
  FxQuoteDisplayDto,
  IsoDate,
  LedgerApi,
  MutationResultDto,
  OverviewDto,
  PostingDto,
  ProjectDto,
  RegisterFilter,
  RegisterFilterOptions,
  RegisterPageRequest,
  RegisterPageResponse,
  RegisterRowDto,
  SnapshotPublishedEvent,
  SyncFxRatesResultDto,
  SyncedFxRateDto,
  TagDto,
  TransactionDto,
  UndoRedoResultDto,
  UpsertTransactionInput,
  ValuedTotalDto,
  ValuationStatus,
  WireDecimal,
  WorkspaceHealthDto,
  WorkspaceSummaryDto,
} from './types';

interface BalanceAssertionRecord {
  id: EntityId;
  date: IsoDate;
  account: string;
  amount: WireDecimal;
  currency: string;
}

interface FxQuote {
  date: IsoDate;
  base: string;
  quote: string; // display currency
  rate: WireDecimal;
}

interface HistoryEntry {
  label: string;
  txsBefore: TransactionDto[];
  balancesBefore: BalanceAssertionRecord[];
  fxBefore?: FxQuote[];
  txsAfter: TransactionDto[];
  balancesAfter: BalanceAssertionRecord[];
  fxAfter?: FxQuote[];
  newCatalog?: TransactionCatalogAdditions;
}

interface TransactionCatalogAdditions {
  accounts: AccountDto[];
  projects: ProjectDto[];
  tags: TagDto[];
}

export type DemoHealthMode = 'healthy' | 'sync-conflict' | 'lkg-invalid';

const ROOT_ORDER: readonly AccountRootType[] = [
  'assets',
  'liabilities',
  'equity',
  'income',
  'expenses',
];

const ROOT_LABEL: Record<AccountRootType, string> = {
  assets: 'Assets',
  liabilities: 'Liabilities',
  equity: 'Equity',
  income: 'Income',
  expenses: 'Expenses',
};

const DISPLAY_NEGATED_ROOTS = new Set<AccountRootType>(['liabilities', 'equity', 'income']);
const STALE_FX_DAYS = 14;
const TRADING_PREFIX = 'Equity:Trading:';

let lastGeneratedId = 0;

export function isValidEntityId(id: unknown): id is EntityId {
  return (
    typeof id === 'number' &&
    Number.isInteger(id) &&
    Number.isSafeInteger(id) &&
    id >= 0 &&
    id <= Number.MAX_SAFE_INTEGER
  );
}

/**
 * Generates an immutable creation integer ID strictly <= 2^53 - 1:
 * YYYYMMDD (8) + SSSSS (5) + RRR (3) = 16 digits (~2.099e15 < 9.007e15).
 * Strictly monotonic and guaranteed unique even during >1,000 ID/sec bursts.
 */
export function generateEntityId(existingIds?: ReadonlySet<EntityId>): EntityId {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const secs = String(now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()).padStart(
    5,
    '0',
  );
  const baseCandidate = Number(`${y}${m}${d}${secs}000`);
  let candidate = Math.max(baseCandidate, lastGeneratedId + 1);

  if (existingIds) {
    while (existingIds.has(candidate)) {
      candidate++;
    }
  }

  if (!isValidEntityId(candidate)) {
    throw new Error('EntityId generator exceeded safe integer bound (2^53 - 1).');
  }

  lastGeneratedId = candidate;
  return candidate;
}

function normalizeLinks(links?: readonly string[]): string[] {
  if (!links || links.length === 0) return [];
  const out: string[] = [];
  for (const raw of links) {
    const trimmed = raw.trim().replace(/^\^+/, '');
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function cloneTxs(list: readonly TransactionDto[]): TransactionDto[] {
  return list.map((tx) => ({
    ...tx,
    tags: [...tx.tags],
    postings: tx.postings.map((p) => ({
      ...p,
      tags: [...p.tags],
      links: [...(p.links ?? [])],
    })),
  }));
}

function cloneBalances(list: readonly BalanceAssertionRecord[]): BalanceAssertionRecord[] {
  return list.map((b) => ({ ...b }));
}

function rootFromAccountName(name: string): AccountRootType {
  const first = name.split(':')[0]?.toLowerCase();
  switch (first) {
    case 'assets':
      return 'assets';
    case 'liabilities':
      return 'liabilities';
    case 'equity':
      return 'equity';
    case 'income':
      return 'income';
    case 'expenses':
      return 'expenses';
    default:
      return 'equity';
  }
}

function addBalanceMap(
  map: Map<string, ExactDecimal>,
  currency: string,
  delta: ExactDecimal,
): void {
  const prev = map.get(currency) ?? ZERO_DECIMAL;
  map.set(currency, addExact(prev, delta));
}

function mapToSortedCurrencyAmounts(
  map: Map<string, ExactDecimal>,
  negateForDisplay = false,
): CurrencyAmount[] {
  const out: CurrencyAmount[] = [];
  for (const [currency, val] of map.entries()) {
    if (isZeroExact(val)) continue;
    const adjusted = negateForDisplay ? negExact(val) : val;
    out.push({
      currency,
      amount: formatExactDecimal(
        adjusted,
        Math.max(adjusted.scale, defaultDisplayDecimals(currency)),
      ),
    });
  }
  out.sort((a, b) => a.currency.localeCompare(b.currency));
  return out;
}

function combineValuationStatus(
  a: ValuedTotalDto,
  b: ValuedTotalDto,
  displayCurrency: string,
  nativeBreakdown: CurrencyAmount[],
  computeAmount: (amtA: ExactDecimal, amtB: ExactDecimal) => ExactDecimal,
): ValuedTotalDto {
  const targetScale = defaultDisplayDecimals(displayCurrency);
  const missingCurrencies = [...new Set([...a.missingCurrencies, ...b.missingCurrencies])].sort();
  const staleCurrencies = [...new Set([...a.staleCurrencies, ...b.staleCurrencies])].sort();

  let oldestQuoteDate: IsoDate | null = null;
  for (const d of [a.oldestQuoteDate, b.oldestQuoteDate]) {
    if (d && (!oldestQuoteDate || d < oldestQuoteDate)) {
      oldestQuoteDate = d;
    }
  }

  let status: ValuationStatus = 'complete';
  if (a.status === 'unvalued' || b.status === 'unvalued') {
    status = 'unvalued';
  } else if (missingCurrencies.length > 0) {
    status = 'partial';
  } else if (staleCurrencies.length > 0) {
    status = 'stale';
  }

  let amount: WireDecimal | null = null;
  if (status !== 'unvalued' && a.amount !== null && b.amount !== null) {
    const pa = parseExactDecimal(a.amount)!;
    const pb = parseExactDecimal(b.amount)!;
    amount = formatExactDecimal(computeAmount(pa, pb), targetScale);
  }

  return {
    displayCurrency,
    amount,
    status,
    oldestQuoteDate,
    missingCurrencies,
    staleCurrencies,
    nativeBreakdown,
  };
}

function buildInitialAccounts(): AccountDto[] {
  return [
    {
      id: 1,
      name: 'Assets:Bank:CMB',
      rootType: 'assets',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['CNY'],
    },
    {
      id: 2,
      name: 'Assets:Bank:USD',
      rootType: 'assets',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['USD'],
    },
    {
      id: 3,
      name: 'Assets:Wallet:Alipay',
      rootType: 'assets',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['CNY'],
    },
    {
      id: 4,
      name: 'Assets:Cash:JPY',
      rootType: 'assets',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['JPY'],
    },
    {
      id: 5,
      name: 'Assets:Cash:EUR',
      rootType: 'assets',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['EUR'],
    },
    {
      id: 6,
      name: 'Assets:Broker:IndexFund',
      rootType: 'assets',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['CNY', 'USD'],
    },
    {
      id: 7,
      name: 'Liabilities:Card:Chase',
      rootType: 'liabilities',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['USD'],
    },
    {
      id: 8,
      name: 'Liabilities:Card:CMB',
      rootType: 'liabilities',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['CNY'],
    },
    {
      id: 9,
      name: 'Equity:OpeningBalances',
      rootType: 'equity',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 10,
      name: 'Income:Salary',
      rootType: 'income',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['CNY', 'USD'],
    },
    {
      id: 11,
      name: 'Income:Consulting',
      rootType: 'income',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: ['USD', 'CNY'],
    },
    {
      id: 12,
      name: 'Income:Interest',
      rootType: 'income',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 13,
      name: 'Expenses:Food:Groceries',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 14,
      name: 'Expenses:Food:Dining',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 15,
      name: 'Expenses:Housing:Rent',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 16,
      name: 'Expenses:Home:Supplies',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 17,
      name: 'Expenses:Transport:Transit',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 18,
      name: 'Expenses:Travel:Lodging',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 19,
      name: 'Expenses:Tech:Cloud',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
    {
      id: 20,
      name: 'Expenses:Finance:Fees',
      rootType: 'expenses',
      openDate: '2025-01-01',
      closeDate: null,
      allowedCurrencies: [],
    },
  ];
}

function buildInitialProjects(): ProjectDto[] {
  return [
    {
      id: 1,
      name: 'Home Renovation 2026',
      status: 'active',
      startDate: '2026-09-01',
      endDate: null,
      description: 'Kitchen & study upgrades',
    },
    {
      id: 2,
      name: 'Tokyo Autumn Trip',
      status: 'completed',
      startDate: '2026-10-10',
      endDate: '2026-10-20',
      description: 'Autumn travel across Tokyo & Kyoto',
    },
  ];
}

function buildInitialTags(): TagDto[] {
  return [
    { name: 'shared/family', color: '#0ea5e9', description: 'Shared household spending' },
    { name: 'materials', color: '#f59e0b', description: 'Renovation materials' },
    { name: 'daily', color: '#10b981', description: 'Routine essentials' },
    { name: 'reimbursable', color: '#8b5cf6', description: 'Pending reimbursement' },
    { name: 'tax-deductible', color: '#ec4899', description: 'Deductible expenses' },
    { name: 'fx-transfer', color: '#6366f1', description: 'Cross-currency FX settlement' },
  ];
}

function buildInitialFxQuotes(): FxQuote[] {
  return [
    { date: '2026-10-01', base: 'USD', quote: 'CNY', rate: '7.1800' },
    { date: '2026-11-27', base: 'USD', quote: 'CNY', rate: '7.2450' },
    { date: '2026-10-01', base: 'JPY', quote: 'CNY', rate: '0.0482' },
    { date: '2026-11-26', base: 'JPY', quote: 'CNY', rate: '0.0476' },
    { date: '2026-11-05', base: 'EUR', quote: 'CNY', rate: '7.6820' },
  ];
}

function buildInitialTransactions(): TransactionDto[] {
  return [
    {
      id: 2026090132400101,
      date: '2026-09-01',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Opening balances migration',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '168000.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Wallet:Alipay',
          amount: '4200.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Broker:IndexFund',
          amount: '95000.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Equity:OpeningBalances',
          amount: '-267200.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Bank:USD',
          amount: '14500.00',
          currency: 'USD',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Broker:IndexFund',
          amount: '22000.00',
          currency: 'USD',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Equity:OpeningBalances',
          amount: '-36500.00',
          currency: 'USD',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Cash:JPY',
          amount: '85000',
          currency: 'JPY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Equity:OpeningBalances',
          amount: '-85000',
          currency: 'JPY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Cash:EUR',
          amount: '620.00',
          currency: 'EUR',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Equity:OpeningBalances',
          amount: '-620.00',
          currency: 'EUR',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026101239600201,
      date: '2026-10-12',
      kind: 'standard',
      status: 'cleared',
      project: 'Tokyo Autumn Trip',
      tags: ['shared/family'],
      memo: 'Shinjuku boutique hotel 4 nights',
      postings: [
        {
          account: 'Assets:Cash:JPY',
          amount: '-52000',
          currency: 'JPY',
          payee: 'Hotel Gracery',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Travel:Lodging',
          amount: '52000',
          currency: 'JPY',
          payee: 'Hotel Gracery',
          tags: [],
          memo: 'Room + breakfast',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026101564800202,
      date: '2026-10-15',
      kind: 'standard',
      status: 'cleared',
      project: 'Tokyo Autumn Trip',
      tags: [],
      memo: 'Tsukiji sushi & Suica top-up',
      postings: [
        {
          account: 'Assets:Cash:JPY',
          amount: '-14800',
          currency: 'JPY',
          payee: 'Sushi Dai',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '11800',
          currency: 'JPY',
          payee: 'Sushi Dai',
          tags: ['daily'],
          memo: 'Omakase lunch',
          autoTrading: false,
        },
        {
          account: 'Expenses:Transport:Transit',
          amount: '3000',
          currency: 'JPY',
          payee: 'JR East',
          tags: [],
          memo: 'Suica reload',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026102536000203,
      date: '2026-10-25',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'October payroll deposit',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '38500.00',
          currency: 'CNY',
          payee: 'Acme Tech Ltd',
          tags: [],
          memo: 'Net salary',
          autoTrading: false,
        },
        {
          account: 'Income:Salary',
          amount: '-38500.00',
          currency: 'CNY',
          payee: 'Acme Tech Ltd',
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026110132400301,
      date: '2026-11-01',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: ['shared/family'],
      memo: 'November apartment rent',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-9200.00',
          currency: 'CNY',
          payee: 'Landlord Chen',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Housing:Rent',
          amount: '9200.00',
          currency: 'CNY',
          payee: 'Landlord Chen',
          tags: ['daily'],
          memo: 'Nov 2026',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026110343200302,
      date: '2026-11-03',
      kind: 'standard',
      status: 'cleared',
      project: 'Home Renovation 2026',
      tags: ['shared/family'],
      memo: 'Renovation supplies & household groceries split',
      postings: [
        {
          account: 'Liabilities:Card:Chase',
          amount: '-120.50',
          currency: 'USD',
          payee: 'Costco',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Home:Supplies',
          amount: '40.00',
          currency: 'USD',
          payee: 'Costco',
          tags: ['materials'],
          memo: 'Putty & masking tape',
          autoTrading: false,
        },
        {
          account: 'Expenses:Food:Groceries',
          amount: '80.50',
          currency: 'USD',
          payee: 'Costco',
          tags: ['daily'],
          memo: 'Weekly pantry',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026110639600303,
      date: '2026-11-06',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: ['tax-deductible'],
      memo: 'Architecture advisory retainer (Nov)',
      postings: [
        {
          account: 'Assets:Bank:USD',
          amount: '2400.00',
          currency: 'USD',
          payee: 'Northstar Studio',
          tags: [],
          memo: 'Invoice #2026-11',
          autoTrading: false,
        },
        {
          account: 'Income:Consulting',
          amount: '-2400.00',
          currency: 'USD',
          payee: 'Northstar Studio',
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026110850400304,
      date: '2026-11-08',
      kind: 'standard',
      status: 'cleared',
      project: 'Home Renovation 2026',
      tags: [],
      memo: 'Oak desk lamp & acoustic panels',
      postings: [
        {
          account: 'Liabilities:Card:CMB',
          amount: '-2680.00',
          currency: 'CNY',
          payee: 'IKEA',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Home:Supplies',
          amount: '2680.00',
          currency: 'CNY',
          payee: 'IKEA',
          tags: ['materials'],
          memo: 'Study lighting & wall panels',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026111061200305,
      date: '2026-11-10',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Cloud servers & domain renewal',
      postings: [
        {
          account: 'Liabilities:Card:Chase',
          amount: '-68.40',
          currency: 'USD',
          payee: 'Cloudflare',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Tech:Cloud',
          amount: '48.40',
          currency: 'USD',
          payee: 'Fly.io',
          tags: ['reimbursable'],
          memo: 'Production compute',
          autoTrading: false,
        },
        {
          account: 'Expenses:Tech:Cloud',
          amount: '20.00',
          currency: 'USD',
          payee: 'Cloudflare',
          tags: [],
          memo: 'Domain renewals',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026111436420306,
      date: '2026-11-14',
      kind: 'exchange',
      status: 'cleared',
      project: null,
      tags: ['fx-transfer'],
      memo: 'USD to CNY conversion via Wise',
      postings: [
        {
          account: 'Assets:Bank:USD',
          amount: '-1000.00',
          currency: 'USD',
          payee: 'Wise',
          tags: [],
          memo: 'Wire out',
          autoTrading: false,
        },
        {
          account: 'Assets:Bank:CMB',
          amount: '7205.00',
          currency: 'CNY',
          payee: 'Wise',
          tags: [],
          memo: 'Settled CNY',
          autoTrading: false,
        },
        {
          account: 'Equity:Trading:USD',
          amount: '1000.00',
          currency: 'USD',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: true,
        },
        {
          account: 'Equity:Trading:CNY',
          amount: '-7205.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: true,
        },
      ],
    },
    {
      id: 2026111645000307,
      date: '2026-11-16',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: ['daily'],
      memo: 'Fresh market & specialty coffee beans',
      postings: [
        {
          account: 'Assets:Wallet:Alipay',
          amount: '-346.80',
          currency: 'CNY',
          payee: 'Hema Fresh',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Food:Groceries',
          amount: '258.80',
          currency: 'CNY',
          payee: 'Hema Fresh',
          tags: ['shared/family'],
          memo: 'Produce & seafood',
          autoTrading: false,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '88.00',
          currency: 'CNY',
          payee: 'Manner Coffee',
          tags: [],
          memo: 'Single-origin beans',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026111955200308,
      date: '2026-11-19',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Monthly metro & airport express passes',
      postings: [
        {
          account: 'Assets:Wallet:Alipay',
          amount: '-240.00',
          currency: 'CNY',
          payee: 'Shanghai Metro',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Transport:Transit',
          amount: '240.00',
          currency: 'CNY',
          payee: 'Shanghai Metro',
          tags: ['daily'],
          memo: null,
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026112266800309,
      date: '2026-11-22',
      kind: 'standard',
      status: 'cleared',
      project: 'Home Renovation 2026',
      tags: ['materials'],
      memo: 'Custom walnut shelving installation',
      postings: [
        {
          account: 'Liabilities:Card:CMB',
          amount: '-4850.00',
          currency: 'CNY',
          payee: 'CraftWood Studio',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Home:Supplies',
          amount: '4650.00',
          currency: 'CNY',
          payee: 'CraftWood Studio',
          tags: ['shared/family'],
          memo: 'Walnut boards',
          autoTrading: false,
        },
        {
          account: 'Expenses:Finance:Fees',
          amount: '200.00',
          currency: 'CNY',
          payee: 'Lalamove',
          tags: [],
          memo: 'Freight delivery',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026112536000310,
      date: '2026-11-25',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'November payroll deposit',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '38500.00',
          currency: 'CNY',
          payee: 'Acme Tech Ltd',
          tags: [],
          memo: 'Net salary',
          autoTrading: false,
        },
        {
          account: 'Income:Salary',
          amount: '-38500.00',
          currency: 'CNY',
          payee: 'Acme Tech Ltd',
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026112641000311,
      date: '2026-11-26',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Monthly ETF dollar-cost averaging',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-15000.00',
          currency: 'CNY',
          payee: 'ChinaAMC',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Broker:IndexFund',
          amount: '15000.00',
          currency: 'CNY',
          payee: 'ChinaAMC',
          tags: [],
          memo: 'CSI 300 Index',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026112770200312,
      date: '2026-11-27',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: ['shared/family'],
      memo: 'Weekend bistro dinner',
      postings: [
        {
          account: 'Liabilities:Card:CMB',
          amount: '-528.00',
          currency: 'CNY',
          payee: 'Bistro Le Petit',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '528.00',
          currency: 'CNY',
          payee: 'Bistro Le Petit',
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026112839000313,
      date: '2026-11-28',
      kind: 'standard',
      status: 'pending',
      project: null,
      tags: ['reimbursable'],
      memo: 'Team offsite lunch (awaiting receipt settlement)',
      postings: [
        {
          account: 'Liabilities:Card:Chase',
          amount: '-145.00',
          currency: 'USD',
          payee: 'Blue Bottle & Tartine',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '145.00',
          currency: 'USD',
          payee: 'Blue Bottle & Tartine',
          tags: [],
          memo: 'Pending reimbursement',
          autoTrading: false,
        },
      ],
    },
    {
      id: 2026112861000314,
      date: '2026-11-28',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Money market savings interest',
      postings: [
        {
          account: 'Assets:Bank:USD',
          amount: '42.18',
          currency: 'USD',
          payee: 'Mercury Savings',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Income:Interest',
          amount: '-42.18',
          currency: 'USD',
          payee: 'Mercury Savings',
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    },
  ];
}

function buildInitialBalanceAssertions(): BalanceAssertionRecord[] {
  return [
    {
      id: 2026112878912441,
      date: '2026-11-28',
      account: 'Assets:Bank:CMB',
      amount: '228005.00',
      currency: 'CNY',
    },
    {
      id: 2026112878912442,
      date: '2026-11-28',
      account: 'Liabilities:Card:Chase',
      amount: '-333.90',
      currency: 'USD',
    },
  ];
}

export class DemoLedgerBackend implements LedgerApi {
  readonly mode = 'demo' as const;

  private displayCurrency = 'CNY';
  private workspacePath = '~/Finances/personal-ledger (Demo)';
  private snapshotVersion = 1;
  private accounts: AccountDto[] = buildInitialAccounts();
  private projects: ProjectDto[] = buildInitialProjects();
  private tags: TagDto[] = buildInitialTags();
  private fxQuotes: FxQuote[] = buildInitialFxQuotes();
  private transactions: TransactionDto[] = buildInitialTransactions();
  private balanceAssertions: BalanceAssertionRecord[] = buildInitialBalanceAssertions();
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private healthMode: DemoHealthMode = 'healthy';
  private listeners = new Set<{
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
  }>();

  setDemoHealthMode(mode: DemoHealthMode): void {
    this.healthMode = mode;
    const health = this.computeHealth();
    for (const l of this.listeners) {
      l.onValidityChanged?.(health);
    }
  }

  getDemoHealthMode(): DemoHealthMode {
    return this.healthMode;
  }

  private allUsedIds(): Set<EntityId> {
    const used = new Set<EntityId>();
    for (const tx of this.transactions) used.add(tx.id);
    for (const bal of this.balanceAssertions) used.add(bal.id);
    return used;
  }

  private emitSnapshot(): void {
    const evt: SnapshotPublishedEvent = { snapshotVersion: this.snapshotVersion };
    for (const l of this.listeners) {
      l.onSnapshotPublished?.(evt);
    }
  }

  private computeHealth(): WorkspaceHealthDto {
    const diagnostics: DiagnosticDto[] = [];

    for (const status of this.evaluateAllBalanceAssertions()) {
      if (!status.passed) {
        diagnostics.push({
          code: 'BALANCE_ASSERTION_FAILED',
          severity: 'error',
          file: `journals/${status.date.slice(0, 7)}.toml`,
          message: `Balance assertion on ${status.account} (${status.date}): expected ${status.expected} ${status.currency}, actual ${status.actual} ${status.currency} (diff ${status.difference}).`,
          entityId: status.id,
        });
      }
    }

    if (this.healthMode === 'sync-conflict') {
      return {
        isValid: true,
        usingLkg: false,
        mutationsLocked: false,
        syncConflictFiles: ['journals/2026-11.sync-conflict-20261129-094211-MACBOOK.toml'],
        diagnostics: [
          {
            code: 'SYNC_CONFLICT_DETECTED',
            severity: 'warning',
            file: 'journals/2026-11.sync-conflict-20261129-094211-MACBOOK.toml',
            message:
              'Cloud sync conflict copy detected and excluded from ledger calculation. Review and remove the conflict file.',
            entityId: null,
          },
          ...diagnostics,
        ],
      };
    }

    if (this.healthMode === 'lkg-invalid') {
      return {
        isValid: false,
        usingLkg: true,
        mutationsLocked: true,
        syncConflictFiles: [],
        diagnostics: [
          {
            code: 'TOML_PARSE_ERROR',
            severity: 'error',
            file: 'journals/2026-11.toml',
            message:
              'External edit introduced malformed TOML at line 42 (`amount = 120.50` must be quoted string). Viewing Last Known Good snapshot (read-only); writes & auto-balance are locked until fixed.',
            entityId: null,
          },
          ...diagnostics,
        ],
      };
    }

    return {
      isValid: true,
      usingLkg: false,
      mutationsLocked: false,
      syncConflictFiles: [],
      diagnostics,
    };
  }

  private getAccountMap(): Map<string, AccountDto> {
    return new Map(this.accounts.map((a) => [a.name, a]));
  }

  private getProjectSet(): Set<string> {
    return new Set(this.projects.map((p) => p.name));
  }

  private computeBalancesUpTo(
    asOfDate: IsoDate,
    txList: readonly TransactionDto[] = this.transactions,
  ): Map<string, Map<string, ExactDecimal>> {
    const sorted = [...txList].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    const balances = new Map<string, Map<string, ExactDecimal>>();
    for (const tx of sorted) {
      if (tx.date > asOfDate) break;
      for (const p of tx.postings) {
        const parsed = parsePostingAmount(p.amount);
        if (!parsed) continue;
        let accMap = balances.get(p.account);
        if (!accMap) {
          accMap = new Map();
          balances.set(p.account, accMap);
        }
        addBalanceMap(accMap, p.currency, parsed.sum);
      }
    }
    return balances;
  }

  private evaluateAllBalanceAssertions(
    txList: readonly TransactionDto[] = this.transactions,
    balanceList: readonly BalanceAssertionRecord[] = this.balanceAssertions,
  ): BalanceAssertionStatusDto[] {
    const sortedTxs = [...txList].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    const sortedBalances = [...balanceList].sort(
      (a, b) => a.date.localeCompare(b.date) || a.id - b.id,
    );

    const running = new Map<string, Map<string, ExactDecimal>>();
    let txCursor = 0;
    const results: BalanceAssertionStatusDto[] = [];

    for (const bal of sortedBalances) {
      while (txCursor < sortedTxs.length && sortedTxs[txCursor]!.date <= bal.date) {
        const tx = sortedTxs[txCursor]!;
        for (const p of tx.postings) {
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          let accMap = running.get(p.account);
          if (!accMap) {
            accMap = new Map();
            running.set(p.account, accMap);
          }
          addBalanceMap(accMap, p.currency, parsed.sum);
        }
        txCursor++;
      }

      const expectedRes = parseExactDecimalResult(bal.amount);
      if (!expectedRes.ok) {
        throw new Error(expectedRes.message);
      }
      const expected = expectedRes.value;
      const actual = running.get(bal.account)?.get(bal.currency) ?? ZERO_DECIMAL;
      const diff = subExact(actual, expected);
      const passed = compareExact(actual, expected) === 0;
      const minDec = defaultDisplayDecimals(bal.currency);

      results.push({
        id: bal.id,
        date: bal.date,
        account: bal.account,
        currency: bal.currency,
        expected: formatExactDecimal(expected, Math.max(expected.scale, minDec)),
        actual: formatExactDecimal(actual, Math.max(actual.scale, minDec)),
        difference: formatExactDecimal(diff, Math.max(diff.scale, minDec)),
        passed,
      });
    }

    return results;
  }

  private lookupFxQuote(currency: string, asOfDate: IsoDate): FxQuote | null {
    let best: FxQuote | null = null;
    for (const q of this.fxQuotes) {
      if (q.base === currency && q.quote === this.displayCurrency && q.date <= asOfDate) {
        if (!best || q.date > best.date) {
          best = q;
        }
      }
    }
    return best;
  }

  private valueCurrencyMap(
    rawMap: Map<string, ExactDecimal>,
    asOfDate: IsoDate,
    negateForDisplay: boolean,
  ): ValuedTotalDto {
    const targetScale = defaultDisplayDecimals(this.displayCurrency);
    const nativeBreakdown = mapToSortedCurrencyAmounts(rawMap, negateForDisplay);

    let total: ExactDecimal = ZERO_DECIMAL;
    let valuedCount = 0;
    const missingCurrencies: string[] = [];
    const staleCurrencies: string[] = [];
    let oldestQuoteDate: IsoDate | null = null;

    // Operate directly on ExactDecimal values from rawMap (never re-parse padded strings, P1.4)
    const sortedEntries = [...rawMap.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [currency, rawVal] of sortedEntries) {
      if (isZeroExact(rawVal)) continue;
      const adjusted = negateForDisplay ? negExact(rawVal) : rawVal;

      if (currency === this.displayCurrency) {
        // Apply display banker's rounding consistently to base currency as well (§6.2)
        const roundedBase = roundDisplayDecimal(adjusted, targetScale);
        total = addExact(total, roundedBase);
        valuedCount++;
        continue;
      }

      const quote = this.lookupFxQuote(currency, asOfDate);
      if (!quote) {
        missingCurrencies.push(currency);
        continue;
      }

      const convertedWire = convertDisplayFx(formatExactDecimal(adjusted), quote.rate, targetScale);
      const convertedRes = parseExactDecimalResult(convertedWire);
      if (!convertedRes.ok) {
        throw new DecimalOverflowError(convertedRes.message);
      }
      total = addExact(total, convertedRes.value);
      valuedCount++;

      if (!oldestQuoteDate || quote.date < oldestQuoteDate) {
        oldestQuoteDate = quote.date;
      }
      if (daysBetweenIso(quote.date, asOfDate) > STALE_FX_DAYS) {
        staleCurrencies.push(currency);
      }
    }

    let status: ValuationStatus = 'complete';
    if (missingCurrencies.length > 0 && valuedCount === 0) {
      status = 'unvalued';
    } else if (missingCurrencies.length > 0) {
      status = 'partial';
    } else if (staleCurrencies.length > 0) {
      status = 'stale';
    }

    return {
      displayCurrency: this.displayCurrency,
      amount: status === 'unvalued' ? null : formatExactDecimal(total, targetScale),
      status,
      oldestQuoteDate,
      missingCurrencies: [...new Set(missingCurrencies)].sort(),
      staleCurrencies: [...new Set(staleCurrencies)].sort(),
      nativeBreakdown,
    };
  }

  async getWorkspaceSummary(): Promise<WorkspaceSummaryDto> {
    const topUndo = this.undoStack[this.undoStack.length - 1] ?? null;
    const topRedo = this.redoStack[this.redoStack.length - 1] ?? null;
    return {
      workspacePath: this.workspacePath,
      displayCurrency: this.displayCurrency,
      snapshotVersion: this.snapshotVersion,
      txCount: this.transactions.length,
      balanceAssertionCount: this.balanceAssertions.length,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoLabel: topUndo?.label ?? null,
      redoLabel: topRedo?.label ?? null,
      ownerMode: false,
      ownerEmojis: {},
      health: this.computeHealth(),
    };
  }

  private hasSlicePredicates(f: RegisterFilter | null | undefined): boolean {
    if (!f) return false;
    return Boolean(
      f.accountPrefix ||
      f.project ||
      f.tag ||
      f.payee ||
      f.link ||
      f.status ||
      f.kind ||
      (f.search && f.search.trim()),
    );
  }

  private monthEndIso(year: number, month: number): IsoDate {
    const d = new Date(Date.UTC(year, month, 0));
    const y = String(d.getUTCFullYear()).padStart(4, '0');
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  private stepYearMonth(
    year: number,
    month: number,
    delta: number,
  ): { year: number; month: number } {
    const total = year * 12 + (month - 1) + delta;
    const nextYear = Math.floor(total / 12);
    const nextMonth = (((total % 12) + 12) % 12) + 1;
    return { year: nextYear, month: nextMonth };
  }

  private dashboardMonthWindow(
    endDate: IsoDate,
    dateFrom: IsoDate | null,
  ): { year: number; month: number; label: string; start: IsoDate; end: IsoDate }[] {
    const [endYStr, endMStr] = endDate.split('-');
    const endY = Number(endYStr);
    const endM = Number(endMStr);
    const makeEntry = (y: number, m: number) => ({
      year: y,
      month: m,
      label: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`,
      start: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`,
      end: this.monthEndIso(y, m),
    });

    if (dateFrom && dateFrom <= endDate) {
      const [startYStr, startMStr] = dateFrom.split('-');
      let cur = { year: Number(startYStr), month: Number(startMStr) };
      const out: ReturnType<typeof makeEntry>[] = [];
      while (cur.year < endY || (cur.year === endY && cur.month <= endM)) {
        out.push(makeEntry(cur.year, cur.month));
        cur = this.stepYearMonth(cur.year, cur.month, 1);
      }
      return out.length > 12 ? out.slice(out.length - 12) : out;
    }

    const out: ReturnType<typeof makeEntry>[] = [];
    for (let offset = 5; offset >= 0; offset--) {
      const ym = this.stepYearMonth(endY, endM, -offset);
      out.push(makeEntry(ym.year, ym.month));
    }
    return out;
  }

  private computeFilteredPostingBalances(filter: RegisterFilter): {
    balances: Map<string, Map<string, ExactDecimal>>;
    touched: Set<string>;
    matchedTxCount: number;
  } {
    const balances = new Map<string, Map<string, ExactDecimal>>();
    const touched = new Set<string>();
    let matchedTxCount = 0;

    for (const tx of this.transactions) {
      if (!this.matchesTxFilter(tx, filter)) continue;
      matchedTxCount++;
      for (const p of tx.postings) {
        if (!this.matchesPostingFilter(tx, p, filter)) continue;
        touched.add(p.account);
        const parsed = parsePostingAmount(p.amount);
        if (!parsed) continue;
        let currMap = balances.get(p.account);
        if (!currMap) {
          currMap = new Map();
          balances.set(p.account, currMap);
        }
        addBalanceMap(currMap, p.currency, parsed.sum);
      }
    }

    for (const [acc, currMap] of balances.entries()) {
      for (const [c, v] of currMap.entries()) {
        if (isZeroExact(v)) currMap.delete(c);
      }
      if (currMap.size === 0) balances.delete(acc);
    }

    return { balances, touched, matchedTxCount };
  }

  private buildCategoryBreakdown(
    balances: Map<string, Map<string, ExactDecimal>>,
    targetRoot: AccountRootType,
    asOfDate: IsoDate,
    limit = 8,
  ): DashboardCategoryItemDto[] {
    const negate = DISPLAY_NEGATED_ROOTS.has(targetRoot);
    const ranked: { val: ExactDecimal | null; dto: DashboardCategoryItemDto }[] = [];

    for (const [account, currMap] of balances.entries()) {
      if (currMap.size === 0) continue;
      if (rootFromAccountName(account) !== targetRoot) continue;
      const total = this.valueCurrencyMap(currMap, asOfDate, negate);
      if (total.nativeBreakdown.length === 0) continue;
      const parsedVal = total.amount !== null ? parseExactDecimal(total.amount) : null;
      if (parsedVal !== null && !isPositiveExact(parsedVal)) continue;

      const colonIdx = account.indexOf(':');
      const label = colonIdx >= 0 ? account.slice(colonIdx + 1) : account;
      ranked.push({
        val: parsedVal,
        dto: { account, label, total },
      });
    }

    ranked.sort((a, b) => {
      if (a.val !== null && b.val !== null) {
        const cmp = compareExact(b.val, a.val);
        if (cmp !== 0) return cmp;
        return a.dto.account.localeCompare(b.dto.account);
      }
      if (a.val !== null) return -1;
      if (b.val !== null) return 1;
      return a.dto.account.localeCompare(b.dto.account);
    });

    return ranked.slice(0, limit).map((r) => r.dto);
  }

  private reconcileNetWorthValued(
    assets: ValuedTotalDto,
    liabilities: ValuedTotalDto,
    netWorthRaw: Map<string, ExactDecimal>,
    asOfDate: IsoDate,
  ): ValuedTotalDto {
    const netWorthFromNet = this.valueCurrencyMap(netWorthRaw, asOfDate, false);
    const targetScale = defaultDisplayDecimals(this.displayCurrency);
    if (
      netWorthFromNet.status !== 'unvalued' &&
      assets.status !== 'unvalued' &&
      liabilities.status !== 'unvalued' &&
      assets.missingCurrencies.length === netWorthFromNet.missingCurrencies.length &&
      liabilities.missingCurrencies.length === netWorthFromNet.missingCurrencies.length &&
      assets.amount !== null &&
      liabilities.amount !== null
    ) {
      return {
        ...netWorthFromNet,
        amount: formatExactDecimal(
          subExact(parseExactDecimal(assets.amount)!, parseExactDecimal(liabilities.amount)!),
          targetScale,
        ),
      };
    }
    return netWorthFromNet;
  }

  async getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
  }): Promise<OverviewDto> {
    const filter = params?.filter ?? null;
    const hasSlice = this.hasSlicePredicates(filter);
    const filterDateFrom = filter?.dateFrom ?? null;
    const asOfDate = filter?.dateTo ?? params?.asOfDate ?? todayIso();

    let month: string;
    let periodFrom: IsoDate | null;
    let periodTo: IsoDate;

    if (filterDateFrom) {
      month = currentMonthIso(asOfDate);
      periodFrom = filterDateFrom;
      periodTo = asOfDate;
    } else if (hasSlice) {
      month = currentMonthIso(asOfDate);
      periodFrom = null;
      periodTo = asOfDate;
    } else {
      month = params?.month ?? currentMonthIso(asOfDate);
      const [yStr, mStr] = month.split('-');
      const mStart = `${yStr}-${mStr}-01`;
      const mEnd = this.monthEndIso(Number(yStr), Number(mStr));
      periodFrom = mStart;
      periodTo = mEnd < asOfDate ? mEnd : asOfDate;
    }

    const assetsRaw = new Map<string, ExactDecimal>();
    const liabilitiesRaw = new Map<string, ExactDecimal>();
    const netWorthRaw = new Map<string, ExactDecimal>();
    const monthlyIncomeRaw = new Map<string, ExactDecimal>();
    const monthlyExpensesRaw = new Map<string, ExactDecimal>();
    const monthlySavingsRaw = new Map<string, ExactDecimal>();

    let matchedTxCount = 0;
    let topExpenses: DashboardCategoryItemDto[] = [];
    let assetAllocation: DashboardCategoryItemDto[] = [];

    if (!hasSlice) {
      const balances = this.computeBalancesUpTo(asOfDate);
      for (const [accName, currMap] of balances.entries()) {
        const root = rootFromAccountName(accName);
        if (root === 'assets') {
          for (const [c, v] of currMap.entries()) {
            addBalanceMap(assetsRaw, c, v);
            addBalanceMap(netWorthRaw, c, v);
          }
        } else if (root === 'liabilities') {
          for (const [c, v] of currMap.entries()) {
            addBalanceMap(liabilitiesRaw, c, v);
            addBalanceMap(netWorthRaw, c, v);
          }
        }
      }

      const periodAccountActivity = new Map<string, Map<string, ExactDecimal>>();
      for (const tx of this.transactions) {
        if ((!filterDateFrom || tx.date >= filterDateFrom) && tx.date <= asOfDate) {
          matchedTxCount++;
        }
        if (periodFrom && tx.date < periodFrom) continue;
        if (tx.date > periodTo) continue;
        for (const p of tx.postings) {
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          let accMap = periodAccountActivity.get(p.account);
          if (!accMap) {
            accMap = new Map();
            periodAccountActivity.set(p.account, accMap);
          }
          addBalanceMap(accMap, p.currency, parsed.sum);
          const root = rootFromAccountName(p.account);
          if (root === 'income') {
            addBalanceMap(monthlyIncomeRaw, p.currency, parsed.sum);
            addBalanceMap(monthlySavingsRaw, p.currency, negExact(parsed.sum));
          } else if (root === 'expenses') {
            addBalanceMap(monthlyExpensesRaw, p.currency, parsed.sum);
            addBalanceMap(monthlySavingsRaw, p.currency, negExact(parsed.sum));
          }
        }
      }

      topExpenses = this.buildCategoryBreakdown(periodAccountActivity, 'expenses', asOfDate, 8);
      assetAllocation = this.buildCategoryBreakdown(balances, 'assets', asOfDate, 8);
    } else {
      const effFilter: RegisterFilter = {
        ...(filter as RegisterFilter),
        dateFrom: filterDateFrom,
        dateTo: filter?.dateTo ?? null,
      };
      const slice = this.computeFilteredPostingBalances(effFilter);
      matchedTxCount = slice.matchedTxCount;

      for (const [accName, currMap] of slice.balances.entries()) {
        const root = rootFromAccountName(accName);
        if (root === 'assets') {
          for (const [c, v] of currMap.entries()) {
            addBalanceMap(assetsRaw, c, v);
            addBalanceMap(netWorthRaw, c, v);
          }
        } else if (root === 'liabilities') {
          for (const [c, v] of currMap.entries()) {
            addBalanceMap(liabilitiesRaw, c, v);
            addBalanceMap(netWorthRaw, c, v);
          }
        } else if (root === 'income') {
          for (const [c, v] of currMap.entries()) {
            addBalanceMap(monthlyIncomeRaw, c, v);
            addBalanceMap(monthlySavingsRaw, c, negExact(v));
          }
        } else if (root === 'expenses') {
          for (const [c, v] of currMap.entries()) {
            addBalanceMap(monthlyExpensesRaw, c, v);
            addBalanceMap(monthlySavingsRaw, c, negExact(v));
          }
        }
      }

      topExpenses = this.buildCategoryBreakdown(slice.balances, 'expenses', asOfDate, 8);
      assetAllocation = this.buildCategoryBreakdown(slice.balances, 'assets', asOfDate, 8);
    }

    const assets = this.valueCurrencyMap(assetsRaw, asOfDate, false);
    const liabilities = this.valueCurrencyMap(liabilitiesRaw, asOfDate, true);
    const netWorth = this.reconcileNetWorthValued(assets, liabilities, netWorthRaw, asOfDate);

    const monthlyIncome = this.valueCurrencyMap(monthlyIncomeRaw, asOfDate, true);
    const monthlyExpenses = this.valueCurrencyMap(monthlyExpensesRaw, asOfDate, false);
    const monthlyNetSavings = combineValuationStatus(
      monthlyIncome,
      monthlyExpenses,
      this.displayCurrency,
      mapToSortedCurrencyAmounts(monthlySavingsRaw, false),
      (inc, exp) => subExact(inc, exp),
    );

    // Monthly series (6 months by default, up to 12 when dateFrom spans more)
    const monthWindow = this.dashboardMonthWindow(asOfDate, filterDateFrom);
    const monthlySeries: DashboardMonthPointDto[] = monthWindow.map((mw) => {
      const mFrom = filterDateFrom && filterDateFrom > mw.start ? filterDateFrom : mw.start;
      const mTo = mw.end < asOfDate ? mw.end : asOfDate;
      const mIncRaw = new Map<string, ExactDecimal>();
      const mExpRaw = new Map<string, ExactDecimal>();
      const mSavRaw = new Map<string, ExactDecimal>();
      const mAssetsRaw = new Map<string, ExactDecimal>();
      const mLiabRaw = new Map<string, ExactDecimal>();
      const mNwRaw = new Map<string, ExactDecimal>();

      if (mFrom <= mTo) {
        if (!hasSlice) {
          for (const tx of this.transactions) {
            if (tx.date < mFrom || tx.date > mTo) continue;
            for (const p of tx.postings) {
              const parsed = parsePostingAmount(p.amount);
              if (!parsed) continue;
              const root = rootFromAccountName(p.account);
              if (root === 'income') {
                addBalanceMap(mIncRaw, p.currency, parsed.sum);
                addBalanceMap(mSavRaw, p.currency, negExact(parsed.sum));
              } else if (root === 'expenses') {
                addBalanceMap(mExpRaw, p.currency, parsed.sum);
                addBalanceMap(mSavRaw, p.currency, negExact(parsed.sum));
              }
            }
          }
          const bals = this.computeBalancesUpTo(mTo);
          for (const [accName, currMap] of bals.entries()) {
            const root = rootFromAccountName(accName);
            if (root === 'assets') {
              for (const [c, v] of currMap.entries()) {
                addBalanceMap(mAssetsRaw, c, v);
                addBalanceMap(mNwRaw, c, v);
              }
            } else if (root === 'liabilities') {
              for (const [c, v] of currMap.entries()) {
                addBalanceMap(mLiabRaw, c, v);
                addBalanceMap(mNwRaw, c, v);
              }
            }
          }
        } else {
          const mSlice = this.computeFilteredPostingBalances({
            ...(filter as RegisterFilter),
            dateFrom: mFrom,
            dateTo: mTo,
          });
          for (const [accName, currMap] of mSlice.balances.entries()) {
            const root = rootFromAccountName(accName);
            if (root === 'income') {
              for (const [c, v] of currMap.entries()) {
                addBalanceMap(mIncRaw, c, v);
                addBalanceMap(mSavRaw, c, negExact(v));
              }
            } else if (root === 'expenses') {
              for (const [c, v] of currMap.entries()) {
                addBalanceMap(mExpRaw, c, v);
                addBalanceMap(mSavRaw, c, negExact(v));
              }
            } else if (root === 'assets') {
              for (const [c, v] of currMap.entries()) {
                addBalanceMap(mAssetsRaw, c, v);
                addBalanceMap(mNwRaw, c, v);
              }
            } else if (root === 'liabilities') {
              for (const [c, v] of currMap.entries()) {
                addBalanceMap(mLiabRaw, c, v);
                addBalanceMap(mNwRaw, c, v);
              }
            }
          }
        }
      }

      const incV = this.valueCurrencyMap(mIncRaw, mTo, true);
      const expV = this.valueCurrencyMap(mExpRaw, mTo, false);
      const savV = combineValuationStatus(
        incV,
        expV,
        this.displayCurrency,
        mapToSortedCurrencyAmounts(mSavRaw, false),
        (inc, exp) => subExact(inc, exp),
      );
      const aV = this.valueCurrencyMap(mAssetsRaw, mTo, false);
      const lV = this.valueCurrencyMap(mLiabRaw, mTo, true);
      const nwV = this.reconcileNetWorthValued(aV, lV, mNwRaw, mTo);

      return {
        month: mw.label,
        income: incV,
        expenses: expV,
        netSavings: savV,
        netWorth: nwV,
      };
    });

    // Attention metrics: pending transaction count & failed assertions in active scope
    let pendingTxCount = 0;
    if (filter?.status !== 'cleared') {
      const pendingFilter: RegisterFilter = {
        dateFrom: filterDateFrom,
        dateTo: asOfDate,
        accountPrefix: filter?.accountPrefix ?? null,
        project: filter?.project ?? null,
        tag: filter?.tag ?? null,
        tagScope: filter?.tagScope ?? 'effective',
        payee: filter?.payee ?? null,
        link: filter?.link ?? null,
        status: 'pending',
        kind: filter?.kind ?? null,
        search: filter?.search ?? null,
      };
      for (const tx of this.transactions) {
        if (this.matchesTxFilter(tx, pendingFilter)) pendingTxCount++;
      }
    }

    const allowAssertions =
      !filter ||
      (!filter.project &&
        !filter.tag &&
        !filter.payee &&
        !filter.link &&
        !filter.status &&
        !filter.kind);
    const failedAssertions = allowAssertions
      ? this.evaluateAllBalanceAssertions().filter((a) => {
          if (a.passed || a.date > asOfDate) return false;
          if (
            filter?.accountPrefix &&
            a.account !== filter.accountPrefix &&
            !a.account.startsWith(`${filter.accountPrefix}:`)
          ) {
            return false;
          }
          if (filter?.search && filter.search.trim()) {
            const q = filter.search.trim().toLowerCase();
            const hay = `balance assertion ${a.account} ${a.currency} ${a.expected}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
      : [];

    const allTotals = [assets, liabilities, netWorth, monthlyIncome, monthlyExpenses];
    const missingFxCurrencies = [...new Set(allTotals.flatMap((t) => t.missingCurrencies))].sort();
    const staleFxCurrencies = [...new Set(allTotals.flatMap((t) => t.staleCurrencies))].sort();
    let oldestFxDate: IsoDate | null = null;
    for (const t of allTotals) {
      if (t.oldestQuoteDate && (!oldestFxDate || t.oldestQuoteDate < oldestFxDate)) {
        oldestFxDate = t.oldestQuoteDate;
      }
    }

    let fxCoverageStatus: ValuationStatus = 'complete';
    if (allTotals.some((t) => t.status === 'unvalued')) {
      fxCoverageStatus = 'unvalued';
    } else if (missingFxCurrencies.length > 0) {
      fxCoverageStatus = 'partial';
    } else if (staleFxCurrencies.length > 0) {
      fxCoverageStatus = 'stale';
    }

    const fxQuotes: FxQuoteDisplayDto[] = this.collectWorkspaceForeignCurrencies().map(
      (currency) => {
        const quote = this.lookupFxQuote(currency, asOfDate);
        if (!quote) {
          return { currency, rate: null, quoteDate: null, isStale: false };
        }
        return {
          currency,
          rate: quote.rate,
          quoteDate: quote.date,
          isStale: daysBetweenIso(quote.date, asOfDate) > STALE_FX_DAYS,
        };
      },
    );

    return {
      asOfDate,
      month,
      displayCurrency: this.displayCurrency,
      assets,
      liabilities,
      netWorth,
      monthlyIncome,
      monthlyExpenses,
      monthlyNetSavings,
      fxCoverageStatus,
      oldestFxDate,
      missingFxCurrencies,
      staleFxCurrencies,
      fxQuotes,
      isFiltered: hasSlice,
      matchedTxCount,
      periodFrom,
      periodTo,
      monthlySeries,
      topExpenses,
      assetAllocation,
      pendingTxCount,
      failedAssertions,
    };
  }

  private collectWorkspaceForeignCurrencies(): string[] {
    const currencies = new Set<string>();
    for (const tx of this.transactions) {
      for (const p of tx.postings) {
        if (p.currency !== this.displayCurrency && isValidCurrencyCode(p.currency)) {
          currencies.add(p.currency);
        }
      }
    }
    for (const ba of this.balanceAssertions) {
      if (ba.currency !== this.displayCurrency && isValidCurrencyCode(ba.currency)) {
        currencies.add(ba.currency);
      }
    }
    for (const acc of this.accounts) {
      for (const ccy of acc.allowedCurrencies) {
        if (ccy !== this.displayCurrency && isValidCurrencyCode(ccy)) {
          currencies.add(ccy);
        }
      }
    }
    return [...currencies].sort();
  }

  async getAccountTree(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
  }): Promise<AccountTreeNodeDto[]> {
    const filter = params?.filter ?? null;
    const hasSlice = this.hasSlicePredicates(filter);
    const asOfDate = filter?.dateTo ?? params?.asOfDate ?? todayIso();

    let balances: Map<string, Map<string, ExactDecimal>>;
    let touchedAccounts: Set<string> | null = null;
    let includeAssertions = true;

    if (!filter) {
      balances = this.computeBalancesUpTo(asOfDate);
    } else if (!hasSlice) {
      const upper: IsoDate = filter.dateTo ?? '9999-12-31';
      if (filter.dateFrom) {
        balances = new Map();
        for (const tx of this.transactions) {
          if (tx.date < filter.dateFrom || tx.date > upper) continue;
          for (const p of tx.postings) {
            const parsed = parsePostingAmount(p.amount);
            if (!parsed) continue;
            let currMap = balances.get(p.account);
            if (!currMap) {
              currMap = new Map();
              balances.set(p.account, currMap);
            }
            addBalanceMap(currMap, p.currency, parsed.sum);
          }
        }
        for (const [acc, currMap] of balances.entries()) {
          for (const [c, v] of currMap.entries()) {
            if (isZeroExact(v)) currMap.delete(c);
          }
          if (currMap.size === 0) balances.delete(acc);
        }
      } else {
        balances = this.computeBalancesUpTo(upper);
      }
    } else {
      const slice = this.computeFilteredPostingBalances(filter);
      balances = slice.balances;
      touchedAccounts = slice.touched;
      includeAssertions =
        !filter.project &&
        !filter.tag &&
        !filter.payee &&
        !filter.link &&
        !filter.status &&
        !filter.kind &&
        !(filter.search && filter.search.trim());
    }

    const accountMap = this.getAccountMap();
    const assertionStatuses = includeAssertions
      ? this.evaluateAllBalanceAssertions().filter((a) => a.date <= asOfDate)
      : [];

    const latestAssertionByAccount = new Map<string, BalanceAssertionStatusDto>();
    for (const a of assertionStatuses) {
      latestAssertionByAccount.set(a.account, a);
    }

    const allAccountNames = new Set<string>();
    if (touchedAccounts) {
      for (const name of touchedAccounts) allAccountNames.add(name);
    } else {
      for (const a of this.accounts) allAccountNames.add(a.name);
      for (const name of balances.keys()) allAccountNames.add(name);
    }

    interface MutableNode {
      name: string;
      segment: string;
      rootType: AccountRootType;
      isVirtual: boolean;
      isClosed: boolean;
      openDate: IsoDate | null;
      closeDate: IsoDate | null;
      allowedCurrencies: string[];
      directMap: Map<string, ExactDecimal>;
      rollupMap: Map<string, ExactDecimal>;
      latestAssertion: BalanceAssertionStatusDto | null;
      children: Map<string, MutableNode>;
    }

    const roots = new Map<AccountRootType, MutableNode>();
    for (const rootType of ROOT_ORDER) {
      const label = ROOT_LABEL[rootType];
      roots.set(rootType, {
        name: label,
        segment: label,
        rootType,
        isVirtual: true,
        isClosed: false,
        openDate: null,
        closeDate: null,
        allowedCurrencies: [],
        directMap: new Map(),
        rollupMap: new Map(),
        latestAssertion: null,
        children: new Map(),
      });
    }

    for (const fullName of allAccountNames) {
      const parts = fullName.split(':');
      const rootType = rootFromAccountName(fullName);
      let cursor = roots.get(rootType)!;
      let pathAcc = ROOT_LABEL[rootType];

      for (let i = 1; i < parts.length; i++) {
        const seg = parts[i]!;
        pathAcc = `${pathAcc}:${seg}`;
        let child = cursor.children.get(seg);
        if (!child) {
          const def = accountMap.get(pathAcc);
          child = {
            name: pathAcc,
            segment: seg,
            rootType,
            isVirtual: !def && !pathAcc.startsWith(TRADING_PREFIX),
            isClosed: Boolean(def?.closeDate && def.closeDate <= asOfDate),
            openDate: def?.openDate ?? null,
            closeDate: def?.closeDate ?? null,
            allowedCurrencies: def?.allowedCurrencies ?? [],
            directMap: new Map(),
            rollupMap: new Map(),
            latestAssertion: latestAssertionByAccount.get(pathAcc) ?? null,
            children: new Map(),
          };
          cursor.children.set(seg, child);
        }
        cursor = child;
      }

      const directBal = balances.get(fullName);
      if (directBal) {
        for (const [c, v] of directBal.entries()) {
          addBalanceMap(cursor.directMap, c, v);
        }
      }
    }

    const finalize = (node: MutableNode): AccountTreeNodeDto => {
      const childDtos = [...node.children.values()]
        .sort((a, b) => a.segment.localeCompare(b.segment))
        .map((c) => finalize(c));

      for (const [c, v] of node.directMap.entries()) {
        addBalanceMap(node.rollupMap, c, v);
      }
      for (const child of node.children.values()) {
        for (const [c, v] of child.rollupMap.entries()) {
          addBalanceMap(node.rollupMap, c, v);
        }
      }

      const negateDisplay = DISPLAY_NEGATED_ROOTS.has(node.rootType);
      return {
        name: node.name,
        segment: node.segment,
        rootType: node.rootType,
        isVirtual: node.isVirtual,
        isClosed: node.isClosed,
        openDate: node.openDate,
        closeDate: node.closeDate,
        allowedCurrencies: node.allowedCurrencies,
        directBalances: mapToSortedCurrencyAmounts(node.directMap, false),
        rollupBalances: mapToSortedCurrencyAmounts(node.rollupMap, false),
        displayRollupBalances: mapToSortedCurrencyAmounts(node.rollupMap, negateDisplay),
        latestAssertion: node.latestAssertion,
        children: childDtos,
      };
    };

    return ROOT_ORDER.map((r) => finalize(roots.get(r)!));
  }

  async queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    const { filter, offset, limit, sortDirection } = request;
    const assertionStatuses = this.evaluateAllBalanceAssertions();

    interface SortableRow {
      date: IsoDate;
      kindOrder: number; // Tx(1) < Balance(2)
      id: EntityId;
      row: RegisterRowDto;
    }

    const combined: SortableRow[] = [];

    const account = filter.accountPrefix;
    const totals = new Map<string, ExactDecimal>();
    const history = account
      ? [...this.transactions].sort(
          (a, b) => a.date.localeCompare(b.date) || (a.seq ?? 0) - (b.seq ?? 0) || a.id - b.id,
        )
      : this.transactions;
    const amounts = (currencies: Iterable<string>): CurrencyAmount[] =>
      [...currencies].sort().map((currency) => ({
        currency,
        amount: formatExactDecimal(totals.get(currency)!),
      }));

    for (const tx of history) {
      if (!this.matchesTxFilter(tx, filter)) continue;
      let runningBalance: CurrencyAmount[] | undefined;
      if (account) {
        const changes = new Map<string, ExactDecimal>();
        for (const p of tx.postings) {
          if (this.matchesPostingFilter(tx, p, filter)) {
            addBalanceMap(changes, p.currency, parsePostingAmount(p.amount)!.sum);
          }
        }
        for (const [currency, delta] of changes) addBalanceMap(totals, currency, delta);
        runningBalance = amounts(changes.keys());
      }
      combined.push({
        date: tx.date,
        kindOrder: 1,
        id: tx.id,
        row: { kind: 'transaction', transaction: tx, balanceAssertion: null, runningBalance },
      });
    }

    const includeBalances =
      !filter.project &&
      !filter.tag &&
      !filter.payee &&
      !filter.link &&
      !filter.status &&
      !filter.kind;
    if (includeBalances) {
      for (const bal of assertionStatuses) {
        if (filter.dateFrom && bal.date < filter.dateFrom) continue;
        if (filter.dateTo && bal.date > filter.dateTo) continue;
        if (
          filter.accountPrefix &&
          bal.account !== filter.accountPrefix &&
          !bal.account.startsWith(`${filter.accountPrefix}:`)
        ) {
          continue;
        }
        if (filter.search) {
          const q = filter.search.toLowerCase();
          const hay =
            `balance assertion ${bal.account} ${bal.currency} ${bal.expected}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        combined.push({
          date: bal.date,
          kindOrder: 2,
          id: bal.id,
          row: { kind: 'balance', transaction: null, balanceAssertion: bal },
        });
      }
    }

    combined.sort((a, b) => {
      const cmp =
        a.date.localeCompare(b.date) ||
        a.kindOrder - b.kindOrder ||
        (a.row.transaction?.seq ?? 0) - (b.row.transaction?.seq ?? 0) ||
        a.id - b.id;
      return sortDirection === 'asc' ? cmp : -cmp;
    });

    const slice = combined.slice(offset, offset + limit).map((c) => c.row);

    return {
      snapshotVersion: this.snapshotVersion,
      totalCount: combined.length,
      offset,
      rows: slice,
      finalBalance: account ? amounts(totals.keys()) : undefined,
    };
  }

  private matchesPostingFilter(
    tx: TransactionDto,
    p: PostingDto,
    f: RegisterPageRequest['filter'],
  ): boolean {
    if (
      f.accountPrefix &&
      p.account !== f.accountPrefix &&
      !p.account.startsWith(`${f.accountPrefix}:`)
    ) {
      return false;
    }
    if (f.payee && p.payee !== f.payee) return false;
    if (f.link) {
      const targetLink = f.link.trim().replace(/^\^+/, '');
      if (!(p.links ?? []).includes(targetLink)) return false;
    }
    if (f.tag && f.tagScope === 'posting') return p.tags.includes(f.tag);
    if (f.tag && f.tagScope === 'effective')
      return p.tags.includes(f.tag) || tx.tags.includes(f.tag);
    return true;
  }

  private matchesTxFilter(tx: TransactionDto, f: RegisterPageRequest['filter']): boolean {
    if (f.dateFrom && tx.date < f.dateFrom) return false;
    if (f.dateTo && tx.date > f.dateTo) return false;
    if (f.status && tx.status !== f.status) return false;
    if (f.kind && tx.kind !== f.kind) return false;
    if (f.project && tx.project !== f.project) return false;

    if (f.tag && f.tagScope === 'transaction') {
      if (!tx.tags.includes(f.tag)) return false;
    }

    // Evaluate posting-scoped filters (accountPrefix, payee, posting/effective tags) on the SAME posting leg!
    const hasPostingFilters = Boolean(
      f.accountPrefix ||
      f.payee ||
      f.link ||
      (f.tag && (f.tagScope === 'posting' || f.tagScope === 'effective')),
    );
    if (hasPostingFilters && !tx.postings.some((p) => this.matchesPostingFilter(tx, p, f))) {
      return false;
    }

    if (f.search && f.search.trim()) {
      const q = f.search.trim().toLowerCase();
      const parts = [
        tx.memo,
        tx.date,
        String(tx.id),
        tx.project ?? '',
        ...tx.tags,
        ...tx.postings.flatMap((p) => [
          p.account,
          p.amount,
          p.currency,
          p.payee ?? '',
          p.memo ?? '',
          ...p.tags,
          ...(p.links ?? []),
          ...(p.links ?? []).map((l) => `^${l}`),
        ]),
      ];
      if (!parts.some((s) => s.toLowerCase().includes(q))) return false;
    }

    return true;
  }

  async getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions> {
    const projects = new Set<string>();
    const accounts = new Set<string>();
    const tags = new Set<string>();
    const payees = new Set<string>();
    const withoutTag = { ...filter, tag: null };
    const withoutPayee = { ...filter, payee: null };
    for (const tx of this.transactions) {
      if (asOfDate) {
        if (tx.date > asOfDate) continue;
        if (tx.project) projects.add(tx.project);
        for (const p of tx.postings) accounts.add(p.account);
      }
      if (this.matchesTxFilter(tx, withoutTag)) {
        for (const p of tx.postings) {
          if (!this.matchesPostingFilter(tx, p, withoutTag)) continue;
          if (filter.tagScope !== 'posting') for (const tag of tx.tags) tags.add(tag);
          if (filter.tagScope !== 'transaction') for (const tag of p.tags) tags.add(tag);
        }
      }
      if (this.matchesTxFilter(tx, withoutPayee)) {
        for (const p of tx.postings) {
          if (p.payee && this.matchesPostingFilter(tx, p, withoutPayee)) payees.add(p.payee);
        }
      }
    }
    if (asOfDate) {
      for (const balance of this.balanceAssertions) {
        if (balance.date <= asOfDate) accounts.add(balance.account);
      }
    }
    return {
      projects: [...projects],
      accounts: [...accounts],
      tags: [...tags],
      payees: [...payees],
    };
  }

  async getAutocompleteCatalog(): Promise<AutocompleteCatalogDto> {
    interface AccountCurrencyStats {
      latestDate: IsoDate;
      count: number;
      latestSeq: number;
      latestTxId: EntityId;
    }

    const accountCounts = new Map<string, number>();
    const accountLastDate = new Map<string, IsoDate>();
    const accountCcyStats = new Map<string, Map<string, AccountCurrencyStats>>();
    const payeeCounts = new Map<string, number>();
    const payeeLastDate = new Map<string, IsoDate>();
    const tagCounts = new Map<string, number>();
    const tagLastDate = new Map<string, IsoDate>();
    const projectCounts = new Map<string, number>();
    const projectLastDate = new Map<string, IsoDate>();
    const currencies = new Set<string>([this.displayCurrency, 'USD', 'JPY', 'EUR', 'HKD', 'GBP']);

    const bumpDate = (map: Map<string, IsoDate>, key: string, date: IsoDate) => {
      const prev = map.get(key);
      if (!prev || date > prev) map.set(key, date);
    };

    for (const acc of this.accounts) {
      for (const c of acc.allowedCurrencies) currencies.add(c);
    }
    for (const t of this.tags) {
      tagCounts.set(t.name, 0);
    }

    for (const tx of this.transactions) {
      const txSeq = tx.seq ?? 0;
      if (tx.project) {
        projectCounts.set(tx.project, (projectCounts.get(tx.project) ?? 0) + 1);
        bumpDate(projectLastDate, tx.project, tx.date);
      }
      for (const t of tx.tags) {
        tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
        bumpDate(tagLastDate, t, tx.date);
      }
      for (const p of tx.postings) {
        if (p.autoTrading) continue;
        accountCounts.set(p.account, (accountCounts.get(p.account) ?? 0) + 1);
        bumpDate(accountLastDate, p.account, tx.date);
        currencies.add(p.currency);

        let byCcy = accountCcyStats.get(p.account);
        if (!byCcy) {
          byCcy = new Map();
          accountCcyStats.set(p.account, byCcy);
        }
        const prevStats = byCcy.get(p.currency);
        if (!prevStats) {
          byCcy.set(p.currency, {
            latestDate: tx.date,
            count: 1,
            latestSeq: txSeq,
            latestTxId: tx.id,
          });
        } else {
          prevStats.count += 1;
          const isNewer =
            tx.date > prevStats.latestDate ||
            (tx.date === prevStats.latestDate &&
              (txSeq > prevStats.latestSeq ||
                (txSeq === prevStats.latestSeq && tx.id > prevStats.latestTxId)));
          if (isNewer) {
            prevStats.latestDate = tx.date;
            prevStats.latestSeq = txSeq;
            prevStats.latestTxId = tx.id;
          }
        }

        if (p.payee) {
          payeeCounts.set(p.payee, (payeeCounts.get(p.payee) ?? 0) + 1);
          bumpDate(payeeLastDate, p.payee, tx.date);
        }
        for (const t of p.tags) {
          tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
          bumpDate(tagLastDate, t, tx.date);
        }
      }
    }

    const resolveAutofillCurrency = (acc: AccountDto): string | null => {
      if (acc.allowedCurrencies.length === 1) {
        return acc.allowedCurrencies[0]!;
      }
      const byCcy = accountCcyStats.get(acc.name);
      if (!byCcy || byCcy.size === 0) return null;

      let bestCode: string | null = null;
      let bestStats: AccountCurrencyStats | null = null;
      for (const [code, stats] of byCcy.entries()) {
        if (acc.allowedCurrencies.length > 0 && !acc.allowedCurrencies.includes(code)) {
          continue;
        }
        if (
          !bestStats ||
          !bestCode ||
          stats.latestDate > bestStats.latestDate ||
          (stats.latestDate === bestStats.latestDate &&
            (stats.count > bestStats.count ||
              (stats.count === bestStats.count &&
                (stats.latestSeq > bestStats.latestSeq ||
                  (stats.latestSeq === bestStats.latestSeq &&
                    (stats.latestTxId > bestStats.latestTxId ||
                      (stats.latestTxId === bestStats.latestTxId && code < bestCode)))))))
        ) {
          bestCode = code;
          bestStats = stats;
        }
      }
      return bestCode;
    };

    const tagColorMap = new Map(this.tags.map((t) => [t.name, t.color]));

    return {
      accounts: this.accounts
        .map((a) => ({
          name: a.name,
          rootType: a.rootType,
          allowedCurrencies: a.allowedCurrencies,
          autofillCurrency: resolveAutofillCurrency(a),
          usageCount: accountCounts.get(a.name) ?? 0,
          lastUsedDate: accountLastDate.get(a.name) ?? null,
        }))
        .sort(
          (a, b) =>
            (b.lastUsedDate ?? '').localeCompare(a.lastUsedDate ?? '') ||
            b.usageCount - a.usageCount ||
            a.name.localeCompare(b.name),
        ),
      payees: [...payeeCounts.entries()]
        .map(([name, usageCount]) => ({
          name,
          usageCount,
          lastUsedDate: payeeLastDate.get(name) ?? null,
        }))
        .sort(
          (a, b) =>
            (b.lastUsedDate ?? '').localeCompare(a.lastUsedDate ?? '') ||
            b.usageCount - a.usageCount ||
            a.name.localeCompare(b.name),
        ),
      tags: [...tagCounts.entries()]
        .map(([name, usageCount]) => ({
          name,
          color: tagColorMap.get(name) ?? null,
          usageCount,
          lastUsedDate: tagLastDate.get(name) ?? null,
        }))
        .sort(
          (a, b) =>
            (b.lastUsedDate ?? '').localeCompare(a.lastUsedDate ?? '') ||
            b.usageCount - a.usageCount ||
            a.name.localeCompare(b.name),
        ),
      projects: this.projects
        .map((p) => ({
          name: p.name,
          status: p.status,
          usageCount: projectCounts.get(p.name) ?? 0,
          lastUsedDate: projectLastDate.get(p.name) ?? null,
        }))
        .sort(
          (a, b) =>
            (b.lastUsedDate ?? '').localeCompare(a.lastUsedDate ?? '') ||
            b.usageCount - a.usageCount ||
            a.name.localeCompare(b.name),
        ),
      currencies: [...currencies].sort(),
    };
  }

  private ensureMutable(): void {
    const health = this.computeHealth();
    if (health.mutationsLocked) {
      throw new Error(
        'Workspace is in Invalid / Last Known Good (LKG) read-only state. Fix diagnostics before mutating.',
      );
    }
  }

  private validateAndBuildTransaction(input: UpsertTransactionInput): {
    tx: TransactionDto;
    isEdit: boolean;
  } {
    if (!isValidIsoDate(input.date)) {
      throw new Error(`Invalid transaction date: "${input.date}"`);
    }

    let isEdit = false;
    let resolvedId: EntityId;

    if (input.id !== null) {
      if (!isValidEntityId(input.id)) {
        throw new Error(
          `Invalid transaction EntityId "${input.id}": must be an unsigned safe integer <= ${Number.MAX_SAFE_INTEGER}.`,
        );
      }
      const exists = this.transactions.some((t) => t.id === input.id);
      if (!exists) {
        throw new Error(`Cannot update transaction ${input.id}: transaction does not exist.`);
      }
      isEdit = true;
      resolvedId = input.id;
    } else {
      resolvedId = generateEntityId(this.allUsedIds());
    }

    const projectName = input.project?.trim() || null;

    if (input.postings.length < 2) {
      throw new Error('A transaction must have at least 2 postings.');
    }

    const accountMap = this.getAccountMap();
    const sumsByCurrency = new Map<string, ExactDecimal>();
    const builtPostings: PostingDto[] = [];

    for (let i = 0; i < input.postings.length; i++) {
      const p = input.postings[i]!;
      const accName = p.account.trim();
      const currency = p.currency;
      if (!accName) {
        throw new Error(`Posting #${i + 1}: account is required.`);
      }
      if (!isValidCurrencyCode(currency)) {
        throw new Error(
          `Posting #${i + 1}: invalid currency "${currency}" (must be 1..=24 uppercase ASCII letters [A-Z]).`,
        );
      }
      if (accName === 'Equity:Trading' || accName.startsWith(TRADING_PREFIX)) {
        throw new Error(
          `Posting #${i + 1}: "${TRADING_PREFIX}*" is a system-reserved trading namespace.`,
        );
      }

      const accDef = accountMap.get(accName);
      if (!accDef) {
        const parts = accName.split(':');
        if (
          parts[0] !== ROOT_LABEL[rootFromAccountName(accName)] ||
          parts.some((part) => !part.trim())
        ) {
          throw new Error(`Posting #${i + 1}: invalid account name "${accName}".`);
        }
      }
      if (accDef && input.date < accDef.openDate) {
        throw new Error(
          `Posting #${i + 1}: date ${input.date} is before account "${accName}" open date ${accDef.openDate}.`,
        );
      }
      if (accDef?.closeDate && input.date > accDef.closeDate) {
        throw new Error(
          `Posting #${i + 1}: date ${input.date} is after account "${accName}" close date ${accDef.closeDate}.`,
        );
      }
      if (accDef?.allowedCurrencies.length && !accDef.allowedCurrencies.includes(currency)) {
        throw new Error(
          `Posting #${i + 1}: currency "${currency}" is not allowed on "${accName}" (allowed: ${accDef.allowedCurrencies.join(', ')}).`,
        );
      }

      const parsedRes = parsePostingAmountResult(p.amount);
      if (!parsedRes.ok) {
        throw new Error(`Posting #${i + 1}: ${parsedRes.message}`);
      }

      try {
        addBalanceMap(sumsByCurrency, currency, parsedRes.value.sum);
      } catch (err) {
        if (err instanceof DecimalOverflowError) {
          throw new Error(`Posting #${i + 1}: ${err.message}`);
        }
        throw err;
      }

      builtPostings.push({
        account: accName,
        amount: parsedRes.value.canonical,
        currency,
        payee: p.payee?.trim() || null,
        tags: [...new Set(p.tags.map((t) => t.trim()).filter(Boolean))],
        links: normalizeLinks(p.links),
        memo: p.memo?.trim() || null,
        autoTrading: false,
      });
    }

    if (input.kind === 'standard') {
      const unbalanced: string[] = [];
      for (const [curr, sum] of sumsByCurrency.entries()) {
        if (!isZeroExact(sum)) {
          unbalanced.push(`${formatExactDecimal(sum)} ${curr}`);
        }
      }
      if (unbalanced.length > 0) {
        throw new Error(`Transaction does not balance to zero: ${unbalanced.join(', ')}.`);
      }
    } else {
      const nonZeroEntries = [...sumsByCurrency.entries()].filter(([, v]) => !isZeroExact(v));
      const hasNeg = nonZeroEntries.some(([, v]) => isNegativeExact(v));
      const hasPos = nonZeroEntries.some(([, v]) => isPositiveExact(v));
      if (!hasNeg || !hasPos) {
        throw new Error(
          'Exchange transactions require at least one net-negative currency and one net-positive currency.',
        );
      }
      for (const [curr, net] of nonZeroEntries.sort(([a], [b]) => a.localeCompare(b))) {
        let negated: ExactDecimal;
        try {
          negated = negExact(net);
        } catch (err) {
          if (err instanceof DecimalOverflowError) {
            throw new Error(`Exchange trading leg (${curr}): ${err.message}`);
          }
          throw err;
        }
        builtPostings.push({
          account: `${TRADING_PREFIX}${curr}`,
          amount: formatExactDecimal(negated),
          currency: curr,
          payee: null,
          tags: [],
          links: [],
          memo: null,
          autoTrading: true,
        });
      }
    }

    return {
      isEdit,
      tx: {
        id: resolvedId,
        date: input.date,
        kind: input.kind,
        status: input.status,
        project: projectName,
        tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
        memo: input.memo.trim(),
        postings: builtPostings,
      },
    };
  }

  private validateCandidateState(
    candidateTxs: readonly TransactionDto[],
    candidateBalances: readonly BalanceAssertionRecord[],
    actionLabel: string,
  ): void {
    try {
      this.computeBalancesUpTo('9999-12-31', candidateTxs);
      this.evaluateAllBalanceAssertions(candidateTxs, candidateBalances);
    } catch (err) {
      if (err instanceof DecimalOverflowError) {
        throw new Error(`${actionLabel} causes balance/assertion overflow: ${err.message}`);
      }
      throw err;
    }
  }

  private transactionCatalogAdditions(
    rows: readonly TransactionDto[],
  ): TransactionCatalogAdditions {
    const existingAccounts = this.getAccountMap();
    const existingProjects = this.getProjectSet();
    const existingTags = new Set(this.tags.map((tag) => tag.name));
    const newAccounts = new Map<string, AccountDto>();
    const newProjects: ProjectDto[] = [];
    const newTags: TagDto[] = [];
    let accountId = this.accounts.reduce((max, account) => Math.max(max, account.id), 0);
    let projectId = this.projects.reduce((max, project) => Math.max(max, project.id), 0);
    const addTag = (name: string) => {
      if (existingTags.has(name)) return;
      existingTags.add(name);
      newTags.push({ name, color: null, description: null });
    };

    for (const tx of rows) {
      if (tx.project && !existingProjects.has(tx.project)) {
        existingProjects.add(tx.project);
        newProjects.push({
          id: ++projectId,
          name: tx.project,
          status: 'active',
          startDate: null,
          endDate: null,
          description: null,
        });
      }
      tx.tags.forEach(addTag);
      for (const posting of tx.postings) {
        posting.tags.forEach(addTag);
        if (posting.autoTrading || existingAccounts.has(posting.account)) continue;
        const existing = newAccounts.get(posting.account);
        if (existing) {
          if (tx.date < existing.openDate) existing.openDate = tx.date;
        } else {
          newAccounts.set(posting.account, {
            id: ++accountId,
            name: posting.account,
            rootType: rootFromAccountName(posting.account),
            openDate: tx.date,
            closeDate: null,
            allowedCurrencies: [],
          });
        }
      }
    }
    return { accounts: [...newAccounts.values()], projects: newProjects, tags: newTags };
  }

  private applyTransactionCatalog(additions: TransactionCatalogAdditions, undo = false): void {
    if (undo) {
      if (additions.accounts.length) {
        const names = new Set(additions.accounts.map((a) => a.name));
        this.accounts = this.accounts.filter((a) => !names.has(a.name));
      }
      if (additions.projects.length) {
        const names = new Set(additions.projects.map((p) => p.name));
        this.projects = this.projects.filter((p) => !names.has(p.name));
      }
      if (additions.tags.length) {
        const names = new Set(additions.tags.map((t) => t.name));
        this.tags = this.tags.filter((t) => !names.has(t.name));
      }
    } else {
      for (const account of additions.accounts) this.accounts.push(account);
      for (const project of additions.projects) this.projects.push(project);
      for (const tag of additions.tags) this.tags.push(tag);
    }
  }

  async upsertTransaction(input: UpsertTransactionInput): Promise<MutationResultDto> {
    this.ensureMutable();
    const { tx, isEdit } = this.validateAndBuildTransaction(input);

    const candidateTxs = cloneTxs(this.transactions);
    if (isEdit) {
      const existingIdx = candidateTxs.findIndex((t) => t.id === tx.id);
      candidateTxs[existingIdx] = tx;
    } else {
      candidateTxs.push(tx);
    }

    // Validate candidate running balances & assertions BEFORE mutating or pushing Undo (P1.2/P1.3)
    this.validateCandidateState(candidateTxs, this.balanceAssertions, 'Transaction');
    const newCatalog = this.transactionCatalogAdditions([tx]);

    const txsBefore = cloneTxs(this.transactions);
    const balancesBefore = cloneBalances(this.balanceAssertions);

    this.transactions = candidateTxs;
    this.applyTransactionCatalog(newCatalog);

    this.undoStack.push({
      label: isEdit ? `Edit tx ${tx.date}` : `Add tx ${tx.date}`,
      txsBefore,
      balancesBefore,
      txsAfter: cloneTxs(this.transactions),
      balancesAfter: cloneBalances(this.balanceAssertions),
      newCatalog,
    });
    this.redoStack = [];
    this.snapshotVersion++;
    this.emitSnapshot();

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: tx.id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async createTransactionsBatch(
    input: CreateTransactionsBatchInput,
  ): Promise<BatchMutationResultDto> {
    this.ensureMutable();
    if (!input.transactions || input.transactions.length === 0) {
      throw new Error('Batch must contain at least one transaction.');
    }

    const candidateTxs = cloneTxs(this.transactions);
    const updatedRows: TransactionDto[] = [];
    let updatedSourceId: EntityId | null = null;

    if (input.sourceTxUpdate) {
      if (input.sourceTxUpdate.id === null) {
        throw new Error('sourceTxUpdate must specify an existing transaction id.');
      }
      const { tx: updatedSrc } = this.validateAndBuildTransaction(input.sourceTxUpdate);
      const existingIdx = candidateTxs.findIndex((t) => t.id === updatedSrc.id);
      if (existingIdx < 0) {
        throw new Error(`Transaction #${updatedSrc.id} not found.`);
      }
      candidateTxs[existingIdx] = updatedSrc;
      updatedRows.push(updatedSrc);
      updatedSourceId = updatedSrc.id;
    }

    const createdIds: EntityId[] = [];
    for (const rawTx of input.transactions) {
      const { tx } = this.validateAndBuildTransaction({ ...rawTx, id: null });
      candidateTxs.push(tx);
      updatedRows.push(tx);
      createdIds.push(tx.id);
    }

    this.validateCandidateState(candidateTxs, this.balanceAssertions, 'Batch transactions');
    const newCatalog = this.transactionCatalogAdditions(updatedRows);

    const txsBefore = cloneTxs(this.transactions);
    const balancesBefore = cloneBalances(this.balanceAssertions);

    this.transactions = candidateTxs;
    this.applyTransactionCatalog(newCatalog);

    this.undoStack.push({
      label:
        input.description?.trim() ||
        (createdIds.length === 1
          ? `Add tx ${input.transactions[0]!.date}`
          : `Add ${createdIds.length} txs`),
      txsBefore,
      balancesBefore,
      txsAfter: cloneTxs(this.transactions),
      balancesAfter: cloneBalances(this.balanceAssertions),
      newCatalog,
    });
    this.redoStack = [];
    this.snapshotVersion++;
    this.emitSnapshot();

    return {
      snapshotVersion: this.snapshotVersion,
      entityIds: createdIds,
      updatedSourceId,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async deleteTransaction(id: EntityId): Promise<MutationResultDto> {
    this.ensureMutable();
    if (!isValidEntityId(id)) {
      throw new Error(`Invalid transaction EntityId "${id}".`);
    }
    const existing = this.transactions.find((t) => t.id === id);
    if (!existing) {
      throw new Error(`Transaction ${id} not found.`);
    }

    const candidateTxs = cloneTxs(this.transactions.filter((t) => t.id !== id));
    // Validate candidate running balances & assertions BEFORE mutating or pushing Undo (P1.2)
    this.validateCandidateState(candidateTxs, this.balanceAssertions, 'Delete transaction');

    const txsBefore = cloneTxs(this.transactions);
    const balancesBefore = cloneBalances(this.balanceAssertions);

    this.transactions = candidateTxs;
    this.undoStack.push({
      label: `Delete tx ${existing.date}`,
      txsBefore,
      balancesBefore,
      txsAfter: cloneTxs(this.transactions),
      balancesAfter: cloneBalances(this.balanceAssertions),
    });
    this.redoStack = [];
    this.snapshotVersion++;
    this.emitSnapshot();

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async createBalanceAssertion(input: CreateBalanceAssertionInput): Promise<MutationResultDto> {
    this.ensureMutable();
    if (!isValidIsoDate(input.date)) {
      throw new Error(`Invalid balance assertion date: "${input.date}"`);
    }
    const accName = input.account.trim();
    const accDef = this.getAccountMap().get(accName);
    if (!accDef) {
      throw new Error(`Account "${accName}" is not defined in accounts.toml.`);
    }
    if (input.date < accDef.openDate) {
      throw new Error(
        `Balance assertion date ${input.date} is before account "${accName}" open date ${accDef.openDate}.`,
      );
    }
    if (accDef.closeDate && input.date > accDef.closeDate) {
      throw new Error(
        `Balance assertion date ${input.date} is after account "${accName}" close date ${accDef.closeDate}.`,
      );
    }

    const currency = input.currency;
    if (!isValidCurrencyCode(currency)) {
      throw new Error(
        `Invalid currency "${currency}" (must be 1..=24 uppercase ASCII letters [A-Z]).`,
      );
    }
    if (accDef.allowedCurrencies.length > 0 && !accDef.allowedCurrencies.includes(currency)) {
      throw new Error(`Currency "${currency}" is not allowed on "${accName}".`);
    }
    const parsedRes = parseExactDecimalResult(input.amount);
    if (!parsedRes.ok) {
      throw new Error(parsedRes.message);
    }

    const rec: BalanceAssertionRecord = {
      id: generateEntityId(this.allUsedIds()),
      date: input.date,
      account: accName,
      amount: formatExactDecimal(parsedRes.value),
      currency,
    };

    const candidateBalances = [...cloneBalances(this.balanceAssertions), rec];
    this.validateCandidateState(this.transactions, candidateBalances, 'Balance assertion');

    const txsBefore = cloneTxs(this.transactions);
    const balancesBefore = cloneBalances(this.balanceAssertions);
    this.balanceAssertions = candidateBalances;

    this.undoStack.push({
      label: `Balance assertion ${rec.date}`,
      txsBefore,
      balancesBefore,
      txsAfter: cloneTxs(this.transactions),
      balancesAfter: cloneBalances(this.balanceAssertions),
    });
    this.redoStack = [];
    this.snapshotVersion++;
    this.emitSnapshot();

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: rec.id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async deleteBalanceAssertion(id: EntityId): Promise<MutationResultDto> {
    this.ensureMutable();
    if (!isValidEntityId(id)) {
      throw new Error(`Invalid balance assertion EntityId "${id}".`);
    }
    const existing = this.balanceAssertions.find((b) => b.id === id);
    if (!existing) {
      throw new Error(`Balance assertion ${id} not found.`);
    }

    const candidateBalances = cloneBalances(this.balanceAssertions.filter((b) => b.id !== id));
    this.validateCandidateState(this.transactions, candidateBalances, 'Delete balance assertion');

    const txsBefore = cloneTxs(this.transactions);
    const balancesBefore = cloneBalances(this.balanceAssertions);

    this.balanceAssertions = candidateBalances;
    this.undoStack.push({
      label: `Delete assertion ${existing.date}`,
      txsBefore,
      balancesBefore,
      txsAfter: cloneTxs(this.transactions),
      balancesAfter: cloneBalances(this.balanceAssertions),
    });
    this.redoStack = [];
    this.snapshotVersion++;
    this.emitSnapshot();

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async undoLastAction(): Promise<UndoRedoResultDto> {
    this.ensureMutable();
    const entry = this.undoStack[this.undoStack.length - 1];
    if (!entry) {
      return {
        applied: false,
        conflictReason: null,
        summary: await this.getWorkspaceSummary(),
      };
    }

    const nextTxs = cloneTxs(entry.txsBefore);
    const nextBalances = cloneBalances(entry.balancesBefore);
    this.validateCandidateState(nextTxs, nextBalances, 'Undo');

    this.undoStack.pop();
    this.transactions = nextTxs;
    this.balanceAssertions = nextBalances;
    if (entry.fxBefore) {
      this.fxQuotes = entry.fxBefore.map((q) => ({ ...q }));
    }
    if (entry.newCatalog) this.applyTransactionCatalog(entry.newCatalog, true);
    this.redoStack.push(entry);
    this.snapshotVersion++;
    this.emitSnapshot();

    return {
      applied: true,
      conflictReason: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async redoLastAction(): Promise<UndoRedoResultDto> {
    this.ensureMutable();
    const entry = this.redoStack[this.redoStack.length - 1];
    if (!entry) {
      return {
        applied: false,
        conflictReason: null,
        summary: await this.getWorkspaceSummary(),
      };
    }

    const nextTxs = cloneTxs(entry.txsAfter);
    const nextBalances = cloneBalances(entry.balancesAfter);
    this.validateCandidateState(nextTxs, nextBalances, 'Redo');

    this.redoStack.pop();
    this.transactions = nextTxs;
    this.balanceAssertions = nextBalances;
    if (entry.fxAfter) {
      this.fxQuotes = entry.fxAfter.map((q) => ({ ...q }));
    }
    if (entry.newCatalog) this.applyTransactionCatalog(entry.newCatalog);
    this.undoStack.push(entry);
    this.snapshotVersion++;
    this.emitSnapshot();

    return {
      applied: true,
      conflictReason: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async reloadWorkspace(): Promise<WorkspaceSummaryDto> {
    if (this.healthMode !== 'healthy') {
      this.healthMode = 'healthy';
    }
    this.snapshotVersion++;
    this.emitSnapshot();
    return this.getWorkspaceSummary();
  }

  async autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome> {
    return evaluateAutoBalanceDraft(request);
  }

  async syncLatestFxRates(): Promise<SyncFxRatesResultDto> {
    this.ensureMutable();
    const today = todayIso();
    const year = today.slice(0, 4);
    const priceFile = `prices/${year}.toml`;
    const targets = this.collectWorkspaceForeignCurrencies();

    // Realistic demo quotes expressed as 1 <CCY> = rate CNY; unknown currencies are left blank (null).
    const demoRatesToCny: Record<string, WireDecimal> = {
      USD: '7.2385',
      EUR: '7.6420',
      JPY: '0.0479',
      GBP: '9.1850',
      AUD: '4.6820',
      HKD: '0.9305',
      CAD: '5.1640',
      SGD: '5.3910',
      CHF: '8.1920',
      KRW: '0.00516',
      TWD: '0.2235',
      NZD: '4.2650',
    };

    const provider = targets.length > 0 ? 'demo-fx' : null;
    const syncedQuotes: FxQuote[] = [];
    const missingCurrencies: string[] = [];
    const rates: SyncedFxRateDto[] = [];

    for (const ccy of targets) {
      const rate = this.displayCurrency === 'CNY' ? (demoRatesToCny[ccy] ?? null) : null;
      if (rate !== null) {
        syncedQuotes.push({ date: today, base: ccy, quote: this.displayCurrency, rate });
        rates.push({ currency: ccy, rate, source: provider });
      } else {
        missingCurrencies.push(ccy);
        rates.push({ currency: ccy, rate: null, source: null });
      }
    }

    if (syncedQuotes.length > 0) {
      const fxBefore = this.fxQuotes.map((q) => ({ ...q }));
      const updated = this.fxQuotes.filter(
        (q) =>
          !syncedQuotes.some((s) => s.date === q.date && s.base === q.base && s.quote === q.quote),
      );
      updated.push(...syncedQuotes);
      this.fxQuotes = updated;

      this.undoStack.push({
        label: `Sync ${syncedQuotes.length} FX rates for ${today}`,
        txsBefore: cloneTxs(this.transactions),
        balancesBefore: cloneBalances(this.balanceAssertions),
        fxBefore,
        txsAfter: cloneTxs(this.transactions),
        balancesAfter: cloneBalances(this.balanceAssertions),
        fxAfter: this.fxQuotes.map((q) => ({ ...q })),
      });
      this.redoStack = [];
      this.snapshotVersion++;
      this.emitSnapshot();
    }

    return {
      date: today,
      displayCurrency: this.displayCurrency,
      priceFile,
      provider,
      syncedCount: syncedQuotes.length,
      missingCurrencies,
      rates,
      snapshotVersion: this.snapshotVersion,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async subscribeEvents(handlers: {
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
  }): Promise<() => void> {
    this.listeners.add(handlers);
    return () => {
      this.listeners.delete(handlers);
    };
  }
}
