<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { TransactionDto, TxStatus } from '../../api/types';
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import SplitDateInput from '../../lib/components/SplitDateInput.svelte';
  import { isValidIsoDate } from '../../lib/date';
  import type { FuzzyItem } from '../../lib/fuzzy';
  import { hasPrimaryMod, isComposing, modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';
  import { formatHeroAmount } from '../register/registerLayout';
  import {
    advanceDateByPayPeriod,
    buildRepeatBatch,
    formatPostingLinkLabel,
    getBusinessPostings,
    PAY_PERIOD_OPTIONS,
    resolvePostingActionLink,
    type PayPeriodConfig,
    type PayPeriodPreset,
    type PayPeriodUnit,
    type RepeatRowDraft,
  } from './postingActions';

  let {
    modalSeq,
    transaction,
    postingIndex,
  }: {
    modalSeq?: number;
    transaction: TransactionDto;
    postingIndex: number;
  } = $props();

  const seed = untrack(() => {
    const business = getBusinessPostings(transaction);
    const link = resolvePostingActionLink(transaction, postingIndex, 'rep');
    const initialCfg: PayPeriodConfig = {
      preset: 'monthly',
      customEvery: 2,
      customUnit: 'weeks',
    };
    const nextDate = advanceDateByPayPeriod(transaction.date, initialCfg, 1);
    return {
      tx: transaction,
      postingIndex,
      business,
      link,
      nextDate,
    };
  });

  const mod = modKeyLabel();

  let countInput = $state<string>('');
  let payPeriodPreset = $state<PayPeriodPreset>('monthly');
  let customEveryInput = $state<string>('2');
  let customUnit = $state<PayPeriodUnit>('weeks');
  let startDate = $state<string>(seed.nextDate);
  let startDateManual = $state<boolean>(false);
  let status = $state<TxStatus>('cleared');
  let project = $state<string>(seed.tx.project ?? '');
  let txTags = $state<string[]>([...seed.tx.tags]);
  let txTagDraft = $state<string>('');
  let memoTemplate = $state<string>(seed.tx.memo);
  let rows = $state<RepeatRowDraft[]>([]);
  let validationError = $state<string | null>(null);
  let saving = $state<boolean>(false);

  let countInputEl = $state<HTMLInputElement | null>(null);
  let splitDateRef = $state<SplitDateInput | null>(null);

  const projectItems = $derived<FuzzyItem[]>(
    ledger.catalog.projects.map((p) => ({
      value: p.name,
      sublabel: p.status,
      usageCount: p.usageCount,
      lastUsedDate: p.lastUsedDate ?? null,
    })),
  );

  const tagItems = $derived<FuzzyItem[]>(
    ledger.catalog.tags.map((t) => ({
      value: t.name,
      label: `#${t.name}`,
      sublabel: `${t.usageCount}×`,
      usageCount: t.usageCount,
      lastUsedDate: t.lastUsedDate ?? null,
    })),
  );

  const payPeriodConfig = $derived<PayPeriodConfig>({
    preset: payPeriodPreset,
    customEvery: Math.max(1, Number.parseInt(customEveryInput.trim(), 10) || 1),
    customUnit,
  });

  const parsedCount = $derived.by((): number | null => {
    const trimmed = countInput.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 1 || n > 120) return null;
    return n;
  });

  function formatRowMemo(tpl: string, idx: number, total: number): string {
    return tpl.replaceAll('{i}', String(idx + 1)).replaceAll('{n}', String(total));
  }

  function rebuildRows(n: number | null, baseDate = startDate) {
    if (n === null) {
      rows = [];
      return;
    }
    const cfg = payPeriodConfig;
    rows = Array.from({ length: n }, (_, idx) => ({
      date: isValidIsoDate(baseDate) ? advanceDateByPayPeriod(baseDate, cfg, idx) : baseDate,
      memo: formatRowMemo(memoTemplate, idx, n),
    }));
  }

  function handleCountInput(raw: string) {
    countInput = raw.replace(/[^\d]/g, '');
    validationError = null;
    rebuildRows(parsedCount);
  }

  function syncRowMemos() {
    if (rows.length === 0) return;
    const n = rows.length;
    rows = rows.map((r, idx) => ({
      ...r,
      memo: formatRowMemo(memoTemplate, idx, n),
    }));
  }

  function addTxTag(raw?: string) {
    const candidate = (raw ?? txTagDraft).replace(/^#/, '').trim();
    if (!candidate) return;
    if (!txTags.includes(candidate)) {
      txTags = [...txTags, candidate];
    }
    txTagDraft = '';
  }

  function removeTxTag(tag: string) {
    txTags = txTags.filter((t) => t !== tag);
  }

  function handleTxTagKeyDown(e: KeyboardEvent) {
    if (isComposing(e)) return;
    if ((e.key === 'Enter' || e.key === ',') && txTagDraft.trim()) {
      e.preventDefault();
      addTxTag();
    }
  }

  // Track cadence changes: auto-advance startDate from source date until user edits startDate manually
  let lastCadenceKey = `monthly|2|weeks`;
  let lastStartDate = seed.nextDate;
  $effect(() => {
    const cadenceKey = `${payPeriodPreset}|${customEveryInput}|${customUnit}`;
    if (cadenceKey !== lastCadenceKey) {
      lastCadenceKey = cadenceKey;
      const nextStart = !startDateManual
        ? advanceDateByPayPeriod(seed.tx.date, payPeriodConfig, 1)
        : startDate;
      if (!startDateManual) {
        startDate = nextStart;
        lastStartDate = nextStart;
      }
      if (rows.length > 0 && isValidIsoDate(nextStart)) {
        rebuildRows(rows.length, nextStart);
      }
      return;
    }

    if (startDate !== lastStartDate) {
      startDateManual = true;
      lastStartDate = startDate;
      if (rows.length > 0 && isValidIsoDate(startDate)) {
        rebuildRows(rows.length, startDate);
      }
    }
  });

  onMount(() => {
    countInputEl?.focus();
  });

  async function submitRepeat() {
    if (saving || ledger.isMutationsLocked) return;
    validationError = null;
    splitDateRef?.commitDraft();
    if (txTagDraft.trim()) addTxTag();

    if (parsedCount === null || rows.length < 1) {
      validationError = 'Count must be an integer ≥ 1.';
      countInputEl?.focus();
      return;
    }
    for (let i = 0; i < rows.length; i++) {
      if (!isValidIsoDate(rows[i]!.date)) {
        validationError = `#${i + 1}: invalid date (${rows[i]!.date}).`;
        return;
      }
    }

    let built;
    try {
      built = buildRepeatBatch({
        sourceTx: seed.tx,
        businessPostingIndex: seed.postingIndex,
        status,
        project: project.trim() || null,
        tags: txTags,
        rows,
      });
    } catch (err) {
      validationError = err instanceof Error ? err.message : String(err);
      return;
    }

    saving = true;
    const mySeq = modalSeq;
    try {
      const ok = await ledger.saveTransactionsBatch(
        built.batch,
        `Repeated ${rows.length} ${rows.length === 1 ? 'entry' : 'entries'}`,
      );
      if (ok) {
        ledger.closeModal(mySeq);
      }
    } finally {
      saving = false;
    }
  }

  function handleWindowKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || ledger.commandPaletteOpen || ledger.shortcutsHelpOpen) return;
    if (e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      ledger.closeModal(modalSeq);
      return;
    }
    if (hasPrimaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      void submitRepeat();
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeyDown} />

<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) ledger.closeModal(modalSeq);
  }}
>
  <div
    data-testid="repeat-transaction-modal"
    class="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded border border-border-strong bg-surface shadow-xl outline-none"
    role="dialog"
    aria-modal="true"
    aria-label="Repeat Transaction"
    tabindex="-1"
  >
    <!-- Header -->
    <div class="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span
          class="num shrink-0 rounded-[2px] border border-positive/35 bg-positive-soft px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider text-positive"
        >
          REPEAT
        </span>
        <span
          class="num inline-flex shrink-0 items-center gap-1 rounded-[2px] border border-positive/30 bg-positive-soft/70 px-1.5 py-0.5 text-[9.5px] font-semibold text-positive"
          title="^{seed.link}"
        >
          <Icon name="repeat" size={9.5} />
          {formatPostingLinkLabel(seed.link)}
        </span>
        <input
          type="text"
          aria-label="Memo template"
          bind:value={memoTemplate}
          oninput={syncRowMemos}
          placeholder={'Memo ({i}/{n})'}
          class="min-w-0 flex-1 rounded-[3px] border border-transparent bg-transparent px-1.5 py-1 text-[14px] font-semibold tracking-tight text-ink placeholder:text-ink-muted/60 hover:border-border focus:border-border-strong focus:bg-surface focus:outline-none"
        />
      </div>

      <div class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onclick={() => (status = status === 'cleared' ? 'pending' : 'cleared')}
          class="num inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider transition-colors {status ===
          'cleared'
            ? 'border-positive/35 bg-positive-soft text-positive'
            : 'border-warning/35 bg-warning-soft text-warning'}"
        >
          <span
            class="h-1.5 w-1.5 rounded-[1px] {status === 'cleared' ? 'bg-positive' : 'bg-warning'}"
          ></span>
          {status === 'cleared' ? 'Cleared' : 'Pending'}
        </button>
        <button
          type="button"
          onclick={() => ledger.closeModal(modalSeq)}
          class="rounded-[3px] border border-transparent p-1 text-ink-muted hover:border-border hover:bg-surface-hover hover:text-ink"
          aria-label="Close modal"
        >
          <Icon name="x" size={14} />
        </button>
      </div>
    </div>

    <!-- Unified Metadata Strip: Start Date | Project | Tags -->
    <div
      class="grid grid-cols-1 divide-y divide-border border-b border-border bg-surface-subtle/35 md:grid-cols-[184px_176px_minmax(0,1fr)] md:divide-x md:divide-y-0"
    >
      <div
        class="flex min-h-[34px] items-center gap-1.5 px-3 py-1 focus-within:bg-surface"
        title="First repeated date"
      >
        <Icon name="calendar" size={12.5} class="text-ink-muted/75" />
        <SplitDateInput
          bind:this={splitDateRef}
          bind:value={startDate}
          containerClass="flex w-full items-center gap-0.5 text-[12px] text-ink"
        />
      </div>

      <div
        class="flex min-h-[34px] items-center gap-1.5 px-3 py-1 focus-within:bg-surface"
        title="Project"
      >
        <Icon name="folder" size={12.5} class="text-ink-muted/75" />
        <FuzzyCombobox
          bind:value={project}
          items={projectItems}
          placeholder="Project..."
          ariaLabel="Repeat project"
          inputClass="!border-0 !bg-transparent !p-0 !text-[12px] !ring-0 focus:!ring-0"
          openOnFocus={false}
        />
      </div>

      <div
        class="flex min-h-[34px] min-w-0 flex-wrap items-center gap-1 px-3 py-1 focus-within:bg-surface"
        title="Tags"
      >
        <Icon name="tag" size={12} class="text-ink-muted/75" />
        {#each txTags as tag (tag)}
          <span
            class="num inline-flex shrink-0 items-center gap-1 rounded-[2px] border border-border bg-surface px-1.5 py-0.2 text-[10px] font-medium text-ink"
          >
            #{tag}
            <button
              type="button"
              onclick={() => removeTxTag(tag)}
              class="text-ink-muted hover:text-negative"
              aria-label="Remove tag {tag}"
            >
              <Icon name="x" size={9.5} />
            </button>
          </span>
        {/each}
        <div class="min-w-[96px] flex-1">
          <FuzzyCombobox
            bind:value={txTagDraft}
            items={tagItems}
            placeholder="+ tag..."
            ariaLabel="Add repeat tag"
            inputClass="!border-0 !bg-transparent !px-1 !py-0 !text-[11.5px] !ring-0 focus:!ring-0"
            openOnFocus={false}
            onSelect={(v) => addTxTag(v)}
            onKeyDown={handleTxTagKeyDown}
          />
        </div>
      </div>
    </div>

    <!-- Body -->
    <div class="flex flex-1 flex-col gap-3 overflow-y-auto bg-surface p-4">
      <!-- Compact Template Postings Strip -->
      <div class="divide-y divide-border/60 rounded border border-border bg-surface-subtle/35">
        {#each seed.business as p, idx (idx)}
          {@const hero = formatHeroAmount(p.amount, p.currency)}
          <div
            class="flex items-center justify-between gap-2 px-3 py-1.5 text-[11.5px] {idx ===
            seed.postingIndex
              ? 'bg-positive-soft/45'
              : ''}"
          >
            <div class="flex min-w-0 items-center gap-2">
              <span class="num truncate font-semibold text-ink">{p.account}</span>
              {#if idx === seed.postingIndex}
                <span
                  class="num inline-flex shrink-0 items-center gap-0.5 rounded-[2px] border border-positive/35 bg-positive-soft px-1 text-[9px] font-semibold text-positive"
                  title="^{seed.link}"
                >
                  <Icon name="repeat" size={8.5} />
                  {formatPostingLinkLabel(seed.link)}
                </span>
              {/if}
              {#if p.payee}
                <span class="shrink-0 text-[10.5px] text-ink-secondary">@{p.payee}</span>
              {/if}
              {#if p.memo}
                <span class="truncate text-[10.5px] text-ink-muted">{p.memo}</span>
              {/if}
            </div>
            <span
              class="num shrink-0 font-bold {hero.tone === 'positive'
                ? 'text-positive'
                : hero.tone === 'negative'
                  ? 'text-negative'
                  : 'text-ink-muted'}"
            >
              {hero.sign}{hero.intPart}{hero.fracPart}
              <span class="ml-0.5 text-[9.5px] font-semibold uppercase text-ink-muted"
                >{p.currency}</span
              >
            </span>
          </div>
        {/each}
      </div>

      <!-- Parameters Row: Count | Pay Period -->
      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-[140px_minmax(0,1fr)]">
        <label class="flex flex-col gap-1">
          <span class="text-[10.5px] font-medium text-ink-muted">Count *</span>
          <div
            class="flex h-8 items-center gap-1.5 rounded-[3px] border border-border bg-surface px-2.5 focus-within:border-border-strong"
          >
            <input
              bind:this={countInputEl}
              data-testid="repeat-count-input"
              type="text"
              inputmode="numeric"
              aria-label="Repeat count"
              value={countInput}
              oninput={(e) => handleCountInput(e.currentTarget.value)}
              placeholder="e.g. 6, 12, 26"
              class="num w-full bg-transparent text-[12.5px] font-semibold text-ink placeholder:font-normal placeholder:text-ink-muted/60 focus:outline-none"
            />
          </div>
        </label>

        <div class="flex flex-col gap-1">
          <span class="text-[10.5px] font-medium text-ink-muted">Pay Period</span>
          <div class="flex h-8 items-center gap-1.5">
            <select
              data-testid="repeat-pay-period"
              aria-label="Pay period"
              value={payPeriodPreset}
              onchange={(e) => (payPeriodPreset = e.currentTarget.value as PayPeriodPreset)}
              class="h-full min-w-0 flex-1 rounded-[3px] border border-border bg-surface px-2.5 text-[12px] font-medium text-ink focus:border-border-strong focus:outline-none"
            >
              {#each PAY_PERIOD_OPTIONS as opt (opt.value)}
                <option value={opt.value}>{opt.label}</option>
              {/each}
            </select>
            {#if payPeriodPreset === 'custom'}
              <input
                data-testid="repeat-custom-every"
                type="text"
                inputmode="numeric"
                aria-label="Every N"
                value={customEveryInput}
                oninput={(e) => (customEveryInput = e.currentTarget.value.replace(/[^\d]/g, ''))}
                class="num h-full w-14 rounded-[3px] border border-border bg-surface px-2 text-center text-[12px] font-semibold text-ink focus:border-border-strong focus:outline-none"
              />
              <select
                data-testid="repeat-custom-unit"
                aria-label="Custom period unit"
                value={customUnit}
                onchange={(e) => (customUnit = e.currentTarget.value as PayPeriodUnit)}
                class="h-full rounded-[3px] border border-border bg-surface px-2 text-[12px] text-ink focus:border-border-strong focus:outline-none"
              >
                <option value="days">days</option>
                <option value="weeks">weeks</option>
                <option value="months">months</option>
              </select>
            {/if}
          </div>
        </div>
      </div>

      <!-- Editable Occurrences Schedule -->
      {#if rows.length > 0}
        <div class="overflow-hidden rounded border border-border">
          <div class="max-h-[260px] overflow-y-auto">
            <table class="w-full border-collapse text-[11.5px]">
              <thead
                class="sticky top-0 z-10 border-b border-border bg-surface-subtle text-[10px] font-semibold uppercase tracking-wider text-ink-muted"
              >
                <tr>
                  <th class="w-14 px-2.5 py-1.5 text-left">#</th>
                  <th class="w-36 px-2.5 py-1.5 text-left">Date</th>
                  <th class="px-2.5 py-1.5 text-left">Memo</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border/70 bg-surface">
                {#each rows as row, idx (idx)}
                  <tr data-testid="repeat-row-{idx}" class="hover:bg-surface-subtle/35">
                    <td class="num px-2.5 py-1.5 font-semibold text-ink-muted">
                      {idx + 1}/{rows.length}
                    </td>
                    <td class="px-2.5 py-1.5">
                      <input
                        data-testid="repeat-date-{idx}"
                        type="text"
                        aria-label="Date occurrence {idx + 1}"
                        bind:value={row.date}
                        class="num w-full rounded-[2px] border border-border bg-surface px-1.5 py-0.5 text-[11.5px] text-ink focus:border-border-strong focus:outline-none"
                      />
                    </td>
                    <td class="px-2.5 py-1.5">
                      <input
                        type="text"
                        aria-label="Memo occurrence {idx + 1}"
                        bind:value={row.memo}
                        class="w-full rounded-[2px] border border-transparent bg-transparent px-1.5 py-0.5 text-[11.5px] text-ink hover:border-border focus:border-border-strong focus:bg-surface focus:outline-none"
                      />
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      {/if}

      {#if validationError}
        <div
          class="flex items-center gap-2 rounded-[3px] border border-negative/35 bg-negative-soft px-3 py-1.5 text-[11.5px] text-negative"
          role="alert"
        >
          <Icon name="alert-octagon" size={13} />
          <span>{validationError}</span>
        </div>
      {/if}
    </div>

    <!-- Footer -->
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-subtle/50 px-4 py-2.5"
    >
      <span class="num text-[11px] text-ink-muted">
        {#if rows.length > 0}
          {rows[0]!.date} → {rows[rows.length - 1]!.date}
        {:else}
          {seed.tx.date}
        {/if}
      </span>

      <div class="ml-auto flex items-center gap-1.5">
        <button
          type="button"
          onclick={() => ledger.closeModal(modalSeq)}
          class="rounded-[3px] border border-border bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="repeat-submit-btn"
          disabled={saving || rows.length < 1}
          onclick={() => void submitRepeat()}
          class="inline-flex items-center gap-1.5 rounded-[3px] bg-ink px-3.5 py-1.5 text-[11.5px] font-semibold text-surface hover:opacity-90 disabled:opacity-45"
          title="Create repeated entries ({mod}↵)"
        >
          {saving
            ? 'Saving...'
            : rows.length >= 1
              ? `Create ${rows.length} ${rows.length === 1 ? 'Entry' : 'Entries'}`
              : 'Create'}
        </button>
      </div>
    </div>
  </div>
</div>
