<script lang="ts">
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import { t } from '../../lib/i18n/index.svelte';
  import { parsePostingAccountDisplay } from '../../lib/ledger/account';
  import { ledger } from '../../state/ledger.svelte';

  let {
    counterparties,
  }: {
    counterparties: readonly string[];
  } = $props();

  const knownOwners = $derived(ledger.knownOwners);
  const ownerEmojis = $derived(ledger.ownerEmojis);
</script>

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
