<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { AccountRootType, TransactionDto } from '../../api/types';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import { t } from '../../lib/i18n/index.svelte';
  import { parsePostingAccountDisplay } from '../../lib/ledger/account';
  import { formatHeroAmount } from '../../lib/ledger/currency';
  import { ledger } from '../../state/ledger.svelte';
  import type { AnalyzedAccountTx } from './accountAnalysis';

  let {
    tx,
    analyzed,
    accountName,
    rootType,
    isExpandable,
    isExpanded,
    activity,
    detail,
    onLink = (link) => ledger.filterByLink(link),
  }: {
    tx: TransactionDto;
    analyzed: AnalyzedAccountTx;
    accountName: string;
    rootType: AccountRootType;
    isExpandable: boolean;
    isExpanded: boolean;
    activity?: { project: string | null; paymentAccounts: string[]; postingCount: number };
    detail?: Snippet;
    onLink?: (link: string) => void;
  } = $props();

  const knownOwners = $derived(ledger.knownOwners);
  const ownerEmojis = $derived(ledger.ownerEmojis);
  const project = $derived(tx.project === activity?.project ? null : tx.project);
  const textStyle = $derived(activity ? '[overflow-wrap:anywhere]' : 'truncate');
  const flowCounterparties = $derived(
    activity?.paymentAccounts.length
      ? activity.paymentAccounts
      : getFlowCounterpartyAccounts(analyzed),
  );
  const selfPostings = $derived(analyzed.selfPostings);
  const grouped = $derived((activity?.postingCount ?? selfPostings.length) > 1);
  const tags = $derived(
    activity && !grouped
      ? [...new Set([...tx.tags, ...selfPostings.flatMap((item) => item.posting.tags)])]
      : tx.tags,
  );

  function getFlowCounterpartyAccounts(analyzed: AnalyzedAccountTx): string[] {
    const preferred =
      rootType === 'expenses'
        ? analyzed.otherPostings.filter((o) => o.exactAmount.mantissa < 0n)
        : analyzed.otherPostings.filter((o) => o.exactAmount.mantissa > 0n);
    const list = preferred.length > 0 ? preferred : analyzed.otherPostings;
    const seen = new Set<string>();
    const accounts: string[] = [];
    for (const item of list) {
      if (!seen.has(item.posting.account)) {
        seen.add(item.posting.account);
        accounts.push(item.posting.account);
      }
    }
    return accounts;
  }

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
  const sp = $derived(grouped ? undefined : selfPostings[0]);
  const primaryLabel = $derived(
    grouped
      ? tx.memo || t('Journal Entry')
      : sp
        ? formatSelfPostingPrimary(sp.posting, tx.memo)
        : activity
          ? tx.memo
          : null,
  );
  const exprHero = $derived(sp ? formatHeroAmount(sp.posting.amount, sp.posting.currency) : null);
  const txLinks = $derived([...new Set(tx.postings.flatMap((p) => p.links ?? []))]);
</script>

<td class="px-2.5 py-2 align-top">
  <div class={activity ? 'min-w-0' : 'flex min-w-0 items-center gap-1.5'}>
    {#if primaryLabel}
      <span class="{textStyle} font-medium text-ink">{primaryLabel}</span>
      {#if tx.memo && (sp?.posting.payee || (activity && tx.memo !== primaryLabel))}
        <span class="{textStyle} text-note text-ink-secondary" class:ml-1={!!activity}
          >· {tx.memo}</span
        >
      {/if}
    {:else}
      <span class="num text-ink-muted/45">—</span>
    {/if}
    {#if isExpandable && (activity || grouped)}
      <button
        type="button"
        class="num ml-1 shrink-0 text-caption text-accent"
        aria-expanded={isExpanded}
        aria-label={isExpanded
          ? t('Collapse {0}', t('Journal Entry'))
          : t('Expand {0}', t('Journal Entry'))}>[{isExpanded ? '▴' : '▾'}]</button
      >
    {:else if isExpandable}
      <span class="num shrink-0 text-caption text-accent">[{isExpanded ? '▴' : '▾'}]</span>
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
            void onLink(link);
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

{#if !activity}
  <td class="whitespace-nowrap px-2 py-2 text-center align-top">
    {#if analyzed.topology === 'pool-m-n'}
      <span
        class="num inline-flex items-center rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-caption font-bold text-exchange"
        data-testid="mn-pool-badge"
        title={t(
          'M:N balanced pool ({0} sources → {1} allocations) · click row to inspect',
          analyzed.sources.length,
          analyzed.allocations.length,
        )}
      >
        {analyzed.sources.length}→{analyzed.allocations.length}
      </span>
    {:else if analyzed.topology === 'fx-exchange'}
      <span
        class="num inline-flex items-center rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-caption font-bold text-exchange"
        title={t('Multi-currency exchange · click row to inspect')}
      >
        {t('FX')}
      </span>
    {:else if analyzed.topology === 'star-1-n' || analyzed.topology === 'multi-self-1-other'}
      <span
        class="num inline-flex items-center rounded-[2px] border border-border bg-surface-subtle px-1.5 py-0.2 text-caption font-semibold text-ink-secondary"
        title={t(
          'Split transaction ({0} → {1}) · click row to inspect',
          analyzed.sources.length,
          analyzed.allocations.length,
        )}
      >
        {analyzed.sources.length}→{analyzed.allocations.length}
      </span>
    {:else}
      <span class="num text-caption text-ink-muted/40">—</span>
    {/if}
  </td>
{/if}

<td class="px-2.5 py-2 align-top">
  <div class="flex flex-col gap-0.5">
    {#each flowCounterparties as accPath (accPath)}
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
