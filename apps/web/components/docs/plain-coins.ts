/**
 * The docs of coins without an agent: one section of "How a launch works", included only where this build offers those
 * coins (`plainCoinsOn`, i.e. `NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS` set). Like the rest of the docs, every statement
 * describes code: `BootrCoinLauncher` and `BootrLaunchBase` (packages/contracts), the indexer's coin routes
 * (apps/indexer/src/api/coin-routes.ts) and the launch form (components/coins). No number of the launcher or the
 * factory is written here: the form reads them live and so should a reader.
 */
import { LAUNCH_PAIRS } from '@bootr/shared/launch-pairs';
import { COIN_ADDRESS_SUFFIX } from '@/lib/coins/launch';
import type { Block } from './content';

export const PLAIN_COIN_BLOCKS: Block[] = [
  { t: 'h2', id: 'plain-coins', text: 'Coins without an agent' },
  {
    t: 'p',
    text: 'A coin can also launch on its own. `BootrCoinLauncher.launch(params, settings)` creates the coin and its Uniswap v4 pool on Bootr’s launch factory in one transaction, and only those two: the parts an agent needs (treasury, identity, fuel, X account) are not created. On the launch page choose **Without an agent**. The coin has its own page at `/coin/<address>` and is listed under **Plain coins** on the home page, apart from the coins with an agent.',
  },
  {
    t: 'ul',
    items: [
      `**Address.** The coin’s address ends in \`${COIN_ADDRESS_SUFFIX}\`. The form finds a salt that gives such an address before your wallet is asked, and the launcher’s \`predictToken\` confirms it.`,
      `**Pair.** What the coin trades against: ETH, USDC, or another crypto or stock token of the list (${LAUNCH_PAIRS.length} pairs in all). A pair the launcher’s owner has blocked (\`blockedQuote\`) or the factory no longer has (\`quoteConfig\`) is not offered. Dollar figures exist for ETH and USDC pairs only; a coin on any other pair shows its price, market cap and volume in the paired token.`,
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
    text: 'Privacy is the creator’s choice and is off unless switched on. With it on, the launch also gives the coin a private version, kept by Inco, and the launcher records it (`wrapperOf`, `PrivacyEnabled`). A holder can then keep a private balance of the coin and send it privately: the amounts are hidden.',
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
  {
    t: 'note',
    text: 'Today the coin’s page shows whether a coin has privacy and the total kept private. Moving coins into a private balance and sending privately from this site come in a later step.',
  },
  {
    t: 'p',
    text: 'The indexer serves these coins on routes of their own: `GET /coins/list` (filters `creator`, `privacy`, `paired`; sorts `bumped`, `launched`, `mcap`, `volume24h`, `holders`), `GET /coin/<address>` (the coin, its privacy state, the tax recipients, the tax by destination and the last trades), `GET /coin/<address>/privacy` and `GET /wallet/<address>/privacy` (the public record of private balances: moves in and out with amounts, private transfers without).',
  },
];
