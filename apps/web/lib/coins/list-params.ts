/**
 * The plain coins list’s state as the address carries it. A file of its own with nothing behind it but the list’s types:
 * the home page reads it for the tab’s link on every visit, and must not pull the rest of `lib/coins` in with it.
 */
import { COIN_SORTS, type CoinListFilters, type CoinSort } from './types';

/** The list's state as the address carries it: `/?tab=plain&privacy=1&sort=mcap`. */
export function parseCoinListFilters(params: { get(name: string): string | null }): CoinListFilters {
  const sort = params.get('sort');
  return {
    ...(COIN_SORTS.some((s) => s.id === sort) && sort !== 'bumped' ? { sort: sort as CoinSort } : {}),
    ...(params.get('privacy') === '1' ? { privacy: true } : {}),
  };
}

export function coinListHref(filters: CoinListFilters): string {
  const q = new URLSearchParams({ tab: 'plain' });
  if (filters.privacy) q.set('privacy', '1');
  if (filters.sort && filters.sort !== 'bumped') q.set('sort', filters.sort);
  return `/?${q}`;
}
