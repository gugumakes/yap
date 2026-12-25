<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { PostingDto, TransactionDto } from '../../api/types';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import { t } from '../../lib/i18n/index.svelte';
  import { parsePostingAccountDisplay } from '../../lib/ledger/account';
  import { formatHeroAmount } from '../../lib/ledger/currency';
  import { ledger } from '../../state/ledger.svelte';

  let {
    tx,
    selfPostings,
    accountName,
    counterparties,
    grouped,
    isExpandable,
    isExpanded,
    hideProject = null,
    showExpression = true,
    wrapText = false,
    fallback,
    detail,
    split,
    onLink = (link) => {
      void ledger.filterByLink(link);
    },
  }: {
    tx?: TransactionDto;
    selfPostings: readonly { posting: PostingDto }[];
    accountName: string;
    counterparties: readonly string[];
    grouped: boolean;
    isExpandable: boolean;
    isExpanded: boolean;
    hideProject?: string | null;
    showExpression?: boolean;
    wrapText?: boolean;
    fallback?: string;
    detail?: Snippet;
    split?: Snippet;
    onLink?: (link: string) => void;
  } = $props();

  const knownOwners = $derived(ledger.knownOwners);
  const ownerEmojis = $derived(ledger.ownerEmojis);
  const project = $derived(tx?.project && tx.project !== hideProject ? tx.project : null);
  const textStyle = $derived(wrapText ? '[overflow-wrap:anywhere]' : 'truncate');
  const sp = $derived(grouped ? undefined : selfPostings[0]);
  const tags = $derived(
    !tx
      ? []
      : grouped
        ? tx.tags
        : [...new Set([...tx.tags, ...selfPostings.flatMap((item) => item.posting.tags)])],
  );

  function formatSelfPostingPrimary(
    posting: { account: string; payee: string | null; memo: string | null },
    txMemo: string,
  ): string | null {
    if (posting.payee) return `@${posting.payee}`;
    if (posting.memo) return posting.memo;
    if (txMemo) return txMemo;
    if (posting.account !== accountName && posting.account.startsWith(`${accountName}:`)) {
      return posting.account.slice(accountName.length + 1);
    }
    return null;
  }

  const primaryLabel = $derived(
    !tx
      ? grouped && !fallback
        ? t('Journal Entry')
        : null
      : grouped
        ? tx.memo || t('Journal Entry')
        : sp
          ? formatSelfPostingPrimary(sp.posting, tx.memo)
          : tx.memo || null,
  );
  const exprHero = $derived(
    showExpression && sp ? formatHeroAmount(sp.posting.amount, sp.posting.currency) : null,
  );
  const txLinks = $derived(tx ? [...new Set(tx.postings.flatMap((p) => p.links ?? []))] : []);
</script>

<td class="px-2.5 py-2 align-top">
  {#if fallback}
    <span class="text-note text-ink-muted">{fallback}</span>
  {:else if primaryLabel || tx}
    <div class={wrapText ? 'min-w-0' : 'flex min-w-0 items-center gap-1.5'}>
      {#if primaryLabel}
        <span class="{textStyle} font-medium text-ink">{primaryLabel}</span>
        {#if tx?.memo && !grouped && (sp?.posting.payee || tx.memo !== primaryLabel)}
          <span class="{textStyle} text-note text-ink-secondary" class:ml-1={wrapText}
            >· {tx.memo}</span
          >
        {/if}
      {:else}
        <span class="num text-ink-muted/45">—</span>
      {/if}
      {#if isExpandable}
        <button
          type="button"
          class="num shrink-0 text-caption text-accent"
          class:ml-1={wrapText}
          aria-expanded={isExpanded}
          aria-label={isExpanded
            ? t('Collapse {0}', t('Journal Entry'))
            : t('Expand {0}', t('Journal Entry'))}>[{isExpanded ? '▴' : '▾'}]</button
        >
      {/if}
    </div>
  {/if}

  {#if (sp?.posting.memo && sp.posting.payee) || exprHero?.exprText || tags.length > 0 || project || txLinks.length > 0}
    <div class="mt-0.5 flex flex-wrap items-center gap-1.5 text-caption text-ink-muted">
      {#if sp?.posting.memo && sp.posting.payee}
        <span class={textStyle}>{sp.posting.memo}</span>
      {/if}
      {#if exprHero?.exprText}
        <span class="num truncate">({exprHero.exprText})</span>
      {/if}
      {#each txLinks as link (link)}
        <LinkBadge
          {link}
          size="sm"
          onclick={(e) => {
            e.stopPropagation();
            onLink(link);
          }}
        />
      {/each}
      {#each tags as tag (tag)}
        <span
          class="num rounded-[2px] border border-border bg-surface px-1 text-stamp text-ink-secondary"
          >#{tag}</span
        >
      {/each}
      {#if project}
        <span
          class="num inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-accent/45 bg-accent-soft/65 px-1 text-caption font-bold text-accent"
          >{project}</span
        >
      {/if}
    </div>
  {/if}
  {@render detail?.()}
</td>

{@render split?.()}

<td class="px-2.5 py-2 align-top">
  <div class="flex flex-col gap-0.5">
    {#each counterparties as accPath (accPath)}
      {@const accInfo = parsePostingAccountDisplay(accPath, knownOwners, ownerEmojis)}
      <button
        type="button"
        data-paid-from-account={accPath}
        onclick={(e) => {
          e.stopPropagation();
          void ledger.openAccountView(accPath);
        }}
        class="flex max-w-full items-center gap-1.5 text-left text-note text-ink-secondary hover:text-accent"
        title={t('Open {0}', accPath)}
      >
        <OwnerBadge info={accInfo} size="sm" emptyPlaceholder="none" />
        <span class="truncate">{accInfo.shortName}</span>
      </button>
    {/each}
  </div>
</td>
