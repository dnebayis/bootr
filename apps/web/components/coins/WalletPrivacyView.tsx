'use client';

/**
 * The wallet page (docs/design/private-launches.md section 3.3): `/wallet` for the connected address, `/wallet/<address>`
 * for any address, read-only. Per coin with privacy the address has used, its public totals (moved in, taken out,
 * private sends) and its coins in the wallet; for the connected owner on their own page only, the private balance on
 * request (one signature for Inco's session, every coin at once). Below, the public history with amounts where the
 * chain shows them and "hidden" where it does not. Data: lib/coins/private/wallet-data.ts (the indexer's
 * `GET /wallet/:address/privacy`) and wallet.ts (the shaping).
 */
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { isAddress, type Address } from 'viem';
import { useConnection } from 'wagmi';
import { explorer } from '@/lib/chains';
import { coinAmountLabel } from '@/lib/coins/private/amounts';
import { useForgetOnDisconnect, usePrivateBalance, usePrivateBalanceReader } from '@/lib/coins/private/use-private';
import { isOwnWallet, walletCoinRows, walletHistoryRows, type WalletCoinRow } from '@/lib/coins/private/wallet';
import { useWalletPrivacy } from '@/lib/coins/private/wallet-data';
import { HOLDER_COPY } from '@/lib/coins/privacy-copy';
import { env } from '@/lib/env';
import { ago, shortAddr } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { ConnectButton } from '@/components/shell/ConnectButton';
import { Button } from '@/components/ui/Button';
import { CopyButton } from '@/components/ui/CopyButton';
import { LockIcon } from '@/components/ui/GlyphIcons';
import { Empty, Panel } from '@/components/ui/Panel';
import { Skeleton } from '@/components/ui/Skeleton';
import { TokenImage } from '@/components/ui/TokenImage';

const W = HOLDER_COPY.wallet;

function Header({ address }: { address?: Address }) {
  return (
    <div className="flex flex-col gap-1">
      <h1 className="flex items-center gap-2 text-display-lg font-semibold text-ink">
        <LockIcon size={20} /> {W.title}
      </h1>
      <p className="text-sm text-mute">{W.subtitle}</p>
      {address ? (
        <div className="mt-1 flex items-center gap-2 font-mono text-caption text-mute" data-testid="wallet-address">
          <a href={explorer.address(address)} target="_blank" rel="noopener noreferrer" className="hover:text-link" title={address}>
            {shortAddr(address, 10, 8)}
          </a>
          <CopyButton value={address} label="Copy address" />
        </div>
      ) : null}
      <p className="text-caption text-mute" data-testid="wallet-experiment">
        {HOLDER_COPY.experiment} {W.publicNote}
      </p>
      {env.useMock ? (
        <p className="text-caption text-ink" data-testid="wallet-mock">
          {HOLDER_COPY.mock}
        </p>
      ) : null}
    </div>
  );
}

/** `/wallet`: the connected wallet's own page. */
export function OwnWalletRoute() {
  const { address, isConnected } = useConnection();
  if (!isConnected || !address) {
    return (
      <div className="flex flex-col gap-6">
        <Header />
        <div className="flex flex-col items-start gap-3" data-testid="wallet-connect">
          <p className="text-sm text-body">{W.connect}</p>
          <ConnectButton />
        </div>
      </div>
    );
  }
  return <WalletPrivacyView key={address.toLowerCase()} address={address} />;
}

/** `/wallet/<address>`: any address, read-only unless it is the connected wallet. */
export function AddressWalletRoute() {
  const params = useParams<{ address: string }>();
  const address = decodeURIComponent(params?.address ?? '');
  if (!isAddress(address, { strict: false })) {
    return (
      <div className="flex flex-col gap-6">
        <Header />
        <Empty>{W.invalid}</Empty>
      </div>
    );
  }
  return <WalletPrivacyView key={address.toLowerCase()} address={address as Address} />;
}

export function WalletPrivacyView({ address }: { address: Address }) {
  useForgetOnDisconnect();
  const { address: connected } = useConnection();
  const own = isOwnWallet(address, connected);
  const { data, isPending, isError, refetch } = useWalletPrivacy(address);
  const read = usePrivateBalanceReader();
  const now = useNow();

  return (
    <div className="flex flex-col gap-6" data-testid="wallet-page" data-own={own ? 'true' : 'false'}>
      <Header address={address} />
      {isPending ? (
        <Skeleton className="h-48 rounded-md" />
      ) : isError || !data ? (
        <Empty action={<button className="text-link hover:underline" onClick={() => void refetch()}>Retry</button>}>The indexer did not respond.</Empty>
      ) : (
        (() => {
          const rows = walletCoinRows(data);
          const history = walletHistoryRows(data);
          const showAll = () => void read(rows.map((r) => r.id), rows[0]?.symbol ?? '');
          return (
            <>
              <Panel
                title="Coins"
                bodyClassName="p-0"
                action={
                  own && rows.length > 0 ? (
                    <Button variant="secondary" size="sm" onClick={showAll} data-testid="wallet-show-all">
                      {W.showAll}
                    </Button>
                  ) : null
                }
              >
                {rows.length === 0 ? (
                  <Empty>{W.empty}</Empty>
                ) : (
                  <>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[720px] border-collapse text-sm" data-testid="wallet-coins">
                        <thead>
                          <tr className="whitespace-nowrap bg-canvas-soft text-left text-caption text-mute">
                            <th scope="col" className="px-4 py-2 font-normal">Coin</th>
                            <th scope="col" className="px-4 py-2 text-right font-normal">{W.movedIn}</th>
                            <th scope="col" className="px-4 py-2 text-right font-normal">{W.takenOut}</th>
                            <th scope="col" className="px-4 py-2 text-right font-normal">{W.privateSends}</th>
                            <th scope="col" className="px-4 py-2 text-right font-normal">{W.publicBalance}</th>
                            {own ? <th scope="col" className="px-4 py-2 text-right font-normal">{W.privateBalance}</th> : null}
                          </tr>
                        </thead>
                        <tbody className="whitespace-nowrap font-mono tabular">
                          {rows.map((r) => (
                            <tr key={r.id} className="h-11 border-t border-hairline hover:bg-canvas-sub" data-testid="wallet-coin">
                              <td className="px-4">
                                <Link href={`/coin/${r.id}`} className="flex items-center gap-2 font-sans text-ink hover:text-link">
                                  <TokenImage src={r.image} symbol={r.symbol} size={24} className="rounded-xs" />
                                  <span className="font-medium">{r.name}</span>
                                  <span className="font-mono text-caption text-mute">${r.symbol}</span>
                                </Link>
                              </td>
                              <td className="px-4 text-right text-ink" data-testid="wallet-moved-in">{r.movedIn}</td>
                              <td className="px-4 text-right text-ink" data-testid="wallet-taken-out">{r.takenOut}</td>
                              <td className="px-4 text-right text-body" data-testid="wallet-sends">{r.privateSends}</td>
                              <td className="px-4 text-right text-body">{r.publicBalance}</td>
                              {own ? (
                                <td className="px-4 text-right">
                                  <PrivateCell row={r} onShow={() => void read([r.id], r.symbol)} />
                                </td>
                              ) : null}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {own ? (
                      <p className="border-t border-hairline px-4 py-3 text-caption text-mute">
                        {HOLDER_COPY.balanceHow} {HOLDER_COPY.balanceWhoSees}
                      </p>
                    ) : null}
                  </>
                )}
              </Panel>

              <Panel title={W.historyTitle} bodyClassName="p-0">
                {history.length === 0 ? (
                  <Empty>{W.historyEmpty}</Empty>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[640px] border-collapse text-sm" data-testid="wallet-history">
                      <thead>
                        <tr className="whitespace-nowrap bg-canvas-soft text-left text-caption text-mute">
                          <th scope="col" className="px-4 py-2 font-normal">Time</th>
                          <th scope="col" className="px-4 py-2 font-normal">Coin</th>
                          <th scope="col" className="px-4 py-2 font-normal">What happened</th>
                          <th scope="col" className="px-4 py-2 text-right font-normal">Amount</th>
                          <th scope="col" className="px-4 py-2 text-right font-normal">Tx</th>
                        </tr>
                      </thead>
                      <tbody className="whitespace-nowrap">
                        {history.map((h) => (
                          <tr key={h.id} className="h-9 border-t border-hairline hover:bg-canvas-sub" data-testid="wallet-history-row">
                            <td className="px-4 font-mono text-mute tabular">{ago(h.timestamp, now)}</td>
                            <td className="px-4">
                              <Link href={`/coin/${h.coin}`} className="font-mono text-body hover:text-link">
                                ${h.symbol}
                              </Link>
                            </td>
                            <td className="px-4 text-body">{h.label}</td>
                            <td className={`px-4 text-right font-mono tabular ${h.hidden ? 'text-mute' : 'text-ink'}`} data-testid="wallet-history-amount">
                              {h.amount}
                              {h.madePublic ? <span className="ml-1 font-sans text-caption text-mute">({W.madePublic})</span> : null}
                            </td>
                            <td className="px-4 text-right font-mono">
                              {env.useMock ? (
                                <span className="text-mute">{h.txHash.slice(0, 10)}</span>
                              ) : (
                                <a className="text-link hover:underline" href={explorer.tx(h.txHash)} target="_blank" rel="noopener noreferrer">
                                  {h.txHash.slice(0, 10)}
                                </a>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            </>
          );
        })()
      )}
    </div>
  );
}

function PrivateCell({ row, onShow }: { row: WalletCoinRow; onShow: () => void }) {
  const state = usePrivateBalance(row.id);
  if (state.status === 'shown' && state.raw !== null) return <span className="text-ink" data-testid="wallet-private">{`${coinAmountLabel(state.raw)} $${row.symbol}`}</span>;
  if (state.status === 'signing' || state.status === 'reading') return <span className="font-sans text-caption text-mute">{state.status === 'signing' ? HOLDER_COPY.balanceAsking : HOLDER_COPY.balanceReading}</span>;
  return (
    <span className="inline-flex items-center gap-2">
      {state.status === 'failed' ? (
        <span role="alert" className="font-sans text-caption text-danger" title={state.problem.message} data-testid="wallet-private-error">
          {state.problem.message}
        </span>
      ) : state.status === 'shown' ? (
        <span className="font-sans text-caption text-mute">{HOLDER_COPY.problems.pending}</span>
      ) : (
        <span className="font-sans text-mute">{HOLDER_COPY.balanceHidden}</span>
      )}
      <Button variant="ghost" size="sm" onClick={onShow} data-testid="wallet-private-show">
        {HOLDER_COPY.balanceShow}
      </Button>
    </span>
  );
}
