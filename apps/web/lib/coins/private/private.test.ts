import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeErrorResult, parseEther, zeroAddress, type Address } from 'viem';
import { incoPrivacyErrorsAbi } from '../../abi/incoPrivacy';
import { mockCoins } from '../mock';
import { HOLDER_COPY, PRIVACY_COPY } from '../privacy-copy';
import { amountText, checkAmount, coinAmountLabel } from './amounts';
import { ENCRYPTED_INPUTS, feeEth, feeLine } from './fee';
import { flowStep, IDLE, isBusy, stageLabel, type FlowEvent, type FlowState, type PrivateAction } from './flow';
import { MOCK_INCO_FEE, MOCK_REFUSED_ADDRESS, mockPrivate } from './mock';
import { isRejection, privacyProblem, privacyRevertOf, PrivacyRevert, type ProblemContext } from './problems';
import { historyLabel, isOwnWallet, otherParty, walletCoinRows, walletHistoryRows, type WalletPrivacy, type WalletPrivacyActivity } from './wallet';

const ME = '0x00000000000000000000000000000000000e2e01' as Address;
const OTHER = '0x2222222222222222222222222222222222222222' as Address;
const COIN = '0x3333333333333333333333333333333333bbbbbb' as Address;
const WRAPPER = '0x4444444444444444444444444444444444444444' as Address;

describe('amounts', () => {
  const ceiling = { raw: parseEther('1000'), from: 'wallet' as const };

  it('reads whole and decimal amounts in the coin’s 18 decimals', () => {
    expect(checkAmount('1000', { symbol: 'QLED' })).toEqual({ ok: true, raw: parseEther('1000') });
    expect(checkAmount(' 0.5 ', { symbol: 'QLED' })).toEqual({ ok: true, raw: parseEther('0.5') });
    expect(checkAmount('.25', { symbol: 'QLED' })).toEqual({ ok: true, raw: parseEther('0.25') });
    expect(checkAmount('1,000', { symbol: 'QLED' })).toEqual({ ok: true, raw: parseEther('1000') });
  });

  it('says why an amount cannot be used', () => {
    expect(checkAmount('', { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'empty', message: '' });
    expect(checkAmount('abc', { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'invalid' });
    expect(checkAmount('-1', { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'invalid' });
    expect(checkAmount('1e18', { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'invalid' });
    expect(checkAmount('0', { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'zero', message: 'Enter an amount above zero.' });
    expect(checkAmount('0.0000', { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'zero' });
    expect(checkAmount(`0.${'1'.repeat(19)}`, { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'too-precise', message: '$QLED has at most 18 decimal places.' });
    expect(checkAmount('1'.repeat(40), { symbol: 'QLED' })).toMatchObject({ ok: false, problem: 'invalid' });
  });

  it('holds the amount to what the holder is known to have, and says which balance', () => {
    expect(checkAmount('1000', { symbol: 'QLED', ceiling })).toEqual({ ok: true, raw: parseEther('1000') });
    expect(checkAmount('1000.1', { symbol: 'QLED', ceiling })).toMatchObject({ ok: false, problem: 'over', message: 'Your wallet holds 1,000 $QLED.' });
    expect(checkAmount('3', { symbol: 'QLED', ceiling: { raw: parseEther('2.5'), from: 'private' } })).toMatchObject({ ok: false, problem: 'over', message: 'Your private balance is 2.5 $QLED.' });
    // An unknown private balance is no ceiling: the chain and Inco's signers decide.
    expect(checkAmount('3', { symbol: 'QLED', ceiling: null })).toMatchObject({ ok: true });
  });

  it('labels amounts for reading and gives Max in full', () => {
    expect(coinAmountLabel(parseEther('1000000'))).toBe('1,000,000');
    expect(coinAmountLabel(parseEther('2.5'))).toBe('2.5');
    expect(coinAmountLabel(0n)).toBe('0');
    expect(coinAmountLabel(123n)).toBe('0.000000000000000123');
    expect(amountText(parseEther('20000.123456789'))).toBe('20000.123456789');
  });
});

const run = (action: PrivateAction, events: FlowEvent[], from: FlowState = IDLE) => events.reduce((s, e) => flowStep(action, s, e), from);
const problem = { kind: 'inco-down' as const, message: 'x', retry: true };

describe('the steps of Keep private, Take out and Send privately', () => {
  it('Keep private: approval, then the wrap, then done only after the chain confirms', () => {
    const steps: FlowState[] = [];
    let s: FlowState = IDLE;
    for (const e of [{ type: 'start' }, { type: 'approve-prompt' }, { type: 'approve-sent' }, { type: 'wallet-prompt' }, { type: 'sent', hash: '0xab' }, { type: 'confirmed', hash: '0xab', amount: 5n }] as FlowEvent[]) {
      s = flowStep('wrap', s, e);
      steps.push(s);
    }
    expect(steps.map((x) => x.stage)).toEqual(['checking', 'approve', 'approve', 'wallet', 'confirming', 'done']);
    expect(stageLabel(steps[1]!, 'QLED')).toBe('Step 1 of 2: approve $QLED in your wallet');
    expect(stageLabel(steps[2]!, 'QLED')).toBe('Step 1 of 2: waiting for the approval to confirm');
    expect(stageLabel(steps[3]!, 'QLED')).toBe('Step 2 of 2: confirm in your wallet');
    expect(stageLabel(steps[4]!, 'QLED')).toBe('Waiting for the chain to confirm…');
    expect(steps[5]).toEqual({ stage: 'done', hash: '0xab', amount: 5n });
    expect(stageLabel(steps[5]!, 'QLED')).toBeNull();
  });

  it('Keep private with the approval already in place goes straight to the wallet', () => {
    const s = run('wrap', [{ type: 'start' }, { type: 'wallet-prompt' }]);
    expect(s).toEqual({ stage: 'wallet', approved: false });
    expect(stageLabel(s, 'QLED')).toBe('Confirm in your wallet');
  });

  it('a wallet prompt while an approval is still in the wallet is ignored', () => {
    expect(run('wrap', [{ type: 'start' }, { type: 'approve-prompt' }, { type: 'wallet-prompt' }])).toEqual({ stage: 'approve', confirming: false });
  });

  it('Take out: the session signature, the wait for Inco’s signers (slow after a while), the wallet, the chain', () => {
    const s1 = run('unwrap', [{ type: 'start' }, { type: 'inco-wait' }]);
    expect(s1).toEqual({ stage: 'inco', slow: false });
    expect(stageLabel(s1, 'QLED')).toBe(HOLDER_COPY.steps.inco);
    const s2 = run('unwrap', [{ type: 'session-prompt' }], s1);
    expect(s2.stage).toBe('session');
    expect(stageLabel(s2, 'QLED')).toBe(HOLDER_COPY.steps.session);
    const s3 = run('unwrap', [{ type: 'signed' }, { type: 'inco-slow' }], s2);
    expect(s3).toEqual({ stage: 'inco', slow: true });
    expect(stageLabel(s3, 'QLED')).toBe(HOLDER_COPY.steps.incoSlow);
    const s4 = run('unwrap', [{ type: 'wallet-prompt' }, { type: 'sent', hash: '0xcd' }, { type: 'confirmed', hash: '0xcd', amount: 7n }], s3);
    expect(s4).toEqual({ stage: 'done', hash: '0xcd', amount: 7n });
  });

  it('Take out stops with a plain failure while Inco’s service does not answer, and never reaches done', () => {
    const s = run('unwrap', [{ type: 'start' }, { type: 'inco-wait' }, { type: 'inco-slow' }, { type: 'failed', problem }]);
    expect(s).toEqual({ stage: 'failed', problem });
    expect(isBusy(s)).toBe(false);
    // A late confirmation cannot turn a failure into done.
    expect(run('unwrap', [{ type: 'confirmed', hash: '0x01', amount: 1n }], s)).toBe(s);
  });

  it('Send privately: hiding the amount, the wallet, the chain', () => {
    const steps = [{ type: 'start' }, { type: 'encrypting' }, { type: 'wallet-prompt' }, { type: 'sent', hash: '0xef' }, { type: 'confirmed', hash: '0xef', amount: 3n }] as FlowEvent[];
    let s: FlowState = IDLE;
    const seen: string[] = [];
    for (const e of steps) {
      s = flowStep('send', s, e);
      seen.push(stageLabel(s, 'QLED') ?? s.stage);
    }
    expect(seen).toEqual([HOLDER_COPY.steps.checking, HOLDER_COPY.steps.encrypting, HOLDER_COPY.steps.wallet, HOLDER_COPY.steps.confirming, 'done']);
  });

  it('done is reachable only from a sent transaction', () => {
    for (const action of ['wrap', 'unwrap', 'send'] as const) {
      for (const before of [[], [{ type: 'start' }], [{ type: 'start' }, { type: 'wallet-prompt' }]] as FlowEvent[][]) {
        const s = run(action, [...before, { type: 'confirmed', hash: '0x01', amount: 1n }]);
        expect(s.stage).not.toBe('done');
      }
    }
  });

  it('each action ignores the steps of the others', () => {
    expect(run('wrap', [{ type: 'start' }, { type: 'inco-wait' }]).stage).toBe('checking');
    expect(run('wrap', [{ type: 'start' }, { type: 'encrypting' }]).stage).toBe('checking');
    expect(run('send', [{ type: 'start' }, { type: 'approve-prompt' }]).stage).toBe('checking');
    expect(run('send', [{ type: 'start' }, { type: 'session-prompt' }]).stage).toBe('checking');
    expect(run('unwrap', [{ type: 'start' }, { type: 'approve-prompt' }]).stage).toBe('checking');
  });

  it('starts, fails and resets only when it should', () => {
    const busy = run('wrap', [{ type: 'start' }, { type: 'wallet-prompt' }]);
    expect(flowStep('wrap', busy, { type: 'start' })).toBe(busy);
    expect(flowStep('wrap', busy, { type: 'reset' })).toBe(busy);
    expect(flowStep('wrap', IDLE, { type: 'failed', problem })).toBe(IDLE);
    const done = run('wrap', [{ type: 'sent', hash: '0x1' }, { type: 'confirmed', hash: '0x1', amount: 1n }], { stage: 'wallet', approved: false });
    expect(done.stage).toBe('done');
    expect(flowStep('wrap', done, { type: 'reset' })).toEqual(IDLE);
    expect(flowStep('wrap', done, { type: 'start' })).toEqual({ stage: 'checking' });
    expect(flowStep('wrap', done, { type: 'inco-slow' })).toBe(done);
  });
});

const ctx = (over: Partial<ProblemContext> = {}): ProblemContext => ({ action: 'wrap', symbol: 'QLED', chain: 'Base', me: ME, ...over });
const revert = (name: string, args: readonly unknown[] = []) => encodeErrorResult({ abi: incoPrivacyErrorsAbi, errorName: name as never, args: args as never });

describe('what went wrong, in plain words', () => {
  it('has a sentence of its own for every revert of the wrapper, the factory, the coin and the executor', () => {
    for (const e of incoPrivacyErrorsAbi) {
      const args = e.inputs.map((i) => (i.type === 'address' ? OTHER : i.type === 'bytes32' ? `0x${'0'.repeat(64)}` : 1n));
      const p = privacyProblem(revert(e.name, args), ctx());
      expect(p.code, e.name).toBe(e.name);
      // Every known error names something; only an unknown one would fall back to its bare name.
      if (!['ERC7984InvalidSender', 'ERC7984UnauthorizedSpender', 'ERC7984UnauthorizedUseOfEncryptedAmount', 'ERC7984TokenUnauthorizedUseOfEncryptedAmount', 'ERC7984UnauthorizedCaller'].includes(e.name)) {
        expect(p.kind, e.name).not.toBe('reverted');
      }
      expect(p.message).not.toMatch(/wrapper|cToken|handle|TEE|ciphertext/i);
    }
  });

  it('decodes a revert at any depth: raw data, a cause with data, a PrivacyRevert', () => {
    expect(privacyRevertOf(revert('EnforcedPause'))).toEqual({ errorName: 'EnforcedPause', args: [] });
    expect(privacyRevertOf(new Error('wallet said no', { cause: { data: revert('NoCheckpoint') } }))).toEqual({ errorName: 'NoCheckpoint', args: [] });
    expect(privacyRevertOf(new PrivacyRevert('AccountBlocklisted', [OTHER]))).toEqual({ errorName: 'AccountBlocklisted', args: [OTHER] });
    expect(privacyRevertOf(new Error('nothing here'))).toBeNull();
  });

  it('the blocklist: the holder, the recipient, or someone else', () => {
    expect(privacyProblem(revert('AccountBlocklisted', [ME]), ctx()).message).toBe(`${HOLDER_COPY.problems.blockedSelf} Nothing was sent.`);
    expect(privacyProblem(revert('AccountBlocklisted', [OTHER]), ctx({ action: 'send', recipient: OTHER })).message).toBe(`${HOLDER_COPY.problems.blockedRecipient} Nothing was sent.`);
    expect(privacyProblem(revert('AccountBlocklisted', [OTHER]), ctx()).message).toContain(OTHER);
    expect(privacyProblem(revert('AccountBlocklisted', [ME]), ctx()).kind).toBe('blocked');
  });

  it('Inco paused, Inco down, Inco still recording: each its own sentence, each worth another try', () => {
    expect(privacyProblem(revert('EnforcedPause'), ctx({ action: 'unwrap' }))).toMatchObject({ kind: 'paused', retry: true, message: 'Inco has paused private balances. Try again once it resumes. Nothing was sent.' });
    const quorum = Object.assign(new Error('cannot reach threshold of 2 responses'), { name: 'QuorumError' });
    expect(privacyProblem(quorum, ctx({ action: 'unwrap' }))).toMatchObject({ kind: 'inco-down', retry: true, message: 'Inco’s service did not answer. Try again in a few minutes. Nothing was sent.' });
    const sdk = (code: string) => Object.assign(new Error(code), { name: 'CTokenError', code });
    expect(privacyProblem(sdk('DECRYPT_FAILED'), ctx({ action: 'reveal' }))).toMatchObject({ kind: 'inco-down', message: HOLDER_COPY.problems.incoDown });
    expect(privacyProblem(sdk('BALANCE_PENDING'), ctx({ action: 'reveal' }))).toMatchObject({ kind: 'pending', message: HOLDER_COPY.problems.pending });
    expect(privacyProblem(sdk('WRONG_NETWORK'), ctx())).toMatchObject({ kind: 'wrong-chain', message: 'Switch your wallet to Base and try again.' });
  });

  it('Take out: a proof that says the balance is short, or a balance that changed meanwhile', () => {
    expect(privacyProblem(revert('UnexpectedDecryptedValue'), ctx({ action: 'unwrap' })).message).toBe('Your private balance is lower than that amount. Nothing was sent.');
    expect(privacyProblem(revert('BalanceMayHaveDecreased'), ctx({ action: 'unwrap' }))).toMatchObject({ kind: 'changed', retry: true });
    expect(privacyProblem(revert('NoCheckpoint'), ctx({ action: 'unwrap' })).kind).toBe('no-balance');
  });

  it('a declined wallet prompt is the holder’s choice, and nothing was sent', () => {
    const declined = Object.assign(new Error('User rejected the request.'), { code: 4001 });
    expect(isRejection(declined)).toBe(true);
    expect(isRejection(new Error('x', { cause: { name: 'UserRejectedRequestError' } }))).toBe(true);
    expect(privacyProblem(declined, ctx({ sent: true })).message).toBe('You declined in your wallet. Nothing was sent.');
  });

  it('after the transaction left the wallet, a failure says the balances did not change', () => {
    expect(privacyProblem(revert('ERC20InsufficientBalance', [ME, 1n, 2n]), ctx({ sent: true })).message).toBe('Your wallet holds less $QLED than that. Your balances did not change.');
    expect(privacyProblem(new Error('Transaction reverted'), ctx({ sent: true })).message).toBe('The transaction failed on chain. Your balances did not change.');
    expect(privacyProblem(Object.assign(new Error('reverted'), { name: 'CTokenError', code: 'TX_REVERTED' }), ctx({ action: 'send', sent: true })).message).toBe('The transaction failed on chain. Your balances did not change.');
  });

  it('gas, the network and the approval', () => {
    expect(privacyProblem(new Error('insufficient funds for gas * price + value'), ctx()).kind).toBe('gas');
    expect(privacyProblem(new Error('Failed to fetch'), ctx()).kind).toBe('network');
    expect(privacyProblem(revert('ERC20InsufficientAllowance', [WRAPPER, 0n, 1n]), ctx())).toMatchObject({ kind: 'allowance', retry: true });
  });
});

describe('Inco’s fee', () => {
  it('shows only where an amount is hidden: a private send', () => {
    expect(ENCRYPTED_INPUTS).toEqual({ wrap: 0, unwrap: 0, send: 1 });
    expect(feeLine('wrap', 1_000_000_000_000n)).toBeNull();
    expect(feeLine('unwrap', 1_000_000_000_000n)).toBeNull();
    expect(feeLine('send', 1_000_000_000_000n)).toBe('Inco’s fee for hiding the amount: 0.000001 ETH, plus the network fee.');
    expect(feeLine('send', null)).toBe(HOLDER_COPY.feeUnread);
  });

  it('is never rounded to zero', () => {
    expect(feeEth(1n)).toBe('0.000000000000000001');
    expect(feeEth(MOCK_INCO_FEE)).toBe('0.000001');
  });
});

const activity = (over: Partial<WalletPrivacyActivity>): WalletPrivacyActivity => ({
  id: 'x-0',
  coin: COIN,
  wrapper: WRAPPER,
  kind: 'wrap',
  account: ME,
  counterparty: ME,
  amount: parseEther('25000').toString(),
  handle: null,
  amountPublic: true,
  disclosed: false,
  txFrom: ME,
  timestamp: 1_764_700_000,
  blockNumber: '1',
  logIndex: 0,
  txHash: '0x01',
  role: 'wrapped',
  ...over,
});

describe('the wallet page’s data', () => {
  const w: WalletPrivacy = {
    address: ME,
    readAt: 1,
    coins: [
      {
        coin: { id: COIN, name: 'Quiet Ledger', symbol: 'QLED', image: '', priceUsd: 0.0002, pairedSymbol: 'ETH', privacyWrapper: WRAPPER, privacyVault: null },
        balance: parseEther('975000').toString(),
        wrappedIn: parseEther('25000').toString(),
        unwrappedOut: parseEther('1000').toString(),
        wraps: 1,
        unwraps: 1,
        transfersOut: 2,
        transfersIn: 1,
        privateSends: true,
        firstAt: 1,
        lastAt: 2,
      },
    ],
    history: {
      items: [
        activity({}),
        activity({ id: 'p', role: 'paid', account: OTHER, counterparty: ME }),
        activity({ id: 'u', kind: 'unwrap', role: 'unwrapped', amount: parseEther('1000').toString() }),
        activity({ id: 'u2', kind: 'unwrap', role: 'received', account: OTHER, counterparty: ME, amount: parseEther('10').toString() }),
        activity({ id: 's', kind: 'transfer', role: 'sent', counterparty: OTHER, amount: null, amountPublic: false, handle: `0x${'ab'.repeat(32)}` }),
        activity({ id: 'r', kind: 'transfer', role: 'received', account: OTHER, counterparty: ME, amount: null, amountPublic: false }),
        activity({ id: 'd', kind: 'transfer', role: 'received', account: OTHER, counterparty: ME, amount: parseEther('3').toString(), amountPublic: true, disclosed: true }),
      ],
      pageInfo: { endCursor: null, hasNextPage: false },
    },
  };

  it('shows each coin’s public totals: moved in, taken out, private sends, and the wallet’s own balance', () => {
    expect(walletCoinRows(w)).toEqual([
      expect.objectContaining({ symbol: 'QLED', wrapper: WRAPPER, movedIn: '25,000 $QLED', takenOut: '1,000 $QLED', privateSends: '2 sent · 1 received', sent: 2, received: 1, publicBalance: '975,000 $QLED' }),
    ]);
  });

  it('shows amounts where the chain does, and “hidden” for a private send', () => {
    const rows = walletHistoryRows(w);
    expect(rows.map((r) => [r.label, r.amount])).toEqual([
      ['Kept private', '25,000 $QLED'],
      ['Moved into 0x2222…2222’s private balance', '25,000 $QLED'],
      ['Took out', '1,000 $QLED'],
      ['Taken out to this wallet by 0x2222…2222', '10 $QLED'],
      ['Sent privately to 0x2222…2222', 'hidden'],
      ['Received privately from 0x2222…2222', 'hidden'],
      ['Received privately from 0x2222…2222', '3 $QLED'],
    ]);
    expect(rows.filter((r) => r.hidden).map((r) => r.id)).toEqual(['s', 'r']);
    expect(rows.find((r) => r.id === 'd')?.madePublic).toBe(true);
    // Nothing of an encrypted amount's reference is shown as an amount.
    expect(rows.find((r) => r.id === 's')?.amount).toBe('hidden');
  });

  it('names the other party of each row from the address’s side', () => {
    expect(otherParty({ account: ME, counterparty: OTHER, role: 'sent' })).toBe(OTHER);
    expect(otherParty({ account: OTHER, counterparty: ME, role: 'received' })).toBe(OTHER);
    expect(otherParty({ account: OTHER, counterparty: ME, role: 'paid' })).toBe(OTHER);
    expect(otherParty({ account: ME, counterparty: ME, role: null })).toBeNull();
    expect(historyLabel({ kind: 'wrap', account: ME, counterparty: OTHER, role: 'wrapped' })).toBe('Moved into this private balance by 0x2222…2222');
    expect(historyLabel({ kind: 'unwrap', account: ME, counterparty: OTHER, role: 'unwrapped' })).toBe('Took out to 0x2222…2222');
  });

  it('only the connected owner’s own page can show private balances', () => {
    expect(isOwnWallet(ME, ME.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(isOwnWallet(ME, OTHER)).toBe(false);
    expect(isOwnWallet(ME, undefined)).toBe(false);
    expect(isOwnWallet(undefined, ME)).toBe(false);
  });
});

describe('mock mode', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const finish = async <T>(p: Promise<T>) => {
    const done = p.then(
      (v) => ({ v }),
      (e: unknown) => ({ e }),
    );
    await vi.runAllTimersAsync();
    return done;
  };
  const quiet = mockCoins.list({ privacy: true }, null, 100).items.find((c) => c.symbol === 'QLED')!;
  const who = '0x000000000000000000000000000000000000a001' as Address;

  it('every account starts with a past: coins kept private, a private send each way', () => {
    const page = mockPrivate.wallet(who);
    expect(page.coins.map((c) => c.coin.symbol)).toEqual(expect.arrayContaining(['QLED', 'NOTE']));
    const rows = walletHistoryRows(page);
    expect(rows.some((r) => r.label === 'Kept private' && r.amount === '25,000 $QLED')).toBe(true);
    expect(rows.filter((r) => r.hidden).length).toBe(2);
  });

  it('Keep private asks for an approval once, moves the balance and the coin’s totals, and ends on confirmed', async () => {
    const before = mockCoins.detail(quiet.id)!.privacy;
    const events: FlowEvent[] = [];
    await finish(mockPrivate.wrap(quiet.id, who, parseEther('100'), (e) => events.push(e)));
    expect(events.map((e) => e.type)).toEqual(['approve-prompt', 'approve-sent', 'wallet-prompt', 'sent', 'confirmed']);
    const after = mockCoins.detail(quiet.id)!.privacy;
    expect(after.wraps).toBe(before.wraps + 1);
    expect(BigInt(after.wrappedTotal) - BigInt(before.wrappedTotal)).toBe(parseEther('100'));
    const shown = await finish(mockPrivate.reveal([quiet.id], who));
    expect('v' in shown && shown.v.get(quiet.id.toLowerCase())).toBe(parseEther('20100'));
  });

  it('Take out waits for Inco’s signers, and refuses more than the private balance', async () => {
    const events: FlowEvent[] = [];
    const r = await finish(mockPrivate.unwrap(quiet.id, who, parseEther('999999'), (e) => events.push(e)));
    expect('e' in r && privacyProblem(r.e, ctx({ action: 'unwrap' })).kind).toBe('balance-low');
    expect(events.map((e) => e.type)).toContain('inco-wait');
    expect(events.map((e) => e.type)).not.toContain('confirmed');
  });

  it('Send privately to an address Inco refuses stops before anything is sent', async () => {
    const events: FlowEvent[] = [];
    const r = await finish(mockPrivate.send(quiet.id, who, MOCK_REFUSED_ADDRESS, parseEther('1'), (e) => events.push(e)));
    expect('e' in r && privacyProblem(r.e, ctx({ action: 'send', recipient: MOCK_REFUSED_ADDRESS })).message).toBe(`${HOLDER_COPY.problems.blockedRecipient} Nothing was sent.`);
    expect(events).toEqual([]);
  });

  it('reads like the chain would: the wallet’s balance, the fee, not paused, not refused', () => {
    expect(mockPrivate.reads(quiet.id, who)).toMatchObject({ fee: MOCK_INCO_FEE, paused: false, blocked: false });
    expect(mockPrivate.reads(quiet.id, MOCK_REFUSED_ADDRESS).blocked).toBe(true);
    expect(zeroAddress).toBe('0x0000000000000000000000000000000000000000');
  });
});

/** Every string of the holder's copy, with sample arguments for the sentences that take some. */
function copyStrings(): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'function') out.push(String((v as (...a: string[]) => unknown)('1,000', 'QLED', '0x2222…2222')));
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(HOLDER_COPY);
  walk(PRIVACY_COPY);
  return out;
}

describe('the holder’s copy', () => {
  const all = copyStrings();

  it('uses plain words: no internal names of the parts', () => {
    for (const s of all) expect(s, s).not.toMatch(/wrapper|cToken|\bhandle\b|\bTEE\b|ciphertext|encrypted input|session key|attest|covalidator|unwrap|\bwrap\b|shield/i);
  });

  it('has no slogan-style negations, no launchpad names, and calls the experiment an experiment', () => {
    for (const s of all) {
      expect(s, s).not.toMatch(/\bNo [a-z]+\. No [a-z]+\./i);
      expect(s, s).not.toMatch(/anonymous|untraceable/i);
      expect(s, s).not.toMatch(/clanker|pump\.fun|privacycash|bankr/i);
    }
    expect(HOLDER_COPY.experiment).toBe('Private balances are an experiment.');
  });

  it('says plainly that Inco can see a private balance, and what of a send is public', () => {
    expect(HOLDER_COPY.balanceWhoSees).toMatch(/Inco.*can see it/);
    expect(HOLDER_COPY.sendPublic).toBe('The amount stays hidden. Your address and the recipient’s are public.');
    expect(HOLDER_COPY.wrapPublic).toMatch(/public on chain/);
    expect(HOLDER_COPY.unwrapPublic).toMatch(/public on chain/);
  });
});

/** Every source file of the web app, without node_modules and build output. */
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe('Inco’s SDK', () => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const files = ['app', 'components', 'lib'].flatMap((d) => sources(path.join(root, d)));

  it('is imported by one file only, and that file only ever by import(), so no page carries it until it is used', () => {
    const sdk = files.filter((f) => /from ['"]@inco\//.test(readFileSync(f, 'utf8')));
    expect(sdk.map((f) => path.relative(root, f))).toEqual(['lib/coins/private/inco.ts']);
    const statics = files.filter((f) => /^import[^;]*from ['"][^'"]*private\/inco['"]|^import[^;]*from ['"]\.\/inco['"]/m.test(readFileSync(f, 'utf8')));
    expect(statics.map((f) => path.relative(root, f))).toEqual([]);
    expect(readFileSync(path.join(root, 'lib/coins/private/use-private.ts'), 'utf8')).toContain("import('./inco')");
  });
});
