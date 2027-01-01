import { computed, Image, signal, Text, token, View } from 'nsh';
import { Combobox } from 'nsh/base';
import search from '../assets/accounts/search.svg';
import down from '../assets/accounts/down.svg';
import close from '../assets/accounts/close.svg';
import jump from '../assets/accounts/jump.svg';
import star from '../assets/accounts/star.svg';
import { rankFuzzyItems } from './lib/fuzzy';
import { accountRootType } from './lib/ledger/account';
import { Note, Row } from './primitives';
import { ledger, t } from './store';
import { contentWidth, rootColor, Swatch } from './ui';

export function ownerIcon(name: string) {
  const owner = name.split(':')[1];
  if (!owner || !ledger.knownOwners.has(owner)) return null;
  return ledger.ownerEmojis[owner] || Array.from(owner)[0]?.toUpperCase();
}

export function FavouriteStar() {
  return <Image src={star} class="size-[15px]" style={{ tintColor: token('warning') }} />;
}

// The register keeps its contextual catalogue. Jump uses the full catalogue,
// including unused accounts. Neither empty query is subject to the fuzzy limit.
export function AccountPicker(props: {
  filter?: boolean;
  value?: string;
  boxClass: string;
  inputClass: string;
  onPick: (name: string) => void;
}) {
  const query = signal('');
  const open = signal(false);
  const id = () => (props.filter ? 'filter-account' : 'accounts-search');
  const accounts = () => (props.filter ? ledger.filterCatalog.accounts : ledger.catalog.accounts);
  const candidates = computed(() =>
    accounts().map(({ name, usageCount, lastUsedDate }) => ({
      value: name,
      title: name,
      usageCount,
      lastUsedDate,
    })),
  );
  const items = computed(() => {
    if (!open()) return props.value ? [{ value: props.value, title: props.value }] : [];
    if (!query().trim())
      return accounts()
        .filter((a) => a.favourite)
        .map((a) => ({ value: a.name, title: a.name }));
    return rankFuzzyItems(candidates(), query(), 80).map(({ item: { value, title } }) => ({
      value,
      title,
    }));
  });
  return (
    <Combobox
      class={props.boxClass}
      inputClass={props.inputClass}
      inputTestID={id()}
      placeholder={props.filter ? t('All Accounts') : t('Jump to account…')}
      accessibilityLabel={props.filter ? t('Filter by Account') : t('Jump to account…')}
      prefix={
        props.filter ? undefined : (
          <Image src={search} class="size-[14px]" style={{ tintColor: token('secondary') }} />
        )
      }
      triggerButton={
        <Image src={down} class="size-[13px]" style={{ tintColor: token('secondary') }} />
      }
      clearButton={<Image src={close} class="size-4" style={{ tintColor: token('secondary') }} />}
      clearButtonAccessibilityLabel={t('Clear filter')}
      cleanable={props.filter}
      value={props.value ? [props.value] : []}
      items={items()}
      filterable={false}
      query={query()}
      open={open()}
      onOpenChange={({ open: next }) => open.set(next)}
      onQueryChange={({ query: value }) => query.set(value)}
      onConfirm={() => query.set('')}
      onChange={({ value }) => props.onPick(value[0] ?? '')}
      offset={3}
      margin={8}
      popupStyle={{ width: Math.min(352, contentWidth() - 16) }}
      popupClass="rounded-[2px] border border-strong border-t-2 border-t-ink bg-slip shadow-md"
      listClass="max-h-[385px]"
      itemClass="border-b border-line focus:bg-selected selected:bg-accent-soft"
      header={
        <Row class="h-[34px] gap-[7px] pl-3 pr-1.5 bg-subtle">
          <If when={!query().trim()}>
            <FavouriteStar />
          </If>
          <Text class="flex-1 text-xs tracking-[0.9px] font-bold text-muted">
            {(query().trim() ? t('Search results') : t('Favourites')).toUpperCase()}
          </Text>
          <View
            role="button"
            testID={id() + '-close'}
            accessibilityLabel={t('Close')}
            class="size-[26px] items-center justify-center hover:bg-hover"
            onPress={() => open.set(false)}
          >
            <Image src={close} class="size-4" style={{ tintColor: token('secondary') }} />
          </View>
        </Row>
      }
      empty={
        <Note class="p-3">
          {query().trim()
            ? t('{0} (no matches)', query())
            : t('No favourites yet. Type to search accounts.')}
        </Note>
      }
      renderItem={(item) => <AccountResult name={item.value} id={id()} />}
    />
  );
}

function AccountResult(props: { name: string; id: string }) {
  const parts = computed(() => props.name.split(':'));
  return (
    <Row testID={props.id + '-result-' + props.name} class="h-[54px] gap-2.5 px-3">
      <If
        when={ownerIcon(props.name)}
        else={<Swatch fixed color={rootColor(accountRootType(props.name))} />}
      >
        {(icon) => <Text class="text-base text-ink">{icon()}</Text>}
      </If>
      <View class="min-w-0 flex-1 gap-[3px]">
        <Text class="text-[15px] leading-[18px] font-bold text-ink truncate">{parts().at(-1)}</Text>
        <Text class="text-[13px] leading-4 text-muted truncate">
          {parts().slice(0, -1).join(' / ')}
        </Text>
      </View>
      <If
        when={ledger.favouriteAccounts.has(props.name)}
        else={<Image src={jump} class="size-[15px]" style={{ tintColor: token('muted') }} />}
      >
        <View accessibilityLabel={t('Favourite')} testID={props.id + '-star-' + props.name}>
          <FavouriteStar />
        </View>
      </If>
    </Row>
  );
}
