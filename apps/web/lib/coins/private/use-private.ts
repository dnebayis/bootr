'use client';

/**
 * A holder's private balance in React: the chain reads a form needs (wallet balance, approval, Inco's pause and
 * blocklist, Inco's fee), the balance reading, and the runner of Keep private, Take out and Send privately on the state
 * machine of ./flow.ts. Keep private is a plain approval and `wrap` sent here with wagmi; the balance reading, Take out
 * and Send privately need Inco's SDK, which is loaded with `import('./inco')` at the moment they are used. In mock mode
 * everything runs on ./mock.ts.
 *
 * Each live step reads and dry-runs before the wallet asks (the factory's `paused` and blocklist checks, the approval
 * and the `wrap` simulated from the holder, the SDK's transactions replayed by ./inco.ts), and every failure becomes
 * one sentence (./problems.ts). After a confirmation the coin's totals, the wallet page and the reads are refreshed,
 * and a balance the holder has shown is read again.
 */
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useConnection, usePublicClient, useReadContract, useReadContracts, useWriteContract } from 'wagmi';
import { isAddress, zeroAddress, type Address, type EIP1193Provider, type Hex } from 'viem';
import { erc20Abi } from '../../abi/erc20';
import { INCO_EXECUTOR, INCO_WRAPPER_FACTORY, incoExecutorAbi, incoWrapperFactoryAbi, privacyWrapperAbi } from '../../abi/incoPrivacy';
import { builderDataSuffix } from '../../attribution';
import { appChain } from '../../chains';
import { env } from '../../env';
import { coinKeys } from '../indexer';
import { flowStep, IDLE, INCO_SLOW_MS, type FlowEvent, type FlowState } from './flow';
import { mockPrivate } from './mock';
import { privacyProblem, privacyRevertOf, PrivacyRevert, type PrivacyProblem, type PrivateAction } from './problems';

/** A coin with privacy, as the forms need it. */
export type PrivacyCoin = { id: Address; symbol: string; wrapper: Address };

type IncoModule = typeof import('./inco');
let incoModule: IncoModule | null = null;
/** Inco's SDK, fetched the first time a holder needs it. */
async function loadInco(): Promise<IncoModule> {
  incoModule ??= await import('./inco');
  return incoModule;
}

export const privateKeys = {
  reads: (coin: string, account: string | undefined) => ['private', 'reads', coin.toLowerCase(), account?.toLowerCase() ?? ''] as const,
  balance: (coin: string, account: string | undefined) => ['private', 'balance', appChain.id, coin.toLowerCase(), account?.toLowerCase() ?? ''] as const,
  wallet: (address: string) => ['private', 'wallet', address.toLowerCase()] as const,
};

const rpcUrl = () => env.rpcUrl || appChain.rpcUrls.default.http[0]!;

/** What the forms read from the chain; null while unknown. */
export type PrivacyReads = { balance: bigint | null; allowance: bigint | null; paused: boolean | null; blocked: boolean | null; fee: bigint | null };

export function usePrivacyReads(coin: PrivacyCoin): PrivacyReads & { refetch: () => void } {
  const { address } = useConnection();
  const live = !env.useMock && !!address;
  const mock = useQuery({ queryKey: privateKeys.reads(coin.id, address), queryFn: () => mockPrivate.reads(coin.id, address!), enabled: env.useMock && !!address });
  // The factory that made this coin's private version holds the pause and the blocklist; Inco's own as a fallback.
  const factoryRead = useReadContract({ address: coin.wrapper, abi: [{ type: 'function', name: 'wrapperFactory', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const, functionName: 'wrapperFactory', chainId: appChain.id, query: { enabled: live, staleTime: Infinity } });
  const factory = factoryRead.data ?? (factoryRead.isError ? INCO_WRAPPER_FACTORY : undefined);
  const reads = useReadContracts({
    allowFailure: true,
    contracts: [
      { address: coin.id, abi: erc20Abi, functionName: 'balanceOf', args: [address ?? zeroAddress], chainId: appChain.id },
      { address: coin.id, abi: erc20Abi, functionName: 'allowance', args: [address ?? zeroAddress, coin.wrapper], chainId: appChain.id },
      { address: factory ?? zeroAddress, abi: incoWrapperFactoryAbi, functionName: 'paused', chainId: appChain.id },
      { address: factory ?? zeroAddress, abi: incoWrapperFactoryAbi, functionName: 'requireNotBlocked', args: [address ?? zeroAddress], chainId: appChain.id },
      { address: INCO_EXECUTOR, abi: incoExecutorAbi, functionName: 'getFee', chainId: appChain.id },
    ],
    query: { enabled: live && !!factory, refetchInterval: 30_000 },
  });
  const qc = useQueryClient();
  const refetch = useCallback(() => {
    if (env.useMock) void qc.invalidateQueries({ queryKey: ['private', 'reads'] });
    else void reads.refetch();
  }, [qc, reads]);

  if (env.useMock) {
    const m = mock.data;
    return { balance: m?.balance ?? null, allowance: m?.allowance ?? null, paused: m?.paused ?? null, blocked: m?.blocked ?? null, fee: m?.fee ?? null, refetch };
  }
  const d = reads.data;
  const ok = <T,>(r: { status: string; result?: unknown } | undefined) => (r?.status === 'success' ? (r.result as T) : null);
  const blockCheck = d?.[3];
  const blocked = !blockCheck ? null : blockCheck.status === 'success' ? false : privacyRevertOf(blockCheck.error)?.errorName === 'AccountBlocklisted' ? true : null;
  return { balance: ok<bigint>(d?.[0]), allowance: ok<bigint>(d?.[1]), paused: ok<boolean>(d?.[2]), blocked, fee: ok<bigint>(d?.[4]), refetch };
}

/** A private balance's reading: hidden until asked, then the figure (null while Inco is still recording a change). */
export type BalanceState =
  | { status: 'hidden' }
  | { status: 'signing' }
  | { status: 'reading' }
  | { status: 'shown'; raw: bigint | null; at: number }
  | { status: 'failed'; problem: PrivacyProblem };

async function providerOf(connector: { getProvider: () => Promise<unknown> } | undefined): Promise<EIP1193Provider> {
  if (!connector) throw new Error('Connect a wallet first.');
  return (await connector.getProvider()) as EIP1193Provider;
}

/**
 * Reads the private balances of `coins` for the connected owner, storing each under `privateKeys.balance` so every
 * view of the same balance agrees. `onSign` runs when the wallet is asked for the session signature.
 */
export function usePrivateBalanceReader() {
  const qc = useQueryClient();
  const { address, connector } = useConnection();
  return useCallback(
    async (coins: readonly Address[], symbol: string, onSign?: () => void): Promise<void> => {
      if (!address || coins.length === 0) return;
      const set = (coin: Address, s: BalanceState) => qc.setQueryData(privateKeys.balance(coin, address), s);
      const signing = () => {
        for (const c of coins) set(c, { status: 'signing' });
        onSign?.();
      };
      const reading = () => {
        for (const c of coins) set(c, { status: 'reading' });
      };
      reading();
      try {
        let values: Map<string, bigint | null>;
        if (env.useMock) {
          values = await mockPrivate.reveal(coins, address, signing);
          reading();
        } else {
          const inco = await loadInco();
          const setup = { chain: appChain, rpcUrl: rpcUrl(), account: address, provider: await providerOf(connector) };
          values = await inco.incoBalances(setup, coins, { onSign: signing, onSigned: reading });
        }
        const at = Date.now();
        for (const c of coins) set(c, { status: 'shown', raw: values.get(c.toLowerCase()) ?? null, at });
      } catch (e) {
        const problem = privacyProblem(e, { action: 'reveal', symbol, chain: appChain.name, me: address });
        for (const c of coins) set(c, { status: 'failed', problem });
      }
    },
    [qc, address, connector],
  );
}

/** The private balance of one coin for the connected owner, as last read. */
export function usePrivateBalance(coin: Address): BalanceState {
  const { address } = useConnection();
  const q = useQuery<BalanceState>({ queryKey: privateKeys.balance(coin, address), queryFn: () => ({ status: 'hidden' }), staleTime: Infinity, gcTime: Infinity, enabled: !!address });
  return q.data ?? { status: 'hidden' };
}

/** Forgets the private balances shown and Inco's sessions when the wallet disconnects or changes. */
export function useForgetOnDisconnect() {
  const { address } = useConnection();
  const qc = useQueryClient();
  const last = useRef(address);
  useEffect(() => {
    if (last.current && last.current !== address) {
      qc.removeQueries({ queryKey: ['private', 'balance'] });
      incoModule?.incoForget();
      if (env.useMock) mockPrivate.forgetSessions();
    }
    last.current = address;
  }, [address, qc]);
}

export type FlowInput = { amount: bigint; to?: Address; knownPrivate?: bigint | null };

/** Keep private, Take out or Send privately for one coin: `state` for the page, `run` to start, `reset` after. */
export function usePrivateFlow(action: PrivateAction, coin: PrivacyCoin) {
  const [state, dispatch] = useReducer((s: FlowState, e: FlowEvent) => flowStep(action, s, e), IDLE);
  const { address, chainId, connector } = useConnection();
  const client = usePublicClient({ chainId: appChain.id });
  const write = useWriteContract();
  const qc = useQueryClient();
  const readBalances = usePrivateBalanceReader();

  // Inco's signers are slow: say so, and keep waiting.
  const slowPending = state.stage === 'inco' && !state.slow;
  useEffect(() => {
    if (!slowPending) return;
    const t = setTimeout(() => dispatch({ type: 'inco-slow' }), INCO_SLOW_MS);
    return () => clearTimeout(t);
  }, [slowPending]);

  const refresh = useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: coinKeys.coin(coin.id) }),
      qc.invalidateQueries({ queryKey: ['private', 'wallet'] }),
      qc.invalidateQueries({ queryKey: ['private', 'reads'] }),
      qc.invalidateQueries({ queryKey: ['readContracts'] }),
      qc.invalidateQueries({ queryKey: ['readContract'] }),
    ]);
    // A balance the holder has shown is read again; the session is live, so no signature is asked.
    const shown = qc.getQueryData<BalanceState>(privateKeys.balance(coin.id, address));
    if (shown?.status === 'shown') await readBalances([coin.id], coin.symbol);
  }, [qc, coin.id, coin.symbol, address, readBalances]);

  const run = useCallback(
    async (input: FlowInput) => {
      const me = address;
      let sent = false;
      const emit = (e: FlowEvent) => {
        if (e.type === 'sent') sent = true;
        dispatch(e);
      };
      dispatch({ type: 'start' });
      try {
        if (!me) throw new Error('Connect a wallet first.');
        if (!env.useMock && chainId !== appChain.id) throw Object.assign(new Error('wrong network'), { name: 'ChainMismatchError' });
        if (action === 'send') {
          const to = input.to;
          if (!to || !isAddress(to, { strict: false }) || to.toLowerCase() === zeroAddress) throw new PrivacyRevert('ERC7984InvalidReceiver', [to]);
        }
        if (input.knownPrivate !== undefined && input.knownPrivate !== null && action !== 'wrap' && input.amount > input.knownPrivate) {
          throw new PrivacyRevert('UnexpectedDecryptedValue');
        }

        if (env.useMock) {
          if (action === 'wrap') await mockPrivate.wrap(coin.id, me, input.amount, emit);
          else if (action === 'unwrap') await mockPrivate.unwrap(coin.id, me, input.amount, emit);
          else await mockPrivate.send(coin.id, me, input.to!, input.amount, emit);
        } else {
          if (!client) throw new Error('network');
          const factory = await client
            .readContract({ address: coin.wrapper, abi: [{ type: 'function', name: 'wrapperFactory', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const, functionName: 'wrapperFactory' })
            .catch(() => INCO_WRAPPER_FACTORY);
          if (await client.readContract({ address: factory, abi: incoWrapperFactoryAbi, functionName: 'paused' })) throw new PrivacyRevert('EnforcedPause');
          // The blocklist, before anything is signed: the holder, and for a send the recipient too.
          if (action === 'send') await client.readContract({ address: factory, abi: incoWrapperFactoryAbi, functionName: 'requireTransferAllowed', args: [me, input.to!] });
          else await client.readContract({ address: factory, abi: incoWrapperFactoryAbi, functionName: 'requireNotBlocked', args: [me] });

          if (action === 'wrap') {
            const allowance = await client.readContract({ address: coin.id, abi: erc20Abi, functionName: 'allowance', args: [me, coin.wrapper] });
            let approved = false;
            if (allowance < input.amount) {
              const approve = { address: coin.id, abi: erc20Abi, functionName: 'approve', args: [coin.wrapper, input.amount] } as const;
              await client.simulateContract({ ...approve, account: me });
              emit({ type: 'approve-prompt' });
              const h = await write.mutateAsync({ ...approve, chainId: appChain.id, dataSuffix: builderDataSuffix });
              emit({ type: 'approve-sent' });
              const r = await client.waitForTransactionReceipt({ hash: h });
              if (r.status !== 'success') throw new PrivacyRevert('ERC20InsufficientAllowance', [coin.wrapper, 0n, input.amount]);
              approved = true;
            }
            const wrap = { address: coin.wrapper, abi: privacyWrapperAbi, functionName: 'wrap', args: [me, input.amount] } as const;
            // An RPC can lag an approval it just confirmed: a refused allowance is asked again a few times.
            for (let i = 1; ; i++) {
              try {
                await client.simulateContract({ ...wrap, account: me });
                break;
              } catch (e) {
                const lagging = approved && i < 3 && privacyProblem(e, { action, symbol: coin.symbol, chain: appChain.name }).kind === 'allowance';
                if (!lagging) throw e;
                await new Promise((r) => setTimeout(r, 1500));
              }
            }
            emit({ type: 'wallet-prompt' });
            const hash = await write.mutateAsync({ ...wrap, chainId: appChain.id, dataSuffix: builderDataSuffix });
            emit({ type: 'sent', hash });
            const receipt = await client.waitForTransactionReceipt({ hash });
            if (receipt.status !== 'success') {
              // Replays the failed transaction for its reason, then says it failed on chain.
              await client.simulateContract({ ...wrap, account: me, blockNumber: receipt.blockNumber });
              throw new Error('Transaction reverted');
            }
            emit({ type: 'confirmed', hash, amount: input.amount });
          } else {
            const inco = await loadInco();
            const setup = { chain: appChain, rpcUrl: rpcUrl(), account: me, provider: await providerOf(connector) };
            let hash: Hex;
            const listener = {
              onSign: () => emit({ type: 'session-prompt' }),
              onSigned: () => emit({ type: action === 'unwrap' ? 'signed' : 'encrypting' }),
              onWallet: () => emit({ type: 'wallet-prompt' }),
              onSent: (h: Hex) => emit({ type: 'sent', hash: h }),
            };
            if (action === 'unwrap') {
              emit({ type: 'inco-wait' });
              const r = await inco.incoTakeOut(setup, coin.id, input.amount, listener);
              hash = r.hash;
            } else {
              emit({ type: 'encrypting' });
              const r = await inco.incoSend(setup, coin.id, input.to!, input.amount, listener);
              hash = r.hash;
            }
            // The SDK returns only after the receipt: if a wallet slipped past the listener, the steps still end on the chain's word.
            emit({ type: 'wallet-prompt' });
            emit({ type: 'sent', hash });
            emit({ type: 'confirmed', hash, amount: input.amount });
          }
        }
        await refresh();
      } catch (e) {
        emit({ type: 'failed', problem: privacyProblem(e, { action, symbol: coin.symbol, chain: appChain.name, sent, me, recipient: input.to ?? null }) });
        if (sent) void refresh();
      }
    },
    [action, address, chainId, client, coin.id, coin.symbol, coin.wrapper, connector, refresh, write],
  );

  const reset = useCallback(() => dispatch({ type: 'reset' }), []);
  return { state, run, reset };
}

