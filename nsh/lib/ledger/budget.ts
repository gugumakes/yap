import { t } from '../../i18n';
import type { BudgetCadence, IsoDate, ProjectDto } from '../../api/types';
import { daysBetweenIso, daysInMonth, isValidIsoDate } from '../date';

export const MAX_CADENCE_COUNTS = {
  days: 36_600,
  weeks: 5_200,
  months: 1_200,
  years: 100,
} as const;

export function isValidPersistedIsoDate(value: string): boolean {
  return isValidIsoDate(value) && value >= '0001-01-01';
}

export function addDaysIso(iso: IsoDate, deltaDays: number): IsoDate | null {
  if (!isValidPersistedIsoDate(iso) || !Number.isFinite(deltaDays)) return null;
  const dt = new Date(iso);
  dt.setUTCDate(dt.getUTCDate() + Math.trunc(deltaDays));
  const year = dt.getUTCFullYear();
  return year >= 1 && year <= 9999 ? dt.toISOString().slice(0, 10) : null;
}

// A draft cannot auto-fund before its anchor. Clamp month ends against the
// original day, so a February adjustment never shifts the March start.
export function fundingStart(
  { kind, anchor, count }: Exclude<BudgetCadence, { kind: 'total' }>,
  date: IsoDate,
): IsoDate {
  if (date <= anchor) return anchor;
  if (kind === 'days' || kind === 'weeks') {
    const step = kind === 'weeks' ? 7 * count : count;
    return addDaysIso(date, -(daysBetweenIso(anchor, date) % step))!;
  }
  const step = kind === 'years' ? 12 * count : count;
  const [ay, am, day] = anchor.split('-').map(Number);
  const [y, m, d] = date.split('-').map(Number);
  let elapsed = (y! - ay!) * 12 + m! - am!;
  if (d! < Math.min(day!, daysInMonth(y!, m!))) elapsed--;
  const month = am! - 1 + elapsed - (elapsed % step);
  const year = ay! + Math.floor(month / 12);
  const start = new Date(0);
  start.setUTCFullYear(year, month % 12, Math.min(day!, daysInMonth(year, (month % 12) + 1)));
  return start.toISOString().slice(0, 10);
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

export function formatCadenceLabel(cadence: BudgetCadence): string {
  switch (cadence.kind) {
    case 'total':
      return t('Total');
    case 'days':
      return cadence.count === 1 ? t('Daily') : t('Every {0}d', cadence.count);
    case 'weeks':
      return cadence.count === 1 ? t('Weekly') : t('Every {0}w', cadence.count);
    case 'months':
      return cadence.count === 1 ? t('Monthly') : t('Every {0}mo', cadence.count);
    case 'years':
      return cadence.count === 1 ? t('Yearly') : t('Every {0}yr', cadence.count);
  }
}
