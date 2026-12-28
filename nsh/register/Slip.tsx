import { token, computed, inputModality, signal, Text, View } from 'nsh';
import { Block, Row, ConditionalText, FinePrint, Meta, Secondary } from '../primitives';
import { Button as Pressable } from 'nsh/base';
import type * as api from '../api/types';
import { defaultDisplayDecimals, formatAmountDisplay } from '../../src/lib/decimal';
import { formatHeroAmount } from '../../src/lib/ledger/currency';
import { formatPostingLinkLabel } from '../../src/lib/ledger/links';
import { ledger, t } from '../store';
import { Swatch, rootColor, Icon, Hint } from '../ui';
import {
  accountInfo,
  accountName,
  EntryActions,
  entryTitle,
  visiblePostings,
  writeLocked,
} from './Entry';
import { selectRow } from './shelfLayout';

function Account(props: { account: string; small?: boolean; active: boolean }) {
  const info = () => accountInfo(props.account);
  return (
    <Row class="max-w-[56%] min-w-0 shrink gap-[5px]">
      <Swatch color={rootColor(info().rootType ?? 'equity')} />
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
            color: token(info().isTrading ? 'accent' : 'ink'),
          }}
        >
          {accountName(props.account)}
        </Text>
      </Pressable>
    </Row>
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

function Posting(props: { item: api.PostingDto; width: number; active: boolean }) {
  const amount = computed(() => formatHeroAmount(props.item.amount, props.item.currency));
  const color = () =>
    token(
      amount().tone === 'neutral' ? 'ink' : amount().tone === 'positive' ? 'positive' : 'negative',
    );
  const compact = () => props.width < 310;
  const amountSize = () => (compact() ? 16 : props.width >= 350 ? 19 : 17);
  return (
    <View class="min-w-0">
      <Row class="gap-1 min-h-[22px]">
        <Account account={props.item.account} small={compact()} active={props.active} />
        <ConditionalText
          when={props.item.autoTrading}
          class="text-[11px] uppercase font-bold text-accent rounded-[1.5px] border border-accent/60 px-1 bg-selected border-dashed"
        >
          auto
        </ConditionalText>
        <View class="min-w-[4px] flex-1 border-b border-strong border-dotted" />
        <View
          class="flex-row items-baseline justify-end"
          accessibilityLabel={amount().plainText + ' ' + props.item.currency}
        >
          <Text class="font-display" style={{ color: color(), fontSize: amountSize() }}>
            {amount().sign + amount().intPart}
          </Text>
          <ConditionalText
            when={amount().fracPart}
            class="font-display text-[15px]"
            style={{ color: color(), opacity: amount().fracIsZero ? 0.55 : 0.9 }}
          >
            {amount().fracPart}
          </ConditionalText>
          <FinePrint class="ml-1 min-w-[22px] text-right font-bold">
            {props.item.currency}
          </FinePrint>
        </View>
      </Row>
      <Row
        when={
          props.item.payee ||
          props.item.tags.length ||
          props.item.links?.length ||
          props.item.memo ||
          amount().exprText
        }
        class="flex-wrap pl-[11px] gap-x-1 gap-y-[4px] pb-[3px]"
      >
        <If when={props.item.payee}>
          {(payee) => (
            <Pressable
              class="max-w-full shrink rounded-[1.5px] hover:bg-selected focus-visible:ring-1 focus-visible:ring-accent"
              accessibilityLabel={t('Filter by payee: {0}', payee())}
              onPress={() => void ledger.setFilter({ payee: payee() })}
            >
              <Secondary class="truncate">{'@' + payee()}</Secondary>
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
        <Meta when={props.item.memo} class="shrink">
          {props.item.memo}
        </Meta>
        <ConditionalText
          when={amount().exprText}
          class="text-[12px] text-warning shrink"
          tooltip={<Hint text={t('Raw posting expression: {0}', amount().exprText)} />}
        >
          {'(' + amount().exprText + ')'}
        </ConditionalText>
      </Row>
    </View>
  );
}

function Footer(props: { tx: api.TransactionDto }) {
  return (
    <Row class="flex-wrap gap-1 mt-[4px] pt-[4px] border-t border-line border-dashed">
      <Each of={props.tx.tags}>{(tag) => <Tag name={tag()} />}</Each>
      <View class="flex-1" />
      <If when={props.tx.project}>
        {(project) => (
          <Pressable
            class="max-w-full min-w-0 shrink flex-row gap-1 px-1 py-px items-center rounded-[1.5px] bg-selected border border-accent/60 hover:border-accent focus-visible:ring-1 focus-visible:ring-accent border-dashed"
            tooltip={<Hint text={t('Transaction-level Project: {0}', project())} />}
            onPress={() => void ledger.setFilter({ project: project() })}
          >
            <Icon name="folder" size={11} tone="accent" />
            <Text class="min-w-0 shrink truncate text-[12px] text-accent font-bold">
              {project()}
            </Text>
          </Pressable>
        )}
      </If>
    </Row>
  );
}

function Balance(props: {
  item: api.BalanceAssertionStatusDto;
  row: api.RegisterRowDto;
  actions: boolean;
  selected: boolean;
}) {
  const tone = () => (props.item.passed ? 'positive' : 'negative');
  const name = computed(() => accountName(props.item.account, true));
  return (
    <>
      <Row class="gap-1">
        <Icon name={props.item.passed ? 'circle-check' : 'circle-alert'} size={10} tone={tone()} />
        <Text class="text-[12px] font-bold uppercase" style={{ color: token(tone()) }}>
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
      </Row>
      <Row class="justify-end gap-1 pt-[5px]">
        <Text class="text-[14px] font-bold text-ink">
          {formatAmountDisplay(props.item.expected, {
            minDecimals: defaultDisplayDecimals(props.item.currency),
          })}
        </Text>
        <FinePrint class="font-bold">{props.item.currency}</FinePrint>
        <View class="size-[18px]">
          <If when={props.actions}>
            <EntryActions row={props.row} selected={props.selected} />
          </If>
        </View>
      </Row>
      <ConditionalText
        when={!props.item.passed}
        class="text-[13px] text-right font-bold text-negative"
      >
        {t(
          'actual {0} (Δ {1})',
          formatAmountDisplay(props.item.actual),
          formatAmountDisplay(props.item.difference, { showPlus: true }),
        )}
      </ConditionalText>
    </>
  );
}

export function Slip(props: {
  row: api.RegisterRowDto;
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
  const transaction = () => props.row.transaction;
  const balance = () => props.row.balanceAssertion;
  const editing = () => transaction()?.id === ledger.editingTxId;
  const landed = () => !!transaction() && transaction()?.id === ledger.lastPastedTx?.id;
  const highlighted = () => selected() || editing();
  const postings = computed(() => visiblePostings(transaction(), props.showAuto));
  const hiddenTrading = () => (transaction()?.postings.length ?? 0) - postings().length;
  const header = () => {
    const tx = transaction();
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
        'bg-selected border-accent': highlighted(),
        'bg-slip border-line hover:border-strong': !highlighted() && !!transaction(),
        'bg-positive-soft border-positive/60': !selected() && balance()?.passed === true,
        'bg-negative-soft border-negative/60': !selected() && balance()?.passed === false,
      }}
      style={{
        borderTopWidth: transaction() ? 2 : 1,
        borderTopColor: highlighted() ? token('accent') : transaction() ? token('ink') : undefined,
        borderStyle: balance() || editing() ? 'dashed' : 'solid',
        boxShadow: selected()
          ? '0 0 0 1px ' + token('accent')
          : landed()
            ? '0 0 0 1px ' + token('positive')
            : '0 1px 2px ' + token('slip-shadow'),
      }}
      onFocusIn={() => focused.set(true)}
      onFocusOut={() => focused.set(false)}
      onMouseEnter={() => hover.set(true)}
      onMouseLeave={() => hover.set(false)}
      onPress={(event) => {
        if (props.preview) return;
        selectRow(props.index);
        const tx = transaction();
        if (event.clickCount === 2 && tx && !writeLocked()) ledger.openEditTransaction(tx);
      }}
    >
      <If
        when={editing()}
        else={
          <>
            <If when={transaction()}>
              {(tx) => (
                <>
                  <Row
                    when={header()}
                    class="gap-1 min-h-[22px] border-b border-line pb-[3px] mb-[3px] border-dashed"
                  >
                    <If when={tx().status === 'pending'}>
                      <Pressable
                        class="rounded-[1.5px] border border-warning/60 bg-warning-soft px-[3px] py-px hover:border-warning focus-visible:ring-1 focus-visible:ring-accent border-dashed"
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
                    <ConditionalText
                      when={tx().kind === 'exchange'}
                      class="rounded-[1.5px] border border-accent/60 bg-selected px-[3px] py-px text-[12px] font-bold text-accent border-dashed"
                    >
                      ⇄ FX
                    </ConditionalText>
                    <Text
                      class="min-w-0 flex-1 font-display text-[16px] text-ink line-clamp-2 leading-[22px]"
                      tooltip={actions() && tx().memo ? <Hint text={tx().memo} /> : undefined}
                    >
                      {tx().memo}
                    </Text>
                    <ConditionalText
                      when={hiddenTrading()}
                      class="rounded-[1.5px] border border-accent/60 bg-selected px-[3px] py-px text-[12px] font-bold text-accent border-dashed"
                    >
                      {t('+{0} trading', hiddenTrading())}
                    </ConditionalText>
                    <View class="w-[60px] items-end">
                      <If when={actions()}>
                        <EntryActions row={props.row} selected={selected()} />
                      </If>
                    </View>
                  </Row>
                  <View class="gap-[5px] py-[2px]">
                    <Each of={postings()} key="index">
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
            <If when={balance()}>
              {(assertion) => (
                <Balance
                  item={assertion()}
                  row={props.row}
                  actions={actions()}
                  selected={selected()}
                />
              )}
            </If>
            <Block
              when={
                !props.preview &&
                !header() &&
                (hover() || (focused() && inputModality() === 'keyboard')) &&
                transaction()
              }
              class="absolute top-0 right-0 border-b border-l border-line bg-slip px-1"
            >
              <EntryActions row={props.row} selected={selected()} />
            </Block>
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
