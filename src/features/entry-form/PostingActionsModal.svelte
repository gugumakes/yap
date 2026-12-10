<script lang="ts">
  import type { TransactionDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import { parsePostingAccountDisplay, rootBarClass } from '../../lib/ledger/account';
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
  ariaLabel="Posting Actions"
  testId="posting-actions-modal"
  maxWidthClass="max-w-3xl"
  dialogClass="flex max-h-[82vh] flex-col rounded border border-border-strong bg-surface shadow-xl outline-none"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  focusDialogOnMount={true}
  onClose={() => ledger.closeModal(modalSeq)}
>
  <!-- Header -->
  <div class="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
    <div class="flex min-w-0 items-center gap-2">
      <span
        class="num shrink-0 rounded-[2px] border border-border bg-surface-subtle px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider text-ink-muted"
      >
        POSTINGS
      </span>
      <span class="num shrink-0 text-[11.5px] font-semibold text-ink-secondary">
        {transaction.date}
      </span>
      {#if transaction.memo}
        <span class="truncate text-[13px] font-semibold text-ink" title={transaction.memo}>
          {transaction.memo}
        </span>
      {/if}
    </div>

    <button
      type="button"
      onclick={() => ledger.closeModal(modalSeq)}
      class="rounded-[3px] border border-transparent p-1 text-ink-muted hover:border-border hover:bg-surface-hover hover:text-ink"
      aria-label="Close modal"
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <!-- Single-select Posting Rows (no checkboxes, direct inline action buttons) -->
  <div class="flex-1 divide-y divide-border/80 overflow-y-auto bg-surface">
    {#each businessPostings as p, idx (idx)}
      {@const accInfo = parsePostingAccountDisplay(p.account, knownOwners, ownerEmojis)}
      {@const hero = formatHeroAmount(p.amount, p.currency)}
      <div
        data-testid="posting-action-row-{idx}"
        class="flex items-center gap-2.5 px-4 py-2.5 transition-colors hover:bg-surface-subtle/45"
      >
        <span class="h-[22px] w-[2.5px] shrink-0 rounded-full {rootBarClass(accInfo.rootType)}"
        ></span>

        {#if hasOwnerColumn}
          <OwnerBadge info={accInfo} size="md" />
        {/if}

        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="num truncate text-[12px] font-semibold text-ink" title={p.account}>
              {p.account}
            </span>
            {#each p.links ?? [] as link (link)}
              <LinkBadge {link} size="sm" />
            {/each}
          </div>
          {#if p.payee || p.memo || p.tags.length > 0}
            <div class="flex min-w-0 items-center gap-1.5 text-[10.5px] text-ink-muted">
              {#if p.payee}
                <span class="shrink-0 font-medium text-ink-secondary">@{p.payee}</span>
              {/if}
              {#each p.tags as tag (tag)}
                <span class="num shrink-0 rounded bg-surface-subtle px-1 text-[9.5px]">#{tag}</span>
              {/each}
              {#if p.memo}
                <span class="truncate">{p.memo}</span>
              {/if}
            </div>
          {/if}
        </div>

        <!-- Amount -->
        <div
          class="num shrink-0 text-right text-[14px] font-bold {hero.tone === 'positive'
            ? 'text-positive'
            : hero.tone === 'negative'
              ? 'text-negative'
              : 'text-ink-muted'}"
        >
          {hero.sign}{hero.intPart}{hero.fracPart}
          <span class="ml-0.5 text-[9.5px] font-semibold uppercase text-ink-muted"
            >{p.currency}</span
          >
        </div>

        <!-- Direct Posting Action Buttons -->
        <div class="flex shrink-0 items-center gap-1.5 pl-1">
          <button
            type="button"
            data-testid="posting-refund-btn-{idx}"
            onclick={() => ledger.openRefundTransaction(transaction, idx)}
            class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:border-exchange/50 hover:bg-exchange-soft hover:text-exchange"
          >
            <Icon name="refund" size={11.5} />
            <span>Refund</span>
          </button>
          <button
            type="button"
            data-testid="posting-installment-btn-{idx}"
            onclick={() => ledger.openInstallmentPlan(transaction, idx)}
            class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
          >
            <Icon name="calendar" size={11.5} />
            <span>Installment</span>
          </button>
          <button
            type="button"
            data-testid="posting-repeat-btn-{idx}"
            onclick={() => ledger.openRepeatTransaction(transaction, idx)}
            class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:border-positive/50 hover:bg-positive-soft hover:text-positive"
          >
            <Icon name="repeat" size={11.5} />
            <span>Repeat</span>
          </button>
        </div>
      </div>
    {/each}
  </div>
</ModalShell>
