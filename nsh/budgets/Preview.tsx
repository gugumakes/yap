import { computed, Text, View } from 'nsh';
import type { BudgetPreview } from '../api/types';
import { isNegativeWire } from '../lib/decimal';
import { ledger, t } from '../store';
import { Button, Modal } from '../ui';
import { money } from './controls';

export function Changes(props: { preview: BudgetPreview }) {
  const changes = computed(() => {
    const { before, after } = props.preview;
    const rows: { label: string; currency: string; from: string | null; to: string | null }[] = [];
    for (const pool of after.pools) {
      const prev = before.pools.find((p) => p.currency === pool.currency)?.readyToAssign ?? '0';
      if (prev !== pool.readyToAssign) {
        rows.push({
          label: t('Ready to Assign'),
          currency: pool.currency,
          from: prev,
          to: pool.readyToAssign,
        });
      }
    }
    for (const env of after.envelopes) {
      const previous = before.envelopes.find((e) => e.id === env.id);
      if (previous && previous.available !== env.available) {
        rows.push({
          label: t('{0} · Available', env.name),
          currency: env.currency,
          from: previous.available,
          to: env.available,
        });
      }
    }
    return rows;
  });
  return (
    <View testID="budget-preview" class="gap-1 rounded-[1.5px] bg-subtle px-2.5 py-2">
      <Text class="text-xs font-semibold text-muted">
        {t('Balances on {0}', props.preview.asOfDate)}
      </Text>
      <If when={!changes().length}>
        <Text class="text-sm text-ink">{t('No change in available balances on this date.')}</Text>
      </If>
      <Each of={changes()}>
        {(row) => (
          <View class="flex-row flex-wrap justify-between gap-1">
            <Text class="text-sm text-ink">{row().label}</Text>
            <Text
              class="ml-auto text-right text-[13px] font-semibold tabular-nums"
              classList={{
                'text-negative': isNegativeWire(row().to ?? '0'),
                'text-ink': !isNegativeWire(row().to ?? '0'),
              }}
            >
              {money(row().from, row().currency)} → {money(row().to, row().currency)}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

export function BudgetImpact() {
  const cancel = () => ledger.finishBudgetImpact(false);
  return (
    <If when={ledger.budgetImpact}>
      {(preview) => (
        <Modal
          title={t('Review budget changes')}
          onClose={cancel}
          footer={
            <>
              <Button testID="budget-impact-cancel" label={t('Cancel')} onPress={cancel} />
              <Button
                testID="budget-impact-save"
                tone="primary"
                label={t('Save changes')}
                onPress={() => ledger.finishBudgetImpact(true)}
              />
            </>
          }
        >
          <Text class="text-sm text-ink">
            {t(
              'Saving will suspend confirmed payments for {0}. Review them under Budgets → Payments.',
              preview()
                .affected.map((id) => '#' + id)
                .join(', '),
            )}
          </Text>
          <Changes preview={preview()} />
        </Modal>
      )}
    </If>
  );
}
