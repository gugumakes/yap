import type { AutocompleteAccountItem, CurrencyAmount } from '../../api/types';
import {
  addExact,
  defaultDisplayDecimals,
  formatAmountDisplay,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isZeroExact,
  negExact,
  parsePostingAmount,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../decimal';

export interface HeroAmountDisplay {
  sign: '+' | '-' | '';
  intPart: string;
  fracPart: string;
  fracIsZero: boolean;
  exprText: string | null;
  tone: 'positive' | 'negative' | 'neutral';
  plainText: string;
}

export function addBalanceMap(
  map: Map<string, ExactDecimal>,
  currency: string,
  delta: ExactDecimal,
): void {
  const prev = map.get(currency) ?? ZERO_DECIMAL;
  map.set(currency, addExact(prev, delta));
}

export function formatCurrencyMap(
  map: ReadonlyMap<string, ExactDecimal>,
  options: {
    negateForDisplay?: boolean;
    omitZero?: boolean;
    padDisplayDecimals?: boolean;
  } = {},
): CurrencyAmount[] {
  const { negateForDisplay = false, omitZero = false, padDisplayDecimals = true } = options;
  const out: CurrencyAmount[] = [];
  for (const [currency, val] of map.entries()) {
    if (omitZero && isZeroExact(val)) continue;
    const adjusted = negateForDisplay ? negExact(val) : val;
    out.push({
      currency,
      amount: padDisplayDecimals
        ? formatExactDecimal(adjusted, Math.max(adjusted.scale, defaultDisplayDecimals(currency)))
        : formatExactDecimal(adjusted),
    });
  }
  out.sort((a, b) => a.currency.localeCompare(b.currency));
  return out;
}

export function formatCompactCurrencyList(
  list: readonly CurrencyAmount[],
  options: { showPlus?: boolean; emptyLabel?: string } = {},
): string {
  const { showPlus = false, emptyLabel = '0.00' } = options;
  if (list.length === 0) return emptyLabel;
  return list
    .map(
      (c) =>
        `${formatAmountDisplay(c.amount, {
          showPlus,
          minDecimals: defaultDisplayDecimals(c.currency),
        })} ${c.currency}`,
    )
    .join(' · ');
}

export function suggestAccountCurrency(
  accounts: readonly Pick<
    AutocompleteAccountItem,
    'name' | 'autofillCurrency' | 'allowedCurrencies'
  >[],
  accName: string,
): { currency: string; isSingleAllowed: boolean } | null {
  const def = accounts.find((a) => a.name === accName.trim());
  if (!def) return null;
  const suggested =
    def.autofillCurrency ?? (def.allowedCurrencies.length === 1 ? def.allowedCurrencies[0]! : null);
  if (!suggested) return null;
  return {
    currency: suggested,
    isSingleAllowed: def.allowedCurrencies.length === 1,
  };
}

const heroAmountCache = new Map<string, HeroAmountDisplay>();

export function clearAmountCache() {
  heroAmountCache.clear();
}

export function formatHeroAmount(raw: string, currency: string): HeroAmountDisplay {
  const cacheKey = `${raw}\0${currency}`;
  const hit = heroAmountCache.get(cacheKey);
  if (hit) return hit;

  const parsed = parsePostingAmount(raw);
  let result: HeroAmountDisplay;
  if (!parsed) {
    result = {
      sign: '',
      intPart: raw,
      fracPart: '',
      fracIsZero: false,
      exprText: null,
      tone: 'neutral',
      plainText: raw,
    };
  } else {
    const tone: HeroAmountDisplay['tone'] = isNegativeExact(parsed.sum)
      ? 'negative'
      : isPositiveExact(parsed.sum)
        ? 'positive'
        : 'neutral';

    const formatted = formatAmountDisplay(formatExactDecimal(parsed.sum), {
      showPlus: true,
      minDecimals: defaultDisplayDecimals(currency),
    });

    let sign: '+' | '-' | '' = '';
    let unsigned = formatted;
    if (formatted.startsWith('+')) {
      sign = '+';
      unsigned = formatted.slice(1);
    } else if (formatted.startsWith('-')) {
      sign = '-';
      unsigned = formatted.slice(1);
    }

    const dotIdx = unsigned.indexOf('.');
    const intPart = dotIdx >= 0 ? unsigned.slice(0, dotIdx) : unsigned;
    const fracPart = dotIdx >= 0 ? unsigned.slice(dotIdx) : '';
    const fracIsZero = fracPart.length > 1 && /^0+$/.test(fracPart.slice(1));

    result = {
      sign,
      intPart,
      fracPart,
      fracIsZero,
      exprText: parsed.terms.length > 1 ? raw : null,
      tone,
      plainText: formatted,
    };
  }

  if (heroAmountCache.size >= 4096) {
    heroAmountCache.clear();
  }
  heroAmountCache.set(cacheKey, result);
  return result;
}
