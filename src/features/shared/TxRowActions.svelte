<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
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
  aria-label={t('Edit transaction')}
  title={t('Edit transaction (Enter / E)')}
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
  aria-label={t('Duplicate transaction')}
  title={t('Duplicate transaction (D)')}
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
  aria-label={t('Refund / Installment / Repeat')}
  title={t('Refund / Installment / Repeat (R)')}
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
  aria-label={t('Delete transaction')}
  title={t('Delete transaction')}
>
  <Icon name="trash" size={iconSize} />
</button>
