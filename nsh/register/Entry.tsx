import { token, computed, Text, View } from 'nsh';
import { Block, Row, Body, Caption, ConditionalText, Figure, Note } from '../primitives';
import { AlertDialog, Button as Pressable } from 'nsh/base';
import type * as api from '../api/types';
import * as accounts from '../../src/features/accounts/accountAnalysis';
import { formatAmountDisplay, type ExactDecimal } from '../../src/lib/decimal';
import { getRowDate, parsePostingAccountDisplay } from '../../src/lib/ledger/account';
import { formatCompactCurrencyList, formatHeroAmount } from '../../src/lib/ledger/currency';
import { formatPostingLinkLabel, getBusinessPostings } from '../../src/lib/ledger/links';
import { ledger, t } from '../store';
import { ToolButton, Icon, Hint } from '../ui';

export interface StatementAccount {
  prefix: string;
  raw: boolean;
  includeOpening: boolean;
  opening: Map<string, ExactDecimal>;
  rootType: api.AccountRootType;
}

export function accountInfo(account: string) {
  return parsePostingAccountDisplay(account, ledger.knownOwners, ledger.ownerEmojis);
}

export function accountName(account: string, fullWithoutOwner = false) {
  const info = accountInfo(account);
  if (fullWithoutOwner && !info.owner) return account;
  return [info.ownerEmoji ?? info.ownerFallback, info.shortName].filter(Boolean).join(' ');
}

export function entryTitle(row: api.RegisterRowDto) {
  const tx = row.transaction;
  if (!tx) return row.balanceAssertion?.account ?? t('End-of-Day Balance Assertion');
  return tx.memo || tx.postings.find((p) => p.payee)?.payee || t('Journal Entry');
}

function detailLine(tx: api.TransactionDto, account: StatementAccount) {
  const others = getBusinessPostings(tx).filter(
    (posting) => !accounts.matchesAccountPrefix(posting.account, account.prefix),
  );
  const names = others.map((posting) => accountName(posting.account));
  const payees = [...new Set(tx.postings.map((posting) => posting.payee).filter(Boolean))];
  return [
    names.join(', '),
    ...payees.map((payee) => '@' + payee),
    tx.project,
    ...tx.tags.map((tag) => '#' + tag),
  ]
    .filter(Boolean)
    .join(' · ');
}

function statementAmounts(row: api.RegisterRowDto, account: StatementAccount) {
  const delta = accounts.computeRowDisplayRunningBalance(
    row.matchedNet,
    account.opening,
    false,
    account.rootType,
    account.raw,
  );
  const balance = accounts.computeRowDisplayRunningBalance(
    row.runningBalance,
    account.opening,
    account.includeOpening,
    account.rootType,
    account.raw,
  );
  const flow = accounts.isFlowAccount(account.rootType);
  const label = account.includeOpening
    ? t(flow ? 'All-Time Cumul' : 'Running Bal')
    : t(flow ? 'Period Cumul' : 'Filtered Cumul');
  return {
    label,
    delta: formatCompactCurrencyList(delta, { showPlus: true, emptyLabel: '—' }),
    balance: formatCompactCurrencyList(balance, { emptyLabel: '—' }),
  };
}

export function Amount(props: { posting: api.PostingDto }) {
  const amount = computed(() => formatHeroAmount(props.posting.amount, props.posting.currency));
  return (
    <Text
      class="text-right text-sm font-medium tabular-nums"
      style={{
        color: token(
          amount().tone === 'neutral'
            ? 'ink'
            : amount().tone === 'positive'
              ? 'positive'
              : 'negative',
        ),
      }}
    >
      {amount().plainText} {props.posting.currency}
    </Text>
  );
}

export function visiblePostings(tx: api.TransactionDto | null, showAuto: boolean) {
  if (!tx) return [];
  return showAuto ? tx.postings : getBusinessPostings(tx);
}

export function EntryRow(props: {
  row: api.RegisterRowDto;
  account?: StatementAccount;
  selected: boolean;
  expanded: boolean;
  showAuto: boolean;
  onPress: () => void;
  testID: string;
  narrow: boolean;
}) {
  const tx = () => props.row.transaction;
  const assertion = () => props.row.balanceAssertion;
  const postings = computed(() => visiblePostings(tx(), props.showAuto));
  const totals = computed(() =>
    props.account ? statementAmounts(props.row, props.account) : null,
  );
  const meta = computed(() => {
    const current = tx();
    if (!current) return '';
    if (props.account) return detailLine(current, props.account);
    const hidden = current.postings.length - postings().length;
    return [
      current.project,
      ...current.tags.map((s) => '#' + s),
      hidden ? t('+{0} trading', hidden) : '',
    ]
      .filter(Boolean)
      .join('  ');
  });
  return (
    <Pressable
      testID={props.testID}
      class="gap-1.5 border-b border-line px-4 py-3 transition-colors hover:bg-subtle active:bg-selected focus-visible:ring-2 focus-visible:ring-accent"
      classList={{ 'bg-selected': props.selected }}
      accessibilityState={{ selected: props.selected }}
      onPress={() => props.onPress()}
    >
      <Row class="gap-2">
        <Caption when={props.account && !props.narrow} class="w-24 tabular-nums">
          {getRowDate(props.row)}
        </Caption>
        <View class="min-w-0 flex-1 gap-1">
          <Row class="gap-2">
            <Body class="min-w-0 shrink truncate font-semibold">{entryTitle(props.row)}</Body>
            <ConditionalText
              when={tx()?.status === 'pending'}
              class="text-xs font-medium text-warning"
            >
              {t('Pending')}
            </ConditionalText>
            <ConditionalText
              when={tx()?.kind === 'exchange'}
              class="text-xs font-medium text-accent"
            >
              {t('FX')}
            </ConditionalText>
            <If when={tx() && tx()?.id === ledger.lastPastedTx?.id}>
              <Icon name="check" tone="positive" />
            </If>
          </Row>
          <Caption when={meta()} class="truncate">
            {meta()}
          </Caption>
        </View>
        <Block when={totals() && tx()} class="max-w-1/2 items-end gap-1">
          <Figure class="text-right font-semibold">{totals()?.delta}</Figure>
          <Caption class="text-right tabular-nums">
            {totals()?.label} {totals()?.balance}
          </Caption>
        </Block>
        <If when={props.narrow}>
          <Icon name={props.expanded ? 'chevron-down' : 'chevron-right'} tone="muted" size={15} />
        </If>
      </Row>
      <If when={!props.account && tx()}>
        <Each of={postings().slice(0, 3)} key="index">
          {(posting) => (
            <Row class="gap-3">
              <Note class="min-w-0 flex-1 truncate">
                {accountName(posting().account)}
                {posting().payee ? ' · @' + posting().payee : ''}
              </Note>
              <Amount posting={posting()} />
            </Row>
          )}
        </Each>
        <Caption when={postings().length > 3}>{t('+{0} legs', postings().length - 3)}</Caption>
      </If>
      <If when={assertion()}>
        {(item) => (
          <View class="flex-row flex-wrap justify-between gap-2">
            <Note>
              {t('Exp {0}', formatAmountDisplay(item().expected))} {item().currency}
            </Note>
            <Text class={item().passed ? 'text-sm text-positive' : 'text-sm text-negative'}>
              {item().passed
                ? t('Verified')
                : t(
                    'actual {0} (Δ {1})',
                    formatAmountDisplay(item().actual),
                    formatAmountDisplay(item().difference),
                  )}
            </Text>
          </View>
        )}
      </If>
    </Pressable>
  );
}

function Tags(props: { values: string[]; scope: 'posting' | 'transaction' }) {
  return (
    <Each of={props.values}>
      {(tag) => (
        <ToolButton
          label={'#' + tag()}
          tone="ghost"
          onPress={() => void ledger.setFilter({ tag: tag(), tagScope: props.scope })}
        />
      )}
    </Each>
  );
}

function PostingLine(props: { item: api.PostingDto; matched: boolean }) {
  const amount = computed(() => formatHeroAmount(props.item.amount, props.item.currency));
  return (
    <View class="gap-1.5 border-t border-line pt-3">
      <Row class="flex-wrap justify-between gap-1">
        <ConditionalText when={props.matched} class="text-xs font-semibold text-accent">
          {t('THIS')}
        </ConditionalText>
        <Caption when={props.item.autoTrading}>{t('Auto trading')}</Caption>
        <Pressable
          class="max-w-full rounded-[1.5px] hover:bg-subtle active:bg-selected focus-visible:ring-2 focus-visible:ring-accent"
          accessibilityLabel={t('Open Single Account view: {0}', props.item.account)}
          onPress={() => void ledger.openAccountView(props.item.account)}
        >
          <Text class="text-sm font-medium text-accent">{props.item.account}</Text>
        </Pressable>
        <Amount posting={props.item} />
      </Row>
      <Caption when={amount().exprText} class="tabular-nums">
        {t('Raw posting expression: {0}', amount().exprText)}
      </Caption>
      <Note when={props.item.memo}>{props.item.memo}</Note>
      <Block
        when={props.item.payee || props.item.tags.length || props.item.links?.length}
        class="flex-row flex-wrap gap-1.5"
      >
        <ToolButton
          when={props.item.payee}
          label={'@' + props.item.payee}
          tone="ghost"
          accessibilityLabel={t('Filter by payee: {0}', props.item.payee)}
          onPress={() => void ledger.setFilter({ payee: props.item.payee })}
        />
        <Tags values={props.item.tags} scope="posting" />
        <Each of={props.item.links ?? []}>
          {(link) => (
            <ToolButton
              label={formatPostingLinkLabel(link())}
              accessibilityLabel={'^' + link()}
              tone={ledger.filter.link === link() ? 'selected' : 'default'}
              onPress={() => void ledger.filterByLink(link())}
            />
          )}
        </Each>
      </Block>
    </View>
  );
}

function AssertionDetail(props: { item: api.BalanceAssertionStatusDto; activeAccount?: string }) {
  const values = () => [
    { label: t('Expected'), amount: props.item.expected },
    { label: t('Actual'), amount: props.item.actual },
    { label: t('Delta'), amount: props.item.difference },
  ];
  return (
    <View class="gap-4">
      <Row class="gap-2">
        <Icon
          name={props.item.passed ? 'circle-check' : 'circle-alert'}
          tone={props.item.passed ? 'positive' : 'negative'}
          size={16}
        />
        <Text
          class={
            props.item.passed
              ? 'text-sm font-medium text-positive'
              : 'text-sm font-medium text-negative'
          }
        >
          {props.item.passed ? t('Verified') : t('EOD MISMATCH')}
        </Text>
      </Row>
      <View class="gap-[8px] rounded-[2px] bg-slip border-y border-dashed border-line p-[10px]">
        <Each of={values()} key="index">
          {(value, index) => (
            <View
              class="flex-row flex-wrap justify-between gap-2"
              classList={{ 'border-t border-line pt-3': index() === 2 }}
            >
              <Note>{value().label}</Note>
              <Figure class="font-semibold">
                {formatCompactCurrencyList([
                  { currency: props.item.currency, amount: value().amount },
                ])}
              </Figure>
            </View>
          )}
        </Each>
      </View>
      <Block when={props.activeAccount !== props.item.account} class="flex-row flex-wrap gap-2">
        <ToolButton
          label={t('Statement view')}
          testID="assertion-statement"
          icon="list"
          onPress={() => void ledger.openAccountView(props.item.account)}
        />
        <ToolButton
          label={t('New balance assertion')}
          icon="plus"
          disabled={writeLocked()}
          onPress={() => ledger.openNewBalanceAssertion(props.item.account)}
        />
      </Block>
    </View>
  );
}

export function writeLocked() {
  const version = ledger.isBookshelfActive
    ? ledger.archiveMonthLoadedVersion
    : ledger.registerLoadedVersion;
  return ledger.isMutationsLocked || ledger.busy || version !== ledger.summary?.snapshotVersion;
}

export async function remove(row: api.RegisterRowDto) {
  if (writeLocked()) return;
  const version = ledger.summary?.snapshotVersion;
  const { action } = await AlertDialog.show({
    title: row.transaction ? t('Delete transaction') : t('Delete balance assertion'),
    description: [getRowDate(row), entryTitle(row)].join(' · '),
    actions: [
      { id: 'cancel', label: t('Cancel'), role: 'cancel' },
      { id: 'delete', label: t('Delete'), role: 'destructive' },
    ],
  });
  if (action !== 'delete' || writeLocked() || version !== ledger.summary?.snapshotVersion) return;
  if (row.transaction) await ledger.removeTransaction(row.transaction.id);
  else if (row.balanceAssertion)
    await ledger.removeBalanceAssertion(row.balanceAssertion.id, version);
}

// Only the selected slip exposes action IDs. The detail view has a single row.
export function EntryActions(props: { row: api.RegisterRowDto; selected?: boolean }) {
  const slip = 'selected' in props;
  function Action(item: {
    id: 'edit-transaction' | 'duplicate-transaction' | 'posting-actions' | 'delete-entry';
    icon: string;
    name: string;
    label?: string;
    onPress: () => void;
  }) {
    const deleting = () => item.id === 'delete-entry';
    if (!slip && !deleting()) {
      return (
        <ToolButton
          testID={item.id}
          icon={item.icon}
          label={item.label}
          accessibilityLabel={item.name}
          tone={item.id === 'edit-transaction' ? 'selected' : undefined}
          disabled={writeLocked()}
          onPress={item.onPress}
        />
      );
    }
    return (
      <Pressable
        class={
          slip
            ? 'h-[18px] w-[15px] items-center justify-center rounded-[1.5px] hover:bg-hover disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent'
            : 'h-[24px] flex-row items-center gap-[5px] rounded-[1.5px] px-2 hover:bg-subtle disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent'
        }
        testID={!slip || props.selected ? item.id : undefined}
        disabled={writeLocked()}
        onPress={item.onPress}
        tooltip={slip ? <Hint text={item.name} /> : undefined}
        accessibilityLabel={item.name}
      >
        <Icon name={item.icon} size={slip ? 12 : 15} tone={deleting() ? 'negative' : 'secondary'} />
        <ConditionalText
          when={!slip && props.row.balanceAssertion}
          class="text-xs font-semibold text-negative"
        >
          {item.name}
        </ConditionalText>
      </Pressable>
    );
  }
  return (
    <View
      class={slip ? 'flex-row items-center' : 'flex-row flex-wrap gap-2 border-t border-line pt-3'}
    >
      <If when={props.row.transaction}>
        {(tx) => (
          <>
            <Action
              id="edit-transaction"
              icon="pencil"
              name={t(slip ? 'Edit transaction' : 'Edit')}
              label={t('Edit')}
              onPress={() => ledger.openEditTransaction(tx())}
            />
            <Action
              id="duplicate-transaction"
              icon="copy"
              name={t('Duplicate transaction')}
              onPress={() => ledger.openDuplicateTransaction(tx())}
            />
            <Action
              id="posting-actions"
              icon="split"
              name={t('Refund / Installment / Repeat')}
              label={t('Posting Actions')}
              onPress={() => ledger.openPostingActions(tx())}
            />
          </>
        )}
      </If>
      <Action
        id="delete-entry"
        icon="trash-2"
        name={t(props.row.transaction ? 'Delete transaction' : 'Delete balance assertion')}
        onPress={() => void remove(props.row)}
      />
    </View>
  );
}

export function EntryDetail(props: {
  row: api.RegisterRowDto;
  inline?: boolean;
  account?: StatementAccount;
  showAuto: boolean;
}) {
  const analysis = computed(() => {
    const tx = props.row.transaction;
    return props.account && tx
      ? accounts.analyzeTransactionForAccount(
          tx,
          props.row.matchedPostingIndices
            ? new Set(props.row.matchedPostingIndices)
            : props.account.prefix,
          props.showAuto,
        )
      : null;
  });
  const matched = computed(() => new Set(analysis()?.selfPostings.map((p) => p.posting)));
  return (
    <View class="gap-3" testID="entry-detail">
      <View class="gap-1">
        <Caption class="font-medium tabular-nums">{getRowDate(props.row)}</Caption>
        <Text class="text-[17px] font-semibold text-ink">{entryTitle(props.row)}</Text>
      </View>
      <If when={props.row.transaction}>
        {(tx) => (
          <>
            <Row class="flex-wrap gap-2">
              <Caption class="font-medium">
                {t(tx().kind === 'exchange' ? 'Exchange' : 'Standard')}
              </Caption>
              <Text
                class={tx().status === 'pending' ? 'text-xs text-warning' : 'text-xs text-positive'}
              >
                {t(tx().status === 'pending' ? 'Pending' : 'Cleared')}
              </Text>
              <ToolButton
                when={tx().status === 'pending'}
                label={t('Mark cleared')}
                disabled={writeLocked()}
                testID="mark-cleared"
                onPress={() => void ledger.clearSelectedTransaction()}
              />
            </Row>
            <If when={props.inline}>
              <EntryActions row={props.row} />
            </If>
            <Block when={tx().tags.length || tx().project} class="flex-row flex-wrap gap-1.5">
              <ToolButton
                when={tx().project}
                label={tx().project ?? ''}
                tone="selected"
                onPress={() => void ledger.setFilter({ project: tx().project })}
              />
              <Tags values={tx().tags} scope="transaction" />
            </Block>
            <Note when={analysis()?.topology === 'pool-m-n'}>
              {t(
                'Shared pool · {0} co-leg · {1} opposite legs',
                analysis()?.coSideCount,
                analysis()?.oppositeCount,
              )}
            </Note>
            <Block
              when={analysis() && analysis()?.topology !== 'simple-1-1'}
              class="gap-[4px] rounded-[2px] bg-slip border-y border-dashed border-line p-[8px]"
            >
              <Caption class="font-medium">{t('Sources (− Outflow)')}</Caption>
              <Figure class="font-semibold">
                {formatCompactCurrencyList(analysis()?.sourceTotalsByCurrency ?? [])}
              </Figure>
              <Caption class="pt-2 font-medium">{t('Allocations (+ Inflow)')}</Caption>
              <Figure class="font-semibold">
                {formatCompactCurrencyList(analysis()?.allocationTotalsByCurrency ?? [], {
                  showPlus: true,
                })}
              </Figure>
            </Block>
            <Each of={visiblePostings(tx(), props.showAuto)} key="index">
              {(item) => <PostingLine item={item()} matched={matched().has(item())} />}
            </Each>
          </>
        )}
      </If>
      <If when={props.row.balanceAssertion}>
        {(item) => <AssertionDetail item={item()} activeAccount={props.account?.prefix} />}
      </If>
      <If when={!props.inline || !props.row.transaction}>
        <EntryActions row={props.row} />
      </If>
    </View>
  );
}
