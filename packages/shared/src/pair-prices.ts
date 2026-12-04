/**
 * Where the dollar price of each pair asset comes from: the one list of priced pairs. The launch form offers only these
 * pairs, and the indexer's plain-coin routes and the web read the same list to turn figures in the pair token into
 * dollars, so the two cannot drift.
 *
 * Every source is a Chainlink price feed on Base mainnet (`latestRoundData`), except USDC, which the indexer already
 * counts at one dollar. Each feed address below was read on chain on 2026-12-05 (`description()`, `decimals()`,
 * `latestRoundData()` on https://mainnet.base.org); the description is kept next to it. A pair asset with no feed is not
 * here: a coin already launched on it keeps its figures in the pair token.
 *
 * The staleness rule is the supervisor's (`CHAINLINK_MAX_AGE_SECONDS`, treasury.ts): an answer that is not positive,
 * older than `maxAgeSec`, or answered in an older round is no price at all. `maxAgeSec` follows each feed's heartbeat:
 * one hour for the 20-minute feeds (ETH, cbBTC), the 24-hour heartbeat plus one hour for the other crypto feeds, and
 * four days for the stock feeds, which do not update while the US market is closed (a weekend and a holiday Monday).
 */
import type { Address } from 'viem';

export type PairPriceSource =
  | { kind: 'chainlink'; feed: Address; description: string; decimals: number; maxAgeSec: number }
  | { kind: 'fixed'; usd: number; description: string };

const HOUR = 3600;
const FAST = HOUR;
const DAILY = 24 * HOUR + HOUR;
const STOCK = 4 * 24 * HOUR;

const feed = (address: Address, description: string, decimals: number, maxAgeSec: number): PairPriceSource => ({ kind: 'chainlink', feed: address, description, decimals, maxAgeSec });

/** The Chainlink ETH/USD feed the indexer and the supervisor already read (apps/indexer/src/lib/env.ts). */
export const ETH_USD_FEED: Address = '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70';

/**
 * Priced pairs by pair address (checksummed, as in `@bootr/shared/launch-pairs`). The Coinbase wrapped assets with no
 * feed of their own (cbLTC, cbADA, cbZEC, cbHYPE) are priced by their underlying asset's feed: Coinbase holds each one
 * to one. For the stock tokens the feeds are Chainlink's Coinbase tokenized-stock prices.
 */
export const PAIR_PRICE_SOURCES: Readonly<Record<Address, PairPriceSource>> = {
  // ETH and USDC
  '0x0000000000000000000000000000000000000000': feed(ETH_USD_FEED, 'ETH / USD', 8, FAST),
  '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913': { kind: 'fixed', usd: 1, description: 'USDC at one dollar' },
  // Crypto tokens
  '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf': feed('0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D', 'cbBTC / USD', 8, FAST),
  '0xcbD06E5A2B0C65597161de254AA074E489dEb510': feed('0x95051De9Db5Cac61682f64505006f2991dEaB3c2', 'CBDOGE / USD', 8, DAILY),
  '0xcb585250f852C6c6bf90434AB21A00f02833a4af': feed('0xEEe1a9D5A0C36d99972C057Cb959267e88Ab9160', 'CBXRP / USD', 8, DAILY),
  '0xcb17C9Db87B595717C857a08468793f5bAb6445F': feed('0xa03A14F790eb8F5Ff73227278a3bb6eDE57Dc8c9', 'LTC / USD', 8, DAILY),
  '0xcbADA732173e39521CDBE8bf59a6Dc85A9fc7b8c': feed('0x5299a0e1e79BaebA0EAB96C10727DF35489aAA38', 'ADA / USD', 8, DAILY),
  '0xB2000000000000000000008501b13360000cb2EC': feed('0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0', 'ZEC / USD', 18, DAILY),
  '0xB200000000000000000000451d033a5000cb479e': feed('0xEdB56c5DE751eD3182DDa337f7d9ab33cf091DcA', 'HYPE / USD', 8, DAILY),
  '0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf': feed('0xaABc55Ca55D70B034e4daA2551A224239890282F', 'VVV / USD', 18, DAILY),
  '0x940181a94A35A4569E4529A3CDfB74e38FD98631': feed('0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0', 'AERO / USD', 8, DAILY),
  '0xBAa5CC21fd487B8Fcc2F632f3F4E8D37262a0842': feed('0xe95e258bb6615d47515Fc849f8542dA651f12bF6', 'MORPHO / USD', 8, DAILY),
  // Stock tokens
  '0xb200000000000000000000C2e324d24d7eEcd1fb': feed('0x787f13dEa48Db0897CbCDD985de77809D837F988', 'Coinbase AAPL', 8, STOCK),
  '0xB2000000000000000000000d8Ce462E99ee7A47B': feed('0xCF5fc199F6Fd382c06268Eb68205C134E533baF1', 'Coinbase AMD / USD', 8, STOCK),
  '0xb200000000000000000000d9192b6B456483C2E8': feed('0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295', 'Coinbase AMZN', 8, STOCK),
  '0xb20000000000000000000016e38FD364d271Ba28': feed('0xeEDc7412E991a3F2BD693eb2aC7fB0F27d4660dA', 'Coinbase ANT / USD', 8, STOCK),
  '0xb200000000000000000000c85a31389D71F3ecfb': feed('0x408e44f504A7371a345F03a73dDC96A4b48e8aa7', 'Coinbase COIN', 8, STOCK),
  '0xB20000000000000000000019f6E7C675b73C2e4D': feed('0x0231cF2635D1E17bB5c2462cc7504Ba1fBd61f33', 'Coinbase CRCL', 8, STOCK),
  '0xb2000000000000000000002D0BA3164cc74f58B7': feed('0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2', 'Coinbase GOOGL', 8, STOCK),
  '0xB2000000000000000000004AFF16039bA04bdFBc': feed('0xAB657C39bac0D5886250D70849e2E3E008F2EECB', 'Coinbase INTC', 8, STOCK),
  '0xb2000000000000000000008bC8786B856E61707C': feed('0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D', 'Coinbase META', 8, STOCK),
  '0xB200000000000000000000Ab99cFa739E253872B': feed('0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c', 'Coinbase MSFT', 8, STOCK),
  '0xb2000000000000000000004884b426556b92883d': feed('0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a', 'Coinbase MSTR', 8, STOCK),
  '0xb20000000000000000000058B8c947e44011dFE6': feed('0x47B87f45bD4b579c39384BfDEc9B22aF43946E23', 'Coinbase NFLX / USD', 8, STOCK),
  '0xB20000000000000000000082Cd2C7801305808Df': feed('0x5DC18AD2c67B136f56B17352fFEC2B7685691269', 'Coinbase NOW / USD', 8, STOCK),
  '0xb20000000000000000000078ee7ce2fE4908108C': feed('0x04689a41629776563E6822F76f2e57D148d28513', 'Coinbase NVDA', 8, STOCK),
  '0xb200000000000000000000347AFbA223D7B6b63C': feed('0xA38eE6B67F266FdAcAcf7555226C792c75104687', 'Coinbase ORCL / USD', 8, STOCK),
  '0xb2000000000000000000007d16372840dF4dAbbe': feed('0xe4A7ae370fbaed5B05F9bA1af56D2B5E10c8A0a5', 'Coinbase PLTR / USD', 8, STOCK),
  '0xb200000000000000000000397293Cb8cda9a10c5': feed('0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA', 'Coinbase SNDK', 8, STOCK),
  '0xb2000000000000000000007b9fcbd005511aCBd5': feed('0x6A634B235903C4ad6376892180d6fF8612e3Fa68', 'Coinbase SPCX', 8, STOCK),
  '0xb2000000000000000000001e800a7f5189430cD0': feed('0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4', 'Coinbase TSLA', 8, STOCK),
};

const BY_LOWER = new Map(Object.entries(PAIR_PRICE_SOURCES).map(([a, s]) => [a.toLowerCase(), s] as const));

/** The price source of a pair asset (any case), or null when it has none. */
export function pairPriceSource(address: string | null | undefined): PairPriceSource | null {
  return address ? (BY_LOWER.get(address.toLowerCase()) ?? null) : null;
}

/** Whether a pair asset has a dollar price on Bootr: the test of what the launch form offers. */
export const isPricedPair = (address: string | null | undefined): boolean => pairPriceSource(address) !== null;

/** Every priced pair address, lowercase. */
export const PRICED_PAIR_ADDRESSES: readonly string[] = [...BY_LOWER.keys()];

/** One Chainlink round as `latestRoundData` answers it. */
export type FeedRound = readonly [roundId: bigint, answer: bigint, startedAt: bigint, updatedAt: bigint, answeredInRound: bigint];

/**
 * The dollar price in a round, or null when the round is not a price: not positive, never updated, older than the
 * source's `maxAgeSec` at `nowSec`, or answered in an older round.
 */
export function usdFromRound(source: Extract<PairPriceSource, { kind: 'chainlink' }>, round: FeedRound, nowSec: number): number | null {
  const [roundId, answer, , updatedAt, answeredInRound] = round;
  if (answer <= 0n || updatedAt === 0n || answeredInRound < roundId) return null;
  if (Number(updatedAt) + source.maxAgeSec < nowSec) return null;
  const price = Number(answer) / 10 ** source.decimals;
  return Number.isFinite(price) && price > 0 ? price : null;
}
