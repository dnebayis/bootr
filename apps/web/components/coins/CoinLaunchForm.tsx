'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useConnection, usePublicClient, useReadContract, useReadContracts, useWriteContract } from 'wagmi';
import { formatEther, formatUnits, parseEther, parseEventLogs, parseUnits, zeroAddress, type Address } from 'viem';
import { toast } from 'sonner';
import { coinLauncherAbi } from '@/lib/abi/coinLauncher.abi';
import { erc20Abi } from '@/lib/abi/erc20';
import { launchFactoryAbi } from '@/lib/abi/launchSuite';
import { contractUriUrl } from '@/lib/agent-card';
import { builderDataSuffix } from '@/lib/attribution';
import { appChain } from '@/lib/chains';
import { LINK_ERRORS, LINK_KINDS, normalizeLink, type CoinLinks } from '@/lib/coin-link-rules';
import { coinLaunchProblem, CoinLaunchRefused } from '@/lib/coins/errors';
import { coinLauncher } from '@/lib/coins/feature';
import {
  coinLaunchContext,
  coinLaunchValue,
  coinStartSalt,
  coinTermsChanged,
  mineCoinSalt,
  MOCK_COIN_TERMS,
  mockCoinDevBuyQuote,
  quoteCoinDevBuy,
  readCoinTerms,
  simulateCoinLaunch,
  type CoinTerms,
} from '@/lib/coins/launch';
import { coinMetadataJson, MAX_COIN_DESCRIPTION } from '@/lib/coins/metadata';
import { mockCoins } from '@/lib/coins/mock';
import { ETH_PAIR, isEthPair, offeredPairs, pairOffered, pairReadsAnswered, pairStatesFrom, type LaunchPair, type PairStates } from '@/lib/coins/pairs';
import {
  coinPerTradeLines,
  coinPins,
  coinSettingsProblems,
  coinStringProblems,
  coinTradeSplit,
  coinViewPins,
  devBuyChoices,
  devBuyFields,
  toCoinTokenSettings,
  type CoinParams,
  type CoinSettingsInput,
  type DevBuyFunding,
} from '@/lib/coins/settings';
import { env } from '@/lib/env';
import { pctLabel } from '@/lib/fee-split';
import { fetchPlatformFlags } from '@/lib/launch';
import { coinsLabel, DEFAULT_DEV_BUY_SLIPPAGE_PCT, MAX_DEV_BUY_SLIPPAGE_PCT, minDevBuyOutFrom, openingCapInAsset, parseSlippagePct } from '@/lib/token-settings';
import { useTxRunner } from '@/lib/tx';
import { SaltMiningError } from '@/lib/vanity-salt';
import { ConnectButton } from '@/components/shell/ConnectButton';
import { ImageUpload, type ImageUploadState } from '@/components/launch/ImageUpload';
import { DEFAULT_SETTINGS_DRAFT, settingsFromDraft, TokenSettingsPanel, type TokenSettingsDraft } from '@/components/launch/TokenSettingsPanel';
import { Button } from '@/components/ui/Button';
import { Input, Label, Switch, Textarea } from '@/components/ui/Field';
import { CoinsIcon, EyeOffIcon, LockIcon } from '@/components/ui/GlyphIcons';
import { cn } from '@/components/ui/cn';
import { CoinSplitBar, type SplitPart } from './CoinSplitBar';
import { PairPicker } from './PairPicker';

const DRAFT_KEY = 'bootr.coin.draftId';

function freshDraftId(): string {
  const v = crypto.randomUUID();
  try {
    sessionStorage.setItem(DRAFT_KEY, v);
  } catch {
    /* private mode: the id lives in memory only */
  }
  return v;
}

/** The launch id: the on-chain `context.id`, the key the image is pinned under and the name of the hosted contract URI. */
function useDraftId(): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    let v: string | null = null;
    try {
      v = sessionStorage.getItem(DRAFT_KEY);
    } catch {
      v = null;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- client-only id, must not render on the server
    setId(v || freshDraftId());
  }, []);
  return id;
}

/** Mock mode's creator while no wallet is connected: fills the creator's own reward row. */
const MOCK_CREATOR = '0x000000000000000000000000000000000000c0de' as Address;

/**
 * One numbered section of the form. The sections come in one after the other when the form mounts (the site's own
 * `animate-enter`, a CSS keyframe: 250 ms, once, off under reduced motion) and never move again.
 */
function Section({ n, title, description, icon, children, testId }: { n: number; title: string; description: string; icon?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section className="flex animate-enter flex-col gap-5 border-t border-hairline py-8" style={{ animationDelay: `${(n - 1) * 60}ms` }} data-testid={testId}>
      <div>
        <div className="flex items-center gap-2 font-mono text-caption text-mute">
          <span>{String(n).padStart(2, '0')}</span>
          {icon}
        </div>
        <h2 className="mt-1 text-display-sm font-semibold text-ink">{title}</h2>
        <p className="mt-1 text-sm text-mute">{description}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-5">{children}</div>
    </section>
  );
}

/** The Privacy switch's words (docs/design/private-launches.md sections 3.1, 3.6 and 4). Exported for the coin page, which says the same. */
export const PRIVACY_COPY = {
  what: 'Holders can keep a private balance of this coin and send it privately: the amounts are hidden.',
  stillPublic: 'Wallet addresses, moving coins into or out of a private balance, and every trade in the pool stay public. Inco, the service that keeps the private balances, can see them.',
  oneWay: 'Once on, it cannot be switched off. Leave it off now and you can still switch it on later from the coin’s page.',
  dividends: 'A holder earns no dividend on coins they keep private.',
  closed: 'Privacy is switched off for new coins right now. You can switch it on later from the coin’s page.',
} as const;

type Stage = 'reading' | 'address' | 'quote' | 'check' | null;
const STAGE_LABEL: Record<Exclude<Stage, null>, string> = {
  reading: 'Reading the launcher…',
  address: 'Finding the coin’s address…',
  quote: 'Quoting the dev buy…',
  check: 'Checking the launch…',
};

type DevBuyQuote = { quotedOut: bigint; minOut: bigint; slippagePct: number };

/**
 * The launch form of a coin without an agent (docs/design/private-launches.md step 5): the coin, its token settings
 * with the pair picker, the Privacy switch and an optional dev buy. One transaction, `BootrCoinLauncher.launch(CoinParams,
 * TokenSettings)`, sent from the creator's wallet after the launcher's numbers are read again, the salt is mined, the
 * dev buy is quoted and the launch is simulated. Everything about an agent (model, kind, instructions, X account, fuel,
 * gas) is absent: this coin has none.
 */
export function CoinLaunchForm() {
  const router = useRouter();
  const draftId = useDraftId();
  const { address, isConnected } = useConnection();
  const write = useWriteContract();
  const publicClient = usePublicClient({ chainId: appChain.id });
  const { run, pending } = useTxRunner();
  const [stage, setStage] = useState<Stage>(null);
  const launcher = coinLauncher;
  const live = !env.useMock && !!launcher;

  // 01 Coin
  const [name, setName] = useState('');
  const [symbol, setSymbol] = useState('');
  const [upload, setUpload] = useState<ImageUploadState>({ status: 'idle' });
  const [description, setDescription] = useState('');
  const [website, setWebsite] = useState('');
  const [projectX, setProjectX] = useState('');
  const [telegram, setTelegram] = useState('');
  const [discord, setDiscord] = useState('');

  // 02 Token settings, typed as text and checked against the launcher's live bounds.
  const [settingsDraft, setSettingsDraft] = useState<TokenSettingsDraft>(DEFAULT_SETTINGS_DRAFT);
  const [pair, setPair] = useState<LaunchPair>(ETH_PAIR);

  // 03 Privacy: off unless the creator switches it on.
  const [privacy, setPrivacy] = useState(false);

  // 04 Dev buy
  const [devBuy, setDevBuy] = useState('');
  const [devBuyWith, setDevBuyWith] = useState<'eth' | 'paired'>('eth');
  const [slippage, setSlippage] = useState(String(DEFAULT_DEV_BUY_SLIPPAGE_PCT));
  const [devBuyQuote, setDevBuyQuote] = useState<DevBuyQuote | null>(null);

  // The launcher's numbers: the launch fees, `coinDefaults()`, the factory's policy and version. Mock mode has its own.
  const termsRead = useQuery<CoinTerms>({
    queryKey: ['coin-terms', launcher ?? 'mock'],
    queryFn: () => readCoinTerms(publicClient!, launcher!),
    enabled: live && !!publicClient,
    staleTime: 30_000,
    retry: 1,
  });
  const terms: CoinTerms | null = env.useMock ? MOCK_COIN_TERMS : (termsRead.data ?? null);

  // Which pairs are open: two reads per pair of the list, in one batched multicall.
  const pairsRead = useQuery<PairStates>({
    queryKey: ['coin-pairs', launcher, terms?.factory],
    queryFn: async () => {
      const all = offeredPairs(null);
      const results = await publicClient!.multicall({
        allowFailure: true,
        batchSize: 16_384,
        contracts: all.flatMap((p) => [
          { address: launcher!, abi: coinLauncherAbi, functionName: 'blockedQuote', args: [p.address] } as const,
          { address: terms!.factory, abi: launchFactoryAbi, functionName: 'quoteConfig', args: [p.address] } as const,
        ]),
      });
      return pairStatesFrom(all, results as never);
    },
    enabled: live && !!publicClient && !!terms,
    staleTime: 60_000,
    retry: 1,
  });
  const pairStates = pairsRead.data ?? null;
  const pairsUnanswered = live && !!terms && !pairsRead.isPending && pairReadsAnswered(pairStates) === 0;

  const platform = useQuery({ queryKey: ['platform'], queryFn: fetchPlatformFlags, staleTime: 30_000 });

  const creator = address ?? (env.useMock ? MOCK_CREATOR : undefined);
  const bounds = terms?.bounds ?? null;
  const shared = bounds ? settingsFromDraft(settingsDraft, creator, bounds) : null;
  const settings: CoinSettingsInput | null = shared
    ? {
        pair: pair.address,
        buyTaxPct: shared.buyTaxPct,
        sellTaxPct: shared.sellTaxPct,
        burnPct: shared.burnPct,
        dividendsPct: shared.dividendsPct,
        minDividendHolding: shared.minDividendHolding,
        rewards: shared.rewards,
        sniperTax: shared.sniperTax,
        editableMetadata: shared.editableMetadata,
        privacy: privacy && (terms?.privacyOpen ?? false),
      }
    : null;
  // Before a wallet is connected the creator's row has no address yet; that is the Connect button's job, not a problem.
  const waitingForWallet = (field: string) =>
    !address && (field === 'rewards.0.recipient' || field === 'rewards.0.admin') && settingsDraft.rewards[0]?.[field === 'rewards.0.admin' ? 'admin' : 'recipient'] === '';
  const settingsProblems = settings && bounds && terms ? coinSettingsProblems(settings, bounds, terms.policy, pairStates).filter((p) => !waitingForWallet(p.field)) : [];
  const settingsOk = !!settings && settingsProblems.length === 0;

  // The launcher's own word on the settings, before the wallet is asked: `previewSlotWeights(s)` reverts as `launch` would.
  const previewArg = live && settings && bounds && settingsOk && creator ? toCoinTokenSettings(settings, contractUriUrl(draftId ?? 'draft'), bounds, coinViewPins(bounds.platformShareBps)) : null;
  const previewRead = useReadContract({
    address: launcher,
    abi: coinLauncherAbi,
    functionName: 'previewSlotWeights',
    args: previewArg ? [previewArg] : undefined,
    chainId: appChain.id,
    query: { enabled: !!previewArg, retry: 0 },
  });
  const launcherRefusal = previewRead.isError ? (coinLaunchProblem(previewRead.error, { pair: pair.symbol })?.message ?? 'The launcher refuses these settings: check the fields.') : null;

  // The dev buy: ETH on an ETH pair; the paired token elsewhere, and ETH too where the owner has set its route.
  const eth = isEthPair(pair);
  const routeRead = useReadContract({ address: launcher, abi: coinLauncherAbi, functionName: 'devBuyRoute', args: [pair.address], chainId: appChain.id, query: { enabled: live && !eth } });
  const hasEthRoute = env.useMock ? pair.symbol === 'USDC' : !!routeRead.data && BigInt(routeRead.data[0]) !== 0n;
  const choices = devBuyChoices(pair.address, hasEthRoute);
  const fundWith: 'eth' | 'paired' = choices.includes(devBuyWith) ? devBuyWith : choices[0]!;
  const devUnit = fundWith === 'eth' ? 'ETH' : pair.symbol;
  const devDecimals = fundWith === 'eth' ? 18 : pair.decimals;
  const devAmount = devBuy === '' ? 0n : new RegExp(`^\\d+(\\.\\d{0,${devDecimals}})?$`).test(devBuy) ? (fundWith === 'eth' ? parseEther(devBuy) : parseUnits(devBuy, devDecimals)) : null;
  const funding: DevBuyFunding = !devAmount ? { kind: 'none' } : fundWith === 'eth' ? { kind: 'eth', wei: devAmount } : { kind: 'paired', amount: devAmount };
  const slippagePct = parseSlippagePct(slippage);
  // A dev buy in the paired token is pulled from the creator: the launcher needs an approval for exactly that amount.
  const pairedReads = useReadContracts({
    allowFailure: true,
    contracts:
      address && launcher
        ? [
            { address: pair.address, abi: erc20Abi, functionName: 'allowance', args: [address, launcher], chainId: appChain.id },
            { address: pair.address, abi: erc20Abi, functionName: 'balanceOf', args: [address], chainId: appChain.id },
          ]
        : [],
    query: { enabled: live && !!address && funding.kind === 'paired' },
  });
  const allowance = pairedReads.data?.[0]?.status === 'success' ? (pairedReads.data[0].result as bigint) : null;
  const pairedBalance = pairedReads.data?.[1]?.status === 'success' ? (pairedReads.data[1].result as bigint) : null;
  const needsApproval = live && funding.kind === 'paired' && (allowance ?? 0n) < funding.amount;

  // Pinned image: the gateway URL goes on chain, as on every other launch.
  const pinned = upload.status === 'done' ? upload.result : null;
  const preview = upload.status === 'idle' ? null : upload.preview;
  const links = { website: normalizeLink('website', website), x: normalizeLink('x', projectX), telegram: normalizeLink('telegram', telegram), discord: normalizeLink('discord', discord) };
  const linksOk = LINK_KINDS.every((k) => links[k] !== undefined);
  const metadata = linksOk ? coinMetadataJson(description, links as CoinLinks) : '';

  const errors: string[] = [];
  if (!name.trim()) errors.push('Name is required.');
  if (!/^[A-Za-z0-9]{2,10}$/.test(symbol)) errors.push('Symbol must be 2–10 letters or digits.');
  if (upload.status === 'uploading') errors.push('Wait for the image to finish uploading.');
  else if (!pinned) errors.push('Upload an image.');
  for (const kind of LINK_KINDS) if (links[kind] === undefined) errors.push(LINK_ERRORS[kind]);
  const capProblems =
    draftId && linksOk
      ? coinStringProblems({ name: name.trim(), symbol: symbol.toUpperCase(), image: pinned?.url ?? '', metadata, context: coinLaunchContext(draftId), contractURI: contractUriUrl(draftId) })
      : [];
  const capProblem = (field: string) => capProblems.find((p) => p.field === field)?.message ?? null;
  for (const p of capProblems) errors.push(p.message);
  if (terms && settingsProblems.length > 0) errors.push('Fix the token settings.');
  if (launcherRefusal) errors.push(launcherRefusal);
  if (devAmount == null) errors.push(`Dev buy must be a valid ${devUnit} amount.`);
  if (funding.kind !== 'none' && slippagePct == null) errors.push(`Dev buy slippage must be 0.1% to ${MAX_DEV_BUY_SLIPPAGE_PCT}%.`);
  if (funding.kind !== 'none' && terms && !terms.devBuyOpen) errors.push('Dev buys are off right now: launch without one, and buy from the coin’s page afterwards.');
  if (funding.kind === 'paired' && pairedBalance != null && pairedBalance < funding.amount) {
    errors.push(`This wallet holds ${formatUnits(pairedBalance, pair.decimals)} ${pair.symbol}; the dev buy needs ${devBuy}.`);
  }

  const termsMissing = live && !terms;
  const blocked = platform.data?.launchesPaused
    ? 'Launches are paused by the platform.'
    : terms?.paused
      ? 'Launches are paused by the platform.'
      : terms && !terms.launchesOpen
        ? 'The launch factory is not taking launches right now.'
        : termsMissing && termsRead.isError
          ? `The launcher could not be read on ${appChain.name}, so its fees and shares cannot be shown. Nothing can be sent until it can.`
          : null;

  const rereadTerms = () => {
    void termsRead.refetch();
    void pairsRead.refetch();
  };

  async function approve() {
    if (!launcher || funding.kind !== 'paired') return;
    const amount = funding.amount;
    const r = await run(`Approve ${pair.symbol}`, () => write.mutateAsync({ address: pair.address, abi: erc20Abi, functionName: 'approve', args: [launcher, amount], chainId: appChain.id }));
    if (r) void pairedReads.refetch();
  }

  async function launch() {
    if (errors.length || !draftId || !pinned || upload.status !== 'done' || devAmount == null) return;
    if (!terms || !settings || !bounds) {
      // The launcher's numbers were never shown, so there is nothing to sign for: read them now and say what happened.
      setStage('reading');
      const read = await termsRead.refetch();
      setStage(null);
      if (read.data) toast('The launcher’s numbers are read now. Check the token settings and press Launch again.');
      else toast.error(`Could not read the launcher on ${appChain.name}. Nothing was sent: check the network and try again.`);
      return;
    }
    if (blocked || !creator) return;
    setDevBuyQuote(null);
    // The numbers the pins are made of, read again now. When one moved since the form showed it, nothing is signed.
    let fresh: CoinTerms = terms;
    if (live) {
      if (!publicClient || !address) return;
      setStage('reading');
      try {
        fresh = await readCoinTerms(publicClient, launcher!);
      } catch {
        setStage(null);
        toast.error(`Could not read the launcher on ${appChain.name}. Nothing was sent: check your connection and try again.`);
        return;
      }
      const changed = coinTermsChanged({ launchFeeWei: terms.launchFeeWei, factoryFeeWei: terms.factoryFeeWei, configVersion: terms.configVersion, platformShareBps: bounds.platformShareBps }, fresh);
      if (changed) {
        setStage(null);
        toast.error(changed);
        rereadTerms();
        return;
      }
    }
    const shown = { configVersion: terms.configVersion, launchFeeWei: terms.launchFeeWei, platformShareBps: bounds.platformShareBps };
    const params: CoinParams = {
      name: name.trim(),
      symbol: symbol.toUpperCase(),
      image: pinned.url,
      metadata,
      context: coinLaunchContext(draftId),
      salt: coinStartSalt(draftId),
      ...devBuyFields(funding),
    };
    const tokenSettings = toCoinTokenSettings(settings, contractUriUrl(draftId), bounds, coinPins(shown, funding.kind === 'none' ? 0n : 1n));
    const value = coinLaunchValue(funding, terms);
    let token: Address;
    try {
      // A salt whose coin address ends in the factory's suffix, mined here, in slices, before the wallet is asked.
      setStage('address');
      const mined = await mineCoinSalt({ client: live ? publicClient! : null, launcher: launcher ?? zeroAddress, tokenDeployer: fresh.tokenDeployer, creator, params, settings: tokenSettings, suffix: fresh.suffix });
      params.salt = mined.salt;
      token = mined.token;
      // The dev buy's minimum: what this very launch delivers now (simulated), less the creator's slippage.
      if (funding.kind !== 'none') {
        setStage('quote');
        const quotedOut = live
          ? await quoteCoinDevBuy({ client: publicClient!, launcher: launcher!, creator, token, params, settings: tokenSettings, value, pairSymbol: pair.symbol })
          : mockCoinDevBuyQuote(funding, pair.decimals);
        const pct = slippagePct ?? DEFAULT_DEV_BUY_SLIPPAGE_PCT;
        const quote = { quotedOut, minOut: minDevBuyOutFrom(quotedOut, pct), slippagePct: pct };
        tokenSettings.minDevBuyOut = quote.minOut;
        setDevBuyQuote(quote);
        toast(`Dev buy: about ${coinsLabel(quote.quotedOut)} $${params.symbol}, at least ${coinsLabel(quote.minOut)} (${pct}% slippage).`, { description: 'The launch reverts, and spends nothing but gas, if it would deliver less.' });
      }
      // The launch as the wallet will send it, run against the chain as it is: a launch that would revert stops here.
      if (live) {
        setStage('check');
        await simulateCoinLaunch({ client: publicClient!, launcher: launcher!, creator, params, settings: tokenSettings, value, pairSymbol: pair.symbol });
      }
    } catch (e) {
      if (e instanceof CoinLaunchRefused) {
        toast.error(e.problem.message);
        if (e.problem.reread) rereadTerms();
      } else if (e instanceof SaltMiningError) {
        toast.error(e.message);
      } else {
        toast.error(`The launch could not be checked on ${appChain.name} (${(e as { shortMessage?: string })?.shortMessage ?? 'the network did not answer'}). Nothing was sent.`);
      }
      return;
    } finally {
      setStage(null);
    }
    if (!live) {
      // The mock CID resolves nowhere, so the mock coin keeps the local preview.
      mockCoins.launch({ id: token, creator, name: params.name, symbol: params.symbol, image: pinned.mock ? upload.preview : pinned.url, metadata, context: params.context, settings: tokenSettings });
      toast.success(`Mock: $${params.symbol} launched${tokenSettings.privacy ? ' with privacy' : ''}`);
      sessionStorage.removeItem(DRAFT_KEY);
      router.push(`/coin/${token}`);
      return;
    }
    const describe = (e: unknown) => coinLaunchProblem(e, { devBuy: funding.kind !== 'none', pair: pair.symbol });
    const receipt = await run(
      'Launch',
      () => write.mutateAsync({ address: launcher!, abi: coinLauncherAbi, functionName: 'launch', args: [params, tokenSettings], value, chainId: appChain.id, dataSuffix: builderDataSuffix }),
      {
        describeError: (e) => describe(e)?.message ?? null,
        onError: (e) => {
          if (describe(e)?.reread) rereadTerms();
        },
      },
    );
    if (!receipt) return;
    const [ev] = parseEventLogs({ abi: coinLauncherAbi, eventName: 'CoinLaunched', logs: receipt.logs });
    sessionStorage.removeItem(DRAFT_KEY);
    router.push(`/coin/${ev?.args.token ?? token}`);
  }

  // What the summary shows of the split: the buy side and, when the taxes differ, the sell side.
  const policy = terms?.policy ?? null;
  const shares = settings && bounds ? { platformBps: bounds.platformShareBps, burnBps: Math.round((Number.isFinite(settings.burnPct) ? settings.burnPct : 0) * 100), dividendBps: Math.round((Number.isFinite(settings.dividendsPct) ? settings.dividendsPct : 0) * 100) } : null;
  const splitParts = (taxPct: number): SplitPart[] => {
    const t = coinTradeSplit(taxPct, shares!, policy!);
    return [
      { key: 'creator', label: 'Creator funds', pct: t.creatorFunds },
      { key: 'dividend', label: 'Holder dividends', pct: t.dividends },
      { key: 'burn', label: 'Burn', pct: t.burn },
      { key: 'platform', label: 'Platform', pct: t.platform },
      { key: 'protocol', label: 'Protocol fee', pct: t.protocol },
    ];
  };
  const splitSides =
    settingsOk && settings && shares && policy
      ? settings.buyTaxPct === settings.sellTaxPct
        ? [{ label: null, taxPct: settings.buyTaxPct, parts: splitParts(settings.buyTaxPct) }]
        : [
            { label: 'Buy', taxPct: settings.buyTaxPct, parts: splitParts(settings.buyTaxPct) },
            { label: 'Sell', taxPct: settings.sellTaxPct, parts: splitParts(settings.sellTaxPct) },
          ]
      : null;
  const ownRowPct = splitSides && settings ? ((splitSides[0]!.parts[0]!.pct * (settings.rewards[0]?.pct ?? 0)) / 100) : 0;
  const feeWei = terms ? terms.launchFeeWei + terms.factoryFeeWei : null;
  const startTick = pairStates?.get(pair.address.toLowerCase())?.startTick;
  const openingCap = startTick !== undefined ? openingCapInAsset(startTick, pair.decimals) : null;
  const dividendsOn = !!settings && settings.dividendsPct > 0;
  const privacyOn = privacy && (terms?.privacyOpen ?? false);
  const busy = stage !== null;

  return (
    <div className="grid gap-8 pb-16 lg:grid-cols-[minmax(0,1fr)_340px] lg:gap-12" data-testid="coin-launch-form">
      <div className="min-w-0">
        {platform.data?.launchesPaused ? (
          <div role="status" className="mb-6 rounded-sm border border-hairline-strong bg-canvas-soft px-4 py-3 text-sm text-ink">
            Launches are paused by the platform. You can prepare a launch, but it cannot be sent until launches resume.
          </div>
        ) : null}

        <Section n={1} title="Coin" description="Name, ticker and image. The name and ticker are permanent." icon={<CoinsIcon size={14} />} testId="coin-section-coin">
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_160px]">
            <div>
              <Label htmlFor="coin-name">Name</Label>
              <Input id="coin-name" inputSize="lg" maxLength={48} placeholder="Quiet Ledger" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!capProblem('name')} />
              {capProblem('name') ? <p className="mt-1.5 text-caption text-danger">{capProblem('name')}</p> : null}
            </div>
            <div>
              <Label htmlFor="coin-symbol">Symbol</Label>
              <Input id="coin-symbol" inputSize="lg" mono maxLength={10} placeholder="QLED" value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
            </div>
          </div>
          <ImageUpload draftId={draftId} state={upload} onState={setUpload} />
          <div>
            <Label htmlFor="coin-description" hint={`${description.length}/${MAX_COIN_DESCRIPTION} · optional`}>
              Description
            </Label>
            <Textarea id="coin-description" rows={3} maxLength={MAX_COIN_DESCRIPTION} placeholder="What the coin is for, in a sentence or two." value={description} onChange={(e) => setDescription(e.target.value)} aria-invalid={!!capProblem('metadata')} />
            {capProblem('metadata') ? <p className="mt-1.5 text-caption text-danger">{capProblem('metadata')}</p> : null}
          </div>
          <div>
            <div className="mb-1.5 flex items-baseline justify-between">
              <span className="text-caption font-medium text-ink">Links</span>
              <span className="text-caption text-mute">Optional</span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="coin-website">Website</Label>
                <Input id="coin-website" inputMode="url" placeholder="https://" maxLength={200} value={website} onChange={(e) => setWebsite(e.target.value)} aria-invalid={links.website === undefined} />
              </div>
              <div>
                <Label htmlFor="coin-x">X</Label>
                <Input id="coin-x" placeholder="@handle or https://x.com/handle" maxLength={200} value={projectX} onChange={(e) => setProjectX(e.target.value)} aria-invalid={links.x === undefined} />
              </div>
              <div>
                <Label htmlFor="coin-telegram">Telegram</Label>
                <Input id="coin-telegram" inputMode="url" placeholder="https://t.me/" maxLength={200} value={telegram} onChange={(e) => setTelegram(e.target.value)} aria-invalid={links.telegram === undefined} />
              </div>
              <div>
                <Label htmlFor="coin-discord">Discord</Label>
                <Input id="coin-discord" inputMode="url" placeholder="https://discord.gg/" maxLength={200} value={discord} onChange={(e) => setDiscord(e.target.value)} aria-invalid={links.discord === undefined} />
              </div>
            </div>
            <p className="mt-1.5 text-caption text-mute">The description and links are written into the coin itself and shown on its page.</p>
          </div>
        </Section>

        <Section n={2} title="Token settings" description="Tax, who receives it, and what the coin trades against. Permanent, except the image and description while you keep them editable." testId="coin-section-settings">
          {terms && bounds ? (
            <TokenSettingsPanel
              draft={settingsDraft}
              onChange={setSettingsDraft}
              creator={address}
              bounds={bounds}
              problems={settingsProblems}
              plain={{
                assetSymbol: pair.symbol,
                perTradeLines: settings ? coinPerTradeLines(settings, bounds, terms.policy) : [],
                antiSnipe: { startPct: terms.policy.antiSnipeStartPct, seconds: terms.policy.antiSnipeSeconds },
                minHolding: Math.max(terms.policy.minDividendHolding, 1),
                pool: (
                  <>
                    <PairPicker value={pair.address} onChange={setPair} states={pairStates} checking={live && pairsRead.isPending} unanswered={pairsUnanswered} />
                    {openingCap !== null && pairOffered(pair, pairStates) ? (
                      <p className="text-caption text-mute" data-testid="pair-opening">
                        Opens at about {openingCap.toLocaleString('en-US', { maximumFractionDigits: openingCap < 100 ? 4 : 0 })} {pair.symbol} of market cap, the start price the launch factory sets for every new coin paired
                        with {pair.symbol}.
                      </p>
                    ) : null}
                  </>
                ),
              }}
            />
          ) : (
            <div className="rounded-sm border border-hairline bg-canvas-soft p-4" data-testid="coin-terms-missing" role="status">
              <p className="text-sm text-ink">{termsRead.isError ? `The launcher could not be read on ${appChain.name}.` : 'Reading the launcher…'}</p>
              <p className="mt-1 text-caption text-mute">
                The tax range, the platform&rsquo;s share and the pairs come from the launcher itself, so they appear here once it answers. Nothing is assumed in their place.
              </p>
              {termsRead.isError ? (
                <Button className="mt-3" size="sm" onClick={rereadTerms} loading={termsRead.isFetching} loadingLabel="Reading…">
                  Read again
                </Button>
              ) : null}
            </div>
          )}
        </Section>

        <Section n={3} title="Privacy" description="Whether holders can keep a private balance of this coin. Your choice; off unless you switch it on." icon={<LockIcon size={14} />} testId="coin-section-privacy">
          <div className={cn('rounded-sm border p-4 transition-colors duration-150', privacyOn ? 'border-ink' : 'border-hairline')}>
            <div className="flex items-start justify-between gap-6">
              <div className="min-w-0">
                <label htmlFor="coin-privacy" className="flex items-center gap-2 text-sm font-medium text-ink">
                  <EyeOffIcon size={16} className="text-body" />
                  Privacy
                </label>
                <p className="mt-1 text-sm text-body" data-testid="privacy-what">
                  {PRIVACY_COPY.what}
                </p>
                <p className="mt-1 text-caption text-mute" data-testid="privacy-public">
                  {PRIVACY_COPY.stillPublic}
                </p>
                {dividendsOn ? (
                  <p className="mt-2 text-caption text-ink" data-testid="privacy-dividends">
                    {PRIVACY_COPY.dividends}
                  </p>
                ) : null}
                <p className="mt-2 text-caption text-mute" data-testid="privacy-one-way">
                  {terms && !terms.privacyOpen ? PRIVACY_COPY.closed : PRIVACY_COPY.oneWay}
                </p>
              </div>
              <Switch id="coin-privacy" checked={privacyOn} onChange={setPrivacy} label="Privacy" disabled={!terms || !terms.privacyOpen} />
            </div>
          </div>
        </Section>

        <Section n={4} title="Dev buy" description="Optional: buy some of the coin in the launch transaction, before anyone else can." testId="coin-section-devbuy">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="coin-devbuy" hint="Optional">
                Dev buy
              </Label>
              <Input id="coin-devbuy" inputSize="lg" inputMode="decimal" mono suffix={devUnit} placeholder="0" value={devBuy} onChange={(e) => setDevBuy(e.target.value.trim())} aria-invalid={devAmount == null} />
              {choices.length > 1 ? (
                <div className="mt-2 flex items-center gap-2" data-testid="devbuy-with">
                  <span className="text-caption text-mute">Pay with</span>
                  {choices.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-pressed={fundWith === c}
                      onClick={() => {
                        setDevBuyWith(c);
                        setDevBuy('');
                      }}
                      className={cn('h-6 rounded-xs border px-2 font-mono text-micro transition-colors', fundWith === c ? 'border-ink bg-ink text-on-ink' : 'border-hairline text-mute hover:border-hairline-strong hover:text-ink')}
                    >
                      {c === 'eth' ? 'ETH' : pair.symbol}
                    </button>
                  ))}
                </div>
              ) : null}
              <p className="mt-1.5 text-caption text-mute" data-testid="devbuy-note">
                {fundWith === 'paired'
                  ? `Paid in ${pair.symbol} from your wallet, after you approve the launcher for exactly this amount. The coins are sent to your wallet.`
                  : eth
                    ? 'Paid in ETH with the launch. The coins are sent to your wallet.'
                    : `Paid in ETH with the launch, through ${pair.symbol} (two swaps). The coins are sent to your wallet.`}
              </p>
            </div>
            {funding.kind !== 'none' ? (
              <div>
                <Label htmlFor="coin-slippage" hint={`Default ${DEFAULT_DEV_BUY_SLIPPAGE_PCT}%`}>
                  Dev buy slippage
                </Label>
                <Input id="coin-slippage" inputSize="lg" inputMode="decimal" mono suffix="%" value={slippage} onChange={(e) => setSlippage(e.target.value.trim())} aria-invalid={slippagePct == null} />
                <p className="mt-1.5 text-caption text-mute">The dev buy is quoted when you press Launch; you sign that quote less this as the least you get. If the launch would deliver less, it reverts and spends nothing but gas.</p>
              </div>
            ) : null}
          </div>
        </Section>
      </div>

      {/* Summary card: sticky beside the form from lg up, after it below. The Launch button lives here. */}
      <aside className="self-start lg:sticky lg:top-24" data-testid="coin-launch-summary" aria-label="Launch summary">
        <div className="flex flex-col gap-4 rounded-md border border-hairline bg-canvas p-5">
          <div className="flex items-center gap-3">
            {preview ? (
              // eslint-disable-next-line @next/next/no-img-element -- local blob: preview
              <img src={preview} alt="" className="size-14 shrink-0 rounded-xs border border-hairline object-cover" />
            ) : (
              <div className="size-14 shrink-0 rounded-xs border border-dashed border-hairline-strong bg-canvas-soft" aria-hidden="true" />
            )}
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-ink">{name.trim() || 'Your coin'}</div>
              <div className="font-mono text-caption text-mute">{symbol ? `$${symbol}` : '$TICKER'}</div>
              <div className="mt-0.5 text-caption text-mute">A coin without an agent</div>
            </div>
          </div>

          <dl className="grid grid-cols-[minmax(0,1fr)] gap-px overflow-hidden rounded-sm border border-hairline bg-hairline text-sm">
            {[
              ['Paired with', pair.symbol],
              ['Trading tax', settings && settingsOk ? (settings.buyTaxPct === settings.sellTaxPct ? pctLabel(settings.buyTaxPct) : `${pctLabel(settings.buyTaxPct)} buy · ${pctLabel(settings.sellTaxPct)} sell`) : '—'],
              ['Sniper tax', settings ? (settings.sniperTax ? 'On' : 'Off') : '—'],
              ['Privacy', privacyOn ? 'On' : 'Off'],
              ...(funding.kind !== 'none' ? [['Dev buy', `${devBuy} ${devUnit}`]] : []),
              ...(funding.kind !== 'none' ? [['Dev buy minimum', devBuyQuote ? `${coinsLabel(devBuyQuote.minOut)} $${symbol || 'TICKER'}` : `quote − ${slippagePct ?? DEFAULT_DEV_BUY_SLIPPAGE_PCT}%`]] : []),
              ['Platform’s share', bounds ? `${bounds.platformShareBps / 100}%, locked` : '—'],
              ['Launch fee', feeWei !== null ? `${formatEther(feeWei)} ETH` : '—'],
              ['Your share', splitSides ? `${pctLabel(ownRowPct)} of volume` : '—'],
            ].map(([k, v]) => (
              <div key={k} className="flex min-w-0 justify-between gap-3 bg-canvas px-3 py-1.5" data-testid={`summary-${k!.toLowerCase().replace(/[^a-z]+/g, '-')}`}>
                <dt className="shrink-0 text-mute">{k}</dt>
                <dd className="min-w-0 truncate font-mono text-ink">{v}</dd>
              </div>
            ))}
          </dl>

          <div>
            <div className="mb-2 flex items-baseline justify-between">
              <span className="text-caption font-medium text-ink">Tax split</span>
              <span className="font-mono text-caption text-mute">of trading volume</span>
            </div>
            {splitSides ? <CoinSplitBar sides={splitSides} asset={pair.symbol} /> : <p className="text-caption text-mute">{terms ? 'Fix the token settings to see the split.' : 'Shown once the launcher’s numbers are read.'}</p>}
          </div>

          <div className="flex flex-col gap-1 border-t border-hairline pt-4">
            <p className="text-sm text-ink" data-testid="coin-cost-line">
              Your wallet pays:{' '}
              <span className="font-mono tabular">
                {feeWei !== null ? `${formatEther(feeWei + (funding.kind === 'eth' ? funding.wei : 0n))} ETH` : '—'}
                {funding.kind === 'paired' ? ` + ${devBuy} ${pair.symbol}` : ''}
              </span>
            </p>
            <p className="text-caption text-mute">The launch fee{funding.kind !== 'none' ? ' and the dev buy' : ''}, plus network gas. These settings cannot be changed after launch.</p>
          </div>

          <div className="flex flex-col gap-3">
            {blocked ? (
              <p className="text-sm text-danger" data-testid="coin-launch-blocked">
                {blocked}
              </p>
            ) : null}
            {errors.length > 0 && (name || symbol || description) ? (
              <ul className="flex flex-col gap-0.5 text-caption text-mute" data-testid="coin-launch-errors">
                {errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            ) : null}
            {!isConnected && !env.useMock ? (
              <div className="flex flex-col gap-2">
                <ConnectButton />
                <span className="text-caption text-mute">Connect a wallet on {appChain.name} to launch.</span>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {needsApproval ? (
                  <Button variant="secondary" size="lg" onClick={approve} loading={pending === `Approve ${pair.symbol}`} disabled={!!blocked || errors.length > 0} data-testid="coin-approve">
                    1. Approve {devBuy} {pair.symbol}
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  size="lg"
                  onClick={launch}
                  disabled={errors.length > 0 || (!!blocked && !termsMissing) || needsApproval || !draftId}
                  loading={pending === 'Launch' || busy}
                  loadingLabel={stage ? STAGE_LABEL[stage] : undefined}
                  data-testid="coin-launch-submit"
                >
                  {needsApproval ? '2. Launch' : 'Launch'}
                </Button>
                {env.useMock ? <span className="text-caption text-mute">Mock mode: no transaction is sent.</span> : null}
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
