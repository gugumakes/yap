import { token, computed, Text, View } from 'nsh';
import { AlertDialog, Button as Pressable } from 'nsh/base';
import type * as api from '../api/types';
import type { ExactDecimal } from '../lib/decimal';
import { getRowDate, parsePostingAccountDisplay } from '../lib/ledger/account';
import { formatHeroAmount } from '../lib/ledger/currency';
import { formatPostingLinkLabel, getBusinessPostings } from '../lib/ledger/links';
import { ledger, t } from '../store';
import { Secondary } from '../primitives';
import { Icon, Hint } from '../ui';

export interface StatementAccount {
  prefix: string;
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

// Only the selected transaction or assertion exposes action IDs.
export function EntryActions(props: { row: api.RegisterRowDto; selected: boolean }) {
  function Action(item: {
    id: 'edit-transaction' | 'duplicate-transaction' | 'posting-actions' | 'delete-entry';
    icon: string;
    name: string;
    onPress: () => void;
  }) {
    const deleting = () => item.id === 'delete-entry';
    return (
      <Pressable
        class="h-[18px] w-[15px] items-center justify-center rounded-[1.5px] hover:bg-hover disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"
        testID={props.selected ? item.id : undefined}
        disabled={writeLocked()}
        onPress={item.onPress}
        tooltip={<Hint text={item.name} />}
        accessibilityLabel={item.name}
      >
        <Icon name={item.icon} size={12} tone={deleting() ? 'negative' : 'secondary'} />
      </Pressable>
    );
  }
  return (
    <View class="flex-row items-center">
      <If when={props.row.transaction}>
        {(tx) => (
          <>
            <Action
              id="edit-transaction"
              icon="pencil"
              name={t('Edit transaction')}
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

export function Tag(props: { name: string; posting?: boolean }) {
  return (
    <Pressable
      class="max-w-full shrink rounded-[1.5px] px-[3px] py-px hover:bg-selected focus-visible:ring-1 focus-visible:ring-accent"
      classList={{
        'bg-subtle': props.posting,
        'border border-line bg-paper hover:border-strong': !props.posting,
      }}
      onPress={() =>
        void ledger.setFilter({
          tag: props.name,
          tagScope: props.posting ? 'posting' : 'effective',
        })
      }
    >
      <Text class="text-[12px] text-secondary truncate">{'#' + props.name}</Text>
    </Pressable>
  );
}

export function Payee(props: { name: string }) {
  return (
    <Pressable
      class="max-w-full shrink rounded-[1.5px] hover:bg-selected focus-visible:ring-1 focus-visible:ring-accent"
      accessibilityLabel={t('Filter by payee: {0}', props.name)}
      onPress={() => void ledger.setFilter({ payee: props.name })}
    >
      <Secondary class="truncate">{'@' + props.name}</Secondary>
    </Pressable>
  );
}

export function LinkBadge(props: { name: string }) {
  return (
    <Pressable
      class="px-[3px] rounded-[1.5px] border border-dashed border-accent/60 hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
      classList={{ 'bg-selected': ledger.filter.link === props.name }}
      accessibilityLabel={'^' + props.name}
      onPress={() => void ledger.filterByLink(props.name)}
    >
      <Text class="text-[12px] font-bold text-accent">{formatPostingLinkLabel(props.name)}</Text>
    </Pressable>
  );
}

export function Project(props: { name: string }) {
  return (
    <Pressable
      class="max-w-full min-w-0 shrink flex-row gap-1 px-1 py-px items-center rounded-[1.5px] bg-selected border border-accent/60 hover:border-accent focus-visible:ring-1 focus-visible:ring-accent border-dashed"
      tooltip={<Hint text={t('Transaction-level Project: {0}', props.name)} />}
      onPress={() => void ledger.setFilter({ project: props.name })}
    >
      <Icon name="folder" size={11} tone="accent" />
      <Text class="min-w-0 shrink truncate text-[12px] text-accent font-bold">{props.name}</Text>
    </Pressable>
  );
}
