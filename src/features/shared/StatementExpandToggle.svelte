<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';

  let {
    expanded,
    spaced = false,
  }: {
    expanded: boolean;
    spaced?: boolean;
  } = $props();
</script>

<button
  type="button"
  class="num shrink-0 text-caption text-accent"
  class:ml-1={spaced}
  aria-expanded={expanded}
  aria-label={expanded
    ? t('Collapse {0}', t('Journal Entry'))
    : t('Expand {0}', t('Journal Entry'))}>[{expanded ? '▴' : '▾'}]</button
>
