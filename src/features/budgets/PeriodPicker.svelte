<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { periodLabel, type envelopePeriods, type PeriodScope } from './envelopePeriods';
  let {
    timeline,
    scope,
    changeView,
    isCurrent,
  }: {
    timeline: ReturnType<typeof envelopePeriods>;
    scope: PeriodScope;
    changeView: (view: PeriodScope, date?: string | null) => void;
    isCurrent: boolean;
  } = $props();
  const modes = $derived([
    ['period', t('Period')],
    ['history', t('To date')],
    ['all', t('All periods')],
  ] as const);
</script>

<div class="periodbar">
  <div class="modes" role="group" aria-label={t('Envelope range')}>
    {#each modes as [mode, label]}
      <button aria-pressed={scope === mode} onclick={() => changeView(mode)}>{label}</button>
    {/each}
  </div>
  <div class="dates" role="group" aria-label={t('Period navigation')}>
    {#if scope === 'period'}
      <button
        class="prev"
        aria-label={t('Previous period')}
        disabled={!timeline.previous}
        onclick={() => changeView('period', timeline.previous)}
        ><Icon name="chevron-left" size={14} /></button
      >
      <label class="jump" title={t('Jump to period')}>
        <Icon name="calendar" size={13} />
        {periodLabel(timeline.from, timeline.to)}
        <input
          type="date"
          aria-label={t('Jump to period')}
          min={timeline.start}
          value={timeline.from}
          onchange={(e) => {
            const d = e.currentTarget.value;
            if (d && e.currentTarget.validity.valid) changeView('period', d);
          }}
        />
      </label>
      <button
        class="next"
        aria-label={t('Next period')}
        disabled={!timeline.next}
        onclick={() => changeView('period', timeline.next)}
        ><Icon name="chevron-right" size={14} /></button
      >
    {:else}
      <strong>{periodLabel(timeline.from, timeline.to)}</strong>
    {/if}
    {#if !isCurrent}<button class="plain accent" onclick={() => changeView('period', null)}
        >{t('Current')}</button
      >{/if}
  </div>
</div>

<style>
  button {
    display: flex;
    align-items: center;
    background: var(--bg-slip);
    line-height: 1.35;
    font-weight: bold;
  }
  button:disabled {
    opacity: 0.45;
  }
  button:not(:disabled):hover {
    text-decoration: underline;
  }
  button.plain {
    background: none;
    color: var(--accent-primary);
  }
  .periodbar,
  .dates,
  .modes,
  .jump {
    display: flex;
    align-items: center;
  }
  .periodbar {
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 10px;
    padding-bottom: 15px;
  }
  .modes,
  .jump,
  .dates button:not(.plain) {
    border: 1px solid var(--border-default);
  }
  .periodbar button,
  .jump {
    font-size: 12px;
    padding: 5px 10px;
    min-height: 29px;
    border-radius: 0;
  }
  .modes button {
    border: 0;
  }
  .modes button + button {
    border-left: 1px solid var(--border-default);
  }
  .modes [aria-pressed='true'] {
    background: var(--text-primary);
    color: var(--bg-slip);
  }
  .dates {
    font-size: 12px;
    flex-wrap: wrap;
  }
  .dates button:not(.plain) {
    padding: 4px 7px;
  }
  .jump {
    position: relative;
    cursor: pointer;
    gap: 8px;
    margin-inline: -1px;
    font-weight: bold;
    color: var(--text-primary);
  }
  .jump:hover,
  .jump:focus-within {
    color: var(--accent-primary);
    outline: 1px solid currentColor;
  }
  .jump input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }
  .jump input::-webkit-calendar-picker-indicator {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    cursor: pointer;
  }
</style>
