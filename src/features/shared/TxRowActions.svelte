<script lang="ts">
  import type { TransactionDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { ledger } from '../../state/ledger.svelte';

  let {
    tx,
    iconSize = 11,
    includeTestId = false,
  }: {
    tx: TransactionDto;
    iconSize?: number;
    includeTestId?: boolean;
  } = $props();
</script>

<button
  type="button"
  onclick={(e) => {
    e.stopPropagation();
    ledger.openEditTransaction(tx);
  }}
  disabled={ledger.isMutationsLocked}
  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
  aria-label="Edit transaction"
  title="Edit transaction (Enter / E)"
>
  <Icon name="edit" size={iconSize} />
</button>
<button
  type="button"
  onclick={(e) => {
    e.stopPropagation();
    ledger.openDuplicateTransaction(tx);
  }}
  disabled={ledger.isMutationsLocked}
  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
  aria-label="Duplicate transaction"
  title="Duplicate transaction (D)"
>
  <Icon name="copy" size={iconSize} />
</button>
<button
  type="button"
  data-testid={includeTestId ? `tx-posting-actions-btn-${tx.id}` : undefined}
  onclick={(e) => {
    e.stopPropagation();
    ledger.openPostingActions(tx);
  }}
  disabled={ledger.isMutationsLocked}
  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-accent disabled:opacity-40"
  aria-label="Refund / Installment / Repeat"
  title="Refund / Installment / Repeat (R)"
>
  <Icon name="split" size={iconSize} />
</button>
<button
  type="button"
  onclick={(e) => {
    e.stopPropagation();
    void ledger.removeTransaction(tx.id);
  }}
  disabled={ledger.isMutationsLocked}
  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-negative disabled:opacity-40"
  aria-label="Delete transaction"
  title="Delete transaction"
>
  <Icon name="trash" size={iconSize} />
</button>
