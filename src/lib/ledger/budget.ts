import { t } from '../i18n/index.svelte';
import type { BudgetResolution, ResolutionItem, TrueBalance } from '../../api/types';
import { resolveItems, countPending } from './budgetSettlement';
import { parseExactDecimal } from '../decimal';
import type {
  AccountDto,
  AutoAllocateRule,
  AutoAllocation,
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
  compareExact,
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
  autoAllocateRules?: AutoAllocateRule[];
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

export function periodicStartForIndex(cadence: BudgetCadence, k: number): IsoDate | null {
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
      badge = t('Total');
      break;
    case 'days':
      badge = cadence.count === 1 ? t('Daily') : t('Every {0}d', cadence.count);
      break;
    case 'weeks':
      badge = cadence.count === 1 ? t('Weekly') : t('Every {0}w', cadence.count);
      break;
    case 'months':
      badge = cadence.count === 1 ? t('Monthly') : t('Every {0}mo', cadence.count);
      break;
    case 'years':
      badge = cadence.count === 1 ? t('Yearly') : t('Every {0}yr', cadence.count);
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
      windowLabel = t('{0} to {1}', periodStart.slice(5), periodEnd.slice(5));
    } else {
      windowLabel = t('{0} to {1}', periodStart, periodEnd);
    }
  } else if (periodStart) {
    windowLabel = t('From {0}', periodStart);
  } else if (periodEnd) {
    windowLabel = t('Until {0}', periodEnd);
  } else {
    windowLabel = t('All time');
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
    throw new Error(t('Budget startDate "{0}" must have year in 0001..=9999.', budgetStartDate));
  }

  for (const acc of accounts) {
    if (acc.onBudget && acc.rootType !== 'assets' && acc.rootType !== 'liabilities') {
      throw new Error(
        t(
          'Account "{0}" ({1}) cannot be marked on-budget; only Assets and Liabilities are allowed.',
          acc.name,
          acc.rootType,
        ),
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
        t(
          'Project "{0}" startDate "{1}" must have year in 0001..=9999.',
          proj.name,
          proj.startDate,
        ),
      );
    }
    if (proj.endDate && !isValidPersistedIsoDate(proj.endDate)) {
      throw new Error(
        t('Project "{0}" endDate "{1}" must have year in 0001..=9999.', proj.name, proj.endDate),
      );
    }
    if (proj.startDate && proj.endDate && proj.endDate < proj.startDate) {
      throw new Error(
        t(
          'Project "{0}" endDate ({1}) cannot precede startDate ({2}).',
          proj.name,
          proj.endDate,
          proj.startDate,
        ),
      );
    }
  }

  // 1. Validate project caps
  const seenCaps = new Set<string>();
  for (const cap of caps) {
    if (!cap.project || cap.project.trim() !== cap.project) {
      throw new Error(t('Project budget cap has invalid project name "{0}".', cap.project));
    }
    if (!projectByName.has(cap.project)) {
      throw new Error(t('Project budget cap references unregistered project "{0}".', cap.project));
    }
    if (!isValidCurrencyCode(cap.currency)) {
      throw new Error(t('Invalid budget currency code "{0}".', cap.currency));
    }
    const targetRes = parseExactDecimalResult(cap.target);
    if (!targetRes.ok) {
      throw new Error(t('Invalid project cap target "{0}": {1}', cap.target, targetRes.message));
    }
    if (isNegativeExact(targetRes.value)) {
      throw new Error(
        t('Project budget cap for "{0}" ({1}) must have target >= 0.', cap.project, cap.currency),
      );
    }
    const capKey = `${cap.project}\u0000${cap.currency}`;
    if (seenCaps.has(capKey)) {
      throw new Error(
        t(
          'Duplicate project budget cap for project "{0}" and currency "{1}".',
          cap.project,
          cap.currency,
        ),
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
      throw new Error(t('Budget envelope "{0}" must have a positive safe-integer id.', env.name));
    }
    if (envelopeCcyById.has(env.id)) {
      throw new Error(t('Duplicate budget envelope id {0}.', env.id));
    }
    if (!env.name || env.name.trim() !== env.name) {
      throw new Error(t('Budget envelope {0} name must be non-empty and trimmed.', env.id));
    }
    let attachedProject: ProjectDto | null = null;
    if (env.project !== null) {
      if (!env.project || env.project.trim() !== env.project) {
        throw new Error(
          t('Budget envelope "{0}" has an empty or untrimmed project name.', env.name),
        );
      }
      const found = projectByName.get(env.project);
      if (!found) {
        throw new Error(
          t('Budget envelope "{0}" references unregistered project "{1}".', env.name, env.project),
        );
      }
      attachedProject = found;
    }
    if (!isValidCurrencyCode(env.currency)) {
      throw new Error(t('Invalid budget currency code "{0}".', env.currency));
    }

    envelopeCcyById.set(env.id, env.currency);
    const scopeKey = `${env.project ?? ''}\u0000${env.currency}`;
    const nameKey = `${scopeKey}\u0000${env.name}`;
    if (seenNamesInScope.has(nameKey)) {
      throw new Error(
        t(
          'Duplicate budget envelope name "{0}" within scope ({1}, {2}).',
          env.name,
          env.project ?? t('General'),
          env.currency,
        ),
      );
    }
    seenNamesInScope.add(nameKey);

    const targetRes = parseExactDecimalResult(env.target);
    if (!targetRes.ok) {
      throw new Error(t('Budget envelope "{0}" invalid target: {1}', env.name, targetRes.message));
    }
    if (isNegativeExact(targetRes.value)) {
      throw new Error(t('Budget envelope "{0}" target must be >= 0.', env.name));
    }

    let previousFrom: IsoDate | undefined;
    for (const rule of env.autoAllocateRules ?? []) {
      if (env.cadence.kind === 'total') {
        throw new Error(t('Autoallocate requires a periodic envelope.'));
      }
      if (!isValidPersistedIsoDate(rule.from) || (previousFrom && rule.from <= previousFrom)) {
        throw new Error(t('Autoallocate rule dates must be valid and strictly increasing.'));
      }
      previousFrom = rule.from;
      if (rule.target !== null) {
        const target = parseExactDecimal(rule.target);
        if (!target || isNegativeExact(target)) {
          throw new Error(t('Autoallocate target must be a nonnegative decimal.'));
        }
      }
    }

    if (env.cadence.kind === 'total') {
      if (env.cadence.start && !isValidPersistedIsoDate(env.cadence.start)) {
        throw new Error(t('Budget envelope "{0}" has invalid Total start date.', env.name));
      }
      if (env.cadence.end && !isValidPersistedIsoDate(env.cadence.end)) {
        throw new Error(t('Budget envelope "{0}" has invalid Total end date.', env.name));
      }
      const { start: effStart, end: effEnd } = resolveTotalCadenceBounds(
        env.cadence.start,
        env.cadence.end,
        attachedProject,
      );
      if (effStart && effEnd && effStart > effEnd) {
        throw new Error(
          t(
            'Budget envelope "{0}" effective Total cadence start ({1}) must not be after end ({2}).',
            env.name,
            effStart,
            effEnd,
          ),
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
          t(
            'Budget envelope "{0}" {1} cadence count must be in 1..={2}.',
            env.name,
            env.cadence.kind,
            maxCount,
          ),
        );
      }
      if (!isValidPersistedIsoDate(env.cadence.anchor)) {
        throw new Error(t('Budget envelope "{0}" has invalid cadence anchor date.', env.name));
      }
    }

    if (!env.archived && env.archivedAt !== undefined && env.archivedAt !== null) {
      throw new Error(
        t('Budget envelope "{0}" cannot have archivedAt set when archived=false.', env.name),
      );
    }
    if (env.archivedAt !== undefined && env.archivedAt !== null) {
      if (!isValidPersistedIsoDate(env.archivedAt)) {
        throw new Error(t('Budget envelope "{0}" has invalid archivedAt date.', env.name));
      }
    }

    if (env.matchAllOutflows && env.categories.length > 0) {
      throw new Error(
        t('Budget envelope "{0}" with matchAllOutflows=true must have empty categories.', env.name),
      );
    }

    const seenOwnCats = new Set<string>();
    for (const cat of env.categories) {
      if (!cat || cat.trim() !== cat || cat.split(':').some((seg) => !seg.trim())) {
        throw new Error(
          t('Budget envelope "{0}" has invalid category prefix "{1}".', env.name, cat),
        );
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
          t(
            'Budget envelope "{0}" category "{1}" must target Expenses, off-budget Assets, or off-budget Liabilities.',
            env.name,
            cat,
          ),
        );
      }
      if (onBudgetNames.has(cat)) {
        throw new Error(
          t(
            'Budget envelope "{0}" category "{1}" cannot point to an on-budget account.',
            env.name,
            cat,
          ),
        );
      }
      if (seenOwnCats.has(cat)) {
        throw new Error(
          t('Budget envelope "{0}" lists duplicate category prefix "{1}".', env.name, cat),
        );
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
            t(
              'Duplicate active category prefix "{0}" in scope ({1}, {2}).',
              cat,
              env.project ?? t('General'),
              env.currency,
            ),
          );
        }
        scopeSet.add(cat);
      }
    }

    if (!env.archived && env.matchAllOutflows) {
      if (activeCatchAllInScope.has(scopeKey)) {
        throw new Error(
          t(
            'At most one active envelope may set matchAllOutflows=true in scope ({0}, {1}).',
            env.project ?? t('General'),
            env.currency,
          ),
        );
      }
      activeCatchAllInScope.add(scopeKey);
    }
  }

  // 3. Validate allocations
  const seenAllocIds = new Set<EntityId>();
  for (const alloc of allocations) {
    if (!Number.isSafeInteger(alloc.id) || alloc.id <= 0) {
      throw new Error(
        t('Budget allocation on {0} must have a positive safe-integer id.', alloc.date),
      );
    }
    if (seenAllocIds.has(alloc.id)) {
      throw new Error(t('Duplicate budget allocation id {0}.', alloc.id));
    }
    seenAllocIds.add(alloc.id);

    if (!isValidPersistedIsoDate(alloc.date)) {
      throw new Error(t('Invalid budget allocation date "{0}".', alloc.date));
    }
    if (!isValidCurrencyCode(alloc.currency)) {
      throw new Error(t('Invalid budget allocation currency "{0}".', alloc.currency));
    }
    const amtRes = parseExactDecimalResult(alloc.amount);
    if (!amtRes.ok || !isPositiveExact(amtRes.value)) {
      throw new Error(t('Budget allocation {0} amount must be strictly positive.', alloc.id));
    }
    if (alloc.fromEnvelope === null && alloc.toEnvelope === null) {
      throw new Error(
        t('Budget allocation {0} cannot have both fromEnvelope and toEnvelope as null.', alloc.id),
      );
    }
    if (
      alloc.fromEnvelope !== null &&
      alloc.toEnvelope !== null &&
      alloc.fromEnvelope === alloc.toEnvelope
    ) {
      throw new Error(
        t(
          'Budget allocation {0} cannot transfer from envelope {1} to itself.',
          alloc.id,
          alloc.fromEnvelope,
        ),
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
            t(
              'Budget allocation {0} {1} references unknown envelope id {2}.',
              alloc.id,
              role,
              envId,
            ),
          );
        }
        if (envCcy !== alloc.currency) {
          throw new Error(
            t(
              'Budget allocation {0} currency "{1}" does not match {2} {3} currency "{4}".',
              alloc.id,
              alloc.currency,
              role,
              envId,
              envCcy,
            ),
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

interface DatedAmount {
  date: IsoDate;
  amount: ExactDecimal;
}

interface EnvelopeEvents {
  allocs: DatedAmount[];
  activities: (DatedAmount & { txId: EntityId; reducesReserve: boolean })[];
  autoAllocations: AutoAllocation[];
  autoAllocationShortfall: ExactDecimal;
}

interface FundingDay {
  cash: ExactDecimal;
  spending: { idx: number; amount: ExactDecimal; reducesReserve: boolean }[];
  manual: { idx: number; amount: ExactDecimal }[];
}

interface Opening {
  idx: number;
  date: IsoDate;
  through: IsoDate;
  target: ExactDecimal;
}

function positive(amount: ExactDecimal) {
  return isPositiveExact(amount) ? amount : ZERO_DECIMAL;
}

// The first period can be clipped by the budget or project start. A rule change
// inside any other period waits until the next actual opening.
function openingOnOrAfter(cadence: BudgetCadence, from: IsoDate): IsoDate | null {
  const bounds = periodicIndexAndBounds(cadence, from);
  if (!bounds) return null;
  return bounds.start === from ? from : periodicStartForIndex(cadence, bounds.k + 1);
}

function replayAutoAllocations(
  asOf: IsoDate,
  budgetStart: IsoDate | null,
  envelopes: readonly StoredBudgetEnvelope[],
  periods: readonly { start: IsoDate | null }[],
  projects: Map<string, ProjectDto>,
  events: EnvelopeEvents[],
  cashEvents: Map<string, DatedAmount[]>,
) {
  const balances = envelopes.map(() => ({ carry: ZERO_DECIMAL, actual: ZERO_DECIMAL }));
  const indices = new Map<string, number[]>();
  envelopes.forEach((env, idx) => {
    if (!cashEvents.has(env.currency)) return;
    const group = indices.get(env.currency) ?? [];
    group.push(idx);
    indices.set(env.currency, group);
  });

  for (const [currency, group] of indices) {
    const days = new Map<IsoDate, FundingDay>();
    const day = (date: IsoDate): FundingDay => {
      let row = days.get(date);
      if (!row) {
        row = { cash: ZERO_DECIMAL, spending: [], manual: [] };
        days.set(date, row);
      }
      return row;
    };

    // One pending opening per enabled rule interval. No daily calendar or
    // per-opening ledger scan, even when the query extends far into the future.
    const pending: Opening[] = [];
    for (const idx of group) {
      const { cadence, project, archived, archivedAt, autoAllocateRules: rules } = envelopes[idx]!;
      const ev = events[idx]!;
      for (const { date, amount } of ev.allocs) day(date).manual.push({ idx, amount });
      for (const { date, amount, reducesReserve } of ev.activities)
        day(date).spending.push({ idx, amount, reducesReserve });
      if (!rules?.length || cadence.kind === 'total' || (archived && !archivedAt)) continue;
      const proj = project ? projects.get(project) : null;
      const first = [cadence.anchor, budgetStart ?? '', proj?.startDate ?? ''].sort().at(-1)!;
      const last = [asOf, archivedAt ?? asOf, proj?.endDate ?? asOf].sort()[0]!;
      for (const [i, rule] of rules.entries()) {
        if (rule.target === null) continue;
        const target = parseExactDecimal(rule.target)!;
        if (!isPositiveExact(target)) continue;
        const date = rule.from <= first ? first : openingOnOrAfter(cadence, rule.from);
        const until = rules[i + 1]?.from;
        const through = until && until <= last ? addDaysIso(until, -1)! : last;
        if (date && date <= through) pending.push({ idx, date, through, target });
      }
    }
    if (!pending.length) continue;
    for (const { date, amount } of cashEvents.get(currency)!) {
      const row = day(date);
      row.cash = addExact(row.cash, amount);
    }
    const dates = [...days.keys()].sort().reverse();
    let cash = ZERO_DECIMAL;
    let reserved = ZERO_DECIMAL;
    function changeActual(idx: number, amount: ExactDecimal) {
      const balance = balances[idx]!;
      const previous = positive(balance.actual);
      balance.actual = addExact(balance.actual, amount);
      reserved = addExact(subExact(reserved, previous), positive(balance.actual));
    }
    // The envelopes are indexed in ascending ID order. Pop the earliest day
    // and smallest ID first, independently of the storage or display order.
    const byPriority = (a: Opening, b: Opening) => b.date.localeCompare(a.date) || b.idx - a.idx;
    pending.sort(byPriority);
    while (pending.length || dates.length) {
      const next = pending.at(-1)?.date;
      const date = !next || (dates.length && dates.at(-1)! <= next) ? dates.pop()! : next;
      const opened: Opening[] = [];
      while (pending.at(-1)?.date === date) opened.push(pending.pop()!);
      // Snapshot requests against yesterday's carry before applying today's spending.
      const requests = opened.map(({ idx, target }) =>
        positive(subExact(target, positive(balances[idx]!.carry))),
      );
      const row = days.get(date);
      if (row) {
        cash = addExact(cash, row.cash);
        for (const { idx, amount, reducesReserve } of row.spending) {
          balances[idx]!.carry = subExact(balances[idx]!.carry, amount);
          if (reducesReserve) changeActual(idx, negExact(amount));
        }
      }

      // Charge the entire grant to today's shared pool even when it covers debt.
      let pool = opened.length ? positive(subExact(cash, reserved)) : ZERO_DECIMAL;
      for (const [i, { idx }] of opened.entries()) {
        const ev = events[idx]!;
        const balance = balances[idx]!;
        const request = requests[i]!;
        const grant = compareExact(request, pool) <= 0 ? request : pool;
        if (date >= periods[idx]!.start!)
          ev.autoAllocationShortfall = positive(subExact(request, grant));
        if (!isPositiveExact(grant)) continue;
        pool = subExact(pool, grant);
        changeActual(idx, grant);
        balance.carry = addExact(balance.carry, grant);
        ev.allocs.push({ date, amount: grant });
        ev.autoAllocations.push({ date, amount: formatExactDecimal(grant) });
      }

      if (row) {
        for (const { idx, amount } of row.manual) {
          changeActual(idx, amount);
          balances[idx]!.carry = addExact(balances[idx]!.carry, amount);
          const ev = events[idx]!;
          if (isPositiveExact(amount) && isPositiveExact(ev.autoAllocationShortfall))
            ev.autoAllocationShortfall = positive(subExact(ev.autoAllocationShortfall, amount));
        }
      }

      for (const opening of opened) {
        const { idx, through, target } = opening;
        if (date >= through) continue;
        let from = addDaysIso(date, 1)!;
        // Without new ledger activity, grants can only reduce the pool and
        // increase carry. Skip idle cycles, retaining the current gap check.
        if (compareExact(cash, reserved) <= 0 || compareExact(balances[idx]!.carry, target) >= 0) {
          const resume = dates.at(-1) ?? asOf;
          const current = periods[idx]!.start!;
          from = current > date && current < resume ? current : resume;
        }
        if (from > through) continue;
        const following = openingOnOrAfter(envelopes[idx]!.cadence, from);
        if (following && following <= through) pending.push({ ...opening, date: following });
      }
      if (opened.length) pending.sort(byPriority);
    }
  }
}

export function evaluateBudgetsInMemory(params: {
  records: BudgetResolution[];
  hashes: Map<number, string>;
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
  fundingGaps: Map<string, ExactDecimal>;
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
  const cashEvents = new Map<string, DatedAmount[]>();
  for (const env of sortedEnvelopes) {
    if (env.autoAllocateRules?.length) cashEvents.set(env.currency, []);
  }
  const perAccountBalances = new Map<string, Map<string, ExactDecimal>>();
  for (const tx of sortedTxs) {
    if (tx.date > asOfDate) continue;
    for (const p of tx.postings) {
      if (!onBudgetSet.has(p.account)) continue;
      const parsed = parsePostingAmount(p.amount);
      if (!parsed || isZeroExact(parsed.sum)) continue;
      cashEvents.get(p.currency)?.push({ date: tx.date, amount: parsed.sum });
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
    allocs: [] as DatedAmount[],
    activities: [] as EnvelopeEvents['activities'],
    autoAllocations: [] as AutoAllocation[],
    autoAllocationShortfall: ZERO_DECIMAL,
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
    params.records,
    params.hashes,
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
            envEvents[envIdxById.get(id)!]!.activities.push({
              date,
              amount,
              txId,
              reducesReserve: false,
            });
        }
        continue;
      }
      if (idx === undefined) continue;
      const ev = envEvents[idx]!;
      if (status === 'needsValue') pending(p.envelopeId!, status, !p.targetAmount);
      const src = status === 'refund' ? originals.get(p.originalPartId!)!.part : p;
      const signed = status === 'refund' ? negExact(amount) : amount;
      ev.activities.push({
        date,
        amount: signed,
        txId,
        reducesReserve: src.paidCurrency === src.targetCurrency || src.settled,
      });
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

  if (cashEvents.size)
    replayAutoAllocations(
      asOfDate,
      budgetStartDate,
      sortedEnvelopes,
      envelopePeriods,
      projectByName,
      envEvents,
      cashEvents,
    );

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
  const fundingGaps = new Map<string, ExactDecimal>();
  const reservedByCcy = new Map<string, ExactDecimal>();

  sortedEnvelopes.forEach((env, idx) => {
    const { start: periodStart, end: periodEnd } = envelopePeriods[idx]!;
    const events = envEvents[idx]!;
    const targetDec = parseExactDecimalResult(env.target);
    const targetExact = targetDec.ok ? targetDec.value : ZERO_DECIMAL;

    let cumulativeAssigned = ZERO_DECIMAL;
    let cumulativeActivity = ZERO_DECIMAL;

    const periodActivityTxSet = new Set<EntityId>();
    let preAlloc = ZERO_DECIMAL;
    let curAlloc = ZERO_DECIMAL;
    for (const a of events.allocs) {
      cumulativeAssigned = addExact(cumulativeAssigned, a.amount);
      if (periodStart && a.date < periodStart) preAlloc = addExact(preAlloc, a.amount);
      else if (!periodEnd || a.date <= periodEnd) curAlloc = addExact(curAlloc, a.amount);
    }
    let preAct = ZERO_DECIMAL;
    let curAct = ZERO_DECIMAL;
    for (const a of events.activities) {
      cumulativeActivity = addExact(cumulativeActivity, a.amount);
      if (periodStart && a.date < periodStart) preAct = addExact(preAct, a.amount);
      else if (!periodEnd || a.date <= periodEnd) {
        curAct = addExact(curAct, a.amount);
        periodActivityTxSet.add(a.txId);
      }
    }

    // Only the net opening balance crosses a period boundary.
    const carryoverIn = subExact(preAlloc, preAct);
    const periodic = env.cadence.kind !== 'total';
    const periodAssigned =
      periodic && !isNegativeExact(carryoverIn) ? addExact(curAlloc, carryoverIn) : curAlloc;
    const periodActivity =
      periodic && isNegativeExact(carryoverIn) ? subExact(curAct, carryoverIn) : curAct;
    const funded = periodic ? periodAssigned : cumulativeAssigned;
    const spent = periodic ? periodActivity : cumulativeActivity;
    const limit =
      periodic && isPositiveExact(targetExact) && compareExact(targetExact, funded) < 0
        ? targetExact
        : funded;
    const remaining = subExact(limit, spent);
    const available = isNegativeExact(remaining) ? ZERO_DECIMAL : remaining;
    const shortfall = subExact(compareExact(targetExact, spent) > 0 ? targetExact : spent, funded);
    const underfunded = isPositiveExact(shortfall) ? shortfall : ZERO_DECIMAL;

    // Project closure checks the actual funding gap, even with a partial spending subtotal.
    if (compareExact(cumulativeActivity, cumulativeAssigned) > 0) {
      const gap = subExact(cumulativeActivity, cumulativeAssigned);
      fundingGaps.set(env.currency, addExact(fundingGaps.get(env.currency) ?? ZERO_DECIMAL, gap));
    }
    const isComplete = Object.keys(events.counts).length === 0;

    // Cash reservations reflect actual funds even when the spending limit is lower.
    const showAssigned = cumulativeAssigned;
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
    if (env.project !== null) {
      evaluatedExactForProjects.push({
        reserved,
        incomplete: !isComplete,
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
      confirmedSpent: formatExactDecimal(periodActivity),
      pendingCounts: events.counts,
      isComplete,
      sweepable: isComplete ? formatExactDecimal(reserved) : '0',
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
      autoAllocateRules: (env.autoAllocateRules ?? []).map((r) => ({ ...r })),
      autoAllocations: events.autoAllocations,
      autoAllocationShortfall: formatExactDecimal(events.autoAllocationShortfall),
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
    const related = evaluatedEnvelopes.filter((e) => e.currency === ccy);
    const unbudgeted = unbudgetedByCcy.get(ccy);

    return {
      currency: ccy,
      cashPool: formatExactDecimal(cashPool),
      reservedTotal: formatExactDecimal(reservedTotal),
      readyToAssign: formatExactDecimal(readyToAssign),
      isComplete: related.every((e) => e.isComplete),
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
    fundingGaps,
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
    throw new Error(t('Invalid dateFrom "{0}"', dateFrom));
  }
  if (dateTo && !isValidPersistedIsoDate(dateTo)) {
    throw new Error(t('Invalid dateTo "{0}"', dateTo));
  }
  const envelopeId = filter?.envelopeId ?? null;
  if (envelopeId !== null && (!Number.isSafeInteger(envelopeId) || envelopeId < 0)) {
    throw new Error(t('Invalid envelopeId "{0}"', envelopeId));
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
