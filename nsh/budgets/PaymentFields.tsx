import { computed, resource, signal, Text, View, type Signal } from 'nsh';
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
} from '../features/budgets/payment';
import { isZeroWire } from '../lib/decimal';
import { excludedPart, pricePart } from '../lib/ledger/budgetSettlement';
import { ledger, t } from '../store';
import { todayIso } from '../lib/date';
import { Button } from '../ui';
import { AmountField, Choice, money } from './controls';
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
        options={[{ value: '', title: t('Independent inflow') }, ...options()]}
      />
      <If when={props.part.originalTransactionId}>
        <AmountField
          class="min-w-[120px] flex-1"
          label={t('Reverse original payment')}
          value={props.part.reversedPaidAmount ?? ''}
          onChange={(v) =>
            props.change((p) => {
              p.reversedPaidAmount = v || null;
            })
          }
        />
      </If>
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
        <If when={!rates.loading() && !props.part.targetAmount}>
          <Text class="text-xs text-muted">
            {t('No estimate available. Enter the total manually.')}
          </Text>
        </If>
      }
    >
      {(option) => (
        <View class="flex-row flex-wrap items-center justify-end gap-2">
          <Button
            label={t('Use current rate')}
            testID={'settlement-fill-rate-' + props.index}
            small
            onPress={() => props.fill(option().total)}
          />
          <If when={props.part.targetAmount !== option().total}>
            <Text class="text-sm text-ink tabular-nums">
              {money(option().total, option().currency)}
            </Text>
          </If>
          <Text class={option().stale ? 'text-xs text-warning' : 'text-xs text-muted'}>
            {option().stale ? t('Stale FX quote') + ' · ' : ''}
            {option().date}
          </Text>
        </View>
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
  function payFrom(index: string) {
    const leg = item.payments.find((p) => String(p.index) === index);
    if (!leg) return;
    change((p) => {
      p.paymentIndex = leg.index;
      p.paidCurrency = leg.currency;
      setShare(p, leg.amount.replace(/^-/, ''));
    });
  }
  const labels = computed(() => [
    { value: '', title: t('Unbudgeted') },
    ...(expense()?.candidates ?? []).flatMap((id) => {
      const env = props.data.snapshot.envelopes.find((e) => e.id === id);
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
      <View class="flex-row flex-wrap gap-2 justify-between items-center">
        <Text class="text-sm text-ink font-semibold">{expense()?.account ?? t('Transfer')}</Text>
        <If when={expense()}>
          {(leg) => (
            <Text class="text-sm text-muted tabular-nums">
              {money(leg().amount, leg().currency)}
            </Text>
          )}
        </If>
      </View>
      <If
        when={props.part.kind !== 'excluded'}
        else={
          <Text class="text-sm text-muted">
            {t('{0} {1} excluded from spending', props.part.paidAmount, props.part.paidCurrency)}
          </Text>
        }
      >
        <If when={props.advanced || props.receipt}>
          <View class="flex-row flex-wrap gap-2">
            <If when={props.advanced && item.payments.length}>
              <Choice
                label={t('Payment')}
                value={String(props.part.paymentIndex ?? '')}
                onChange={payFrom}
                placeholder={t('Choose source')}
                options={item.payments.map((leg) => ({
                  value: String(leg.index),
                  title: leg.account + ' · ' + leg.currency,
                }))}
              />
            </If>
            <If when={item.payments.length}>
              <AmountField
                class="min-w-[108px] flex-1"
                label={t('Paid {0}', props.part.paidCurrency ?? '')}
                value={props.part.paidAmount ?? ''}
                testID={'part-paid-' + props.index}
                onChange={(v) => change((p) => setShare(p, v || null))}
              />
            </If>
            <If when={props.advanced && expense()}>
              <AmountField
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
            </If>
          </View>
        </If>
        <View class="flex-row flex-wrap gap-2">
          <If
            when={refund()}
            else={
              <Choice
                label={t('Envelope')}
                options={labels()}
                value={String(props.part.envelopeId ?? '')}
                onChange={(v) =>
                  change((p) =>
                    chooseEnvelope(
                      p,
                      props.data.snapshot.envelopes.find((e) => String(e.id) === v),
                    ),
                  )
                }
              />
            }
          >
            <RefundFields data={props.data} part={props.part} change={change} />
          </If>
          <If
            when={manualValue()}
            else={
              <If when={props.part.targetAmount && props.part.targetCurrency}>
                <View class="justify-end py-2">
                  <Text class="text-sm font-semibold text-ink tabular-nums">
                    {money(props.part.targetAmount, props.part.targetCurrency!)}
                  </Text>
                </View>
              </If>
            }
          >
            <AmountField
              class="min-w-[132px] flex-1"
              label={t('Total ({0})', props.part.targetCurrency)}
              testID={'settlement-target-' + props.index}
              placeholder="0.00"
              value={props.part.targetAmount ?? ''}
              onChange={(v) => change((p) => setPaymentTotal(p, v))}
            />
          </If>
        </View>
        <If
          when={
            manualValue() && props.part.kind === 'expense' && positiveAmount(props.part.paidAmount)
          }
        >
          <RateFill
            part={props.part}
            index={props.index}
            fill={(amount) => change((p) => setPaymentTotal(p, amount))}
          />
        </If>
        <If
          when={props.part.paidCurrency !== props.part.targetCurrency && exchangeRate(props.part)}
        >
          <Text class="text-xs text-muted">
            1 {props.part.paidCurrency} = {exchangeRate(props.part)} {props.part.targetCurrency}
          </Text>
        </If>
      </If>
      <If when={props.advanced}>
        <View class="flex-row items-center gap-2">
          <If when={props.part.kind !== 'excluded'}>
            <Button
              label={t('+ Add portion')}
              small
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
          </If>
          <If when={parts().length > 1}>
            <Button
              label={t('Remove')}
              small
              tone="ghost"
              onPress={() => parts.update((rows) => rows.filter((_, i) => i !== props.index))}
            />
          </If>
        </View>
      </If>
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
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={!advanced()}>
          <If when={shares}>
            <Button small label={t('Split by cost')} onPress={split} />
          </If>
          <Button small label={t('Adjust sources')} onPress={() => advanced.set(true)} />
        </If>
      </View>
      <If when={advanced() || receipt}>
        <View class="gap-1.5 rounded-[1.5px] bg-subtle p-2.5">
          <Each of={[...item.payments, ...item.expenses]}>
            {(leg) => {
              const pay = item.payments.includes(leg());
              const left = () => remainder(props.parts(), pay, leg().index, leg().amount);
              return (
                <View class="flex-row items-center justify-between flex-wrap gap-2">
                  <Text class="text-xs text-muted">{leg().account}</Text>
                  <If
                    when={left() !== null && isZeroWire(left()!)}
                    else={
                      <>
                        <Text class="text-xs text-warning">
                          {left() === null
                            ? t('Invalid')
                            : t('{0} left', money(left(), leg().currency))}
                        </Text>
                        <If when={pay && positiveAmount(left())}>
                          <Button
                            label={t('Exclude transfer')}
                            small
                            onPress={() =>
                              props.parts.update((rows) => [...rows, excludedPart(leg(), left()!)])
                            }
                          />
                        </If>
                      </>
                    }
                  >
                    <Text class="text-xs text-positive">{money(leg().amount, leg().currency)}</Text>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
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
