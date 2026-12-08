<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { IsoDate } from '../../api/types';
  import {
    daysInMonth,
    formatIsoWeekday,
    isValidIsoDate,
    nudgeIsoDate,
    nudgeIsoDateMonths,
    todayIso,
  } from '../date';
  import { hasPrimaryMod, isComposing } from '../shortcuts';

  export type SplitDatePart = 'year' | 'month' | 'day';

  let {
    value = $bindable<IsoDate>(todayIso()),
    containerClass = '',
    onNavigateDown,
    onNavigateUp,
  }: {
    value?: IsoDate;
    containerClass?: string;
    onNavigateDown?: () => void;
    onNavigateUp?: () => void;
  } = $props();

  function splitParts(iso: string): {
    year: string;
    month: string;
    day: string;
    validIso: IsoDate;
  } {
    const validIso = isValidIsoDate(iso) ? iso : todayIso();
    const [year, month, day] = validIso.split('-');
    return { year: year!, month: month!, day: day!, validIso };
  }

  const initialParts = splitParts(untrack(() => value));

  let yearDraft = $state<string>(initialParts.year);
  let monthDraft = $state<string>(initialParts.month);
  let dayDraft = $state<string>(initialParts.day);
  let lastSyncedValue = initialParts.validIso;

  let yearEl = $state<HTMLInputElement | null>(null);
  let monthEl = $state<HTMLInputElement | null>(null);
  let dayEl = $state<HTMLInputElement | null>(null);
  let selectOnMouseUp: SplitDatePart | null = null;

  const weekday = $derived(formatIsoWeekday(value));

  function syncAllDrafts(iso: IsoDate) {
    const parts = splitParts(iso);
    yearDraft = parts.year;
    monthDraft = parts.month;
    dayDraft = parts.day;
    lastSyncedValue = parts.validIso;
    if (value !== parts.validIso) {
      value = parts.validIso;
    }
  }

  $effect(() => {
    const current = value;
    if (current !== lastSyncedValue && isValidIsoDate(current)) {
      const parts = splitParts(current);
      yearDraft = parts.year;
      monthDraft = parts.month;
      dayDraft = parts.day;
      lastSyncedValue = parts.validIso;
    }
  });

  function getPartEl(part: SplitDatePart): HTMLInputElement | null {
    if (part === 'year') return yearEl;
    if (part === 'month') return monthEl;
    return dayEl;
  }

  export function focus(part: SplitDatePart = 'year') {
    const el = getPartEl(part);
    if (!el) return;
    el.focus();
    el.select();
  }

  export function commitDraft() {
    const fallback = splitParts(value);
    const fbY = Number(fallback.year);
    const fbM = Number(fallback.month);
    const fbD = Number(fallback.day);

    const parsedY = /^\d{4}$/.test(yearDraft) ? Number(yearDraft) : NaN;
    const y = parsedY >= 1000 && parsedY <= 9999 ? parsedY : fbY;

    const parsedM = /^\d{1,2}$/.test(monthDraft) ? Number(monthDraft) : NaN;
    const m = parsedM >= 1 && parsedM <= 12 ? parsedM : fbM;

    const maxD = daysInMonth(y, m);
    const parsedD = /^\d{1,2}$/.test(dayDraft) ? Number(dayDraft) : NaN;
    const d = parsedD >= 1 ? Math.min(parsedD, maxD) : Math.min(fbD, maxD);

    const committed = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    syncAllDrafts(committed);
  }

  function applyDateMutation(part: SplitDatePart, mutate: (current: IsoDate) => IsoDate) {
    commitDraft();
    const next = mutate(value);
    syncAllDrafts(next);
    const el = getPartEl(part);
    void tick().then(() => {
      if (el && document.activeElement === el) {
        el.select();
      }
    });
  }

  function updatePartDraft(part: SplitDatePart, rawValue: string) {
    const maxLen = part === 'year' ? 4 : 2;
    const sanitized = rawValue.replace(/\D/g, '').slice(0, maxLen);

    if (part === 'year') yearDraft = sanitized;
    else if (part === 'month') monthDraft = sanitized;
    else dayDraft = sanitized;

    const fallback = splitParts(value);
    const curY = Number(fallback.year);
    const curM = Number(fallback.month);
    const curD = Number(fallback.day);

    if (part === 'year') {
      if (/^\d{4}$/.test(sanitized)) {
        const y = Number(sanitized);
        if (y >= 1000 && y <= 9999) {
          const maxD = daysInMonth(y, curM);
          const d = Math.min(curD, maxD);
          if (d !== curD) dayDraft = String(d).padStart(2, '0');
          const next = `${sanitized}-${String(curM).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          lastSyncedValue = next;
          value = next;
        }
      }
      return;
    }

    if (part === 'month') {
      if (/^\d{1,2}$/.test(sanitized)) {
        const m = Number(sanitized);
        if (m >= 1 && m <= 12) {
          const maxD = daysInMonth(curY, m);
          const d = Math.min(curD, maxD);
          if (d !== curD) dayDraft = String(d).padStart(2, '0');
          const next = `${String(curY).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          lastSyncedValue = next;
          value = next;
        }
      }
      return;
    }

    if (/^\d{1,2}$/.test(sanitized)) {
      const d = Number(sanitized);
      const maxD = daysInMonth(curY, curM);
      if (d >= 1 && d <= maxD) {
        const next = `${String(curY).padStart(4, '0')}-${String(curM).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        lastSyncedValue = next;
        value = next;
      }
    }
  }

  function handlePartInput(part: SplitDatePart, e: Event & { currentTarget: HTMLInputElement }) {
    const el = e.currentTarget;
    const maxLen = part === 'year' ? 4 : 2;
    const sanitized = el.value.replace(/\D/g, '').slice(0, maxLen);
    if (el.value !== sanitized) {
      el.value = sanitized;
    }
    updatePartDraft(part, sanitized);
  }

  function handlePartPaste(
    part: SplitDatePart,
    e: ClipboardEvent & { currentTarget: HTMLInputElement },
  ) {
    const pasted = e.clipboardData?.getData('text') ?? '';
    const trimmed = pasted.trim();
    if (isValidIsoDate(trimmed)) {
      e.preventDefault();
      syncAllDrafts(trimmed);
      return;
    }
    if (/\D/.test(pasted)) {
      e.preventDefault();
      const el = e.currentTarget;
      const digits = pasted.replace(/\D/g, '');
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? el.value.length;
      const combined = `${el.value.slice(0, start)}${digits}${el.value.slice(end)}`;
      const maxLen = part === 'year' ? 4 : 2;
      const sanitized = combined.replace(/\D/g, '').slice(0, maxLen);
      el.value = sanitized;
      updatePartDraft(part, sanitized);
    }
  }

  function handlePartKeyDown(part: SplitDatePart, e: KeyboardEvent) {
    if (isComposing(e)) return;
    if (hasPrimaryMod(e) || e.altKey) return;

    const key = e.key;

    if (key === 'w' || key === 'W') {
      e.preventDefault();
      applyDateMutation(part, (d) => nudgeIsoDate(d, 7));
      return;
    }
    if (key === 'b' || key === 'B') {
      e.preventDefault();
      applyDateMutation(part, (d) => nudgeIsoDate(d, -7));
      return;
    }
    if (key === ',') {
      e.preventDefault();
      applyDateMutation(part, (d) => nudgeIsoDateMonths(d, -1));
      return;
    }
    if (key === '.') {
      e.preventDefault();
      applyDateMutation(part, (d) => nudgeIsoDateMonths(d, 1));
      return;
    }
    if (key === '[') {
      e.preventDefault();
      applyDateMutation(part, (d) => nudgeIsoDate(d, -1));
      return;
    }
    if (key === ']') {
      e.preventDefault();
      applyDateMutation(part, (d) => nudgeIsoDate(d, 1));
      return;
    }
    if (key === 't' || key === 'T') {
      e.preventDefault();
      applyDateMutation(part, () => todayIso());
      return;
    }

    if (!e.shiftKey) {
      if (key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        if (onNavigateDown) {
          commitDraft();
          onNavigateDown();
        }
        return;
      }
      if (key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (onNavigateUp) {
          commitDraft();
          onNavigateUp();
        }
        return;
      }
      if (key >= '0' && key <= '9') {
        return;
      }
    }

    // Allow control/navigation keys (Backspace, Delete, Tab, Escape, Enter, Home, End, Shift...)
    if (key.length > 1) {
      return;
    }

    // Block all non-digit printable characters (including Shift+digit symbols)
    e.preventDefault();
  }
</script>

<div
  class={containerClass ||
    'flex w-full items-center gap-0.5 rounded-md border border-border bg-surface px-2 py-1 text-[12.5px] text-ink focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15'}
  role="group"
  aria-label="Transaction date"
>
  <input
    bind:this={yearEl}
    type="text"
    inputmode="numeric"
    maxlength={4}
    value={yearDraft}
    aria-label="Date year"
    autocomplete="off"
    spellcheck="false"
    onfocus={(e) => {
      e.currentTarget.select();
      selectOnMouseUp = 'year';
    }}
    onmouseup={(e) => {
      if (selectOnMouseUp === 'year') {
        e.preventDefault();
        e.currentTarget.select();
        selectOnMouseUp = null;
      }
    }}
    onblur={() => {
      if (selectOnMouseUp === 'year') selectOnMouseUp = null;
      commitDraft();
    }}
    oninput={(e) => handlePartInput('year', e)}
    onpaste={(e) => handlePartPaste('year', e)}
    onkeydown={(e) => handlePartKeyDown('year', e)}
    class="num w-10 rounded bg-transparent px-0.5 py-0.5 text-center text-[12.5px] text-ink focus:bg-accent-soft/70 focus:text-accent focus:outline-none"
  />
  <span aria-hidden="true" class="select-none text-ink-muted/70">-</span>
  <input
    bind:this={monthEl}
    type="text"
    inputmode="numeric"
    maxlength={2}
    value={monthDraft}
    aria-label="Date month"
    autocomplete="off"
    spellcheck="false"
    onfocus={(e) => {
      e.currentTarget.select();
      selectOnMouseUp = 'month';
    }}
    onmouseup={(e) => {
      if (selectOnMouseUp === 'month') {
        e.preventDefault();
        e.currentTarget.select();
        selectOnMouseUp = null;
      }
    }}
    onblur={() => {
      if (selectOnMouseUp === 'month') selectOnMouseUp = null;
      commitDraft();
    }}
    oninput={(e) => handlePartInput('month', e)}
    onpaste={(e) => handlePartPaste('month', e)}
    onkeydown={(e) => handlePartKeyDown('month', e)}
    class="num w-6 rounded bg-transparent px-0.5 py-0.5 text-center text-[12.5px] text-ink focus:bg-accent-soft/70 focus:text-accent focus:outline-none"
  />
  <span aria-hidden="true" class="select-none text-ink-muted/70">-</span>
  <input
    bind:this={dayEl}
    type="text"
    inputmode="numeric"
    maxlength={2}
    value={dayDraft}
    aria-label="Date day"
    autocomplete="off"
    spellcheck="false"
    onfocus={(e) => {
      e.currentTarget.select();
      selectOnMouseUp = 'day';
    }}
    onmouseup={(e) => {
      if (selectOnMouseUp === 'day') {
        e.preventDefault();
        e.currentTarget.select();
        selectOnMouseUp = null;
      }
    }}
    onblur={() => {
      if (selectOnMouseUp === 'day') selectOnMouseUp = null;
      commitDraft();
    }}
    oninput={(e) => handlePartInput('day', e)}
    onpaste={(e) => handlePartPaste('day', e)}
    onkeydown={(e) => handlePartKeyDown('day', e)}
    class="num w-6 rounded bg-transparent px-0.5 py-0.5 text-center text-[12.5px] text-ink focus:bg-accent-soft/70 focus:text-accent focus:outline-none"
  />

  {#if weekday}
    <span
      data-testid="date-weekday"
      aria-label="Date weekday"
      class="ml-auto shrink-0 rounded bg-surface-subtle px-1.5 py-0.5 text-[11px] font-medium text-ink-muted select-none"
    >
      {weekday}
    </span>
  {/if}
</div>
