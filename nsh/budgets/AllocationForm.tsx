import { computed, resource, signal, Text, View } from 'nsh';
import { fmt } from '../features/budgets/budgetSeries';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import {
  formatExactDecimal,
  isNegativeWire,
  isZeroWire,
  negWireDecimal,
  parseExactDecimal,
  subWireDecimals,
} from '../lib/decimal';
import { DayInput } from '../controls';
import { ledger, t } from '../store';
import { Button, Field } from '../ui';
import { AmountField, Choice, Data, Editor, money } from './controls';
import type { AllocationDialog } from './forms';
import { Changes } from './Preview';

export function AllocationForm(props: { dialog: AllocationDialog }) {
  const initial = props.dialog.initial;
  const snapshot = () => ledger.budgetOverview!;
  const code = signal(initial?.currency ?? props.dialog.currency);
  const date = signal(initial?.date ?? ledger.budgetAsOfDate);
  const amount = signal(initial?.amount ?? props.dialog.amount ?? '');
  const memo = signal(initial?.memo ?? '');
  const first = () =>
    snapshot().envelopes.find((e) => !e.archived && e.currency === code())?.id ?? '';
  const from = signal(String(initial?.fromEnvelope ?? ''));
  const to = signal(String(initial ? (initial.toEnvelope ?? '') : (props.dialog.to ?? first())));
  const target = () => snapshot().envelopes.find((e) => String(e.id) === to());
  const pool = () => snapshot().pools.find((p) => p.currency === code());
  const choices = (source: boolean) => [
    {
      value: '',
      title: source
        ? t('Ready to Assign ({0})', money(pool()?.readyToAssign ?? '0', code()))
        : t('Ready to Assign (Return to Pool)'),
    },
    ...snapshot()
      .envelopes.filter(
        (env) =>
          env.currency === code() &&
          (!env.archived ||
            (source && !isZeroWire(env.reserved)) ||
            env.id === (source ? initial?.fromEnvelope : initial?.toEnvelope)),
      )
      .map((env) => ({
        value: String(env.id),
        title:
          (env.project ? env.project + ' · ' : '') +
          env.name +
          ' · ' +
          money(env.available, code()),
      })),
  ];
  function changeCode(value: string) {
    if (code() === value) return;
    code.set(value);
    from.set('');
    to.set(String(first()));
  }
  function swap() {
    const old = from();
    from.set(to());
    to.set(old);
  }
  const error = computed(() => {
    if (!isValidPersistedIsoDate(date().trim())) return t('Please enter a valid YYYY-MM-DD date.');
    if (!from() && !to()) return t('Select a source or destination envelope.');
    if (from() === to()) return t('Source and destination cannot be the same envelope.');
    if (
      !choices(true).some((o) => o.value === from()) ||
      !choices(false).some((o) => o.value === to())
    )
      return t('Select a source or destination envelope.');
    if ((parseExactDecimal(amount().trim())?.mantissa ?? 0n) <= 0n)
      return t('Amount must be a strictly positive exact decimal.');
    return null;
  });
  const request = computed(() =>
    error()
      ? null
      : {
          expectedVersion: snapshot().snapshotVersion,
          asOfDate: snapshot().asOfDate,
          allocation: {
            id: initial?.id ?? null,
            currency: code(),
            date: date().trim(),
            amount: formatExactDecimal(parseExactDecimal(amount().trim())!),
            fromEnvelope: from() ? Number(from()) : null,
            toEnvelope: to() ? Number(to()) : null,
            memo: null,
          },
        },
  );
  const preview = resource(request, async (input, { signal }) => {
    // Coalesce keystrokes before asking the ledger to re-evaluate all envelopes.
    await new Promise<void>((done) => setTimeout(done, 120));
    signal.throwIfAborted();
    const result = await ledger.api.previewBudgetImpact({
      kind: 'allocation',
      payload: { allocation: input.allocation },
      expectedVersion: input.expectedVersion,
      asOfDate: input.asOfDate,
    });
    if (result.snapshotVersion !== input.expectedVersion || result.asOfDate !== input.asOfDate) {
      throw Error(t('Refresh the budget to see the latest projections.'));
    }
    return { result, input };
  });
  const ready = () => !!request() && preview.state() === 'ready' && preview()?.input === request();
  const warning = computed(() => {
    if (!ready()) return '';
    const { before, after } = preview()!.result;
    const source = after.envelopes.find((env) => String(env.id) === from());
    if (source?.cumulativeActivity) {
      const gap = subWireDecimals(source.cumulativeActivity, source.cumulativeAssigned);
      if (!isNegativeWire(gap) && !isZeroWire(gap))
        return t('{0} will need {1} {2} to cover spending', source.name, gap, code());
    }
    const now = after.pools.find((p) => p.currency === code())?.readyToAssign;
    const old = before.pools.find((p) => p.currency === code())?.readyToAssign;
    if (now && old && isNegativeWire(now) && isNegativeWire(subWireDecimals(now, old)))
      return t('Funding shortfall of {0} {1}', negWireDecimal(now), code());
    return '';
  });
  async function save() {
    if (!ready()) return false;
    return ledger.upsertBudgetAllocation({ ...request()!.allocation, memo: memo().trim() || null });
  }
  return (
    <Editor
      title={initial ? t('Edit allocation') : t('Allocate funds')}
      disabled={!ready()}
      submit={save}
    >
      <View class="flex-row flex-wrap items-end gap-2">
        <DayInput
          accessibilityLabel={t('Date')}
          label={t('Date')}
          class="min-w-[146px] flex-1"
          boxClass="h-8 flex-row items-center rounded-[2px] border border-strong bg-slip pl-2 pr-1 focus-within:border-accent"
          testID="allocation-date"
          value={date()}
          onChange={date.set}
        />
        <Choice
          label={t('Currency')}
          testID="allocation-currency"
          options={[
            ...new Set([
              code(),
              ...snapshot().pools.map((p) => p.currency),
              ...snapshot().envelopes.map((env) => env.currency),
            ]),
          ]
            .sort()
            .map((c) => ({ value: c, title: c }))}
          value={code()}
          onChange={changeCode}
        />
      </View>
      <View class="gap-1">
        <View class="flex-row">
          <Choice
            testID="allocation-from"
            label={t('From')}
            options={choices(true)}
            value={from()}
            onChange={from.set}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <View class="bg-line flex-1 h-px" />
          <Button
            small
            tone="ghost"
            label={t('Swap direction')}
            icon="arrow-left-right"
            onPress={swap}
          />
          <View class="bg-line flex-1 h-px" />
        </View>
        <View class="flex-row">
          <Choice
            testID="allocation-to"
            label={t('To')}
            options={choices(false)}
            value={to()}
            onChange={to.set}
          />
        </View>
      </View>
      <View class="flex-row flex-wrap items-end gap-2">
        <AmountField
          testID="allocation-amount"
          label={t('Amount')}
          class="min-w-[140px] flex-1"
          autoFocus
          value={amount()}
          placeholder="0.00"
          onChange={amount.set}
        />
        <If when={target() && !isZeroWire(target()!.underfunded)}>
          <Button
            label={t('Fill gap ({0})', fmt(target()?.underfunded ?? '0', code()))}
            onPress={() => amount.set(target()!.underfunded)}
          />
        </If>
      </View>
      <Field testID="allocation-memo" label={t('Memo')} value={memo()} onChange={memo.set} />
      <If
        when={error() && (amount() || from() === to() || !isValidPersistedIsoDate(date().trim()))}
      >
        <Text class="text-sm text-negative">{error()}</Text>
      </If>
      <If when={request()}>
        <Data value={preview}>{(value) => <Changes preview={value().result} />}</Data>
      </If>
      <If when={warning()}>
        <Text class="text-sm text-warning">{warning()}</Text>
      </If>
    </Editor>
  );
}
