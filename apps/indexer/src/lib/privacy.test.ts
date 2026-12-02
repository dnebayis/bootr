/**
 * A privacy wrapper's events, decoded from real logs: three transactions of the live cUSDC wrapper
 * 0xFf49729d315d923739A6c3dD72fDdf1F97a58647 on Base (Inco's wrapper of USDC, the same contract every coin with privacy
 * gets), saved on 2026-12-02 in test/fixtures/privacy-wrapper-receipts.json: a wrap, a private send and an unwrap, all by
 * one account within three minutes.
 */
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import receipts from '../../test/fixtures/privacy-wrapper-receipts.json';
import type { AnyLog } from './coin-launch';
import { confidentialMove, decodeWrapperEvent, decodeWrapperLog, PRIVACY_TOPICS, wrapDeposit } from './privacy';

const WRAPPER = '0xff49729d315d923739a6c3dd72fddf1f97a58647';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
/** Inco's shared vault: every wrapper's coins sit here. */
const VAULT = '0x35a38efec618cd1924cbf4fb84be187323fa7e55';
const ZERO = '0x0000000000000000000000000000000000000000';
const ACCOUNT = '0xac20bfac11f47c870b5d7c6723ff2114dee2bb9c';
const FRIEND = '0x7f0b7b7b8a20fb817b2943fa7206be83053f07c6';
const AMOUNT = 579_333_586n; // 579.333586 USDC

type Log = AnyLog & { logIndex: number };
const logsOf = (r: { logs: unknown[] }) => r.logs as Log[];
const wrapperEvents = (r: { logs: unknown[] }) => logsOf(r).flatMap((l) => (l.address === WRAPPER ? [{ logIndex: l.logIndex, ...decodeWrapperLog(l)! }] : []));

describe('topics of the wrapper', () => {
  it('are the ones on chain', () => {
    expect(PRIVACY_TOPICS).toEqual({
      ConfidentialTransfer: '0x67500e8d0ed826d2194f514dd0d8124f35648ab6e3fb5e6ed867134cffe661e9',
      Unwrapped: '0x742cbb4a6bddd5e23aa0c14356065c236bdbc921cddb7f1f763161eb2030f3ef',
      Burn: '0xc6c4132f6250531f66c30d176444d900432e0ff7bb9e3e4ef8c8b33670218419',
      AmountDisclosed: '0xa6c96fecfa9a02a37fe3ea97f26fd2443f70bc3393be0489ee62bce1cc660ccd',
      OperatorSet: '0x921a218a75d18e8ec5704851e6b234a85725b21a2521ce889622c35dedc1fa12',
    });
  });

  it('the wrapper’s own logs in the three receipts carry exactly three of them, and every one decodes', () => {
    const all = Object.values(receipts).flatMap((r) => logsOf(r).filter((l) => l.address === WRAPPER));
    expect(new Set(all.map((l) => l.topics[0]))).toEqual(new Set([PRIVACY_TOPICS.ConfidentialTransfer, PRIVACY_TOPICS.Burn, PRIVACY_TOPICS.Unwrapped]));
    expect(all.map((l) => decodeWrapperLog(l)).every((e) => e !== null)).toBe(true);
    // A log of another contract in the same receipts is not a wrapper event.
    expect(decodeWrapperLog(logsOf(receipts.wrap).find((l) => l.address === USDC)!)).toBeNull();
  });
});

describe('a wrap (tx 0x8a0fcf88…f67b)', () => {
  const r = receipts.wrap;

  it('is one mint from the wrapper: the recipient and an encrypted reference, no amount', () => {
    expect(wrapperEvents(r)).toEqual([
      { logIndex: 31, eventName: 'ConfidentialTransfer', move: 'wrap', from: ZERO, to: ACCOUNT, handle: '0xcea8949a9221a31939c51464358787f55bedde519dbc0a6be397275888870800' },
    ]);
    // All three arguments are indexed: the log has no data at all.
    expect(logsOf(r).find((l) => l.logIndex === 31)!.data).toBe('0x');
  });

  it('has its amount in the clear in the coin’s own transfer into the vault, just before the mint', () => {
    expect(wrapDeposit(logsOf(r), { coin: USDC, vault: VAULT, mintLogIndex: 31 })).toEqual({ payer: ACCOUNT, amount: AMOUNT, logIndex: 17 });
    // Without the vault's address the nearest transfer of the coin before the mint is the same one.
    expect(wrapDeposit(logsOf(r), { coin: USDC, vault: null, mintLogIndex: 31 })).toEqual({ payer: ACCOUNT, amount: AMOUNT, logIndex: 17 });
  });

  it('takes the transfer right before the mint, never one after it, to another address or of another token', () => {
    const transfer = logsOf(r).find((l) => l.logIndex === 17)!;
    const early = { ...transfer, logIndex: 5, data: `0x${'0'.repeat(63)}7` as Hex };
    const late = { ...transfer, logIndex: 40, data: `0x${'0'.repeat(63)}9` as Hex };
    expect(wrapDeposit([early, ...logsOf(r), late], { coin: USDC, vault: VAULT, mintLogIndex: 31 })!.logIndex).toBe(17);
    // A second wrap in the same transaction, with its own deposit at 40 and mint at 45: each mint its own transfer.
    expect(wrapDeposit([...logsOf(r), late], { coin: USDC, vault: VAULT, mintLogIndex: 45 })).toEqual({ payer: ACCOUNT, amount: 9n, logIndex: 40 });
    expect(wrapDeposit(logsOf(r), { coin: USDC, vault: WRAPPER, mintLogIndex: 31 })).toBeNull();
    expect(wrapDeposit(logsOf(r), { coin: WRAPPER, vault: VAULT, mintLogIndex: 31 })).toBeNull();
    expect(wrapDeposit(logsOf(r), { coin: USDC, vault: VAULT, mintLogIndex: 17 })).toBeNull();
  });
});

describe('a private send (tx 0xfe11073a…98fb)', () => {
  const r = receipts.privateTransfer;

  it('says who sent to whom, and nothing about how much', () => {
    expect(wrapperEvents(r)).toEqual([
      { logIndex: 33, eventName: 'ConfidentialTransfer', move: 'transfer', from: ACCOUNT, to: FRIEND, handle: '0x81f233f8399d0ee13add077e613ad8db6429ad6372377e77ff62e21fe4f20800' },
    ]);
    // No amount in the log, and no transfer of the coin anywhere in the receipt to take one from.
    expect(logsOf(r).find((l) => l.logIndex === 33)!.data).toBe('0x');
    expect(logsOf(r).some((l) => l.address === USDC)).toBe(false);
    expect(wrapDeposit(logsOf(r), { coin: USDC, vault: VAULT, mintLogIndex: 33 })).toBeNull();
  });
});

describe('an unwrap (tx 0xb4e7cc12…5eaf)', () => {
  const r = receipts.unwrap;

  it('is a burn, then the amount in the clear twice: Burn and Unwrapped, with the recipient of the coins', () => {
    expect(wrapperEvents(r)).toEqual([
      { logIndex: 32, eventName: 'ConfidentialTransfer', move: 'burn', from: ACCOUNT, to: ZERO, handle: '0xc3317c6e9c74e2b70d441cb777ae451d4c43000a3a90f54533cd086a4ece0800' },
      { logIndex: 36, eventName: 'Burn', from: ACCOUNT, amount: AMOUNT, success: '0x8683a9138376595de501a637f7553419b40551470b1b7a75384ac0f6f9c10000' },
      { logIndex: 38, eventName: 'Unwrapped', from: ACCOUNT, to: ACCOUNT, amount: AMOUNT },
    ]);
  });

  it('pays the same amount out of the vault in the coin’s own transfer', () => {
    const payout = logsOf(r).find((l) => l.logIndex === 37)!;
    expect(payout.address).toBe(USDC);
    expect(`0x${payout.topics[1]!.slice(26)}`).toBe(VAULT);
    expect(`0x${payout.topics[2]!.slice(26)}`).toBe(ACCOUNT);
    expect(BigInt(payout.data)).toBe(AMOUNT);
  });

  it('shows why wrapped less unwrapped is not a balance: this account wrapped 579.33, sent some away privately and unwrapped 579.33', () => {
    const wrapped = wrapDeposit(logsOf(receipts.wrap), { coin: USDC, vault: VAULT, mintLogIndex: 31 })!.amount;
    const unwrapped = (wrapperEvents(r)[2] as { amount: bigint }).amount;
    expect(wrapped - unwrapped).toBe(0n);
    expect(receipts.wrap.timestamp < receipts.privateTransfer.timestamp && receipts.privateTransfer.timestamp < r.timestamp).toBe(true);
  });
});

describe('decoding by event name', () => {
  it('classifies a confidential transfer by its zero side', () => {
    expect(confidentialMove(ZERO, ACCOUNT)).toBe('wrap');
    expect(confidentialMove(ACCOUNT, ZERO)).toBe('burn');
    expect(confidentialMove(ACCOUNT, FRIEND)).toBe('transfer');
  });

  it('reads a disclosure and ignores what it does not know', () => {
    const handle = `0x${'ab'.repeat(32)}`;
    expect(decodeWrapperEvent('AmountDisclosed', { encryptedAmount: handle, amount: 5n })).toEqual({ eventName: 'AmountDisclosed', handle, amount: 5n });
    expect(decodeWrapperEvent('OperatorSet', { holder: ACCOUNT, operator: FRIEND, until: 1 })).toBeNull();
  });
});
