<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { ProjectBudgetSummaryDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { fmt, stamp } from './budgetSeries';

  let {
    project,
    count,
    folded,
    selected,
    selectedCurrency,
    mutationsLocked,
    onFold,
    onEditProject,
    onCloseProject,
    onReopenProject,
    onNewEnvelope,
  }: {
    project: ProjectBudgetSummaryDto | null;
    count: number;
    folded: boolean;
    selected: boolean;
    selectedCurrency: string | null;
    mutationsLocked: boolean;
    onFold: () => void;
    onEditProject: () => void;
    onCloseProject: () => void;
    onReopenProject: () => void;
    onNewEnvelope: () => void;
  } = $props();

  const name = $derived(project?.name ?? t('General'));
  const currencies = $derived(
    project?.currencies.filter((c) => !selectedCurrency || c.currency === selectedCurrency) ?? [],
  );
  const caps = $derived(currencies.filter((c) => c.capTarget !== null));
  const dates = $derived(
    [project?.startDate, project?.endDate]
      .filter(Boolean)
      .map((d) => stamp(d!, true))
      .join(' – '),
  );

  let showSummary = $state(false);
</script>

<div data-testid={project && selected ? 'project-budget-header' : undefined}>
  <div class="heading">
    <button
      class="fold"
      type="button"
      data-testid={project ? `scope-project-${name}` : 'scope-general'}
      aria-expanded={!folded}
      onclick={onFold}
    >
      <Icon name={folded ? 'chevron-right' : 'chevron-down'} size={13} />
      <span>{name}</span><small>{count}</small>
    </button>
    {#if project && project.status !== 'active'}<small>{t(project.status)}</small>{/if}
    {#if dates}<small class="dates">{dates}</small>{/if}
    <div class="actions">
      {#if project}
        <button
          type="button"
          class="square"
          title={t('Project totals')}
          aria-label={t('Project totals for {0}', name)}
          aria-expanded={showSummary}
          onclick={() => (showSummary = !showSummary)}
        >
          <Icon name="scale" size={14} />
        </button>
        <button
          type="button"
          class="square"
          title={t('Edit project and caps')}
          aria-label={t('Edit {0}', name)}
          data-testid={selected ? 'edit-project-btn' : undefined}
          disabled={mutationsLocked}
          onclick={onEditProject}
        >
          <Icon name="edit" size={14} />
        </button>
        {#if project.status === 'active'}
          <button
            type="button"
            class="square"
            title={t('Close project')}
            aria-label={t('Close {0}', name)}
            data-testid={selected ? 'close-project-btn' : undefined}
            disabled={mutationsLocked}
            onclick={onCloseProject}
          >
            <Icon name="check-circle" size={14} />
          </button>
        {:else}
          <button
            type="button"
            class="square"
            title={t('Reopen project')}
            aria-label={t('Reopen {0}', name)}
            data-testid={selected ? 'reopen-project-btn' : undefined}
            disabled={mutationsLocked}
            onclick={onReopenProject}
          >
            <Icon name="refresh" size={14} />
          </button>
        {/if}
      {/if}
      <button
        type="button"
        class="add"
        aria-label={t('Add envelope to {0}', name)}
        disabled={mutationsLocked}
        onclick={onNewEnvelope}
      >
        <Icon name="plus" size={15} /><span>{t('Envelope')}</span>
      </button>
    </div>
  </div>
  {#if showSummary && project}
    <div class="summary">
      {#if project.description}<p>{project.description}</p>{/if}
      {#each currencies as c (c.currency)}
        <div class="totals" data-testid={`project-cap-card-${c.currency}`}>
          <b>{c.currency}</b>
          <span>{t('Assigned {0}', fmt(c.assignedTotal, c.currency))}</span>
          <span>{t('Spent {0}', fmt(c.activityTotal, c.currency))}</span>
          <span>{t('Reserved {0}', fmt(c.reservedTotal, c.currency))}</span>
          <span>{t('Available {0}', fmt(c.availableTotal, c.currency))}</span>
          <span>{t('Scheduled {0}', fmt(c.scheduledTotal, c.currency))}</span>
        </div>
      {:else}
        <p>{t('No budget activity.')}</p>
      {/each}
    </div>
  {/if}
  {#if !folded && caps.length}
    <div class="caps">
      {t('Assigned / cap')}
      {#each caps as c (c.currency)}
        <span>{c.currency} {fmt(c.assignedTotal, c.currency)} / {fmt(c.capTarget, c.currency)}</span
        >
      {/each}
    </div>
  {/if}
</div>

<style>
  .heading,
  .actions,
  button,
  .caps,
  .totals {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .heading {
    min-height: 46px;
  }
  button {
    cursor: pointer;
    min-height: 28px;
    gap: 7px;
    font-weight: bold;
  }
  button:is(:hover, :focus-visible),
  button[aria-expanded='true'].square {
    color: var(--accent-primary);
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .fold {
    min-width: 0;
    text-align: left;
    overflow-wrap: anywhere;
    font-size: 17px;
  }
  small,
  .caps,
  .summary {
    color: var(--text-muted);
    font-size: 12px;
    font-weight: 400;
  }
  .fold small {
    margin: 2px 0 0 2px;
  }
  .actions {
    margin-left: auto;
    gap: 3px;
    flex-shrink: 0;
  }
  .square {
    color: var(--text-muted);
    justify-content: center;
    width: 26px;
  }
  .add {
    margin-left: 6px;
    gap: 4px;
    color: var(--accent-primary);
    font-size: 12.5px;
  }
  .add:hover {
    text-decoration: underline;
  }
  .summary,
  .caps {
    margin: -4px 0 12px 19px;
    overflow-wrap: anywhere;
  }
  .caps,
  .totals {
    flex-wrap: wrap;
    gap: 4px 16px;
  }
  .summary {
    padding: 8px 10px;
    border-left: 2px solid var(--border-strong);
    background: var(--bg-slip);
  }
  @media (max-width: 1199px) {
    .heading {
      gap: 8px;
    }
    .dates {
      font-size: 11px;
    }
    .fold {
      font-size: 15px;
    }
    .add {
      min-width: 26px;
      justify-content: center;
    }
    .add span {
      display: none;
    }
  }
  @media (max-width: 960px) {
    .dates {
      display: none;
    }
  }
  @media (max-width: 740px) {
    .heading {
      gap: 5px;
      flex-wrap: wrap;
      padding-block: 3px;
    }
    button {
      min-height: 44px;
    }
    .actions {
      gap: 0;
    }
    .square,
    .add {
      width: 40px;
      margin-left: 0;
    }
  }
</style>
