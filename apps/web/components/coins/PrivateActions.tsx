'use client';

/**
 * A holder's own controls on the page of a coin with privacy (the `actions` of CoinPrivacyPanel): the private balance,
 * hidden until asked, and Keep private, Take out and Send privately, each showing what is public before the wallet asks
 * and each step while it runs. Logic in lib/coins/private (use-private.ts for the runs, flow.ts for the steps,
 * problems.ts for the sentences); Inco's SDK is fetched only when a holder reads a balance, takes out or sends.
 * Loaded with next/dynamic from CoinView, so the coin page's first load does not carry it.
 */
import { useState, type ReactNode } from 'react';
import { isAddress, type Address } from 'viem';
import { useConnection, useSwitchChain } from 'wagmi';
import { appChain, explorer } from '@/lib/chains';
import { amountText, checkAmount, coinAmountLabel } from '@/lib/coins/private/amounts';
import { feeLine } from '@/lib/coins/private/fee';
import { isBusy, stageLabel, type FlowState } from '@/lib/coins/private/flow';
import type { PrivateAction } from '@/lib/coins/private/problems';
import { usePrivacyReads, usePrivateBalance, usePrivateBalanceReader, usePrivateFlow, useForgetOnDisconnect, type PrivacyCoin } from '@/lib/coins/private/use-private';
import { HOLDER_COPY, PRIVACY_COPY } from '@/lib/coins/privacy-copy';
import { env } from '@/lib/env';
import { shortAddr } from '@/lib/format';
import { ConnectButton } from '@/components/shell/ConnectButton';
import { Button } from '@/components/ui/Button';
import { Input, Label } from '@/components/ui/Field';
import { ExternalLink } from '@/components/ui/ExternalLink';
import { LockIcon } from '@/components/ui/GlyphIcons';
import { Tab, TabList, Tabs } from '@/components/ui/Tabs';
import { cn } from '@/components/ui/cn';

const C = HOLDER_COPY;
const chip = 'h-6 rounded-xs border border-hairline px-2 font-mono text-micro text-mute transition-colors hover:border-hairline-strong hover:text-ink disabled:opacity-50';

export type PrivateActionsCoin = { id: Address; symbol: string; privacyWrapper: Address | null };

export function PrivateActions({ coin, dividends }: { coin: PrivateActionsCoin; dividends: boolean }) {
  useForgetOnDisconnect();
  const { isConnected, chainId } = useConnection();
  const switchChain = useSwitchChain();
  const [tab, setTab] = useState<PrivateAction>('wrap');
  if (!coin.privacyWrapper) return null;
  const pc: PrivacyCoin = { id: coin.id, symbol: coin.symbol, wrapper: coin.privacyWrapper };
  const wrongChain = isConnected && !env.useMock && chainId !== appChain.id;

  return (
    <section data-testid="private-actions" aria-labelledby="private-actions-title" className="flex flex-col gap-3 border-t border-hairline pt-4">
      <div className="flex flex-col gap-1">
        <h3 id="private-actions-title" className="flex items-center gap-2 text-sm font-semibold text-ink">
          <LockIcon size={14} /> {C.balanceTitle}
        </h3>
        <p className="text-caption text-mute" data-testid="private-experiment">
          {C.experiment}
        </p>
        {env.useMock ? (
          <p className="text-caption text-ink" data-testid="private-mock">
            {C.mock}
          </p>
        ) : null}
      </div>
      {!isConnected ? (
        <div className="flex flex-col items-start gap-2" data-testid="private-connect">
          <p className="text-sm text-body">{C.connect}</p>
          <ConnectButton />
        </div>
      ) : wrongChain ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm text-body">{C.wrongChain(appChain.name)}</p>
          <Button variant="secondary" onClick={() => switchChain.mutate({ chainId: appChain.id })}>
            Switch to {appChain.name}
          </Button>
        </div>
      ) : (
        <Holder coin={pc} tab={tab} setTab={setTab} dividends={dividends} />
      )}
    </section>
  );
}

function Holder({ coin, tab, setTab, dividends }: { coin: PrivacyCoin; tab: PrivateAction; setTab: (t: PrivateAction) => void; dividends: boolean }) {
  const reads = usePrivacyReads(coin);
  const balance = usePrivateBalance(coin.id);
  const known = balance.status === 'shown' ? balance.raw : null;
  return (
    <>
      {reads.paused ? (
        <p role="status" className="rounded-xs border border-hairline-strong px-3 py-2 text-caption text-ink" data-testid="private-paused">
          {C.paused}
        </p>
      ) : null}
      {reads.blocked ? (
        <p role="alert" className="rounded-xs border border-danger px-3 py-2 text-caption text-danger" data-testid="private-blocked">
          {C.blocked}
        </p>
      ) : null}
      <BalanceRow coin={coin} />
      <Tabs value={tab} onValueChange={(v) => setTab(v as PrivateAction)}>
        <TabList aria-label="What to do with your private balance" className="self-start">
          <Tab value="wrap">{C.tabs.wrap}</Tab>
          <Tab value="unwrap">{C.tabs.unwrap}</Tab>
          <Tab value="send">{C.tabs.send}</Tab>
        </TabList>
      </Tabs>
      <ActionForm key={tab} action={tab} coin={coin} wallet={reads.balance} known={known} fee={reads.fee} closed={!!reads.paused || !!reads.blocked} dividends={dividends} />
    </>
  );
}

function BalanceRow({ coin }: { coin: PrivacyCoin }) {
  const state = usePrivateBalance(coin.id);
  const read = usePrivateBalanceReader();
  const show = () => void read([coin.id], coin.symbol);
  let value: ReactNode;
  switch (state.status) {
    case 'hidden':
      value = <span className="text-mute">{C.balanceHidden}</span>;
      break;
    case 'signing':
      value = <span className="text-mute">{C.balanceAsking}</span>;
      break;
    case 'reading':
      value = <span className="text-mute">{C.balanceReading}</span>;
      break;
    case 'shown':
      value = state.raw === null ? <span className="text-mute">{C.problems.pending}</span> : `${coinAmountLabel(state.raw)} $${coin.symbol}`;
      break;
    case 'failed':
      value = <span className="text-mute">{C.balanceHidden}</span>;
      break;
  }
  const busy = state.status === 'signing' || state.status === 'reading';
  return (
    <div className="flex flex-col gap-1.5 rounded-sm border border-hairline bg-canvas-soft px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-caption text-mute">{C.balanceTitle}</div>
          <div className="truncate font-mono text-display-sm font-medium text-ink tabular" data-testid="private-balance" data-status={state.status}>
            {value}
          </div>
        </div>
        {state.status !== 'shown' || state.raw === null ? (
          <Button variant="secondary" size="sm" onClick={show} loading={busy} loadingLabel={state.status === 'signing' ? 'Sign…' : 'Reading…'} data-testid="private-balance-show">
            {C.balanceShow}
          </Button>
        ) : null}
      </div>
      {state.status === 'failed' ? (
        <p role="alert" className="text-caption text-danger" data-testid="private-balance-error">
          {state.problem.message}
        </p>
      ) : null}
      <p className="text-caption text-mute">
        {C.balanceHow} {C.balanceWhoSees}
      </p>
    </div>
  );
}

function ActionForm({
  action,
  coin,
  wallet,
  known,
  fee,
  closed,
  dividends,
}: {
  action: PrivateAction;
  coin: PrivacyCoin;
  wallet: bigint | null;
  known: bigint | null;
  fee: bigint | null;
  closed: boolean;
  dividends: boolean;
}) {
  const { address } = useConnection();
  const { state, run, reset } = usePrivateFlow(action, coin);
  const [text, setText] = useState('');
  const [to, setTo] = useState('');
  const busy = isBusy(state);

  const ceiling = action === 'wrap' ? (wallet !== null ? { raw: wallet, from: 'wallet' as const } : null) : known !== null ? { raw: known, from: 'private' as const } : null;
  const amount = checkAmount(text, { symbol: coin.symbol, ceiling });
  const toTrim = to.trim();
  const recipientProblem = action !== 'send' || toTrim === '' ? null : !isAddress(toTrim, { strict: false }) ? C.recipientInvalid : address && toTrim.toLowerCase() === address.toLowerCase() ? C.recipientSelf : null;
  const ready = amount.ok && (action !== 'send' || (toTrim !== '' && recipientProblem === null)) && !closed;
  const maxRaw = ceiling?.raw ?? null;
  const edit = (f: () => void) => {
    f();
    if (state.stage === 'done' || state.stage === 'failed') reset();
  };
  const submit = () => {
    if (!amount.ok) return;
    void run({ amount: amount.raw, to: action === 'send' ? (toTrim as Address) : undefined, knownPrivate: known }).then(() => undefined);
  };
  const id = `private-${action}`;
  const fees = feeLine(action, fee);

  return (
    <div className="flex flex-col gap-3" data-testid={`private-form-${action}`}>
      {action === 'send' ? (
        <div>
          <Label htmlFor={`${id}-to`}>{C.recipient}</Label>
          <Input
            id={`${id}-to`}
            mono
            autoComplete="off"
            spellCheck={false}
            placeholder={C.recipientPlaceholder}
            value={to}
            aria-invalid={recipientProblem !== null}
            disabled={busy}
            onChange={(e) => edit(() => setTo(e.target.value))}
          />
          {recipientProblem ? <p className="mt-1 text-caption text-danger">{recipientProblem}</p> : null}
        </div>
      ) : null}
      <div>
        <Label htmlFor={`${id}-amount`} hint={action === 'wrap' ? (wallet !== null ? C.inWallet(coinAmountLabel(wallet), coin.symbol) : undefined) : known !== null ? C.inPrivate(coinAmountLabel(known), coin.symbol) : undefined}>
          {C.amount}
        </Label>
        <div className="flex items-center gap-2">
          <Input
            id={`${id}-amount`}
            className="min-w-0 flex-1"
            inputMode="decimal"
            autoComplete="off"
            mono
            placeholder="0"
            suffix={`$${coin.symbol}`}
            value={text}
            aria-invalid={!amount.ok && amount.problem !== 'empty'}
            disabled={busy}
            onChange={(e) => edit(() => setText(e.target.value.trim()))}
          />
          <button type="button" className={chip} disabled={busy || maxRaw === null || maxRaw === 0n} onClick={() => edit(() => setText(maxRaw !== null ? amountText(maxRaw) : ''))}>
            {C.max}
          </button>
        </div>
        {!amount.ok && amount.message ? <p className="mt-1 text-caption text-danger">{amount.message}</p> : null}
      </div>

      <ul className="flex flex-col gap-1 text-caption" data-testid={`${id}-public`}>
        <li className="text-body">{action === 'wrap' ? C.wrapPublic : action === 'unwrap' ? C.unwrapPublic : C.sendPublic}</li>
        {action === 'unwrap' ? <li className="text-mute">{C.unwrapWait}</li> : null}
        {fees ? (
          <li className="text-mute" data-testid={`${id}-fee`}>
            {fees}
          </li>
        ) : null}
        {action === 'wrap' && dividends ? (
          <li className="text-ink" data-testid="private-wrap-dividends">
            {PRIVACY_COPY.dividends}
          </li>
        ) : null}
      </ul>

      <Button variant="ink" size="lg" className="w-full" disabled={!ready} loading={busy} loadingLabel={stageLabel(state, coin.symbol) ?? undefined} onClick={submit} data-testid={`${id}-submit`}>
        {C.tabs[action]}
      </Button>
      <FlowStatus state={state} action={action} coin={coin} to={toTrim} />
    </div>
  );
}

function FlowStatus({ state, action, coin, to }: { state: FlowState; action: PrivateAction; coin: PrivacyCoin; to: string }) {
  const label = stageLabel(state, coin.symbol);
  if (label) {
    return (
      <p role="status" aria-live="polite" className={cn('text-caption', state.stage === 'inco' && state.slow ? 'text-ink' : 'text-mute')} data-testid={`private-${action}-step`} data-stage={state.stage}>
        {label}
      </p>
    );
  }
  if (state.stage === 'failed') {
    return (
      <p role="alert" className="rounded-xs border border-danger px-3 py-2 text-caption text-danger" data-testid={`private-${action}-error`} data-kind={state.problem.kind}>
        {state.problem.message}
      </p>
    );
  }
  if (state.stage === 'done') {
    const amount = coinAmountLabel(state.amount);
    const line = action === 'wrap' ? C.done.wrap(amount, coin.symbol) : action === 'unwrap' ? C.done.unwrap(amount, coin.symbol) : C.done.send(amount, coin.symbol, shortAddr(to, 6, 4));
    return (
      <p role="status" className="flex flex-wrap items-center gap-x-2 text-caption text-positive-text" data-testid={`private-${action}-done`}>
        <span>{line}</span>
        {state.hash && !env.useMock ? (
          <ExternalLink href={explorer.tx(state.hash)} className="text-caption">
            {C.viewTx}
          </ExternalLink>
        ) : null}
      </p>
    );
  }
  return null;
}
