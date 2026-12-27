import { cleanup, computed, effect, keymap, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { autoAllocationNotice, fmt } from '../features/budgets/budgetSeries';
import { isNegativeWire, isZeroWire } from '../lib/decimal';
import { formatCadenceLabel } from '../lib/ledger/budget';
import { blocked } from '../controls';
import { ledger, t } from '../store';
import { Button, colors, compact, Empty, Field, Hint, Icon, Panel } from '../ui';
import { money, Tick } from './controls';
import { budget, locked, type Envelope, type Group, type Snapshot } from './session';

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
    <View class="h-2 justify-center">
      <View class="h-[6px] rounded-full bg-line overflow-hidden">
        <View
          class="absolute left-0 h-full bg-accent"
          style={{ width: `${lengths().assigned}%` }}
        />
        <View
          class="absolute left-0 h-full"
          style={{
            width: `${lengths().spent}%`,
            backgroundColor:
              lengths().spent > lengths().assigned ? colors().negative : colors().warning,
          }}
        />
      </View>
      <If when={lengths().target > 0}>
        <View
          class="absolute h-2 w-0.5 bg-ink"
          style={{ left: `${Math.min(99.5, lengths().target)}%` }}
        />
      </If>
    </View>
  );
}

function EnvelopeRow(props: { env: Envelope }) {
  const session = budget();
  const id = props.env.id;
  cleanup(() => session.unregisterRow(id));
  const amounts = computed(() => {
    const env = props.env;
    return {
      available: money(env.available, env.currency),
      negative: isNegativeWire(env.available ?? '0'),
      target: fmt(env.target, env.currency),
      spent: fmt(env.periodActivity, env.currency),
      assigned: fmt(env.periodAssigned, env.currency),
    };
  });
  const badge = computed(
    () => formatCadenceLabel(props.env.cadence, props.env.periodStart, props.env.periodEnd).badge,
  );
  const notice = computed(() => autoAllocationNotice(props.env));
  const pending = computed(() =>
    Object.values(props.env.pendingCounts).reduce((sum, n) => sum + n, 0),
  );
  const description = computed(() =>
    [
      props.env.archived ? t('Archived') : badge(),
      pending() ? t('{0} pending', pending()) : '',
      notice()?.label ?? '',
    ]
      .filter(Boolean)
      .join('  ·  '),
  );
  return (
    <View class="flex-row items-center gap-2 border-t border-line py-1">
      <Pressable
        class="flex-1 rounded-[3px] py-2 hover:bg-subtle focus-visible:bg-selected"
        ref={(node) => session.registerRow(id, node)}
        onFocusIn={() => session.focused.set(id)}
        onFocusOut={() => session.focused.set(null)}
        onPress={() => session.details(props.env)}
        testID={'envelope-row-' + props.env.id}
        accessibilityLabel={props.env.name + ', ' + t('Available {0}', amounts().available)}
      >
        <View class="flex-row items-center gap-3">
          <View class="flex-1 gap-1">
            <Text class="text-sm font-semibold text-ink">{props.env.name}</Text>
            <Text class="text-xs text-muted">{description()}</Text>
          </View>
          <If when={!compact()}>
            <View class="flex-1 gap-1">
              <Track env={props.env} />
              <View class="flex-row flex-wrap justify-between gap-1">
                <Text class="text-xs text-muted tabular-nums">
                  {t('Spent {0}', amounts().spent)}
                </Text>
                <Text class="text-xs text-muted tabular-nums">
                  {t('Assigned {0}', amounts().assigned)}
                </Text>
              </View>
            </View>
          </If>
          <View
            class="items-end gap-1"
            style={{ minWidth: compact() ? 82 : 150, maxWidth: compact() ? '48%' : '35%' }}
          >
            <Text
              class="text-sm font-semibold tabular-nums"
              style={{
                color: amounts().negative ? colors().negative : colors().ink,
              }}
            >
              {amounts().available}
            </Text>
            <Text class="text-xs text-muted tabular-nums">{t('Target {0}', amounts().target)}</Text>
          </View>
          <Icon name="chevron-right" size={16} color={colors().muted} />
        </View>
        <If when={compact()}>
          <View class="gap-1 pt-2">
            <Track env={props.env} />
            <Text class="text-xs text-muted tabular-nums">
              {t('Spent {0}', amounts().spent)} · {t('Assigned {0}', amounts().assigned)}
            </Text>
          </View>
        </If>
      </Pressable>
    </View>
  );
}

function GroupPanel(props: { group: Group; collapsed: boolean; toggle: () => void }) {
  const session = budget();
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
    <Panel>
      <View class="flex-row items-center flex-wrap gap-1.5">
        <Pressable
          class="flex-row items-center gap-2 grow max-w-full rounded-[3px] hover:bg-subtle focus-visible:bg-selected"
          onPress={props.toggle}
          testID={'scope-' + (props.group.name ?? 'general')}
          accessibilityState={{ expanded: !props.collapsed }}
        >
          <Icon
            name={props.collapsed ? 'chevron-right' : 'chevron-down'}
            size={17}
            color={colors().muted}
          />
          <Text class="text-[17px] font-semibold text-ink shrink" style={{ numberOfLines: 2 }}>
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
            <View class="gap-1.5">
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
                    <Text class="text-xs font-semibold text-ink">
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
        <View>
          <If when={!props.group.rows.length}>
            <Empty text={t('No envelopes yet.')} />
          </If>
          <Each of={props.group.rows} key={(e) => e.id}>
            {(env) => <EnvelopeRow env={env()} />}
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
    </Panel>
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
            <GroupPanel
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
    <View class="flex-row flex-wrap gap-3">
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
            class="min-w-[130px] flex-1 rounded-[3px] border gap-2 hover:bg-subtle focus-visible:border-accent"
            classList={{ 'min-w-[220px] p-4': !compact(), 'p-3': compact() }}
            style={{
              backgroundColor:
                ledger.selectedBudgetCurrency === pool().currency
                  ? colors().selected
                  : colors().paper,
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
                fontSize: compact() ? 19 : 23,
                numberOfLines: 1,
                color: isNegativeWire(pool().readyToAssign) ? colors().negative : colors().accent,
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
