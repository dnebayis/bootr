/**
 * The only file that loads Inco's SDK (`@inco/ctoken`, MIT, with `@inco/lightning-js`, Apache-2.0). It is imported
 * with `import()` by lib/coins/private/use-private.ts when a holder asks for something only Inco can do, so no page
 * carries it until then:
 *
 * - reading a private balance: one signature makes a session (4 hours by default, kept in memory only), then Inco's
 *   signers decrypt the balance for this owner;
 * - taking out: Inco's signers attest "private balance ≥ amount", then the wrapper's `unwrap` runs with that proof;
 * - sending privately: the amount is encrypted for the wrapper, then `confidentialTransfer` runs with Inco's fee.
 *
 * Keep private needs none of it: it is a plain approval and `wrap`, sent by use-private.ts itself.
 *
 * The SDK writes through a wallet client whose transport is the connected wallet's own provider, wrapped so the page
 * sees each step: a signature request, the transaction prompt (after a dry run of the exact transaction from the
 * holder, so a revert stops before the wallet asks), and the hash once sent. The SDK returns only after the receipt
 * (5 confirmations), so the caller's "done" is always the chain's.
 */
import { CTokenClient } from '@inco/ctoken';
import { createPublicClient, createWalletClient, custom, http, type Address, type Chain, type EIP1193Provider, type Hex } from 'viem';

export type IncoSetup = { chain: Chain; rpcUrl: string; account: Address; provider: EIP1193Provider };

/** What the page hears while an SDK call runs. */
export type IncoListener = {
  onSign?: () => void;
  onSigned?: () => void;
  onWallet?: () => void;
  onSent?: (hash: Hex) => void;
};

type TxRequest = { from?: Address; to?: Address; data?: Hex; value?: Hex | bigint };

type Entry = { client: CTokenClient; provider: EIP1193Provider; listener: IncoListener | null; check: ((tx: TxRequest) => Promise<void>) | null };

const SIGN_METHODS = new Set(['eth_signTypedData_v4', 'eth_signTypedData', 'personal_sign', 'eth_sign']);
const entries = new Map<string, Entry>();

function entryFor(setup: IncoSetup): Entry {
  const key = `${setup.chain.id}:${setup.account.toLowerCase()}`;
  const known = entries.get(key);
  if (known && known.provider === setup.provider) return known;
  known?.client.setSession(null);

  const publicClient = createPublicClient({ chain: setup.chain, transport: http(setup.rpcUrl) });
  const entry = { provider: setup.provider, listener: null, check: null } as unknown as Entry;
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      const l = entry.listener;
      if (method === 'eth_sendTransaction') {
        const tx = (Array.isArray(params) ? params[0] : undefined) as TxRequest | undefined;
        if (tx && entry.check) await entry.check(tx);
        l?.onWallet?.();
        const hash = (await setup.provider.request({ method, params } as never)) as Hex;
        l?.onSent?.(hash);
        return hash;
      }
      if (SIGN_METHODS.has(method)) {
        l?.onSign?.();
        const out = await setup.provider.request({ method, params } as never);
        l?.onSigned?.();
        return out;
      }
      return setup.provider.request({ method, params } as never);
    },
  });
  const walletClient = createWalletClient({ account: setup.account, chain: setup.chain, transport });

  // The dry run before any SDK transaction reaches the wallet: the same call from the holder, at the latest block.
  entry.check = async (tx) => {
    await publicClient.call({ account: tx.from ?? setup.account, to: tx.to, data: tx.data, value: tx.value === undefined ? undefined : BigInt(tx.value) });
  };
  entry.client = new CTokenClient({ network: setup.chain.id === 8453 ? 'base' : 'baseSepolia', publicClient, walletClient });
  entries.set(key, entry);
  return entry;
}

async function withListener<T>(setup: IncoSetup, listener: IncoListener, run: (c: CTokenClient) => Promise<T>): Promise<T> {
  const e = entryFor(setup);
  e.listener = listener;
  try {
    return await run(e.client);
  } finally {
    if (e.listener === listener) e.listener = null;
  }
}

/** One owner's private balances of the given coins (raw); null where Inco has not finished recording the last change. */
export async function incoBalances(setup: IncoSetup, coins: readonly Address[], listener: IncoListener = {}): Promise<Map<string, bigint | null>> {
  return withListener(setup, listener, async (c) => {
    const settled = await c.balancesSettled({ tokens: [...coins] });
    const out = new Map<string, bigint | null>();
    for (const coin of coins) {
      const row = Object.entries(settled).find(([k]) => k.toLowerCase() === coin.toLowerCase())?.[1];
      if (row?.error) throw row.error;
      out.set(coin.toLowerCase(), row && !row.pending ? row.raw : null);
    }
    return out;
  });
}

/** Take out: Inco's signers' proof, the dry run, the wallet, the receipt. */
export async function incoTakeOut(setup: IncoSetup, coin: Address, amount: bigint, listener: IncoListener): Promise<{ hash: Hex; amount: bigint }> {
  return withListener(setup, listener, (c) => c.withdraw({ token: coin, amount }));
}

/** Send privately: the encrypted amount, Inco's fee, the dry run, the wallet, the receipt. */
export async function incoSend(setup: IncoSetup, coin: Address, to: Address, amount: bigint, listener: IncoListener): Promise<{ hash: Hex }> {
  return withListener(setup, listener, (c) => c.confidentialSend({ token: coin, to, amount }));
}

/** Whether this owner has a live session, so a reading asks no signature. */
export function incoHasSession(setup: Pick<IncoSetup, 'chain' | 'account'>): boolean {
  const e = entries.get(`${setup.chain.id}:${setup.account.toLowerCase()}`);
  const s = e?.client.context.sessionRef.current;
  return !!s && s.expiresAt > Date.now();
}

/** Drops every session and client: on disconnect or a change of account. */
export function incoForget(): void {
  for (const e of entries.values()) e.client.setSession(null);
  entries.clear();
}
