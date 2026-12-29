import type { LedgerApi } from '../api/nativeClient';
import type { PostingInput } from '../api/types';
import { t } from '../i18n';

// An older preflight may finish after a newer draft, submission, or modal dismissal.
export async function preflightExchange(
  api: Pick<LedgerApi, 'autoBalancePostings'>,
  postings: PostingInput[],
  current: () => boolean,
) {
  try {
    const result = await api.autoBalancePostings({
      exchangePreflight: postings.map((p) => ({ ...p, autoTrading: false })),
    });
    if (!current()) return null;
    if (result.kind !== 'exchange-preview')
      throw Error(result.kind === 'error' ? result.message : t('Exchange needs +/- currencies'));
    return result.postings;
  } catch (error) {
    if (current()) throw error;
    return null;
  }
}
