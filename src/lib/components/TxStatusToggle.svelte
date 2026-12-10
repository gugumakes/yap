<script lang="ts">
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
  class="num inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-0.5 font-semibold uppercase tracking-wider transition-colors {compact
    ? 'text-[10px]'
    : 'text-[10.5px]'} {status === 'cleared'
    ? 'border-positive/35 bg-positive-soft text-positive'
    : 'border-warning/35 bg-warning-soft text-warning'}"
  {title}
>
  <span class="h-1.5 w-1.5 rounded-[1px] {status === 'cleared' ? 'bg-positive' : 'bg-warning'}"
  ></span>
  {status === 'cleared' ? 'Cleared' : 'Pending'}
</button>
