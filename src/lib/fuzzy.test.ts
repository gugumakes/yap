import { expect, test } from 'bun:test';
import { rankFuzzyItems } from './fuzzy';

function tags(sharedUsage: number) {
  return [
    { value: 'daily', label: '#daily', usageCount: 1 },
    { value: 'shared/family', label: '#shared/family', usageCount: sharedUsage },
    { value: 'materials', label: '#materials', usageCount: 20 },
  ];
}

test('an ambiguous subsequence can change its top result when usage changes', () => {
  for (const query of ['dLy', '#dLy']) {
    const matches = (count: number) =>
      rankFuzzyItems(tags(count), query).map(({ item }) => item.value);
    expect(matches(1)).toEqual(['daily', 'shared/family']);
    expect(matches(20)).toEqual(['shared/family', 'daily']);
  }
});

test('a unique subsequence stays selectable even with frequent unrelated tags', () => {
  for (const count of [1, 20, 2000]) {
    const matches = rankFuzzyItems(tags(count), 'mTrLs');
    expect(matches.map(({ item }) => item.value)).toEqual(['materials']);
  }
});
