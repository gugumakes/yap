import type {
  BudgetCadence,
  ProjectBudgetCapDto,
  UpsertBudgetEnvelopeInput,
  UpsertProjectWithCapsInputDto,
} from '../api/types';
import { formatExactDecimal, isValidCurrencyCode, parseExactDecimal } from '../lib/decimal';
import {
  isValidPersistedIsoDate,
  MAX_CADENCE_COUNTS,
  periodicIndexAndBounds,
  resolveTotalCadenceBounds,
} from '../lib/ledger/budget';
import { t } from '../store';
import type { OpenBudgetDialog, Envelope, Project, Snapshot } from './session';

export type EnvelopeDialog = Extract<OpenBudgetDialog, { kind: 'envelope' }>;
export type AllocationDialog = Extract<OpenBudgetDialog, { kind: 'allocation' }>;
type Mode = 'categories' | 'catch-all' | 'savings';
export interface EnvelopeDraft {
  name: string;
  currency: string;
  project: string;
  categories: string[];
  category: string;
  mode: Mode;
  kind: BudgetCadence['kind'];
  count: string;
  anchor: string;
  start: string;
  end: string;
  target: string;
  automatic: boolean | null;
}

export function envelopeDraft(
  dialog: EnvelopeDialog,
  code: string,
  scope: string | null,
  asOf: string,
): EnvelopeDraft {
  const { initial: env, preset } = dialog;
  const cadence = env?.cadence;
  const project = env ? env.project : scope;
  return {
    name: env?.name ?? preset?.name ?? '',
    currency: env?.currency ?? preset?.currency ?? code,
    project: project ?? '',
    categories: [...(env?.categories ?? preset?.categories ?? [])],
    category: '',
    mode:
      env?.matchAllOutflows || preset?.matchAllOutflows
        ? 'catch-all'
        : env && !env.categories.length
          ? 'savings'
          : 'categories',
    kind: cadence?.kind ?? (project ? 'total' : 'months'),
    count: cadence && cadence.kind !== 'total' ? String(cadence.count) : '1',
    anchor: cadence && cadence.kind !== 'total' ? cadence.anchor : asOf.slice(0, 7) + '-01',
    start: cadence?.kind === 'total' ? (cadence.start ?? '') : '',
    end: cadence?.kind === 'total' ? (cadence.end ?? '') : '',
    target: env?.target ?? '',
    automatic: null,
  };
}

function periodic(d: EnvelopeDraft) {
  if (d.kind === 'total') return null;
  const count = Number(d.count);
  if (!/^\d+$/.test(d.count.trim()) || count < 1 || count > MAX_CADENCE_COUNTS[d.kind]) return null;
  if (!isValidPersistedIsoDate(d.anchor.trim())) return null;
  return { kind: d.kind, count, anchor: d.anchor.trim() };
}

export function funding(d: EnvelopeDraft, overview: Snapshot, env?: Envelope) {
  const schedule = periodic(d);
  if (!schedule) return null;
  const project = overview.projects.find((p) => p.name === d.project);
  const start = periodicIndexAndBounds(schedule, overview.asOfDate)?.start;
  const from = [
    start ?? '',
    schedule.anchor,
    overview.budgetStartDate ?? '',
    project?.startDate ?? '',
  ]
    .sort()
    .at(-1)!;
  const prior = env?.autoAllocateRules?.filter((r) => r.from <= from).at(-1);
  const active = prior?.target != null;
  return { from, active, enabled: d.automatic ?? active };
}

function cadenceFor(d: EnvelopeDraft, project?: Project): BudgetCadence {
  if (d.kind === 'total') {
    const start = d.start.trim() || null;
    const end = d.end.trim() || null;
    if (start && !isValidPersistedIsoDate(start))
      throw Error(t('Total start date must be a valid YYYY-MM-DD date.'));
    if (end && !isValidPersistedIsoDate(end))
      throw Error(t('Total end date must be a valid YYYY-MM-DD date.'));
    const bounds = resolveTotalCadenceBounds(start, end, project ?? null);
    if (bounds.start && bounds.end && bounds.start > bounds.end) {
      throw Error(
        t(
          'Effective Total window start ({0}) must not be after end ({1}).',
          bounds.start,
          bounds.end,
        ),
      );
    }
    return { kind: 'total', start, end };
  }
  if (!isValidPersistedIsoDate(d.anchor.trim()))
    throw Error(t('Cadence anchor date must be a valid YYYY-MM-DD date.'));
  const schedule = periodic(d);
  if (!schedule) {
    throw Error(
      t(
        'Cadence interval count for {0} must be an integer between 1 and {1}.',
        t(d.kind),
        MAX_CADENCE_COUNTS[d.kind],
      ),
    );
  }
  return schedule;
}

export function envelopeInput(
  d: EnvelopeDraft,
  snapshot: Snapshot,
  env?: Envelope,
): UpsertBudgetEnvelopeInput {
  if (!d.name.trim()) throw Error(t('Envelope name is required.'));
  const currency = d.currency.trim().toUpperCase();
  if (!isValidCurrencyCode(currency))
    throw Error(t('Currency must use uppercase ASCII letters (e.g. CNY, USD).'));
  const project = snapshot.projects.find((p) => p.name === d.project);
  if (d.project && !project) throw Error(t('Project no longer exists.'));
  const parsed = parseExactDecimal(d.target.trim() || '0');
  if (!parsed || parsed.mantissa < 0n)
    throw Error(t('Target must be a non-negative exact decimal.'));
  const target = formatExactDecimal(parsed);
  const categories =
    d.mode === 'categories'
      ? [...new Set([...d.categories, d.category.trim()].filter(Boolean))]
      : [];
  if (d.mode === 'categories' && !categories.length) {
    throw Error(
      t(
        'Add at least one account/category prefix, or switch mode to Pure Savings or All Outflows.',
      ),
    );
  }
  for (const name of categories) {
    if (snapshot.onBudgetAccounts.includes(name))
      throw Error(
        t('"{0}" is an on-budget cash/card account and cannot be a budget category.', name),
      );
    if (!/^(Expenses|Assets|Liabilities)(:|$)/.test(name))
      throw Error(t('Category "{0}" must start with Expenses, Assets, or Liabilities.', name));
  }
  const cadence = cadenceFor(d, project);
  const grant = funding(d, snapshot, env);
  let rules = grant ? (env?.autoAllocateRules ?? []) : [];
  // Replace only this period's version. An edit must retain prior and scheduled grants.
  if (grant && (grant.enabled !== grant.active || (grant.enabled && target !== env?.target))) {
    rules = [
      ...rules.filter((r) => r.from !== grant.from),
      { from: grant.from, target: grant.enabled ? target : null },
    ].sort((a, b) => a.from.localeCompare(b.from));
  }
  return {
    id: env?.id ?? null,
    name: d.name.trim(),
    project: project?.name ?? null,
    currency,
    categories,
    matchAllOutflows: d.mode === 'catch-all',
    cadence,
    target,
    autoAllocateRules: rules,
    archived: env?.archived ?? false,
    archivedAt: env?.archived ? (env.archivedAt ?? snapshot.asOfDate) : null,
  };
}

export function checkProjectDates(
  name: string,
  startDate: string | null,
  endDate: string | null,
  snapshot: Snapshot,
) {
  if (startDate && !isValidPersistedIsoDate(startDate))
    throw Error(t('Start date must be a valid YYYY-MM-DD date.'));
  if (endDate && !isValidPersistedIsoDate(endDate))
    throw Error(t('End date must be a valid YYYY-MM-DD date.'));
  if (startDate && endDate && endDate < startDate)
    throw Error(t('End date cannot precede start date.'));
  for (const env of snapshot.envelopes) {
    if (env.project !== name || env.cadence.kind !== 'total') continue;
    const { start, end } = resolveTotalCadenceBounds(env.cadence.start, env.cadence.end, {
      startDate,
      endDate,
    });
    if (start && end && start > end) {
      throw Error(
        t(
          'Project dates conflict with envelope "{0}": effective Total window start ({1}) would be after end ({2}).',
          env.name,
          start,
          end,
        ),
      );
    }
  }
}

type Cap = Omit<ProjectBudgetCapDto, 'project'>;
export function projectInput(
  project: UpsertProjectWithCapsInputDto['project'],
  caps: Cap[],
  original: Cap[] | null,
  snapshot: Snapshot,
  catalog: readonly { name: string }[],
): UpsertProjectWithCapsInputDto {
  const name = project.name.trim();
  if (!name) throw Error(t('Project name is required.'));
  if (
    !original &&
    [...snapshot.projects, ...catalog].some(
      (p) => p.name.trim().toLowerCase() === name.toLowerCase(),
    )
  ) {
    throw Error(t('A project named "{0}" already exists.', name));
  }
  checkProjectDates(name, project.startDate ?? null, project.endDate ?? null, snapshot);
  const changes = new Map<string, string>();
  for (const row of caps) {
    const code = row.currency.trim().toUpperCase();
    if (!code && !row.target.trim()) continue;
    if (!isValidCurrencyCode(code))
      throw Error(
        t('Invalid cap currency "{0}". Use uppercase ASCII letters (e.g. CNY, USD).', code),
      );
    if (changes.has(code)) throw Error(t('Duplicate budget cap currency "{0}".', code));
    const target = parseExactDecimal(row.target.trim());
    if (!target || target.mantissa < 0n)
      throw Error(t('Budget cap target for {0} must be a non-negative exact decimal.', code));
    changes.set(code, formatExactDecimal(target));
  }

  // Merge against the form's source snapshot. The caller submits that same
  // snapshotVersion so another writer's changes require a fresh review.
  const merged = new Map<string, string>();
  if (original) {
    for (const cap of snapshot.projectCaps)
      if (cap.project === name) merged.set(cap.currency, cap.target);
    for (const cap of original) {
      if (!changes.has(cap.currency)) merged.delete(cap.currency);
      else if (changes.get(cap.currency) === formatExactDecimal(parseExactDecimal(cap.target)!))
        changes.delete(cap.currency);
    }
  }
  for (const [code, target] of changes) merged.set(code, target);
  return {
    project: { ...project, name },
    caps: [...merged].map(([currency, target]) => ({ project: name, currency, target })),
  };
}
