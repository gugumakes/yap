import { resource } from 'nsh';
import { ledger } from './store';

// The dashboard drawer and rates dialog both follow the visible snapshot.
export function fxHistory(props: { currency: string; asOfDate?: string }) {
  return resource(
    () => ({
      currency: props.currency,
      asOfDate: props.asOfDate ?? ledger.effectiveAsOfDate,
      version: ledger.summary?.snapshotVersion,
    }),
    async ({ currency, asOfDate, version }) => {
      const req = { currency, asOfDate, rangeMonths: 12 };
      const res = await ledger.api.readFxHistoryVersioned?.(req);
      if (!res) return ledger.api.getFxHistory(req);
      if (res.snapshotVersion !== version) throw Error('STALE_SNAPSHOT Refresh FX history');
      return res.data;
    },
  );
}
