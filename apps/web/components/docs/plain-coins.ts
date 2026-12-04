/**
 * The docs of coins without an agent: one section of "How a launch works", included only where this build offers those
 * coins (`plainCoinsOn`, i.e. `NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS` set). Like the rest of the docs, every statement
 * describes code: `BootrCoinLauncher` and `BootrLaunchBase` (packages/contracts), the indexer's coin routes
 * (apps/indexer/src/api/coin-routes.ts) and the launch form (components/coins). No number of the launcher or the
 * factory is written here: the form reads them live and so should a reader.
 */
import { PRICED_LAUNCH_PAIRS } from '@/lib/coins/pairs';
import { COIN_ADDRESS_SUFFIX } from '@/lib/coins/launch';
import type { Block } from './content';

export const PLAIN_COIN_BLOCKS: Block[] = [
  { t: 'h2', id: 'plain-coins', text: 'Coins without an agent' },
  {
    t: 'p',
    text: 'A coin can also launch on its own. `BootrCoinLauncher.launch(params, settings)` creates the coin and its Uniswap v4 pool on Bootr’s launch factory in one transaction, and only those two: the parts an agent needs (treasury, identity, fuel, X account) are not created. On the launch page choose **Without an agent**. The coin has its own page at `/coin/<address>` and is listed with the coins with an agent on the home page and in search, with a Plain coin mark, and on its own under **Plain coins**.',
  },
  {
    t: 'ul',
    items: [
      `**Address.** The coin’s address ends in \`${COIN_ADDRESS_SUFFIX}\`. The form finds a salt that gives such an address before your wallet is asked, and the launcher’s \`predictToken\` confirms it.`,
      `**Pair.** What the coin trades against: ETH, USDC, or another crypto or stock token with a dollar price on Base (${PRICED_LAUNCH_PAIRS.length} pairs). The price comes from a Chainlink feed for each pair (USDC counts as one dollar); a pair without one is not offered, and neither is a pair the launcher’s owner has blocked (\`blockedQuote\`) or the factory no longer has (\`quoteConfig\`). ETH and USDC pairs have dollar figures at each trade’s price; on the other pairs the price, market cap, volume and chart convert the paired token at its price now. A coin launched earlier on a pair without a price keeps its figures in the paired token.`,
      '**Tax.** A buy tax and a sell tax you set inside the range the launcher (`coinDefaults()`) and the factory (`taxPolicy()`) both accept. The protocol fee comes out of the tax first. Of the rest, the platform’s share is locked at the launcher’s `platformShareBps`, and you split what is left between creator funds (your own row and up to five more recipients), holder dividends and a burn. The protocol fee and the platform’s share go to Bootr.',
      '**Sniper tax.** When on, buys in the first seconds after launch pay a fee that falls to the tax (`taxPolicy().antiSnipeConfiguration`); the extra goes to the protocol fee’s recipient.',
      '**Dev buy.** Optional, inside the launch transaction. On an ETH pair it is paid in ETH. On any other pair it is paid in the paired token, after you approve the launcher for exactly that amount, or in ETH where the launcher’s owner has set a route for the pair (`devBuyRoute`). The form quotes it by simulating the launch, and you sign the least you accept (`minDevBuyOut`).',
      '**What you sign is what runs.** The settings carry the factory’s config version, the launch fee and the platform’s share as the form showed them (`expectedConfigVersion`, `maxLaunchFeeWei`, `expectedPlatformShareBps`). If one of them moved, the launch reverts and creates nothing. The form also runs the launch as a simulation before your wallet is asked, and says in words why a launch would fail.',
      '**Image and description.** They are stored in the coin itself. With editable metadata on, only the creator wallet can change them later, from the coin’s page (`updateImage`, `updateMetadata`), and can lock them for good (`lockMetadata`). Name and ticker never change.',
    ],
  },
  { t: 'h3', id: 'privacy-switch', text: 'The Privacy switch' },
  {
    t: 'p',
    text: 'Privacy is the creator’s choice and is off unless switched on. With it on, the launch also gives the coin a private version, kept by Inco, and the launcher records it (`PrivacyEnabled`). A holder can then keep a private balance of the coin and send it privately: the amounts are hidden.',
  },
  {
    t: 'ul',
    items: [
      '**What stays public.** Wallet addresses; every move of coins into or out of a private balance, with its amount; who sent a private transfer to whom; the total kept private; and every trade in the pool.',
      '**Who can see.** Inco, the service that keeps the private balances, can see them.',
      '**One way.** The creator of a coin launched without privacy can switch it on later from the coin’s page (`enablePrivacy`). Nobody can switch it off.',
      '**Dividends.** A holder earns no dividend on coins they keep private.',
    ],
  },
  { t: 'h3', id: 'private-balance', text: 'A holder’s private balance' },
  {
    t: 'p',
    text: 'On the page of a coin with privacy, a connected holder can show their private balance, keep coins private, take them out and send them privately. Private balances are an experiment.',
  },
  {
    t: 'ul',
    items: [
      '**Your private balance.** Hidden until you press Show. Showing it asks your wallet for one signature, which opens a session with Inco for four hours, kept in the page’s memory only (a reload asks again); Inco’s signers then read the balance for you. Inco can see it too.',
      '**Keep private.** Moves coins from your wallet into your private balance: an approval of the coin for exactly that amount when the current one is lower, then the move. The amount moved in is public.',
      '**Take out.** Moves coins from your private balance back to your wallet. Inco’s signers first confirm that your private balance covers the amount, and only then does your wallet send the transaction. While their service is paused or does not answer, nothing leaves your private balance. The amount taken out is public.',
      '**Send privately.** Sends from your private balance to another address. The amount is encrypted in your browser and stays hidden; your address and the recipient’s are public. Inco charges a fee for each hidden amount, read from the chain (`getFee()`) and shown before you send, on top of the network fee.',
      '**Before your wallet asks.** Each step reads Inco’s pause and blocklist first (`paused`, `requireNotBlocked`, `requireTransferAllowed`) and runs the transaction as a simulation; a refusal is said in words and nothing is sent. An address on Inco’s blocklist cannot hold or move a private balance. A step shows as done only once the chain has confirmed its transaction.',
      '**Dividends.** On a coin with dividends, the form says next to Keep private that coins you keep private earn none.',
      '**The wallet page.** `/wallet` lists the coins with privacy your wallet has used: what it moved in and took out, how many private sends it made and received, its coins in the wallet, and the history with the amount where it is public and “hidden” for a private send. Your private balances can be shown there too. `/wallet/<address>` shows the same public record for any address, without private balances. The account menu links to it.',
    ],
  },
  {
    t: 'p',
    text: 'The indexer serves these coins on routes of their own: `GET /coins/list` (filters `creator`, `privacy`, `paired`; sorts `bumped`, `launched`, `mcap`, `volume24h`, `holders`), `GET /coin/<address>` (the coin, its privacy state, the tax recipients, the tax by destination and the last trades), `GET /coin/<address>/privacy` and `GET /wallet/<address>/privacy` (the public record of private balances: moves in and out with amounts, private transfers without).',
  },
];
