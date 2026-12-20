<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { onMount, untrack } from 'svelte';
  import type { TransactionDto, TxStatus } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import type SplitDateInput from '../../lib/components/SplitDateInput.svelte';
  import TxStatusToggle from '../../lib/components/TxStatusToggle.svelte';
  import { isValidIsoDate } from '../../lib/date';
  import { accountRootType, rootDotClass } from '../../lib/ledger/account';
  import { formatHeroAmount } from '../../lib/ledger/currency';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';
  import { buildCatalogFuzzyItems } from './catalogItems';
  import PayPeriodField from './PayPeriodField.svelte';
  import {
    advanceDateByPayPeriod,
    buildRepeatBatch,
    getBusinessPostings,
    resolvePostingActionLink,
    type PayPeriodConfig,
    type PayPeriodPreset,
    type PayPeriodUnit,
    type RepeatRowDraft,
  } from './postingActions';
  import TxMetaStrip from './TxMetaStrip.svelte';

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
  let metaStripRef = $state<TxMetaStrip | null>(null);

  const catalogItems = $derived(buildCatalogFuzzyItems(ledger.catalog));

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
    if (txTagDraft.trim()) metaStripRef?.addTag();

    if (parsedCount === null || rows.length < 1) {
      validationError = t('Count must be an integer ≥ 1.');
      countInputEl?.focus();
      return;
    }
    for (let i = 0; i < rows.length; i++) {
      if (!isValidIsoDate(rows[i]!.date)) {
        validationError = t('#{0}: invalid date ({1}).', i + 1, rows[i]!.date);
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
        t('Repeated {0} {1}', rows.length, rows.length === 1 ? t('entry') : t('entries')),
      );
      if (ok) {
        ledger.closeModal(mySeq);
      }
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={t('Repeat Transaction')}
  testId="repeat-transaction-modal"
  maxWidthClass="max-w-3xl"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  onClose={() => ledger.closeModal(modalSeq)}
  onSubmit={() => void submitRepeat()}
>
  <!-- Header -->
  <div
    class="flex items-center justify-between gap-3 border-b border-dashed border-border bg-paper px-4 py-2"
  >
    <div class="flex min-w-0 flex-1 items-center gap-2">
      <span
        class="num shrink-0 rounded-[1.5px] border border-dashed border-positive/55 bg-positive-soft px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-positive"
      >
        {t('REPEAT')}
      </span>
      <LinkBadge link={seed.link} size="sm" />
      <input
        type="text"
        aria-label={t('Memo template')}
        bind:value={memoTemplate}
        oninput={syncRowMemos}
        placeholder={t('Memo ({i}/{n})')}
        class="ink-display-input min-w-0 flex-1 rounded-[1.5px] border border-transparent bg-transparent px-1.5 py-1 text-section text-ink placeholder:text-ink-muted/60 hover:border-border focus:border-accent focus:bg-slip focus:outline-none"
      />
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <TxStatusToggle bind:status compact={true} />
      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[1.5px] border border-transparent p-1 text-ink-muted hover:border-border hover:bg-surface-hover hover:text-ink"
        aria-label={t('Close modal')}
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  </div>

  <!-- Unified Metadata Strip: Start Date | Project | Tags -->
  <TxMetaStrip
    bind:this={metaStripRef}
    bind:date={startDate}
    bind:project
    bind:tags={txTags}
    bind:tagDraft={txTagDraft}
    bind:splitDateRef
    projectItems={catalogItems.projects}
    tagItems={catalogItems.tags}
    dateTitle={t('First repeated date')}
    projectAriaLabel={t('Repeat project')}
    tagAriaLabel={t('Add repeat tag')}
  />

  <!-- Body -->
  <div class="flex flex-1 flex-col gap-3 overflow-y-auto bg-slip p-4">
    <!-- Compact Template Postings Strip -->
    <div
      class="divide-y divide-dashed divide-border rounded-[2px] border border-dashed border-border-strong bg-paper"
    >
      {#each seed.business as p, idx (idx)}
        {@const hero = formatHeroAmount(p.amount, p.currency)}
        <div
          class="flex items-center justify-between gap-2 px-3 py-1.5 text-compact {idx ===
          seed.postingIndex
            ? 'bg-positive-soft/55'
            : ''}"
        >
          <div class="flex min-w-0 items-center gap-2">
            <span
              class="h-[5px] w-[5px] shrink-0 rounded-[1px] {rootDotClass(
                accountRootType(p.account),
              )}"
            ></span>
            <span class="num truncate font-bold text-ink">{p.account}</span>
            {#if idx === seed.postingIndex}
              <LinkBadge link={seed.link} size="sm" />
            {/if}
            {#if p.payee}
              <span class="shrink-0 text-note text-ink-secondary">@{p.payee}</span>
            {/if}
            {#if p.memo}
              <span class="truncate text-note text-ink-muted">{p.memo}</span>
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
            <span class="ml-0.5 text-caption font-semibold uppercase text-ink-muted"
              >{p.currency}</span
            >
          </span>
        </div>
      {/each}
    </div>

    <!-- Parameters Row: Count | Pay Period -->
    <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-[140px_minmax(0,1fr)]">
      <label class="flex flex-col gap-1">
        <span class="text-note font-medium text-ink-muted">{t('Count *')}</span>
        <div
          class="flex h-8 items-center gap-1.5 rounded-[3px] border border-border bg-surface px-2.5 focus-within:border-border-strong"
        >
          <input
            bind:this={countInputEl}
            data-testid="repeat-count-input"
            type="text"
            inputmode="numeric"
            aria-label={t('Repeat count')}
            value={countInput}
            oninput={(e) => handleCountInput(e.currentTarget.value)}
            placeholder={t('e.g. 6, 12, 26')}
            class="num w-full bg-transparent text-body font-semibold text-ink placeholder:font-normal placeholder:text-ink-muted/60 focus:outline-none"
          />
        </div>
      </label>

      <PayPeriodField
        bind:preset={payPeriodPreset}
        bind:customEveryInput
        bind:customUnit
        testIdPrefix="repeat"
      />
    </div>

    <!-- Editable Occurrences Schedule -->
    {#if rows.length > 0}
      <div class="overflow-hidden rounded border border-border">
        <div class="max-h-[260px] overflow-y-auto">
          <table class="w-full border-collapse text-compact">
            <thead
              class="sticky top-0 z-10 border-b border-border bg-surface-subtle text-caption font-semibold uppercase tracking-wider text-ink-muted"
            >
              <tr>
                <th class="w-14 px-2.5 py-1.5 text-left">#</th>
                <th class="w-36 px-2.5 py-1.5 text-left">{t('Date')}</th>
                <th class="px-2.5 py-1.5 text-left">{t('Memo')}</th>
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
                      aria-label={t('Date occurrence {0}', idx + 1)}
                      bind:value={row.date}
                      class="num w-full rounded-[2px] border border-border bg-surface px-1.5 py-0.5 text-compact text-ink focus:border-border-strong focus:outline-none"
                    />
                  </td>
                  <td class="px-2.5 py-1.5">
                    <input
                      type="text"
                      aria-label={t('Memo occurrence {0}', idx + 1)}
                      bind:value={row.memo}
                      class="w-full rounded-[2px] border border-transparent bg-transparent px-1.5 py-0.5 text-compact text-ink hover:border-border focus:border-border-strong focus:bg-surface focus:outline-none"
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
        class="flex items-center gap-2 rounded-[3px] border border-negative/35 bg-negative-soft px-3 py-1.5 text-compact text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={13} />
        <span>{validationError}</span>
      </div>
    {/if}
  </div>

  <!-- Footer -->
  <div
    class="accounting-double-rule-top flex flex-wrap items-center justify-between gap-2 bg-paper px-4 py-2.5"
  >
    <span class="num text-note text-ink-muted">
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
        class="rounded-[3px] border border-border bg-surface px-3 py-1.5 text-compact font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
      >
        {t('Cancel')}
      </button>
      <button
        type="button"
        data-testid="repeat-submit-btn"
        disabled={saving || rows.length < 1}
        onclick={() => void submitRepeat()}
        class="inline-flex items-center gap-1.5 rounded-[3px] bg-ink px-3.5 py-1.5 text-compact font-semibold text-surface hover:opacity-90 disabled:opacity-45"
        title={t('Create repeated entries ({0}↵)', mod)}
      >
        {saving
          ? t('Saving...')
          : rows.length >= 1
            ? t('Create {0} {1}', rows.length, rows.length === 1 ? t('Entry') : t('Entries'))
            : t('Create')}
      </button>
    </div>
  </div>
</ModalShell>
