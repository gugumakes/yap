import { t } from '../../i18n';
import type { BudgetCadence, IsoDate, ProjectDto } from '../../api/types';
import { daysBetweenIso, daysInMonth, formatShortMonth } from '../date';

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
