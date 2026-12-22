<script lang="ts">
  import { restoreScroll } from '../../state/viewSnapshots';
  import { ledger } from '../../state/ledger.svelte';
  import { t } from '../../lib/i18n/index.svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import type { Snippet } from 'svelte';
  import type {
    BudgetEnvelopeEvaluationDto,
    CurrencyBudgetPoolDto,
    ProjectBudgetSummaryDto,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import EnvelopeCard from './EnvelopeCard.svelte';
  import ProjectBudgetHeader from './ProjectBudgetHeader.svelte';

  let {
    projects,
    budgetStartDate,
    asOfDate,
    envelopes,
    pools,
    selectedProject,
    selectedCurrency,
    mutationsLocked,
    payments,
    onOpen,
    onSelectScope,
    onNewEnvelope,
    onNewProject,
    onEditProject,
    onCloseProject,
    onReopenProject,
  }: {
    projects: ProjectBudgetSummaryDto[];
    budgetStartDate: string | null;
    asOfDate: string;
    envelopes: BudgetEnvelopeEvaluationDto[];
    pools: CurrencyBudgetPoolDto[];
    selectedProject: string | null;
    selectedCurrency: string | null;
    mutationsLocked: boolean;
    payments: Snippet;
    onOpen: (env: BudgetEnvelopeEvaluationDto) => void;
    onSelectScope: (project: string | null) => void;
    onNewEnvelope: (project: string | null, catchAllCurrency?: string) => void;
    onNewProject: () => void;
    onEditProject: (project: ProjectBudgetSummaryDto) => void;
    onCloseProject: (project: ProjectBudgetSummaryDto) => void;
    onReopenProject: (project: ProjectBudgetSummaryDto) => void;
  } = $props();

  let query = $state('');
  let showArchived = $state(false);
  let book: HTMLElement;
  const sections = $derived([
    t('Current'),
    t('Outside budget period'),
    t('Closed projects'),
  ] as const);
  function sectionFor(project: ProjectBudgetSummaryDto | null) {
    if (!project) return 0;
    if (project.status !== 'active') return 2;
    if (
      (project.startDate && project.startDate > asOfDate) ||
      (budgetStartDate &&
        (asOfDate < budgetStartDate || (project.endDate && project.endDate < budgetStartDate)))
    )
      return 1;
    return 0;
  }
  const overrides = new SvelteMap<string | null, { section: number; folded: boolean }>();
  const searchFolded = new SvelteSet<string | null>();
  ledger.viewSnapshots.track(
    'envelopes',
    () => ({
      query,
      showArchived,
      overrides: [...overrides],
      searchFolded: [...searchFolded],
      top: book.scrollTop,
    }),
    (state) => {
      ({ query, showArchived } = state);
      overrides.clear();
      for (const [key, value] of state.overrides) overrides.set(key, value);
      searchFolded.clear();
      for (const key of state.searchFolded) searchFolded.add(key);
      void restoreScroll(book, state.top);
    },
  );
  const needle = $derived(query.trim().toLowerCase());

  const groups = $derived.by(() => {
    const buckets = new Map<string | null, BudgetEnvelopeEvaluationDto[]>();
    for (const env of envelopes) {
      if (
        (!showArchived && env.archived) ||
        (selectedCurrency && selectedCurrency !== env.currency)
      )
        continue;
      const bucket = buckets.get(env.project) ?? [];
      bucket.push(env);
      buckets.set(env.project, bucket);
    }
    return [null, ...projects]
      .flatMap((project) => {
        const name = project?.name ?? null;
        const match = (name ?? t('General')).toLowerCase().includes(needle);
        const rows = (buckets.get(name) ?? []).filter(
          (env) =>
            match ||
            [env.name, env.currency, ...env.categories].join(' ').toLowerCase().includes(needle),
        );
        if ((!match || selectedCurrency) && !rows.length) return [];
        const catchAll = pools.find(
          (pool) =>
            (!selectedCurrency || selectedCurrency === pool.currency) &&
            pool.unbudgetedItems.some((item) => item.project === name) &&
            !buckets
              .get(name)
              ?.some((e) => !e.archived && e.currency === pool.currency && e.matchAllOutflows),
        )?.currency;
        const section = sectionFor(project);
        return [{ project, name, rows, catchAll, section }];
      })
      .sort((a, b) => a.section - b.section);
  });
  type Group = (typeof groups)[number];
  function isFolded({ name, section }: Group) {
    if (needle) return searchFolded.has(name);
    const override = overrides.get(name);
    return override?.section === section ? override.folded : section !== 0;
  }
  function setFolded({ name, section }: Group, folded: boolean) {
    if (!needle) overrides.set(name, { section, folded });
    else if (folded) searchFolded.add(name);
    else searchFolded.delete(name);
  }
  const canFold = $derived(groups.some((g) => !isFolded(g)));
  function foldAll() {
    const fold = canFold;
    for (const group of groups) setFolded(group, fold);
  }
  function toggle(group: Group) {
    onSelectScope(group.name);
    setFolded(group, !isFolded(group));
  }
  export function visibleIds() {
    return groups.flatMap((group) => (isFolded(group) ? [] : group.rows.map((env) => env.id)));
  }
  export function focusCard(id: number) {
    const button = book.querySelector<HTMLButtonElement>(`[data-envelope-id="${id}"]`);
    if (button) {
      button.focus({ preventScroll: true });
      button.scrollIntoView?.({ block: 'nearest' });
    }
  }
  function step(env: BudgetEnvelopeEvaluationDto, dir: number) {
    const ids = visibleIds();
    const id = ids[ids.indexOf(env.id) + dir];
    if (id !== undefined) focusCard(id);
  }
  export function reveal(project: string | null) {
    query = '';
    const section = sectionFor(projects.find((p) => p.name === project) ?? null);
    overrides.set(project, { section, folded: false });
  }
</script>

<div class="toolbar">
  <h1 class="ink-display">{t('Envelopes')}</h1>
  <label class="finder">
    <Icon name="search" size={14} />
    {t('Find')}
    <input
      type="search"
      aria-label={t('Find project or envelope')}
      placeholder={t('Project or envelope')}
      bind:value={query}
      oninput={() => {
        searchFolded.clear();
        book.scrollTop = 0;
      }}
    />
  </label>
  {#if envelopes.some((e) => e.archived)}
    <label class="archived"
      ><input
        type="checkbox"
        data-testid="toggle-archived-envelopes"
        bind:checked={showArchived}
      />{t('Archived')}</label
    >
  {/if}
  <button type="button" class="plain" onclick={foldAll} disabled={!groups.length}
    >{canFold ? t('Collapse all') : t('Expand all')}</button
  >
  <button
    type="button"
    disabled={mutationsLocked}
    data-testid="new-project-btn"
    onclick={onNewProject}><Icon name="plus" size={14} />{t('Project')}</button
  >
  <button
    type="button"
    disabled={mutationsLocked}
    data-testid="new-envelope-btn"
    class="primary"
    onclick={() => onNewEnvelope(selectedProject)}
    ><Icon name="plus" size={14} /> {t('New envelope')}</button
  >
</div>
<div class="legend" aria-label={t('Envelope amounts')}>
  <span><i class="spent"></i>{t('Spent')}</span>
  <span><i class="assigned"></i>{t('Assigned')}</span>
  <span><i class="target"></i>{t('Target')}</span>
  {@render payments()}
  <span class="available">{t('Available')}</span>
</div>

<section
  bind:this={book}
  data-testid="envelope-table-section"
  aria-label={t('Budget envelopes')}
  class="book"
>
  {#each groups as group, index (group.name)}
    {@const { name, project, rows, catchAll } = group}
    {@const closed = isFolded(group)}
    {#if group.section && groups[index - 1]?.section !== group.section}
      <h2 class="section-title">{sections[group.section]}</h2>
    {/if}
    <section class="project" class:closed>
      <ProjectBudgetHeader
        {project}
        count={rows.length}
        folded={closed}
        selected={selectedProject === name}
        {selectedCurrency}
        {mutationsLocked}
        onFold={() => toggle(group)}
        onEditProject={() => onEditProject(project!)}
        onCloseProject={() => onCloseProject(project!)}
        onReopenProject={() => onReopenProject(project!)}
        onNewEnvelope={() => onNewEnvelope(name)}
      />
      {#if !closed}
        <div class="slips">
          {#each rows as env (env.id)}
            <EnvelopeCard {env} onOpen={() => onOpen(env)} onStep={(dir) => step(env, dir)} />
          {:else}
            <button
              type="button"
              class="add"
              onclick={() => onNewEnvelope(name)}
              disabled={mutationsLocked}
            >
              <Icon name="plus" size={14} />{t('Add first envelope')}
            </button>
          {/each}
        </div>
        {#if catchAll && !needle}
          <button
            type="button"
            class="add catch-all"
            disabled={mutationsLocked}
            data-testid="create-catchall-envelope-btn"
            onclick={() => onNewEnvelope(name, catchAll)}
          >
            <Icon name="plus" size={12} />{t('Create catch-all ({0})', catchAll)}
          </button>
        {/if}
      {/if}
    </section>
  {:else}
    <p class="empty">{t('No matching projects or envelopes.')}</p>
  {/each}
</section>

<style>
  .toolbar,
  .finder,
  .toolbar button,
  .archived,
  .legend,
  .legend > span,
  .add {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .toolbar {
    padding: 12px var(--gutter) 6px;
    gap: 10px;
    flex-wrap: wrap;
  }
  h1 {
    font-size: 21px;
    line-height: 1.18;
    padding-top: 3px;
  }
  button {
    font-size: 12.5px;
    cursor: pointer;
    font-weight: bold;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .toolbar button,
  .finder {
    min-height: 31px;
    padding: 0 10px;
    white-space: nowrap;
    border: 1px solid var(--border-default);
    background: var(--bg-slip);
    border-radius: 2px;
  }
  .toolbar button:hover:not(:disabled) {
    border-color: var(--border-strong);
    background: var(--bg-surface-hover);
  }
  .toolbar button.primary {
    background: var(--text-primary);
    color: var(--bg-slip);
    border-color: transparent;
  }
  .toolbar button.primary:hover:not(:disabled) {
    background: var(--text-secondary);
  }
  .toolbar button.plain {
    border-color: transparent;
    background: none;
  }
  .finder,
  .archived {
    font-size: 12px;
    color: var(--text-muted);
  }
  .finder {
    gap: 8px;
    margin-left: 6px;
    width: clamp(154px, 18vw, 267px);
    margin-right: auto;
    min-width: 0;
  }
  .finder:focus-within {
    outline: 1px solid var(--accent-primary);
  }
  .finder input {
    width: 100%;
    min-width: 0;
    padding: 0;
    border: 0;
    min-height: 26px;
    color: var(--text-primary);
    outline: none;
  }
  .finder input::placeholder {
    color: var(--text-muted);
  }
  .archived {
    gap: 4px;
    cursor: pointer;
  }
  .legend {
    gap: 23px;
    padding: 6px var(--gutter) 11px;
    border-bottom: 3px double var(--border-strong);
    font-size: 12px;
    color: var(--text-secondary);
    flex-wrap: wrap;
  }
  .legend i {
    width: 18px;
    height: 6px;
  }
  .spent {
    background: var(--bar-spent);
  }
  .assigned {
    background: var(--bar-assigned);
  }
  .target {
    background: var(--bar-open);
    position: relative;
  }
  .target::after {
    content: '';
    position: absolute;
    right: 0;
    height: 12px;
    top: -3px;
    border-right: 2px solid var(--bar-marker);
  }
  .available {
    margin-left: auto;
    color: var(--semantic-positive);
    font-weight: bold;
  }
  .book {
    overflow: auto;
    min-height: 0;
    flex: 1;
    padding-bottom: 32px;
  }
  .section-title {
    padding: 13px var(--gutter) 5px;
    color: var(--text-muted);
    font-size: var(--text-stamp);
    font-weight: bold;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    border-top: 3px double var(--border-default);
  }
  .project {
    padding: 0 var(--gutter) 15px;
    border-bottom: 1px solid var(--border-default);
  }
  .closed {
    padding-bottom: 0;
  }
  .slips {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .add {
    color: var(--accent-primary);
    justify-self: start;
    min-height: 26px;
  }
  .add:hover {
    text-decoration: underline;
  }
  .catch-all {
    font-size: 12px;
    margin-top: 6px;
    color: var(--semantic-warning);
  }
  .empty {
    padding: 30px var(--gutter);
    color: var(--text-muted);
  }
  @media (min-width: 1670px) {
    .slips {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }
  @media (min-width: 1390px) and (max-width: 1669px) {
    .slips:has(> :nth-child(4):last-child) {
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      --card-inset: 10px;
      --card-values: 12px;
      --card-title: 13px;
      --card-amount: 17px;
      --card-tracking: -0.04em;
    }
  }
  @media (max-width: 1350px) {
    .slips {
      gap: 10px;
    }
  }
  @media (max-width: 1199px) {
    .slips {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .toolbar {
      gap: 6px;
      padding-top: 9px;
    }
    .toolbar button {
      padding-inline: 6px;
      font-size: 12px;
    }
    .finder {
      flex: 1;
      min-width: 115px;
      margin-left: 0;
    }
  }
  @media (max-width: 960px) {
    h1 {
      font-size: 17px;
      margin-right: auto;
    }
    .finder {
      order: 5;
      flex-basis: 100%;
    }
    .legend {
      gap: 12px;
      font-size: 11.5px;
    }
  }
  @media (max-width: 740px) {
    h1 {
      display: none;
    }
    .toolbar button,
    .finder {
      min-height: 44px;
    }
    .toolbar .plain {
      margin-right: auto;
    }
    .slips {
      grid-template-columns: repeat(auto-fit, minmax(min(225px, 100%), 1fr));
    }
    .legend {
      gap: 9px;
      font-size: 11px;
    }
    .legend > span {
      gap: 4px;
    }
    .legend i {
      width: 12px;
    }
  }
</style>
