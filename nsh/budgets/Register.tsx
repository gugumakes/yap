import {
  token,
  Canvas,
  cleanup,
  computed,
  context,
  effect,
  linkedSignal,
  reduceMotion,
  signal,
  Text,
  View,
  type Signal,
  type ViewRef,
} from 'nsh';
import { Block, Row, Caption, Note, Secondary } from '../primitives';
import { Button as Pressable } from 'nsh/base';
import { autoAllocationNotice, fmt } from './budgetSeries';
import { isNegativeWire, isZeroWire, subWireDecimals } from '../lib/decimal';
import { formatCadenceLabel } from '../lib/ledger/budget';
import { bindKeys, searchInput } from '../controls';
import { t } from '../store';
import { ToolButton, Empty, Field, Hint, Icon } from '../ui';
import { EditTool, balanceColor, money, Tick } from './controls';
import { budget, type Envelope, type Project, type Snapshot } from './session';

interface Group {
  project: Project | null;
  name: string | null;
  section: number;
  rows: Envelope[];
  catchAll?: string;
}

type Folds = Map<string | null, { section: number; hidden: boolean }>;

interface RegisterRowContext {
  focused: Signal<number | null>;
  registerRow: (id: number, node: ViewRef) => void;
  unregisterRow: (id: number) => void;
}

const RowContext = context<RegisterRowContext | undefined>(undefined);

function useRegisterRows() {
  const ctx = RowContext();
  if (!ctx) throw Error('Envelope rows require an active budget register.');
  return ctx;
}

function registerGroups(snap: Snapshot, currency: string | null, archived: boolean) {
  const buckets = new Map<string | null, Envelope[]>();
  const covered = new Map<string | null, Set<string>>();
  for (const env of snap.envelopes) {
    if ((env.archived && !archived) || (currency && currency !== env.currency)) continue;
    const rows = buckets.get(env.project);
    if (rows) rows.push(env);
    else buckets.set(env.project, [env]);
    if (!env.archived && env.matchAllOutflows) {
      const codes = covered.get(env.project);
      if (codes) codes.add(env.currency);
      else covered.set(env.project, new Set([env.currency]));
    }
  }
  // Keep the first eligible pool in snapshot order, independent of search.
  const missing = new Map<string | null, string>();
  for (const pool of snap.pools) {
    if (currency && pool.currency !== currency) continue;
    for (const { project } of pool.unbudgetedItems) {
      if (!missing.has(project) && !covered.get(project)?.has(pool.currency))
        missing.set(project, pool.currency);
    }
  }
  const result: Group[] = [];
  for (const project of [null, ...snap.projects]) {
    const name = project?.name ?? null;
    const rows = buckets.get(name) ?? [];
    if (currency && !rows.length) continue;
    const catchAll = missing.get(name);
    const closed = project && project.status !== 'active';
    const outside =
      project &&
      ((project.startDate && project.startDate > snap.asOfDate) ||
        (snap.budgetStartDate &&
          (snap.budgetStartDate > snap.asOfDate ||
            (project.endDate && project.endDate < snap.budgetStartDate))));
    result.push({ project, name, rows, catchAll, section: closed ? 2 : outside ? 1 : 0 });
  }
  return result.sort((a, b) => a.section - b.section);
}

function Legend() {
  return (
    <View class="gap-2">
      <Row class="flex-wrap gap-3">
        <Row class="gap-1">
          <View class="w-[18px] h-1.5 bg-bar-spent" />
          <Text class="text-xs text-spent-ink">{t('Spent')}</Text>
        </Row>
        <Row class="gap-1">
          <View class="w-[18px] h-1.5 bg-bar-assigned" />
          <Text class="text-xs text-accent">{t('Assigned')}</Text>
        </Row>
        <Row class="gap-1">
          <View class="w-[18px] h-1.5 bg-bar-open">
            <View class="absolute -top-[3px] -bottom-[3px] right-0 w-0.5 bg-bar-marker" />
          </View>
          <Text class="text-xs text-secondary">{t('Target')}</Text>
        </Row>
        <Row class="ml-auto gap-1">
          <View class="size-[5px] bg-positive" />
          <Text class="text-xs font-bold text-positive">{t('Available')}</Text>
        </Row>
      </Row>
      <View class="h-[3px] border-t border-b border-line" />
    </View>
  );
}

function Track(props: { env: Envelope }) {
  // Only the drawing uses approximate ratios. Printed and saved amounts stay exact.
  const lengths = computed(() => {
    const e = props.env;
    const spent = Math.max(0, Number(e.periodActivity ?? e.confirmedSpent));
    const assigned = Math.max(0, Number(e.periodAssigned));
    const target = Number(e.target);
    const maximum = Math.max(spent, assigned, target) || 1;
    return {
      spent: (spent / maximum) * 100,
      assigned: (assigned / maximum) * 100,
      target: (target / maximum) * 100,
    };
  });
  return (
    <View testID={'track-' + props.env.id} class="h-[7px] bg-bar-open">
      <View
        class="absolute left-0 h-full bg-bar-assigned"
        style={{ width: `${lengths().assigned}%` }}
      />
      <View
        testID={'spent-' + props.env.id}
        class="absolute left-0 h-full bg-bar-spent"
        style={{ width: `${Math.min(lengths().spent, lengths().assigned)}%` }}
      />
      <If when={lengths().spent > lengths().assigned}>
        <Canvas
          testID={'overrun-' + props.env.id}
          class="absolute h-full bg-negative-soft pointer-events-none"
          accessibilityElementsHidden
          style={{
            left: `${lengths().assigned}%`,
            width: `${lengths().spent - lengths().assigned}%`,
          }}
          draw={(ctx, size) => {
            ctx.strokeStyle = token('negative');
            ctx.lineWidth = 3;
            ctx.beginPath();
            for (let x = -size.height; x < size.width; x += 7) {
              ctx.moveTo(x, size.height);
              ctx.lineTo(x + size.height, 0);
            }
            ctx.stroke();
          }}
        />
      </If>
      <Block
        when={lengths().assigned > 0 && lengths().assigned < 100}
        class="absolute h-full w-px bg-slip"
        style={{ right: `${100 - lengths().assigned}%` }}
      />
      <If when={lengths().target > 0}>
        {/* Clamp the span to the marker width and align its trailing edge to the target. */}
        <View
          class="absolute left-0 -top-[3px] -bottom-[3px] min-w-[2px] max-w-full items-end"
          style={{ width: `${lengths().target}%` }}
        >
          <View testID={'target-' + props.env.id} class="h-full w-[2px] bg-bar-marker" />
        </View>
      </If>
    </View>
  );
}

function EnvelopeCard(props: { env: Envelope; width: number }) {
  const session = budget();
  const rows = useRegisterRows();
  const id = props.env.id;
  cleanup(() => rows.unregisterRow(id));
  const hovered = signal(false);
  const active = () => hovered() || rows.focused() === id;
  const amounts = computed(() => {
    const env = props.env;
    return {
      available: fmt(env.available, env.currency),
      target: fmt(env.target, env.currency),
      spent: fmt(env.periodActivity, env.currency),
      assigned: fmt(env.periodAssigned, env.currency),
    };
  });
  const notice = computed(() => autoAllocationNotice(props.env));
  const warning = computed(() => {
    const e = props.env;
    if (e.archived) return '';
    const pending = Object.values(e.pendingCounts).reduce((sum, n) => sum + n, 0);
    const short =
      e.available !== null &&
      (isNegativeWire(subWireDecimals(e.periodAssigned, e.periodActivity ?? '0')) ||
        isNegativeWire(subWireDecimals(e.available, e.scheduledInPeriod)));
    return [
      pending ? t('{0} pending', pending) : '',
      short ? t('Funding shortfall') : '',
      notice()?.label,
    ]
      .filter(Boolean)
      .join(' · ');
  });
  const label = computed(() => {
    const e = props.env;
    return [
      e.name,
      formatCadenceLabel(e.cadence),
      e.currency,
      t('Available {0}', amounts().available),
      t('Spent {0}', amounts().spent),
      t('Assigned {0}', amounts().assigned),
      t('Target {0}', amounts().target),
      e.archived ? t('Archived') : warning(),
    ]
      .filter(Boolean)
      .join(' · ');
  });
  return (
    <Pressable
      class="rounded-[1px] border border-line border-t-strong px-[14px] pt-3 pb-2.5 hover:border-t-accent focus-visible:border-t-accent"
      classList={{ 'bg-slip': !props.env.archived, 'bg-subtle': props.env.archived }}
      style={{
        width: props.width || '100%',
        transform: hovered() && !reduceMotion() ? [{ translateY: -2 }] : undefined,
      }}
      ref={(node) => rows.registerRow(id, node)}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onFocusIn={() => rows.focused.set(id)}
      onFocusOut={() => rows.focused.set(null)}
      onPress={() => session.details(props.env)}
      testID={'envelope-row-' + props.env.id}
      accessibilityLabel={label()}
      tooltip={<Hint text={label()} />}
    >
      <Row class="grow gap-1.5 pb-3">
        <Text
          class="flex-1 min-w-0 text-[15px] font-bold"
          classList={{
            'text-accent': active(),
            'text-ink': !active(),
            'line-through': props.env.archived,
          }}
        >
          {props.env.name}
        </Text>
        <Block when={warning()} class="size-[5px] bg-warning" />
        <View class="flex-row items-baseline max-w-[64%] gap-1">
          <Text class="text-[11px] text-muted">{props.env.currency}</Text>
          <Text
            adjustsFontSizeToFit
            class="min-w-0 shrink text-right font-display tabular-nums tracking-[-0.04em] line-clamp-1"
            style={{
              fontSize: props.env.available === null ? 14 : 19,
              color: balanceColor(props.env.available),
            }}
          >
            {amounts().available}
          </Text>
        </View>
      </Row>
      <Track env={props.env} />
      <View class="flex-row gap-1 mt-[7px]">
        <Text
          adjustsFontSizeToFit
          class="flex-1 text-[13px] tabular-nums line-clamp-1 text-spent-ink"
        >
          {amounts().spent}
        </Text>
        <Text
          adjustsFontSizeToFit
          class="flex-1 text-[13px] tabular-nums text-center text-accent line-clamp-1"
        >
          {amounts().assigned}
        </Text>
        <Secondary adjustsFontSizeToFit class="flex-1 tabular-nums text-right line-clamp-1">
          {amounts().target}
        </Secondary>
      </View>
      <If when={props.env.archived ? null : notice()}>
        {(n) => (
          <Text class="mt-1 text-xs font-bold text-warning">
            {n().label} · {fmt(n().amount, props.env.currency)}
          </Text>
        )}
      </If>
    </Pressable>
  );
}

function ProjectGroup(props: { group: Group; collapsed: boolean; toggle: () => void }) {
  const session = budget();
  const gridWidth = signal(0);
  const grid = computed(() => {
    const w = gridWidth();
    const cols = w >= 1100 ? 4 : w >= 720 ? 3 : w >= 440 ? 2 : 1;
    const gap = w >= 720 ? 12 : 10;
    return { gap, width: Math.floor((w - gap * (cols - 1)) / cols) };
  });
  function add(catchAll?: string) {
    session.newEnvelope(
      props.group.name,
      catchAll
        ? {
            name: props.group.name ? t('All Project Outflows') : t('Unplanned Buffer'),
            currency: catchAll,
            matchAllOutflows: true,
          }
        : undefined,
    );
  }
  return (
    <View class="border-b border-line gap-2 pb-3">
      <Row class="flex-wrap gap-1.5">
        <Pressable
          class="flex-row items-center gap-2 grow max-w-full rounded-[3px] hover:bg-subtle focus-visible:bg-selected"
          onPress={props.toggle}
          testID={'scope-' + (props.group.name ?? 'general')}
          accessibilityState={{ expanded: !props.collapsed }}
        >
          <Icon name={props.collapsed ? 'chevron-right' : 'chevron-down'} size={13} tone="muted" />
          <Text class="text-[15px] font-bold text-ink shrink line-clamp-2">
            {props.group.name ?? t('General')}
          </Text>
          <Caption class="tabular-nums">{props.group.rows.length}</Caption>
        </Pressable>
        <If when={props.group.project}>
          {(project) => (
            <>
              <EditTool
                icon="pencil"
                tone="ghost"
                accessibilityLabel={t('Edit Project {0}', project().name)}
                onPress={() => session.open({ kind: 'project', project: project() })}
              />
              <If
                when={project().status === 'active'}
                else={
                  <EditTool
                    label={t('Reopen')}
                    testID={'reopen-project-' + project().name}
                    onPress={() => void session.reopenProject(project())}
                  />
                }
              >
                <EditTool
                  label={t('Close project')}
                  testID={'close-project-' + project().name}
                  tone="ghost"
                  onPress={() => session.open({ kind: 'close', project: project() })}
                />
              </If>
            </>
          )}
        </If>
        <EditTool
          when={!props.group.project || props.group.project.status === 'active'}
          icon="plus"
          tone="selected"
          accessibilityLabel={t('New envelope for {0}', props.group.name ?? t('General'))}
          onPress={() => add()}
        />
      </Row>
      <If when={!props.collapsed}>
        <If when={props.group.project}>
          {(project) => (
            <View class="gap-1">
              <Note when={project().description}>{project().description}</Note>
              <Caption>
                {[
                  project().status === 'active'
                    ? t('Active')
                    : project().status === 'archived'
                      ? t('Archived')
                      : t('Completed'),
                  project().startDate,
                  project().endDate,
                ]
                  .filter(Boolean)
                  .join('  ·  ')}
              </Caption>
              <Each of={project().currencies} key={(c) => c.currency}>
                {(c) => (
                  <View class="flex-row flex-wrap gap-2 justify-between">
                    <Text class="text-xs font-semibold tabular-nums text-ink">
                      {t('Assigned {0}', money(c().assignedTotal, c().currency))}
                      {c().capTarget ? ' / ' + money(c().capTarget, c().currency) : ''}
                    </Text>
                    <Caption>{t('Available {0}', money(c().availableTotal, c().currency))}</Caption>
                  </View>
                )}
              </Each>
            </View>
          )}
        </If>
        <View
          class="flex-row flex-wrap"
          testID={'envelope-grid-' + (props.group.name ?? 'general')}
          style={{ gap: grid().gap }}
          onLayout={({ bounds }) => gridWidth.set(bounds.size.width)}
        >
          <Empty when={!props.group.rows.length} text={t('No envelopes yet.')} />
          <Each of={props.group.rows} key={(e) => e.id}>
            {(env) => <EnvelopeCard env={env()} width={grid().width} />}
          </Each>
        </View>
        <Row
          when={
            props.group.catchAll &&
            (!props.group.project || props.group.project.status === 'active')
          }
          class="flex-wrap gap-2"
        >
          <EditTool
            label={t('Create catch-all ({0})', props.group.catchAll)}
            onPress={() => add(props.group.catchAll)}
          />
        </Row>
      </If>
    </View>
  );
}

export function Register(props: { snapshot: Snapshot }) {
  const s = budget();
  const { value: query, onChange } = s.option('search');
  const archived = s.option('archived');
  const search = searchInput(query, onChange);
  const allGroups = computed(() =>
    registerGroups(props.snapshot, s.selectedCurrency.value(), archived.value()),
  );
  const keywords = new WeakMap<Envelope, string>();
  const groups = computed(() => {
    const search = query().trim().toLowerCase();
    if (!search) return allGroups();
    const result: Group[] = [];
    for (const group of allGroups()) {
      if ((group.name ?? t('General')).toLowerCase().includes(search)) {
        result.push(group);
        continue;
      }
      const rows = group.rows.filter((env) => {
        let text = keywords.get(env);
        if (text === undefined) {
          text = [env.name, env.currency, ...env.categories].join(' ').toLowerCase();
          keywords.set(env, text);
        }
        return text.includes(search);
      });
      if (rows.length) result.push({ ...group, rows });
    }
    return result;
  });
  const overrides = signal<Folds>(new Map());
  const matches = linkedSignal<Folds>(() => {
    void query();
    return new Map();
  });
  function folded(group: Group) {
    const searching = !!query().trim();
    const setting = (searching ? matches : overrides)().get(group.name);
    return setting?.section === group.section ? setting.hidden : !searching && group.section !== 0;
  }
  function setFolded(items: Group[], hidden: boolean) {
    const state = query().trim() ? matches : overrides;
    const next = new Map(state());
    for (const { name, section } of items) next.set(name, { section, hidden });
    state.set(next);
  }
  const visible = computed(() => groups().flatMap((g) => (folded(g) ? [] : g.rows)));
  const refs = new Map<number, ViewRef>();
  const focused = signal<number | null>(null);
  function focusRow(id: number) {
    const row = refs.get(id);
    row?.focus();
    row?.reveal({ vertical: 'nearest', animated: false });
  }
  function registerRow(id: number, node: ViewRef) {
    refs.set(id, node);
  }
  function unregisterRow(id: number) {
    refs.delete(id);
    if (focused() === id) focused.set(null);
  }
  // A successful write can return before the new group or its new section exists.
  // Expand it once on the refreshed overview, then respect manual folding again.
  const pendingReveal = signal<string | null | undefined>();
  function reveal(project: string | null) {
    search.model.set('');
    pendingReveal.set(project);
  }
  effect(() => {
    const project = pendingReveal();
    if (project === undefined || s.isStale()) return;
    const group = allGroups().find((g) => g.name === project);
    pendingReveal.set(undefined);
    if (group)
      overrides.update((prev) =>
        new Map(prev).set(project, { section: group.section, hidden: false }),
      );
  });
  cleanup(s.bindRegister({ focusRow, reveal, visible }));

  const foldAll = computed(() => groups().some((g) => !folded(g)));
  const toggleAll = () => setFolded(groups(), foldAll());
  bindKeys({ when: 'notEditing', forFocus: true }, () => {
    const id = focused();
    if (id == null || s.pane() !== 'envelopes' || s.opened() != null || !s.canNavigate()) return;
    const step = (delta: number) => {
      const index = visible().findIndex((env) => env.id === id);
      const next = index < 0 ? undefined : visible()[index + delta];
      if (next) focusRow(next.id);
    };
    return { up: () => step(-1), down: () => step(1) };
  });
  return (
    <RowContext.Provider value={{ focused, registerRow, unregisterRow }}>
      <Row class="flex-wrap gap-2">
        <Field
          class="flex-1 min-w-[180px]"
          testID="budget-search"
          model={search.model}
          onSubmit={search.onSubmit}
          placeholder={t('Find project or envelope')}
        />
        <If when={props.snapshot.envelopes.some((e) => e.archived)}>
          <Tick
            testID="show-archived"
            checked={archived.value()}
            label={t('Archived')}
            onChange={archived.onChange}
          />
        </If>
        <ToolButton
          tone="ghost"
          disabled={!groups().length}
          label={foldAll() ? t('Collapse all') : t('Expand all')}
          onPress={toggleAll}
        />
      </Row>
      <Legend />
      <Empty when={!groups().length} text={t('No matching envelopes.')} />
      <Each of={groups()} key={(g) => (g.name == null ? 'general' : 'project:' + g.name)}>
        {(group, index) => (
          <>
            <Note
              when={group().section && group().section !== groups()[index() - 1]?.section}
              class="font-semibold"
            >
              {group().section === 1 ? t('Outside budget period') : t('Closed projects')}
            </Note>
            <ProjectGroup
              group={group()}
              collapsed={folded(group())}
              toggle={() => {
                s.selectedProject.set(group().name);
                setFolded([group()], !folded(group()));
              }}
            />
          </>
        )}
      </Each>
    </RowContext.Provider>
  );
}

export function Pools(props: { snapshot: Snapshot }) {
  const session = budget();
  return (
    <View class="flex-row flex-wrap gap-2">
      <Each of={props.snapshot.pools} key={(p) => p.currency}>
        {(pool) => {
          const code = () => pool().currency;
          const selected = () => session.selectedCurrency.value() === code();
          const label = () => t('Filter by {0}', code());
          return (
            <Pressable
              testID={'pool-' + code()}
              accessibilityLabel={label()}
              tooltip={<Hint text={selected() ? t('Clear filter') : label()} />}
              accessibilityState={{ selected: selected() }}
              class="min-w-[180px] flex-1 border-b py-2 px-1 gap-1 hover:bg-subtle focus-visible:border-accent"
              style={{
                backgroundColor: token(selected() ? 'selected' : 'slip'),
                borderColor: token(selected() ? 'accent' : 'line'),
              }}
              onPress={() => {
                session.selectedCurrency.onChange(selected() ? null : code());
              }}
            >
              <Row class="flex-wrap justify-between gap-1">
                <Caption class="font-medium">{t('Ready to Assign')}</Caption>
                <Text class="text-xs font-semibold text-accent">
                  {code()}
                  {selected() ? ' ×' : ''}
                </Text>
              </Row>
              <Text
                adjustsFontSizeToFit
                class="font-semibold tabular-nums line-clamp-1"
                style={{ fontSize: 16, color: balanceColor(pool().readyToAssign) }}
              >
                {fmt(pool().readyToAssign, code())}
              </Text>
              <Row class="flex-wrap justify-between gap-1">
                <Caption class="tabular-nums">
                  {t('Reserved')} {fmt(pool().reservedTotal, code())}
                </Caption>
                <Caption when={!isZeroWire(pool().unbudgetedOutflowTotal)} class="tabular-nums">
                  {t('Unbudgeted')} {fmt(pool().unbudgetedOutflowTotal, code())}
                </Caption>
              </Row>
            </Pressable>
          );
        }}
      </Each>
    </View>
  );
}
