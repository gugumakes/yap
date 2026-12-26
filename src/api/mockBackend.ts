import type {
  BudgetImpact,
  BudgetPreview,
  ResolutionRequest,
  ResolutionPage,
  ResolutionFilter,
  BudgetResolution,
} from './types';
import { paymentPending, sourceHash } from '../lib/ledger/budgetSettlement';
/**
 * Full-featured in-memory v3.0 Ledger Engine for standalone Vite browser mode.
 * Mirrors every Rust `ledger-core` invariant using BigInt ExactDecimal (zero JS floats).
 */

import {
  addExact,
  compareExact,
  computeReadOnlyRatio,
  divRoundHalfToEven,
  isWithinI128,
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
  subExact,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../lib/decimal';
import {
  currentMonthIso,
  daysBetweenIso,
  isValidIsoDate,
  nudgeIsoDateMonths,
  todayIso,
} from '../lib/date';
import {
  accountRootType,
  detectKnownOwners,
  DISPLAY_NEGATED_ROOTS,
  ROOT_LABEL,
  ROOT_ORDER,
} from '../lib/ledger/account';
import { evaluateAutoBalanceDraft } from '../lib/ledger/autoBalance';
import {
  evaluateBudgetsInMemory,
  isValidPersistedIsoDate,
  queryBudgetAllocationsInMemory,
  validateBudgetStateInMemory,
  type StoredBudgetAllocation,
  type StoredBudgetEnvelope,
} from '../lib/ledger/budget';
import { addBalanceMap, formatCurrencyMap } from '../lib/ledger/currency';
import { classifyPostingLink } from '../lib/ledger/links';
import {
  EMPTY_REGISTER_FILTER,
  type AccountDto,
  type AccountOnBudgetUpdateDto,
  type AccountRootType,
  type AccountTreeNodeDto,
  type ActivityAnalyticsDto,
  type ActivityDimension,
  type AutoBalanceOutcome,
  type AutoBalanceRequest,
  type AutocompleteCatalogDto,
  type BatchMutationResultDto,
  type BalanceAssertionStatusDto,
  type BudgetAllocationDto,
  type BudgetAllocationFilterDto,
  type BudgetCadence,
  type BudgetEnvelopeEvaluationDto,
  type BudgetOverviewDto,
  type CashflowAnalyticsDto,
  type CashflowMonthPointDto,
  type CloseProjectInputDto,
  type CreateBalanceAssertionInput,
  type CreateTransactionsBatchInput,
  type CurrencyAmount,
  type CurrencyExposureItemDto,
  type DailyActivityCellDto,
  type DashboardCategoryItemDto,
  type DashboardMonthPointDto,
  type DiagnosticDto,
  type DimensionBreakdownItemDto,
  type EntityId,
  type FxHistoryDto,
  type FxHistoryPointDto,
  type FxQuoteDisplayDto,
  type GitBackupSettingsDto,
  type GitBackupStatusDto,
  type GitResolutionAction,
  type HierarchyBreakdownDto,
  type HierarchyBreakdownNodeDto,
  type IsoDate,
  type LedgerApi,
  type MutationResultDto,
  type NetWorthAnalyticsDto,
  type NetWorthGroupBy,
  type NetWorthSeriesPointDto,
  type OverviewDto,
  type PostingDto,
  type PreviewCloseProjectInputDto,
  type ProjectBudgetCapDto,
  type ProjectDayPointDto,
  type ProjectDetailSeriesDto,
  type ProjectDto,
  type RawProjectDto,
  type RegisterArchiveIndexDto,
  type RegisterArchiveIndexRequest,
  type RegisterFilter,
  type RegisterFilterOptions,
  type RegisterMonthBucketDto,
  type RegisterPageRequest,
  type RegisterPageResponse,
  type RegisterRowDto,
  type SankeyLinkDto,
  type SankeyNodeDto,
  type SeriesKeyDto,
  type SeriesSliceDto,
  type SnapshotPublishedEvent,
  type SyncFxRatesResultDto,
  type SyncedFxRateDto,
  type TagDto,
  type TransactionDto,
  type UndoRedoResultDto,
  type UpcomingCommitmentMonthDto,
  type UpcomingExpenseItemDto,
  type UpcomingExpenseKind,
  type UpsertBudgetAllocationInput,
  type UpsertBudgetEnvelopeInput,
  type UpsertProjectWithCapsInputDto,
  type UpsertTransactionInput,
  type ValuedTotalDto,
  type ValuationStatus,
  type WireDecimal,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
} from './types';
import {
  buildInitialAccounts,
  buildInitialBalanceAssertions,
  buildInitialBudgetAllocations,
  buildInitialBudgetEnvelopes,
  buildInitialBudgetStartDate,
  buildInitialFxQuotes,
  buildInitialProjectBudgetCaps,
  buildInitialProjects,
  buildInitialTags,
  buildInitialTransactions,
  type BalanceAssertionRecord,
  type FxQuote,
} from './mockSeed';

interface HistoryEntry {
  resolutionsBefore?: BudgetResolution[];
  resolutionsAfter?: BudgetResolution[];
  label: string;
  txsBefore?: TransactionDto[];
  balancesBefore?: BalanceAssertionRecord[];
  fxBefore?: FxQuote[];
  accountsBefore?: AccountDto[];
  projectsBefore?: ProjectDto[];
  budgetStartDateBefore?: IsoDate | null;
  capsBefore?: ProjectBudgetCapDto[];
  envelopesBefore?: StoredBudgetEnvelope[];
  allocationsBefore?: StoredBudgetAllocation[];
  txsAfter?: TransactionDto[];
  balancesAfter?: BalanceAssertionRecord[];
  fxAfter?: FxQuote[];
  accountsAfter?: AccountDto[];
  projectsAfter?: ProjectDto[];
  budgetStartDateAfter?: IsoDate | null;
  capsAfter?: ProjectBudgetCapDto[];
  envelopesAfter?: StoredBudgetEnvelope[];
  allocationsAfter?: StoredBudgetAllocation[];
  newCatalog?: TransactionCatalogAdditions;
}

interface TransactionCatalogAdditions {
  accounts: AccountDto[];
  projects: ProjectDto[];
  tags: TagDto[];
}

export type DemoHealthMode = 'healthy' | 'sync-conflict' | 'lkg-invalid';

const STALE_FX_DAYS = 7;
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
  lastGeneratedId = nextEntityId(existingIds);
  return lastGeneratedId;
}

function nextEntityId(existingIds?: ReadonlySet<EntityId>): EntityId {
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

function cloneAccounts(list: readonly AccountDto[]): AccountDto[] {
  return list.map((a) => ({
    ...a,
    allowedCurrencies: [...a.allowedCurrencies],
    onBudget: Boolean(a.onBudget),
  }));
}

function cloneProjects(list: readonly ProjectDto[]): ProjectDto[] {
  return list.map((p) => ({ ...p }));
}

function cloneCaps(list: readonly ProjectBudgetCapDto[]): ProjectBudgetCapDto[] {
  return list.map((c) => ({ ...c }));
}

function cloneEnvelopes(list: readonly StoredBudgetEnvelope[]): StoredBudgetEnvelope[] {
  return list.map((e) => ({
    ...e,
    categories: [...e.categories],
    cadence: { ...e.cadence },
    ...(e.autoAllocateRules && { autoAllocateRules: e.autoAllocateRules.map((r) => ({ ...r })) }),
  }));
}

function cloneAllocations(list: readonly StoredBudgetAllocation[]): StoredBudgetAllocation[] {
  return list.map((a) => ({ ...a }));
}

function rootFromAccountName(name: string): AccountRootType {
  return accountRootType(name, 'equity');
}

function mapToSortedCurrencyAmounts(
  map: Map<string, ExactDecimal>,
  negateForDisplay = false,
): CurrencyAmount[] {
  return formatCurrencyMap(map, { negateForDisplay, omitZero: true, padDisplayDecimals: true });
}

interface DisplayRate {
  numerator: bigint;
  denominator: bigint;
  directWire?: string;
  date: IsoDate;
}

function roundedRatio(numerator: bigint, denominator: bigint, scale: number): string {
  let mantissa = divRoundHalfToEven(numerator * 10n ** BigInt(scale), denominator);
  const minDecimals = scale;
  while (scale > 0 && mantissa % 10n === 0n) {
    mantissa /= 10n;
    scale--;
  }
  if (!isWithinI128(mantissa)) throw new DecimalOverflowError('Display amount overflow');
  return formatExactDecimal({ mantissa, scale }, minDecimals);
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
  private budgetStartDate: IsoDate | null = buildInitialBudgetStartDate();
  private projectBudgetCaps: ProjectBudgetCapDto[] = buildInitialProjectBudgetCaps();
  private budgetEnvelopes: StoredBudgetEnvelope[] = buildInitialBudgetEnvelopes();
  private resolutions: BudgetResolution[] = [];
  private budgetAllocations: StoredBudgetAllocation[] = buildInitialBudgetAllocations();
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private healthMode: DemoHealthMode = 'healthy';
  private ownerMode = false;
  private ownerEmojis: Record<string, string> = {};
  private listeners = new Set<{
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
    onGitBackupStatusChanged?: (status: GitBackupStatusDto) => void;
  }>();
  private nextGitStatusVersion = 1;
  private gitBackupState: GitBackupStatusDto = {
    statusVersion: 1,
    phase: 'disabled',
    mutationsLocked: false,
    settings: {
      enabled: false,
      autoCommitDebounceSeconds: 30,
      autoSyncIntervalMinutes: 10,
    },
    gitAvailable: true,
    gitVersion: 'git version 2.47.0 (Demo)',
    repoInitialized: false,
    nestedInParentRepo: false,
    parentRepoRoot: null,
    branch: null,
    remoteName: null,
    remoteUrl: null,
    upstreamRef: null,
    identityConfigured: true,
    userName: 'Demo User',
    userEmail: 'demo@yap.local',
    hasUncommittedChanges: false,
    ahead: 0,
    behind: 0,
    lastCommitAt: null,
    lastSyncAt: null,
    lastError: null,
    lastBackupBranch: null,
    divergence: null,
  };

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
    for (const env of this.budgetEnvelopes) used.add(env.id);
    for (const alloc of this.budgetAllocations) used.add(alloc.id);
    for (const r of this.resolutions) {
      used.add(r.id);
      for (const p of r.parts) if (p.id) used.add(p.id);
    }
    return used;
  }

  private emitSnapshot(): void {
    if (this.gitBackupState.repoInitialized && !this.gitBackupState.hasUncommittedChanges) {
      this.gitBackupState = {
        ...this.gitBackupState,
        hasUncommittedChanges: true,
      };
      this.emitGitBackupStatus();
    }
    const evt: SnapshotPublishedEvent = { snapshotVersion: this.snapshotVersion };
    for (const l of this.listeners) {
      l.onSnapshotPublished?.(evt);
    }
  }

  private cloneGitBackupStatus(): GitBackupStatusDto {
    return {
      ...this.gitBackupState,
      settings: { ...this.gitBackupState.settings },
      divergence: this.gitBackupState.divergence
        ? {
            ...this.gitBackupState.divergence,
            localCommits: [...this.gitBackupState.divergence.localCommits],
            remoteCommits: [...this.gitBackupState.divergence.remoteCommits],
            conflictedFiles: [...this.gitBackupState.divergence.conflictedFiles],
            validationErrors: [...this.gitBackupState.divergence.validationErrors],
          }
        : null,
    };
  }

  private emitGitBackupStatus(): void {
    this.gitBackupState = {
      ...this.gitBackupState,
      statusVersion: ++this.nextGitStatusVersion,
    };
    const snap = this.cloneGitBackupStatus();
    for (const l of this.listeners) {
      l.onGitBackupStatusChanged?.(snap);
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

  private lookupFxQuote(currency: string, asOfDate: IsoDate): DisplayRate | null {
    const hop = (from: string, to: string): DisplayRate | null => {
      let best: FxQuote | null = null;
      for (const quote of this.fxQuotes) {
        const direct = quote.base === from && quote.quote === to;
        const inverse = quote.base === to && quote.quote === from;
        if ((!direct && !inverse) || quote.date > asOfDate) continue;
        if (!best || quote.date > best.date || (quote.date === best.date && direct)) best = quote;
      }
      if (!best) return null;
      const value = parseExactDecimal(best.rate)!;
      const unit = 10n ** BigInt(value.scale);
      return best.base === from
        ? { numerator: value.mantissa, denominator: unit, date: best.date, directWire: best.rate }
        : { numerator: unit, denominator: value.mantissa, date: best.date };
    };
    const direct = hop(currency, this.displayCurrency);
    if (direct || currency === 'USD' || this.displayCurrency === 'USD') return direct;
    const first = hop(currency, 'USD');
    const second = hop('USD', this.displayCurrency);
    return first && second
      ? {
          numerator: first.numerator * second.numerator,
          denominator: first.denominator * second.denominator,
          date: first.date < second.date ? first.date : second.date,
        }
      : null;
  }

  private valueCurrencyMap(
    rawMap: Map<string, ExactDecimal>,
    asOfDate: IsoDate,
    negateForDisplay: boolean,
  ): ValuedTotalDto {
    const targetScale = defaultDisplayDecimals(this.displayCurrency);
    const nativeBreakdown = mapToSortedCurrencyAmounts(rawMap, negateForDisplay);

    let numerator = 0n;
    let denominator = 1n;
    let valuedCount = 0;
    const missingCurrencies: string[] = [];
    const staleCurrencies: string[] = [];
    let oldestQuoteDate: IsoDate | null = null;

    // Operate directly on ExactDecimal values from rawMap (never re-parse padded strings, P1.4)
    const sortedEntries = [...rawMap.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [currency, rawVal] of sortedEntries) {
      if (isZeroExact(rawVal)) continue;
      const adjusted = negateForDisplay ? negExact(rawVal) : rawVal;

      const identity = currency === this.displayCurrency;
      const quote = identity
        ? { numerator: 1n, denominator: 1n, date: asOfDate }
        : this.lookupFxQuote(currency, asOfDate);
      if (!quote) {
        missingCurrencies.push(currency);
        continue;
      }
      const legNumerator = adjusted.mantissa * quote.numerator;
      const legDenominator = 10n ** BigInt(adjusted.scale) * quote.denominator;
      if (denominator === legDenominator) {
        numerator += legNumerator;
      } else {
        numerator = numerator * legDenominator + legNumerator * denominator;
        denominator *= legDenominator;
      }
      valuedCount++;
      if (identity) continue;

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
      amount: status === 'unvalued' ? null : roundedRatio(numerator, denominator, targetScale),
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
      hasBudgetResolutions: this.resolutions.length > 0,
      hasAutoAllocateRules: this.budgetEnvelopes.some((env) =>
        Boolean(env.autoAllocateRules?.length),
      ),
      txCount: this.transactions.length,
      balanceAssertionCount: this.balanceAssertions.length,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoLabel: topUndo?.label ?? null,
      redoLabel: topRedo?.label ?? null,
      ownerMode: this.ownerMode,
      ownerEmojis: this.ownerMode ? { ...this.ownerEmojis } : {},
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
      (f.txIds !== undefined && f.txIds !== null) ||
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

  private earliestTxDateUpTo(endDate: IsoDate): IsoDate | null {
    let earliest: IsoDate | null = null;
    for (const tx of this.transactions) {
      if (tx.date <= endDate && (!earliest || tx.date < earliest)) {
        earliest = tx.date;
      }
    }
    return earliest;
  }

  private buildMonthWindow(
    endDate: IsoDate,
    dateFrom: IsoDate | null,
    rangeMonths: number | null | undefined,
    defaultMonths: number,
    minMonths: number,
    dateFromCap: number,
    emptyAllMonths = minMonths,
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

    let count: number;
    if (dateFrom && dateFrom <= endDate) {
      const [year, month] = dateFrom.split('-').map(Number);
      const span = (endY - year!) * 12 + endM - month! + 1;
      count = Math.max(minMonths, Math.min(dateFromCap, span));
    } else if (rangeMonths == null) {
      count = Math.max(minMonths, Math.min(60, defaultMonths));
    } else if (rangeMonths === 0 || rangeMonths >= 60) {
      const earliest = this.earliestTxDateUpTo(endDate);
      if (earliest) {
        const [sY, sM] = earliest.split('-').map(Number);
        const span = (endY - sY!) * 12 + (endM - sM!) + 1;
        count = Math.max(minMonths, Math.min(60, span));
      } else {
        count = emptyAllMonths;
      }
    } else {
      count = Math.max(minMonths, Math.min(60, Math.floor(rangeMonths)));
    }

    const out: ReturnType<typeof makeEntry>[] = [];
    for (let offset = count - 1; offset >= 0; offset--) {
      const ym = this.stepYearMonth(endY, endM, -offset);
      out.push(makeEntry(ym.year, ym.month));
    }
    return out;
  }

  private dashboardMonthWindow(
    endDate: IsoDate,
    dateFrom: IsoDate | null,
    rangeMonths?: number | null,
  ): { year: number; month: number; label: string; start: IsoDate; end: IsoDate }[] {
    return this.buildMonthWindow(
      endDate,
      dateFrom,
      rangeMonths === 0 ? 1 : rangeMonths,
      6,
      1,
      12,
      6,
    );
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

  private reconcileDifference(
    lhs: ValuedTotalDto,
    rhs: ValuedTotalDto,
    difference: Map<string, ExactDecimal>,
    asOfDate: IsoDate,
  ): ValuedTotalDto {
    const net = this.valueCurrencyMap(difference, asOfDate, false);
    if (net.amount === null || lhs.amount === null || rhs.amount === null) return net;
    const staleCurrencies = [
      ...new Set([...lhs.staleCurrencies, ...rhs.staleCurrencies, ...net.staleCurrencies]),
    ].sort();
    const dates = [lhs.oldestQuoteDate, rhs.oldestQuoteDate, net.oldestQuoteDate]
      .filter((d): d is string => !!d)
      .sort();
    return {
      ...net,
      amount: formatExactDecimal(
        subExact(parseExactDecimal(lhs.amount)!, parseExactDecimal(rhs.amount)!),
        defaultDisplayDecimals(this.displayCurrency),
      ),
      status: net.missingCurrencies.length
        ? 'partial'
        : staleCurrencies.length
          ? 'stale'
          : 'complete',
      oldestQuoteDate: dates[0] ?? null,
      staleCurrencies,
    };
  }

  async getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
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
    const netWorth = this.reconcileDifference(assets, liabilities, netWorthRaw, asOfDate);

    const monthlyIncome = this.valueCurrencyMap(monthlyIncomeRaw, asOfDate, true);
    const monthlyExpenses = this.valueCurrencyMap(monthlyExpensesRaw, asOfDate, false);
    const monthlyNetSavings = this.reconcileDifference(
      monthlyIncome,
      monthlyExpenses,
      monthlySavingsRaw,
      asOfDate,
    );

    // Monthly series (6 months by default, up to 12 when dateFrom spans more, or rangeMonths when set)
    const monthWindow = this.dashboardMonthWindow(asOfDate, filterDateFrom, params?.rangeMonths);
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
      const savV = this.reconcileDifference(incV, expV, mSavRaw, mTo);
      const aV = this.valueCurrencyMap(mAssetsRaw, mTo, false);
      const lV = this.valueCurrencyMap(mLiabRaw, mTo, true);
      const nwV = this.reconcileDifference(aV, lV, mNwRaw, mTo);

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

    const allTotals = [
      assets,
      liabilities,
      netWorth,
      monthlyIncome,
      monthlyExpenses,
      monthlyNetSavings,
    ];
    const missingFxCurrencies = [...new Set(allTotals.flatMap((t) => t.missingCurrencies))].sort();
    const staleFxCurrencies = [...new Set(allTotals.flatMap((t) => t.staleCurrencies))].sort();
    let oldestFxDate: IsoDate | null = null;
    let anyUnvalued = false;
    let anyPartial = false;
    let anyValuedNonzero = false;
    for (const t of allTotals) {
      if (t.nativeBreakdown.length > 0 && t.amount !== null) {
        anyValuedNonzero = true;
      }
      if (t.oldestQuoteDate && (!oldestFxDate || t.oldestQuoteDate < oldestFxDate)) {
        oldestFxDate = t.oldestQuoteDate;
      }
      if (t.status === 'unvalued') anyUnvalued = true;
      else if (t.status === 'partial') anyPartial = true;
    }

    let fxCoverageStatus: ValuationStatus = 'complete';
    if (anyUnvalued && !anyValuedNonzero) {
      fxCoverageStatus = 'unvalued';
    } else if (anyPartial || missingFxCurrencies.length > 0) {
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
          rate:
            quote.directWire ??
            (() => {
              const rate = Number(quote.numerator) / Number(quote.denominator);
              const scale = rate >= 0.01 ? 6 : rate >= 0.0001 ? 8 : 12;
              return roundedRatio(quote.numerator, quote.denominator, scale).replace(/\.?0+$/, '');
            })(),
          quoteDate: quote.date,
          isStale: daysBetweenIso(quote.date, asOfDate) > STALE_FX_DAYS,
        };
      },
    );

    // Upcoming scheduled expenses beyond asOfDate (6M horizon, honoring slice predicates)
    const UPCOMING_HORIZON_MONTHS = 6;
    const UPCOMING_EXPENSES_LIMIT = 12;
    const upcomingTotalRaw = new Map<string, ExactDecimal>();
    let upcomingExpensesCount = 0;
    const nearestUpcoming: {
      date: IsoDate;
      seq: number;
      id: EntityId;
      label: string;
      account: string;
      kind: UpcomingExpenseKind;
      txExp: Map<string, ExactDecimal>;
    }[] = [];

    const compareUpcomingKey = (
      a: { date: IsoDate; seq: number; id: EntityId },
      b: { date: IsoDate; seq: number; id: EntityId },
    ) => a.date.localeCompare(b.date) || a.seq - b.seq || a.id - b.id;

    this.visitFutureExpenses(asOfDate, UPCOMING_HORIZON_MONTHS, filter, (entry) => {
      upcomingExpensesCount += 1;
      for (const [c, v] of entry.txExp.entries()) {
        addBalanceMap(upcomingTotalRaw, c, v);
      }

      const key = { date: entry.tx.date, seq: entry.tx.seq ?? 0, id: entry.tx.id };
      const shouldKeep =
        nearestUpcoming.length < UPCOMING_EXPENSES_LIMIT ||
        compareUpcomingKey(key, nearestUpcoming[nearestUpcoming.length - 1]!) < 0;
      if (!shouldKeep) return;

      const account = entry.primaryAccount ?? 'Expenses';
      const strippedAccount = account.includes(':')
        ? account.slice(account.indexOf(':') + 1)
        : account;
      const label = entry.tx.memo.trim() || entry.primaryPayee || strippedAccount;

      const candidate = {
        ...key,
        label,
        account,
        kind: entry.kind,
        txExp: entry.txExp,
      };
      let insertAt = nearestUpcoming.length;
      while (insertAt > 0 && compareUpcomingKey(candidate, nearestUpcoming[insertAt - 1]!) < 0) {
        insertAt--;
      }
      nearestUpcoming.splice(insertAt, 0, candidate);
      if (nearestUpcoming.length > UPCOMING_EXPENSES_LIMIT) {
        nearestUpcoming.pop();
      }
    });

    const upcomingExpenses: UpcomingExpenseItemDto[] = nearestUpcoming.map((item) => ({
      id: item.id,
      date: item.date,
      label: item.label,
      account: item.account,
      kind: item.kind,
      total: this.valueCurrencyMap(item.txExp, asOfDate, false),
    }));
    const upcomingExpensesTotal = this.valueCurrencyMap(upcomingTotalRaw, asOfDate, false);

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
      upcomingExpenses,
      upcomingExpensesTotal,
      upcomingExpensesCount,
    };
  }

  private visitFutureExpenses(
    asOfDate: IsoDate,
    horizonMonths: number,
    filter: RegisterFilter | null,
    onEntry: (entry: {
      tx: TransactionDto;
      kind: UpcomingExpenseKind;
      txExp: Map<string, ExactDecimal>;
      primaryAccount: string | null;
      primaryPayee: string | null;
    }) => void,
  ): void {
    const [asOfY, asOfM] = asOfDate.split('-').map(Number);
    const futureEndYm = this.stepYearMonth(asOfY!, asOfM!, horizonMonths);
    const futureEnd = this.monthEndIso(futureEndYm.year, futureEndYm.month);
    const hasSlice = this.hasSlicePredicates(filter);
    const futureSliceFilter: RegisterFilter = {
      ...(filter ?? EMPTY_REGISTER_FILTER),
      dateFrom: null,
      dateTo: null,
    };

    for (const tx of this.transactions) {
      if (tx.date <= asOfDate || tx.date > futureEnd) continue;
      if (!this.matchesTxFilter(tx, futureSliceFilter)) continue;

      const txExp = new Map<string, ExactDecimal>();
      let hasInst = false;
      let hasRep = false;
      let primaryAccount: string | null = null;
      let primaryPayee: string | null = null;

      for (const p of tx.postings) {
        if (!p.autoTrading) {
          for (const rawLink of p.links ?? []) {
            const linkKind = classifyPostingLink(rawLink);
            if (linkKind === 'inst') hasInst = true;
            else if (linkKind === 'rep') hasRep = true;
          }
        }
        if (hasSlice && !this.matchesPostingFilter(tx, p, futureSliceFilter)) continue;
        if (rootFromAccountName(p.account) === 'expenses') {
          const parsed = parsePostingAmount(p.amount);
          if (parsed && isPositiveExact(parsed.sum)) {
            addBalanceMap(txExp, p.currency, parsed.sum);
            if (primaryAccount === null) {
              primaryAccount = p.account;
              const trimmedPayee = p.payee?.trim();
              if (trimmedPayee) primaryPayee = trimmedPayee;
            }
          }
        }
      }

      if (txExp.size === 0) continue;

      const kind: UpcomingExpenseKind = hasInst
        ? 'installment'
        : hasRep
          ? 'recurring'
          : 'scheduled';
      onEntry({ tx, kind, txExp, primaryAccount, primaryPayee });
    }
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
      onBudget: boolean;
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
        onBudget: false,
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
            onBudget: Boolean(def?.onBudget),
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
        onBudget: node.onBudget,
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

    if (this.shouldIncludeBalances(filter)) {
      for (const bal of assertionStatuses) {
        if (!this.matchesBalanceFilter(bal, filter)) continue;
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

  private shouldIncludeBalances(filter: RegisterFilter): boolean {
    return (
      !filter.project &&
      !filter.tag &&
      !filter.payee &&
      !filter.link &&
      !filter.status &&
      !filter.kind &&
      (filter.txIds === undefined || filter.txIds === null)
    );
  }

  private matchesBalanceFilter(bal: BalanceAssertionStatusDto, filter: RegisterFilter): boolean {
    if (filter.dateFrom && bal.date < filter.dateFrom) return false;
    if (filter.dateTo && bal.date > filter.dateTo) return false;
    if (
      filter.accountPrefix &&
      bal.account !== filter.accountPrefix &&
      !bal.account.startsWith(`${filter.accountPrefix}:`)
    ) {
      return false;
    }
    if (filter.search && filter.search.trim()) {
      const q = filter.search.trim().toLowerCase();
      const hay =
        `balance assertion ${bal.date} ${bal.account} ${bal.currency} ${bal.expected}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  async getRegisterArchiveIndex(
    request: RegisterArchiveIndexRequest,
  ): Promise<RegisterArchiveIndexDto> {
    const { filter, sortDirection } = request;
    const assertionStatuses = this.evaluateAllBalanceAssertions();

    interface MonthAcc {
      year: number;
      month: number;
      yearMonth: string;
      txCount: number;
      balanceCount: number;
      pendingCount: number;
      failedAssertionCount: number;
      days: Set<IsoDate>;
    }

    const buckets = new Map<string, MonthAcc>();
    const years = new Set<number>();
    let totalCount = 0;

    const touchBucket = (date: IsoDate): MonthAcc => {
      const year = Number(date.slice(0, 4));
      const month = Number(date.slice(5, 7));
      const yearMonth = date.slice(0, 7);
      years.add(year);
      let acc = buckets.get(yearMonth);
      if (!acc) {
        acc = {
          year,
          month,
          yearMonth,
          txCount: 0,
          balanceCount: 0,
          pendingCount: 0,
          failedAssertionCount: 0,
          days: new Set([date]),
        };
        buckets.set(yearMonth, acc);
      } else {
        acc.days.add(date);
      }
      return acc;
    };

    for (const tx of this.transactions) {
      if (!this.matchesTxFilter(tx, filter)) continue;
      const acc = touchBucket(tx.date);
      acc.txCount += 1;
      if (tx.status === 'pending') acc.pendingCount += 1;
      totalCount += 1;
    }

    if (this.shouldIncludeBalances(filter)) {
      for (const bal of assertionStatuses) {
        if (!this.matchesBalanceFilter(bal, filter)) continue;
        const acc = touchBucket(bal.date);
        acc.balanceCount += 1;
        if (!bal.passed) acc.failedAssertionCount += 1;
        totalCount += 1;
      }
    }

    const sortedYears = [...years].sort((a, b) => (sortDirection === 'asc' ? a - b : b - a));
    const sortedMonths: RegisterMonthBucketDto[] = [...buckets.values()]
      .sort((a, b) => {
        const cmp = a.yearMonth.localeCompare(b.yearMonth);
        return sortDirection === 'asc' ? cmp : -cmp;
      })
      .map((acc) => ({
        year: acc.year,
        month: acc.month,
        yearMonth: acc.yearMonth,
        txCount: acc.txCount,
        balanceCount: acc.balanceCount,
        dayCount: acc.days.size,
        pendingCount: acc.pendingCount,
        failedAssertionCount: acc.failedAssertionCount,
      }));

    return {
      snapshotVersion: this.snapshotVersion,
      totalCount,
      years: sortedYears,
      months: sortedMonths,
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
    if (f.status && tx.status !== f.status) return false;
    if (f.kind && tx.kind !== f.kind) return false;
    if (f.project && tx.project !== f.project) return false;
    if (f.txIds !== undefined && f.txIds !== null && !f.txIds.includes(tx.id)) return false;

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

    if (f.dateFrom && tx.date < f.dateFrom) return false;
    if (f.dateTo && tx.date > f.dateTo) return false;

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
    for (const cap of this.projectBudgetCaps) currencies.add(cap.currency);
    for (const env of this.budgetEnvelopes) currencies.add(env.currency);
    for (const alloc of this.budgetAllocations) currencies.add(alloc.currency);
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
          onBudget: Boolean(a.onBudget),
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
    if (this.gitBackupState.mutationsLocked) {
      throw new Error('Ledger edits are locked until Git divergence is resolved.');
    }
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

  async upsertTransaction(
    input: UpsertTransactionInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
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
    expectedVersion: number,
  ): Promise<BatchMutationResultDto> {
    this.checkVersion(expectedVersion);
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

  async deleteTransaction(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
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

    const hasTxOrBalanceUndo = entry.txsBefore !== undefined || entry.balancesBefore !== undefined;
    const nextTxs = entry.txsBefore !== undefined ? cloneTxs(entry.txsBefore) : this.transactions;
    const nextBalances =
      entry.balancesBefore !== undefined
        ? cloneBalances(entry.balancesBefore)
        : this.balanceAssertions;
    if (hasTxOrBalanceUndo) {
      this.validateCandidateState(nextTxs, nextBalances, 'Undo');
    }
    const nextAccounts = entry.accountsBefore ? cloneAccounts(entry.accountsBefore) : this.accounts;
    const nextProjects = entry.projectsBefore ? cloneProjects(entry.projectsBefore) : this.projects;
    const nextCaps = entry.capsBefore ? cloneCaps(entry.capsBefore) : this.projectBudgetCaps;
    const nextEnvelopes = entry.envelopesBefore
      ? cloneEnvelopes(entry.envelopesBefore)
      : this.budgetEnvelopes;
    const nextAllocations = entry.allocationsBefore
      ? cloneAllocations(entry.allocationsBefore)
      : this.budgetAllocations;
    const nextBudgetStartDate =
      entry.budgetStartDateBefore !== undefined
        ? entry.budgetStartDateBefore
        : this.budgetStartDate;
    validateBudgetStateInMemory({
      accounts: nextAccounts,
      projects: nextProjects,
      budgetStartDate: nextBudgetStartDate,
      caps: nextCaps,
      envelopes: nextEnvelopes,
      allocations: nextAllocations,
    });

    this.undoStack.pop();
    if (entry.txsBefore !== undefined) this.transactions = nextTxs;
    if (entry.balancesBefore !== undefined) this.balanceAssertions = nextBalances;
    if (entry.fxBefore) {
      this.fxQuotes = entry.fxBefore.map((q) => ({ ...q }));
    }
    if (entry.accountsBefore) this.accounts = nextAccounts;
    if (entry.projectsBefore) this.projects = nextProjects;
    if (entry.budgetStartDateBefore !== undefined) this.budgetStartDate = nextBudgetStartDate;
    if (entry.capsBefore) this.projectBudgetCaps = nextCaps;
    if (entry.envelopesBefore) this.budgetEnvelopes = nextEnvelopes;
    if (entry.resolutionsBefore) this.resolutions = entry.resolutionsBefore;
    if (entry.allocationsBefore) this.budgetAllocations = nextAllocations;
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

    const hasTxOrBalanceRedo = entry.txsAfter !== undefined || entry.balancesAfter !== undefined;
    const nextTxs = entry.txsAfter !== undefined ? cloneTxs(entry.txsAfter) : this.transactions;
    const nextBalances =
      entry.balancesAfter !== undefined
        ? cloneBalances(entry.balancesAfter)
        : this.balanceAssertions;
    if (hasTxOrBalanceRedo) {
      this.validateCandidateState(nextTxs, nextBalances, 'Redo');
    }
    const nextAccounts = entry.accountsAfter ? cloneAccounts(entry.accountsAfter) : this.accounts;
    const nextProjects = entry.projectsAfter ? cloneProjects(entry.projectsAfter) : this.projects;
    const nextCaps = entry.capsAfter ? cloneCaps(entry.capsAfter) : this.projectBudgetCaps;
    const nextEnvelopes = entry.envelopesAfter
      ? cloneEnvelopes(entry.envelopesAfter)
      : this.budgetEnvelopes;
    const nextAllocations = entry.allocationsAfter
      ? cloneAllocations(entry.allocationsAfter)
      : this.budgetAllocations;
    const nextBudgetStartDate =
      entry.budgetStartDateAfter !== undefined ? entry.budgetStartDateAfter : this.budgetStartDate;
    validateBudgetStateInMemory({
      accounts: nextAccounts,
      projects: nextProjects,
      budgetStartDate: nextBudgetStartDate,
      caps: nextCaps,
      envelopes: nextEnvelopes,
      allocations: nextAllocations,
    });

    this.redoStack.pop();
    if (entry.txsAfter !== undefined) this.transactions = nextTxs;
    if (entry.balancesAfter !== undefined) this.balanceAssertions = nextBalances;
    if (entry.fxAfter) {
      this.fxQuotes = entry.fxAfter.map((q) => ({ ...q }));
    }
    if (entry.accountsAfter) this.accounts = nextAccounts;
    if (entry.projectsAfter) this.projects = nextProjects;
    if (entry.budgetStartDateAfter !== undefined) this.budgetStartDate = nextBudgetStartDate;
    if (entry.capsAfter) this.projectBudgetCaps = nextCaps;
    if (entry.envelopesAfter) this.budgetEnvelopes = nextEnvelopes;
    if (entry.resolutionsAfter) this.resolutions = entry.resolutionsAfter;
    if (entry.allocationsAfter) this.budgetAllocations = nextAllocations;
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

      this.recordMetaHistory(`Sync ${syncedQuotes.length} FX rates for ${today}`, {
        fxBefore,
        fxAfter: this.fxQuotes.map((q) => ({ ...q })),
      });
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

  setDemoOwnerConfig(ownerMode: boolean, ownerEmojis: Record<string, string> = {}): void {
    this.ownerMode = ownerMode;
    this.ownerEmojis = { ...ownerEmojis };
    this.snapshotVersion++;
    this.emitSnapshot();
  }

  private computeSavingsRatePct(income: ValuedTotalDto, netSavings: ValuedTotalDto): number | null {
    if (
      income.status === 'unvalued' ||
      netSavings.status === 'unvalued' ||
      income.amount === null ||
      netSavings.amount === null
    ) {
      return null;
    }
    const inc = Number(income.amount);
    const net = Number(netSavings.amount);
    if (!Number.isFinite(inc) || inc <= 0 || !Number.isFinite(net)) return null;
    return (Math.sign(net) * Math.round((Math.abs(net) / inc) * 1000)) / 10;
  }

  private positiveValuedExact(v: ValuedTotalDto): ExactDecimal | null {
    if (v.status === 'unvalued' || v.amount === null) return null;
    const parsed = parseExactDecimal(v.amount);
    return parsed && isPositiveExact(parsed) ? parsed : null;
  }

  async getCashflowAnalytics(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    sankeyDepth?: number | null;
  }): Promise<CashflowAnalyticsDto> {
    const filter = params?.filter ?? null;
    const hasSlice = this.hasSlicePredicates(filter);
    const filterDateFrom = filter?.dateFrom ?? null;
    const asOfDate = filter?.dateTo ?? params?.asOfDate ?? todayIso();
    const depthLimit = Math.max(1, Math.min(3, Math.floor(params?.sankeyDepth ?? 2)));
    const targetScale = defaultDisplayDecimals(this.displayCurrency);

    const monthWindow = this.buildMonthWindow(
      asOfDate,
      filterDateFrom,
      params?.rangeMonths,
      12,
      1,
      60,
    );

    let periodFrom: IsoDate | null;
    const periodTo: IsoDate = asOfDate;
    if (filterDateFrom) {
      periodFrom = filterDateFrom;
    } else if (hasSlice) {
      periodFrom = null;
    } else {
      periodFrom = monthWindow[0]?.start ?? asOfDate;
    }

    const monthlySeries: CashflowMonthPointDto[] = monthWindow.map((mw) => {
      const mFrom = filterDateFrom && filterDateFrom > mw.start ? filterDateFrom : mw.start;
      const mTo = mw.end < asOfDate ? mw.end : asOfDate;
      const mIncRaw = new Map<string, ExactDecimal>();
      const mExpRaw = new Map<string, ExactDecimal>();
      const mSavRaw = new Map<string, ExactDecimal>();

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
        } else {
          const mSlice = this.computeFilteredPostingBalances({
            ...(filter as RegisterFilter),
            dateFrom: mFrom,
            dateTo: mTo,
          });
          for (const [accName, currMap] of mSlice.balances.entries()) {
            const root = rootFromAccountName(accName);
            if (root === 'income' || root === 'expenses') {
              for (const [c, v] of currMap.entries()) {
                if (root === 'income') addBalanceMap(mIncRaw, c, v);
                else addBalanceMap(mExpRaw, c, v);
                addBalanceMap(mSavRaw, c, negExact(v));
              }
            }
          }
        }
      }

      const income = this.valueCurrencyMap(mIncRaw, mTo, true);
      const expenses = this.valueCurrencyMap(mExpRaw, mTo, false);
      const netSavings = this.reconcileDifference(income, expenses, mSavRaw, mTo);
      return {
        month: mw.label,
        income,
        expenses,
        netSavings,
        savingsRatePct: this.computeSavingsRatePct(income, netSavings),
      };
    });

    const periodAccountMap = new Map<string, Map<string, ExactDecimal>>();
    let matchedTxCount = 0;
    if (!hasSlice) {
      for (const tx of this.transactions) {
        if (periodFrom && tx.date < periodFrom) continue;
        if (tx.date > periodTo) continue;
        matchedTxCount++;
        for (const p of tx.postings) {
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          let accMap = periodAccountMap.get(p.account);
          if (!accMap) {
            accMap = new Map();
            periodAccountMap.set(p.account, accMap);
          }
          addBalanceMap(accMap, p.currency, parsed.sum);
        }
      }
    } else {
      const slice = this.computeFilteredPostingBalances({
        ...(filter as RegisterFilter),
        dateFrom: filterDateFrom,
        dateTo: periodTo,
      });
      matchedTxCount = slice.matchedTxCount;
      for (const [acc, map] of slice.balances.entries()) {
        periodAccountMap.set(acc, map);
      }
    }

    const totalIncRaw = new Map<string, ExactDecimal>();
    const totalExpRaw = new Map<string, ExactDecimal>();
    const totalSavRaw = new Map<string, ExactDecimal>();
    const incomeRolled = new Map<string, Map<string, ExactDecimal>>();
    const expenseRolled = new Map<string, Map<string, ExactDecimal>>();

    for (const [accName, currMap] of periodAccountMap.entries()) {
      const root = rootFromAccountName(accName);
      if (root !== 'income' && root !== 'expenses') continue;
      const parts = accName.split(':');
      let bucket: Map<string, ExactDecimal> | null = null;
      const getBucket = (): Map<string, ExactDecimal> | null => {
        if (parts.length < 2) return null;
        if (bucket) return bucket;
        const subLen = Math.min(parts.length - 1, depthLimit);
        const prefix = parts.slice(0, subLen + 1).join(':');
        const targetRolled = root === 'income' ? incomeRolled : expenseRolled;
        bucket = targetRolled.get(prefix) ?? null;
        if (!bucket) {
          bucket = new Map();
          targetRolled.set(prefix, bucket);
        }
        return bucket;
      };
      for (const [c, v] of currMap.entries()) {
        if (isZeroExact(v)) continue;
        const targetBucket = getBucket();
        if (root === 'income') {
          addBalanceMap(totalIncRaw, c, v);
          if (targetBucket) addBalanceMap(targetBucket, c, negExact(v));
        } else {
          addBalanceMap(totalExpRaw, c, v);
          if (targetBucket) addBalanceMap(targetBucket, c, v);
        }
        addBalanceMap(totalSavRaw, c, negExact(v));
      }
    }

    const totalIncome = this.valueCurrencyMap(totalIncRaw, asOfDate, true);
    const totalExpenses = this.valueCurrencyMap(totalExpRaw, asOfDate, false);
    const netSavings = this.reconcileDifference(totalIncome, totalExpenses, totalSavRaw, asOfDate);
    const savingsRatePct = this.computeSavingsRatePct(totalIncome, netSavings);

    // Sankey construction
    const stripRoot = (name: string) => {
      const idx = name.indexOf(':');
      return idx >= 0 ? name.slice(idx + 1) : name;
    };

    const incomeItems: {
      prefix: string;
      pos: ExactDecimal;
      dispMap: Map<string, ExactDecimal>;
      valued: ValuedTotalDto;
    }[] = [];
    for (const [prefix, dispMap] of incomeRolled.entries()) {
      const valued = this.valueCurrencyMap(dispMap, asOfDate, false);
      const pos = this.positiveValuedExact(valued);
      if (pos) incomeItems.push({ prefix, pos, dispMap, valued });
    }
    incomeItems.sort((a, b) => compareExact(b.pos, a.pos) || a.prefix.localeCompare(b.prefix));

    const sankeyNodes: SankeyNodeDto[] = [];
    const sankeyLinks: SankeyLinkDto[] = [];
    const hubId = 'hub:total-inflow';

    const keptIncome = incomeItems.slice(0, 8);
    const tailIncome = incomeItems.slice(8);
    let sumIn: ExactDecimal = ZERO_DECIMAL;

    for (const item of keptIncome) {
      const wire = formatExactDecimal(item.pos, targetScale);
      const valued = { ...item.valued, amount: wire };
      sumIn = addExact(sumIn, item.pos);
      const depth = Math.max(1, item.prefix.split(':').length - 1);
      const nodeId = `income:${item.prefix}`;
      sankeyNodes.push({
        id: nodeId,
        label: stripRoot(item.prefix),
        accountPrefix: item.prefix,
        column: 'income',
        depth,
        total: valued,
      });
      sankeyLinks.push({
        source: nodeId,
        target: hubId,
        value: wire,
        total: valued,
      });
    }

    if (tailIncome.length > 0) {
      const otherMap = new Map<string, ExactDecimal>();
      for (const item of tailIncome) {
        for (const [c, v] of item.dispMap.entries()) addBalanceMap(otherMap, c, v);
      }
      const valued = this.valueCurrencyMap(otherMap, asOfDate, false);
      const pos = this.positiveValuedExact(valued);
      if (pos) {
        const wire = formatExactDecimal(pos, targetScale);
        const fixedVal = { ...valued, amount: wire };
        sumIn = addExact(sumIn, pos);
        const nodeId = 'income:other';
        sankeyNodes.push({
          id: nodeId,
          label: 'Other Income',
          accountPrefix: null,
          column: 'income',
          depth: 1,
          total: fixedVal,
        });
        sankeyLinks.push({
          source: nodeId,
          target: hubId,
          value: wire,
          total: fixedVal,
        });
      }
    }

    interface ExpBucket {
      segs: string[];
      dispMap: Map<string, ExactDecimal>;
      pos: ExactDecimal;
    }

    const expLeafBuckets: ExpBucket[] = [];
    for (const [prefix, dispMap] of expenseRolled.entries()) {
      const valued = this.valueCurrencyMap(dispMap, asOfDate, false);
      const pos = this.positiveValuedExact(valued);
      if (pos) {
        expLeafBuckets.push({
          segs: prefix.split(':').slice(1),
          dispMap,
          pos,
        });
      }
    }

    const expenseNodes: SankeyNodeDto[] = [];
    const expenseLinks: SankeyLinkDto[] = [];

    const buildExpLayer = (
      items: ExpBucket[],
      level: number,
      parentNodeId: string,
      parentPrefix: string,
    ): ExactDecimal => {
      const grouped = new Map<
        string,
        {
          isDirect: boolean;
          seg: string;
          sum: ExactDecimal;
          map: Map<string, ExactDecimal>;
          items: ExpBucket[];
        }
      >();
      for (const it of items) {
        const seg = it.segs[level - 1];
        const key = seg !== undefined ? `n:${seg}` : 'd:__direct__';
        let g = grouped.get(key);
        if (!g) {
          g = {
            isDirect: seg === undefined,
            seg: seg ?? '(Direct)',
            sum: ZERO_DECIMAL,
            map: new Map(),
            items: [],
          };
          grouped.set(key, g);
        }
        g.sum = addExact(g.sum, it.pos);
        for (const [c, v] of it.dispMap.entries()) addBalanceMap(g.map, c, v);
        g.items.push(it);
      }

      const candidates = [...grouped.values()]
        .filter((g) => isPositiveExact(g.sum))
        .sort((a, b) => compareExact(b.sum, a.sum) || a.seg.localeCompare(b.seg));

      const kept = candidates.slice(0, 8);
      const tail = candidates.slice(8);
      let layerSum: ExactDecimal = ZERO_DECIMAL;

      for (const g of kept) {
        layerSum = addExact(layerSum, g.sum);
        const wire = formatExactDecimal(g.sum, targetScale);
        const fullPrefix = g.isDirect ? parentPrefix : `${parentPrefix}:${g.seg}`;
        const nodeId = g.isDirect
          ? `expense-direct:${level}:${parentPrefix}`
          : `expense:${level}:${fullPrefix}`;
        const label = g.isDirect ? `${stripRoot(parentPrefix)} (Direct)` : g.seg;
        const valued = { ...this.valueCurrencyMap(g.map, asOfDate, false), amount: wire };

        expenseNodes.push({
          id: nodeId,
          label,
          accountPrefix: fullPrefix,
          column: 'expense',
          depth: level,
          total: valued,
        });
        expenseLinks.push({
          source: parentNodeId,
          target: nodeId,
          value: wire,
          total: valued,
        });

        const hasDeeper =
          !g.isDirect && level < depthLimit && g.items.some((it) => it.segs.length > level);
        if (hasDeeper) {
          buildExpLayer(g.items, level + 1, nodeId, fullPrefix);
        }
      }

      if (tail.length > 0) {
        let otherSum: ExactDecimal = ZERO_DECIMAL;
        const otherMap = new Map<string, ExactDecimal>();
        for (const g of tail) {
          otherSum = addExact(otherSum, g.sum);
          for (const [c, v] of g.map.entries()) addBalanceMap(otherMap, c, v);
        }
        if (isPositiveExact(otherSum)) {
          layerSum = addExact(layerSum, otherSum);
          const wire = formatExactDecimal(otherSum, targetScale);
          const nodeId = `expense-other:${level}:${parentPrefix}`;
          const label = level === 1 ? 'Other Expenses' : 'Other';
          const valued = { ...this.valueCurrencyMap(otherMap, asOfDate, false), amount: wire };
          expenseNodes.push({
            id: nodeId,
            label,
            accountPrefix: null,
            column: 'expense',
            depth: level,
            total: valued,
          });
          expenseLinks.push({
            source: parentNodeId,
            target: nodeId,
            value: wire,
            total: valued,
          });
        }
      }

      return layerSum;
    };

    let sumOutExp = buildExpLayer(expLeafBuckets, 1, hubId, 'Expenses');

    // Ribbons are positive magnitudes. Refunds and reversals run in the opposite
    // direction, including any cent difference from rounding the portfolio once.
    const auditedNet = netSavings.amount === null ? null : parseExactDecimal(netSavings.amount);
    if (auditedNet) {
      const adjustment = subExact(auditedNet, subExact(sumIn, sumOutExp));
      if (!isZeroExact(adjustment)) {
        const inflow = isPositiveExact(adjustment);
        const value = inflow ? adjustment : negExact(adjustment);
        const wire = formatExactDecimal(value, targetScale);
        const id = 'adjustment:cashflow';
        const total = { ...netSavings, amount: wire, nativeBreakdown: [] };
        sankeyNodes.push({
          id,
          label: inflow ? 'Refunds / adjustments' : 'Reversals / adjustments',
          accountPrefix: null,
          depth: 1,
          column: inflow ? 'income' : 'expense',
          total,
        });
        sankeyLinks.push({
          source: inflow ? id : hubId,
          target: inflow ? hubId : id,
          value: wire,
          total,
        });
        if (inflow) sumIn = addExact(sumIn, value);
        else sumOutExp = addExact(sumOutExp, value);
      }
    }
    if (isPositiveExact(sumIn) || isPositiveExact(sumOutExp)) {
      const cmp = compareExact(sumIn, sumOutExp);
      const hubAmount = cmp >= 0 ? sumIn : sumOutExp;
      const hubWire = formatExactDecimal(hubAmount, targetScale);

      if (cmp < 0 && auditedNet) {
        const drawdown = subExact(sumOutExp, sumIn);
        const ddWire = formatExactDecimal(drawdown, targetScale);
        const ddTotal: ValuedTotalDto = {
          ...netSavings,
          amount: ddWire,
          nativeBreakdown: netSavings.nativeBreakdown.map((entry) => ({
            ...entry,
            amount: formatExactDecimal(negExact(parseExactDecimal(entry.amount)!)),
          })),
        };
        sankeyNodes.push({
          id: 'income:drawdown',
          label: 'Savings Drawdown',
          accountPrefix: null,
          column: 'income',
          depth: 1,
          total: ddTotal,
        });
        sankeyLinks.push({
          source: 'income:drawdown',
          target: hubId,
          value: ddWire,
          total: ddTotal,
        });
      }

      const baseHubTotal = cmp >= 0 ? totalIncome : totalExpenses;
      sankeyNodes.push({
        id: hubId,
        label: 'Total Cashflow',
        accountPrefix: null,
        column: 'hub',
        depth: 0,
        total: {
          ...baseHubTotal,
          amount: hubWire,
          status: baseHubTotal.status === 'unvalued' ? 'partial' : baseHubTotal.status,
        },
      });

      sankeyNodes.push(...expenseNodes);
      sankeyLinks.push(...expenseLinks);

      if (cmp > 0 && auditedNet) {
        const savings = subExact(sumIn, sumOutExp);
        const savWire = formatExactDecimal(savings, targetScale);
        const savTotal: ValuedTotalDto = {
          ...netSavings,
          amount: savWire,
          status: netSavings.status === 'unvalued' ? 'partial' : netSavings.status,
        };
        sankeyNodes.push({
          id: 'savings:net',
          label: 'Net Savings',
          accountPrefix: null,
          column: 'savings',
          depth: 1,
          total: savTotal,
        });
        sankeyLinks.push({
          source: hubId,
          target: 'savings:net',
          value: savWire,
          total: savTotal,
        });
      }
    } else {
      sankeyNodes.length = 0;
      sankeyLinks.length = 0;
    }

    return {
      asOfDate,
      periodFrom,
      periodTo,
      displayCurrency: this.displayCurrency,
      isFiltered: hasSlice,
      matchedTxCount,
      totalIncome,
      totalExpenses,
      netSavings,
      savingsRatePct,
      monthlySeries,
      sankeyNodes,
      sankeyLinks,
    };
  }

  async getHierarchyBreakdown(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rootType: AccountRootType;
  }): Promise<HierarchyBreakdownDto> {
    const filter = params.filter ?? null;
    const hasSlice = this.hasSlicePredicates(filter);
    const filterDateFrom = filter?.dateFrom ?? null;
    const asOfDate = filter?.dateTo ?? params.asOfDate ?? todayIso();
    const rootType = params.rootType;
    const isFlow = rootType === 'expenses' || rootType === 'income';
    const negate = DISPLAY_NEGATED_ROOTS.has(rootType);

    const accumulateRange = (from: IsoDate | null, to: IsoDate) => {
      const map = new Map<string, Map<string, ExactDecimal>>();
      for (const tx of this.transactions) {
        if (from && tx.date < from) continue;
        if (tx.date > to) continue;
        for (const p of tx.postings) {
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          let accMap = map.get(p.account);
          if (!accMap) {
            accMap = new Map();
            map.set(p.account, accMap);
          }
          addBalanceMap(accMap, p.currency, parsed.sum);
        }
      }
      return map;
    };

    let rawAccountMap: Map<string, Map<string, ExactDecimal>>;
    let periodFrom: IsoDate | null;

    if (!isFlow) {
      if (!hasSlice && !filterDateFrom) {
        rawAccountMap = this.computeBalancesUpTo(asOfDate);
        periodFrom = null;
      } else if (hasSlice) {
        rawAccountMap = this.computeFilteredPostingBalances({
          ...(filter as RegisterFilter),
          dateFrom: filterDateFrom,
          dateTo: asOfDate,
        }).balances;
        periodFrom = filterDateFrom;
      } else {
        rawAccountMap = accumulateRange(filterDateFrom, asOfDate);
        periodFrom = filterDateFrom;
      }
    } else if (filterDateFrom) {
      rawAccountMap = hasSlice
        ? this.computeFilteredPostingBalances({
            ...(filter as RegisterFilter),
            dateFrom: filterDateFrom,
            dateTo: asOfDate,
          }).balances
        : accumulateRange(filterDateFrom, asOfDate);
      periodFrom = filterDateFrom;
    } else if (hasSlice) {
      rawAccountMap = this.computeFilteredPostingBalances({
        ...(filter as RegisterFilter),
        dateFrom: null,
        dateTo: asOfDate,
      }).balances;
      periodFrom = null;
    } else {
      const ytdStart = `${asOfDate.slice(0, 4)}-01-01`;
      const ytdMap = accumulateRange(ytdStart, asOfDate);
      const hasYtdActivity = this.transactions.some(
        (tx) =>
          tx.date >= ytdStart &&
          tx.date <= asOfDate &&
          tx.postings.some((p) => rootFromAccountName(p.account) === rootType),
      );
      if (hasYtdActivity) {
        rawAccountMap = ytdMap;
        periodFrom = ytdStart;
      } else {
        rawAccountMap = accumulateRange(null, asOfDate);
        periodFrom = null;
      }
    }

    interface MutableBreakNode {
      account: string;
      segment: string;
      depth: number;
      directDisp: Map<string, ExactDecimal>;
      children: Map<string, MutableBreakNode>;
    }

    const rootLabel = ROOT_LABEL[rootType];
    const rootMutable: MutableBreakNode = {
      account: rootLabel,
      segment: rootLabel,
      depth: 0,
      directDisp: new Map(),
      children: new Map(),
    };

    for (const [accName, currMap] of rawAccountMap.entries()) {
      if (rootFromAccountName(accName) !== rootType) continue;
      const parts = accName.split(':');
      let cursor = rootMutable;
      let pathAcc = rootLabel;
      for (let i = 1; i < parts.length; i++) {
        const seg = parts[i]!;
        pathAcc = `${pathAcc}:${seg}`;
        let child = cursor.children.get(seg);
        if (!child) {
          child = {
            account: pathAcc,
            segment: seg,
            depth: i,
            directDisp: new Map(),
            children: new Map(),
          };
          cursor.children.set(seg, child);
        }
        cursor = child;
      }
      for (const [c, v] of currMap.entries()) {
        if (isZeroExact(v)) continue;
        addBalanceMap(cursor.directDisp, c, negate ? negExact(v) : v);
      }
    }

    const stripRoot = (name: string) => {
      const idx = name.indexOf(':');
      return idx >= 0 ? name.slice(idx + 1) : name;
    };

    const shouldInclude = (
      dispMap: Map<string, ExactDecimal>,
      valued: ValuedTotalDto,
    ): { included: boolean; rank: ExactDecimal | null } => {
      let hasAny = false;
      for (const [, v] of dispMap.entries()) {
        if (!isZeroExact(v)) hasAny = true;
      }
      if (!hasAny) return { included: false, rank: null };
      if (valued.status === 'unvalued') {
        return { included: hasAny, rank: null };
      }
      const pos = this.positiveValuedExact(valued);
      return pos ? { included: true, rank: pos } : { included: false, rank: null };
    };

    const buildDtoNode = (
      node: MutableBreakNode,
    ): {
      dto: HierarchyBreakdownNodeDto;
      rollupDisp: Map<string, ExactDecimal>;
      rank: ExactDecimal | null;
    } | null => {
      const directValued =
        node.directDisp.size > 0 ? this.valueCurrencyMap(node.directDisp, asOfDate, false) : null;
      const directCheck = directValued
        ? shouldInclude(node.directDisp, directValued)
        : { included: false, rank: null };

      const builtChildren: {
        dto: HierarchyBreakdownNodeDto;
        rollupDisp: Map<string, ExactDecimal>;
        rank: ExactDecimal | null;
      }[] = [];

      for (const child of node.children.values()) {
        const built = buildDtoNode(child);
        if (built) builtChildren.push(built);
      }

      if (node.depth > 0 && builtChildren.length === 0 && !directCheck.included) {
        return null;
      }

      if (builtChildren.length > 0 && directCheck.included && directValued) {
        builtChildren.push({
          dto: {
            account: node.account,
            segment: '(Direct)',
            label: '(Direct)',
            depth: node.depth + 1,
            isLeaf: true,
            total: directValued,
            sharePct: null,
            children: [],
          },
          rollupDisp: new Map(node.directDisp),
          rank: directCheck.rank,
        });
      }

      builtChildren.sort((a, b) => {
        if (a.rank && b.rank) {
          return compareExact(b.rank, a.rank) || a.dto.segment.localeCompare(b.dto.segment);
        }
        if (a.rank) return -1;
        if (b.rank) return 1;
        return a.dto.segment.localeCompare(b.dto.segment);
      });

      let rollupDisp: Map<string, ExactDecimal>;
      let total: ValuedTotalDto;
      let rank: ExactDecimal | null;

      if (builtChildren.length === 0) {
        rollupDisp = new Map(node.directDisp);
        total = directValued ?? this.valueCurrencyMap(new Map(), asOfDate, false);
        rank = directCheck.rank;
      } else {
        rollupDisp = new Map();
        for (const ch of builtChildren) {
          for (const [c, v] of ch.rollupDisp.entries()) addBalanceMap(rollupDisp, c, v);
        }
        total = this.valueCurrencyMap(rollupDisp, asOfDate, false);
        rank = this.positiveValuedExact(total);
      }

      return {
        dto: {
          account: node.account,
          segment: node.segment,
          label: node.depth === 0 ? node.account : stripRoot(node.account),
          depth: node.depth,
          isLeaf: builtChildren.length === 0,
          total,
          sharePct: null,
          children: builtChildren.map((c) => c.dto),
        },
        rollupDisp,
        rank,
      };
    };

    const builtRoot = buildDtoNode(rootMutable)!;
    const rootNum =
      builtRoot.rank && builtRoot.dto.total.amount ? Number(builtRoot.dto.total.amount) : 0;

    const assignShares = (n: HierarchyBreakdownNodeDto) => {
      if (n.depth === 0) {
        n.sharePct = rootNum > 0 ? 100 : null;
      } else if (rootNum > 0 && n.total.status !== 'unvalued' && n.total.amount !== null) {
        const val = Number(n.total.amount);
        n.sharePct =
          Number.isFinite(val) && val > 0
            ? Math.min(100, Math.max(0, Math.round((val / rootNum) * 1000) / 10))
            : null;
      } else {
        n.sharePct = null;
      }
      for (const ch of n.children) assignShares(ch);
    };
    assignShares(builtRoot.dto);

    const exposureRanked: { rank: ExactDecimal | null; dto: CurrencyExposureItemDto }[] = [];
    for (const [currency, amt] of builtRoot.rollupDisp.entries()) {
      if (isZeroExact(amt)) continue;
      const singleMap = new Map<string, ExactDecimal>([[currency, amt]]);
      const valuedTotal = this.valueCurrencyMap(singleMap, asOfDate, false);
      const rank = this.positiveValuedExact(valuedTotal);
      const valNum = rank && valuedTotal.amount ? Number(valuedTotal.amount) : 0;
      const sharePct =
        rootNum > 0 && rank && Number.isFinite(valNum) && valNum > 0
          ? Math.min(100, Math.max(0, Math.round((valNum / rootNum) * 1000) / 10))
          : null;
      const nativeAmount =
        valuedTotal.nativeBreakdown[0]?.amount ??
        formatExactDecimal(amt, defaultDisplayDecimals(currency));
      exposureRanked.push({
        rank,
        dto: {
          currency,
          nativeAmount,
          valuedTotal,
          sharePct,
        },
      });
    }

    exposureRanked.sort((a, b) => {
      if (a.rank && b.rank) {
        return compareExact(b.rank, a.rank) || a.dto.currency.localeCompare(b.dto.currency);
      }
      if (a.rank) return -1;
      if (b.rank) return 1;
      return a.dto.currency.localeCompare(b.dto.currency);
    });

    return {
      asOfDate,
      periodFrom,
      periodTo: asOfDate,
      displayCurrency: this.displayCurrency,
      rootType,
      isFiltered: hasSlice,
      root: builtRoot.dto,
      currencyExposure: exposureRanked.map((e) => e.dto),
    };
  }

  async getNetWorthAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    groupBy: NetWorthGroupBy;
  }): Promise<NetWorthAnalyticsDto> {
    const filter = params.filter ?? null;
    const hasSlice = this.hasSlicePredicates(filter);
    const filterDateFrom = filter?.dateFrom ?? null;
    const asOfDate = filter?.dateTo ?? params.asOfDate ?? todayIso();
    const effectiveGroupBy: NetWorthGroupBy =
      params.groupBy === 'owner' && !this.ownerMode ? 'category' : params.groupBy;
    const knownOwners =
      effectiveGroupBy === 'owner'
        ? detectKnownOwners(this.accounts, this.ownerEmojis)
        : new Set<string>();

    const monthWindow = this.buildMonthWindow(
      asOfDate,
      filterDateFrom,
      params.rangeMonths,
      12,
      2,
      60,
    );
    const endDates = monthWindow.map((m) => (m.end < asOfDate ? m.end : asOfDate));

    const ordered = this.transactions
      .filter((tx) => tx.date <= asOfDate && (!hasSlice || this.matchesTxFilter(tx, filter!)))
      .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    let cursor = 0;
    const running = new Map<string, Map<string, ExactDecimal>>();
    const monthTotals: {
      assetsRaw: Map<string, ExactDecimal>;
      liabRaw: Map<string, ExactDecimal>;
      nwRaw: Map<string, ExactDecimal>;
    }[] = [];

    const assetMeta = new Map<string, { label: string; accountPrefix: string | null }>();
    const liabMeta = new Map<string, { label: string; accountPrefix: string | null }>();
    const monthAssetBuckets: Map<string, Map<string, ExactDecimal>>[] = [];
    const monthLiabBuckets: Map<string, Map<string, ExactDecimal>>[] = [];

    const classify = (
      accName: string,
      root: 'assets' | 'liabilities',
    ): { key: string; label: string; accountPrefix: string | null } => {
      const parts = accName.split(':');
      const rootPrefix = ROOT_LABEL[root];
      if (effectiveGroupBy === 'category') {
        const seg = parts[1] ?? rootPrefix;
        return { key: seg, label: seg, accountPrefix: `${rootPrefix}:${seg}` };
      }
      if (parts.length >= 3 && knownOwners.has(parts[1]!)) {
        const owner = parts[1]!;
        return { key: owner, label: owner, accountPrefix: `${rootPrefix}:${owner}` };
      }
      return { key: 'Shared', label: 'Shared', accountPrefix: null };
    };

    for (const to of endDates) {
      while (cursor < ordered.length && ordered[cursor]!.date <= to) {
        const tx = ordered[cursor++]!;
        for (const posting of tx.postings) {
          const root = rootFromAccountName(posting.account);
          if (root !== 'assets' && root !== 'liabilities') continue;
          if (hasSlice && !this.matchesPostingFilter(tx, posting, filter!)) continue;
          const balance = running.get(posting.account) ?? new Map<string, ExactDecimal>();
          addBalanceMap(balance, posting.currency, parsePostingAmount(posting.amount)!.sum);
          running.set(posting.account, balance);
        }
      }
      const assetsRaw = new Map<string, ExactDecimal>();
      const liabRaw = new Map<string, ExactDecimal>();
      const nwRaw = new Map<string, ExactDecimal>();
      const aBuckets = new Map<string, Map<string, ExactDecimal>>();
      const lBuckets = new Map<string, Map<string, ExactDecimal>>();
      for (const [accName, currMap] of running.entries()) {
        const root = rootFromAccountName(accName);
        if (root !== 'assets' && root !== 'liabilities') continue;
        if (![...currMap.values()].some((v) => !isZeroExact(v))) continue;
        for (const [c, v] of currMap) {
          addBalanceMap(root === 'assets' ? assetsRaw : liabRaw, c, v);
          addBalanceMap(nwRaw, c, v);
        }
        const negate = root === 'liabilities';
        if (effectiveGroupBy === 'currency') {
          for (const [c, v] of currMap.entries()) {
            if (isZeroExact(v)) continue;
            const disp = negate ? negExact(v) : v;
            const targetMeta = root === 'assets' ? assetMeta : liabMeta;
            const targetBuckets = root === 'assets' ? aBuckets : lBuckets;
            if (!targetMeta.has(c)) targetMeta.set(c, { label: c, accountPrefix: null });
            let bMap = targetBuckets.get(c);
            if (!bMap) {
              bMap = new Map();
              targetBuckets.set(c, bMap);
            }
            addBalanceMap(bMap, c, disp);
          }
        } else {
          const info = classify(accName, root);
          const targetMeta = root === 'assets' ? assetMeta : liabMeta;
          const targetBuckets = root === 'assets' ? aBuckets : lBuckets;
          if (!targetMeta.has(info.key)) {
            targetMeta.set(info.key, { label: info.label, accountPrefix: info.accountPrefix });
          }
          let bMap = targetBuckets.get(info.key);
          if (!bMap) {
            bMap = new Map();
            targetBuckets.set(info.key, bMap);
          }
          for (const [c, v] of currMap.entries()) {
            if (isZeroExact(v)) continue;
            addBalanceMap(bMap, c, negate ? negExact(v) : v);
          }
        }
      }
      monthTotals.push({ assetsRaw, liabRaw, nwRaw });
      monthAssetBuckets.push(aBuckets);
      monthLiabBuckets.push(lBuckets);
    }

    const selectTopKeys = (
      meta: Map<string, { label: string; accountPrefix: string | null }>,
      bucketsByMonth: Map<string, Map<string, ExactDecimal>>[],
    ) => {
      const lastIdx = Math.max(0, bucketsByMonth.length - 1);
      const ranked: { latest: ExactDecimal; max: ExactDecimal; key: string }[] = [];
      for (const key of meta.keys()) {
        let latest = ZERO_DECIMAL;
        let max = ZERO_DECIMAL;
        let anyNonEmpty = false;
        bucketsByMonth.forEach((mBuckets, idx) => {
          const bMap = mBuckets.get(key);
          if (bMap && bMap.size > 0) {
            anyNonEmpty = true;
            const valued = this.valueCurrencyMap(bMap, endDates[idx]!, false);
            const parsed =
              valued.status !== 'unvalued' && valued.amount
                ? parseExactDecimal(valued.amount)
                : null;
            if (parsed) {
              const absVal = isNegativeExact(parsed) ? negExact(parsed) : parsed;
              if (compareExact(absVal, max) > 0) max = absVal;
              if (idx === lastIdx) latest = absVal;
            }
          }
        });
        if (anyNonEmpty) {
          ranked.push({ latest, max, key });
        }
      }
      ranked.sort(
        (a, b) =>
          compareExact(b.latest, a.latest) ||
          compareExact(b.max, a.max) ||
          a.key.localeCompare(b.key),
      );
      const hasOther = ranked.length > 5;
      const top = hasOther ? ranked.slice(0, 5) : ranked;
      const keptSet = new Set(top.map((t) => t.key));
      const keysOut: SeriesKeyDto[] = top.map((t) => {
        const m = meta.get(t.key)!;
        return { key: t.key, label: m.label, accountPrefix: m.accountPrefix };
      });
      if (hasOther) {
        let key = 'Other';
        while (keptSet.has(key)) key += ' (remaining)';
        keysOut.push({ key, label: key, accountPrefix: null });
      }
      return { keysOut, keptSet, hasOther };
    };

    const assetSelection = selectTopKeys(assetMeta, monthAssetBuckets);
    const liabSelection = selectTopKeys(liabMeta, monthLiabBuckets);

    const points: NetWorthSeriesPointDto[] = monthWindow.map((mw, idx) => {
      const to = endDates[idx]!;
      const { assetsRaw, liabRaw, nwRaw } = monthTotals[idx]!;
      const assetsTotal = this.valueCurrencyMap(assetsRaw, to, false);
      const liabilitiesTotal = this.valueCurrencyMap(liabRaw, to, true);
      const netWorth = this.reconcileDifference(assetsTotal, liabilitiesTotal, nwRaw, to);

      const buildSlices = (
        sel: ReturnType<typeof selectTopKeys>,
        mBuckets: Map<string, Map<string, ExactDecimal>>,
      ): SeriesSliceDto[] => {
        const otherMap = new Map<string, ExactDecimal>();
        if (sel.hasOther) {
          for (const [k, bMap] of mBuckets.entries()) {
            if (!sel.keptSet.has(k)) {
              for (const [c, v] of bMap.entries()) addBalanceMap(otherMap, c, v);
            }
          }
        }
        return sel.keysOut.map((sk) => {
          const bMap = !sel.keptSet.has(sk.key)
            ? otherMap
            : (mBuckets.get(sk.key) ?? new Map<string, ExactDecimal>());
          return {
            key: sk.key,
            total: this.valueCurrencyMap(bMap, to, false),
          };
        });
      };

      return {
        month: mw.label,
        date: to,
        assetsTotal,
        liabilitiesTotal,
        netWorth,
        assetSlices: buildSlices(assetSelection, monthAssetBuckets[idx]!),
        liabilitySlices: buildSlices(liabSelection, monthLiabBuckets[idx]!),
      };
    });

    return {
      asOfDate,
      displayCurrency: this.displayCurrency,
      groupBy: effectiveGroupBy,
      ownerModeEnabled: this.ownerMode,
      isFiltered: hasSlice,
      assetSeriesKeys: assetSelection.keysOut,
      liabilitySeriesKeys: liabSelection.keysOut,
      points,
    };
  }

  async getActivityAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    year?: number | null;
    dimension: ActivityDimension;
    selectedProject?: string | null;
    upcomingMonths?: number | null;
  }): Promise<ActivityAnalyticsDto> {
    const filter = params.filter ?? null;
    const hasSlice = this.hasSlicePredicates(filter);
    const filterDateFrom = filter?.dateFrom ?? null;
    const asOfDate = filter?.dateTo ?? params.asOfDate ?? todayIso();
    const asOfYear = Number(asOfDate.slice(0, 4));

    const yearSet = new Set<number>([asOfYear]);
    for (const tx of this.transactions) {
      if (tx.date <= asOfDate) {
        yearSet.add(Number(tx.date.slice(0, 4)));
      }
    }
    const availableYears = [...yearSet].sort((a, b) => b - a);
    const targetYear = params.year ?? asOfYear;

    const yearStart = `${String(targetYear).padStart(4, '0')}-01-01`;
    const yearEnd = `${String(targetYear).padStart(4, '0')}-12-31`;
    const calFrom = filterDateFrom && filterDateFrom > yearStart ? filterDateFrom : yearStart;
    const calTo = yearEnd < asOfDate ? yearEnd : asOfDate;

    const baseFilter: RegisterFilter = {
      ...(filter ?? EMPTY_REGISTER_FILTER),
      dateFrom: calFrom,
      dateTo: calTo,
    };

    const dailyCalendar: DailyActivityCellDto[] = [];
    if (calFrom <= calTo) {
      const byDay = new Map<
        IsoDate,
        { txCount: number; expRaw: Map<string, ExactDecimal>; incRaw: Map<string, ExactDecimal> }
      >();
      for (const tx of this.transactions) {
        if (!this.matchesTxFilter(tx, baseFilter)) continue;
        let entry = byDay.get(tx.date);
        if (!entry) {
          entry = { txCount: 0, expRaw: new Map(), incRaw: new Map() };
          byDay.set(tx.date, entry);
        }
        entry.txCount += 1;
        for (const p of tx.postings) {
          if (hasSlice && !this.matchesPostingFilter(tx, p, baseFilter)) continue;
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          const root = rootFromAccountName(p.account);
          if (root === 'expenses') addBalanceMap(entry.expRaw, p.currency, parsed.sum);
          else if (root === 'income') addBalanceMap(entry.incRaw, p.currency, parsed.sum);
        }
      }

      for (const [date, entry] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const expenses = this.valueCurrencyMap(entry.expRaw, date, false);
        const income = this.valueCurrencyMap(entry.incRaw, date, true);
        const netRaw = new Map<string, ExactDecimal>();
        for (const [c, v] of entry.incRaw.entries()) addBalanceMap(netRaw, c, negExact(v));
        for (const [c, v] of entry.expRaw.entries()) addBalanceMap(netRaw, c, negExact(v));
        const net = this.reconcileDifference(income, expenses, netRaw, date);
        dailyCalendar.push({
          date,
          txCount: entry.txCount,
          expenses,
          income,
          net,
        });
      }
    }

    interface DimAcc {
      txCount: number;
      grossRaw: Map<string, ExactDecimal>;
      netRaw: Map<string, ExactDecimal>;
      incRaw: Map<string, ExactDecimal>;
    }

    const dimFilter: RegisterFilter = {
      ...(filter ?? EMPTY_REGISTER_FILTER),
      dateFrom: filterDateFrom,
      dateTo: asOfDate,
    };
    const dimMap = new Map<string, DimAcc>();
    const projectMeta = new Map(this.projects.map((p) => [p.name, p]));

    const selectedProj = params.selectedProject?.trim() || null;
    let projTxCount = 0;
    const projGrossRaw = new Map<string, ExactDecimal>();
    const projNetRaw = new Map<string, ExactDecimal>();
    const projByDay = new Map<IsoDate, Map<string, ExactDecimal>>();
    const projByAcc = new Map<string, Map<string, ExactDecimal>>();

    const ensureDim = (key: string): DimAcc => {
      let d = dimMap.get(key);
      if (!d) {
        d = { txCount: 0, grossRaw: new Map(), netRaw: new Map(), incRaw: new Map() };
        dimMap.set(key, d);
      }
      return d;
    };

    for (const tx of this.transactions) {
      if (!this.matchesTxFilter(tx, dimFilter)) continue;

      if (selectedProj && tx.project === selectedProj) {
        projTxCount += 1;
        for (const p of tx.postings) {
          if (hasSlice && !this.matchesPostingFilter(tx, p, dimFilter)) continue;
          if (rootFromAccountName(p.account) !== 'expenses') continue;
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          if (isPositiveExact(parsed.sum)) addBalanceMap(projGrossRaw, p.currency, parsed.sum);
          addBalanceMap(projNetRaw, p.currency, parsed.sum);
          let dayMap = projByDay.get(tx.date);
          if (!dayMap) {
            dayMap = new Map();
            projByDay.set(tx.date, dayMap);
          }
          addBalanceMap(dayMap, p.currency, parsed.sum);
          let accMap = projByAcc.get(p.account);
          if (!accMap) {
            accMap = new Map();
            projByAcc.set(p.account, accMap);
          }
          addBalanceMap(accMap, p.currency, parsed.sum);
        }
      }

      if (params.dimension === 'project') {
        if (!tx.project) continue;
        const entry = ensureDim(tx.project);
        entry.txCount += 1;
        for (const p of tx.postings) {
          if (hasSlice && !this.matchesPostingFilter(tx, p, dimFilter)) continue;
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          const root = rootFromAccountName(p.account);
          if (root === 'expenses') {
            if (isPositiveExact(parsed.sum)) addBalanceMap(entry.grossRaw, p.currency, parsed.sum);
            addBalanceMap(entry.netRaw, p.currency, parsed.sum);
          } else if (root === 'income') {
            addBalanceMap(entry.incRaw, p.currency, parsed.sum);
          }
        }
      } else if (params.dimension === 'tag') {
        const seenInTx = new Set<string>();
        for (const p of tx.postings) {
          if (hasSlice && !this.matchesPostingFilter(tx, p, dimFilter)) continue;
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          const effTags = new Set<string>([...tx.tags, ...p.tags]);
          if (effTags.size === 0) continue;
          const root = rootFromAccountName(p.account);
          for (const t of effTags) {
            const entry = ensureDim(t);
            if (!seenInTx.has(t)) {
              seenInTx.add(t);
              entry.txCount += 1;
            }
            if (root === 'expenses') {
              if (isPositiveExact(parsed.sum))
                addBalanceMap(entry.grossRaw, p.currency, parsed.sum);
              addBalanceMap(entry.netRaw, p.currency, parsed.sum);
            } else if (root === 'income') {
              addBalanceMap(entry.incRaw, p.currency, parsed.sum);
            }
          }
        }
      } else {
        const seenInTx = new Set<string>();
        for (const p of tx.postings) {
          if (hasSlice && !this.matchesPostingFilter(tx, p, dimFilter)) continue;
          const payee = p.payee?.trim();
          if (!payee) continue;
          const parsed = parsePostingAmount(p.amount);
          if (!parsed) continue;
          const entry = ensureDim(payee);
          if (!seenInTx.has(payee)) {
            seenInTx.add(payee);
            entry.txCount += 1;
          }
          const root = rootFromAccountName(p.account);
          if (root === 'expenses') {
            if (isPositiveExact(parsed.sum)) addBalanceMap(entry.grossRaw, p.currency, parsed.sum);
            addBalanceMap(entry.netRaw, p.currency, parsed.sum);
          } else if (root === 'income') {
            addBalanceMap(entry.incRaw, p.currency, parsed.sum);
          }
        }
      }
    }

    const parseOptExact = (v: ValuedTotalDto): ExactDecimal | null =>
      v.status !== 'unvalued' && v.amount !== null ? parseExactDecimal(v.amount) : null;
    const cmpOptExactDesc = (a: ExactDecimal | null, b: ExactDecimal | null): number => {
      if (a && b) return compareExact(b, a);
      if (a) return -1;
      if (b) return 1;
      return 0;
    };

    const rankedDims = [...dimMap.entries()]
      .filter(([, acc]) => acc.txCount > 0)
      .map(([key, acc]) => {
        const grossExpenses = this.valueCurrencyMap(acc.grossRaw, asOfDate, false);
        const netExpenses = this.valueCurrencyMap(acc.netRaw, asOfDate, false);
        const income = this.valueCurrencyMap(acc.incRaw, asOfDate, true);
        const meta = params.dimension === 'project' ? projectMeta.get(key) : undefined;
        const dto: DimensionBreakdownItemDto = {
          key,
          label: key,
          txCount: acc.txCount,
          grossExpenses,
          netExpenses,
          income,
          status: meta?.status ?? null,
          startDate: meta?.startDate ?? null,
          endDate: meta?.endDate ?? null,
        };
        return {
          netRank: parseOptExact(netExpenses),
          grossRank: parseOptExact(grossExpenses),
          incRank: parseOptExact(income),
          dto,
        };
      })
      .sort(
        (a, b) =>
          cmpOptExactDesc(a.netRank, b.netRank) ||
          cmpOptExactDesc(a.grossRank, b.grossRank) ||
          cmpOptExactDesc(a.incRank, b.incRank) ||
          b.dto.txCount - a.dto.txCount ||
          a.dto.key.localeCompare(b.dto.key),
      )
      .slice(0, 16)
      .map((r) => r.dto);

    let projectDetail: ProjectDetailSeriesDto | null = null;
    if (selectedProj) {
      const meta = projectMeta.get(selectedProj);
      const runningRaw = new Map<string, ExactDecimal>();
      const cumulativeSeries: ProjectDayPointDto[] = [...projByDay.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, dayMap]) => {
          for (const [c, v] of dayMap.entries()) addBalanceMap(runningRaw, c, v);
          return {
            date,
            dailyExpenses: this.valueCurrencyMap(dayMap, date, false),
            cumulativeExpenses: this.valueCurrencyMap(runningRaw, date, false),
          };
        });
      projectDetail = {
        project: selectedProj,
        status: meta?.status ?? null,
        startDate: meta?.startDate ?? null,
        endDate: meta?.endDate ?? null,
        txCount: projTxCount,
        grossExpenses: this.valueCurrencyMap(projGrossRaw, asOfDate, false),
        netExpenses: this.valueCurrencyMap(projNetRaw, asOfDate, false),
        cumulativeSeries,
        categoryBreakdown: this.buildCategoryBreakdown(projByAcc, 'expenses', asOfDate, 8),
      };
    }

    // Upcoming commitments beyond asOfDate
    const horizon = Math.max(1, Math.min(24, Math.floor(params.upcomingMonths ?? 6)));
    const futureBuckets = new Map<
      string,
      {
        inst: Map<string, ExactDecimal>;
        rep: Map<string, ExactDecimal>;
        other: Map<string, ExactDecimal>;
        total: Map<string, ExactDecimal>;
        txCount: number;
      }
    >();

    this.visitFutureExpenses(asOfDate, horizon, filter, (entry) => {
      const ym = entry.tx.date.slice(0, 7);
      let b = futureBuckets.get(ym);
      if (!b) {
        b = { inst: new Map(), rep: new Map(), other: new Map(), total: new Map(), txCount: 0 };
        futureBuckets.set(ym, b);
      }
      b.txCount += 1;
      const targetSub =
        entry.kind === 'installment' ? b.inst : entry.kind === 'recurring' ? b.rep : b.other;
      for (const [c, v] of entry.txExp.entries()) {
        addBalanceMap(targetSub, c, v);
        addBalanceMap(b.total, c, v);
      }
    });

    const upcomingCommitments: UpcomingCommitmentMonthDto[] = [...futureBuckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, b]) => ({
        month,
        installment: this.valueCurrencyMap(b.inst, asOfDate, false),
        recurring: this.valueCurrencyMap(b.rep, asOfDate, false),
        other: this.valueCurrencyMap(b.other, asOfDate, false),
        total: this.valueCurrencyMap(b.total, asOfDate, false),
        txCount: b.txCount,
      }));

    return {
      asOfDate,
      displayCurrency: this.displayCurrency,
      year: targetYear,
      availableYears,
      dimension: params.dimension,
      dailyCalendar,
      dimensionItems: rankedDims,
      projectDetail,
      upcomingCommitments,
    };
  }

  async getFxHistory(params: {
    currency: string;
    asOfDate?: IsoDate;
    rangeMonths?: number | null;
  }): Promise<FxHistoryDto> {
    const baseCurrency = params.currency.trim().toUpperCase();
    if (!isValidCurrencyCode(baseCurrency)) {
      throw new Error(`Invalid currency code "${params.currency}"`);
    }
    const asOfDate = params.asOfDate ?? todayIso();
    const monthsBack = Math.max(1, Math.min(60, Math.floor(params.rangeMonths ?? 12)));
    const windowStart = nudgeIsoDateMonths(asOfDate, -monthsBack);

    if (baseCurrency === this.displayCurrency) {
      return {
        baseCurrency,
        displayCurrency: this.displayCurrency,
        asOfDate,
        points: [],
        latestRate: null,
        latestDate: null,
        minRate: null,
        maxRate: null,
        changePct: null,
      };
    }

    const byDate = new Map<IsoDate, { isDirect: boolean; dec: ExactDecimal; wire: WireDecimal }>();
    for (const q of this.fxQuotes) {
      if (q.date > asOfDate) continue;
      if (q.base === baseCurrency && q.quote === this.displayCurrency) {
        const dec = parseExactDecimal(q.rate);
        if (dec && isPositiveExact(dec)) {
          byDate.set(q.date, { isDirect: true, dec, wire: q.rate });
        }
      } else if (q.base === this.displayCurrency && q.quote === baseCurrency) {
        const existing = byDate.get(q.date);
        if (!existing?.isDirect) {
          const invWire = computeReadOnlyRatio(q.rate, '1', 6);
          const invDec = invWire ? parseExactDecimal(invWire) : null;
          if (invWire && invDec) {
            byDate.set(q.date, { isDirect: false, dec: invDec, wire: invWire });
          }
        }
      }
    }

    const sortedEntries = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b));
    let anchor: [IsoDate, { dec: ExactDecimal; wire: WireDecimal }] | null = null;
    const selected: [IsoDate, { dec: ExactDecimal; wire: WireDecimal }][] = [];
    for (const [date, entry] of sortedEntries) {
      if (date < windowStart) {
        anchor = [date, entry];
      } else {
        selected.push([date, entry]);
      }
    }
    if (anchor) {
      selected.unshift(anchor);
    }

    let minEntry: { dec: ExactDecimal; wire: WireDecimal } | null = null;
    let maxEntry: { dec: ExactDecimal; wire: WireDecimal } | null = null;
    const points: FxHistoryPointDto[] = selected.map(([date, entry], idx) => {
      if (!minEntry || compareExact(entry.dec, minEntry.dec) < 0) minEntry = entry;
      if (!maxEntry || compareExact(entry.dec, maxEntry.dec) > 0) maxEntry = entry;
      const isLast = idx === selected.length - 1;
      return {
        date,
        rate: entry.wire,
        isStale: isLast && daysBetweenIso(date, asOfDate) > STALE_FX_DAYS,
      };
    });

    const latest = points[points.length - 1] ?? null;
    let changePct: number | null = null;
    if (selected.length >= 2) {
      const firstNum = Number(selected[0]![1].wire);
      const lastNum = Number(selected[selected.length - 1]![1].wire);
      if (Number.isFinite(firstNum) && firstNum > 0 && Number.isFinite(lastNum)) {
        const change = ((lastNum - firstNum) / firstNum) * 10000;
        changePct = (Math.sign(change) * Math.round(Math.abs(change))) / 100;
      }
    }

    return {
      baseCurrency,
      displayCurrency: this.displayCurrency,
      asOfDate,
      points,
      latestRate: latest?.rate ?? null,
      latestDate: latest?.date ?? null,
      minRate: (minEntry as { wire: WireDecimal } | null)?.wire ?? null,
      maxRate: (maxEntry as { wire: WireDecimal } | null)?.wire ?? null,
      changePct,
    };
  }

  setDemoGitDivergence(mode: 'none' | 'diverged-mergeable' | 'diverged-conflict'): void {
    if (mode === 'none') {
      const enabled = this.gitBackupState.settings.enabled;
      this.gitBackupState = {
        ...this.gitBackupState,
        phase: !enabled
          ? 'disabled'
          : !this.gitBackupState.repoInitialized
            ? 'not-initialized'
            : this.gitBackupState.remoteName
              ? this.gitBackupState.upstreamRef
                ? 'idle'
                : 'needs-upstream'
              : 'local-only',
        mutationsLocked: false,
        ahead: 0,
        behind: 0,
        divergence: null,
      };
      this.emitGitBackupStatus();
      return;
    }

    const canAutoMerge = mode === 'diverged-mergeable';
    this.gitBackupState = {
      ...this.gitBackupState,
      settings: { ...this.gitBackupState.settings, enabled: true },
      repoInitialized: true,
      branch: this.gitBackupState.branch ?? 'main',
      remoteName: this.gitBackupState.remoteName ?? 'origin',
      remoteUrl: this.gitBackupState.remoteUrl ?? 'git@github.com:demo/personal-ledger.git',
      upstreamRef: this.gitBackupState.upstreamRef ?? 'origin/main',
      phase: mode,
      mutationsLocked: true,
      ahead: 1,
      behind: 1,
      divergence: {
        localAhead: 1,
        remoteBehind: 1,
        localCommits: ['a1b2c3d YAP auto-backup 2026-11-29 10:15:00'],
        remoteCommits: ['e4f5g6h YAP auto-backup 2026-11-29 09:50:00'],
        canAutoMerge,
        conflictKind: canAutoMerge ? null : 'git-conflict',
        conflictedFiles: canAutoMerge ? [] : ['journals/2026-11.toml'],
        validationErrors: [],
      },
    };
    this.emitGitBackupStatus();
  }

  async getGitBackupStatus(): Promise<GitBackupStatusDto> {
    return this.cloneGitBackupStatus();
  }

  async initGitBackup(allowNested = false): Promise<GitBackupStatusDto> {
    if (
      !this.gitBackupState.repoInitialized &&
      this.gitBackupState.nestedInParentRepo &&
      !allowNested
    ) {
      throw new Error(
        'Workspace is nested inside an existing Git repository. Confirm nested initialization (allowNested) to proceed.',
      );
    }
    const nextSettings: GitBackupSettingsDto = {
      ...this.gitBackupState.settings,
      enabled: true,
    };
    this.gitBackupState = {
      ...this.gitBackupState,
      settings: nextSettings,
      repoInitialized: true,
      nestedInParentRepo: false,
      parentRepoRoot: null,
      branch: this.gitBackupState.branch ?? 'main',
      hasUncommittedChanges: true,
      phase: !this.gitBackupState.identityConfigured
        ? 'needs-identity'
        : !this.gitBackupState.remoteName
          ? 'local-only'
          : !this.gitBackupState.upstreamRef
            ? 'needs-upstream'
            : 'idle',
      lastError: null,
    };
    this.emitGitBackupStatus();
    return this.cloneGitBackupStatus();
  }

  async updateGitBackupSettings(settings: GitBackupSettingsDto): Promise<GitBackupStatusDto> {
    if (
      settings.autoCommitDebounceSeconds !== 0 &&
      (settings.autoCommitDebounceSeconds < 5 || settings.autoCommitDebounceSeconds > 3600)
    ) {
      throw new Error('autoCommitDebounceSeconds must be 0 (off) or between 5 and 3600 seconds.');
    }
    if (
      settings.autoSyncIntervalMinutes !== 0 &&
      (settings.autoSyncIntervalMinutes < 1 || settings.autoSyncIntervalMinutes > 1440)
    ) {
      throw new Error('autoSyncIntervalMinutes must be 0 (off) or between 1 and 1440 minutes.');
    }

    if (!settings.enabled) {
      this.gitBackupState = {
        ...this.gitBackupState,
        settings: { ...settings },
        phase: 'disabled',
        mutationsLocked: false,
        divergence: null,
        lastError: null,
      };
    } else {
      const divergedPhase =
        this.gitBackupState.divergence !== null
          ? this.gitBackupState.divergence.canAutoMerge
            ? 'diverged-mergeable'
            : 'diverged-conflict'
          : null;
      this.gitBackupState = {
        ...this.gitBackupState,
        settings: { ...settings },
        phase:
          divergedPhase ??
          (!this.gitBackupState.gitAvailable
            ? 'git-missing'
            : !this.gitBackupState.repoInitialized
              ? 'not-initialized'
              : !this.gitBackupState.identityConfigured
                ? 'needs-identity'
                : !this.gitBackupState.remoteName
                  ? 'local-only'
                  : !this.gitBackupState.upstreamRef
                    ? 'needs-upstream'
                    : 'idle'),
        mutationsLocked: divergedPhase !== null,
      };
    }
    this.emitGitBackupStatus();
    return this.cloneGitBackupStatus();
  }

  async syncGitBackupNow(): Promise<GitBackupStatusDto> {
    if (!this.gitBackupState.settings.enabled) {
      throw new Error('Git backup is disabled. Enable or initialize Git backup first.');
    }
    if (!this.gitBackupState.repoInitialized) {
      throw new Error('Git repository is not initialized for this workspace.');
    }
    if (this.gitBackupState.divergence) {
      return this.cloneGitBackupStatus();
    }
    const nowIso = new Date().toISOString();
    const committed = this.gitBackupState.hasUncommittedChanges;
    const hasRemoteAndUpstream = Boolean(
      this.gitBackupState.remoteName && this.gitBackupState.upstreamRef,
    );
    this.gitBackupState = {
      ...this.gitBackupState,
      hasUncommittedChanges: false,
      ahead: 0,
      behind: 0,
      lastCommitAt: committed ? nowIso : (this.gitBackupState.lastCommitAt ?? nowIso),
      lastSyncAt: hasRemoteAndUpstream ? nowIso : this.gitBackupState.lastSyncAt,
      phase: !this.gitBackupState.identityConfigured
        ? 'needs-identity'
        : !this.gitBackupState.remoteName
          ? 'local-only'
          : !this.gitBackupState.upstreamRef
            ? 'needs-upstream'
            : 'idle',
      lastError: null,
    };
    this.emitGitBackupStatus();
    return this.cloneGitBackupStatus();
  }

  async resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto> {
    if (action === 'merge' && !this.gitBackupState.divergence?.canAutoMerge) {
      throw new Error(
        'One-click merge refused: conflicts or validation errors require manual resolution or choosing Keep Local / Use Remote.',
      );
    }
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const prefix = action === 'keep-local' ? 'remote' : 'local';
    const nowIso = new Date().toISOString();
    this.gitBackupState = {
      ...this.gitBackupState,
      phase: this.gitBackupState.remoteName
        ? this.gitBackupState.upstreamRef
          ? 'idle'
          : 'needs-upstream'
        : 'local-only',
      mutationsLocked: false,
      hasUncommittedChanges: false,
      ahead: 0,
      behind: 0,
      lastCommitAt: nowIso,
      lastSyncAt: this.gitBackupState.remoteName ? nowIso : this.gitBackupState.lastSyncAt,
      lastError: null,
      lastBackupBranch: `yap-backup/${prefix}-${ts}`,
      divergence: null,
    };
    this.emitGitBackupStatus();
    return this.cloneGitBackupStatus();
  }

  async openWorkspaceInTerminal(): Promise<void> {}

  async openWorkspaceInFolder(): Promise<void> {}

  // ---- Multi-Currency Zero-Based Budgets & Project Lifecycle ----

  private recordMetaHistory(
    label: string,
    patch: Omit<
      HistoryEntry,
      'label' | 'txsBefore' | 'balancesBefore' | 'txsAfter' | 'balancesAfter'
    >,
  ): void {
    this.undoStack.push({
      label,
      ...patch,
    });
    this.redoStack = [];
    this.snapshotVersion++;
    this.emitSnapshot();
  }

  private async resolutionHashes() {
    const hashes = new Map<number, string>();
    const on = new Set(this.accounts.filter((a) => a.onBudget).map((a) => a.name));
    const ids = new Set(this.resolutions.map((r) => r.transactionId));
    for (const t of this.transactions) if (ids.has(t.id)) hashes.set(t.id, await sourceHash(t, on));
    return hashes;
  }

  private async budgetData(
    asOfDate: IsoDate,
    records = this.resolutions,
    overrides: Partial<Parameters<typeof evaluateBudgetsInMemory>[0]> = {},
    details = false,
  ) {
    const version = this.snapshotVersion;
    const params = {
      asOfDate,
      budgetStartDate: this.budgetStartDate,
      accounts: this.accounts,
      projects: this.projects,
      transactions: this.transactions,
      caps: this.projectBudgetCaps,
      envelopes: this.budgetEnvelopes,
      allocations: this.budgetAllocations,
      ...overrides,
    };
    const hashes = new Map<number, string>();
    const on = new Set(params.accounts.filter((a) => a.onBudget).map((a) => a.name));
    const needed = new Set(records.map((r) => r.transactionId));
    if (needed.size || details)
      await Promise.all(
        params.transactions
          .filter((t) => details || needed.has(t.id))
          .map(async (t) => hashes.set(t.id, await sourceHash(t, on))),
      );
    if (version !== this.snapshotVersion) throw Error('STALE_SNAPSHOT Refresh before preview');
    const {
      items,
      fundingGaps: _fundingGaps,
      ...summary
    } = evaluateBudgetsInMemory({ ...params, records, hashes });
    return {
      items,
      overview: {
        ...summary,
        snapshotVersion: version,
        asOfDate,
        displayCurrency: this.displayCurrency,
        projectCaps: [...this.projectBudgetCaps]
          .sort(
            (a, b) => a.project.localeCompare(b.project) || a.currency.localeCompare(b.currency),
          )
          .map((c) => ({ ...c })),
      },
    };
  }

  async getBudgetOverview(params?: { asOfDate?: IsoDate | null }): Promise<BudgetOverviewDto> {
    const date = params?.asOfDate?.trim() || todayIso();
    if (!isValidPersistedIsoDate(date)) throw Error('Invalid asOfDate');
    return (await this.budgetData(date)).overview;
  }

  async getBudgetResolutionItems(input: ResolutionFilter): Promise<ResolutionPage> {
    // Payment matching is independent of funding. History queries may run through year 9999.
    const envelopes = this.budgetEnvelopes.map((e) => ({ ...e, autoAllocateRules: undefined }));
    const data = await this.budgetData(input.asOfDate, this.resolutions, { envelopes }, true);
    const { overview } = data;
    let items = data.items;
    if (input.historyEnvelopeIds) {
      const ids = new Set(input.historyEnvelopeIds);
      const latest = new Map<number, BudgetResolution>();
      for (const i of items) {
        const record = [...i.history]
          .reverse()
          .find((r) => r.parts.some((p) => p.envelopeId && ids.has(p.envelopeId)));
        if (record) latest.set(i.transactionId, record);
      }
      items.sort((a, b) => {
        const x = latest.get(a.transactionId),
          y = latest.get(b.transactionId);
        return (y?.date ?? '').localeCompare(x?.date ?? '') || (y?.id ?? 0) - (x?.id ?? 0);
      });
      items = items.filter((i) => latest.has(i.transactionId));
    }
    if (input.refundFor) {
      const refund = items.find((i) => i.transactionId === input.refundFor);
      if (!refund) throw Error('SOURCE_CHANGED Missing refund');
      const links = new Set(
        [...refund.payments, ...refund.expenses]
          .flatMap((l) => l.links)
          .filter((s) => s.startsWith('rf-')),
      );
      const selected = new Set(refund.parts.map((p) => p.originalTransactionId));
      const rank = (i: typeof refund) =>
        (selected.has(i.transactionId) ? 0 : 2) +
        ([...i.payments, ...i.expenses].some((l) => l.links.some((k) => links.has(k))) ? 0 : 1);
      const candidates = items.filter(
        (i) =>
          i.date <= refund.date &&
          i !== refund &&
          !i.conflict &&
          i.parts.some(
            (p) =>
              p.kind === 'expense' &&
              p.paidAmount &&
              p.envelopeId &&
              (p.id || i.parts.length === 1),
          ),
      );
      candidates.sort((a, b) => rank(a) - rank(b));
      items = candidates;
    }
    const result = items.filter(
      (i) =>
        (!input.transactionId || input.transactionId === i.transactionId) &&
        (!input.envelopeId ||
          [...i.parts, ...i.history.flatMap((r) => r.parts)].some(
            (p) => p.envelopeId === input.envelopeId,
          )) &&
        (!input.status || i.statuses.includes(input.status)),
    );
    const pendingCount = result.filter(paymentPending).length;
    const filtered =
      input.pending == null ? result : result.filter((i) => paymentPending(i) === input.pending);
    const start = input.offset ?? 0;
    const rows = filtered.slice(start, start + Math.min(input.limit ?? 100, 200));
    const ids = new Set(rows.map((i) => i.transactionId));
    return {
      memos: Object.fromEntries(
        this.transactions.filter((t) => ids.has(t.id)).map((t) => [t.id, t.memo]),
      ),
      matchedTotal: result.length,
      pendingCount,
      snapshotVersion: overview.snapshotVersion,
      asOfDate: input.asOfDate,
      total: filtered.length,
      // Resolution DTOs cross a JSON boundary. The native JS engine lacks structuredClone.
      items: JSON.parse(JSON.stringify(rows)) as typeof rows,
    };
  }

  private checkVersion(version: number) {
    if (version !== this.snapshotVersion) throw Error('STALE_SNAPSHOT Refresh before saving');
  }

  private async prepareResolution(input: ResolutionRequest) {
    this.checkVersion(input.expectedVersion);
    if (!input.changes.length) throw Error('INVALID_SPLIT Empty batch');
    const date = [input.asOfDate, ...input.changes.map((c) => c.effectiveDate)].sort().at(-1)!;
    const { items, overview: before } = await this.budgetData(date, this.resolutions, {}, true);
    const records = [...this.resolutions],
      seen = new Set<number>(),
      used = this.allUsedIds();
    let next = 0;
    for (const r of records)
      for (const id of [r.id, ...r.parts.map((p) => p.id!)]) next = Math.max(next, id);
    const generate = () => {
      do {
        next++;
        if (!Number.isSafeInteger(next)) throw Error('ID overflow');
      } while (used.has(next));
      return next;
    };
    let entityId: number | null = null;
    for (const c of input.changes) {
      const item = items.find((i) => i.transactionId === c.transactionId);
      if (!item || !item.sourceHash || item.sourceHash !== c.sourceHash)
        throw Error('SOURCE_CHANGED Refresh payment');
      if (seen.has(c.transactionId)) throw Error('INVALID_SPLIT Duplicate transaction');
      seen.add(c.transactionId);
      const last = records.filter((r) => r.transactionId === c.transactionId).at(-1);
      if (
        !isValidPersistedIsoDate(c.effectiveDate) ||
        c.effectiveDate > todayIso() ||
        c.effectiveDate < item.date ||
        (last && c.effectiveDate < last.date)
      )
        throw Error('INVALID_SPLIT Invalid effective date');
      const parts = c.parts.map((p, i) => {
        if (p.id != null && !last?.parts.some((a) => a.id === p.id))
          throw Error('INVALID_SPLIT Unknown part ID');
        if (p.kind === 'refund' && p.originalTransactionId && !p.originalPartId) {
          const src = records.filter((r) => r.transactionId === p.originalTransactionId).at(-1);
          if (src?.parts.length === 1 && seen.has(p.originalTransactionId))
            p = { ...p, originalPartId: src.parts[0]!.id };
        }
        const old = last?.parts[i];
        const id =
          p.id ??
          (old && JSON.stringify({ ...old, id: null }) === JSON.stringify({ ...p, id: null })
            ? old.id
            : generate());
        return { ...p, id };
      });
      if (
        last &&
        last.sourceHash === item.sourceHash &&
        JSON.stringify(parts) === JSON.stringify(last.parts)
      ) {
        entityId = last.id;
        continue;
      }
      entityId = generate();
      records.push({
        transactionId: c.transactionId,
        sourceHash: c.sourceHash,
        id: entityId,
        date: c.effectiveDate,
        parts,
      });
    }
    const result = await this.budgetData(date, records);
    const latest = records.reduce((day, r) => (day < r.date ? r.date : day), date);
    const future = latest > date ? (await this.budgetData(latest, records)).items : [];
    for (const item of [...result.items, ...future])
      if (
        item.conflict &&
        (seen.has(item.transactionId) ||
          item.history.at(-1)?.parts.some((p) => seen.has(p.originalTransactionId!)))
      )
        throw Error(item.conflict);
    this.checkVersion(input.expectedVersion);
    const preview = {
      snapshotVersion: this.snapshotVersion,
      asOfDate: date,
      before,
      after: result.overview,
      affected: result.items.filter((i) => i.conflict).map((i) => i.transactionId),
    };
    return { records, preview, entityId: input.changes.length === 1 ? entityId : null };
  }

  async previewBudgetResolution(input: ResolutionRequest): Promise<BudgetPreview> {
    return (await this.prepareResolution(input)).preview;
  }
  async applyBudgetResolution(input: ResolutionRequest): Promise<MutationResultDto> {
    this.ensureMutable();
    const { records, entityId } = await this.prepareResolution(input);
    this.ensureMutable();
    this.checkVersion(input.expectedVersion);
    if (records.length !== this.resolutions.length) {
      const resolutionsBefore = this.resolutions;
      this.resolutions = records;
      this.recordMetaHistory('Resolve budget payments', {
        resolutionsBefore,
        resolutionsAfter: records,
      });
    }
    return {
      entityId,
      snapshotVersion: this.snapshotVersion,
      summary: await this.getWorkspaceSummary(),
    };
  }

  private async checkReturns(existing: StoredBudgetAllocation[], added: StoredBudgetAllocation[]) {
    const all = [...existing];
    for (const a of [...added].sort((x, y) => x.date.localeCompare(y.date))) {
      if (a.fromEnvelope) {
        const { overview } = await this.budgetData(a.date, this.resolutions, { allocations: all });
        const e = overview.envelopes.find((e) => e.id === a.fromEnvelope);
        if (
          !e ||
          e.pendingCounts.needsSplit ||
          e.pendingCounts.needsReview ||
          compareExact(parseExactDecimal(a.amount)!, parseExactDecimal(e.reserved)!) > 0
        )
          throw Error('RETURN_EXCEEDS_RESERVED Insufficient reserve');
      }
      all.push(a);
    }
  }

  private previewId() {
    const used = this.allUsedIds();
    let id = 1;
    while (used.has(id)) id++;
    return id;
  }

  async previewBudgetImpact(input: BudgetImpact): Promise<BudgetPreview> {
    this.checkVersion(input.expectedVersion);
    const p = input.payload;
    const overrides: Partial<Parameters<typeof evaluateBudgetsInMemory>[0]> = {};
    let date = input.asOfDate;
    if (input.kind === 'allocation') {
      const a = p.allocation;
      const all = this.budgetAllocations.filter((r) => r.id !== (a?.id ?? p.deleteId));
      if (a) {
        if (date < a.date) date = a.date;
        const record = { ...a, id: a.id ?? this.previewId() };
        await this.checkReturns(all, [record]);
        all.push(record);
      }
      validateBudgetStateInMemory({
        accounts: this.accounts,
        projects: this.projects,
        budgetStartDate: this.budgetStartDate,
        caps: this.projectBudgetCaps,
        envelopes: this.budgetEnvelopes,
        allocations: all,
      });
      overrides.allocations = all;
    } else if (input.kind === 'envelope') {
      const envs = this.budgetEnvelopes.filter((e) => e.id !== (p.envelope?.id ?? p.deleteId));
      if (p.envelope)
        envs.push({
          ...p.envelope,
          // Preview with the same priority as a newly saved envelope, without consuming an ID.
          id: p.envelope.id ?? nextEntityId(this.allUsedIds()),
          archived: p.envelope.archived ?? false,
        });
      validateBudgetStateInMemory({
        accounts: this.accounts,
        projects: this.projects,
        budgetStartDate: this.budgetStartDate,
        caps: this.projectBudgetCaps,
        envelopes: envs,
        allocations: this.budgetAllocations,
      });
      overrides.envelopes = envs;
    } else if (input.kind === 'transaction') {
      const txs = this.transactions.filter((t) => t.id !== (p.transaction?.id ?? p.deleteId));
      if (p.transaction)
        txs.push({
          ...p.transaction,
          id: p.transaction.id ?? this.previewId(),
          postings: p.transaction.postings.map((p) => ({ ...p, autoTrading: false })),
        });
      overrides.transactions = txs;
    } else {
      if (input.kind === 'startDate' || p.startDate)
        overrides.budgetStartDate = p.startDate ?? null;
      overrides.accounts = this.accounts.map((a) => ({
        ...a,
        onBudget: p.updates?.find((u) => a.name === u.name)?.onBudget ?? a.onBudget,
      }));
    }
    const { overview: before, items: old } = await this.budgetData(date);
    const conflicts = new Set(old.filter((i) => i.conflict).map((i) => i.transactionId));
    const { overview: after, items } = await this.budgetData(date, this.resolutions, overrides);
    this.checkVersion(input.expectedVersion);
    return {
      before,
      after,
      snapshotVersion: this.snapshotVersion,
      asOfDate: date,
      affected: items
        .filter((i) => i.conflict && !conflicts.has(i.transactionId))
        .map((i) => i.transactionId),
    };
  }

  async getBudgetAllocations(
    filter?: BudgetAllocationFilterDto | null,
  ): Promise<BudgetAllocationDto[]> {
    return queryBudgetAllocationsInMemory(this.budgetEnvelopes, this.budgetAllocations, filter);
  }

  async upsertProject(input: RawProjectDto): Promise<MutationResultDto> {
    this.ensureMutable();
    const name = input.name.trim();
    if (!name) {
      throw new Error('Project name must not be empty.');
    }
    const startDate = input.startDate?.trim() || null;
    const endDate = input.endDate?.trim() || null;
    if (startDate && !isValidPersistedIsoDate(startDate)) {
      throw new Error(`Invalid project startDate "${startDate}".`);
    }
    if (endDate && !isValidPersistedIsoDate(endDate)) {
      throw new Error(`Invalid project endDate "${endDate}".`);
    }
    if (startDate && endDate && endDate < startDate) {
      throw new Error(
        `Project "${name}" endDate (${endDate}) cannot precede startDate (${startDate}).`,
      );
    }
    const description = input.description?.trim() || null;

    const projectsBefore = cloneProjects(this.projects);
    const nextProjects = cloneProjects(this.projects);
    const existingIdx = nextProjects.findIndex((p) => p.name === name);
    const isUpdate = existingIdx >= 0;
    if (isUpdate) {
      nextProjects[existingIdx] = {
        ...nextProjects[existingIdx]!,
        status: input.status,
        startDate,
        endDate,
        description,
      };
    } else {
      const nextId = nextProjects.reduce((m, p) => Math.max(m, p.id), 0) + 1;
      nextProjects.push({
        id: nextId,
        name,
        status: input.status,
        startDate,
        endDate,
        description,
      });
    }

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: nextProjects,
      caps: this.projectBudgetCaps,
      envelopes: this.budgetEnvelopes,
      allocations: this.budgetAllocations,
    });

    this.projects = nextProjects;
    this.recordMetaHistory(isUpdate ? `Update project ${name}` : `Create project ${name}`, {
      projectsBefore,
      projectsAfter: cloneProjects(this.projects),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async upsertProjectWithCaps(input: UpsertProjectWithCapsInputDto): Promise<MutationResultDto> {
    this.ensureMutable();
    const name = input.project.name.trim();
    if (!name) {
      throw new Error('Project name must not be empty.');
    }
    const startDate = input.project.startDate?.trim() || null;
    const endDate = input.project.endDate?.trim() || null;
    if (startDate && !isValidPersistedIsoDate(startDate)) {
      throw new Error(`Invalid project startDate "${startDate}".`);
    }
    if (endDate && !isValidPersistedIsoDate(endDate)) {
      throw new Error(`Invalid project endDate "${endDate}".`);
    }
    if (startDate && endDate && endDate < startDate) {
      throw new Error(
        `Project "${name}" endDate (${endDate}) cannot precede startDate (${startDate}).`,
      );
    }
    const description = input.project.description?.trim() || null;

    const seenCapCurrencies = new Set<string>();
    const desiredCapsForProject: ProjectBudgetCapDto[] = [];
    for (const rawCap of input.caps) {
      const capProj = rawCap.project.trim();
      if (capProj !== name) {
        throw new Error(`Project budget cap project "${capProj}" does not match "${name}".`);
      }
      const ccy = rawCap.currency.trim().toUpperCase();
      if (!isValidCurrencyCode(ccy)) {
        throw new Error(`Invalid budget currency code "${rawCap.currency}".`);
      }
      if (seenCapCurrencies.has(ccy)) {
        throw new Error(
          `Duplicate project budget cap for project "${name}" and currency "${ccy}".`,
        );
      }
      seenCapCurrencies.add(ccy);
      const targetRes = parseExactDecimalResult(rawCap.target);
      if (!targetRes.ok) {
        throw new Error(`Invalid cap target "${rawCap.target}": ${targetRes.message}`);
      }
      if (isNegativeExact(targetRes.value)) {
        throw new Error(`Project budget cap for "${name}" (${ccy}) must have target >= 0.`);
      }
      desiredCapsForProject.push({
        project: name,
        currency: ccy,
        target: formatExactDecimal(targetRes.value),
      });
    }
    desiredCapsForProject.sort((a, b) => a.currency.localeCompare(b.currency));

    const beforeCapsForProject = this.projectBudgetCaps
      .filter((c) => c.project === name)
      .sort((a, b) => a.currency.localeCompare(b.currency));
    const capsChanged =
      beforeCapsForProject.length !== desiredCapsForProject.length ||
      beforeCapsForProject.some(
        (c, i) =>
          c.currency !== desiredCapsForProject[i]!.currency ||
          c.target !== desiredCapsForProject[i]!.target,
      );

    const projectsBefore = cloneProjects(this.projects);
    const nextProjects = cloneProjects(this.projects);
    const existingIdx = nextProjects.findIndex((p) => p.name === name);
    const isUpdate = existingIdx >= 0;
    if (isUpdate) {
      nextProjects[existingIdx] = {
        ...nextProjects[existingIdx]!,
        status: input.project.status,
        startDate,
        endDate,
        description,
      };
    } else {
      const nextId = nextProjects.reduce((m, p) => Math.max(m, p.id), 0) + 1;
      nextProjects.push({
        id: nextId,
        name,
        status: input.project.status,
        startDate,
        endDate,
        description,
      });
    }

    const capsBefore = capsChanged ? cloneCaps(this.projectBudgetCaps) : undefined;
    const nextCaps = capsChanged
      ? [
          ...cloneCaps(this.projectBudgetCaps.filter((c) => c.project !== name)),
          ...desiredCapsForProject,
        ]
      : this.projectBudgetCaps;

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: nextProjects,
      caps: nextCaps,
      envelopes: this.budgetEnvelopes,
      allocations: this.budgetAllocations,
    });

    this.projects = nextProjects;
    if (capsChanged) {
      this.projectBudgetCaps = nextCaps;
    }

    this.recordMetaHistory(isUpdate ? `Update project ${name}` : `Create project ${name}`, {
      projectsBefore,
      projectsAfter: cloneProjects(this.projects),
      ...(capsChanged
        ? {
            capsBefore,
            capsAfter: cloneCaps(this.projectBudgetCaps),
          }
        : {}),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async previewCloseProject(
    input: PreviewCloseProjectInputDto,
  ): Promise<BudgetEnvelopeEvaluationDto[]> {
    const name = input.name.trim();
    if (!name) {
      throw new Error('Project name must not be empty.');
    }
    const closeDate = input.closeDate.trim();
    if (!isValidPersistedIsoDate(closeDate)) {
      throw new Error(
        `Invalid closeDate "${input.closeDate}" (expected YYYY-MM-DD in 0001..9999).`,
      );
    }
    const projIdx = this.projects.findIndex((p) => p.name === name);
    if (projIdx < 0) {
      throw new Error(`Project "${name}" not found.`);
    }
    const existing = this.projects[projIdx]!;
    const endDate =
      input.endDate !== undefined && input.endDate !== null && input.endDate.trim() !== ''
        ? input.endDate.trim()
        : null;
    if (endDate && !isValidPersistedIsoDate(endDate)) {
      throw new Error(`Invalid endDate "${endDate}" (expected YYYY-MM-DD in 0001..9999).`);
    }
    if (existing.startDate && endDate && endDate < existing.startDate) {
      throw new Error(
        `Project end date (${endDate}) cannot precede start date (${existing.startDate}).`,
      );
    }

    const nextProjects = cloneProjects(this.projects);
    if (endDate) {
      nextProjects[projIdx] = { ...existing, endDate };
    }
    const nextEnvelopes = cloneEnvelopes(this.budgetEnvelopes);
    for (const env of nextEnvelopes) {
      if (env.project === name && !env.archived) {
        env.archived = true;
        env.archivedAt = closeDate;
      }
    }

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: nextProjects,
      caps: this.projectBudgetCaps,
      envelopes: nextEnvelopes,
      allocations: this.budgetAllocations,
    });

    const snap = evaluateBudgetsInMemory({
      records: this.resolutions,
      hashes: await this.resolutionHashes(),
      asOfDate: closeDate,
      budgetStartDate: this.budgetStartDate,
      accounts: this.accounts,
      projects: nextProjects,
      transactions: this.transactions,
      caps: this.projectBudgetCaps,
      envelopes: nextEnvelopes,
      allocations: this.budgetAllocations,
    });
    return snap.envelopes.filter((e) => e.project === name);
  }

  async closeProject(
    input: CloseProjectInputDto,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
    const version = this.snapshotVersion;
    const hashes = await this.resolutionHashes();
    this.checkVersion(version);
    this.ensureMutable();
    const name = input.name.trim();
    if (!name) {
      throw new Error('Project name must not be empty.');
    }
    if (input.status !== 'completed' && input.status !== 'archived') {
      throw new Error('close_project status must be "completed" or "archived".');
    }
    const closeDate = input.closeDate.trim();
    if (!isValidPersistedIsoDate(closeDate)) {
      throw new Error(`Invalid closeDate "${input.closeDate}".`);
    }
    const explicitEndDate = input.endDate?.trim() || null;
    if (explicitEndDate && !isValidPersistedIsoDate(explicitEndDate)) {
      throw new Error(`Invalid endDate "${input.endDate}".`);
    }

    const existingIdx = this.projects.findIndex((p) => p.name === name);
    if (existingIdx < 0) {
      throw new Error(`Project "${name}" not found.`);
    }
    const beforeProj = this.projects[existingIdx]!;
    const resolvedEndDate = explicitEndDate ?? beforeProj.endDate;
    if (beforeProj.startDate && resolvedEndDate && resolvedEndDate < beforeProj.startDate) {
      throw new Error(
        `Project "${name}" endDate (${resolvedEndDate}) cannot precede startDate (${beforeProj.startDate}).`,
      );
    }

    const projectsBefore = cloneProjects(this.projects);
    const envelopesBefore = cloneEnvelopes(this.budgetEnvelopes);
    const allocationsBefore = cloneAllocations(this.budgetAllocations);

    const nextProjects = cloneProjects(this.projects);
    nextProjects[existingIdx] = {
      ...beforeProj,
      status: input.status,
      endDate: resolvedEndDate,
    };

    const nextEnvelopes = cloneEnvelopes(this.budgetEnvelopes);
    const nextAllocations = cloneAllocations(this.budgetAllocations);

    if (input.sweepRemainingBalances) {
      let envelopesChanged = false;
      for (const env of nextEnvelopes) {
        if (env.project === name && !env.archived) {
          env.archived = true;
          env.archivedAt = closeDate;
          envelopesChanged = true;
        }
      }

      const preSnap = envelopesChanged
        ? evaluateBudgetsInMemory({
            records: this.resolutions,
            hashes,
            asOfDate: closeDate,
            budgetStartDate: this.budgetStartDate,
            accounts: this.accounts,
            projects: this.projects,
            transactions: this.transactions,
            caps: this.projectBudgetCaps,
            envelopes: this.budgetEnvelopes,
            allocations: this.budgetAllocations,
          })
        : null;

      const archivedSnap = evaluateBudgetsInMemory({
        records: this.resolutions,
        hashes,
        asOfDate: closeDate,
        budgetStartDate: this.budgetStartDate,
        accounts: this.accounts,
        projects: nextProjects,
        transactions: this.transactions,
        caps: this.projectBudgetCaps,
        envelopes: nextEnvelopes,
        allocations: nextAllocations,
      });

      const usedIds = this.allUsedIds();
      const sweptIds = new Set<EntityId>();
      for (const evalEnv of archivedSnap.envelopes) {
        const parsedAvail = parseExactDecimalResult(evalEnv.sweepable);
        if (evalEnv.project === name && parsedAvail.ok && isPositiveExact(parsedAvail.value)) {
          const allocId = generateEntityId(usedIds);
          usedIds.add(allocId);
          sweptIds.add(evalEnv.id);
          nextAllocations.push({
            id: allocId,
            date: closeDate,
            currency: evalEnv.currency,
            fromEnvelope: evalEnv.id,
            toEnvelope: null,
            amount: formatExactDecimal(parsedAvail.value),
            memo: `Close project ${name}: sweep ${evalEnv.name}`,
          });
        }
      }

      const postSnap =
        sweptIds.size > 0
          ? evaluateBudgetsInMemory({
              records: this.resolutions,
              hashes,
              asOfDate: closeDate,
              budgetStartDate: this.budgetStartDate,
              accounts: this.accounts,
              projects: nextProjects,
              transactions: this.transactions,
              caps: this.projectBudgetCaps,
              envelopes: nextEnvelopes,
              allocations: nextAllocations,
            })
          : archivedSnap;

      for (const evalEnv of postSnap.envelopes) {
        if (sweptIds.has(evalEnv.id)) {
          const postAvail = parseExactDecimalResult(evalEnv.reserved);
          if (!postAvail.ok || !isZeroExact(postAvail.value)) {
            throw new Error(
              `closeProject sweep invariant failed: envelope "${evalEnv.name}" (${evalEnv.id}) retained non-zero reserve ${evalEnv.reserved} at ${closeDate}.`,
            );
          }
        }
      }

      if (preSnap) {
        for (const [currency, gap] of postSnap.fundingGaps) {
          if (compareExact(gap, preSnap.fundingGaps.get(currency) ?? ZERO_DECIMAL) > 0) {
            throw new Error(`closeProject archiving increased the funding gap in ${currency}.`);
          }
        }
      }
    }

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: nextProjects,
      caps: this.projectBudgetCaps,
      envelopes: nextEnvelopes,
      allocations: nextAllocations,
    });

    this.projects = nextProjects;
    this.budgetEnvelopes = nextEnvelopes;
    this.budgetAllocations = nextAllocations;

    this.recordMetaHistory(`Close project ${name}`, {
      projectsBefore,
      projectsAfter: cloneProjects(this.projects),
      envelopesBefore,
      envelopesAfter: cloneEnvelopes(this.budgetEnvelopes),
      allocationsBefore,
      allocationsAfter: cloneAllocations(this.budgetAllocations),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async setBudgetStartDate(
    startDate: IsoDate | null,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
    this.ensureMutable();
    const norm = startDate !== null ? startDate.trim() || null : null;
    if (norm !== null && !isValidPersistedIsoDate(norm)) {
      throw new Error(
        `Invalid budget startDate "${startDate}" (expected YYYY-MM-DD in 0001..9999).`,
      );
    }

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: this.projects,
      budgetStartDate: norm,
      caps: this.projectBudgetCaps,
      envelopes: this.budgetEnvelopes,
      allocations: this.budgetAllocations,
    });

    const before = this.budgetStartDate;
    this.budgetStartDate = norm;
    this.recordMetaHistory(norm ? `Set budget start date to ${norm}` : 'Clear budget start date', {
      budgetStartDateBefore: before,
      budgetStartDateAfter: norm,
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    budgetStartDate: IsoDate | null | undefined,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
    this.ensureMutable();
    const normStartDate =
      budgetStartDate !== undefined && budgetStartDate !== null
        ? budgetStartDate.trim() || null
        : null;
    if (normStartDate !== null && !isValidPersistedIsoDate(normStartDate)) {
      throw new Error(
        `Invalid budget startDate "${budgetStartDate}" (expected YYYY-MM-DD in 0001..9999).`,
      );
    }

    if (updates.length === 0) {
      if (normStartDate !== null) {
        return this.setBudgetStartDate(normStartDate, expectedVersion);
      }
      throw new Error('At least one account onBudget update is required.');
    }

    const deduped = new Map<string, boolean>();
    for (const u of updates) {
      const trimmed = u.name.trim();
      if (!trimmed) {
        throw new Error('Account name must not be empty.');
      }
      deduped.set(trimmed, Boolean(u.onBudget));
    }

    const accountsBefore = cloneAccounts(this.accounts);
    const nextAccounts = cloneAccounts(this.accounts);
    for (const [name, onBudget] of deduped.entries()) {
      const acc = nextAccounts.find((a) => a.name === name);
      if (!acc) {
        throw new Error(`Account "${name}" not found.`);
      }
      acc.onBudget = onBudget;
    }

    const targetStartDate = normStartDate !== null ? normStartDate : this.budgetStartDate;
    const startDateChanged = targetStartDate !== this.budgetStartDate;
    const budgetStartDateBefore = this.budgetStartDate;

    validateBudgetStateInMemory({
      accounts: nextAccounts,
      projects: this.projects,
      budgetStartDate: targetStartDate,
      caps: this.projectBudgetCaps,
      envelopes: this.budgetEnvelopes,
      allocations: this.budgetAllocations,
    });

    this.accounts = nextAccounts;
    if (startDateChanged) {
      this.budgetStartDate = targetStartDate;
    }
    const label =
      deduped.size === 1
        ? `Update on-budget status for ${[...deduped.keys()][0]}`
        : `Update ${deduped.size} on-budget accounts`;
    this.recordMetaHistory(label, {
      accountsBefore,
      accountsAfter: cloneAccounts(this.accounts),
      ...(startDateChanged
        ? {
            budgetStartDateBefore,
            budgetStartDateAfter: targetStartDate,
          }
        : {}),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async upsertBudgetEnvelope(
    input: UpsertBudgetEnvelopeInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
    this.ensureMutable();
    const name = input.name.trim();
    const project = input.project?.trim() || null;
    const currency = input.currency.trim().toUpperCase();
    if (
      input.id &&
      this.budgetEnvelopes.some((e) => e.id === input.id && e.currency !== currency) &&
      this.resolutions.some((r) => r.parts.some((p) => p.envelopeId === input.id))
    )
      throw Error('Archive this envelope before changing currency');
    const categories = input.categories.map((c) => c.trim()).filter(Boolean);
    const targetRes = parseExactDecimalResult(input.target);
    if (!targetRes.ok) {
      throw new Error(`Invalid target amount "${input.target}": ${targetRes.message}`);
    }

    let resolvedId: EntityId;
    let isUpdate = false;
    if (input.id !== null && input.id !== undefined && input.id !== 0) {
      if (!isValidEntityId(input.id)) {
        throw new Error(`Invalid budget envelope EntityId "${input.id}".`);
      }
      isUpdate = this.budgetEnvelopes.some((e) => e.id === input.id);
      resolvedId = input.id;
    } else {
      resolvedId = generateEntityId(this.allUsedIds());
    }

    const cleanCadence: BudgetCadence =
      input.cadence.kind === 'total'
        ? {
            kind: 'total',
            start: input.cadence.start?.trim() || null,
            end: input.cadence.end?.trim() || null,
          }
        : {
            kind: input.cadence.kind,
            count: input.cadence.count,
            anchor: input.cadence.anchor.trim(),
          };

    const archived = Boolean(input.archived);
    const archivedAtRaw = input.archivedAt?.trim() || null;
    const record: StoredBudgetEnvelope = {
      id: resolvedId,
      name,
      project,
      currency,
      categories,
      matchAllOutflows: Boolean(input.matchAllOutflows),
      cadence: cleanCadence,
      target: formatExactDecimal(targetRes.value),
      ...(input.autoAllocateRules?.length && {
        autoAllocateRules: input.autoAllocateRules.map((r) => ({ ...r })),
      }),
      archived,
      ...(archivedAtRaw !== null ? { archivedAt: archivedAtRaw } : {}),
    };

    const envelopesBefore = cloneEnvelopes(this.budgetEnvelopes);
    const nextEnvelopes = cloneEnvelopes(this.budgetEnvelopes.filter((e) => e.id !== record.id));
    nextEnvelopes.push(record);

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: this.projects,
      caps: this.projectBudgetCaps,
      envelopes: nextEnvelopes,
      allocations: this.budgetAllocations,
    });

    this.budgetEnvelopes = nextEnvelopes;
    this.recordMetaHistory(
      isUpdate ? `Update budget envelope ${record.name}` : `Create budget envelope ${record.name}`,
      {
        envelopesBefore,
        envelopesAfter: cloneEnvelopes(this.budgetEnvelopes),
      },
    );

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: record.id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async deleteBudgetEnvelope(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
    this.ensureMutable();
    if (!isValidEntityId(id) || id <= 0) {
      throw new Error(`Invalid budget envelope id "${id}".`);
    }
    const existing = this.budgetEnvelopes.find((e) => e.id === id);
    if (!existing) {
      throw new Error(`Budget envelope ${id} not found.`);
    }
    if (this.resolutions.some((r) => r.parts.some((p) => p.envelopeId === id)))
      throw Error('Archive an envelope referenced by settlements');
    const refCount = this.budgetAllocations.filter(
      (a) => a.fromEnvelope === id || a.toEnvelope === id,
    ).length;
    if (refCount > 0) {
      throw new Error(
        `Cannot delete budget envelope "${existing.name}" (${id}) because it is referenced by ${refCount} allocation(s); archive the envelope instead.`,
      );
    }

    const envelopesBefore = cloneEnvelopes(this.budgetEnvelopes);
    const nextEnvelopes = cloneEnvelopes(this.budgetEnvelopes.filter((e) => e.id !== id));

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: this.projects,
      caps: this.projectBudgetCaps,
      envelopes: nextEnvelopes,
      allocations: this.budgetAllocations,
    });

    this.budgetEnvelopes = nextEnvelopes;
    this.recordMetaHistory(`Delete budget envelope ${existing.name}`, {
      envelopesBefore,
      envelopesAfter: cloneEnvelopes(this.budgetEnvelopes),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async upsertProjectBudgetCap(input: ProjectBudgetCapDto): Promise<MutationResultDto> {
    this.ensureMutable();
    const project = input.project.trim();
    const currency = input.currency.trim().toUpperCase();
    const targetRes = parseExactDecimalResult(input.target);
    if (!targetRes.ok) {
      throw new Error(`Invalid cap target "${input.target}": ${targetRes.message}`);
    }
    const cap: ProjectBudgetCapDto = {
      project,
      currency,
      target: formatExactDecimal(targetRes.value),
    };

    const capsBefore = cloneCaps(this.projectBudgetCaps);
    const nextCaps = cloneCaps(
      this.projectBudgetCaps.filter((c) => !(c.project === project && c.currency === currency)),
    );
    nextCaps.push(cap);

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: this.projects,
      caps: nextCaps,
      envelopes: this.budgetEnvelopes,
      allocations: this.budgetAllocations,
    });

    this.projectBudgetCaps = nextCaps;
    this.recordMetaHistory(`Set budget cap for ${project} (${currency})`, {
      capsBefore,
      capsAfter: cloneCaps(this.projectBudgetCaps),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async deleteProjectBudgetCap(project: string, currency: string): Promise<MutationResultDto> {
    this.ensureMutable();
    const normProj = project.trim();
    const normCcy = currency.trim().toUpperCase();
    const exists = this.projectBudgetCaps.some(
      (c) => c.project === normProj && c.currency === normCcy,
    );
    if (!exists) {
      throw new Error(`Project budget cap "${normProj}" (${normCcy}) not found.`);
    }

    const capsBefore = cloneCaps(this.projectBudgetCaps);
    this.projectBudgetCaps = cloneCaps(
      this.projectBudgetCaps.filter((c) => !(c.project === normProj && c.currency === normCcy)),
    );

    this.recordMetaHistory(`Remove budget cap for ${normProj} (${normCcy})`, {
      capsBefore,
      capsAfter: cloneCaps(this.projectBudgetCaps),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async upsertBudgetAllocation(
    input: UpsertBudgetAllocationInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
    this.ensureMutable();
    const date = input.date.trim();
    const currency = input.currency.trim().toUpperCase();
    const memo = input.memo?.trim() || null;
    const amtRes = parseExactDecimalResult(input.amount);
    if (!amtRes.ok) {
      throw new Error(`Invalid allocation amount "${input.amount}": ${amtRes.message}`);
    }

    let resolvedId: EntityId;
    let isUpdate = false;
    if (input.id !== null && input.id !== undefined && input.id !== 0) {
      if (!isValidEntityId(input.id)) {
        throw new Error(`Invalid budget allocation EntityId "${input.id}".`);
      }
      isUpdate = this.budgetAllocations.some((a) => a.id === input.id);
      resolvedId = input.id;
    } else {
      resolvedId = generateEntityId(this.allUsedIds());
    }

    const record: StoredBudgetAllocation = {
      id: resolvedId,
      date,
      currency,
      fromEnvelope: input.fromEnvelope ?? null,
      toEnvelope: input.toEnvelope ?? null,
      amount: formatExactDecimal(amtRes.value),
      memo,
    };

    const allocationsBefore = cloneAllocations(this.budgetAllocations);
    const nextAllocations = cloneAllocations(
      this.budgetAllocations.filter((a) => a.id !== record.id),
    );
    nextAllocations.push(record);

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: this.projects,
      caps: this.projectBudgetCaps,
      envelopes: this.budgetEnvelopes,
      allocations: nextAllocations,
    });

    if (record.fromEnvelope) {
      const v = this.snapshotVersion;
      await this.checkReturns(
        allocationsBefore.filter((r) => r.id !== record.id),
        [record],
      );
      this.checkVersion(v);
    }
    this.budgetAllocations = nextAllocations;
    this.recordMetaHistory(
      isUpdate ? `Update budget allocation ${record.id}` : `Create budget allocation ${record.id}`,
      {
        allocationsBefore,
        allocationsAfter: cloneAllocations(this.budgetAllocations),
      },
    );

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: record.id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async deleteBudgetAllocation(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    this.checkVersion(expectedVersion);
    this.ensureMutable();
    if (!isValidEntityId(id) || id <= 0) {
      throw new Error(`Invalid budget allocation id "${id}".`);
    }
    const exists = this.budgetAllocations.some((a) => a.id === id);
    if (!exists) {
      throw new Error(`Budget allocation ${id} not found.`);
    }

    const allocationsBefore = cloneAllocations(this.budgetAllocations);
    const nextAllocations = cloneAllocations(this.budgetAllocations.filter((a) => a.id !== id));

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: this.projects,
      caps: this.projectBudgetCaps,
      envelopes: this.budgetEnvelopes,
      allocations: nextAllocations,
    });

    this.budgetAllocations = nextAllocations;
    this.recordMetaHistory(`Delete budget allocation ${id}`, {
      allocationsBefore,
      allocationsAfter: cloneAllocations(this.budgetAllocations),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityId: id,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async createBudgetAllocationsBatch(
    params: {
      allocations: UpsertBudgetAllocationInput[];
      description?: string | null;
    },
    expectedVersion: number,
  ): Promise<BatchMutationResultDto> {
    this.checkVersion(expectedVersion);
    this.ensureMutable();
    if (params.allocations.length === 0) {
      throw new Error('Batch must contain at least one budget allocation.');
    }

    const allocationsBefore = cloneAllocations(this.budgetAllocations);
    const nextAllocations = cloneAllocations(this.budgetAllocations);
    const usedIds = this.allUsedIds();
    const createdIds: EntityId[] = [];

    for (const raw of params.allocations) {
      const amtRes = parseExactDecimalResult(raw.amount);
      if (!amtRes.ok) {
        throw new Error(`Invalid allocation amount "${raw.amount}": ${amtRes.message}`);
      }
      const id = generateEntityId(usedIds);
      usedIds.add(id);
      createdIds.push(id);
      nextAllocations.push({
        id,
        date: raw.date.trim(),
        currency: raw.currency.trim().toUpperCase(),
        fromEnvelope: raw.fromEnvelope ?? null,
        toEnvelope: raw.toEnvelope ?? null,
        amount: formatExactDecimal(amtRes.value),
        memo: raw.memo?.trim() || null,
      });
    }

    validateBudgetStateInMemory({
      accounts: this.accounts,
      projects: this.projects,
      caps: this.projectBudgetCaps,
      envelopes: this.budgetEnvelopes,
      allocations: nextAllocations,
    });

    const v = this.snapshotVersion;
    await this.checkReturns(allocationsBefore, nextAllocations.slice(allocationsBefore.length));
    this.checkVersion(v);
    this.budgetAllocations = nextAllocations;
    const label =
      params.description?.trim() ||
      (createdIds.length === 1
        ? `Create budget allocation ${createdIds[0]}`
        : `Create ${createdIds.length} budget allocations`);
    this.recordMetaHistory(label, {
      allocationsBefore,
      allocationsAfter: cloneAllocations(this.budgetAllocations),
    });

    return {
      snapshotVersion: this.snapshotVersion,
      entityIds: createdIds,
      updatedSourceId: null,
      summary: await this.getWorkspaceSummary(),
    };
  }

  async subscribeEvents(handlers: {
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
    onGitBackupStatusChanged?: (status: GitBackupStatusDto) => void;
  }): Promise<() => void> {
    this.listeners.add(handlers);
    return () => {
      this.listeners.delete(handlers);
    };
  }
}
