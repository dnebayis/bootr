'use client';

import dynamic from 'next/dynamic';
import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { formatUnits, isAddress, type Address } from 'viem';
import { useConnection } from 'wagmi';
import { addresses } from '@bootr/shared/addresses';
import { chainBadge, explorer } from '@/lib/chains';
import { COIN_WAIT_SHOWN_MS, useCoin } from '@/lib/coins/indexer';
import { coinDescriptionOf, coinLinksOf } from '@/lib/coins/metadata';
import type { Coin, CoinDetail, CoinFeeKind, CoinTrade } from '@/lib/coins/types';
import { coinDollars, coinFeesTotal, coinMarketCap, coinPoolKey, coinPriceLabel, coinPriceNote, coinTaxLabel, coinTaxParts, coinVolume } from '@/lib/coins/view';
import { env } from '@/lib/env';
import { age, ago, dayLabel, num, pct, price, shortAddr, units, usd } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { Isometric } from '@/components/art/Isometric';
import { CoinTradePanel, type TradeCoin, type TradeMarket } from '@/components/token/TradePanel';
import { Badge } from '@/components/ui/Badge';
import { buttonClass } from '@/components/ui/Button';
import { CopyButton } from '@/components/ui/CopyButton';
import { ArrowUpRightIcon } from '@/components/ui/Icons';
import { Empty, KV, Panel } from '@/components/ui/Panel';
import { Skeleton } from '@/components/ui/Skeleton';
import { changeClass, Num, Usd } from '@/components/ui/Ticker';
import { TokenImage } from '@/components/ui/TokenImage';
import { CoinChart } from './CoinChart';
import { CoinMetadataForm } from './CoinMetadataForm';
import { CoinPrivacyPanel } from './CoinPrivacyPanel';
import { CoinWithdraw } from './CoinWithdraw';
import { PrivacyMark } from './PrivacyMark';
import { CoinSplitBar } from './CoinSplitBar';
import { PairKindIcon } from './PairPicker';
import { pairByAddress } from '@/lib/coins/pairs';

/** A holder's own controls, fetched only on a coin with privacy (and Inco's SDK only when a holder uses them). */
const PrivateActions = dynamic(() => import('./PrivateActions').then((m) => m.PrivateActions), { ssr: false, loading: () => <Skeleton className="h-64 rounded-sm" /> });

const USDC_ON_BASE = addresses[8453].usdc.toLowerCase();

export function CoinSkeleton() {
  return (
    <div className="flex flex-col gap-6" aria-busy="true" aria-label="Loading coin">
      <div className="flex items-center gap-4">
        <Skeleton className="size-14" />
        <div className="flex flex-col gap-2">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-64" />
        </div>
      </div>
      <Skeleton className="h-16 w-full" />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Skeleton className="h-72 w-full" />
        <Skeleton className="h-[480px] w-full" />
      </div>
    </div>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 bg-canvas px-4 py-3">
      <span className="text-caption text-mute">{label}</span>
      <span className="truncate font-mono text-base font-medium text-ink tabular">{children}</span>
    </div>
  );
}

function NotFound({ address, reason }: { address: string; reason: string }) {
  return (
    <div className="flex flex-col items-start gap-3 py-16">
      <Isometric kind="blueprint" size={64} className="text-mute" />
      <span className="font-mono text-caption text-mute">{address.length > 20 ? shortAddr(address) : address || '—'}</span>
      <h1 className="text-display-md font-semibold text-ink">Coin not found.</h1>
      <p className="text-sm text-mute">{reason}</p>
      <Link href="/?tab=plain" className="text-link hover:underline">
        Back to plain coins
      </Link>
    </div>
  );
}

/** A coin the indexer has not recorded yet, while the page keeps asking: what a creator sees right after launching. */
function WaitingForCoin({ address }: { address: string }) {
  return (
    <div className="flex flex-col items-start gap-3 py-16" role="status" aria-live="polite" data-testid="coin-waiting">
      <Isometric kind="blueprint" size={64} className="text-mute" />
      <span className="font-mono text-caption text-mute">{shortAddr(address)}</span>
      <h1 className="text-display-md font-semibold text-ink">Setting up this coin’s page…</h1>
      <p className="text-sm text-mute">A coin that was just launched shows up here within a few seconds. This page updates by itself.</p>
    </div>
  );
}

/** The buy amounts the trade form offers as chips: round ETH or dollar amounts; nothing for a pair with no sensible ones. */
function buyPresetsOf(coin: Pick<Coin, 'pairedToken' | 'pairedSymbol'>): readonly string[] {
  if (BigInt(coin.pairedToken) === 0n) return ['0.001', '0.01', '0.1'];
  if (coin.pairedToken.toLowerCase() === USDC_ON_BASE) return ['10', '50', '100'];
  return [];
}

/** What the shared trade form reads of this coin (`TradeCoin`): the coin's own pool, pair and tax, and no agent share. */
function tradeCoinOf(coin: Coin): TradeCoin {
  return {
    id: coin.id,
    symbol: coin.symbol,
    antiSnipe: coin.antiSnipe,
    launchedAt: coin.launchedAt,
    pairedToken: coin.pairedToken,
    pairedDecimals: coin.pairedDecimals,
    // Mock mode's quote prices in the paired asset; a pair without a dollar price hands its own price over.
    priceUsd: coin.pairedPriced ? coin.priceUsd : coin.priceQuote,
    liquidityUsd: coin.liquidityUsd,
    lpFeeBps: coin.buyTaxBps,
    agentBps: 0,
    creatorBps: coin.creatorBps,
    burnBps: coin.burnBps,
    platformBps: coin.platformBps,
  };
}

function marketOf(coin: Coin): TradeMarket {
  return {
    pairedSymbol: coin.pairedSymbol,
    pairedDecimals: coin.pairedDecimals,
    buyTaxPct: coin.buyTaxBps / 10_000,
    sellTaxPct: coin.sellTaxBps / 10_000,
    antiSnipe: coin.antiSnipe,
    ethRoute: coin.pairedToken.toLowerCase() === USDC_ON_BASE,
    buyPresets: buyPresetsOf(coin),
  };
}

function CoinTrades({ trades, coin, now }: { trades: CoinTrade[]; coin: Coin; now: number }) {
  if (trades.length === 0) return <Empty>No trades yet.</Empty>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-sm" data-testid="coin-trades">
        <thead>
          <tr className="whitespace-nowrap bg-canvas-soft text-left text-caption text-mute">
            <th scope="col" className="px-4 py-2 font-normal">Time</th>
            <th scope="col" className="px-4 py-2 font-normal">Side</th>
            <th scope="col" className="px-4 py-2 text-right font-normal">Value</th>
            <th scope="col" className="px-4 py-2 text-right font-normal">{coin.symbol}</th>
            <th scope="col" className="px-4 py-2 text-right font-normal">Price</th>
            <th scope="col" className="px-4 py-2 font-normal">Trader</th>
            <th scope="col" className="px-4 py-2 text-right font-normal">Tx</th>
          </tr>
        </thead>
        <tbody className="whitespace-nowrap font-mono tabular">
          {trades.slice(0, 20).map((t) => (
            <tr key={t.id} className="h-9 border-t border-hairline hover:bg-canvas-sub">
              <td className="px-4 text-mute">{ago(t.timestamp, now)}</td>
              <td className="px-4">
                <span className={t.side === 'buy' ? 'text-ink' : 'text-mute'}>{t.side === 'buy' ? 'Buy' : 'Sell'}</span>
              </td>
              <td className="px-4 text-right text-ink">{coin.pairedPriced ? usd(t.valueUsd, { compact: false }) : `${units(t.amountPaired, coin.pairedDecimals)} ${coin.pairedSymbol}`}</td>
              <td className="px-4 text-right text-body">{units(t.amountToken, 18, 0)}</td>
              <td className="px-4 text-right text-body">{coin.pairedPriced ? `$${price(t.priceUsd)}` : `${price(t.priceQuote)} ${coin.pairedSymbol}`}</td>
              <td className="px-4">
                <a className="text-body hover:text-link" href={explorer.address(t.trader)} target="_blank" rel="noopener noreferrer">
                  {shortAddr(t.trader, 6, 4)}
                </a>
              </td>
              <td className="px-4 text-right">
                <a className="text-link hover:underline" href={explorer.tx(t.txHash)} target="_blank" rel="noopener noreferrer">
                  {t.txHash.slice(0, 10)}
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const FEE_ROWS: { label: string; kinds: CoinFeeKind[] }[] = [
  { label: 'Creator funds', kinds: ['creator', 'recipient'] },
  { label: 'Holder dividends', kinds: ['dividend'] },
  { label: 'Burn', kinds: ['burn'] },
  { label: 'Platform', kinds: ['platform'] },
  { label: 'Protocol fee', kinds: ['protocol', 'antiSnipe', 'dividendRedirected', 'integrator'] },
];

/** The coin's tax: how one trade is split, and what has been set aside and paid out so far. */
function CoinTaxPanel({ detail }: { detail: CoinDetail }) {
  const { coin, fees } = detail;
  const parts = coinTaxParts(coin);
  const taxPct = coin.buyTaxBps / 10_000;
  const total = coinFeesTotal(coin);
  const rows = FEE_ROWS.map((r) => ({ label: r.label, credited: r.kinds.reduce((n, k) => n + (fees.byKind[k]?.creditedUsd ?? 0), 0), claimed: r.kinds.reduce((n, k) => n + (fees.byKind[k]?.claimedUsd ?? 0), 0) })).filter((r) => r.credited > 0);
  return (
    <Panel title="Tax split" action={<span className="font-mono text-caption text-mute">{coinTaxLabel(coin)}</span>}>
      <div className="flex flex-col gap-4" data-testid="coin-tax">
        <CoinSplitBar
          sides={[{ label: coin.buyTaxBps === coin.sellTaxBps ? null : 'Buy', taxPct, parts: parts.map((p) => ({ key: p.key, label: p.label, pct: p.ofVolumePct })) }]}
          asset={coin.pairedSymbol}
          {...(coin.buyTaxBps === coin.sellTaxBps ? {} : { note: `A sell pays ${coin.sellTaxBps / 10_000}%, split the same way after its own protocol fee.` })}
        />
        <dl className="border-t border-hairline pt-2">
          <KV label={total.label}>{total.value}</KV>
          {coin.pairedPriced
            ? rows.map((r) => (
                <KV key={r.label} label={`${r.label}, set aside so far`}>
                  {usd(r.credited)}
                  {r.claimed > 0 ? <span className="text-mute"> · {usd(r.claimed)} paid out</span> : null}
                </KV>
              ))
            : null}
          {coin.dividendBps > 0 && coin.minDividendHolding ? <KV label="Dividends go to wallets holding at least">{num(Number(formatUnits(BigInt(coin.minDividendHolding), 18)))} ${coin.symbol}</KV> : null}
        </dl>
        <div className="border-t border-hairline pt-3">
          <div className="mb-1 text-caption font-medium text-ink">Who receives it</div>
          <ul className="flex flex-col" data-testid="coin-recipients">
            {detail.feeSlots.map((s) => (
              <li key={s.slot} className="flex items-baseline justify-between gap-4 py-1 text-sm">
                <span className="text-caption text-mute">{s.kind === 'platform' ? 'Platform, locked' : s.kind === 'creator' ? 'Creator' : 'Recipient'}</span>
                <span className="flex items-baseline gap-3 font-mono tabular">
                  <a href={explorer.address(s.recipient)} target="_blank" rel="noopener noreferrer" className="text-body hover:text-link">
                    {shortAddr(s.recipient, 6, 4)}
                  </a>
                  <span className="text-ink">{(s.bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}% of the tax</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Panel>
  );
}

export function CoinView({ address }: { address: string }) {
  const valid = isAddress(address, { strict: false });
  const { data, isPending, isError, refetch } = useCoin(valid ? address : undefined);
  const now = useNow();
  const [openedAt] = useState(() => Date.now());
  const { address: wallet } = useConnection();

  if (!valid) return <NotFound address={address} reason="That is not a valid coin address." />;
  if (isPending) return <CoinSkeleton />;
  if (isError)
    return (
      <Empty action={<button className="text-link hover:underline" onClick={() => void refetch()}>Retry</button>}>
        The indexer did not respond.
      </Empty>
    );
  if (!data && (now === 0 || now - openedAt < COIN_WAIT_SHOWN_MS)) return <WaitingForCoin address={address} />;
  if (!data) return <NotFound address={address} reason="It may be a coin with an agent, which has its own page, or the indexer has not seen it yet." />;

  const { coin, privacy } = data;
  const isCreator = env.useMock || (!!wallet && wallet.toLowerCase() === coin.creator.toLowerCase());
  const description = coinDescriptionOf(coin.metadata);
  const links = coinLinksOf(coin.metadata);
  const cap = coinMarketCap(coin);
  const volume = coinVolume(coin);
  const pair = pairByAddress(coin.pairedToken);
  const poolKey = coinPoolKey(coin);
  const editable = coin.metadataEditable || coin.metadataLocked;
  const priceNote = coinPriceNote(coin);

  return (
    <div className="flex flex-col gap-6" data-testid="coin-page">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-4">
          <TokenImage src={coin.image} symbol={coin.symbol} size={56} className="rounded-sm" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-display-md font-semibold text-ink">{coin.name}</h1>
              <span className="font-mono text-base text-mute">${coin.symbol}</span>
              {privacy.enabled ? <PrivacyMark /> : null}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-caption text-mute">
              <a href={explorer.token(coin.id)} target="_blank" rel="noopener noreferrer" className="hover:text-link">
                {shortAddr(coin.id, 8, 6)}
              </a>
              <CopyButton value={coin.id} label="Copy coin address" />
              <Badge tone="mono">{chainBadge(coin.chainId)}</Badge>
              <span className="inline-flex items-center gap-1" data-testid="coin-creator">
                <span className="text-mute">by</span>
                <a href={explorer.address(coin.creator)} target="_blank" rel="noopener noreferrer" className="hover:text-link" title={coin.creator}>
                  {shortAddr(coin.creator, 6, 4)}
                </a>
                <CopyButton value={coin.creator} label="Copy creator address" />
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-mute" data-testid="coin-kind">
              <span>A coin without an agent</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1">
                {pair ? <PairKindIcon pair={pair} size={12} /> : null}
                trades against {coin.pairedSymbol}
              </span>
            </div>
            {description ? (
              <p className="mt-2 max-w-2xl text-sm text-body" data-testid="coin-description">
                {description}
              </p>
            ) : null}
            {links.website || links.x || links.telegram || links.discord ? (
              <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="coin-links">
                {[
                  { label: 'Website', href: links.website },
                  { label: 'X', href: links.x },
                  { label: 'Telegram', href: links.telegram },
                  { label: 'Discord', href: links.discord },
                ]
                  .filter((l): l is { label: string; href: string } => !!l.href)
                  .map(({ label, href }) => (
                    <a key={label} href={href} target="_blank" rel="noopener noreferrer nofollow" className={buttonClass('secondary', 'md', 'h-9 gap-1.5 border-hairline-strong px-3.5 font-medium')}>
                      {label} <ArrowUpRightIcon size={14} />
                    </a>
                  ))}
              </div>
            ) : null}
          </div>
        </div>
        <div className="flex items-center justify-between gap-4 sm:justify-end">
          <div className="text-right">
            <div className="text-caption text-mute">Price</div>
            <div className="font-mono text-display-sm font-medium text-ink tabular" data-testid="coin-price">
              {coinPriceLabel(coin)}
            </div>
          </div>
          <a href="#trade" className={buttonClass('primary', 'lg')}>
            Trade
          </a>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-hairline bg-hairline sm:grid-cols-3 lg:grid-cols-6" data-testid="coin-stats">
        <Stat label={cap.label}>{cap.usd !== null ? <Usd value={cap.usd} /> : cap.value}</Stat>
        {coin.pairedPriced ? (
          <Stat label="24h">
            <span className={changeClass(coin.change24hPct)}>{pct(coin.change24hPct)}</span>
          </Stat>
        ) : (
          <Stat label="Trades">
            <Num value={coin.tradeCount} />
          </Stat>
        )}
        <Stat label={volume.label}>{volume.value}</Stat>
        {coin.pairedPriced ? <Stat label="Liquidity">{usd(coin.liquidityUsd)}</Stat> : <Stat label="Tax">{coinTaxLabel(coin)}</Stat>}
        <Stat label="Holders">
          <Num value={coin.holders} />
        </Stat>
        <Stat label="Age">{age(coin.launchedAt, now)}</Stat>
      </div>
      {priceNote ? (
        <p className="-mt-3 text-caption text-mute" data-testid={coinDollars(coin) ? 'coin-feed-priced' : 'coin-unpriced'}>
          {priceNote}
        </p>
      ) : null}

      {/* On a phone the trade panel comes first; on a wide screen it heads the side column. */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px] lg:grid-rows-[auto_1fr]">
        <div className="min-w-0 lg:col-start-2 lg:row-start-1">
          <CoinTradePanel coin={tradeCoinOf(coin)} poolKey={poolKey} market={marketOf(coin)} />
        </div>
        <div className="flex min-w-0 flex-col gap-6 lg:col-start-1 lg:row-span-2 lg:row-start-1">
          <CoinChart coin={coin} />
          <CoinTaxPanel detail={data} />
          <CoinPrivacyPanel coin={coin} privacy={privacy} isCreator={isCreator} actions={privacy.enabled && coin.privacyWrapper ? <PrivateActions coin={coin} dividends={coin.dividendBps > 0} /> : undefined} />
          <Panel title="Recent trades" bodyClassName="p-0">
            <CoinTrades trades={data.trades} coin={coin} now={now} />
          </Panel>
        </div>
        <aside className="flex min-w-0 flex-col gap-6 lg:col-start-2 lg:row-start-2">
          <CoinWithdraw detail={data} wallet={wallet} />
          <Panel title="The coin">
            <dl data-testid="coin-facts">
              <KV label="Paired with">{coin.pairedSymbol}</KV>
              <KV label="Trading tax">{coinTaxLabel(coin)}</KV>
              <KV label="Sniper tax at launch">{coin.antiSnipe ? 'On' : 'Off'}</KV>
              <KV label="Image and description">{coin.metadataLocked ? 'Locked' : coin.metadataEditable ? 'Editable by the creator' : 'Fixed at launch'}</KV>
              <KV label="Launched">
                <a href={explorer.tx(coin.launchTx)} target="_blank" rel="noopener noreferrer" className="hover:text-link">
                  {dayLabel(coin.launchedAt)}
                </a>
              </KV>
              <KV label="Trades, all time">{num(coin.tradeCount)}</KV>
            </dl>
          </Panel>
          {isCreator && editable ? (
            <Panel title="Image and description">
              <CoinMetadataForm coin={coin} />
            </Panel>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

export function CoinRoute() {
  const params = useParams<{ address: string }>();
  const address = decodeURIComponent(params?.address ?? '');
  return <CoinView key={address.toLowerCase()} address={address as Address} />;
}
