import { computed, inputModality, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import type {
  BalanceAssertionStatusDto,
  PostingDto,
  RegisterRowDto,
  TransactionDto,
} from '../api/types';
import { defaultDisplayDecimals, formatAmountDisplay } from '../lib/decimal';
import { parsePostingAccountDisplay } from '../lib/ledger/account';
import { formatHeroAmount } from '../lib/ledger/currency';
import { formatPostingLinkLabel } from '../lib/ledger/links';
import { ledger, t } from '../store';
import { colors, Icon, Hint } from '../ui';
import { entryTitle, remove, writeLocked } from './Entry';
import { selectRow } from './shelfLayout';

function Action(props: {
  id: string;
  icon: string;
  label: string;
  onPress: () => void;
  selected: boolean;
}) {
  return (
    <Pressable
      class="h-[18px] w-[15px] items-center justify-center rounded-[1.5px] hover:bg-hover disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"
      testID={props.selected ? props.id : undefined}
      disabled={writeLocked()}
      onPress={() => props.onPress()}
      tooltip={<Hint text={props.label} />}
      accessibilityLabel={props.label}
    >
      <Icon
        name={props.icon}
        size={12}
        color={props.icon === 'trash-2' ? colors().negative : colors().secondary}
      />
    </Pressable>
  );
}

function Actions(props: { row: RegisterRowDto; selected: boolean }) {
  return (
    <View class="flex-row items-center">
      <If when={props.row.transaction}>
        {(tx) => (
          <>
            <Action
              id="edit-transaction"
              label={t('Edit transaction')}
              icon="pencil"
              selected={props.selected}
              onPress={() => ledger.openEditTransaction(tx())}
            />
            <Action
              id="duplicate-transaction"
              label={t('Duplicate transaction')}
              icon="copy"
              selected={props.selected}
              onPress={() => ledger.openDuplicateTransaction(tx())}
            />
            <Action
              id="posting-actions"
              label={t('Refund / Installment / Repeat')}
              icon="split"
              selected={props.selected}
              onPress={() => ledger.openPostingActions(tx())}
            />
          </>
        )}
      </If>
      <Action
        id="delete-entry"
        label={t(props.row.transaction ? 'Delete transaction' : 'Delete balance assertion')}
        icon="trash-2"
        selected={props.selected}
        onPress={() => void remove(props.row)}
      />
    </View>
  );
}

function Account(props: { account: string; small?: boolean; active: boolean }) {
  // The parser caches by owner set, emoji map and account across all slips.
  const info = () =>
    parsePostingAccountDisplay(props.account, ledger.knownOwners, ledger.ownerEmojis);
  const dot = () => {
    const palette = colors();
    switch (info().rootType) {
      case 'assets':
        return palette.accent;
      case 'expenses':
        return palette.warning;
      case 'income':
        return palette.positive;
      case 'liabilities':
        return palette.negative;
      default:
        return palette.muted;
    }
  };
  const name = () => {
    const { ownerEmoji, ownerFallback, shortName } = info();
    const owner = ownerEmoji ?? ownerFallback;
    return owner ? owner + ' ' + shortName : shortName;
  };
  return (
    <View class="max-w-[56%] min-w-0 shrink flex-row items-center gap-[5px]">
      <View class="size-[5px] rounded-[1px]" style={{ backgroundColor: dot() }} />
      <Pressable
        class="min-w-0 shrink rounded-[1.5px] hover:bg-selected focus-visible:ring-1 focus-visible:ring-accent"
        tooltip={props.active ? <Hint text={props.account} /> : undefined}
        accessibilityLabel={t('Open Single Account view: {0}', props.account)}
        onPress={() => void ledger.openAccountView(props.account)}
      >
        <Text
          class="min-w-0 shrink truncate"
          style={{
            fontSize: props.small ? 14 : 15,
            color: info().isTrading ? colors().accent : colors().ink,
          }}
        >
          {name()}
        </Text>
      </Pressable>
    </View>
  );
}

function Tag(props: { name: string; posting?: boolean }) {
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

function Posting(props: { item: PostingDto; width: number; active: boolean }) {
  const amount = computed(() => formatHeroAmount(props.item.amount, props.item.currency));
  const color = () =>
    amount().tone === 'neutral'
      ? colors().ink
      : amount().tone === 'positive'
        ? colors().positive
        : colors().negative;
  const compact = () => props.width < 310;
  const amountSize = () => (compact() ? 16 : props.width >= 350 ? 19 : 17);
  return (
    <View class="min-w-0">
      <View class="flex-row items-center gap-1 min-h-[22px]">
        <Account account={props.item.account} small={compact()} active={props.active} />
        <If when={props.item.autoTrading}>
          <Text
            class="text-[11px] uppercase font-bold text-accent rounded-[1.5px] border border-accent/60 px-1 bg-selected"
            style={{ borderStyle: 'dashed' }}
          >
            auto
          </Text>
        </If>
        <View class="min-w-[4px] flex-1 border-b border-strong" style={{ borderStyle: 'dotted' }} />
        <View
          class="flex-row items-baseline justify-end"
          accessibilityLabel={amount().plainText + ' ' + props.item.currency}
        >
          <Text class="font-display" style={{ color: color(), fontSize: amountSize() }}>
            {amount().sign + amount().intPart}
          </Text>
          <If when={amount().fracPart}>
            <Text
              class="font-display text-[15px]"
              style={{ color: color(), opacity: amount().fracIsZero ? 0.55 : 0.9 }}
            >
              {amount().fracPart}
            </Text>
          </If>
          <Text class="ml-1 min-w-[22px] text-[12px] text-right font-bold text-muted">
            {props.item.currency}
          </Text>
        </View>
      </View>
      <If
        when={
          props.item.payee ||
          props.item.tags.length ||
          props.item.links?.length ||
          props.item.memo ||
          amount().exprText
        }
      >
        <View class="flex-row flex-wrap items-center pl-[11px] gap-x-1 gap-y-[4px] pb-[3px]">
          <If when={props.item.payee}>
            {(payee) => (
              <Pressable
                class="max-w-full shrink rounded-[1.5px] hover:bg-selected focus-visible:ring-1 focus-visible:ring-accent"
                accessibilityLabel={t('Filter by payee: {0}', payee())}
                onPress={() => void ledger.setFilter({ payee: payee() })}
              >
                <Text class="text-[13px] text-secondary truncate">{'@' + payee()}</Text>
              </Pressable>
            )}
          </If>
          <Each of={props.item.tags}>{(tag) => <Tag name={tag()} posting />}</Each>
          <Each of={props.item.links ?? []}>
            {(link) => (
              <Pressable
                class="px-[3px] rounded-[1.5px] border border-dashed border-accent/60 hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
                classList={{ 'bg-selected': ledger.filter.link === link() }}
                accessibilityLabel={'^' + link()}
                onPress={() => void ledger.filterByLink(link())}
              >
                <Text class="text-[12px] font-bold text-accent">
                  {formatPostingLinkLabel(link())}
                </Text>
              </Pressable>
            )}
          </Each>
          <If when={props.item.memo}>
            <Text class="text-[13px] text-muted shrink">{props.item.memo}</Text>
          </If>
          <If when={amount().exprText}>
            <Text
              class="text-[12px] text-warning shrink"
              tooltip={<Hint text={t('Raw posting expression: {0}', amount().exprText)} />}
            >
              {'(' + amount().exprText + ')'}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

function Footer(props: { tx: TransactionDto }) {
  return (
    <View
      class="flex-row items-center flex-wrap gap-1 mt-[4px] pt-[4px] border-t border-line"
      style={{ borderStyle: 'dashed' }}
    >
      <Each of={props.tx.tags}>{(tag) => <Tag name={tag()} />}</Each>
      <View class="flex-1" />
      <If when={props.tx.project}>
        {(project) => (
          <Pressable
            class="max-w-full min-w-0 shrink flex-row gap-1 px-1 py-px items-center rounded-[1.5px] bg-selected border border-accent/60 hover:border-accent focus-visible:ring-1 focus-visible:ring-accent"
            style={{ borderStyle: 'dashed' }}
            tooltip={<Hint text={t('Transaction-level Project: {0}', project())} />}
            onPress={() => void ledger.setFilter({ project: project() })}
          >
            <Icon name="folder" size={11} color={colors().accent} />
            <Text class="min-w-0 shrink truncate text-[12px] text-accent font-bold">
              {project()}
            </Text>
          </Pressable>
        )}
      </If>
    </View>
  );
}

function Balance(props: {
  item: BalanceAssertionStatusDto;
  row: RegisterRowDto;
  actions: boolean;
  selected: boolean;
}) {
  const color = () => (props.item.passed ? colors().positive : colors().negative);
  const name = computed(() => {
    const info = parsePostingAccountDisplay(
      props.item.account,
      ledger.knownOwners,
      ledger.ownerEmojis,
    );
    return info.owner
      ? [info.ownerEmoji ?? info.ownerFallback, info.shortName].filter(Boolean).join(' ')
      : props.item.account;
  });
  return (
    <>
      <View class="flex-row items-center gap-1">
        <Icon
          name={props.item.passed ? 'circle-check' : 'circle-alert'}
          size={10}
          color={color()}
        />
        <Text class="text-[12px] font-bold uppercase" style={{ color: color() }}>
          {props.item.passed ? t('EOD PASS') : t('EOD MISMATCH')}
        </Text>
        <Pressable
          class="min-w-0 shrink hover:bg-selected focus-visible:ring-1 focus-visible:ring-accent"
          tooltip={props.actions ? <Hint text={props.item.account} /> : undefined}
          accessibilityLabel={t('Open Single Account view: {0}', props.item.account)}
          onPress={() => void ledger.openAccountView(props.item.account)}
        >
          <Text class="min-w-0 shrink truncate text-[13px] font-bold text-ink">{name()}</Text>
        </Pressable>
      </View>
      <View class="flex-row items-center justify-end gap-1 pt-[5px]">
        <Text class="text-[14px] font-bold text-ink">
          {formatAmountDisplay(props.item.expected, {
            minDecimals: defaultDisplayDecimals(props.item.currency),
          })}
        </Text>
        <Text class="text-[12px] font-bold text-muted">{props.item.currency}</Text>
        <View class="size-[18px]">
          <If when={props.actions}>
            <Actions row={props.row} selected={props.selected} />
          </If>
        </View>
      </View>
      <If when={!props.item.passed}>
        <Text class="text-[13px] text-right font-bold text-negative">
          {t(
            'actual {0} (Δ {1})',
            formatAmountDisplay(props.item.actual),
            formatAmountDisplay(props.item.difference, { showPlus: true }),
          )}
        </Text>
      </If>
    </>
  );
}

export function Slip(props: {
  row: RegisterRowDto;
  index: number;
  selected: boolean;
  showAuto: boolean;
  width: number;
  preview?: boolean;
}) {
  const hover = signal(false);
  const focused = signal(false);
  const selected = () => props.selected;
  const actions = () => !props.preview && (selected() || hover());
  const editing = () => !!props.row.transaction && props.row.transaction.id === ledger.editingTxId;
  const landed = () =>
    !!props.row.transaction && props.row.transaction.id === ledger.lastPastedTx?.id;
  const hiddenTrading = () =>
    props.showAuto ? 0 : (props.row.transaction?.postings.filter((p) => p.autoTrading).length ?? 0);
  const header = () => {
    const tx = props.row.transaction;
    return !!(
      tx &&
      (tx.memo || tx.kind === 'exchange' || tx.status === 'pending' || hiddenTrading() > 0)
    );
  };
  return (
    <View
      role="option"
      accessibilityLabel={entryTitle(props.row)}
      accessibilityState={{ selected: selected() }}
      testID={props.preview ? undefined : 'register-row-' + props.index}
      class="rounded-[2px] border px-2 py-[7px] focus-visible:ring-2 focus-visible:ring-accent"
      classList={{
        'bg-selected border-accent': selected() || editing(),
        'bg-slip border-line hover:border-strong':
          !selected() && !editing() && !!props.row.transaction,
        'bg-positive-soft border-positive/60':
          !selected() && props.row.balanceAssertion?.passed === true,
        'bg-negative-soft border-negative/60':
          !selected() && props.row.balanceAssertion?.passed === false,
      }}
      style={{
        borderTopWidth: props.row.transaction ? 2 : 1,
        borderTopColor:
          editing() || selected()
            ? colors().accent
            : props.row.transaction
              ? colors().ink
              : undefined,
        borderStyle: props.row.balanceAssertion || editing() ? 'dashed' : 'solid',
        boxShadow: selected()
          ? '0 0 0 1px ' + colors().accent
          : landed()
            ? '0 0 0 1px ' + colors().positive
            : '0 1px 2px rgba(28,25,22,0.06)',
      }}
      onFocusIn={() => focused.set(true)}
      onFocusOut={() => focused.set(false)}
      onMouseEnter={() => hover.set(true)}
      onMouseLeave={() => hover.set(false)}
      onPress={(event) => {
        if (props.preview) return;
        selectRow(props.index);
        if (event.clickCount === 2 && props.row.transaction && !writeLocked())
          ledger.openEditTransaction(props.row.transaction);
      }}
    >
      <If
        when={editing()}
        else={
          <>
            <If when={props.row.transaction}>
              {(tx) => (
                <>
                  <If when={header()}>
                    <View
                      class="flex-row items-center gap-1 min-h-[22px] border-b border-line pb-[3px] mb-[3px]"
                      style={{ borderStyle: 'dashed' }}
                    >
                      <If when={tx().status === 'pending'}>
                        <Pressable
                          class="rounded-[1.5px] border border-warning/60 bg-warning-soft px-[3px] py-px hover:border-warning focus-visible:ring-1 focus-visible:ring-accent"
                          style={{ borderStyle: 'dashed' }}
                          testID={selected() ? 'mark-cleared' : undefined}
                          disabled={props.preview || writeLocked()}
                          tooltip={<Hint text={t('Mark cleared')} />}
                          accessibilityLabel={t('Mark cleared')}
                          onPress={() => {
                            selectRow(props.index);
                            void ledger.clearSelectedTransaction();
                          }}
                        >
                          <Text class="text-[12px] uppercase font-bold text-warning">
                            {t('Pending')}
                          </Text>
                        </Pressable>
                      </If>
                      <If when={tx().kind === 'exchange'}>
                        <Text
                          class="rounded-[1.5px] border border-accent/60 bg-selected px-[3px] py-px text-[12px] font-bold text-accent"
                          style={{ borderStyle: 'dashed' }}
                        >
                          ⇄ FX
                        </Text>
                      </If>
                      <Text
                        class="min-w-0 flex-1 font-display text-[16px] text-ink"
                        style={{ numberOfLines: 2, lineHeight: 22 }}
                        tooltip={actions() && tx().memo ? <Hint text={tx().memo} /> : undefined}
                      >
                        {tx().memo}
                      </Text>
                      <If when={hiddenTrading()}>
                        <Text
                          class="rounded-[1.5px] border border-accent/60 bg-selected px-[3px] py-px text-[12px] font-bold text-accent"
                          style={{ borderStyle: 'dashed' }}
                        >
                          {t('+{0} trading', hiddenTrading())}
                        </Text>
                      </If>
                      <View class="w-[60px] items-end">
                        <If when={actions()}>
                          <Actions row={props.row} selected={selected()} />
                        </If>
                      </View>
                    </View>
                  </If>
                  <View class="gap-[5px] py-[2px]">
                    <Each
                      of={tx().postings.filter((p) => !p.autoTrading || props.showAuto)}
                      key="index"
                    >
                      {(posting) => (
                        <Posting item={posting()} width={props.width} active={actions()} />
                      )}
                    </Each>
                  </View>
                  <If when={tx().tags.length || tx().project}>
                    <Footer tx={tx()} />
                  </If>
                </>
              )}
            </If>
            <If when={props.row.balanceAssertion}>
              {(assertion) => (
                <Balance
                  item={assertion()}
                  row={props.row}
                  actions={actions()}
                  selected={selected()}
                />
              )}
            </If>
            <If
              when={
                !props.preview &&
                !header() &&
                (hover() || (focused() && inputModality() === 'keyboard')) &&
                props.row.transaction
              }
            >
              <View class="absolute top-0 right-0 border-b border-l border-line bg-slip px-1">
                <Actions row={props.row} selected={selected()} />
              </View>
            </If>
          </>
        }
      >
        <Text class="text-[12px] text-accent font-bold">{t('Editing in NO.80 PRESS →')}</Text>
        <Text class="text-[14px] font-display truncate text-secondary">
          {entryTitle(props.row)}
        </Text>
      </If>
    </View>
  );
}
