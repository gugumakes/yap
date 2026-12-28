import { computed, resource, signal, Text, View, type Signal } from 'nsh';
import { Block, Row, Body, Caption, Figure, Note } from '../primitives';
import type { ResolutionItem, ResolutionPart } from '../api/types';
import {
  chooseEnvelope,
  convertedTotal,
  paymentRates,
  setPaymentTotal,
  exchangeRate,
  isReceiptSplit,
  proportionalShares,
  positiveAmount,
  remainder,
  setShare,
} from '../../src/features/budgets/payment';
import { isZeroWire } from '../../src/lib/decimal';
import { excludedPart, pricePart } from '../../src/lib/ledger/budgetSettlement';
import { ledger, t } from '../store';
import { todayIso } from '../../src/lib/date';
import { Field, ToolButton } from '../ui';
import { Choice, money } from './controls';
import { linkRefund } from './paymentModel';
import type { Snapshot } from './session';

type Fields = {
  snapshot: Snapshot;
  item: ResolutionItem;
  parts: Signal<ResolutionPart[]>;
  originals: ResolutionItem[];
};

function RefundFields(props: {
  data: Fields;
  part: ResolutionPart;
  change: (fn: (part: ResolutionPart) => void) => void;
}) {
  const links = new Set(
    [...props.data.item.payments, ...props.data.item.expenses]
      .flatMap((leg) => leg.links)
      .filter((l) => l.startsWith('rf-')),
  );
  const options = computed(() =>
    props.data.originals.flatMap((item) => {
      const linked = [...item.payments, ...item.expenses].some((leg) =>
        leg.links.some((link) => links.has(link)),
      );
      return item.parts.flatMap((src, i) => {
        if (
          src.kind !== 'expense' ||
          !src.envelopeId ||
          !src.paidAmount ||
          (!src.id && item.parts.length !== 1)
        )
          return [];
        const env = props.data.snapshot.envelopes.find((e) => e.id === src.envelopeId);
        return [
          {
            value: item.transactionId + '/' + i,
            title:
              (linked ? t('Linked · ') : '') +
              [
                item.date,
                env?.name,
                money(src.paidAmount, src.paidCurrency ?? ''),
                '#' + item.transactionId + '/' + (i + 1),
              ].join(' · '),
            id: item.transactionId,
            partId: src.id,
          },
        ];
      });
    }),
  );
  const value = () =>
    props.part.kind === 'inflow'
      ? ''
      : (options().find(
          (o) =>
            o.id === props.part.originalTransactionId && o.partId === props.part.originalPartId,
        )?.value ?? 'missing');
  function select(key: string) {
    const [id, index] = key.split('/').map(Number);
    const original = props.data.originals.find((o) => o.transactionId === id);
    props.change((p) => linkRefund(p, original, index));
  }
  return (
    <>
      <Choice
        label={t('Original payment')}
        value={value()}
        placeholder={t('Choose payment')}
        onChange={select}
        items={[{ value: '', title: t('Independent inflow') }, ...options()]}
      />
      <Field
        when={props.part.originalTransactionId}
        amount
        class="min-w-[120px] flex-1"
        label={t('Reverse original payment')}
        value={props.part.reversedPaidAmount ?? ''}
        onChange={(v) =>
          props.change((p) => {
            p.reversedPaidAmount = v || null;
          })
        }
      />
    </>
  );
}

function RateFill(props: { part: ResolutionPart; index: number; fill: (amount: string) => void }) {
  const from = computed(() => props.part.paidCurrency);
  const to = computed(() => props.part.targetCurrency);
  const rates = resource(
    () => ({ from: from(), to: to(), overview: ledger.overview }),
    async (pair) => {
      if (!pair.from || !pair.to) return null;
      return paymentRates(ledger.api, pair.overview, pair.from, pair.to, todayIso()).catch(
        () => null,
      );
    },
  );
  const suggestion = computed(() => {
    const quote = rates();
    const amount = props.part.paidAmount;
    const currency = to();
    if (rates.loading() || !quote || !amount || !currency) return null;
    const total = convertedTotal(amount, quote.fromRate, quote.toRate, currency);
    return total ? { total, currency, ...quote } : null;
  });
  return (
    <If
      when={suggestion()}
      else={
        <Caption when={!rates.loading() && !props.part.targetAmount}>
          {t('No estimate available. Enter the total manually.')}
        </Caption>
      }
    >
      {(option) => (
        <Row class="flex-wrap justify-end gap-2">
          <ToolButton
            label={t('Use current rate')}
            testID={'settlement-fill-rate-' + props.index}
            onPress={() => props.fill(option().total)}
          />
          <Figure when={props.part.targetAmount !== option().total}>
            {money(option().total, option().currency)}
          </Figure>
          <Text class={option().stale ? 'text-xs text-warning' : 'text-xs text-muted'}>
            {option().stale ? t('Stale FX quote') + ' · ' : ''}
            {option().date}
          </Text>
        </Row>
      )}
    </If>
  );
}

function Portion(props: {
  data: Fields;
  part: ResolutionPart;
  index: number;
  advanced: boolean;
  receipt: boolean;
}) {
  const parts = props.data.parts;
  const item = props.data.item;
  const expense = () => item.expenses.find((e) => e.index === props.part.expenseIndex);
  const refund = () => props.part.kind === 'refund' || props.part.kind === 'inflow';
  const change = (apply: (part: ResolutionPart) => void) => {
    parts.update((rows) => {
      const next = { ...rows[props.index]! };
      apply(next);
      return rows.with(props.index, next);
    });
  };
  const setTotal = (amount: string) => change((part) => setPaymentTotal(part, amount));
  function payFrom(index: string) {
    const leg = item.payments.find((p) => String(p.index) === index);
    if (!leg) return;
    change((p) => {
      p.paymentIndex = leg.index;
      p.paidCurrency = leg.currency;
      setShare(p, leg.amount.replace(/^-/, ''));
    });
  }
  const envelope = (id: string) => props.data.snapshot.envelopes.find((e) => String(e.id) === id);
  const labels = computed(() => [
    { value: '', title: t('Unbudgeted') },
    ...(expense()?.candidates ?? []).flatMap((id) => {
      const env = envelope(String(id));
      return env ? [{ value: String(id), title: env.name + ' · ' + env.currency }] : [];
    }),
  ]);
  const manualValue = () =>
    props.part.targetCurrency &&
    (refund() ||
      (props.part.targetCurrency !== props.part.paidCurrency &&
        props.part.targetCurrency !== props.part.expenseCurrency));
  return (
    <View class="gap-3 border-t border-line pt-3">
      <Row class="flex-wrap gap-2 justify-between">
        <Body class="font-semibold">{expense()?.account ?? t('Transfer')}</Body>
        <If when={expense()}>
          {(leg) => <Note class="tabular-nums">{money(leg().amount, leg().currency)}</Note>}
        </If>
      </Row>
      <If
        when={props.part.kind !== 'excluded'}
        else={
          <Note>
            {t('{0} {1} excluded from spending', props.part.paidAmount, props.part.paidCurrency)}
          </Note>
        }
      >
        <Block when={props.advanced || props.receipt} class="flex-row flex-wrap gap-2">
          <Choice
            when={props.advanced && item.payments.length}
            label={t('Payment')}
            value={String(props.part.paymentIndex ?? '')}
            onChange={payFrom}
            placeholder={t('Choose source')}
            items={item.payments.map((leg) => ({
              value: String(leg.index),
              title: leg.account + ' · ' + leg.currency,
            }))}
          />
          <Field
            when={item.payments.length}
            amount
            class="min-w-[108px] flex-1"
            label={t('Paid {0}', props.part.paidCurrency ?? '')}
            value={props.part.paidAmount ?? ''}
            testID={'part-paid-' + props.index}
            onChange={(v) => change((p) => setShare(p, v || null))}
          />
          <Field
            when={props.advanced && expense()}
            amount
            class="min-w-[108px] flex-1"
            label={t('Expense {0}', props.part.expenseCurrency ?? '')}
            value={props.part.expenseAmount ?? ''}
            testID={'part-expense-' + props.index}
            onChange={(v) =>
              change((p) => {
                p.expenseAmount = v || null;
                pricePart(p);
              })
            }
          />
        </Block>
        <View class="flex-row flex-wrap gap-2">
          <If
            when={refund()}
            else={
              <Choice
                label={t('Envelope')}
                items={labels()}
                value={String(props.part.envelopeId ?? '')}
                onChange={(value) => change((part) => chooseEnvelope(part, envelope(value)))}
              />
            }
          >
            <RefundFields data={props.data} part={props.part} change={change} />
          </If>
          <If
            when={manualValue()}
            else={
              <Block
                when={props.part.targetAmount && props.part.targetCurrency}
                class="justify-end py-2"
              >
                <Figure class="font-semibold">
                  {money(props.part.targetAmount, props.part.targetCurrency!)}
                </Figure>
              </Block>
            }
          >
            <Field
              amount
              class="min-w-[132px] flex-1"
              label={t('Total ({0})', props.part.targetCurrency)}
              testID={'settlement-target-' + props.index}
              placeholder="0.00"
              value={props.part.targetAmount ?? ''}
              onChange={setTotal}
            />
          </If>
        </View>
        <If
          when={
            manualValue() && props.part.kind === 'expense' && positiveAmount(props.part.paidAmount)
          }
        >
          <RateFill part={props.part} index={props.index} fill={setTotal} />
        </If>
        <Caption
          when={props.part.paidCurrency !== props.part.targetCurrency && exchangeRate(props.part)}
        >
          1 {props.part.paidCurrency} = {exchangeRate(props.part)} {props.part.targetCurrency}
        </Caption>
      </If>
      <Row when={props.advanced} class="gap-2">
        <ToolButton
          when={props.part.kind !== 'excluded'}
          label={t('+ Add portion')}
          onPress={() =>
            parts.update((rows) => [
              ...rows,
              {
                ...props.part,
                id: null,
                paidAmount: null,
                expenseAmount: null,
                targetAmount: null,
                settled: false,
              },
            ])
          }
        />
        <ToolButton
          when={parts().length > 1}
          label={t('Remove')}
          tone="ghost"
          onPress={() => parts.update((rows) => rows.filter((_, i) => i !== props.index))}
        />
      </Row>
    </View>
  );
}

export function PaymentFields(props: Fields) {
  const item = props.item;
  const receipt = isReceiptSplit(item);
  const advanced = signal(
    !receipt &&
      (item.payments.length !== 1 ||
        item.parts.length !== item.expenses.length ||
        item.parts.some((p) => p.kind === 'excluded' || (item.parts.length > 1 && !p.paidAmount))),
  );
  const shares = proportionalShares(item);
  function split() {
    if (!shares) return;
    props.parts.update((rows) =>
      rows.map((part, i) => {
        const next = { ...part };
        setShare(next, shares[i]!);
        return next;
      }),
    );
  }
  return (
    <>
      <Row class="flex-wrap gap-2">
        <If when={!advanced()}>
          <ToolButton when={shares} label={t('Split by cost')} onPress={split} />
          <ToolButton label={t('Adjust sources')} onPress={() => advanced.set(true)} />
        </If>
      </Row>
      <Block when={advanced() || receipt} class="gap-1.5 rounded-[1.5px] bg-subtle p-2.5">
        <Each of={[...item.payments, ...item.expenses]}>
          {(leg) => {
            const pay = item.payments.includes(leg());
            const left = computed(() => remainder(props.parts(), pay, leg().index, leg().amount));
            const covered = () => left() !== null && isZeroWire(left()!);
            return (
              <Row class="justify-between flex-wrap gap-2">
                <Caption>{leg().account}</Caption>
                <Text class={covered() ? 'text-xs text-positive' : 'text-xs text-warning'}>
                  {covered()
                    ? money(leg().amount, leg().currency)
                    : left() === null
                      ? t('Invalid')
                      : t('{0} left', money(left(), leg().currency))}
                </Text>
                <ToolButton
                  when={pay && positiveAmount(left())}
                  label={t('Exclude transfer')}
                  onPress={() =>
                    props.parts.update((rows) => [...rows, excludedPart(leg(), left()!)])
                  }
                />
              </Row>
            );
          }}
        </Each>
      </Block>
      <Each of={props.parts()} key="index">
        {(part, i) => (
          <Portion
            data={props}
            part={part()}
            index={i()}
            advanced={advanced()}
            receipt={!!receipt}
          />
        )}
      </Each>
    </>
  );
}
