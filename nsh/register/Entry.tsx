import { computed, Text, View } from 'nsh';
import { AlertDialog, Button as Pressable } from 'nsh/base';
import type {
  AccountRootType,
  BalanceAssertionStatusDto,
  PostingDto,
  RegisterRowDto,
  TransactionDto,
} from '../api/types';
import {
  analyzeTransactionForAccount,
  computeRowDisplayRunningBalance,
  isFlowAccount,
  matchesAccountPrefix,
} from '../features/accounts/accountAnalysis';
import { formatAmountDisplay, type ExactDecimal } from '../lib/decimal';
import { getRowDate, parsePostingAccountDisplay } from '../lib/ledger/account';
import { formatCompactCurrencyList, formatHeroAmount } from '../lib/ledger/currency';
import { formatPostingLinkLabel, getBusinessPostings } from '../lib/ledger/links';
import { ledger, t } from '../store';
import { Button, colors, Icon } from '../ui';

export interface StatementAccount {
  prefix: string;
  raw: boolean;
  includeOpening: boolean;
  opening: Map<string, ExactDecimal>;
  rootType: AccountRootType;
}

function accountName(posting: PostingDto) {
  const info = parsePostingAccountDisplay(posting.account, ledger.knownOwners, ledger.ownerEmojis);
  return [info.ownerEmoji ?? info.ownerFallback, info.shortName].filter(Boolean).join(' ');
}

export function entryTitle(row: RegisterRowDto) {
  const tx = row.transaction;
  if (!tx) return row.balanceAssertion?.account ?? t('End-of-Day Balance Assertion');
  return tx.memo || tx.postings.find((p) => p.payee)?.payee || t('Journal Entry');
}

function detailLine(tx: TransactionDto, account: StatementAccount) {
  const others = getBusinessPostings(tx).filter(
    (posting) => !matchesAccountPrefix(posting.account, account.prefix),
  );
  const names = others.map((posting) => accountName(posting));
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

function statementAmounts(row: RegisterRowDto, account: StatementAccount) {
  const delta = computeRowDisplayRunningBalance(
    row.matchedNet,
    account.opening,
    false,
    account.rootType,
    account.raw,
  );
  const balance = computeRowDisplayRunningBalance(
    row.runningBalance,
    account.opening,
    account.includeOpening,
    account.rootType,
    account.raw,
  );
  const flow = isFlowAccount(account.rootType);
  const label = account.includeOpening
    ? t(flow ? 'All-Time Cumul' : 'Running Bal')
    : t(flow ? 'Period Cumul' : 'Filtered Cumul');
  return {
    label,
    delta: formatCompactCurrencyList(delta, { showPlus: true, emptyLabel: '—' }),
    balance: formatCompactCurrencyList(balance, { emptyLabel: '—' }),
  };
}

export function Amount(props: { posting: PostingDto }) {
  const amount = computed(() => formatHeroAmount(props.posting.amount, props.posting.currency));
  return (
    <Text
      class="text-right text-sm font-medium tabular-nums"
      style={{
        color:
          amount().tone === 'neutral'
            ? colors().ink
            : amount().tone === 'positive'
              ? colors().positive
              : colors().negative,
      }}
    >
      {amount().plainText} {props.posting.currency}
    </Text>
  );
}

export function EntryRow(props: {
  row: RegisterRowDto;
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
  const postings = computed(
    () => tx()?.postings.filter((p) => !p.autoTrading || props.showAuto) ?? [],
  );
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
      <View class="flex-row items-center gap-2">
        <If when={props.account && !props.narrow}>
          <Text class="w-24 text-xs tabular-nums text-muted">{getRowDate(props.row)}</Text>
        </If>
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row items-center gap-2">
            <Text class="min-w-0 shrink truncate text-sm font-semibold text-ink">
              {entryTitle(props.row)}
            </Text>
            <If when={tx()?.status === 'pending'}>
              <Text class="text-xs font-medium text-warning">{t('Pending')}</Text>
            </If>
            <If when={tx()?.kind === 'exchange'}>
              <Text class="text-xs font-medium text-accent">{t('FX')}</Text>
            </If>
            <If when={tx() && tx()?.id === ledger.lastPastedTx?.id}>
              <Icon name="check" color={colors().positive} />
            </If>
          </View>
          <If when={meta()}>
            <Text class="truncate text-xs text-muted">{meta()}</Text>
          </If>
        </View>
        <If when={totals() && tx()}>
          <View class="max-w-1/2 items-end gap-1">
            <Text class="text-right text-sm font-semibold tabular-nums text-ink">
              {totals()?.delta}
            </Text>
            <Text class="text-right text-xs tabular-nums text-muted">
              {totals()?.label} {totals()?.balance}
            </Text>
          </View>
        </If>
        <If when={props.narrow}>
          <Icon
            name={props.expanded ? 'chevron-down' : 'chevron-right'}
            color={colors().muted}
            size={15}
          />
        </If>
      </View>
      <If when={!props.account && tx()}>
        <Each of={postings().slice(0, 3)} key="index">
          {(posting) => (
            <View class="flex-row items-center gap-3">
              <Text class="min-w-0 flex-1 truncate text-sm text-muted">
                {accountName(posting())}
                {posting().payee ? ' · @' + posting().payee : ''}
              </Text>
              <Amount posting={posting()} />
            </View>
          )}
        </Each>
        <If when={postings().length > 3}>
          <Text class="text-xs text-muted">{t('+{0} legs', postings().length - 3)}</Text>
        </If>
      </If>
      <If when={assertion()}>
        {(item) => (
          <View class="flex-row flex-wrap justify-between gap-2">
            <Text class="text-sm text-muted">
              {t('Exp {0}', formatAmountDisplay(item().expected))} {item().currency}
            </Text>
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

function PostingLine(props: { item: PostingDto; matched: boolean }) {
  const amount = computed(() => formatHeroAmount(props.item.amount, props.item.currency));
  return (
    <View class="gap-1.5 border-t border-line pt-3">
      <View class="flex-row flex-wrap items-center justify-between gap-1">
        <If when={props.matched}>
          <Text class="text-xs font-semibold text-accent">{t('THIS')}</Text>
        </If>
        <If when={props.item.autoTrading}>
          <Text class="text-xs text-muted">{t('Auto trading')}</Text>
        </If>
        <Pressable
          class="max-w-full rounded-[1.5px] hover:bg-subtle active:bg-selected focus-visible:ring-2 focus-visible:ring-accent"
          accessibilityLabel={t('Open Single Account view: {0}', props.item.account)}
          onPress={() => void ledger.openAccountView(props.item.account)}
        >
          <Text class="text-sm font-medium text-accent">{props.item.account}</Text>
        </Pressable>
        <Amount posting={props.item} />
      </View>
      <If when={amount().exprText}>
        <Text class="text-xs tabular-nums text-muted">
          {t('Raw posting expression: {0}', amount().exprText)}
        </Text>
      </If>
      <If when={props.item.memo}>
        <Text class="text-sm text-muted">{props.item.memo}</Text>
      </If>
      <If when={props.item.payee || props.item.tags.length || props.item.links?.length}>
        <View class="flex-row flex-wrap gap-1.5">
          <If when={props.item.payee}>
            {(payee) => (
              <Button
                label={'@' + payee()}
                small
                tone="ghost"
                accessibilityLabel={t('Filter by payee: {0}', payee())}
                onPress={() => void ledger.setFilter({ payee: payee() })}
              />
            )}
          </If>
          <Each of={props.item.tags}>
            {(tag) => (
              <Button
                label={'#' + tag()}
                small
                tone="ghost"
                onPress={() => void ledger.setFilter({ tag: tag(), tagScope: 'posting' })}
              />
            )}
          </Each>
          <Each of={props.item.links ?? []}>
            {(link) => (
              <Button
                label={formatPostingLinkLabel(link())}
                accessibilityLabel={'^' + link()}
                small
                tone={ledger.filter.link === link() ? 'selected' : 'default'}
                onPress={() => void ledger.filterByLink(link())}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function AssertionDetail(props: { item: BalanceAssertionStatusDto; activeAccount?: string }) {
  const values = () => [
    { label: t('Expected'), amount: props.item.expected },
    { label: t('Actual'), amount: props.item.actual },
    { label: t('Delta'), amount: props.item.difference },
  ];
  return (
    <View class="gap-4">
      <View class="flex-row items-center gap-2">
        <Icon
          name={props.item.passed ? 'circle-check' : 'circle-alert'}
          color={props.item.passed ? colors().positive : colors().negative}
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
      </View>
      <View class="gap-[8px] rounded-[2px] bg-slip border-y border-dashed border-line p-[10px]">
        <Each of={values()} key="index">
          {(value, index) => (
            <View
              class="flex-row flex-wrap justify-between gap-2"
              classList={{ 'border-t border-line pt-3': index() === 2 }}
            >
              <Text class="text-sm text-muted">{value().label}</Text>
              <Text class="text-sm font-semibold tabular-nums text-ink">
                {formatCompactCurrencyList([
                  { currency: props.item.currency, amount: value().amount },
                ])}
              </Text>
            </View>
          )}
        </Each>
      </View>
      <If when={props.activeAccount !== props.item.account}>
        <View class="flex-row flex-wrap gap-2">
          <Button
            label={t('Statement view')}
            testID="assertion-statement"
            icon="list"
            small
            onPress={() => void ledger.openAccountView(props.item.account)}
          />
          <Button
            label={t('New balance assertion')}
            icon="plus"
            small
            disabled={writeLocked()}
            onPress={() => ledger.openNewBalanceAssertion(props.item.account)}
          />
        </View>
      </If>
    </View>
  );
}

export function writeLocked() {
  const version = ledger.isBookshelfActive
    ? ledger.archiveMonthLoadedVersion
    : ledger.registerLoadedVersion;
  return ledger.isMutationsLocked || ledger.busy || version !== ledger.summary?.snapshotVersion;
}

export async function remove(row: RegisterRowDto) {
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

function EntryActions(props: { row: RegisterRowDto }) {
  return (
    <View class="flex-row flex-wrap gap-2 border-t border-line pt-3">
      <If when={props.row.transaction}>
        {(tx) => (
          <>
            <Button
              label={t('Edit')}
              icon="pencil"
              testID="edit-transaction"
              small
              tone="selected"
              disabled={writeLocked()}
              onPress={() => ledger.openEditTransaction(tx())}
            />
            <Button
              label=""
              accessibilityLabel={t('Duplicate transaction')}
              icon="copy"
              testID="duplicate-transaction"
              small
              disabled={writeLocked()}
              onPress={() => ledger.openDuplicateTransaction(tx())}
            />
            <Button
              label={t('Posting Actions')}
              icon="split"
              testID="posting-actions"
              small
              accessibilityLabel={t('Refund / Installment / Repeat')}
              disabled={writeLocked()}
              onPress={() => ledger.openPostingActions(tx())}
            />
          </>
        )}
      </If>
      <Pressable
        class="h-[24px] flex-row items-center gap-[5px] rounded-[1.5px] px-2 hover:bg-subtle disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"
        testID="delete-entry"
        disabled={writeLocked()}
        accessibilityLabel={t(
          props.row.transaction ? 'Delete transaction' : 'Delete balance assertion',
        )}
        onPress={() => void remove(props.row)}
      >
        <Icon name="trash-2" color={colors().negative} size={15} />
        <If when={props.row.balanceAssertion}>
          <Text class="text-xs font-semibold text-negative">{t('Delete balance assertion')}</Text>
        </If>
      </Pressable>
    </View>
  );
}

export function EntryDetail(props: {
  row: RegisterRowDto;
  inline?: boolean;
  account?: StatementAccount;
  showAuto: boolean;
}) {
  const analysis = computed(() => {
    const tx = props.row.transaction;
    return props.account && tx
      ? analyzeTransactionForAccount(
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
        <Text class="text-xs font-medium tabular-nums text-muted">{getRowDate(props.row)}</Text>
        <Text class="text-[17px] font-semibold text-ink">{entryTitle(props.row)}</Text>
      </View>
      <If when={props.row.transaction}>
        {(tx) => (
          <>
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-xs font-medium text-muted">
                {t(tx().kind === 'exchange' ? 'Exchange' : 'Standard')}
              </Text>
              <Text
                class={tx().status === 'pending' ? 'text-xs text-warning' : 'text-xs text-positive'}
              >
                {t(tx().status === 'pending' ? 'Pending' : 'Cleared')}
              </Text>
              <If when={tx().status === 'pending'}>
                <Button
                  label={t('Mark cleared')}
                  small
                  disabled={writeLocked()}
                  testID="mark-cleared"
                  onPress={() => void ledger.clearSelectedTransaction()}
                />
              </If>
            </View>
            <If when={props.inline}>
              <EntryActions row={props.row} />
            </If>
            <If when={tx().tags.length || tx().project}>
              <View class="flex-row flex-wrap gap-1.5">
                <If when={tx().project}>
                  {(project) => (
                    <Button
                      small
                      label={project()}
                      tone="selected"
                      onPress={() => void ledger.setFilter({ project: project() })}
                    />
                  )}
                </If>
                <Each of={tx().tags}>
                  {(tag) => (
                    <Button
                      small
                      label={'#' + tag()}
                      tone="ghost"
                      onPress={() => void ledger.setFilter({ tag: tag(), tagScope: 'transaction' })}
                    />
                  )}
                </Each>
              </View>
            </If>
            <If when={analysis()?.topology === 'pool-m-n'}>
              <Text class="text-sm text-muted">
                {t(
                  'Shared pool · {0} co-leg · {1} opposite legs',
                  analysis()?.coSideCount,
                  analysis()?.oppositeCount,
                )}
              </Text>
            </If>
            <If when={analysis() && analysis()?.topology !== 'simple-1-1'}>
              <View class="gap-[4px] rounded-[2px] bg-slip border-y border-dashed border-line p-[8px]">
                <Text class="text-xs font-medium text-muted">{t('Sources (− Outflow)')}</Text>
                <Text class="text-sm font-semibold tabular-nums text-ink">
                  {formatCompactCurrencyList(analysis()?.sourceTotalsByCurrency ?? [])}
                </Text>
                <Text class="pt-2 text-xs font-medium text-muted">
                  {t('Allocations (+ Inflow)')}
                </Text>
                <Text class="text-sm font-semibold tabular-nums text-ink">
                  {formatCompactCurrencyList(analysis()?.allocationTotalsByCurrency ?? [], {
                    showPlus: true,
                  })}
                </Text>
              </View>
            </If>
            <Each of={tx().postings.filter((p) => !p.autoTrading || props.showAuto)} key="index">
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
