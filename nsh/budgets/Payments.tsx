import { cleanup, computed, linkedSignal, resource, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import type { ResolutionItem, ResolutionPart, ResolutionStatus } from '../api/types';
import { paymentBalance } from '../features/budgets/payment';
import { todayIso } from '../lib/date';
import { isZeroWire } from '../lib/decimal';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import { paymentPending } from '../lib/ledger/budgetSettlement';
import { DayInput, bindSubmit, saveWithFeedback } from '../controls';
import { ledger, systemLabel, t } from '../store';
import { Button, colors, Empty, Icon, Modal, Panel, Section } from '../ui';
import { Data, Pager, money } from './controls';
import { automatic, balanced, editParts, label, paymentName, settlement } from './paymentModel';
import { PaymentFields } from './PaymentFields';
import { Changes } from './Preview';
import { budget, locked, type Envelope, type Snapshot } from './session';

const size = 25;
type Filter = 'all' | 'pending' | 'settled' | 'needsValue' | 'needsReview' | 'needsSplit';

export function Payments(props: { snapshot: Snapshot }) {
  const session = budget();
  const status = signal<Filter>((session.payments().status as Filter) ?? 'all');
  const envelope = computed(() =>
    props.snapshot.envelopes.find((e) => e.id === session.payments().envelopeId),
  );
  const offset = linkedSignal(() => {
    void status();
    void session.payments();
    void props.snapshot.snapshotVersion;
    return 0;
  });
  const page = resource(
    () => ({
      envelopeId: session.payments().envelopeId,
      transactionId: session.payments().transactionId,
      asOfDate: props.snapshot.asOfDate,
      version: props.snapshot.snapshotVersion,
      status: status().startsWith('needs') ? (status() as ResolutionStatus) : undefined,
      pending: status() === 'pending' ? true : status() === 'settled' ? false : undefined,
      offset: offset(),
      limit: size,
    }),
    async ({ version, ...request }) => {
      const result = await ledger.api.getBudgetResolutionItems(request);
      if (result.snapshotVersion !== version || result.asOfDate !== request.asOfDate)
        throw Error(t('Refresh payments'));
      return result;
    },
  );
  const filters = () => [
    { key: 'all', label: t('All') },
    { key: 'pending', label: t('Pending') },
    { key: 'settled', label: t('Settled') },
    { key: 'needsSplit', label: t('Split or link') },
    { key: 'needsValue', label: t('Price') },
    { key: 'needsReview', label: t('Review') },
  ];
  return (
    <Panel>
      <Section title={t('All payments')}>
        <If when={envelope()}>
          {(env) => (
            <Button
              small
              tone="selected"
              icon="x"
              label={env().name}
              onPress={() => session.payments.set({})}
            />
          )}
        </If>
      </Section>
      <View class="flex-row flex-wrap gap-1">
        <Each of={filters()} key={(f) => f.key}>
          {(f) => (
            <Button
              small
              tone={status() === f().key ? 'selected' : 'ghost'}
              testID={'payments-' + f().key}
              label={
                f().label +
                (props.snapshot.pendingCounts[f().key] && !envelope()
                  ? ' · ' + props.snapshot.pendingCounts[f().key]
                  : '')
              }
              onPress={() => status.set(f().key as Filter)}
            />
          )}
        </Each>
      </View>
      <Data value={page}>
        {(data) => (
          <>
            <If when={!data().items.length}>
              <Empty text={t('No matching payments.')} />
            </If>
            <View>
              <Each of={data().items} key={(item) => item.transactionId}>
                {(item) => (
                  <Pressable
                    testID={'payment-' + item().transactionId}
                    onPress={() => session.open({ kind: 'payment', id: item().transactionId })}
                    class="flex-row flex-wrap items-center gap-2 border-t border-line py-3 hover:bg-subtle focus-visible:bg-selected"
                  >
                    <View class="min-w-[126px] flex-1 gap-1">
                      <Text class="text-sm text-ink font-medium">
                        {paymentName(item(), data().memos)}
                      </Text>
                      <Text class="text-xs text-muted">
                        {item().date} · {item().payments[0]?.account ?? item().expenses[0]?.account}
                      </Text>
                    </View>
                    <View class="items-end gap-1">
                      <Each of={item().payments}>
                        {(p) => (
                          <Text class="text-sm font-semibold text-ink tabular-nums">
                            {money(p().amount, p().currency)}
                          </Text>
                        )}
                      </Each>
                      <Text
                        class="text-xs font-medium"
                        style={{
                          color: paymentPending(item()) ? colors().warning : colors().muted,
                        }}
                      >
                        {label(item())}
                      </Text>
                    </View>
                    <Icon name="chevron-right" size={16} color={colors().muted} />
                  </Pressable>
                )}
              </Each>
            </View>
            <Pager total={data().total} offset={offset()} size={size} change={offset.set} />
          </>
        )}
      </Data>
    </Panel>
  );
}

function Parts(props: { parts: ResolutionPart[]; snapshot: Snapshot }) {
  return (
    <Each of={props.parts}>
      {(part) => (
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <Text class="text-sm text-ink">
            {props.snapshot.envelopes.find((e) => e.id === part().envelopeId)?.name ??
              (part().kind === 'excluded'
                ? t('Transfer')
                : part().kind === 'inflow'
                  ? t('Inflow')
                  : t('Unbudgeted'))}
          </Text>
          <Text class="text-sm text-ink tabular-nums">
            {money(part().paidAmount, part().paidCurrency ?? '')}
            {part().targetCurrency && part().targetCurrency !== part().paidCurrency
              ? ' → ' + money(part().targetAmount, part().targetCurrency!)
              : ''}
          </Text>
        </View>
      )}
    </Each>
  );
}

function Balance(props: { env: Envelope; snapshot: Snapshot; item: ResolutionItem }) {
  const amount = resource(({ signal }) =>
    paymentBalance(ledger.api, props.snapshot, props.env, props.item, signal),
  );
  return (
    <View class="flex-row flex-wrap justify-between gap-2 rounded-[3px] bg-subtle p-3">
      <Text class="text-sm text-muted">{t('Envelope balance')}</Text>
      <Text class="text-sm text-ink font-semibold tabular-nums">
        {amount()
          ? money(amount()!.before, props.env.currency) +
            ' → ' +
            money(amount()!.after, props.env.currency)
          : t('Balance pending')}
      </Text>
    </View>
  );
}

function PaymentEditor(props: { item: ResolutionItem; snapshot: Snapshot; memo: string }) {
  const session = budget();
  const { source } = session.dialog()!;
  const item = props.item;
  const canEdit = !!item.sourceHash && !!item.parts.length && !automatic(item);
  const mode = signal<'detail' | 'edit' | 'review'>(
    canEdit && paymentPending(item) ? 'edit' : 'detail',
  );
  const parts = signal(editParts(item));
  const simple = () =>
    item.parts.length === 1 && !paymentPending(item)
      ? props.snapshot.envelopes.find((env) => env.id === item.parts[0]?.envelopeId)
      : null;
  const date = signal(todayIso());
  const validDate = () =>
    isValidPersistedIsoDate(date()) &&
    date() >= (item.history.at(-1)?.date ?? item.date) &&
    date() <= todayIso();
  const saving = signal(false);
  const error = signal('');
  function close() {
    if (saving()) return;
    error.set('');
    if (mode() === 'review') mode.set('edit');
    else if (mode() === 'edit') {
      parts.set(editParts(item));
      mode.set('detail');
    } else session.dismiss();
  }
  const canReview = computed(
    () => canEdit && balanced(item, parts()) && !locked() && !ledger.budgets.sourceChanged(source),
  );
  const refund = item.parts.some((p) => p.kind === 'refund' || p.kind === 'inflow');
  const limit = signal(100);
  const originals = resource(
    () => (refund ? limit() : null),
    async (count, { signal }) => {
      const items: ResolutionItem[] = [];
      let total = 0;
      do {
        signal.throwIfAborted();
        const result = await ledger.api.getBudgetResolutionItems({
          refundFor: item.transactionId,
          asOfDate: props.snapshot.asOfDate,
          offset: items.length,
          limit: 100,
        });
        if (result.snapshotVersion !== props.snapshot.snapshotVersion)
          throw Error(t('Refresh payments'));
        total = result.total;
        items.push(...result.items);
        if (!result.items.length) break;
      } while (items.length < count && items.length < total);
      return { items, total };
    },
  );
  const request = computed(() =>
    mode() === 'review' && canReview() && validDate()
      ? settlement(props.snapshot, item, parts(), date(), originals()?.items ?? [])
      : null,
  );
  const preview = resource(request, async (input) => ({
    input,
    result: await ledger.previewSettlement(input),
  }));
  const ready = () =>
    !!request() &&
    preview.state() === 'ready' &&
    preview()?.input === request() &&
    !locked() &&
    !saving();
  async function confirm() {
    if (!ready()) return;
    error.set('');
    saving.set(true);
    try {
      if (await saveWithFeedback(() => ledger.applySettlement(request()!, source), error.set))
        session.dismiss();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  }
  bindSubmit(() => {
    if (mode() === 'edit' && canReview() && !originals.loading()) mode.set('review');
    else if (mode() === 'review') void confirm();
  });
  return (
    <Modal
      title={t('Payment details')}
      width={660}
      onClose={close}
      footer={
        <>
          <If when={mode() === 'detail'}>
            <Button
              label={t('View transaction')}
              onPress={() => {
                session.dismiss();
                void ledger.openBudgetTransaction(item.transactionId);
              }}
            />
            <If when={canEdit}>
              <Button
                tone="primary"
                label={t('Edit')}
                disabled={locked()}
                onPress={() => {
                  error.set('');
                  mode.set('edit');
                }}
              />
            </If>
          </If>
          <If when={mode() === 'edit'}>
            <Button label={t('Cancel')} onPress={close} />
            <Button
              label={t('Review')}
              testID="settlement-review"
              tone="primary"
              disabled={!canReview() || originals.loading()}
              onPress={() => mode.set('review')}
            />
          </If>
          <If when={mode() === 'review'}>
            <Button
              label={t('Edit')}
              disabled={saving()}
              onPress={() => {
                error.set('');
                mode.set('edit');
              }}
            />
            <Button
              label={t('Confirm')}
              testID="settlement-confirm"
              tone="primary"
              disabled={!ready()}
              onPress={confirm}
            />
          </If>
        </>
      }
    >
      <View class="gap-2">
        <If when={ledger.budgets.sourceChanged(source)}>
          <Text role="alert" class="text-sm text-negative">
            {ledger.budgets.conflictMessage()}
          </Text>
        </If>
        <Text class="text-[17px] text-ink font-semibold">{props.memo}</Text>
        <Text class="text-xs text-muted">
          {item.date} · {label(item)}
        </Text>
        <Each of={item.payments}>
          {(p) => (
            <View class="flex-row flex-wrap justify-between gap-2">
              <Text class="text-sm text-muted">{p().account}</Text>
              <Text class="text-[17px] font-semibold text-ink tabular-nums">
                {money(p().amount, p().currency)}
              </Text>
            </View>
          )}
        </Each>
        <If when={item.conflict}>
          <Text class="text-sm text-negative">{systemLabel(item.conflict!)}</Text>
        </If>
      </View>
      <If when={mode() === 'detail'}>
        <Each of={item.expenses}>
          {(leg) => (
            <View class="flex-row flex-wrap items-center gap-2 justify-between">
              <Text class="text-sm text-muted">{leg().account}</Text>
              <Text class="text-sm text-ink tabular-nums">
                {money(leg().amount, leg().currency)}
              </Text>
            </View>
          )}
        </Each>
        <Parts snapshot={props.snapshot} parts={item.parts} />
        <If when={simple()}>
          {(env) => <Balance env={env()} snapshot={props.snapshot} item={item} />}
        </If>
        <Each of={item.history}>
          {(entry) => (
            <View class="border-t border-line pt-3 gap-2">
              <Text class="text-xs text-muted">{t('Confirmed {0}', entry().date)}</Text>
              <Parts snapshot={props.snapshot} parts={entry().parts} />
            </View>
          )}
        </Each>
        <Each
          of={item.parts.filter(
            (p) => p.id && item.refunded[p.id] && !isZeroWire(item.refunded[p.id]!),
          )}
        >
          {(p) => (
            <Text class="text-sm text-muted">
              {t('Refunded {0} {1}', item.refunded[p().id!], p().paidCurrency)}
            </Text>
          )}
        </Each>
      </If>
      <If when={mode() === 'edit'}>
        <If when={refund}>
          <Data value={originals}>
            {(sources) => (
              <If when={sources().items.length < sources().total}>
                <Button
                  label={t('Load earlier payments')}
                  onPress={() => limit.update((l) => l + 100)}
                />
              </If>
            )}
          </Data>
        </If>
        <PaymentFields
          item={item}
          parts={parts}
          snapshot={props.snapshot}
          originals={originals()?.items ?? []}
        />
      </If>
      <If when={mode() === 'review'}>
        <Parts snapshot={props.snapshot} parts={parts()} />
        <If when={error()}>
          <Text class="text-sm text-negative" accessibilityLiveRegion="polite">
            {error()}
          </Text>
        </If>
        <DayInput
          class="self-stretch"
          accessibilityLabel={t('Effective')}
          label={t('Effective')}
          max={todayIso()}
          value={date()}
          testID="payment-effective"
          onChange={date.set}
          disabled={saving()}
        />
        <If when={!validDate()}>
          <Text class="text-sm text-negative">{t('Invalid effective date')}</Text>
        </If>
        <If when={request()}>
          <Data value={preview}>{(value) => <Changes preview={value().result} />}</Data>
        </If>
      </If>
    </Modal>
  );
}

export function PaymentDialog(props: { id: number }) {
  const session = budget();
  const { snapshot } = session.dialog()!.source;
  const payment = resource(
    () => ({ id: props.id, snapshot }),
    async ({ id, snapshot }) => {
      const page = await ledger.budgetPayments({
        asOfDate: snapshot.asOfDate,
        transactionId: id,
        limit: 1,
      });
      if (page.snapshotVersion !== snapshot.snapshotVersion || page.asOfDate !== snapshot.asOfDate)
        throw Error(ledger.budgets.conflictMessage());
      const item = page.items[0];
      if (!item) throw Error(t('No matching payments.'));
      return { snapshot, item, memo: paymentName(item, page.memos) };
    },
  );
  cleanup(() => ledger.cancelSettlement());
  return (
    <If
      when={payment.state() === 'ready' ? payment() : null}
      else={
        <Modal title={t('Payment details')} onClose={session.dismiss}>
          <If
            when={payment.error()}
            else={<Text class="text-sm text-muted">{t('Loading payments…')}</Text>}
          >
            <Text class="text-sm text-negative">{String(payment.error())}</Text>
            <Button label={t('Retry')} onPress={() => payment.refetch()} />
          </If>
        </Modal>
      }
    >
      {(data) => <PaymentEditor item={data().item} snapshot={data().snapshot} memo={data().memo} />}
    </If>
  );
}
