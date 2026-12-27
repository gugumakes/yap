import { computed, effect, keymap, signal, Text, View, type InputRef, type ViewRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import type { CatalogFuzzyItems } from '../features/entry-form/catalogItems';
import {
  amountToneClass,
  parseCsvTags,
  type DraftPosting,
} from '../features/entry-form/txFormModel';
import { parsePostingAccountDisplay, rootDotClass } from '../lib/ledger/account';
import type { PostingFieldKey } from '../lib/ledger/autoBalance';
import { suggestAccountCurrency } from '../lib/ledger/currency';
import { formatPostingLinkLabel } from '../lib/ledger/links';
import { blocked, Suggest, type FocusTarget } from '../controls';
import { ledger, t } from '../store';
import { colors, Hint, Icon } from '../ui';

function PostingKey(props: {
  label: string;
  icon: string;
  disabled: boolean;
  testID: string;
  onPress: () => void;
}) {
  return (
    <Button
      class="size-[20px] items-center justify-center rounded-[2px] border border-line bg-paper hover:border-strong focus-visible:border-accent disabled:opacity-30"
      accessibilityLabel={props.label}
      tooltip={<Hint text={props.label} />}
      disabled={props.disabled}
      testID={props.testID}
      onPress={() => props.onPress()}
    >
      <Icon name={props.icon} size={12} color={colors().secondary} />
    </Button>
  );
}

export function ReceiptPosting(props: {
  item: DraftPosting;
  number: number;
  active: boolean;
  balanceOnTab: boolean;
  canRemove: boolean;
  disabled: boolean;
  catalog: CatalogFuzzyItems;
  preview?: string;
  autoFocus?: 'account' | 'amount';
  change: (patch: Partial<DraftPosting>) => void;
  onFocus: () => void;
  onRef: (field: PostingFieldKey, target: FocusTarget) => void;
  focusAdjacent: (delta: number, field: PostingFieldKey) => void;
  duplicate: () => void;
  remove: () => void;
  balance: () => void;
}) {
  let row: ViewRef | undefined;
  function activate() {
    props.onFocus();
    row?.reveal({ vertical: 'nearest', animated: false });
  }
  const editing = signal<'amount' | 'memo' | null>(null);
  const id = (field: string) => 'posting-' + props.number + '-' + field;
  const account = computed(() => {
    const name = props.item.account.trim();
    return name ? parsePostingAccountDisplay(name, ledger.knownOwners, ledger.ownerEmojis) : null;
  });
  const dot = () => {
    const root = account()?.rootType;
    return !root ? 'bg-strong' : root === 'equity' ? 'bg-muted' : rootDotClass(root);
  };
  const summary = computed(() =>
    [
      props.item.payee.trim() && '@' + props.item.payee.trim(),
      ...parseCsvTags(props.item.tagsInput).map((tag) => '#' + tag),
      ...props.item.links.map(formatPostingLinkLabel),
      props.item.memo.trim(),
    ]
      .filter(Boolean)
      .join('  '),
  );

  function accountChange(account: string) {
    const currency =
      !props.item.currency.trim() &&
      suggestAccountCurrency(ledger.catalog.accounts, account)?.currency;
    props.change(currency ? { account, currency, currencyAutoFilled: true } : { account });
  }

  effect(() => {
    const field = editing();
    if (!field || !props.active || blocked() || props.disabled) return;
    const keys: Record<string, () => void> = {
      up: () => props.focusAdjacent(-1, field),
      down: () => props.focusAdjacent(1, field),
    };
    if (field === 'amount') {
      keys.plus = () => props.balance();
      if (props.balanceOnTab) keys.tab = () => props.balance();
    }
    return keymap.bind(keys, { when: 'always', forFocus: true });
  });

  return (
    <View
      class={`border-b border-dashed border-line px-[9px] py-[6px] ${props.active ? 'bg-selected/45' : 'hover:bg-paper/65'}`}
      ref={(node) => {
        row = node;
      }}
      onFocusIn={activate}
      testID={'posting-' + props.number}
    >
      <View class="flex-row items-center gap-[5px]">
        <Button
          class="h-[26px] min-w-[5px] flex-row items-center gap-[4px] focus-visible:ring-1 focus-visible:ring-accent"
          testID={id('details')}
          expanded={props.active}
          hitSlop={{ left: 8, right: 4 }}
          accessibilityLabel={t('Posting {0}', props.number) + ' · ' + t('Details')}
          onPress={activate}
        >
          <View class={`size-[5px] rounded-[1px] ${dot()}`} />
          <If when={ledger.knownOwners.size > 0}>
            <Text class="text-[12px] text-muted">
              {account()?.ownerEmoji || account()?.ownerFallback || '·'}
            </Text>
          </If>
        </Button>
        <Suggest
          items={props.catalog.accounts}
          autoFocus={props.autoFocus === 'account'}
          hideChevron
          boxClass="h-[27px] flex-row items-center rounded-[2px] border border-transparent px-1 hover:border-line focus-within:bg-slip focus-within:border-accent focus-within:ring-1 focus-within:ring-accent"
          inputClass="min-w-0 flex-1 text-[14px] text-ink placeholder:text-muted/65"
          placeholder={t('Account (e.g. Assets:Bank:CMB)')}
          accessibilityLabel={t('Posting {0} account', props.number)}
          testID={id('account')}
          disabled={props.disabled}
          value={props.item.account}
          onChange={accountChange}
          onFocus={() => props.onFocus()}
          onRef={(node) => props.onRef('account', node)}
        />
        <View class="h-[30px] w-[152px] max-w-[46%] flex-row items-center rounded-[2px] border border-line bg-paper/60 focus-within:border-accent focus-within:bg-slip">
          <Input
            ref={(node: InputRef) => props.onRef('amount', node)}
            class={`h-[28px] min-w-0 flex-1 px-[5px] font-display text-right tabular-nums text-[17px] placeholder:text-muted/45 ${amountToneClass(props.item.amount)}`}
            placeholder="0.00"
            testID={id('amount')}
            accessibilityLabel={t('Posting {0} amount', props.number)}
            autoFocus={props.autoFocus === 'amount'}
            selectTextOnFocus
            keyboardType="numbers-and-punctuation"
            autoCorrect={false}
            readonly={props.disabled}
            value={props.item.amount}
            onChange={({ value }) =>
              value.endsWith('=') ? props.balance() : props.change({ amount: value })
            }
            onFocus={() => {
              props.onFocus();
              editing.set('amount');
            }}
            onBlur={() => editing.set(null)}
          />
          <Suggest
            items={props.catalog.currencies}
            class="w-[46px]"
            boxClass="h-[28px] flex-row items-center border-l border-line bg-subtle/75 px-[2px] focus-within:bg-slip"
            inputClass="min-w-0 flex-1 text-center text-[12px] font-bold text-muted placeholder:text-muted/55 focus:text-ink"
            hideChevron
            placeholder="—"
            accessibilityLabel={t('Posting {0} currency', props.number)}
            testID={id('currency')}
            value={props.item.currency}
            disabled={props.disabled}
            onRef={(node) => props.onRef('currency', node)}
            onFocus={() => props.onFocus()}
            onChange={(currency) =>
              props.change({ currency: currency.toUpperCase(), currencyAutoFilled: false })
            }
          />
        </View>
      </View>
      <If when={props.preview}>
        <View class="mt-[2px] flex-row items-center justify-end gap-[5px] pr-1">
          <If when={props.active}>
            <Text class="min-w-0 shrink truncate text-[13px] text-muted">
              {props.item.amount.trim()}
            </Text>
          </If>
          <Text
            class="text-[13px] font-bold text-warning"
            testID={'posting-expr-sum-' + props.number}
          >
            = {props.preview}
          </Text>
        </View>
      </If>
      <If when={!props.active && summary()}>
        <Button
          class="mt-[2px] pl-[10px]"
          testID={'posting-collapsed-summary-' + props.number}
          onPress={activate}
        >
          <Text class="truncate text-[13px] text-muted">{summary()}</Text>
        </Button>
      </If>
      <If when={props.active}>
        <View class="mt-[5px] gap-[5px] pl-[10px]">
          <View class="flex-row gap-[5px]">
            <View class="h-[27px] min-w-0 flex-1 flex-row items-center gap-[1px] rounded-[2px] border border-line bg-paper/55 px-[5px] focus-within:border-accent focus-within:bg-slip">
              <Text class="text-[12px] text-muted">@</Text>
              <Suggest
                items={props.catalog.payees}
                value={props.item.payee}
                placeholder={t('Payee')}
                hideChevron
                boxClass="h-[25px] flex-row items-center"
                inputClass="min-w-0 flex-1 text-[13px] text-ink placeholder:text-muted/65"
                accessibilityLabel={t('Posting {0} payee', props.number)}
                testID={id('payee')}
                disabled={props.disabled}
                onRef={(node) => props.onRef('payee', node)}
                onChange={(payee) => props.change({ payee })}
              />
            </View>
            <Suggest
              tags
              items={props.catalog.tags}
              value={props.item.tagsInput}
              placeholder={t('#tags (comma sep)')}
              hideChevron
              boxClass="h-[27px] flex-row items-center rounded-[2px] border border-line bg-paper/55 px-[5px] focus-within:border-accent focus-within:bg-slip"
              inputClass="min-w-0 flex-1 text-[13px] text-ink placeholder:text-muted/65"
              accessibilityLabel={t('Posting {0} tags', props.number)}
              testID={id('tags')}
              disabled={props.disabled}
              onRef={(node) => props.onRef('tagsInput', node)}
              onChange={(tagsInput) => props.change({ tagsInput })}
            />
          </View>
          <View class="flex-row items-center gap-[5px]">
            <Input
              ref={(node: InputRef) => props.onRef('memo', node)}
              class="h-[24px] min-w-0 flex-1 rounded-[2px] border border-line bg-paper/55 px-[5px] text-[13px] text-ink placeholder:text-muted/60 focus:border-accent focus:bg-slip"
              value={props.item.memo}
              onFocus={() => editing.set('memo')}
              onBlur={() => editing.set(null)}
              placeholder={t('Posting memo...')}
              accessibilityLabel={t('Posting {0} memo', props.number)}
              testID={id('memo')}
              readonly={props.disabled}
              onChange={({ value }) => props.change({ memo: value })}
            />
            <View class="flex-row items-center gap-[2px]">
              <PostingKey
                icon="equal"
                label={t('Auto-balance this row (=)')}
                disabled={props.disabled}
                onPress={() => props.balance()}
                testID={id('balance')}
              />
              <PostingKey
                icon="copy"
                label={t('Duplicate row {0}', props.number)}
                disabled={props.disabled}
                testID={id('duplicate')}
                onPress={() => props.duplicate()}
              />
              <PostingKey
                icon="trash-2"
                label={t('Remove row {0}', props.number)}
                disabled={props.disabled || !props.canRemove}
                testID={id('remove')}
                onPress={() => props.remove()}
              />
            </View>
          </View>
          <If when={props.item.links.length}>
            <Text class="text-xs text-accent">
              {props.item.links.map(formatPostingLinkLabel).join(' · ')}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
