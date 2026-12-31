import { computed, resource, signal, View } from 'nsh';
import { Row, Problem, Warning } from '../primitives';
import { fmt } from './budgetSeries';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import {
  formatExactDecimal,
  isNegativeWire,
  isZeroWire,
  negWireDecimal,
  parseExactDecimal,
  subWireDecimals,
} from '../lib/decimal';
import { formFields, DayInput } from '../controls';
import { t } from '../store';
import { Button, ToolButton, Field } from '../ui';
import { Choice, Data, Editor, money } from './controls';
import type { AllocationDialog } from './forms';
import { Changes } from './Preview';
import { budget } from './session';

export function AllocationForm(props: { dialog: AllocationDialog }) {
  const session = budget();
  const { initial, source } = props.dialog;
  const { snapshot } = source;
  const field = formFields('allocation');
  const code = signal(initial?.currency ?? props.dialog.currency);
  const date = signal(initial?.date ?? snapshot.asOfDate);
  const amount = signal(initial?.amount ?? props.dialog.amount ?? '');
  const memo = signal(initial?.memo ?? '');
  const first = () =>
    snapshot.envelopes.find((e) => !e.archived && e.currency === code())?.id ?? '';
  const from = signal(String(initial?.fromEnvelope ?? ''));
  const to = signal(String(initial ? (initial.toEnvelope ?? '') : (props.dialog.to ?? first())));
  const target = () => snapshot.envelopes.find((e) => String(e.id) === to());
  const pool = () => snapshot.pools.find((p) => p.currency === code());
  const choices = (source: boolean) => [
    {
      value: '',
      title: source
        ? t('Ready to Assign ({0})', money(pool()?.readyToAssign ?? '0', code()))
        : t('Ready to Assign (Return to Pool)'),
    },
    ...snapshot.envelopes
      .filter(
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
          expectedVersion: source.sourceVersion,
          asOfDate: snapshot.asOfDate,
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
    const result = await session.deps.api.previewBudgetImpact({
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
    return session.upsertBudgetAllocation(
      { ...request()!.allocation, memo: memo().trim() || null },
      source,
    );
  }
  return (
    <Editor
      title={initial ? t('Edit allocation') : t('Allocate funds')}
      disabled={!ready()}
      submit={save}
    >
      <View class="flex-row flex-wrap items-end gap-2">
        <DayInput
          {...field('date', 'Date')}
          class="min-w-[146px] flex-1"
          boxClass="h-8 flex-row items-center rounded-[2px] border border-strong bg-slip pl-2 pr-1 focus-within:border-accent"
          model={date}
        />
        <Choice
          {...field('currency', 'Currency')}
          items={[
            ...new Set([
              code(),
              ...snapshot.pools.map((p) => p.currency),
              ...snapshot.envelopes.map((env) => env.currency),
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
          <Choice {...field('from', 'From')} items={choices(true)} model={from} />
        </View>
        <Row class="gap-2">
          <View class="bg-line flex-1 h-px" />
          <ToolButton
            tone="ghost"
            label={t('Swap direction')}
            icon="arrow-left-right"
            onPress={swap}
          />
          <View class="bg-line flex-1 h-px" />
        </Row>
        <View class="flex-row">
          <Choice {...field('to', 'To')} items={choices(false)} model={to} />
        </View>
      </View>
      <View class="flex-row flex-wrap items-end gap-2">
        <Field
          amount
          {...field('amount', 'Amount')}
          class="min-w-[140px] flex-1"
          autoFocus
          model={amount}
          placeholder="0.00"
        />
        <Button
          when={target() && !isZeroWire(target()!.underfunded)}
          label={t('Fill gap ({0})', fmt(target()?.underfunded ?? '0', code()))}
          onPress={() => amount.set(target()!.underfunded)}
        />
      </View>
      <Field {...field('memo', 'Memo')} model={memo} />
      <Problem
        when={error() && (amount() || from() === to() || !isValidPersistedIsoDate(date().trim()))}
      >
        {error()}
      </Problem>
      <If when={request()}>
        <Data value={preview}>{(value) => <Changes preview={value().result} />}</Data>
      </If>
      <Warning when={warning()}>{warning()}</Warning>
    </Editor>
  );
}
