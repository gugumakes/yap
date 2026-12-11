<script lang="ts">
  import { untrack } from 'svelte';
  import type { IsoDate } from '../../api/types';
  import { parseCompleteNativeDate, todayIso } from '../date';
  import Icon from './Icon.svelte';

  let {
    value = null,
    onChange,
    ariaLabel,
    placeholder = 'YYYY-MM-DD',
    clearable = true,
    showClearButton = true,
    autoFillTodayOnFocus = true,
    disabled = false,
    resetSeq = 0,
    inputClass = '',
    max = '9999-12-31',
  }: {
    value: IsoDate | null;
    onChange: (next: IsoDate | null) => void;
    ariaLabel: string;
    placeholder?: string;
    clearable?: boolean;
    showClearButton?: boolean;
    autoFillTodayOnFocus?: boolean;
    disabled?: boolean;
    resetSeq?: number;
    inputClass?: string;
    max?: IsoDate;
  } = $props();

  const initialCommitted = untrack(() => value ?? null);
  const initialResetSeq = untrack(() => resetSeq);

  let inputEl = $state<HTMLInputElement | null>(null);
  let focused = $state(false);
  let lastCommitted: IsoDate | null = initialCommitted;
  let lastResetSeq: number = initialResetSeq;

  function syncNativeValue(el: HTMLInputElement, target: string) {
    if (target === '' && (Boolean(el.validity?.badInput) || el.value === '')) {
      // Force WebKit to discard partial internal date segments when DOM `.value` is already ""
      el.value = '2000-01-01';
    }
    el.value = target;
  }

  function initInput(node: HTMLInputElement) {
    node.value = initialCommitted ?? '';
  }

  $effect(() => {
    const el = inputEl;
    const external = value ?? null;
    const externalRaw = external ?? '';
    const seq = resetSeq;
    if (!el) return;

    const seqChanged = seq !== lastResetSeq;
    const externalChanged = external !== lastCommitted;

    if (seqChanged || externalChanged) {
      lastResetSeq = seq;
      lastCommitted = external;
      if (seqChanged || el.value !== externalRaw || Boolean(el.validity?.badInput)) {
        syncNativeValue(el, externalRaw);
      }
    }
  });

  const isEmptyMask = $derived(!value && !focused);
  const hasTextSizeClass = $derived(/\btext-\[|\btext-(xs|sm|base|lg)\b/.test(inputClass));
  const hasWidthClass = $derived(/\b(min-)?w-/.test(inputClass));

  function commitIfChanged(next: IsoDate | null) {
    if (next !== lastCommitted) {
      lastCommitted = next;
      onChange(next);
    }
  }

  function handleDateEvent(e: Event & { currentTarget: HTMLInputElement }) {
    const el = e.currentTarget;
    const raw = el.value;

    if (raw === '') {
      if (el.validity?.badInput) {
        return;
      }
      if (clearable) {
        commitIfChanged(null);
      }
      return;
    }

    const parsed = parseCompleteNativeDate(raw);
    if (parsed !== null && parsed <= max) {
      commitIfChanged(parsed);
    }
  }

  function handleFocus() {
    focused = true;
    if (
      autoFillTodayOnFocus &&
      !value &&
      inputEl &&
      !inputEl.value &&
      !inputEl.validity?.badInput
    ) {
      const today = todayIso();
      const initial = today > max ? max : today;
      inputEl.value = initial;
      commitIfChanged(initial);
    }
  }

  function handleBlur() {
    focused = false;
    if (!inputEl) return;

    const committed = value ?? null;
    const committedRaw = committed ?? '';
    const raw = inputEl.value;
    const hasBadInput = Boolean(inputEl.validity?.badInput);

    if (
      hasBadInput ||
      (raw === '' && !clearable) ||
      (raw !== '' && parseCompleteNativeDate(raw) === null) ||
      raw !== committedRaw
    ) {
      syncNativeValue(inputEl, committedRaw);
    }
    lastCommitted = committed;
  }

  function clearValue() {
    if (!clearable) return;
    if (inputEl) {
      syncNativeValue(inputEl, '');
      inputEl.blur();
    }
    focused = false;
    commitIfChanged(null);
  }
</script>

<div class="relative inline-flex items-center gap-0.5">
  {#if isEmptyMask}
    <span
      aria-hidden="true"
      class="num pointer-events-none absolute inset-0 flex items-center justify-between gap-1 whitespace-nowrap select-none text-ink-muted/65 {hasTextSizeClass
        ? ''
        : 'text-[11.5px]'}"
    >
      <span class="whitespace-nowrap">{placeholder}</span>
      <Icon name="calendar" size={12} class="shrink-0 text-ink-muted/70" />
    </span>
  {/if}

  <input
    bind:this={inputEl}
    use:initInput
    type="date"
    min="1000-01-01"
    {max}
    {disabled}
    aria-label={ariaLabel}
    data-empty={isEmptyMask ? 'true' : 'false'}
    onfocus={handleFocus}
    onblur={handleBlur}
    oninput={handleDateEvent}
    onchange={handleDateEvent}
    class="num bg-transparent text-ink focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 {hasWidthClass
      ? ''
      : 'min-w-[92px]'} {hasTextSizeClass ? '' : 'text-[11.5px]'} {isEmptyMask
      ? 'opacity-0'
      : ''} {inputClass}"
  />

  {#if clearable && showClearButton && !disabled && Boolean(value)}
    <button
      type="button"
      aria-label={`Clear ${ariaLabel}`}
      onclick={clearValue}
      class="rounded p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={11} />
    </button>
  {/if}
</div>
