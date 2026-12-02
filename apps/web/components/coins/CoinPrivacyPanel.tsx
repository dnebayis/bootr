'use client';

import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useReadContract, useWriteContract } from 'wagmi';
import { toast } from 'sonner';
import { coinLauncherAbi } from '@/lib/abi/coinLauncher.abi';
import { builderDataSuffix } from '@/lib/attribution';
import { appChain } from '@/lib/chains';
import { coinLaunchProblem } from '@/lib/coins/errors';
import { coinKeys } from '@/lib/coins/indexer';
import { mockCoins } from '@/lib/coins/mock';
import type { Coin, CoinPrivacy } from '@/lib/coins/types';
import { circulatingCoins, wholeCoins } from '@/lib/coins/view';
import { env } from '@/lib/env';
import { dayLabel, num } from '@/lib/format';
import { useTxRunner } from '@/lib/tx';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/Dialog';
import { EyeOffIcon, LockIcon } from '@/components/ui/GlyphIcons';
import { KV, Panel } from '@/components/ui/Panel';
import { PRIVACY_COPY } from './CoinLaunchForm';

/** The small mark of a coin with privacy, the same on the list card and on the coin's page. */
export function PrivacyMark({ className, label = 'Privacy' }: { className?: string; label?: string }) {
  return (
    <span className={`inline-flex h-5 items-center gap-1 rounded-xs border border-hairline bg-canvas-soft px-1.5 text-micro font-medium text-body ${className ?? ''}`} data-testid="privacy-mark" title="Holders can keep a private balance of this coin">
      <LockIcon size={11} />
      {label}
    </span>
  );
}

/**
 * The privacy block of a plain coin's page. For now it shows state only: whether the coin has privacy, how much of it is
 * kept private, and, for the creator of a coin launched without it, the one-way switch (`enablePrivacy`).
 *
 * `actions` is the seam for the next step (docs/design/private-launches.md steps 5 and 6): the holder's own controls
 * (keep private, make public, private send, the private balance) render there. Nothing is drawn in their place until
 * they exist.
 */
export function CoinPrivacyPanel({ coin, privacy, isCreator, actions }: { coin: Coin; privacy: CoinPrivacy; isCreator: boolean; actions?: ReactNode }) {
  const write = useWriteContract();
  const { run, pending } = useTxRunner();
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const live = !env.useMock;
  // Whether the launcher can give a coin its private version now (`wrapperFactory()` set). Only the creator's switch needs it.
  const openRead = useReadContract({ address: coin.launcher, abi: coinLauncherAbi, functionName: 'wrapperFactory', chainId: appChain.id, query: { enabled: live && isCreator && !privacy.enabled } });
  const open = env.useMock ? true : openRead.data !== undefined ? BigInt(openRead.data) !== 0n : null;
  const dividends = coin.dividendBps > 0;

  if (!privacy.enabled && !isCreator) return null;

  const refresh = () => void queryClient.invalidateQueries({ queryKey: coinKeys.coin(coin.id) });

  const enable = async () => {
    if (env.useMock) {
      mockCoins.update(coin.id, { privacy: true });
      toast.success('Mock: privacy is switched on for this coin.');
    } else {
      const r = await run('Switch privacy on', () => write.mutateAsync({ address: coin.launcher, abi: coinLauncherAbi, functionName: 'enablePrivacy', args: [coin.id], chainId: appChain.id, dataSuffix: builderDataSuffix }), {
        describeError: (e) => coinLaunchProblem(e)?.message ?? null,
      });
      if (!r) return;
    }
    setConfirm(false);
    refresh();
  };

  if (!privacy.enabled) {
    return (
      <Panel
        title={
          <span className="flex items-center gap-2">
            <EyeOffIcon size={14} /> Privacy
          </span>
        }
      >
        <div data-testid="coin-privacy" data-enabled="false" className="flex flex-col gap-3">
          <p className="text-sm text-body">This coin was launched without privacy. As its creator, you can switch it on.</p>
          <p className="text-caption text-mute">
            {PRIVACY_COPY.what} {PRIVACY_COPY.stillPublic}
          </p>
          {dividends ? <p className="text-caption text-ink">{PRIVACY_COPY.dividends}</p> : null}
          {open === false ? (
            <p className="text-caption text-mute" data-testid="coin-privacy-closed">
              Privacy cannot be switched on right now.
            </p>
          ) : open ? (
            <>
              <Button variant="secondary" className="self-start" onClick={() => setConfirm(true)} data-testid="coin-privacy-enable">
                Switch privacy on
              </Button>
              <ConfirmDialog
                open={confirm}
                onOpenChange={setConfirm}
                title="Switch privacy on for good?"
                description="Holders will be able to keep a private balance of this coin. It cannot be switched off again, because they would already hold private balances."
                confirmLabel="Switch it on"
                confirmVariant="ink"
                closeOnConfirm={false}
                loading={pending === 'Switch privacy on'}
                onConfirm={enable}
              />
            </>
          ) : null}
        </div>
      </Panel>
    );
  }

  const kept = wholeCoins(privacy.wrappedTotal);
  const supply = circulatingCoins(coin);
  const share = supply > 0 ? (kept / supply) * 100 : 0;
  const backing = privacy.vaultBalance !== null ? wholeCoins(privacy.vaultBalance) : null;
  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          <LockIcon size={14} /> Privacy
        </span>
      }
      action={<span className="font-mono text-caption text-mute">{privacy.atLaunch ? 'On since launch' : `On since ${dayLabel(privacy.enabledAt)}`}</span>}
    >
      <div data-testid="coin-privacy" data-enabled="true" className="flex flex-col gap-3">
        <p className="text-sm text-body">{PRIVACY_COPY.what}</p>
        <p className="text-caption text-mute">{PRIVACY_COPY.stillPublic}</p>
        {dividends ? (
          <p className="text-caption text-ink" data-testid="coin-privacy-dividends">
            {PRIVACY_COPY.dividends}
          </p>
        ) : null}
        <dl className="border-t border-hairline pt-2">
          <KV label="Kept private, in total">
            <span data-testid="coin-privacy-total">
              {num(kept)} ${coin.symbol}
            </span>
            <span className="text-mute"> · {share.toLocaleString('en-US', { maximumFractionDigits: 2 })}% of supply</span>
          </KV>
          {/* The coins that back the private balances on chain. It can be higher than the total: anyone may send coins there. */}
          {backing !== null && backing !== kept ? <KV label="Held for private balances on chain">{num(backing)} ${coin.symbol}</KV> : null}
          <KV label="Moved into a private balance">{num(privacy.wraps)} times</KV>
          <KV label="Moved back out">{num(privacy.unwraps)} times</KV>
          <KV label="Private sends">{num(privacy.privateTransfers)}</KV>
          <KV label="Wallets that used it">{num(privacy.accounts)}</KV>
        </dl>
        <p className="text-caption text-mute">The total is public: it is the sum of every move in and out. Each holder&rsquo;s own private balance is not.</p>
        {actions}
      </div>
    </Panel>
  );
}
