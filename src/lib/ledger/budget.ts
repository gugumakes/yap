import type { BudgetResolution, ResolutionItem, TrueBalance } from '../../api/types';
import { resolveItems, countPending } from './budgetSettlement';
import { parseExactDecimal } from '../decimal';
import type {
  AccountDto,
  BudgetAllocationDto,
  BudgetAllocationFilterDto,
  BudgetCadence,
  BudgetEnvelopeEvaluationDto,
  CurrencyBudgetPoolDto,
  EntityId,
  IsoDate,
  ProjectBudgetCapDto,
  ProjectBudgetCurrencySummaryDto,
  ProjectBudgetSummaryDto,
  ProjectDto,
  TransactionDto,
  UnbudgetedOutflowItemDto,
  WireDecimal,
} from '../../api/types';
import { daysBetweenIso, daysInMonth, formatShortMonth } from '../date';
import {
  addExact,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isValidCurrencyCode,
  isZeroExact,
  negExact,
  parseExactDecimalResult,
  parsePostingAmount,
  subExact,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../decimal';
import { accountRootType } from './account';

export const MIN_PERSISTED_YEAR = 1;
export const MAX_PERSISTED_YEAR = 9999;
export const MIN_PERSISTED_ISO_DATE: IsoDate = '0001-01-01';
export const MAX_PERSISTED_ISO_DATE: IsoDate = '9999-12-31';

export const MAX_CADENCE_COUNTS = {
  days: 36_600,
  weeks: 5_200,
  months: 1_200,
  years: 100,
} as const;

export function isValidPersistedIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return false;
  if (y < MIN_PERSISTED_YEAR || y > MAX_PERSISTED_YEAR) return false;
  if (m < 1 || m > 12) return false;
  const maxDay = daysInMonth(y, m);
  return d >= 1 && d <= maxDay;
}

export function addDaysIso(iso: IsoDate, deltaDays: number): IsoDate | null {
  if (!isValidPersistedIsoDate(iso) || !Number.isFinite(deltaDays)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const base = new Date(0);
  base.setUTCFullYear(y!, m! - 1, d!);
  const targetMs = base.getTime() + Math.trunc(deltaDays) * 86_400_000;
  if (!Number.isFinite(targetMs) || Math.abs(targetMs) > 8_640_000_000_000_000) {
    return null;
  }
  const dt = new Date(targetMs);
  const ny = dt.getUTCFullYear();
  if (ny < MIN_PERSISTED_YEAR || ny > MAX_PERSISTED_YEAR) return null;
  const nm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(dt.getUTCDate()).padStart(2, '0');
  return `${String(ny).padStart(4, '0')}-${nm}-${nd}`;
}

export interface StoredBudgetEnvelope {
  id: EntityId;
  name: string;
  project: string | null;
  currency: string;
  categories: string[];
  matchAllOutflows: boolean;
  cadence: BudgetCadence;
  target: WireDecimal;
  rollover: boolean;
  archived: boolean;
  archivedAt?: IsoDate | null;
}

export interface StoredBudgetAllocation {
  id: EntityId;
  date: IsoDate;
  currency: string;
  fromEnvelope: EntityId | null;
  toEnvelope: EntityId | null;
  amount: WireDecimal;
  memo: string | null;
}

export function accountMatchesPrefix(account: string, prefix: string): boolean {
  return account === prefix || account.startsWith(`${prefix}:`);
}

function monthStepStart(anchor: IsoDate, stepMonths: number, k: number): IsoDate | null {
  if (!isValidPersistedIsoDate(anchor) || stepMonths <= 0 || !Number.isFinite(k)) return null;
  const [aY, aM, aD] = anchor.split('-').map(Number);
  const anchorYm = aY! * 12 + (aM! - 1);
  const targetYm = anchorYm + k * stepMonths;
  if (!Number.isFinite(targetYm)) return null;
  const year = Math.floor(targetYm / 12);
  if (year < MIN_PERSISTED_YEAR || year > MAX_PERSISTED_YEAR) return null;
  const month = (((targetYm % 12) + 12) % 12) + 1;
  const lastDay = daysInMonth(year, month);
  const day = Math.min(aD!, lastDay);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function periodicStartForIndex(cadence: BudgetCadence, k: number): IsoDate | null {
  switch (cadence.kind) {
    case 'total':
      return null;
    case 'days':
      return addDaysIso(cadence.anchor, k * Math.max(1, cadence.count));
    case 'weeks':
      return addDaysIso(cadence.anchor, k * Math.max(1, cadence.count) * 7);
    case 'months':
      return monthStepStart(cadence.anchor, Math.max(1, cadence.count), k);
    case 'years':
      return monthStepStart(cadence.anchor, Math.max(1, cadence.count) * 12, k);
  }
}

export function periodicIndexAndBounds(
  cadence: BudgetCadence,
  date: IsoDate,
): { k: number; start: IsoDate; end: IsoDate } | null {
  if (!isValidPersistedIsoDate(date)) return null;
  switch (cadence.kind) {
    case 'total':
      return null;
    case 'days':
    case 'weeks': {
      if (!isValidPersistedIsoDate(cadence.anchor)) return null;
      const step =
        cadence.kind === 'days' ? Math.max(1, cadence.count) : Math.max(1, cadence.count) * 7;
      const delta = daysBetweenIso(cadence.anchor, date);
      const k = Math.floor(delta / step);
      const start = periodicStartForIndex(cadence, k) ?? MIN_PERSISTED_ISO_DATE;
      const nextStart = periodicStartForIndex(cadence, k + 1);
      const end = nextStart
        ? (addDaysIso(nextStart, -1) ?? MAX_PERSISTED_ISO_DATE)
        : MAX_PERSISTED_ISO_DATE;
      return { k, start, end };
    }
    case 'months':
    case 'years': {
      if (!isValidPersistedIsoDate(cadence.anchor)) return null;
      const stepMonths =
        cadence.kind === 'months' ? Math.max(1, cadence.count) : Math.max(1, cadence.count) * 12;
      const [aY, aM] = cadence.anchor.split('-').map(Number);
      const [dY, dM] = date.split('-').map(Number);
      const anchorYm = aY! * 12 + (aM! - 1);
      const dateYm = dY! * 12 + (dM! - 1);
      let k = Math.floor((dateYm - anchorYm) / stepMonths);
      for (let guard = 0; guard < 4; guard++) {
        const curStart = periodicStartForIndex(cadence, k);
        if (curStart !== null && curStart > date) {
          k -= 1;
        } else {
          break;
        }
      }
      for (let guard = 0; guard < 4; guard++) {
        const curStart = periodicStartForIndex(cadence, k);
        const nextStart = periodicStartForIndex(cadence, k + 1);
        if (nextStart === null || (curStart !== null && nextStart <= curStart)) {
          break;
        }
        if (nextStart <= date) {
          k += 1;
        } else {
          break;
        }
      }
      const start = periodicStartForIndex(cadence, k) ?? MIN_PERSISTED_ISO_DATE;
      const nextStart = periodicStartForIndex(cadence, k + 1);
      const end = nextStart
        ? (addDaysIso(nextStart, -1) ?? MAX_PERSISTED_ISO_DATE)
        : MAX_PERSISTED_ISO_DATE;
      return { k, start, end };
    }
  }
}

export function resolveTotalCadenceBounds(
  start: IsoDate | null | undefined,
  end: IsoDate | null | undefined,
  project: Pick<ProjectDto, 'startDate' | 'endDate'> | null | undefined,
): { start: IsoDate | null; end: IsoDate | null } {
  const norm = (val: IsoDate | null | undefined): IsoDate | null =>
    val && val.trim() ? val.trim() : null;
  return {
    start: norm(start) ?? norm(project?.startDate),
    end: norm(end) ?? norm(project?.endDate),
  };
}

export function cadencePeriodAt(
  cadence: BudgetCadence,
  project: Pick<ProjectDto, 'startDate' | 'endDate'> | null | undefined,
  asOf: IsoDate,
): { start: IsoDate | null; end: IsoDate | null } {
  if (cadence.kind === 'total') {
    return resolveTotalCadenceBounds(cadence.start, cadence.end, project);
  }
  const bounds = periodicIndexAndBounds(cadence, asOf);
  return bounds ? { start: bounds.start, end: bounds.end } : { start: null, end: null };
}

export function formatCadenceLabel(
  cadence: BudgetCadence,
  periodStart: IsoDate | null,
  periodEnd: IsoDate | null,
): { badge: string; windowLabel: string } {
  let badge: string;
  switch (cadence.kind) {
    case 'total':
      badge = 'Total';
      break;
    case 'days':
      badge = cadence.count === 1 ? 'Daily' : `Every ${cadence.count}d`;
      break;
    case 'weeks':
      badge = cadence.count === 1 ? 'Weekly' : `Every ${cadence.count}w`;
      break;
    case 'months':
      badge = cadence.count === 1 ? 'Monthly' : `Every ${cadence.count}mo`;
      break;
    case 'years':
      badge = cadence.count === 1 ? 'Yearly' : `Every ${cadence.count}yr`;
      break;
  }

  let windowLabel: string;
  if (periodStart && periodEnd) {
    if (
      cadence.kind === 'months' &&
      cadence.count === 1 &&
      periodStart.slice(0, 7) === periodEnd.slice(0, 7) &&
      periodStart.endsWith('-01')
    ) {
      windowLabel = formatShortMonth(periodStart.slice(0, 7));
    } else if (periodStart.slice(0, 4) === periodEnd.slice(0, 4)) {
      windowLabel = `${periodStart.slice(5)} to ${periodEnd.slice(5)}`;
    } else {
      windowLabel = `${periodStart} to ${periodEnd}`;
    }
  } else if (periodStart) {
    windowLabel = `From ${periodStart}`;
  } else if (periodEnd) {
    windowLabel = `Until ${periodEnd}`;
  } else {
    windowLabel = 'All time';
  }

  return { badge, windowLabel };
}

export function validateBudgetStateInMemory(params: {
  accounts: readonly AccountDto[];
  projects: readonly ProjectDto[];
  budgetStartDate?: IsoDate | null;
  caps: readonly ProjectBudgetCapDto[];
  envelopes: readonly StoredBudgetEnvelope[];
  allocations: readonly StoredBudgetAllocation[];
}): void {
  const { accounts, projects, budgetStartDate, caps, envelopes, allocations } = params;

  if (
    budgetStartDate !== undefined &&
    budgetStartDate !== null &&
    !isValidPersistedIsoDate(budgetStartDate)
  ) {
    throw new Error(`Budget startDate "${budgetStartDate}" must have year in 0001..=9999.`);
  }

  for (const acc of accounts) {
    if (acc.onBudget && acc.rootType !== 'assets' && acc.rootType !== 'liabilities') {
      throw new Error(
        `Account "${acc.name}" (${acc.rootType}) cannot be marked on-budget; only Assets and Liabilities are allowed.`,
      );
    }
  }

  const onBudgetNames = new Set<string>(
    accounts
      .filter((a) => Boolean(a.onBudget) && !a.name.startsWith('Equity:Trading:'))
      .map((a) => a.name),
  );
  const projectByName = new Map<string, ProjectDto>(projects.map((p) => [p.name, p]));
  for (const proj of projects) {
    if (proj.startDate && !isValidPersistedIsoDate(proj.startDate)) {
      throw new Error(
        `Project "${proj.name}" startDate "${proj.startDate}" must have year in 0001..=9999.`,
      );
    }
    if (proj.endDate && !isValidPersistedIsoDate(proj.endDate)) {
      throw new Error(
        `Project "${proj.name}" endDate "${proj.endDate}" must have year in 0001..=9999.`,
      );
    }
    if (proj.startDate && proj.endDate && proj.endDate < proj.startDate) {
      throw new Error(
        `Project "${proj.name}" endDate (${proj.endDate}) cannot precede startDate (${proj.startDate}).`,
      );
    }
  }

  // 1. Validate project caps
  const seenCaps = new Set<string>();
  for (const cap of caps) {
    if (!cap.project || cap.project.trim() !== cap.project) {
      throw new Error(`Project budget cap has invalid project name "${cap.project}".`);
    }
    if (!projectByName.has(cap.project)) {
      throw new Error(`Project budget cap references unregistered project "${cap.project}".`);
    }
    if (!isValidCurrencyCode(cap.currency)) {
      throw new Error(`Invalid budget currency code "${cap.currency}".`);
    }
    const targetRes = parseExactDecimalResult(cap.target);
    if (!targetRes.ok) {
      throw new Error(`Invalid project cap target "${cap.target}": ${targetRes.message}`);
    }
    if (isNegativeExact(targetRes.value)) {
      throw new Error(
        `Project budget cap for "${cap.project}" (${cap.currency}) must have target >= 0.`,
      );
    }
    const capKey = `${cap.project}\u0000${cap.currency}`;
    if (seenCaps.has(capKey)) {
      throw new Error(
        `Duplicate project budget cap for project "${cap.project}" and currency "${cap.currency}".`,
      );
    }
    seenCaps.add(capKey);
  }

  // 2. Validate envelopes
  const envelopeCcyById = new Map<EntityId, string>();
  const seenNamesInScope = new Set<string>();
  const activePrefixesInScope = new Map<string, Set<string>>();
  const activeCatchAllInScope = new Set<string>();

  for (const env of envelopes) {
    if (!Number.isSafeInteger(env.id) || env.id <= 0) {
      throw new Error(`Budget envelope "${env.name}" must have a positive safe-integer id.`);
    }
    if (envelopeCcyById.has(env.id)) {
      throw new Error(`Duplicate budget envelope id ${env.id}.`);
    }
    if (!env.name || env.name.trim() !== env.name) {
      throw new Error(`Budget envelope ${env.id} name must be non-empty and trimmed.`);
    }
    let attachedProject: ProjectDto | null = null;
    if (env.project !== null) {
      if (!env.project || env.project.trim() !== env.project) {
        throw new Error(`Budget envelope "${env.name}" has an empty or untrimmed project name.`);
      }
      const found = projectByName.get(env.project);
      if (!found) {
        throw new Error(
          `Budget envelope "${env.name}" references unregistered project "${env.project}".`,
        );
      }
      attachedProject = found;
    }
    if (!isValidCurrencyCode(env.currency)) {
      throw new Error(`Invalid budget currency code "${env.currency}".`);
    }

    envelopeCcyById.set(env.id, env.currency);
    const scopeKey = `${env.project ?? ''}\u0000${env.currency}`;
    const nameKey = `${scopeKey}\u0000${env.name}`;
    if (seenNamesInScope.has(nameKey)) {
      throw new Error(
        `Duplicate budget envelope name "${env.name}" within scope (${env.project ?? 'General'}, ${env.currency}).`,
      );
    }
    seenNamesInScope.add(nameKey);

    const targetRes = parseExactDecimalResult(env.target);
    if (!targetRes.ok) {
      throw new Error(`Budget envelope "${env.name}" invalid target: ${targetRes.message}`);
    }
    if (isNegativeExact(targetRes.value)) {
      throw new Error(`Budget envelope "${env.name}" target must be >= 0.`);
    }

    if (env.cadence.kind === 'total') {
      if (env.cadence.start && !isValidPersistedIsoDate(env.cadence.start)) {
        throw new Error(`Budget envelope "${env.name}" has invalid Total start date.`);
      }
      if (env.cadence.end && !isValidPersistedIsoDate(env.cadence.end)) {
        throw new Error(`Budget envelope "${env.name}" has invalid Total end date.`);
      }
      const { start: effStart, end: effEnd } = resolveTotalCadenceBounds(
        env.cadence.start,
        env.cadence.end,
        attachedProject,
      );
      if (effStart && effEnd && effStart > effEnd) {
        throw new Error(
          `Budget envelope "${env.name}" effective Total cadence start (${effStart}) must not be after end (${effEnd}).`,
        );
      }
    } else {
      const maxCount = MAX_CADENCE_COUNTS[env.cadence.kind];
      if (
        !Number.isInteger(env.cadence.count) ||
        env.cadence.count < 1 ||
        env.cadence.count > maxCount
      ) {
        throw new Error(
          `Budget envelope "${env.name}" ${env.cadence.kind} cadence count must be in 1..=${maxCount}.`,
        );
      }
      if (!isValidPersistedIsoDate(env.cadence.anchor)) {
        throw new Error(`Budget envelope "${env.name}" has invalid cadence anchor date.`);
      }
    }

    if (!env.archived && env.archivedAt !== undefined && env.archivedAt !== null) {
      throw new Error(
        `Budget envelope "${env.name}" cannot have archivedAt set when archived=false.`,
      );
    }
    if (env.archivedAt !== undefined && env.archivedAt !== null) {
      if (!isValidPersistedIsoDate(env.archivedAt)) {
        throw new Error(`Budget envelope "${env.name}" has invalid archivedAt date.`);
      }
    }

    if (env.matchAllOutflows && env.categories.length > 0) {
      throw new Error(
        `Budget envelope "${env.name}" with matchAllOutflows=true must have empty categories.`,
      );
    }

    const seenOwnCats = new Set<string>();
    for (const cat of env.categories) {
      if (!cat || cat.trim() !== cat || cat.split(':').some((seg) => !seg.trim())) {
        throw new Error(`Budget envelope "${env.name}" has invalid category prefix "${cat}".`);
      }
      const root = accountRootType(cat, 'equity');
      const validRootPrefix =
        cat === 'Expenses' ||
        cat.startsWith('Expenses:') ||
        cat === 'Assets' ||
        cat.startsWith('Assets:') ||
        cat === 'Liabilities' ||
        cat.startsWith('Liabilities:');
      if (!validRootPrefix || root === 'income' || root === 'equity') {
        throw new Error(
          `Budget envelope "${env.name}" category "${cat}" must target Expenses, off-budget Assets, or off-budget Liabilities.`,
        );
      }
      if (onBudgetNames.has(cat)) {
        throw new Error(
          `Budget envelope "${env.name}" category "${cat}" cannot point to an on-budget account.`,
        );
      }
      if (seenOwnCats.has(cat)) {
        throw new Error(`Budget envelope "${env.name}" lists duplicate category prefix "${cat}".`);
      }
      seenOwnCats.add(cat);

      if (!env.archived) {
        let scopeSet = activePrefixesInScope.get(scopeKey);
        if (!scopeSet) {
          scopeSet = new Set();
          activePrefixesInScope.set(scopeKey, scopeSet);
        }
        if (scopeSet.has(cat)) {
          throw new Error(
            `Duplicate active category prefix "${cat}" in scope (${env.project ?? 'General'}, ${env.currency}).`,
          );
        }
        scopeSet.add(cat);
      }
    }

    if (!env.archived && env.matchAllOutflows) {
      if (activeCatchAllInScope.has(scopeKey)) {
        throw new Error(
          `At most one active envelope may set matchAllOutflows=true in scope (${env.project ?? 'General'}, ${env.currency}).`,
        );
      }
      activeCatchAllInScope.add(scopeKey);
    }
  }

  // 3. Validate allocations
  const seenAllocIds = new Set<EntityId>();
  for (const alloc of allocations) {
    if (!Number.isSafeInteger(alloc.id) || alloc.id <= 0) {
      throw new Error(`Budget allocation on ${alloc.date} must have a positive safe-integer id.`);
    }
    if (seenAllocIds.has(alloc.id)) {
      throw new Error(`Duplicate budget allocation id ${alloc.id}.`);
    }
    seenAllocIds.add(alloc.id);

    if (!isValidPersistedIsoDate(alloc.date)) {
      throw new Error(`Invalid budget allocation date "${alloc.date}".`);
    }
    if (!isValidCurrencyCode(alloc.currency)) {
      throw new Error(`Invalid budget allocation currency "${alloc.currency}".`);
    }
    const amtRes = parseExactDecimalResult(alloc.amount);
    if (!amtRes.ok || !isPositiveExact(amtRes.value)) {
      throw new Error(`Budget allocation ${alloc.id} amount must be strictly positive.`);
    }
    if (alloc.fromEnvelope === null && alloc.toEnvelope === null) {
      throw new Error(
        `Budget allocation ${alloc.id} cannot have both fromEnvelope and toEnvelope as null.`,
      );
    }
    if (
      alloc.fromEnvelope !== null &&
      alloc.toEnvelope !== null &&
      alloc.fromEnvelope === alloc.toEnvelope
    ) {
      throw new Error(
        `Budget allocation ${alloc.id} cannot transfer from envelope ${alloc.fromEnvelope} to itself.`,
      );
    }
    for (const [role, envId] of [
      ['fromEnvelope', alloc.fromEnvelope],
      ['toEnvelope', alloc.toEnvelope],
    ] as const) {
      if (envId !== null) {
        const envCcy = envelopeCcyById.get(envId);
        if (!envCcy) {
          throw new Error(
            `Budget allocation ${alloc.id} ${role} references unknown envelope id ${envId}.`,
          );
        }
        if (envCcy !== alloc.currency) {
          throw new Error(
            `Budget allocation ${alloc.id} currency "${alloc.currency}" does not match ${role} ${envId} currency "${envCcy}".`,
          );
        }
      }
    }
  }
}

function matchEnvelopeIndex(
  envelopes: readonly StoredBudgetEnvelope[],
  scopeIndices: readonly number[],
  accountName: string,
  postingDate: IsoDate,
): number | null {
  let bestIdx: number | null = null;
  let bestArchived = true;
  let bestIsCatchAll = true;
  let bestPrefixLen = -1;
  let bestArchivedAt: IsoDate | null = null;
  let bestId = 0;

  for (const idx of scopeIndices) {
    const env = envelopes[idx]!;
    const envArchivedAt = env.archivedAt ?? null;
    if (env.archived && envArchivedAt !== null && postingDate > envArchivedAt) {
      continue;
    }

    let prefixLen = -1;
    for (const prefix of env.categories) {
      if (accountMatchesPrefix(accountName, prefix) && prefix.length > prefixLen) {
        prefixLen = prefix.length;
      }
    }

    let isCatchAll: boolean;
    let effectiveLen: number;
    if (prefixLen >= 0) {
      isCatchAll = false;
      effectiveLen = prefixLen;
    } else if (env.matchAllOutflows) {
      isCatchAll = true;
      effectiveLen = 0;
    } else {
      continue;
    }

    let isBetter = false;
    if (bestIdx === null) {
      isBetter = true;
    } else if (env.archived !== bestArchived) {
      isBetter = !env.archived;
    } else if (isCatchAll !== bestIsCatchAll) {
      isBetter = !isCatchAll;
    } else if (effectiveLen !== bestPrefixLen) {
      isBetter = effectiveLen > bestPrefixLen;
    } else if (!env.archived) {
      isBetter = env.id < bestId;
    } else if (envArchivedAt !== bestArchivedAt) {
      if (envArchivedAt === null) {
        isBetter = false;
      } else if (bestArchivedAt === null) {
        isBetter = true;
      } else {
        isBetter = envArchivedAt > bestArchivedAt;
      }
    } else {
      isBetter = env.id > bestId;
    }

    if (isBetter) {
      bestIdx = idx;
      bestArchived = env.archived;
      bestIsCatchAll = isCatchAll;
      bestPrefixLen = effectiveLen;
      bestArchivedAt = envArchivedAt;
      bestId = env.id;
    }
  }

  return bestIdx;
}

export function evaluateBudgetsInMemory(params: {
  records?: BudgetResolution[];
  hashes?: Map<number, string>;
  asOfDate: IsoDate;
  budgetStartDate?: IsoDate | null;
  accounts: readonly AccountDto[];
  projects: readonly ProjectDto[];
  transactions: readonly TransactionDto[];
  caps: readonly ProjectBudgetCapDto[];
  envelopes: readonly StoredBudgetEnvelope[];
  allocations: readonly StoredBudgetAllocation[];
}): {
  items: ResolutionItem[];
  pendingCounts: Record<string, number>;
  budgetStartDate: IsoDate | null;
  onBudgetAccounts: string[];
  pools: CurrencyBudgetPoolDto[];
  projects: ProjectBudgetSummaryDto[];
  envelopes: BudgetEnvelopeEvaluationDto[];
} {
  const { asOfDate, accounts, projects, transactions, caps, envelopes, allocations } = params;
  const budgetStartDate = params.budgetStartDate?.trim() || null;

  const sortedEnvelopes = [...envelopes].sort((a, b) => a.id - b.id);
  const sortedAllocations = [...allocations].sort(
    (a, b) => a.date.localeCompare(b.date) || a.id - b.id,
  );

  const onBudgetSet = new Set<string>();
  const relevantCurrencies = new Set<string>();

  for (const acc of accounts) {
    if (acc.onBudget && !acc.name.startsWith('Equity:Trading:')) {
      onBudgetSet.add(acc.name);
      for (const ccy of acc.allowedCurrencies) {
        relevantCurrencies.add(ccy);
      }
    }
  }
  const onBudgetAccounts = [...onBudgetSet].sort();

  for (const env of sortedEnvelopes) relevantCurrencies.add(env.currency);
  for (const alloc of sortedAllocations) relevantCurrencies.add(alloc.currency);
  for (const cap of caps) relevantCurrencies.add(cap.currency);

  // 1. Compute cashPoolByCcy = sum(raw_balance(a, ccy, <= asOfDate) for a in onBudgetSet)
  //    mirroring `ledger.all_balances_at(as_of)` (with per-account zero-pruned balances).
  const sortedTxs = [...transactions].sort(
    (a, b) => a.date.localeCompare(b.date) || (a.seq ?? 0) - (b.seq ?? 0) || a.id - b.id,
  );
  const perAccountBalances = new Map<string, Map<string, ExactDecimal>>();
  for (const tx of sortedTxs) {
    if (tx.date > asOfDate) continue;
    for (const p of tx.postings) {
      if (!onBudgetSet.has(p.account)) continue;
      const parsed = parsePostingAmount(p.amount);
      if (!parsed || isZeroExact(parsed.sum)) continue;
      let accMap = perAccountBalances.get(p.account);
      if (!accMap) {
        accMap = new Map<string, ExactDecimal>();
        perAccountBalances.set(p.account, accMap);
      }
      const cur = accMap.get(p.currency) ?? ZERO_DECIMAL;
      accMap.set(p.currency, addExact(cur, parsed.sum));
    }
  }
  const cashPoolByCcy = new Map<string, ExactDecimal>();
  for (const accMap of perAccountBalances.values()) {
    for (const [ccy, amt] of accMap.entries()) {
      if (isZeroExact(amt)) continue;
      relevantCurrencies.add(ccy);
      const cur = cashPoolByCcy.get(ccy) ?? ZERO_DECIMAL;
      cashPoolByCcy.set(ccy, addExact(cur, amt));
    }
  }

  const projectByName = new Map<string, ProjectDto>(projects.map((p) => [p.name, p]));
  const envelopePeriods = sortedEnvelopes.map((env) =>
    cadencePeriodAt(env.cadence, env.project ? projectByName.get(env.project) : null, asOfDate),
  );

  const scopeKey = (proj: string | null, ccy: string) => `${proj ?? ''}\u0000${ccy}`;
  const envelopesByScope = new Map<string, number[]>();
  const envIdxById = new Map<EntityId, number>();

  sortedEnvelopes.forEach((env, idx) => {
    const key = scopeKey(env.project, env.currency);
    const list = envelopesByScope.get(key) ?? [];
    list.push(idx);
    envelopesByScope.set(key, list);
    envIdxById.set(env.id, idx);
  });

  const envEvents = sortedEnvelopes.map(() => ({
    direct: ZERO_DECIMAL,
    settled: ZERO_DECIMAL,
    foreign: new Map<string, { assigned: ExactDecimal; spent: ExactDecimal }>(),
    counts: {} as Record<string, number>,
    unknown: false,
    blocked: null as string | null,
    allocs: [] as { date: IsoDate; amount: ExactDecimal }[],
    activities: [] as { date: IsoDate; amount: ExactDecimal; txId: EntityId }[],
    scheduledInPeriod: ZERO_DECIMAL,
  }));

  for (const alloc of sortedAllocations) {
    if (alloc.date > asOfDate || (budgetStartDate !== null && alloc.date < budgetStartDate)) {
      continue;
    }
    const amt = parseExactDecimalResult(alloc.amount);
    if (!amt.ok) continue;
    if (alloc.fromEnvelope !== null) {
      const idx = envIdxById.get(alloc.fromEnvelope);
      if (idx !== undefined) {
        envEvents[idx]!.allocs.push({ date: alloc.date, amount: negExact(amt.value) });
      }
    }
    if (alloc.toEnvelope !== null) {
      const idx = envIdxById.get(alloc.toEnvelope);
      if (idx !== undefined) {
        envEvents[idx]!.allocs.push({ date: alloc.date, amount: amt.value });
      }
    }
  }

  // Track unbudgeted outflows by (currency, project, account)
  const unbudgetedMap = new Map<
    string,
    {
      currency: string;
      project: string | null;
      account: string;
      amount: ExactDecimal;
      txIds: Set<EntityId>;
    }
  >();

  const txById = new Map(sortedTxs.map((t) => [t.id, t]));
  const targets = new Set(sortedEnvelopes.map((e) => e.currency));
  const { items: allItems, originals } = resolveItems(
    sortedTxs,
    onBudgetSet,
    sortedEnvelopes,
    asOfDate,
    budgetStartDate,
    params.records ?? [],
    params.hashes ?? new Map(),
    (tx, account, ccy) => {
      const candidates: StoredBudgetEnvelope[] = [];
      for (const currency of targets) {
        const indices = envelopesByScope.get(scopeKey(tx.project, currency));
        if (!indices) continue;
        const i = matchEnvelopeIndex(sortedEnvelopes, indices, account, tx.date);
        if (i !== null) candidates.push(sortedEnvelopes[i]!);
      }
      const length = (e: StoredBudgetEnvelope) =>
        Math.max(
          0,
          ...e.categories.filter((c) => accountMatchesPrefix(account, c)).map((c) => c.length),
        );
      const rank = (a: StoredBudgetEnvelope, b: StoredBudgetEnvelope) =>
        Number(a.archived) - Number(b.archived) ||
        length(b) - length(a) ||
        Number(b.currency === ccy) - Number(a.currency === ccy);
      candidates.sort(rank);
      return candidates
        .filter((e) => rank(e, candidates[0]!) === 0)
        .map((e) => e.id)
        .sort((a, b) => a - b);
    },
  );
  const items = allItems.filter((i) => i.date <= asOfDate);
  for (const item of allItems) {
    const { date, transactionId: txId } = item;
    const marked = new Set<number>();
    function pending(id: number, status: string, unknown: boolean) {
      const idx = envIdxById.get(id);
      if (idx === undefined) return;
      const ev = envEvents[idx]!;
      if (status !== 'needsSplit' || !marked.has(id))
        ev.counts[status] = (ev.counts[status] ?? 0) + 1;
      if (status === 'needsSplit') marked.add(id);
      if (status !== 'unsettled' && (!ev.blocked || ev.blocked > date)) ev.blocked = date;
      ev.unknown ||= unknown;
    }
    if (item.conflict) {
      const affected = new Set([
        ...item.expenses.flatMap((e) => e.candidates),
        ...(item.history.at(-1)?.parts ?? []).map((p) => p.envelopeId),
      ]);
      for (const id of affected) if (id) pending(id, 'needsReview', true);
      continue;
    }
    if (date <= asOfDate) for (const p of item.payments) relevantCurrencies.add(p.currency);
    for (const [index, p] of item.parts.entries()) {
      const status = item.statuses[index]!;
      const e = item.expenses.find((l) => l.index === p.expenseIndex);
      const idx = envIdxById.get(p.envelopeId!);
      const amount = p.targetAmount ? parseExactDecimal(p.targetAmount)! : ZERO_DECIMAL;
      if (date > asOfDate) {
        if (idx !== undefined) {
          const { start, end } = envelopePeriods[idx]!;
          const ev = envEvents[idx]!;
          if ((!start || date >= start) && (!end || date <= end))
            ev.scheduledInPeriod = addExact(ev.scheduledInPeriod, amount);
        }
        continue;
      }
      if (status === 'unbudgeted' && e) {
        relevantCurrencies.add(e.currency);
        const project = txById.get(txId)!.project;
        const key = JSON.stringify([e.currency, project, e.account]);
        const entry = unbudgetedMap.get(key) ?? {
          currency: e.currency,
          project,
          account: e.account,
          amount: ZERO_DECIMAL,
          txIds: new Set<number>(),
        };
        entry.amount = addExact(entry.amount, parseExactDecimal(p.expenseAmount!)!);
        entry.txIds.add(txId);
        unbudgetedMap.set(key, entry);
        continue;
      }
      if (status === 'needsSplit') {
        for (const id of e?.candidates ?? []) {
          pending(id, status, !p.targetAmount || p.kind === 'refund');
          if (p.targetAmount && p.kind !== 'refund')
            envEvents[envIdxById.get(id)!]!.activities.push({ date, amount, txId });
        }
        continue;
      }
      if (idx === undefined) continue;
      const ev = envEvents[idx]!;
      if (status === 'needsValue' || status === 'unsettled')
        pending(p.envelopeId!, status, !p.targetAmount);
      const src = status === 'refund' ? originals.get(p.originalPartId!)!.part : p;
      const signed = status === 'refund' ? negExact(amount) : amount;
      ev.activities.push({ date, amount: signed, txId });
      if (src.paidCurrency === src.targetCurrency) {
        ev.direct = addExact(ev.direct, signed);
        continue;
      }
      const paid =
        status === 'refund'
          ? negExact(parseExactDecimal(p.reversedPaidAmount!)!)
          : parseExactDecimal(p.paidAmount!)!;
      const f = ev.foreign.get(src.paidCurrency!) ?? {
        assigned: ZERO_DECIMAL,
        spent: ZERO_DECIMAL,
      };
      f.spent = addExact(f.spent, paid);
      if (src.settled) {
        f.assigned = addExact(f.assigned, paid);
        ev.settled = addExact(ev.settled, signed);
      }
      ev.foreign.set(src.paidCurrency!, f);
    }
  }

  // 3. Evaluate each envelope
  const evaluatedEnvelopes: BudgetEnvelopeEvaluationDto[] = [];
  const evaluatedExactForProjects: {
    project: string;
    currency: string;
    archived: boolean;
    target: ExactDecimal;
    cumulativeAssigned: ExactDecimal;
    cumulativeActivity: ExactDecimal;
    scheduledInPeriod: ExactDecimal;
    reserved: ExactDecimal;
    incomplete: boolean;
    unknown: boolean;
    available: ExactDecimal;
  }[] = [];
  const reservedByCcy = new Map<string, ExactDecimal>();
  const overspentSumByCcy = new Map<string, ExactDecimal>();
  const sweptSumByCcy = new Map<string, ExactDecimal>();

  sortedEnvelopes.forEach((env, idx) => {
    const { start: periodStart, end: periodEnd } = envelopePeriods[idx]!;
    const events = envEvents[idx]!;
    const targetDec = parseExactDecimalResult(env.target);
    const targetExact = targetDec.ok ? targetDec.value : ZERO_DECIMAL;

    let cumulativeAssigned = ZERO_DECIMAL;
    for (const a of events.allocs) cumulativeAssigned = addExact(cumulativeAssigned, a.amount);

    let cumulativeActivity = ZERO_DECIMAL;
    for (const a of events.activities) cumulativeActivity = addExact(cumulativeActivity, a.amount);

    let carryoverIn: ExactDecimal;
    let periodAssigned: ExactDecimal;
    let periodActivity: ExactDecimal;
    let sweptBack: ExactDecimal;
    let available: ExactDecimal;
    const periodActivityTxSet = new Set<EntityId>();

    if (env.cadence.kind === 'total') {
      let preAlloc = ZERO_DECIMAL;
      let curAlloc = ZERO_DECIMAL;
      for (const a of events.allocs) {
        if (periodStart !== null && a.date < periodStart) {
          preAlloc = addExact(preAlloc, a.amount);
        } else if (periodEnd === null || a.date <= periodEnd) {
          curAlloc = addExact(curAlloc, a.amount);
        }
      }
      let preAct = ZERO_DECIMAL;
      let curAct = ZERO_DECIMAL;
      for (const a of events.activities) {
        if (periodStart !== null && a.date < periodStart) {
          preAct = addExact(preAct, a.amount);
        } else if (periodEnd === null || a.date <= periodEnd) {
          curAct = addExact(curAct, a.amount);
          periodActivityTxSet.add(a.txId);
        }
      }
      carryoverIn = subExact(preAlloc, preAct);
      periodAssigned = curAlloc;
      periodActivity = curAct;
      sweptBack = ZERO_DECIMAL;
      available = subExact(cumulativeAssigned, cumulativeActivity);
    } else {
      const curBounds = periodicIndexAndBounds(env.cadence, asOfDate);
      if (curBounds) {
        const { k: curK, start: ps } = curBounds;
        if (env.rollover) {
          let preAlloc = ZERO_DECIMAL;
          let curAlloc = ZERO_DECIMAL;
          for (const a of events.allocs) {
            if (a.date < ps) preAlloc = addExact(preAlloc, a.amount);
            else curAlloc = addExact(curAlloc, a.amount);
          }
          let preAct = ZERO_DECIMAL;
          let curAct = ZERO_DECIMAL;
          for (const a of events.activities) {
            if (a.date < ps) {
              preAct = addExact(preAct, a.amount);
            } else {
              curAct = addExact(curAct, a.amount);
              periodActivityTxSet.add(a.txId);
            }
          }
          carryoverIn = subExact(preAlloc, preAct);
          periodAssigned = curAlloc;
          periodActivity = curAct;
          sweptBack = ZERO_DECIMAL;
          available = subExact(addExact(carryoverIn, periodAssigned), periodActivity);
        } else {
          const priorDeltas = new Map<number, ExactDecimal>();
          let curAlloc = ZERO_DECIMAL;
          let curAct = ZERO_DECIMAL;

          for (const a of events.allocs) {
            const b = periodicIndexAndBounds(env.cadence, a.date);
            if (b && b.k < curK) {
              priorDeltas.set(b.k, addExact(priorDeltas.get(b.k) ?? ZERO_DECIMAL, a.amount));
            } else {
              curAlloc = addExact(curAlloc, a.amount);
            }
          }
          for (const a of events.activities) {
            const b = periodicIndexAndBounds(env.cadence, a.date);
            if (b && b.k < curK) {
              priorDeltas.set(b.k, subExact(priorDeltas.get(b.k) ?? ZERO_DECIMAL, a.amount));
            } else {
              curAct = addExact(curAct, a.amount);
              periodActivityTxSet.add(a.txId);
            }
          }

          let carry = ZERO_DECIMAL;
          let swept = ZERO_DECIMAL;
          const sortedKs = [...priorDeltas.keys()].sort((a, b) => a - b);
          for (const k of sortedKs) {
            const delta = priorDeltas.get(k)!;
            const endBal = addExact(carry, delta);
            if (
              isPositiveExact(endBal) &&
              (!events.blocked ||
                k < (periodicIndexAndBounds(env.cadence, events.blocked)?.k ?? Infinity))
            ) {
              swept = addExact(swept, endBal);
              carry = ZERO_DECIMAL;
            } else {
              carry = endBal;
            }
          }

          carryoverIn = carry;
          periodAssigned = curAlloc;
          periodActivity = curAct;
          sweptBack = swept;
          available = subExact(addExact(carryoverIn, periodAssigned), periodActivity);
        }
      } else {
        carryoverIn = ZERO_DECIMAL;
        periodAssigned = cumulativeAssigned;
        periodActivity = cumulativeActivity;
        sweptBack = ZERO_DECIMAL;
        available = subExact(cumulativeAssigned, cumulativeActivity);
        for (const a of events.activities) periodActivityTxSet.add(a.txId);
      }
    }

    const fundedBasis = env.cadence.kind === 'total' ? cumulativeAssigned : periodAssigned;
    const rawShortfall = subExact(targetExact, fundedBasis);
    const underfunded = isPositiveExact(rawShortfall) ? rawShortfall : ZERO_DECIMAL;

    const showAssigned = subExact(cumulativeAssigned, sweptBack);
    const assigned = subExact(showAssigned, events.settled);
    const balance = subExact(assigned, events.direct);
    const reserved = isPositiveExact(balance) ? balance : ZERO_DECIMAL;
    const trueBalances: TrueBalance[] = [
      {
        currency: env.currency,
        assigned: formatExactDecimal(assigned),
        spent: formatExactDecimal(events.direct),
        available: formatExactDecimal(balance),
        overflow: '0',
      },
    ];
    for (const [currency, f] of [...events.foreign].sort(([a], [b]) => a.localeCompare(b))) {
      const net = subExact(f.assigned, f.spent);
      trueBalances.push({
        currency,
        assigned: formatExactDecimal(f.assigned),
        spent: formatExactDecimal(f.spent),
        available: formatExactDecimal(net),
        overflow: formatExactDecimal(negExact(net)),
      });
    }
    reservedByCcy.set(
      env.currency,
      addExact(reservedByCcy.get(env.currency) ?? ZERO_DECIMAL, reserved),
    );
    if (isNegativeExact(available)) {
      overspentSumByCcy.set(
        env.currency,
        addExact(overspentSumByCcy.get(env.currency) ?? ZERO_DECIMAL, negExact(available)),
      );
    }
    if (!isZeroExact(sweptBack)) {
      sweptSumByCcy.set(
        env.currency,
        addExact(sweptSumByCcy.get(env.currency) ?? ZERO_DECIMAL, sweptBack),
      );
    }

    if (env.project !== null) {
      evaluatedExactForProjects.push({
        reserved,
        incomplete: !!events.blocked,
        unknown: events.unknown,
        project: env.project,
        currency: env.currency,
        archived: env.archived,
        target: targetExact,
        cumulativeAssigned,
        cumulativeActivity,
        scheduledInPeriod: events.scheduledInPeriod,
        available,
      });
    }

    evaluatedEnvelopes.push({
      showAssigned: formatExactDecimal(showAssigned),
      reserved: formatExactDecimal(reserved),
      trueBalances,
      confirmedSpent: formatExactDecimal(cumulativeActivity),
      pendingCounts: events.counts,
      isComplete: !events.blocked,
      sweepable: Object.keys(events.counts).length ? '0' : formatExactDecimal(reserved),
      id: env.id,
      name: env.name,
      project: env.project,
      currency: env.currency,
      categories: [...env.categories],
      matchAllOutflows: env.matchAllOutflows,
      cadence:
        env.cadence.kind === 'total'
          ? {
              kind: 'total',
              ...(env.cadence.start ? { start: env.cadence.start } : {}),
              ...(env.cadence.end ? { end: env.cadence.end } : {}),
            }
          : { ...env.cadence },
      target: formatExactDecimal(targetExact),
      rollover: env.rollover,
      archived: env.archived,
      ...(env.archivedAt ? { archivedAt: env.archivedAt } : {}),
      periodStart,
      periodEnd,
      carryoverIn: formatExactDecimal(carryoverIn),
      periodAssigned: formatExactDecimal(periodAssigned),
      periodActivity: events.unknown ? null : formatExactDecimal(periodActivity),
      periodActivityTxIds: [...periodActivityTxSet].sort((a, b) => a - b),
      cumulativeAssigned: formatExactDecimal(cumulativeAssigned),
      cumulativeActivity: events.unknown ? null : formatExactDecimal(cumulativeActivity),
      sweptBack: formatExactDecimal(sweptBack),
      scheduledInPeriod: formatExactDecimal(events.scheduledInPeriod),
      available: events.unknown ? null : formatExactDecimal(available),
      underfunded: formatExactDecimal(underfunded),
    });
  });

  // 4. Assemble currency pools enforcing conservation identities
  const sortedUnbudgeted = [...unbudgetedMap.values()]
    .filter((u) => !isZeroExact(u.amount))
    .sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        (a.project ?? '').localeCompare(b.project ?? '') ||
        (a.project === null ? -1 : b.project === null ? 1 : 0) ||
        a.account.localeCompare(b.account),
    );

  const unbudgetedByCcy = new Map<
    string,
    { total: ExactDecimal; items: UnbudgetedOutflowItemDto[] }
  >();
  const unbudgetedByProjCcy = new Map<string, Map<string, ExactDecimal>>();

  for (const item of sortedUnbudgeted) {
    if (item.project !== null) {
      let ccyMap = unbudgetedByProjCcy.get(item.project);
      if (!ccyMap) {
        ccyMap = new Map();
        unbudgetedByProjCcy.set(item.project, ccyMap);
      }
      ccyMap.set(item.currency, addExact(ccyMap.get(item.currency) ?? ZERO_DECIMAL, item.amount));
    }
    let entry = unbudgetedByCcy.get(item.currency);
    if (!entry) {
      entry = { total: ZERO_DECIMAL, items: [] };
      unbudgetedByCcy.set(item.currency, entry);
    }
    entry.total = addExact(entry.total, item.amount);
    const sortedTxIds = [...item.txIds].sort((a, b) => a - b);
    entry.items.push({
      project: item.project,
      account: item.account,
      amount: formatExactDecimal(item.amount),
      txCount: sortedTxIds.length,
      txIds: sortedTxIds,
    });
  }

  const pools: CurrencyBudgetPoolDto[] = [...relevantCurrencies].sort().map((ccy) => {
    const cashPool = cashPoolByCcy.get(ccy) ?? ZERO_DECIMAL;
    const reservedTotal = reservedByCcy.get(ccy) ?? ZERO_DECIMAL;
    const readyToAssign = subExact(cashPool, reservedTotal);
    const overspentTotal = overspentSumByCcy.get(ccy) ?? ZERO_DECIMAL;
    const related = evaluatedEnvelopes.filter((e) => e.currency === ccy);
    const sweptBackTotal = sweptSumByCcy.get(ccy) ?? ZERO_DECIMAL;
    const unbudgeted = unbudgetedByCcy.get(ccy);

    return {
      currency: ccy,
      cashPool: formatExactDecimal(cashPool),
      reservedTotal: formatExactDecimal(reservedTotal),
      readyToAssign: formatExactDecimal(readyToAssign),
      overspentTotal: related.some((e) => e.available === null)
        ? null
        : formatExactDecimal(overspentTotal),
      isComplete: related.every((e) => e.isComplete),
      sweptBackTotal: formatExactDecimal(sweptBackTotal),
      unbudgetedOutflowTotal: formatExactDecimal(unbudgeted?.total ?? ZERO_DECIMAL),
      unbudgetedItems: unbudgeted?.items ?? [],
    };
  });

  // 5. Assemble Project budget summaries in O(C + E + U + P) time sorted by project name
  interface ProjectCurrencyAcc {
    reserved: ExactDecimal;
    incomplete: boolean;
    unknown: boolean;
    capTarget: ExactDecimal | null;
    envelopesTargetTotal: ExactDecimal;
    assignedTotal: ExactDecimal;
    activityTotal: ExactDecimal;
    scheduledTotal: ExactDecimal;
    availableTotal: ExactDecimal;
    unbudgetedOutflowTotal: ExactDecimal;
  }

  const accByProj = new Map<string, Map<string, ProjectCurrencyAcc>>();
  const ensureProjCcy = (projName: string, ccy: string): ProjectCurrencyAcc => {
    let ccyMap = accByProj.get(projName);
    if (!ccyMap) {
      ccyMap = new Map();
      accByProj.set(projName, ccyMap);
    }
    let acc = ccyMap.get(ccy);
    if (!acc) {
      acc = {
        reserved: ZERO_DECIMAL,
        incomplete: false,
        unknown: false,
        capTarget: null,
        envelopesTargetTotal: ZERO_DECIMAL,
        assignedTotal: ZERO_DECIMAL,
        activityTotal: ZERO_DECIMAL,
        scheduledTotal: ZERO_DECIMAL,
        availableTotal: ZERO_DECIMAL,
        unbudgetedOutflowTotal: ZERO_DECIMAL,
      };
      ccyMap.set(ccy, acc);
    }
    return acc;
  };

  for (const cap of caps) {
    const parsed = parseExactDecimalResult(cap.target);
    ensureProjCcy(cap.project, cap.currency).capTarget = parsed.ok ? parsed.value : null;
  }

  for (const evalEnv of evaluatedExactForProjects) {
    const acc = ensureProjCcy(evalEnv.project, evalEnv.currency);
    acc.reserved = addExact(acc.reserved, evalEnv.reserved);
    acc.incomplete ||= evalEnv.incomplete;
    acc.unknown ||= evalEnv.unknown;
    if (!evalEnv.archived) {
      acc.envelopesTargetTotal = addExact(acc.envelopesTargetTotal, evalEnv.target);
    }
    acc.assignedTotal = addExact(acc.assignedTotal, evalEnv.cumulativeAssigned);
    acc.activityTotal = addExact(acc.activityTotal, evalEnv.cumulativeActivity);
    acc.scheduledTotal = addExact(acc.scheduledTotal, evalEnv.scheduledInPeriod);
    acc.availableTotal = addExact(acc.availableTotal, evalEnv.available);
  }

  for (const [projName, ccyMap] of unbudgetedByProjCcy.entries()) {
    for (const [ccy, amt] of ccyMap.entries()) {
      const acc = ensureProjCcy(projName, ccy);
      acc.unbudgetedOutflowTotal = addExact(acc.unbudgetedOutflowTotal, amt);
    }
  }

  const sortedProjects = [...projects].sort((a, b) => a.name.localeCompare(b.name));
  const projectSummaries: ProjectBudgetSummaryDto[] = sortedProjects.map((proj) => {
    const ccyMap = accByProj.get(proj.name);
    const currencies: ProjectBudgetCurrencySummaryDto[] = ccyMap
      ? [...ccyMap.keys()].sort().map((ccy) => {
          const acc = ccyMap.get(ccy)!;
          return {
            currency: ccy,
            reservedTotal: formatExactDecimal(acc.reserved),
            isComplete: !acc.incomplete,
            capTarget: acc.capTarget ? formatExactDecimal(acc.capTarget) : null,
            envelopesTargetTotal: formatExactDecimal(acc.envelopesTargetTotal),
            assignedTotal: formatExactDecimal(acc.assignedTotal),
            activityTotal: acc.unknown ? null : formatExactDecimal(acc.activityTotal),
            scheduledTotal: formatExactDecimal(acc.scheduledTotal),
            availableTotal: acc.unknown ? null : formatExactDecimal(acc.availableTotal),
            unbudgetedOutflowTotal: formatExactDecimal(acc.unbudgetedOutflowTotal),
          };
        })
      : [];

    return {
      name: proj.name,
      status: proj.status,
      startDate: proj.startDate ?? null,
      endDate: proj.endDate ?? null,
      description: proj.description ?? null,
      currencies,
    };
  });

  return {
    items,
    pendingCounts: countPending(items),
    budgetStartDate,
    onBudgetAccounts,
    pools,
    projects: projectSummaries,
    envelopes: evaluatedEnvelopes,
  };
}

export function queryBudgetAllocationsInMemory(
  envelopes: readonly StoredBudgetEnvelope[],
  allocations: readonly StoredBudgetAllocation[],
  filter?: BudgetAllocationFilterDto | null,
): BudgetAllocationDto[] {
  const dateFrom = filter?.dateFrom?.trim() || null;
  const dateTo = filter?.dateTo?.trim() || null;
  if (dateFrom && !isValidPersistedIsoDate(dateFrom)) {
    throw new Error(`Invalid dateFrom "${dateFrom}"`);
  }
  if (dateTo && !isValidPersistedIsoDate(dateTo)) {
    throw new Error(`Invalid dateTo "${dateTo}"`);
  }
  const envelopeId = filter?.envelopeId ?? null;
  if (envelopeId !== null && (!Number.isSafeInteger(envelopeId) || envelopeId < 0)) {
    throw new Error(`Invalid envelopeId "${envelopeId}"`);
  }
  const projectFilter = filter?.project?.trim() || null;
  const generalOnly = Boolean(filter?.generalOnly) && projectFilter === null;
  const currencyFilter = filter?.currency?.trim().toUpperCase() || null;

  const envMap = new Map<EntityId, StoredBudgetEnvelope>(envelopes.map((e) => [e.id, e]));

  const matched = allocations.filter((alloc) => {
    if (dateFrom && alloc.date < dateFrom) return false;
    if (dateTo && alloc.date > dateTo) return false;
    if (currencyFilter && alloc.currency.toUpperCase() !== currencyFilter) return false;
    if (envelopeId !== null) {
      if (alloc.fromEnvelope !== envelopeId && alloc.toEnvelope !== envelopeId) return false;
    }
    if (projectFilter) {
      const fromProj =
        alloc.fromEnvelope !== null ? (envMap.get(alloc.fromEnvelope)?.project ?? null) : null;
      const toProj =
        alloc.toEnvelope !== null ? (envMap.get(alloc.toEnvelope)?.project ?? null) : null;
      if (fromProj !== projectFilter && toProj !== projectFilter) return false;
    } else if (generalOnly) {
      const fromGeneral =
        alloc.fromEnvelope !== null && envMap.get(alloc.fromEnvelope)?.project === null;
      const toGeneral = alloc.toEnvelope !== null && envMap.get(alloc.toEnvelope)?.project === null;
      if (!fromGeneral && !toGeneral) return false;
    }
    return true;
  });

  matched.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);

  return matched.map((alloc) => {
    const amt = parseExactDecimalResult(alloc.amount);
    return {
      id: alloc.id,
      date: alloc.date,
      currency: alloc.currency,
      fromEnvelope: alloc.fromEnvelope,
      fromEnvelopeName:
        alloc.fromEnvelope !== null ? (envMap.get(alloc.fromEnvelope)?.name ?? null) : null,
      toEnvelope: alloc.toEnvelope,
      toEnvelopeName:
        alloc.toEnvelope !== null ? (envMap.get(alloc.toEnvelope)?.name ?? null) : null,
      amount: amt.ok ? formatExactDecimal(amt.value) : alloc.amount,
      memo: alloc.memo ?? null,
    };
  });
}
