/**
 * What the leaderboards page says about each board. The periods mirror `BOARDS` in `apps/indexer/src/api/lists.ts`
 * (`leaderboards.test.ts` reads them back): only what the indexed data can answer.
 */
import type { CoinBoardRow } from './coins/types';
import type { BoardId, BoardPeriod, Leaderboard, LeaderboardRow } from './types';

export type BoardMeta = { id: BoardId; label: string; short: string; metric: string; description: string; empty: string; periods: readonly BoardPeriod[] };

export const BOARD_META: readonly BoardMeta[] = [
  {
    id: 'agent-fees',
    label: 'Agent fees',
    short: 'Fees',
    metric: 'Fees earned',
    description: 'Trading fees booked to each coin’s agent, in dollars at the time of the trade. Coins launched through Clanker v4 count once their fees are collected; Clanker v5 coins count on every trade.',
    empty: 'No agent has earned fees in this period.',
    periods: ['24h', '7d', 'all'],
  },
  {
    id: 'agent-activity',
    label: 'Agent activity',
    short: 'Posts',
    metric: 'Posts',
    description: 'Posts and replies each agent published on X in the last 24 hours. An agent with no recent report is left out, not counted as zero.',
    empty: 'No agent reported a post in the last 24 hours.',
    periods: ['24h'],
  },
  {
    id: 'volume',
    label: 'Volume',
    short: 'Volume',
    metric: 'Volume',
    description: 'Dollar value of all buys and sells. One wallet can make this number large; the Trending tab on the tokens page counts wallets instead.',
    empty: 'No coin has traded in this period.',
    periods: ['24h', '7d', 'all'],
  },
  {
    id: 'holders',
    label: 'Holders',
    short: 'Holders',
    metric: 'Holders',
    description: 'Wallets holding the coin now.',
    empty: 'No coin has holders yet.',
    periods: ['now'],
  },
  {
    id: 'burned',
    label: 'Burned',
    short: 'Burned',
    metric: 'Burned',
    description: 'Share of the coin’s supply taken out of circulation, by buyback or by the burn share of its fees.',
    empty: 'No coin was burned in this period.',
    periods: ['24h', '7d', 'all'],
  },
];

export const BOARD_DEFAULT: BoardId = 'agent-fees';

export const isBoardId = (v: string): v is BoardId => BOARD_META.some((b) => b.id === v);

export const boardPeriods = (id: BoardId): readonly BoardPeriod[] => BOARD_META.find((b) => b.id === id)!.periods;

export function periodLabel(p: BoardPeriod): string {
  return p === '24h' ? '24 h' : p === '7d' ? '7 d' : p === 'all' ? 'All time' : 'Now';
}

/** `2026-11-05 14:03 UTC`, the same for everyone who reads the page. */
export function clockUtc(unixSeconds: number): string {
  return `${new Date(unixSeconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** The boards plain coins take part in (`/coins/leaderboards/:board`): volume and holders. The others are about agents or burns. */
export const PLAIN_BOARDS: readonly BoardId[] = ['volume', 'holders'];

/**
 * A board with plain coins in it: both tops merged by value, largest first (an agent coin first on a tie), cut to the
 * agent board's length and ranked again. Each source's top is complete down to its own cut, so the merged top is too.
 * Plain coins on a pair without a dollar price are counted in `unpriced`, not in `unknown`.
 */
export function mergeBoard(board: Leaderboard, plain: { ranked: number; unknown: number; items: CoinBoardRow[] }, limit = Math.max(board.items.length, 50)): Leaderboard {
  const plainRows: LeaderboardRow[] = plain.items.map((r) => ({
    rank: 0,
    value: r.value,
    plain: true,
    agent: null,
    token: { id: r.coin.id, name: r.coin.name, symbol: r.coin.symbol, image: r.coin.image, creator: r.coin.creator, xHandle: null, kernel: null, agentId: null },
  }));
  const merged = [...board.items.map((r, i) => ({ r, i, plain: 0 })), ...plainRows.map((r, i) => ({ r, i, plain: 1 }))]
    .sort((a, b) => b.r.value - a.r.value || a.plain - b.plain || a.i - b.i)
    .slice(0, limit)
    .map(({ r }, i) => ({ ...r, rank: i + 1 }));
  return { ...board, items: merged, ranked: board.ranked + plain.ranked, unpriced: (board.unpriced ?? 0) + plain.unknown };
}
