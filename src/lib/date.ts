import type { IsoDate } from '../api/types';

export function todayIso(): IsoDate {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function currentMonthIso(asOf?: IsoDate): string {
  return (asOf ?? todayIso()).slice(0, 7);
}

export function daysInMonth(year: number, month: number): number {
  const dt = new Date(0);
  dt.setUTCFullYear(year, month, 0);
  return dt.getUTCDate();
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(0);
  dt.setUTCFullYear(y!, m! - 1, d!);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

function formatUtcDate(dt: Date): IsoDate {
  const ny = String(dt.getUTCFullYear()).padStart(4, '0');
  const nm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ny}-${nm}-${nd}`;
}

export function nudgeIsoDate(iso: IsoDate, deltaDays: number): IsoDate {
  const base = isValidIsoDate(iso) ? iso : todayIso();
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(0);
  dt.setUTCFullYear(y!, m! - 1, d! + deltaDays);
  if (dt.getUTCFullYear() < 1000) return '1000-01-01';
  if (dt.getUTCFullYear() > 9999) return '9999-12-31';
  return formatUtcDate(dt);
}

export function nudgeIsoDateMonths(iso: IsoDate, deltaMonths: number): IsoDate {
  const base = isValidIsoDate(iso) ? iso : todayIso();
  const [y, m, d] = base.split('-').map(Number);
  const totalMonths = y! * 12 + (m! - 1) + deltaMonths;
  let targetYear = Math.floor(totalMonths / 12);
  let targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
  if (targetYear < 1000) {
    targetYear = 1000;
    targetMonth = 1;
  } else if (targetYear > 9999) {
    targetYear = 9999;
    targetMonth = 12;
  }
  const targetDay = Math.min(d!, daysInMonth(targetYear, targetMonth));
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function formatIsoWeekday(iso: IsoDate): string {
  if (!isValidIsoDate(iso)) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(0);
  dt.setUTCFullYear(y!, m! - 1, d!);
  return WEEKDAYS_SHORT[dt.getUTCDay()] ?? '';
}

export function daysBetweenIso(earlier: IsoDate, later: IsoDate): number {
  const [y1, m1, d1] = earlier.split('-').map(Number);
  const [y2, m2, d2] = later.split('-').map(Number);
  const dt1 = new Date(0);
  dt1.setUTCFullYear(y1!, m1! - 1, d1!);
  const dt2 = new Date(0);
  dt2.setUTCFullYear(y2!, m2! - 1, d2!);
  return Math.round((dt2.getTime() - dt1.getTime()) / 86_400_000);
}

export const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatShortMonth(month: string): string {
  const [y, m] = month.split('-');
  if (!y || !m) return month;
  const idx = Number(m) - 1;
  return `${SHORT_MONTHS[idx] ?? m} ${y}`;
}

export function formatShortMonthTick(ym: string): string {
  const [year, month] = ym.split('-');
  const idx = Number(month) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx > 11) return ym;
  return month === '01' ? `${SHORT_MONTHS[idx]} ${year?.slice(2) ?? ''}` : SHORT_MONTHS[idx]!;
}

export function monthDateRange(ym: string): { from: IsoDate; to: IsoDate } {
  const [yStr, mStr] = ym.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const lastDay = daysInMonth(y, m);
  return {
    from: `${yStr}-${mStr}-01`,
    to: `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function parseCompleteNativeDate(raw: string): IsoDate | null {
  const trimmed = raw.trim();
  return /^[1-9]\d{3}-\d{2}-\d{2}$/.test(trimmed) && isValidIsoDate(trimmed) ? trimmed : null;
}
