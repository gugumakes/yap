import { token, cleanup, computed, resource, signal, Text, View } from 'nsh';
import { Row, Body, Caption, Figure, Note, Problem } from '../primitives';
import { Button as Pressable } from 'nsh/base';
import type { ResolutionItem, ResolutionPart, ResolutionStatus } from '../api/types';
import { paymentBalance } from '../../src/features/budgets/payment';
import { todayIso } from '../../src/lib/date';
import { isZeroWire } from '../../src/lib/decimal';
import { isValidPersistedIsoDate } from '../../src/lib/ledger/budget';
import { paymentPending } from '../../src/lib/ledger/budgetSettlement';
import { DayInput, bindSubmit, submission } from '../controls';
import { ledger, systemLabel, resetOn, t } from '../store';
import { Button, ToolButton, Empty, Icon, Modal, Panel, Section } from '../ui';
import { Data, Filters, Pager, money } from './controls';
import { automatic, balanced, editParts, label, paymentName, settlement } from './paymentModel';
import { PaymentFields } from './PaymentFields';
import { Changes } from './Preview';
import { budget, locked, paymentPage, type Envelope, type Snapshot } from './session';

const size = 25;
type Filter = 'all' | 'pending' | 'settled' | 'needsValue' | 'needsReview' | 'needsSplit';

export function Payments(props: { snapshot: Snapshot }) {
  const session = budget();
  const status = signal<Filter>((session.payments().status as Filter) ?? 'all');
  const envelope = computed(() =>
    props.snapshot.envelopes.find((e) => e.id === session.payments().envelopeId),
  );
  const offset = resetOn(() => [status(), session.payments(), props.snapshot.snapshotVersion], 0);
  const page = computed(async () =>
    paymentPage(props.snapshot, {
      envelopeId: session.payments().envelopeId,
      transactionId: session.payments().transactionId,
      status: status().startsWith('needs') ? (status() as ResolutionStatus) : undefined,
      pending: status() === 'pending' ? true : status() === 'settled' ? false : undefined,
      offset: offset(),
      limit: size,
    }),
  );
  function filter(key: Filter, label: string) {
    const count = props.snapshot.pendingCounts[key];
    return [key, count && !envelope() ? label + ' · ' + count : label] as const;
  }
  return (
    <Panel>
      <Section title={t('All payments')}>
        <ToolButton
          when={envelope()}
          tone="selected"
          icon="x"
          label={envelope()?.name ?? ''}
          onPress={() => session.payments.set({})}
        />
      </Section>
      <Filters
        id="payments"
        value={status()}
        onChange={status.set}
        options={[
          filter('all', t('All')),
          filter('pending', t('Pending')),
          filter('settled', t('Settled')),
          filter('needsSplit', t('Split or link')),
          filter('needsValue', t('Price')),
          filter('needsReview', t('Review')),
        ]}
      />
      <Data value={page}>
        {(data) => (
          <>
            <Empty when={!data().items.length} text={t('No matching payments.')} />
            <View>
              <Each of={data().items} key={(item) => item.transactionId}>
                {(item) => (
                  <Pressable
                    testID={'payment-' + item().transactionId}
                    onPress={() => session.open({ kind: 'payment', id: item().transactionId })}
                    class="flex-row flex-wrap items-center gap-2 border-t border-line py-3 hover:bg-subtle focus-visible:bg-selected"
                  >
                    <View class="min-w-[126px] flex-1 gap-1">
                      <Body class="font-medium">{paymentName(item(), data().memos)}</Body>
                      <Caption>
                        {item().date} · {item().payments[0]?.account ?? item().expenses[0]?.account}
                      </Caption>
                    </View>
                    <View class="items-end gap-1">
                      <Each of={item().payments}>
                        {(p) => (
                          <Figure class="font-semibold">{money(p().amount, p().currency)}</Figure>
                        )}
                      </Each>
                      <Text
                        class="text-xs font-medium"
                        style={{
                          color: token(paymentPending(item()) ? 'warning' : 'muted'),
                        }}
                      >
                        {label(item())}
                      </Text>
                    </View>
                    <Icon name="chevron-right" size={16} tone="muted" />
                  </Pressable>
                )}
              </Each>
            </View>
            <Pager total={data().total} offset={offset} size={size} />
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
        <Row class="flex-wrap justify-between gap-2">
          <Body>
            {props.snapshot.envelopes.find((e) => e.id === part().envelopeId)?.name ??
              (part().kind === 'excluded'
                ? t('Transfer')
                : part().kind === 'inflow'
                  ? t('Inflow')
                  : t('Unbudgeted'))}
          </Body>
          <Figure>
            {money(part().paidAmount, part().paidCurrency ?? '')}
            {part().targetCurrency && part().targetCurrency !== part().paidCurrency
              ? ' → ' + money(part().targetAmount, part().targetCurrency!)
              : ''}
          </Figure>
        </Row>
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
      <Note>{t('Envelope balance')}</Note>
      <Figure class="font-semibold">
        {amount()
          ? money(amount()!.before, props.env.currency) +
            ' → ' +
            money(amount()!.after, props.env.currency)
          : t('Balance pending')}
      </Figure>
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
  const { saving, error, submit } = submission(
    () => ledger.applySettlement(request()!, source),
    session.dismiss,
  );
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
    () => canEdit && balanced(item, parts()) && !locked() && !ledger.sourceChanged(source),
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
        const result = await paymentPage(props.snapshot, {
          refundFor: item.transactionId,
          offset: items.length,
          limit: 100,
        });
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
  const reviewing = () => mode() === 'review';
  const ready = () =>
    canReview() &&
    (reviewing()
      ? !!request() && preview.state() === 'ready' && preview()?.input === request() && !saving()
      : mode() === 'edit' && !originals.loading());
  function advance() {
    if (!ready()) return;
    if (reviewing()) void submit();
    else mode.set('review');
  }
  bindSubmit(advance);
  return (
    <Modal
      title={t('Payment details')}
      width={660}
      onClose={close}
      footer={
        <>
          <Button
            when={mode() === 'detail'}
            label={t('View transaction')}
            onPress={() => {
              session.dismiss();
              void ledger.openBudgetTransaction(item.transactionId);
            }}
          />
          <Button
            when={canEdit && mode() !== 'edit'}
            tone={reviewing() ? 'default' : 'primary'}
            label={t('Edit')}
            disabled={reviewing() ? saving() : locked()}
            onPress={() => {
              error.set('');
              mode.set('edit');
            }}
          />
          <Button when={mode() === 'edit'} label={t('Cancel')} onPress={close} />
          <Button
            when={mode() === 'edit'}
            label={t('Review')}
            testID="settlement-review"
            tone="primary"
            disabled={!ready()}
            onPress={advance}
          />
          <Button
            when={reviewing()}
            label={t('Confirm')}
            testID="settlement-confirm"
            tone="primary"
            disabled={!ready()}
            onPress={advance}
          />
        </>
      }
    >
      <View class="gap-2">
        <Problem when={ledger.sourceChanged(source)} role="alert">
          {ledger.conflictMessage()}
        </Problem>
        <Text class="text-[17px] text-ink font-semibold">{props.memo}</Text>
        <Caption>
          {item.date} · {label(item)}
        </Caption>
        <Each of={item.payments}>
          {(p) => (
            <View class="flex-row flex-wrap justify-between gap-2">
              <Note>{p().account}</Note>
              <Text class="text-[17px] font-semibold text-ink tabular-nums">
                {money(p().amount, p().currency)}
              </Text>
            </View>
          )}
        </Each>
        <Problem when={item.conflict}>{systemLabel(item.conflict!)}</Problem>
      </View>
      <If when={mode() === 'detail'}>
        <Each of={item.expenses}>
          {(leg) => (
            <Row class="flex-wrap gap-2 justify-between">
              <Note>{leg().account}</Note>
              <Figure>{money(leg().amount, leg().currency)}</Figure>
            </Row>
          )}
        </Each>
        <Parts snapshot={props.snapshot} parts={item.parts} />
        <If when={simple()}>
          {(env) => <Balance env={env()} snapshot={props.snapshot} item={item} />}
        </If>
        <Each of={item.history}>
          {(entry) => (
            <View class="border-t border-line pt-3 gap-2">
              <Caption>{t('Confirmed {0}', entry().date)}</Caption>
              <Parts snapshot={props.snapshot} parts={entry().parts} />
            </View>
          )}
        </Each>
        <Each
          of={item.parts.filter(
            (p) => p.id && item.refunded[p.id] && !isZeroWire(item.refunded[p.id]!),
          )}
        >
          {(p) => <Note>{t('Refunded {0} {1}', item.refunded[p().id!], p().paidCurrency)}</Note>}
        </Each>
      </If>
      <If when={mode() === 'edit'}>
        <If when={refund}>
          <Data value={originals}>
            {(sources) => (
              <Button
                when={sources().items.length < sources().total}
                label={t('Load earlier payments')}
                onPress={() => limit.update((l) => l + 100)}
              />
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
        <Problem when={error()} accessibilityLiveRegion="polite">
          {error()}
        </Problem>
        <DayInput
          class="self-stretch"
          label={t('Effective')}
          max={todayIso()}
          model={date}
          testID="payment-effective"
          disabled={saving()}
        />
        <Problem when={!validDate()}>{t('Invalid effective date')}</Problem>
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
        throw Error(ledger.conflictMessage());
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
          <If when={payment.error()} else={<Note>{t('Loading payments…')}</Note>}>
            <Problem>{String(payment.error())}</Problem>
            <Button label={t('Retry')} onPress={() => payment.refetch()} />
          </If>
        </Modal>
      }
    >
      {(data) => <PaymentEditor item={data().item} snapshot={data().snapshot} memo={data().memo} />}
    </If>
  );
}
