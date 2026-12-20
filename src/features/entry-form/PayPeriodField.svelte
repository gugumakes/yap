<script lang="ts">
  import { t, currentLocale } from '../../lib/i18n/index.svelte';
  import { PAY_PERIOD_OPTIONS, type PayPeriodPreset, type PayPeriodUnit } from './postingActions';

  let {
    preset = $bindable<PayPeriodPreset>('monthly'),
    customEveryInput = $bindable<string>('2'),
    customUnit = $bindable<PayPeriodUnit>('weeks'),
    testIdPrefix,
    compact = false,
  }: {
    preset: PayPeriodPreset;
    customEveryInput: string;
    customUnit: PayPeriodUnit;
    testIdPrefix: 'repeat' | 'installment';
    compact?: boolean;
  } = $props();
</script>

<div class="flex flex-col gap-1">
  <span class="text-note font-medium text-ink-muted">{t('Pay Period')}</span>
  <div class="flex h-8 items-center {compact ? 'gap-1' : 'gap-1.5'}">
    <select
      data-testid="{testIdPrefix}-pay-period"
      aria-label={t('Pay period')}
      value={preset}
      onchange={(e) => (preset = e.currentTarget.value as PayPeriodPreset)}
      class="h-full min-w-0 flex-1 rounded-[1.5px] border border-border bg-slip text-body text-ink focus:border-accent focus:outline-none {compact
        ? 'px-2'
        : 'px-2.5'}"
    >
      {#each PAY_PERIOD_OPTIONS as opt (opt.value)}
        <option value={opt.value}>{t(opt.label)}</option>
      {/each}
    </select>
    {#if preset === 'custom'}
      <input
        data-testid="{testIdPrefix}-custom-every"
        type="text"
        inputmode="numeric"
        aria-label={t('Every N')}
        value={customEveryInput}
        oninput={(e) => (customEveryInput = e.currentTarget.value.replace(/[^\d]/g, ''))}
        class="num h-full rounded-[1.5px] border border-border bg-slip text-center text-body font-bold text-ink focus:border-accent focus:outline-none {compact
          ? 'w-11 px-1.5'
          : 'w-14 px-2'}"
      />
      <select
        data-testid="{testIdPrefix}-custom-unit"
        aria-label={t('Custom period unit')}
        value={customUnit}
        onchange={(e) => (customUnit = e.currentTarget.value as PayPeriodUnit)}
        class="h-full rounded-[1.5px] border border-border bg-slip text-ink focus:border-accent focus:outline-none {compact
          ? 'px-1.5 text-compact'
          : 'px-2 text-body'}"
      >
        <option value="days">{compact && currentLocale() === 'en-US' ? 'd' : t('days')}</option>
        <option value="weeks">{compact && currentLocale() === 'en-US' ? 'w' : t('weeks')}</option>
        <option value="months">{compact && currentLocale() === 'en-US' ? 'm' : t('months')}</option>
      </select>
    {/if}
  </div>
</div>
