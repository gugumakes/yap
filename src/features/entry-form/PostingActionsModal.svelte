<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { TransactionDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import { parsePostingAccountDisplay, rootDotClass } from '../../lib/ledger/account';
  import { formatHeroAmount } from '../../lib/ledger/currency';
  import { getBusinessPostings } from '../../lib/ledger/links';
  import { ledger } from '../../state/ledger.svelte';

  let {
    modalSeq,
    transaction,
  }: {
    modalSeq?: number;
    transaction: TransactionDto;
  } = $props();

  const businessPostings = $derived(getBusinessPostings(transaction));
  const ownerEmojis = $derived(ledger.ownerEmojis);
  const knownOwners = $derived(ledger.knownOwners);
  const hasOwnerColumn = $derived(knownOwners.size > 0);
</script>

<ModalShell
  ariaLabel={t('Posting Actions')}
  testId="posting-actions-modal"
  maxWidthClass="max-w-3xl"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  focusDialogOnMount={true}
  onClose={() => ledger.closeModal(modalSeq)}
>
  <!-- Header -->
  <div
    class="flex items-center justify-between gap-3 border-b border-dashed border-border bg-paper px-4 py-2.5"
  >
    <div class="flex min-w-0 items-center gap-2">
      <span
        class="num shrink-0 rounded-[1.5px] border border-dashed border-border-strong bg-slip px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        {t('POSTINGS')}
      </span>
      <span class="ink-display shrink-0 text-section text-ink-secondary">
        {transaction.date}
      </span>
      {#if transaction.memo}
        <span class="ink-display truncate text-section text-ink" title={transaction.memo}>
          {transaction.memo}
        </span>
      {/if}
    </div>

    <button
      type="button"
      onclick={() => ledger.closeModal(modalSeq)}
      class="rounded-[1.5px] border border-transparent p-1 text-ink-muted hover:border-border hover:bg-surface-hover hover:text-ink"
      aria-label={t('Close modal')}
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <!-- Single-select Posting Rows (5px ink dot, no checkboxes, direct inline action buttons) -->
  <div class="flex-1 divide-y divide-dashed divide-border overflow-y-auto bg-slip">
    {#each businessPostings as p, idx (idx)}
      {@const accInfo = parsePostingAccountDisplay(p.account, knownOwners, ownerEmojis)}
      {@const hero = formatHeroAmount(p.amount, p.currency)}
      <div
        data-testid="posting-action-row-{idx}"
        class="flex items-center gap-2.5 px-4 py-2.5 hover:bg-paper/65"
      >
        <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] {rootDotClass(accInfo.rootType)}"
        ></span>

        {#if hasOwnerColumn}
          <OwnerBadge info={accInfo} size="md" />
        {/if}

        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="num truncate text-body font-bold text-ink" title={p.account}>
              {p.account}
            </span>
            {#each p.links ?? [] as link (link)}
              <LinkBadge {link} size="sm" />
            {/each}
          </div>
          {#if p.payee || p.memo || p.tags.length > 0}
            <div class="flex min-w-0 items-center gap-1.5 text-note text-ink-muted">
              {#if p.payee}
                <span class="shrink-0 text-ink-secondary">@{p.payee}</span>
              {/if}
              {#each p.tags as tag (tag)}
                <span class="num shrink-0 rounded-[1.5px] bg-surface-subtle px-1 text-caption"
                  >#{tag}</span
                >
              {/each}
              {#if p.memo}
                <span class="truncate">{p.memo}</span>
              {/if}
            </div>
          {/if}
        </div>

        <!-- Amount -->
        <div
          class="ink-display num shrink-0 text-right text-section {hero.tone === 'positive'
            ? 'text-positive'
            : hero.tone === 'negative'
              ? 'text-negative'
              : 'text-ink-muted'}"
        >
          {hero.sign}{hero.intPart}{hero.fracPart}
          <span class="num ml-0.5 text-caption font-bold uppercase text-ink-muted"
            >{p.currency}</span
          >
        </div>

        <!-- Direct Posting Action Buttons -->
        <div class="flex shrink-0 items-center gap-1.5 pl-1">
          <button
            type="button"
            data-testid="posting-refund-btn-{idx}"
            onclick={() => ledger.openRefundTransaction(transaction, idx)}
            class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-paper px-2 py-1 text-note font-bold text-ink hover:border-exchange/60 hover:bg-exchange-soft hover:text-exchange"
          >
            <Icon name="refund" size={11.5} />
            <span>{t('Refund')}</span>
          </button>
          <button
            type="button"
            data-testid="posting-installment-btn-{idx}"
            onclick={() => ledger.openInstallmentPlan(transaction, idx)}
            class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-paper px-2 py-1 text-note font-bold text-ink hover:border-accent/60 hover:bg-accent-soft hover:text-accent"
          >
            <Icon name="calendar" size={11.5} />
            <span>{t('Installment')}</span>
          </button>
          <button
            type="button"
            data-testid="posting-repeat-btn-{idx}"
            onclick={() => ledger.openRepeatTransaction(transaction, idx)}
            class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-paper px-2 py-1 text-note font-bold text-ink hover:border-positive/60 hover:bg-positive-soft hover:text-positive"
          >
            <Icon name="repeat" size={11.5} />
            <span>{t('Repeat')}</span>
          </button>
        </div>
      </div>
    {/each}
  </div>
</ModalShell>
