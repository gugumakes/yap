<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import type { TxStatus } from '../../api/types';

  let {
    status = $bindable<TxStatus>('cleared'),
    title = undefined,
    compact = false,
  }: {
    status: TxStatus;
    title?: string;
    compact?: boolean;
  } = $props();
</script>

<button
  type="button"
  onclick={() => (status = status === 'cleared' ? 'pending' : 'cleared')}
  class="num inline-flex items-center gap-1.5 rounded-[1.5px] border border-dashed px-2 py-0.5 font-bold uppercase tracking-[0.06em] {compact
    ? 'text-caption'
    : 'text-note'} {status === 'cleared'
    ? 'border-positive/55 bg-positive-soft text-positive'
    : 'border-warning/55 bg-warning-soft text-warning'}"
  {title}
>
  <span class="h-[5px] w-[5px] rounded-[1px] {status === 'cleared' ? 'bg-positive' : 'bg-warning'}"
  ></span>
  {status === 'cleared' ? t('Cleared') : t('Pending')}
</button>
