<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { PostingDto, TransactionDto } from '../../api/types';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import { t } from '../../lib/i18n/index.svelte';
  import { formatHeroAmount } from '../../lib/ledger/currency';
  import { ledger } from '../../state/ledger.svelte';
  import StatementExpandToggle from './StatementExpandToggle.svelte';

  let {
    tx,
    selfPostings,
    accountName,
    grouped,
    isExpandable,
    isExpanded,
    hideProject = null,
    showExpression = true,
    wrapText = false,
    detail,
    onLink = (link) => {
      void ledger.filterByLink(link);
    },
  }: {
    tx: TransactionDto;
    selfPostings: readonly { posting: PostingDto }[];
    accountName: string;
    grouped: boolean;
    isExpandable: boolean;
    isExpanded: boolean;
    hideProject?: string | null;
    showExpression?: boolean;
    wrapText?: boolean;
    detail?: Snippet;
    onLink?: (link: string) => void;
  } = $props();

  const project = $derived(tx.project && tx.project !== hideProject ? tx.project : null);
  const textStyle = $derived(wrapText ? '[overflow-wrap:anywhere]' : 'truncate');
  const sp = $derived(grouped ? undefined : selfPostings[0]);
  const tags = $derived(
    grouped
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
    grouped
      ? tx.memo || t('Journal Entry')
      : sp
        ? formatSelfPostingPrimary(sp.posting, tx.memo)
        : tx.memo || null,
  );
  const exprHero = $derived(
    showExpression && sp ? formatHeroAmount(sp.posting.amount, sp.posting.currency) : null,
  );
  const txLinks = $derived([...new Set(tx.postings.flatMap((p) => p.links ?? []))]);
</script>

<td class="px-2.5 py-2 align-top">
  <div class={wrapText ? 'min-w-0' : 'flex min-w-0 items-center gap-1.5'}>
    {#if primaryLabel}
      <span class="{textStyle} font-medium text-ink">{primaryLabel}</span>
      {#if !grouped && tx.memo && (sp?.posting.payee || tx.memo !== primaryLabel)}
        <span class="{textStyle} text-note text-ink-secondary" class:ml-1={wrapText}
          >· {tx.memo}</span
        >
      {/if}
    {:else}
      <span class="num text-ink-muted/45">—</span>
    {/if}
    {#if isExpandable}
      <StatementExpandToggle expanded={isExpanded} spaced={wrapText} />
    {/if}
  </div>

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
