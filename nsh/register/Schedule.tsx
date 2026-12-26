import { computed, signal, Text, View, windowSize } from 'nsh';
import type { TxStatus } from '../../src/api/types';
import type { ActiveModal } from '../../src/state/ledger.svelte';
import { buildCatalogFuzzyItems } from '../../src/features/entry-form/catalogItems';
import {
  advanceDateByPayPeriod,
  buildInstallmentBatch,
  buildRepeatBatch,
  formatFixedExact,
  getBusinessPostings,
  matchUnbilledCounterparty,
  PAY_PERIOD_OPTIONS,
  resolvePostingActionLink,
  splitPrincipalExact,
  type InstallmentRowDraft,
  type PayPeriodConfig,
  type PayPeriodPreset,
  type PayPeriodUnit,
} from '../../src/features/entry-form/postingActions';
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
import { ledger, t } from '../store';
import { Button, Field, Modal, Section } from '../ui';
import { Amount } from './Entry';
import {
  bindSubmit,
  blocked,
  Choice,
  DayInput,
  FormActions,
  saveWithFeedback,
  Suggest,
} from '../controls';

type Plan = Extract<ActiveModal, { kind: 'installment' | 'repeat' }>;
const narrow = () => windowSize().width < 700;

function scheduleTotals(rows: InstallmentRowDraft[], target: ExactDecimal) {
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
  const target = getBusinessPostings(source)[postingIndex];
  const magnitude = absExact(parsePostingAmount(target.amount)?.sum ?? ZERO_DECIMAL);
  const precision = defaultDisplayDecimals(target.currency);
  const link = resolvePostingActionLink(source, postingIndex, installment ? 'inst' : 'rep');
  const catalog = computed(() => buildCatalogFuzzyItems(ledger.catalog));

  const preset = signal<PayPeriodPreset>('monthly');
  const step = signal('2');
  const unit = signal<PayPeriodUnit>('weeks');
  const cadence = (): PayPeriodConfig => ({
    preset: preset(),
    customEvery: Number(step()),
    customUnit: unit(),
  });
  const start = signal(
    installment ? source.date : advanceDateByPayPeriod(source.date, cadence(), 1),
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
    matchUnbilledCounterparty(target.account, ledger.catalog.accounts) ?? '',
  );
  const defaultInterest = signal('');
  const interestAccount = signal('');
  const rows = signal<InstallmentRowDraft[]>([]);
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
  const saving = signal(false);
  const error = signal('');
  const disabled = () => ledger.isMutationsLocked || saving();
  const min = installment ? 2 : 1;

  function occurrence(index: number) {
    return isValidIsoDate(start()) ? advanceDateByPayPeriod(start(), cadence(), index) : start();
  }
  function memo(index: number) {
    return (template() || (installment ? t('Installment ({i}/{n})') : ''))
      .replaceAll('{i}', String(index + 1))
      .replaceAll('{n}', String(Number(count())));
  }
  function buildRows(text: string) {
    count.set(text);
    page.set(0);
    error.set('');
    const n = Number(text);
    if (!/^\d+$/.test(text) || n < min || n > 120) {
      rows.set([]);
      return;
    }
    const shares = installment ? splitPrincipalExact(magnitude, n, target.currency) : [];
    rows.set(
      Array.from({ length: n }, (_, index) => ({
        date: occurrence(index),
        memo: memo(index),
        principal: installment ? formatFixedExact(shares[index], precision) : '',
        interest: defaultInterest(),
      })),
    );
  }
  function updateDates() {
    if (!installment && !customStart) start.set(advanceDateByPayPeriod(source.date, cadence(), 1));
    if (isValidIsoDate(start()))
      rows.update((items) => items.map((row, i) => ({ ...row, date: occurrence(i) })));
  }
  function updateRow(index: number, patch: Partial<InstallmentRowDraft>) {
    rows.update((items) => items.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  const totals = computed(() => {
    if (!installment || !rows().length) return null;
    try {
      return { ok: true as const, ...scheduleTotals(rows(), magnitude) };
    } catch (e) {
      return { ok: false as const, message: e instanceof Error ? e.message : String(e) };
    }
  });
  function fitFirst() {
    const current = totals();
    if (!current?.ok) return;
    const first = parseExactDecimal(rows()[0].principal);
    if (!first) return;
    const value = addExact(first, current.diff);
    if (isNegativeExact(value) || isZeroExact(value)) return;
    updateRow(0, { principal: formatFixedExact(value, precision) });
  }
  function close() {
    if (!saving() && !blocked()) ledger.closeModal(seq);
  }
  async function submit() {
    if (disabled() || ledger.busy || blocked()) return;
    error.set('');
    if (rows().length < min) return error.set(t('Enter a whole number from {0} to 120.', min));
    if (
      preset() === 'custom' &&
      (!/^\d+$/.test(step()) || !Number.isSafeInteger(Number(step())) || Number(step()) < 1)
    ) {
      return error.set(t('Periods must be a positive integer.'));
    }
    if (!isValidIsoDate(start())) return error.set(t('Please enter a valid YYYY-MM-DD date.'));
    const invalid = rows().findIndex((row) => !isValidIsoDate(row.date));
    if (invalid >= 0) {
      page.set(Math.floor(invalid / pageSize));
      return error.set(t('#{0}: invalid date ({1}).', invalid + 1, rows()[invalid].date));
    }
    saving.set(true);
    try {
      const common = {
        sourceTx: source,
        businessPostingIndex: postingIndex,
        project: project().trim() || null,
        tags: parseCsvTags(tags()),
        rows: rows(),
      };
      const plan = installment
        ? buildInstallmentBatch({
            ...common,
            counterpartyAccount: counterparty(),
            interestAccount: interestAccount(),
          })
        : buildRepeatBatch({ ...common, status: status() });
      const success = installment
        ? t('Created {0} installments', rows().length)
        : t('Repeated {0} {1}', rows().length, t(rows().length === 1 ? 'Entry' : 'Entries'));
      if (
        await saveWithFeedback(() => ledger.saveTransactionsBatch(plan.batch, success), error.set)
      )
        ledger.closeModal(seq);
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      saving.set(false);
    }
  }
  bindSubmit(submit);

  return (
    <Modal
      title={t(installment ? 'Installment Plan' : 'Repeat Transaction')}
      width={780}
      onClose={close}
      footer={
        <FormActions
          error={error()}
          submitting={saving()}
          submit={submit}
          close={close}
          action={
            rows().length
              ? t('Create {0} {1}', rows().length, t(rows().length === 1 ? 'Entry' : 'Entries'))
              : t('Create')
          }
        />
      }
    >
      <View class="gap-1 rounded-[3px] bg-subtle p-3" testID={kind + '-modal'}>
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-sm font-semibold text-ink">
            {source.memo || target.account}
          </Text>
          <Amount posting={target} />
        </View>
        <Text class="text-xs text-muted">
          {source.date} · {target.account} · {formatPostingLinkLabel(link)}
        </Text>
      </View>

      <View class={narrow() ? 'gap-3' : 'flex-row items-end gap-3'}>
        <View class={narrow() ? 'flex-row items-end gap-3' : 'flex-1 flex-row items-end gap-3'}>
          <Field
            class="w-24"
            label={t(installment ? 'Periods' : 'Count *')}
            accessibilityLabel={t(installment ? 'Periods' : 'Repeat count')}
            value={count()}
            onChange={buildRows}
            autoFocus
            disabled={disabled()}
            testID={kind + '-count'}
            placeholder={min + '–120'}
          />
          <Choice
            label={t('Pay Period')}
            accessibilityLabel={t('Pay period')}
            value={preset()}
            items={PAY_PERIOD_OPTIONS.map((p) => ({ value: p.value, title: t(p.label) }))}
            testID={kind + '-pay-period'}
            disabled={disabled()}
            onChange={(v) => {
              preset.set(v as PayPeriodPreset);
              updateDates();
            }}
          />
        </View>
        <View class={narrow() ? 'flex-row items-end gap-3' : 'flex-1 flex-row items-end gap-3'}>
          <DayInput
            label={t(installment ? 'First installment date' : 'First repeated date')}
            accessibilityLabel={t(installment ? 'First installment date' : 'First repeated date')}
            testID={kind + '-start'}
            value={start()}
            disabled={disabled()}
            onChange={(value) => {
              customStart = true;
              start.set(value);
              updateDates();
            }}
          />
          <If when={!installment}>
            <Choice
              label={t('Status')}
              accessibilityLabel={t('Status')}
              testID="repeat-status"
              value={status()}
              items={[
                { value: 'cleared', title: t('Cleared') },
                { value: 'pending', title: t('Pending') },
              ]}
              disabled={disabled()}
              onChange={(v) => status.set(v === 'pending' ? 'pending' : 'cleared')}
            />
          </If>
        </View>
      </View>
      <If when={preset() === 'custom'}>
        <View class="flex-row items-end gap-3">
          <Field
            class="flex-1"
            value={step()}
            label={t('Every N')}
            testID={kind + '-custom-every'}
            disabled={disabled()}
            onChange={(v) => {
              step.set(v);
              updateDates();
            }}
          />
          <Choice
            value={unit()}
            label={t('Custom period unit')}
            accessibilityLabel={t('Custom period unit')}
            testID={kind + '-custom-unit'}
            items={(['days', 'weeks', 'months'] as const).map((value) => ({
              value,
              title: t(value),
            }))}
            disabled={disabled()}
            onChange={(v) => {
              unit.set(v as PayPeriodUnit);
              updateDates();
            }}
          />
        </View>
      </If>

      <Field
        value={template()}
        label={t('Memo template ({i}/{n})')}
        testID={kind + '-template'}
        disabled={disabled()}
        onChange={(value) => {
          template.set(value);
          rows.update((items) => items.map((row, index) => ({ ...row, memo: memo(index) })));
        }}
      />
      <View class="flex-row gap-3">
        <Suggest
          items={catalog().projects}
          value={project()}
          label={t('Project')}
          accessibilityLabel={t('Project')}
          placeholder={t('Optional')}
          testID={kind + '-project'}
          disabled={disabled()}
          onChange={project.set}
        />
        <Suggest
          items={catalog().tags}
          value={tags()}
          tags
          label={t('Tags')}
          accessibilityLabel={t('Tags')}
          placeholder={narrow() ? t('Optional') : t('#tags (comma sep)')}
          testID={kind + '-tags'}
          disabled={disabled()}
          onChange={tags.set}
        />
      </View>
      <If when={installment}>
        <Suggest
          items={catalog().accounts}
          class="self-stretch"
          label={t('Counterparty *')}
          accessibilityLabel={t('Counterparty account')}
          value={counterparty()}
          placeholder={t('Account...')}
          testID="installment-counterparty"
          disabled={disabled()}
          onChange={counterparty.set}
        />
        <View class="flex-row items-end gap-3">
          <Field
            class="w-32"
            value={defaultInterest()}
            label={t('Interest / period')}
            placeholder="0.00"
            testID="installment-interest"
            disabled={disabled()}
            onChange={(value) => {
              defaultInterest.set(value);
              rows.update((items) => items.map((item) => ({ ...item, interest: value })));
            }}
          />
          <Suggest
            items={catalog().expenseAccounts}
            value={interestAccount()}
            label={t('Interest account')}
            accessibilityLabel={t('Interest account')}
            placeholder={t('Optional')}
            testID="installment-interest-account"
            disabled={disabled()}
            onChange={interestAccount.set}
          />
        </View>
      </If>

      <If when={rows().length}>
        <Section title={t('Schedule')}>
          <If when={pages().length > 1}>
            <Choice
              class="w-28"
              testID={kind + '-pages'}
              accessibilityLabel={t('Schedule')}
              value={String(page())}
              items={pages()}
              onChange={(value) => page.set(Number(value))}
            />
          </If>
          <Button
            label={t('Reset')}
            tone="ghost"
            small
            disabled={disabled()}
            onPress={() => buildRows(count())}
          />
        </Section>
        <If when={totals()}>
          {(summary) => {
            const current = () => {
              const value = summary();
              return value.ok ? value : null;
            };
            return (
              <View class="gap-1 rounded-[3px] bg-subtle p-3">
                <If when={current()}>
                  {(values) => (
                    <>
                      <Text class="text-sm tabular-nums text-ink">
                        {t('Principal')} {formatFixedExact(values().principal, precision)} ·{' '}
                        {t('Interest')} {formatFixedExact(values().interest, precision)}
                      </Text>
                      <Text class="text-sm font-semibold tabular-nums text-ink">
                        {t('Total')} {formatFixedExact(values().total, precision)} {target.currency}
                      </Text>
                      <If when={!isZeroExact(values().diff)}>
                        <View class="flex-row flex-wrap items-center justify-between gap-2">
                          <Text class="text-sm text-warning">
                            Δ {formatFixedExact(values().diff, precision)} {target.currency}
                          </Text>
                          <Button
                            small
                            label={t('Fit #1')}
                            onPress={fitFirst}
                            disabled={disabled()}
                          />
                        </View>
                      </If>
                    </>
                  )}
                </If>
                <If when={!summary().ok}>
                  <Text class="text-sm text-negative">{summary().message}</Text>
                </If>
              </View>
            );
          }}
        </If>
        <Each of={visibleRows()} key="index">
          {(row, localIndex) => {
            const index = () => offset() + localIndex();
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
                  <DayInput
                    class="w-36"
                    label={'#' + (index() + 1) + '   ' + t('Date')}
                    accessibilityLabel={t('Date period {0}', index() + 1)}
                    value={row().date}
                    testID={kind + '-date-' + index()}
                    disabled={disabled()}
                    onChange={(date) => updateRow(index(), { date })}
                  />
                  <Field
                    class="flex-1"
                    label={t('Memo')}
                    accessibilityLabel={t('Memo period {0}', index() + 1)}
                    testID={kind + '-memo-' + index()}
                    value={row().memo}
                    disabled={disabled()}
                    onChange={(memo) => updateRow(index(), { memo })}
                  />
                </View>
                <If when={installment}>
                  <View class={narrow() ? 'flex-row gap-2' : 'w-64 flex-row gap-2'}>
                    <Field
                      class="flex-1"
                      label={t('Principal')}
                      accessibilityLabel={t('Principal period {0}', index() + 1)}
                      value={row().principal}
                      testID={'principal-' + index()}
                      disabled={disabled()}
                      onChange={(principal) => updateRow(index(), { principal })}
                    />
                    <Field
                      class="flex-1"
                      label={t('Interest')}
                      placeholder="0.00"
                      accessibilityLabel={t('Interest period {0}', index() + 1)}
                      value={row().interest}
                      testID={'interest-' + index()}
                      disabled={disabled()}
                      onChange={(interest) => updateRow(index(), { interest })}
                    />
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </If>
    </Modal>
  );
}
