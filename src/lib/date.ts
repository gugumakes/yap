import { currentLocale } from './i18n/index.svelte';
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

// Cache formatters, not formatted labels, so reads track language changes.
const formats = {
  weekday: { weekday: 'short' },
  month: { month: 'short' },
  fullMonth: { month: 'long' },
  januaryTick: { month: 'short', year: '2-digit' },
  monthYear: { month: 'short', year: 'numeric' },
  date: { month: 'short', day: 'numeric' },
  shortDate: { month: 'short', day: '2-digit' },
  fullDate: { month: 'short', day: 'numeric', year: 'numeric' },
} as const;
const formatters = new Map<string, Intl.DateTimeFormat>();

export function formatCalendarDate(date: Date, style: keyof typeof formats) {
  const locale = currentLocale();
  const key = locale + style;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { ...formats[style], timeZone: 'UTC' });
    formatters.set(key, formatter);
  }
  return formatter.format(date);
}

export function monthName(month: number, full = false) {
  if (!Number.isInteger(month) || month < 1 || month > 12) return String(month).padStart(2, '0');
  return formatCalendarDate(new Date(Date.UTC(2000, month - 1)), full ? 'fullMonth' : 'month');
}

export function formatIsoWeekday(iso: IsoDate): string {
  if (!isValidIsoDate(iso)) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(0);
  dt.setUTCFullYear(y!, m! - 1, d!);
  return formatCalendarDate(dt, 'weekday');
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

export function formatShortMonth(month: string): string {
  if (!isValidIsoDate(month + '-01')) return month;
  return formatCalendarDate(new Date(month + '-01T00:00:00Z'), 'monthYear');
}

export function formatShortMonthTick(ym: string): string {
  const [, month] = ym.split('-');
  const n = Number(month);
  if (!Number.isInteger(n) || n < 1 || n > 12) return ym;
  if (month !== '01' || !isValidIsoDate(ym + '-01')) return monthName(n);
  return formatCalendarDate(new Date(ym + '-01T00:00:00Z'), 'januaryTick');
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
