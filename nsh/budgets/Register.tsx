import { Canvas, cleanup, computed, effect, keymap, reduceMotion, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { autoAllocationNotice, fmt } from '../features/budgets/budgetSeries';
import { isNegativeWire, isZeroWire, subWireDecimals } from '../lib/decimal';
import { formatCadenceLabel } from '../lib/ledger/budget';
import { blocked } from '../controls';
import { ledger, t } from '../store';
import { Button, colors, Empty, Field, Hint, Icon } from '../ui';
import { balanceColor, money, Tick } from './controls';
import { budget, locked, type Envelope, type Group, type Snapshot } from './session';

export function barPalette(theme: 'light' | 'dark') {
  return theme === 'dark'
    ? {
        spent: '#d67745',
        assigned: '#5c97d0',
        open: '#49453f',
        marker: '#ded5c2',
        spentInk: '#ffa375',
      }
    : {
        spent: '#b4552b',
        assigned: '#31659a',
        open: '#d9d3c5',
        marker: '#655c50',
        spentInk: '#9c421d',
      };
}
const bars = computed(() => barPalette(ledger.theme));

function Legend() {
  return (
    <View class="gap-2">
      <View class="flex-row flex-wrap items-center gap-3">
        <View class="flex-row items-center gap-1">
          <View class="w-[18px] h-1.5" style={{ backgroundColor: bars().spent }} />
          <Text class="text-xs" style={{ color: bars().spentInk }}>
            {t('Spent')}
          </Text>
        </View>
        <View class="flex-row items-center gap-1">
          <View class="w-[18px] h-1.5" style={{ backgroundColor: bars().assigned }} />
          <Text class="text-xs text-accent">{t('Assigned')}</Text>
        </View>
        <View class="flex-row items-center gap-1">
          <View class="w-[18px] h-1.5" style={{ backgroundColor: bars().open }}>
            <View
              class="absolute -top-[3px] -bottom-[3px] right-0 w-0.5"
              style={{ backgroundColor: bars().marker }}
            />
          </View>
          <Text class="text-xs text-secondary">{t('Target')}</Text>
        </View>
        <View class="ml-auto flex-row items-center gap-1">
          <View class="size-[5px] bg-positive" />
          <Text class="text-xs font-bold text-positive">{t('Available')}</Text>
        </View>
      </View>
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
    <View testID={'track-' + props.env.id} class="h-[7px]" style={{ backgroundColor: bars().open }}>
      <View
        class="absolute left-0 h-full"
        style={{ width: `${lengths().assigned}%`, backgroundColor: bars().assigned }}
      />
      <View
        testID={'spent-' + props.env.id}
        class="absolute left-0 h-full"
        style={{
          width: `${Math.min(lengths().spent, lengths().assigned)}%`,
          backgroundColor: bars().spent,
        }}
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
            ctx.strokeStyle = colors().negative;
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
      <If when={lengths().assigned > 0 && lengths().assigned < 100}>
        <View
          class="absolute h-full w-px bg-slip"
          style={{ right: `${100 - lengths().assigned}%` }}
        />
      </If>
      <If when={lengths().target > 0}>
        <View
          testID={'target-' + props.env.id}
          class="absolute -top-[3px] -bottom-[3px] w-0.5"
          style={{ right: `${100 - lengths().target}%`, backgroundColor: bars().marker }}
        />
      </If>
    </View>
  );
}

function EnvelopeCard(props: { env: Envelope; width: number }) {
  const session = budget();
  const id = props.env.id;
  cleanup(() => session.unregisterRow(id));
  const hovered = signal(false);
  const active = () => hovered() || session.focused() === id;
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
      formatCadenceLabel(e.cadence, e.periodStart, e.periodEnd).badge,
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
      ref={(node) => session.registerRow(id, node)}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onFocusIn={() => session.focused.set(id)}
      onFocusOut={() => session.focused.set(null)}
      onPress={() => session.details(props.env)}
      testID={'envelope-row-' + props.env.id}
      accessibilityLabel={label()}
      tooltip={<Hint text={label()} />}
    >
      <View class="flex-row grow items-center gap-1.5 pb-3">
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
        <If when={warning()}>
          <View class="size-[5px] bg-warning" />
        </If>
        <View class="flex-row items-baseline max-w-[64%] gap-1">
          <Text class="text-[11px] text-muted">{props.env.currency}</Text>
          <Text
            adjustsFontSizeToFit
            class="min-w-0 shrink text-right font-display tabular-nums tracking-[-0.04em]"
            style={{
              numberOfLines: 1,
              fontSize: props.env.available === null ? 14 : 19,
              color: balanceColor(props.env.available),
            }}
          >
            {amounts().available}
          </Text>
        </View>
      </View>
      <Track env={props.env} />
      <View class="flex-row gap-1 mt-[7px]">
        <Text
          adjustsFontSizeToFit
          class="flex-1 text-[13px] tabular-nums"
          style={{ numberOfLines: 1, color: bars().spentInk }}
        >
          {amounts().spent}
        </Text>
        <Text
          adjustsFontSizeToFit
          class="flex-1 text-[13px] tabular-nums text-center text-accent"
          style={{ numberOfLines: 1 }}
        >
          {amounts().assigned}
        </Text>
        <Text
          adjustsFontSizeToFit
          class="flex-1 text-[13px] tabular-nums text-right text-secondary"
          style={{ numberOfLines: 1 }}
        >
          {amounts().target}
        </Text>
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
    ledger.selectedBudgetProject = props.group.name;
    session.dialog.set({
      kind: 'envelope',
      preset: catchAll
        ? {
            name: props.group.name ? t('All Project Outflows') : t('Unplanned Buffer'),
            currency: catchAll,
            matchAllOutflows: true,
          }
        : undefined,
    });
  }
  return (
    <View class="border-b border-line gap-2 pb-3">
      <View class="flex-row items-center flex-wrap gap-1.5">
        <Pressable
          class="flex-row items-center gap-2 grow max-w-full rounded-[3px] hover:bg-subtle focus-visible:bg-selected"
          onPress={props.toggle}
          testID={'scope-' + (props.group.name ?? 'general')}
          accessibilityState={{ expanded: !props.collapsed }}
        >
          <Icon
            name={props.collapsed ? 'chevron-right' : 'chevron-down'}
            size={13}
            color={colors().muted}
          />
          <Text class="text-[15px] font-bold text-ink shrink" style={{ numberOfLines: 2 }}>
            {props.group.name ?? t('General')}
          </Text>
          <Text class="text-xs text-muted tabular-nums">{props.group.rows.length}</Text>
        </Pressable>
        <If when={props.group.project}>
          {(project) => (
            <>
              <Button
                icon="pencil"
                label=""
                small
                tone="ghost"
                disabled={locked()}
                accessibilityLabel={t('Edit Project {0}', project().name)}
                onPress={() => session.dialog.set({ kind: 'project', project: project() })}
              />
              <If
                when={project().status === 'active'}
                else={
                  <Button
                    label={t('Reopen')}
                    testID={'reopen-project-' + project().name}
                    small
                    disabled={locked()}
                    onPress={() => void ledger.reopenProject(project())}
                  />
                }
              >
                <Button
                  label={t('Close project')}
                  testID={'close-project-' + project().name}
                  small
                  tone="ghost"
                  disabled={locked()}
                  onPress={() => session.dialog.set({ kind: 'close', project: project() })}
                />
              </If>
            </>
          )}
        </If>
        <If when={!props.group.project || props.group.project.status === 'active'}>
          <Button
            icon="plus"
            small
            label=""
            tone="selected"
            disabled={locked()}
            accessibilityLabel={t('New envelope for {0}', props.group.name ?? t('General'))}
            onPress={() => add()}
          />
        </If>
      </View>
      <If when={!props.collapsed}>
        <If when={props.group.project}>
          {(project) => (
            <View class="gap-1">
              <If when={project().description}>
                <Text class="text-sm text-muted">{project().description}</Text>
              </If>
              <Text class="text-xs text-muted">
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
              </Text>
              <Each of={project().currencies} key={(c) => c.currency}>
                {(c) => (
                  <View class="flex-row flex-wrap gap-2 justify-between">
                    <Text class="text-xs font-semibold tabular-nums text-ink">
                      {t('Assigned {0}', money(c().assignedTotal, c().currency))}
                      {c().capTarget ? ' / ' + money(c().capTarget, c().currency) : ''}
                    </Text>
                    <Text class="text-xs text-muted">
                      {t('Available {0}', money(c().availableTotal, c().currency))}
                    </Text>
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
          <If when={!props.group.rows.length}>
            <Empty text={t('No envelopes yet.')} />
          </If>
          <Each of={props.group.rows} key={(e) => e.id}>
            {(env) => <EnvelopeCard env={env()} width={grid().width} />}
          </Each>
        </View>
        <If
          when={
            props.group.catchAll &&
            (!props.group.project || props.group.project.status === 'active')
          }
        >
          <View class="flex-row items-center flex-wrap gap-2">
            <Button
              small
              label={t('Create catch-all ({0})', props.group.catchAll)}
              disabled={locked()}
              onPress={() => add(props.group.catchAll)}
            />
          </View>
        </If>
      </If>
    </View>
  );
}

export function Register(props: { snapshot: Snapshot }) {
  const s = budget();
  const { groups, folded } = s;
  const foldAll = computed(() => groups().some((g) => !folded(g)));
  const toggleAll = () => s.setFolded(groups(), foldAll());
  effect(() => {
    const id = s.focused();
    if (id == null || s.dialog() || blocked()) return;
    const step = (delta: number) => {
      const index = s.visible().findIndex((env) => env.id === id);
      const next = index < 0 ? undefined : s.visible()[index + delta];
      if (next) s.focusRow(next.id);
    };
    return keymap.bind(
      { up: () => step(-1), down: () => step(1) },
      { when: 'notEditing', forFocus: true },
    );
  });
  return (
    <>
      <View class="flex-row flex-wrap items-center gap-2">
        <Field
          class="flex-1 min-w-[180px]"
          testID="budget-search"
          value={s.query()}
          placeholder={t('Find project or envelope')}
          onChange={s.query.set}
        />
        <If when={props.snapshot.envelopes.some((e) => e.archived)}>
          <Tick
            testID="show-archived"
            checked={s.archived()}
            label={t('Archived')}
            onChange={s.archived.set}
          />
        </If>
        <Button
          small
          tone="ghost"
          disabled={!groups().length}
          label={foldAll() ? t('Collapse all') : t('Expand all')}
          onPress={toggleAll}
        />
      </View>
      <Legend />
      <If when={!groups().length}>
        <Empty text={t('No matching envelopes.')} />
      </If>
      <Each of={groups()} key={(g) => (g.name == null ? 'general' : 'project:' + g.name)}>
        {(group, index) => (
          <>
            <If when={group().section && group().section !== groups()[index() - 1]?.section}>
              <Text class="text-sm font-semibold text-muted">
                {group().section === 1 ? t('Outside budget period') : t('Closed projects')}
              </Text>
            </If>
            <ProjectGroup
              group={group()}
              collapsed={folded(group())}
              toggle={() => {
                ledger.selectedBudgetProject = group().name;
                s.setFolded([group()], !folded(group()));
              }}
            />
          </>
        )}
      </Each>
    </>
  );
}

export function Pools(props: { snapshot: Snapshot }) {
  return (
    <View class="flex-row flex-wrap gap-2">
      <Each of={props.snapshot.pools} key={(p) => p.currency}>
        {(pool) => (
          <Pressable
            testID={'pool-' + pool().currency}
            accessibilityLabel={t('Filter by {0}', pool().currency)}
            tooltip={
              <Hint
                text={
                  ledger.selectedBudgetCurrency === pool().currency
                    ? t('Clear filter')
                    : t('Filter by {0}', pool().currency)
                }
              />
            }
            accessibilityState={{ selected: ledger.selectedBudgetCurrency === pool().currency }}
            class="min-w-[180px] flex-1 border-b py-2 px-1 gap-1 hover:bg-subtle focus-visible:border-accent"
            style={{
              backgroundColor:
                ledger.selectedBudgetCurrency === pool().currency
                  ? colors().selected
                  : colors().slip,
              borderColor:
                ledger.selectedBudgetCurrency === pool().currency ? colors().accent : colors().line,
            }}
            onPress={() => {
              ledger.selectedBudgetCurrency =
                ledger.selectedBudgetCurrency === pool().currency ? null : pool().currency;
            }}
          >
            <View class="flex-row flex-wrap justify-between items-center gap-1">
              <Text class="text-xs font-medium text-muted">{t('Ready to Assign')}</Text>
              <Text class="text-xs font-semibold text-accent">
                {pool().currency}
                {ledger.selectedBudgetCurrency === pool().currency ? ' ×' : ''}
              </Text>
            </View>
            <Text
              adjustsFontSizeToFit
              class="font-semibold tabular-nums"
              style={{
                fontSize: 16,
                numberOfLines: 1,
                color: balanceColor(pool().readyToAssign),
              }}
            >
              {fmt(pool().readyToAssign, pool().currency)}
            </Text>
            <View class="flex-row flex-wrap items-center justify-between gap-1">
              <Text class="text-xs text-muted tabular-nums">
                {t('Reserved')} {fmt(pool().reservedTotal, pool().currency)}
              </Text>
              <If when={!isZeroWire(pool().unbudgetedOutflowTotal)}>
                <Text class="text-xs text-muted tabular-nums">
                  {t('Unbudgeted')} {fmt(pool().unbudgetedOutflowTotal, pool().currency)}
                </Text>
              </If>
            </View>
          </Pressable>
        )}
      </Each>
    </View>
  );
}
