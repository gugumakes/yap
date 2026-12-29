import { computed, signal, Text, View, type InputRef, type ViewRef } from 'nsh';
import { Row, ConditionalText, FinePrint, Meta } from '../primitives';
import { Button, Collapsible, Input } from 'nsh/base';
import type { CatalogFuzzyItems } from './catalogItems';
import * as draft from './txFormModel';
import { parsePostingAccountDisplay } from '../lib/ledger/account';
import type { PostingFieldKey } from '../lib/ledger/autoBalance';
import { suggestAccountCurrency } from '../lib/ledger/currency';
import { formatPostingLinkLabel } from '../lib/ledger/links';
import { bindKeys, Suggest, type FocusTarget } from '../controls';
import { ledger, t } from '../store';
import { Swatch, rootColor, Hint, Icon } from '../ui';

export function ReceiptPosting(props: {
  item: draft.DraftPosting;
  number: number;
  active: boolean;
  balanceOnTab: boolean;
  canRemove: boolean;
  disabled: boolean;
  catalog: CatalogFuzzyItems;
  preview?: string;
  autoFocus?: 'account' | 'amount';
  change: (patch: Partial<draft.DraftPosting>) => void;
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
  const summary = computed(() =>
    [
      props.item.payee.trim() && '@' + props.item.payee.trim(),
      ...draft.parseCsvTags(props.item.tagsInput).map((tag) => '#' + tag),
      ...props.item.links.map(formatPostingLinkLabel),
      props.item.memo.trim(),
    ]
      .filter(Boolean)
      .join('  '),
  );

  function PostingKey(action: {
    name: 'balance' | 'duplicate' | 'remove';
    label: string;
    icon: string;
  }) {
    return (
      <Button
        class="size-[20px] items-center justify-center rounded-[2px] border border-line bg-paper hover:border-strong focus-visible:border-accent disabled:opacity-30"
        accessibilityLabel={action.label}
        focusable={action.name === 'remove'}
        tooltip={<Hint text={action.label} />}
        disabled={props.disabled || (action.name === 'remove' && !props.canRemove)}
        testID={id(action.name)}
        onPress={() => props[action.name]()}
      >
        <Icon name={action.icon} size={12} tone="secondary" />
      </Button>
    );
  }

  function suggestion(field: 'account' | 'currency' | 'payee' | 'tagsInput') {
    return {
      hideChevron: true,
      get testID() {
        return id(field === 'tagsInput' ? 'tags' : field);
      },
      get value() {
        return props.item[field];
      },
      get disabled() {
        return props.disabled;
      },
      onRef: (node: FocusTarget) => props.onRef(field, node),
      onNavigate: (delta: number) => props.focusAdjacent(delta, field),
    };
  }

  function accountChange(account: string) {
    const currency =
      !props.item.currency.trim() &&
      suggestAccountCurrency(ledger.catalog.accounts, account)?.currency;
    props.change(currency ? { account, currency, currencyAutoFilled: true } : { account });
  }

  bindKeys({ when: 'always', forFocus: true }, () => {
    const field = editing();
    if (!field || !props.active || props.disabled) return;
    const keys: Record<string, () => void> = {
      up: () => props.focusAdjacent(-1, field),
      down: () => props.focusAdjacent(1, field),
    };
    if (field === 'amount') {
      keys.plus = () => props.balance();
      if (props.balanceOnTab) keys.tab = () => props.balance();
    }
    return keys;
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
      <Row class="gap-[5px]">
        <Button
          class="h-[26px] min-w-[5px] flex-row items-center gap-[4px]"
          testID={id('details')}
          focusable={false}
          expanded={props.active}
          hitSlop={{ left: 8, right: 4 }}
          accessibilityLabel={t('Posting {0}', props.number) + ' · ' + t('Details')}
          onPress={activate}
        >
          <Swatch color={rootColor(account()?.rootType)} />
          <FinePrint when={ledger.knownOwners.size > 0}>
            {account()?.ownerEmoji || account()?.ownerFallback || '·'}
          </FinePrint>
        </Button>
        <Suggest
          {...suggestion('account')}
          suggestOnInput
          items={props.catalog.accounts}
          autoFocus={props.autoFocus === 'account'}
          boxClass="h-[27px] flex-row items-center rounded-[2px] border border-transparent px-1 hover:border-line focus-within:bg-slip focus-within:border-accent focus-within:ring-1 focus-within:ring-accent"
          inputClass="min-w-0 flex-1 text-[14px] text-ink placeholder:text-muted/65"
          placeholder={t('Account (e.g. Assets:Bank:CMB)')}
          accessibilityLabel={t('Posting {0} account', props.number)}
          onChange={accountChange}
          onFocus={() => props.onFocus()}
        />
        <Row class="h-[30px] w-[152px] max-w-[46%] rounded-[2px] border border-line bg-paper/60 focus-within:border-accent focus-within:bg-slip">
          <Input
            ref={(node: InputRef) => props.onRef('amount', node)}
            class={`h-[28px] min-w-0 flex-1 px-[5px] font-display text-right tabular-nums text-[17px] placeholder:text-muted/45 ${draft.amountToneClass(props.item.amount)}`}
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
            {...suggestion('currency')}
            items={props.catalog.currencies}
            class="w-[46px]"
            boxClass="h-[28px] flex-row items-center border-l border-line bg-subtle/75 px-[2px] focus-within:bg-slip"
            inputClass="min-w-0 flex-1 text-center text-[12px] font-bold text-muted placeholder:text-muted/55 focus:text-ink"
            placeholder="—"
            accessibilityLabel={t('Posting {0} currency', props.number)}
            onFocus={() => props.onFocus()}
            onChange={(currency) =>
              props.change({ currency: currency.toUpperCase(), currencyAutoFilled: false })
            }
          />
        </Row>
      </Row>
      <Row when={props.preview} class="mt-[2px] justify-end gap-[5px] pr-1">
        <Meta when={props.active} class="min-w-0 shrink truncate">
          {props.item.amount.trim()}
        </Meta>
        <Text
          class="text-[13px] font-bold text-warning"
          testID={'posting-expr-sum-' + props.number}
        >
          = {props.preview}
        </Text>
      </Row>
      <If when={!props.active && summary()}>
        <Button
          class="mt-[2px] pl-[10px]"
          testID={'posting-collapsed-summary-' + props.number}
          onPress={activate}
        >
          <Meta class="truncate">{summary()}</Meta>
        </Button>
      </If>
      <Collapsible
        open={props.active}
        reveal
        class="transition-opacity"
        style={{
          opacity: props.active ? 1 : 0,
          transitionDuration: 160,
          transitionTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)',
        }}
        content={
          <View class="pt-[5px] gap-[5px] pl-[10px]">
            <View class="flex-row gap-[5px]">
              <Row class="h-[27px] min-w-0 flex-1 gap-[1px] rounded-[2px] border border-line bg-paper/55 px-[5px] focus-within:border-accent focus-within:bg-slip">
                <FinePrint>@</FinePrint>
                <Suggest
                  {...suggestion('payee')}
                  items={props.catalog.payees}
                  placeholder={t('Payee')}
                  boxClass="h-[25px] flex-row items-center"
                  inputClass="min-w-0 flex-1 text-[13px] text-ink placeholder:text-muted/65"
                  accessibilityLabel={t('Posting {0} payee', props.number)}
                  onChange={(payee) => props.change({ payee })}
                />
              </Row>
              <Suggest
                {...suggestion('tagsInput')}
                tags
                items={props.catalog.tags}
                placeholder={t('#tags (comma sep)')}
                boxClass="h-[27px] flex-row items-center rounded-[2px] border border-line bg-paper/55 px-[5px] focus-within:border-accent focus-within:bg-slip"
                inputClass="min-w-0 flex-1 text-[13px] text-ink placeholder:text-muted/65"
                accessibilityLabel={t('Posting {0} tags', props.number)}
                onChange={(tagsInput) => props.change({ tagsInput })}
              />
            </View>
            <Row class="gap-[5px]">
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
              <Row class="gap-[2px]">
                <PostingKey name="balance" icon="equal" label={t('Auto-balance this row (=)')} />
                <PostingKey
                  name="duplicate"
                  icon="copy"
                  label={t('Duplicate row {0}', props.number)}
                />
                <PostingKey
                  name="remove"
                  icon="trash-2"
                  label={t('Remove row {0}', props.number)}
                />
              </Row>
            </Row>
            <ConditionalText when={props.item.links.length} class="text-xs text-accent">
              {props.item.links.map(formatPostingLinkLabel).join(' · ')}
            </ConditionalText>
          </View>
        }
      />
    </View>
  );
}
