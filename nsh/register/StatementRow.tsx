import { computed, Text, View, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import type {
  CurrencyAmount,
  RegisterRowDto,
  TransactionDto,
  BalanceAssertionStatusDto,
} from '../api/types';
import {
  defaultDisplayDecimals,
  formatAmountDisplay,
  formatExactDecimal,
  isNegativeWire,
} from '../lib/decimal';
import { formatCompactCurrencyList, formatHeroAmount } from '../lib/ledger/currency';
import { getRowDate } from '../lib/ledger/account';
import { Row, Caption, FinePrint, Secondary } from '../primitives';
import {
  analyzeTransactionForAccount,
  computeRowDisplayRunningBalance,
  isFlowAccount,
  type AnalyzedPosting,
} from '../reports/accountAnalysis';
import { ledger, t } from '../store';
import { Hint, Icon, Swatch, rootColor } from '../ui';
import {
  accountInfo,
  accountName,
  EntryActions,
  entryTitle,
  LinkBadge,
  Payee,
  Project,
  Tag,
  writeLocked,
  type StatementAccount,
} from './Entry';
import { selectRow } from './shelfLayout';

type Analysis = ReturnType<typeof analyzeTransactionForAccount>;

// The header, journal summary and individual postings use the same column widths.
const dateCell = 'w-[106px] pl-4 pr-1';
const detailCell = 'flex-1 min-w-0 px-2.5';
const splitCell = 'w-14 items-center';
const metaCell = (flow: boolean) => (flow ? 'w-[172px] px-2.5' : 'w-36 px-2.5');
const deltaCell = (flow: boolean) => (flow ? 'w-[120px] px-2' : 'w-[152px] px-2');
const balanceCell = 'w-[136px] px-2';
const actionsCell = 'w-[84px] pl-1 pr-3 items-end';

export function StatementHeader(props: { account: StatementAccount }) {
  const flow = () => isFlowAccount(props.account.rootType);
  const expenses = () => props.account.rootType === 'expenses';
  const balance = () =>
    props.account.includeOpening
      ? t(flow() ? 'All-Time Cumul' : 'Running Bal')
      : t(flow() ? 'Period Cumul' : 'Filtered Cumul');
  return (
    <Row testID="statement-header" class="h-8 border-y border-line bg-subtle">
      <Heading cell={dateCell} text={t('Date')} />
      <Heading cell={detailCell} text={t(flow() ? 'Payee & Detail' : 'Counterparty & Memo')} />
      <If when={flow()}>
        <Heading cell={splitCell} text={t('Split')} />
      </If>
      <Heading
        cell={metaCell(flow())}
        text={flow() ? t(expenses() ? 'Paid From' : 'Deposited To') : t('Meta')}
      />
      <Heading
        cell={deltaCell(flow())}
        right
        text={flow() ? t(expenses() ? 'Expense' : 'Income') : t('Delta')}
      />
      <Heading cell={balanceCell} right text={balance()} />
      <View class={actionsCell} />
    </Row>
  );
}

function Heading(props: { cell: string; text: string; right?: boolean }) {
  return (
    <View class={props.cell}>
      <Text
        role="columnheader"
        class="text-xs font-bold uppercase tracking-[0.5px] text-muted"
        classList={{ 'text-right': props.right }}
      >
        {props.text}
      </Text>
    </View>
  );
}

function Money(props: {
  value: CurrencyAmount;
  flow?: boolean;
  balance?: boolean;
  small?: boolean;
}) {
  const negative = () => isNegativeWire(props.value.amount);
  return (
    <Text
      class="text-right tabular-nums"
      classList={{
        'text-[13px]': props.small,
        'text-sm font-bold': !props.small,
        'text-ink': props.balance || (props.flow && !negative()),
        'text-positive': !props.balance && (props.flow ? negative() : !negative()),
        'text-negative': !props.balance && !props.flow && negative(),
      }}
    >
      {formatAmountDisplay(props.value.amount, {
        showPlus: !props.flow && !props.balance,
        minDecimals: defaultDisplayDecimals(props.value.currency),
      })}
      <Text class="text-[11px] font-semibold text-muted">{' ' + props.value.currency}</Text>
    </Text>
  );
}

function AccountLink(props: { name: string; full?: boolean }) {
  return (
    <Button
      class="shrink min-w-0 max-w-full rounded-[2px] hover:bg-selected active:bg-subtle focus-visible:ring-1 focus-visible:ring-accent"
      accessibilityLabel={t('Open {0}', props.name)}
      tooltip={<Hint text={props.name} />}
      onPress={() => void ledger.openAccountView(props.name)}
    >
      <Text class="truncate text-[13px] text-ink font-medium">
        {props.full
          ? [accountInfo(props.name).ownerEmoji, props.name].filter(Boolean).join(' ')
          : accountName(props.name)}
      </Text>
    </Button>
  );
}

function Metadata(props: { tx: TransactionDto; analysis: Analysis; note?: string }) {
  const tags = computed(() =>
    props.analysis.selfPostings.length > 1
      ? props.tx.tags
      : [
          ...new Set([
            ...props.tx.tags,
            ...props.analysis.selfPostings.flatMap((p) => p.posting.tags),
          ]),
        ],
  );
  const links = computed(() => [...new Set(props.tx.postings.flatMap((p) => p.links ?? []))]);
  return (
    <Row
      when={props.note || links().length || tags().length || props.tx.project}
      class="flex-wrap gap-1"
    >
      <Caption when={props.note} class="shrink truncate">
        {props.note}
      </Caption>
      <Each of={links()}>{(link) => <LinkBadge name={link()} />}</Each>
      <Each of={tags()}>{(tag) => <Tag name={tag()} />}</Each>
      <If when={props.tx.project}>{(project) => <Project name={project()} />}</If>
    </Row>
  );
}

type Details = { tx: TransactionDto; analysis: Analysis; children?: JSX.Element };

function FlowDetail(props: Details & { account: StatementAccount }) {
  const self = () =>
    props.analysis.selfPostings.length === 1 ? props.analysis.selfPostings[0]?.posting : undefined;
  const primary = () => {
    const p = self();
    if (!p) return props.tx.memo || t('Journal Entry');
    return p.memo || props.tx.memo || p.account.slice(props.account.prefix.length + 1) || '—';
  };
  const note = () => {
    const p = self();
    if (!p) return '';
    const expr = formatHeroAmount(p.amount, p.currency).exprText;
    return [p.payee && p.memo, expr && '(' + expr + ')'].filter(Boolean).join(' ');
  };
  const counterparties = computed(() => {
    const a = props.analysis;
    const preferred = (props.account.rootType === 'expenses' ? a.sources : a.allocations).filter(
      (p) => !p.isSelf,
    );
    return [
      ...new Set((preferred.length ? preferred : a.otherPostings).map((p) => p.posting.account)),
    ];
  });
  return (
    <>
      <View class={detailCell + ' gap-0.5'}>
        <Row class="gap-1.5">
          <If
            when={self()?.payee}
            else={<Text class="shrink text-sm text-ink truncate">{primary()}</Text>}
          >
            {(name) => <Payee name={name()} />}
          </If>
          <Secondary
            when={self() && props.tx.memo && (self()?.payee || primary() !== props.tx.memo)}
            class="shrink truncate"
          >
            {'· ' + props.tx.memo}
          </Secondary>
          {props.children}
        </Row>
        <Metadata tx={props.tx} analysis={props.analysis} note={note()} />
      </View>
      <View class={splitCell}>
        <If when={props.analysis.topology !== 'simple-1-1'} else={<Caption>—</Caption>}>
          <Badge
            accent={
              props.analysis.topology === 'pool-m-n' || props.analysis.topology === 'fx-exchange'
            }
            text={
              props.analysis.topology === 'fx-exchange'
                ? t('FX')
                : props.analysis.sources.length + '→' + props.analysis.allocations.length
            }
          />
        </If>
      </View>
      <View class={metaCell(true) + ' gap-0.5 items-start'}>
        <Each of={counterparties()}>{(name) => <AccountLink name={name()} />}</Each>
      </View>
    </>
  );
}

function Badge(props: { text: string; accent?: boolean }) {
  return (
    <Text
      class="text-xs rounded-[2px] border px-1 font-semibold"
      classList={{
        'border-accent/50 bg-selected text-accent': props.accent,
        'border-line bg-subtle text-secondary': !props.accent,
      }}
    >
      {props.text}
    </Text>
  );
}

function StockDetail(props: Details) {
  const others = () => props.analysis.otherPostings;
  const other = () => others()[0]?.posting;
  const payee = () =>
    other()?.payee ||
    (props.analysis.selfPostings.length === 1
      ? props.analysis.selfPostings[0]?.posting.payee
      : null);
  const pool = () => props.analysis.topology === 'pool-m-n';
  const fx = () => props.analysis.topology === 'fx-exchange';
  const split = () => props.analysis.topology === 'star-1-n';
  const title = () => {
    if (props.tx.memo) return props.tx.memo;
    if (fx()) return t('Currency Exchange');
    if (split()) return accountName(other()!.account);
    return (
      others()
        .slice(0, 2)
        .map((p) => accountName(p.posting.account))
        .join(', ') + (others().length > 2 ? '…' : '') || t('Journal Entry')
    );
  };
  const summary = () => {
    if (pool())
      return t(
        'Shared pool · {0} co-leg · {1} opposite legs',
        props.analysis.coSideCount,
        props.analysis.oppositeCount,
      );
    if (fx())
      return others()
        .map(({ posting: p }) => accountName(p.account) + ' (' + p.amount + ' ' + p.currency + ')')
        .join(' · ');
    return others()
      .slice(0, 3)
      .map(({ posting: p }) => (p.payee ? '@' + p.payee : accountName(p.account)))
      .join(', ');
  };
  return (
    <>
      <View class={detailCell + ' gap-0.5'}>
        <If
          when={pool() || fx() || split()}
          else={
            <>
              <Row class="gap-1.5">
                <If when={other()}>{(p) => <AccountLink name={p().account} />}</If>
                <Secondary when={props.tx.memo} class="shrink truncate">
                  {'· ' + props.tx.memo}
                </Secondary>
                {props.children}
              </Row>
              <Row when={payee() || other()?.memo} class="gap-1.5">
                <If when={payee()}>{(name) => <Payee name={name()} />}</If>
                <Caption when={other()?.memo} class="shrink truncate">
                  {other()?.memo}
                </Caption>
              </Row>
            </>
          }
        >
          <Row class="gap-1.5">
            <If when={!split()}>
              <Badge
                accent
                text={
                  fx()
                    ? t('FX')
                    : t(
                        '{0}→{1} POOL',
                        props.analysis.sources.length,
                        props.analysis.allocations.length,
                      )
                }
              />
            </If>
            <Text class="shrink truncate text-sm font-medium text-ink">{title()}</Text>
            <If when={split()}>
              <Badge text={t('+{0} legs', others().length)} />
            </If>
            {props.children}
          </Row>
          <Caption class="truncate">{summary()}</Caption>
        </If>
      </View>
      <View class={metaCell(false)}>
        <Metadata tx={props.tx} analysis={props.analysis} />
      </View>
    </>
  );
}

function PostingRow(props: { leg: AnalyzedPosting; flow: boolean; tx: TransactionDto }) {
  const p = () => props.leg.posting;
  return (
    <View class="flex-row items-start">
      <View class={dateCell} />
      <View class={detailCell}>
        <View class="ml-1 border-l-2 border-accent/30 pl-3 py-1 gap-0.5">
          <Row class="gap-1.5 flex-wrap">
            <If when={p().payee}>{(name) => <Payee name={name()} />}</If>
            <Secondary when={p().memo} class="shrink">
              {p().memo}
            </Secondary>
            <Each of={p().tags.filter((tag) => !props.tx.tags.includes(tag))}>
              {(tag) => <Tag name={tag()} posting />}
            </Each>
          </Row>
          <FinePrint>{p().account}</FinePrint>
        </View>
      </View>
      <If when={props.flow}>
        <View class={splitCell} />
      </If>
      <View class={metaCell(props.flow)} />
      <View class={deltaCell(props.flow) + ' py-1'}>
        <Money
          small
          flow={props.flow}
          value={{ currency: p().currency, amount: formatExactDecimal(props.leg.exactAmount) }}
        />
      </View>
      <View class={balanceCell} />
      <View class={actionsCell} />
    </View>
  );
}

function JournalSide(props: {
  legs: AnalyzedPosting[];
  totals: CurrencyAmount[];
  allocation?: boolean;
}) {
  const hasSelf = () => props.legs.some((p) => p.isSelf);
  return (
    <View class="flex-1 min-w-0 gap-1 p-2 rounded-[2px] bg-slip border border-line">
      <Row class="gap-2 justify-between border-b border-line border-dashed pb-1">
        <FinePrint class="uppercase font-bold">
          {t(props.allocation ? 'Allocations (+ Inflow)' : 'Sources (− Outflow)')}
        </FinePrint>
        <FinePrint class="shrink text-right font-bold">
          {formatCompactCurrencyList(props.totals, { showPlus: props.allocation })}
        </FinePrint>
      </Row>
      <Each of={props.legs} key="index">
        {(leg) => (
          <Row
            class="gap-1.5 rounded-[2px] border px-1.5 py-1"
            classList={{
              'bg-selected border-accent/40': leg().isSelf,
              'bg-paper border-line': !leg().isSelf,
            }}
          >
            <View class="flex-1 min-w-0 gap-0.5 items-start">
              <Row class="gap-1">
                <Swatch fixed color={rootColor(accountInfo(leg().posting.account).rootType)} />
                <AccountLink name={leg().posting.account} full />
                <If when={leg().isSelf || hasSelf()}>
                  <Badge
                    accent={leg().isSelf}
                    text={leg().isSelf ? t('THIS') : t(props.allocation ? 'CO-LEG' : 'CO-PAYER')}
                  />
                </If>
              </Row>
              <Row
                when={leg().posting.payee || leg().posting.memo || leg().posting.tags.length}
                class="gap-1 flex-wrap"
              >
                <If when={leg().posting.payee}>{(payee) => <Payee name={payee()} />}</If>
                <Caption when={leg().posting.memo} class="shrink">
                  {leg().posting.memo}
                </Caption>
                <Each of={leg().posting.tags}>{(tag) => <Tag name={tag()} posting />}</Each>
              </Row>
            </View>
            <Money
              small
              value={{
                amount: formatExactDecimal(leg().exactAmount),
                currency: leg().posting.currency,
              }}
            />
          </Row>
        )}
      </Each>
    </View>
  );
}

function Journal(props: Details) {
  const kind = () =>
    props.analysis.topology === 'fx-exchange'
      ? t('(Multi-Currency Exchange)')
      : props.analysis.topology === 'pool-m-n'
        ? t('(Unattributed M:N Pool)')
        : '';
  return (
    <View class="px-4 py-2 border-b border-line" testID="entry-detail">
      <View class="rounded-[2px] border border-dashed border-accent/50 bg-selected/50 px-3 py-2.5 gap-2">
        <Row class="border-b border-dashed border-accent/40 pb-1 gap-2">
          <Text class="text-xs font-bold text-accent">
            {t('COMPLETE BALANCED JOURNAL · tx #{0}', props.tx.id)}
          </Text>
          <Caption>{kind()}</Caption>
          <Text class="ml-auto text-xs font-bold text-positive">
            {props.analysis.topology === 'fx-exchange' ? t('Balanced') + ' ✓' : 'Σ = 0.00 ✓'}
          </Text>
        </Row>
        <View class="flex-row gap-2.5">
          <JournalSide
            legs={props.analysis.sources}
            totals={props.analysis.sourceTotalsByCurrency}
          />
          <JournalSide
            allocation
            legs={props.analysis.allocations}
            totals={props.analysis.allocationTotalsByCurrency}
          />
        </View>
      </View>
    </View>
  );
}

function AssertionCells(props: { item: BalanceAssertionStatusDto; account: StatementAccount }) {
  const flow = () => isFlowAccount(props.account.rootType);
  const color = () => (props.item.passed ? 'text-positive' : 'text-negative');
  const amount = (value: string) =>
    formatAmountDisplay(value, { minDecimals: defaultDisplayDecimals(props.item.currency) });
  return (
    <>
      <Row class={detailCell + ' gap-2'}>
        <Text class={'text-xs font-bold ' + color()}>
          {t(props.item.passed ? 'EOD PASS' : 'MISMATCH')}
        </Text>
        <Text class="shrink text-[13px] text-ink truncate">
          {t(
            'EOD Balance Assertion · {0}',
            props.item.account === props.account.prefix ? t('Verified') : props.item.account,
          )}
        </Text>
      </Row>
      <If when={flow()}>
        <View class={splitCell}>
          <Caption>—</Caption>
        </View>
      </If>
      <Secondary class={metaCell(flow()) + ' tabular-nums'}>
        {t('Exp {0}', amount(props.item.expected))}
      </Secondary>
      <Text class={deltaCell(flow()) + ' text-[13px] font-bold tabular-nums text-right ' + color()}>
        {'Δ ' +
          (props.item.passed
            ? '0.00'
            : formatAmountDisplay(props.item.difference, { showPlus: true }))}
      </Text>
      <View class={balanceCell}>
        <Money balance value={{ currency: props.item.currency, amount: props.item.actual }} />
      </View>
    </>
  );
}

export function StatementRow(props: {
  row: RegisterRowDto;
  index: number;
  account: StatementAccount;
  showAuto: boolean;
  selected: boolean;
  expanded: boolean;
  toggle: (id: number) => void;
}) {
  const tx = () => props.row.transaction;
  const assertion = () => props.row.balanceAssertion;
  const flow = () => isFlowAccount(props.account.rootType);
  const analysis = computed(() => {
    const current = tx();
    const matched = props.row.matchedPostingIndices;
    return current
      ? analyzeTransactionForAccount(
          current,
          matched ? new Set(matched) : props.account.prefix,
          props.showAuto,
        )
      : null;
  });
  const grouped = () => (analysis()?.selfPostings.length ?? 0) > 1;
  const expandable = () => !!tx() && analysis()?.topology !== 'simple-1-1';
  const expanded = () => expandable() && props.expanded;
  const selected = () => props.selected || expanded();
  const running = computed(() =>
    computeRowDisplayRunningBalance(
      props.row.runningBalance,
      props.account.includeOpening ? props.account.opening : undefined,
    ),
  );
  function toggle() {
    selectRow(props.index);
    const current = tx();
    if (current && expandable()) props.toggle(current.id);
  }
  function Expand() {
    return (
      <If when={expandable()}>
        <Button
          class="size-4 rounded-[2px] items-center justify-center hover:bg-subtle focus-visible:ring-1 focus-visible:ring-accent"
          accessibilityLabel={t(expanded() ? 'Collapse {0}' : 'Expand {0}', t('Journal Entry'))}
          accessibilityState={{ expanded: expanded() }}
          onPress={toggle}
        >
          <Icon name={expanded() ? 'chevron-up' : 'chevron-down'} size={14} tone="accent" />
        </Button>
      </If>
    );
  }
  return (
    <View>
      <View
        role="row"
        accessibilityLabel={entryTitle(props.row)}
        accessibilityState={{
          selected: props.selected,
          expanded: expandable() ? expanded() : undefined,
        }}
        testID={'register-row-' + props.index}
        class="group min-h-10 gap-1 border-b border-line/70 py-2 active:bg-selected focus-visible:ring-2 focus-visible:ring-accent transition-colors"
        classList={{
          'bg-selected': !!tx() && selected(),
          'hover:bg-hover': !!tx() && !selected(),
          'bg-positive-soft/60 hover:bg-positive-soft': assertion()?.passed === true,
          'bg-negative-soft/60 hover:bg-negative-soft': assertion()?.passed === false,
          'outline-1 outline-accent': selected(),
        }}
        onPress={(event) => {
          if (event.clickCount === 2 && tx() && !writeLocked()) ledger.openEditTransaction(tx()!);
          else toggle();
        }}
      >
        <View class="flex-row items-start">
          <Row class={dateCell + ' gap-1'}>
            <Secondary class="tabular-nums">{getRowDate(props.row)}</Secondary>
            <If when={tx()?.status === 'pending'}>
              <Button
                class="w-3 h-4 items-center justify-center hover:bg-warning-soft focus-visible:ring-1 focus-visible:ring-accent"
                testID={props.selected ? 'mark-cleared' : undefined}
                disabled={writeLocked()}
                tooltip={<Hint text={t('Pending') + ' · ' + t('Mark cleared')} />}
                accessibilityLabel={t('Mark cleared')}
                onPress={() => {
                  selectRow(props.index);
                  void ledger.clearSelectedTransaction();
                }}
              >
                <View class="size-1.5 rounded-[1px] bg-warning" />
              </Button>
            </If>
          </Row>
          <If when={analysis()}>
            {(a) => (
              <>
                <If
                  when={flow()}
                  else={
                    <StockDetail tx={tx()!} analysis={a()}>
                      <Expand />
                    </StockDetail>
                  }
                >
                  <FlowDetail tx={tx()!} account={props.account} analysis={a()}>
                    <Expand />
                  </FlowDetail>
                </If>
                <View class={deltaCell(flow()) + ' gap-0.5'}>
                  <Each of={props.row.matchedNet ?? a().selfNetByCurrency} key={(v) => v.currency}>
                    {(v) => <Money value={v()} flow={flow()} />}
                  </Each>
                  <Caption when={grouped()} class="text-right">
                    {t('{0} postings', a().selfPostings.length)}
                  </Caption>
                </View>
                <View class={balanceCell + ' gap-0.5'}>
                  <Each of={running()} key={(v) => v.currency}>
                    {(v) => <Money balance value={v()} />}
                  </Each>
                </View>
              </>
            )}
          </If>
          <If when={assertion()}>
            {(bal) => <AssertionCells account={props.account} item={bal()} />}
          </If>
          <View
            class={actionsCell}
            classList={{
              'opacity-0 group-hover:opacity-100 focus-within:opacity-100': !props.selected,
            }}
          >
            <EntryActions row={props.row} selected={props.selected} />
          </View>
        </View>
        <If when={grouped()}>
          <Each of={analysis()!.selfPostings} key="index">
            {(leg) => <PostingRow tx={tx()!} leg={leg()} flow={flow()} />}
          </Each>
        </If>
      </View>
      <If when={expanded()}>
        <Journal tx={tx()!} analysis={analysis()!} />
      </If>
    </View>
  );
}
