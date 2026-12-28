import { computed, signal, View, type Signal } from 'nsh';
import { Block, Row, Body, Caption, Figure, Problem, Warning } from '../primitives';
import type { TxStatus } from '../api/types';
import type { ActiveModal } from '../ledgerStore';
import { buildCatalogFuzzyItems } from '../../src/features/entry-form/catalogItems';
import * as schedule from '../../src/features/entry-form/postingActions';
import { parseCsvTags } from '../../src/features/entry-form/txFormModel';
import { isValidIsoDate } from '../../src/lib/date';
import {
  absExact,
  addExact,
  defaultDisplayDecimals,
  isNegativeExact,
  isZeroExact,
  negExact,
  parseExactDecimal,
  parsePostingAmount,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../../src/lib/decimal';
import { formatPostingLinkLabel } from '../../src/lib/ledger/links';
import { selectItems, ledger, t } from '../store';
import { compact as narrow, ToolButton, Field, Modal, Section } from '../ui';
import { Amount } from './Entry';
import { formFields, entryForm, Choice, DayInput, FormActions, Suggest } from '../controls';

type Plan = Extract<ActiveModal, { kind: 'installment' | 'repeat' }>;

const fieldNames = {
  date: 'Date',
  memo: 'Memo',
  principal: 'Principal',
  interest: 'Interest',
} as const;

function scheduleTotals(rows: schedule.InstallmentRowDraft[], target: ExactDecimal) {
  let principal = ZERO_DECIMAL,
    interest = ZERO_DECIMAL;
  for (const [index, row] of rows.entries()) {
    const p = parseExactDecimal(row.principal.trim());
    const i = row.interest.trim() ? parseExactDecimal(row.interest.trim()) : ZERO_DECIMAL;
    if (!p || isNegativeExact(p) || isZeroExact(p))
      throw Error(t('#{0} principal must be > 0', index + 1));
    if (!i || isNegativeExact(i)) throw Error(t('#{0} invalid interest', index + 1));
    principal = addExact(principal, p);
    interest = addExact(interest, i);
  }
  return {
    principal,
    interest,
    total: addExact(principal, interest),
    diff: addExact(target, negExact(principal)),
  };
}

export function Schedule(props: { modal: Plan }) {
  const { seq, kind, transaction: source, postingIndex } = props.modal;
  const installment = kind === 'installment';
  const target = schedule.getBusinessPostings(source)[postingIndex];
  const magnitude = absExact(parsePostingAmount(target.amount)?.sum ?? ZERO_DECIMAL);
  const precision = defaultDisplayDecimals(target.currency);
  const link = schedule.resolvePostingActionLink(
    source,
    postingIndex,
    installment ? 'inst' : 'rep',
  );
  const catalog = computed(() => buildCatalogFuzzyItems(ledger.catalog));

  const preset = signal<schedule.PayPeriodPreset>('monthly');
  const step = signal('2');
  const unit = signal<schedule.PayPeriodUnit>('weeks');
  const cadence = (): schedule.PayPeriodConfig => ({
    preset: preset(),
    customEvery: Number(step()),
    customUnit: unit(),
  });
  const start = signal(
    installment ? source.date : schedule.advanceDateByPayPeriod(source.date, cadence(), 1),
  );
  let customStart = false;

  const count = signal('');
  const status = signal<TxStatus>('cleared');
  const project = signal(source.project ?? '');
  const tags = signal(source.tags.join(', '));
  const template = signal(
    installment ? (source.memo.trim() || target.account) + ' ({i}/{n})' : source.memo,
  );
  const counterparty = signal(
    schedule.matchUnbilledCounterparty(target.account, ledger.catalog.accounts) ?? '',
  );
  const defaultInterest = signal('');
  const interestAccount = signal('');
  const rows = signal<schedule.InstallmentRowDraft[]>([]);
  // Keep the entire draft for exact totals and validation, but only mount one
  // page of native text fields and calendar pickers at a time.
  const pageSize = 12;
  const page = signal(0);
  const offset = () => page() * pageSize;
  const pages = computed(() =>
    Array.from({ length: Math.ceil(rows().length / pageSize) }, (_, i) => ({
      value: String(i),
      title: `${i * pageSize + 1}–${Math.min((i + 1) * pageSize, rows().length)}`,
    })),
  );
  const visibleRows = computed(() => rows().slice(offset(), offset() + pageSize));
  const form = entryForm(seq, save);
  const disabled = () => ledger.isMutationsLocked || form.saving();
  const field = formFields(kind, disabled);
  const min = installment ? 2 : 1;
  const entryLabel = () => t(rows().length === 1 ? 'Entry' : 'Entries');

  function occurrence(index: number) {
    return isValidIsoDate(start())
      ? schedule.advanceDateByPayPeriod(start(), cadence(), index)
      : start();
  }
  function memo(index: number) {
    return (template() || (installment ? t('Installment ({i}/{n})') : ''))
      .replaceAll('{i}', String(index + 1))
      .replaceAll('{n}', String(Number(count())));
  }
  function buildRows(text: string) {
    count.set(text);
    page.set(0);
    form.error.set('');
    const n = Number(text);
    if (!/^\d+$/.test(text) || n < min || n > 120) {
      rows.set([]);
      return;
    }
    const shares = installment ? schedule.splitPrincipalExact(magnitude, n, target.currency) : [];
    rows.set(
      Array.from({ length: n }, (_, index) => ({
        date: occurrence(index),
        memo: memo(index),
        principal: installment ? format(shares[index]) : '',
        interest: defaultInterest(),
      })),
    );
  }
  // Preserve manual row edits when the cadence changes. Only the dates reset.
  function changePeriod<T extends string>(value: Signal<T>, next: string) {
    if (value === start) customStart = true;
    value.set(next as T);
    if (!installment && !customStart)
      start.set(schedule.advanceDateByPayPeriod(source.date, cadence(), 1));
    if (isValidIsoDate(start()))
      rows.update((items) => items.map((row, i) => ({ ...row, date: occurrence(i) })));
  }
  function updateRow(index: number, patch: Partial<schedule.InstallmentRowDraft>) {
    rows.update((items) => items.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  const format = (value: ExactDecimal) => schedule.formatFixedExact(value, precision);
  const totals = computed(() => {
    if (!installment || !rows().length) return null;
    try {
      return { values: scheduleTotals(rows(), magnitude) };
    } catch (e) {
      return { message: ledger.errMsg(e) };
    }
  });
  function fitFirst() {
    const current = totals()?.values;
    if (!current) return;
    const first = parseExactDecimal(rows()[0].principal);
    if (!first) return;
    const value = addExact(first, current.diff);
    if (isNegativeExact(value) || isZeroExact(value)) return;
    updateRow(0, { principal: format(value) });
  }
  function save() {
    if (rows().length < min) throw Error(t('Enter a whole number from {0} to 120.', min));
    if (
      preset() === 'custom' &&
      (!/^\d+$/.test(step()) || !Number.isSafeInteger(Number(step())) || Number(step()) < 1)
    ) {
      throw Error(t('Periods must be a positive integer.'));
    }
    if (!isValidIsoDate(start())) throw Error(t('Please enter a valid YYYY-MM-DD date.'));
    const invalid = rows().findIndex((row) => !isValidIsoDate(row.date));
    if (invalid >= 0) {
      page.set(Math.floor(invalid / pageSize));
      throw Error(t('#{0}: invalid date ({1}).', invalid + 1, rows()[invalid].date));
    }
    const common = {
      sourceTx: source,
      businessPostingIndex: postingIndex,
      project: project().trim() || null,
      tags: parseCsvTags(tags()),
      rows: rows(),
    };
    const plan = installment
      ? schedule.buildInstallmentBatch({
          ...common,
          counterpartyAccount: counterparty(),
          interestAccount: interestAccount(),
        })
      : schedule.buildRepeatBatch({ ...common, status: status() });
    const success = installment
      ? t('Created {0} installments', rows().length)
      : t('Repeated {0} {1}', rows().length, entryLabel());
    return ledger.saveTransactionsBatch(plan.batch, success, props.modal.source);
  }

  return (
    <Modal
      title={t(installment ? 'Installment Plan' : 'Repeat Transaction')}
      width={780}
      onClose={form.close}
      footer={
        <FormActions
          {...form}
          action={rows().length ? t('Create {0} {1}', rows().length, entryLabel()) : t('Create')}
        />
      }
    >
      <View class="gap-1 rounded-[3px] bg-subtle p-3" testID={kind + '-modal'}>
        <Row class="flex-wrap justify-between gap-2">
          <Body class="min-w-0 flex-1 font-semibold">{source.memo || target.account}</Body>
          <Amount posting={target} />
        </Row>
        <Caption>
          {source.date} · {target.account} · {formatPostingLinkLabel(link)}
        </Caption>
      </View>

      <View class={narrow() ? 'gap-3' : 'flex-row items-end gap-3'}>
        <View class={narrow() ? 'flex-row items-end gap-3' : 'flex-1 flex-row items-end gap-3'}>
          <Field
            class="w-24"
            {...field('count', installment ? 'Periods' : 'Count *')}
            accessibilityLabel={t(installment ? 'Periods' : 'Repeat count')}
            value={count()}
            onChange={buildRows}
            autoFocus
            placeholder={min + '–120'}
          />
          <Choice
            {...field('pay-period', 'Pay Period')}
            accessibilityLabel={t('Pay period')}
            value={preset()}
            items={schedule.PAY_PERIOD_OPTIONS.map((p) => ({ value: p.value, title: t(p.label) }))}
            onChange={(v) => changePeriod(preset, v)}
          />
        </View>
        <View class={narrow() ? 'flex-row items-end gap-3' : 'flex-1 flex-row items-end gap-3'}>
          <DayInput
            {...field('start', installment ? 'First installment date' : 'First repeated date')}
            value={start()}
            onChange={(v) => changePeriod(start, v)}
          />
          <Choice
            when={!installment}
            {...field('status', 'Status')}
            value={status()}
            items={selectItems({ cleared: 'Cleared', pending: 'Pending' })}
            onChange={(v) => status.set(v === 'pending' ? 'pending' : 'cleared')}
          />
        </View>
      </View>
      <Block when={preset() === 'custom'} class="flex-row items-end gap-3">
        <Field
          class="flex-1"
          value={step()}
          {...field('custom-every', 'Every N')}
          onChange={(v) => changePeriod(step, v)}
        />
        <Choice
          value={unit()}
          {...field('custom-unit', 'Custom period unit')}
          items={selectItems({ days: 'days', weeks: 'weeks', months: 'months' })}
          onChange={(v) => changePeriod(unit, v)}
        />
      </Block>

      <Field
        value={template()}
        {...field('template', 'Memo template ({i}/{n})')}
        onChange={(value) => {
          template.set(value);
          rows.update((items) => items.map((row, index) => ({ ...row, memo: memo(index) })));
        }}
      />
      <View class="flex-row gap-3">
        <Suggest
          items={catalog().projects}
          model={project}
          {...field('project', 'Project')}
          placeholder={t('Optional')}
        />
        <Suggest
          items={catalog().tags}
          model={tags}
          tags
          {...field('tags', 'Tags')}
          placeholder={narrow() ? t('Optional') : t('#tags (comma sep)')}
        />
      </View>
      <If when={installment}>
        <Suggest
          items={catalog().accounts}
          class="self-stretch"
          {...field('counterparty', 'Counterparty *')}
          accessibilityLabel={t('Counterparty account')}
          model={counterparty}
          placeholder={t('Account...')}
        />
        <View class="flex-row items-end gap-3">
          <Field
            class="w-32"
            value={defaultInterest()}
            {...field('interest', 'Interest / period')}
            placeholder="0.00"
            onChange={(value) => {
              defaultInterest.set(value);
              rows.update((items) => items.map((item) => ({ ...item, interest: value })));
            }}
          />
          <Suggest
            items={catalog().expenseAccounts}
            model={interestAccount}
            {...field('interest-account', 'Interest account')}
            placeholder={t('Optional')}
          />
        </View>
      </If>

      <If when={rows().length}>
        <Section title={t('Schedule')}>
          <Choice
            when={pages().length > 1}
            class="w-28"
            testID={kind + '-pages'}
            accessibilityLabel={t('Schedule')}
            value={String(page())}
            items={pages()}
            onChange={(value) => page.set(Number(value))}
          />
          <ToolButton
            label={t('Reset')}
            tone="ghost"
            disabled={disabled()}
            onPress={() => buildRows(count())}
          />
        </Section>
        <Block when={installment} class="gap-1 rounded-[3px] bg-subtle p-3">
          <If when={totals()?.values}>
            {(values) => (
              <>
                <Figure>
                  {t('Principal')} {format(values().principal)} · {t('Interest')}{' '}
                  {format(values().interest)}
                </Figure>
                <Figure class="font-semibold">
                  {t('Total')} {format(values().total)} {target.currency}
                </Figure>
                <Row when={!isZeroExact(values().diff)} class="flex-wrap justify-between gap-2">
                  <Warning>
                    Δ {format(values().diff)} {target.currency}
                  </Warning>
                  <ToolButton label={t('Fit #1')} onPress={fitFirst} disabled={disabled()} />
                </Row>
              </>
            )}
          </If>
          <Problem when={totals()?.message}>{totals()?.message}</Problem>
        </Block>
        <Each of={visibleRows()} key="index">
          {(row, localIndex) => {
            const index = () => offset() + localIndex();
            function cell(key: keyof schedule.InstallmentRowDraft) {
              const label = fieldNames[key];
              const id = key === 'date' || key === 'memo' ? kind + '-' + key : key;
              return {
                get testID() {
                  return id + '-' + index();
                },
                get label() {
                  return key === 'date' ? '#' + (index() + 1) + '   ' + t(label) : t(label);
                },
                get accessibilityLabel() {
                  return t(`${label} period {0}` as const, index() + 1);
                },
                get value() {
                  return row()[key];
                },
                get disabled() {
                  return disabled();
                },
                onChange: (text: string) => updateRow(index(), { [key]: text }),
              };
            }
            return (
              <View
                class={
                  narrow()
                    ? 'gap-2 border-t border-line pt-3'
                    : 'flex-row items-end gap-2 border-t border-line pt-3'
                }
              >
                <View
                  class={narrow() ? 'flex-row items-end gap-2' : 'flex-1 flex-row items-end gap-2'}
                >
                  <DayInput class="w-36" {...cell('date')} />
                  <Field class="flex-1" {...cell('memo')} />
                </View>
                <Block
                  when={installment}
                  class={narrow() ? 'flex-row gap-2' : 'w-64 flex-row gap-2'}
                >
                  <Field class="flex-1" {...cell('principal')} />
                  <Field class="flex-1" placeholder="0.00" {...cell('interest')} />
                </Block>
              </View>
            );
          }}
        </Each>
      </If>
    </Modal>
  );
}
