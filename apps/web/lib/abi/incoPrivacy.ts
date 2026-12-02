/**
 * The few parts of Inco's contracts the coin page calls directly (docs/design/private-launches.md section 3): a coin's
 * private version (one wrapper contract per coin, `IncoERC7984`), the wrapper factory that holds the shared pause and
 * blocklist, and the executor that prices an encrypted input. Declared by hand from Inco's verified interfaces (the
 * `ICTokenWrapper`, `IIncoERC7984*`, `IWrapperFactory` and `IBlocklist` files, MIT) and checked on Base on 2026-12-03;
 * nothing of their code is copied. Everything else (encryption, the balance reading, the take-out proof) goes through
 * Inco's SDK, loaded only when a holder uses it (lib/coins/private/inco.ts).
 */
import type { Address } from 'viem';

/** Inco's wrapper factory, its vault and its executor: the same addresses on Base and Base Sepolia (Inco's SDK config). */
export const INCO_WRAPPER_FACTORY: Address = '0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8';
export const INCO_VAULT: Address = '0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55';
export const INCO_EXECUTOR: Address = '0x4b9911b0191B0b6a6eA8F2Ed562e20Cff5AC8624';

/** Every revert a holder's own call can meet, from the wrapper, the factory behind it, the coin and the executor. */
export const incoPrivacyErrorsAbi = [
  // the wrapper (ICTokenWrapper, IIncoERC7984, IIncoERC7984Burnable)
  { type: 'error', name: 'ZeroAmount', inputs: [] },
  { type: 'error', name: 'ERC7984InvalidReceiver', inputs: [{ name: 'receiver', type: 'address' }] },
  { type: 'error', name: 'ERC7984InvalidSender', inputs: [{ name: 'sender', type: 'address' }] },
  { type: 'error', name: 'ERC7984UnauthorizedSpender', inputs: [{ name: 'holder', type: 'address' }, { name: 'spender', type: 'address' }] },
  { type: 'error', name: 'ERC7984AccountUninitialized', inputs: [{ name: 'holder', type: 'address' }] },
  { type: 'error', name: 'ERC7984UnauthorizedUseOfEncryptedAmount', inputs: [{ name: 'amount', type: 'bytes32' }, { name: 'user', type: 'address' }] },
  { type: 'error', name: 'ERC7984TokenUnauthorizedUseOfEncryptedAmount', inputs: [{ name: 'amount', type: 'bytes32' }] },
  { type: 'error', name: 'ERC7984UnauthorizedCaller', inputs: [{ name: 'caller', type: 'address' }] },
  { type: 'error', name: 'ERC7984InvalidDecryptionAttestation', inputs: [] },
  { type: 'error', name: 'ERC7984InsufficientFeePayment', inputs: [{ name: 'required', type: 'uint256' }, { name: 'provided', type: 'uint256' }] },
  { type: 'error', name: 'BalanceMayHaveDecreased', inputs: [] },
  { type: 'error', name: 'NoCheckpoint', inputs: [] },
  { type: 'error', name: 'InvalidSignature', inputs: [] },
  { type: 'error', name: 'HandleMismatch', inputs: [] },
  { type: 'error', name: 'UnexpectedDecryptedValue', inputs: [] },
  // the wrapper factory: the shared blocklist and pause (IWrapperFactory, OpenZeppelin Pausable)
  { type: 'error', name: 'AccountBlocklisted', inputs: [{ name: 'account', type: 'address' }] },
  { type: 'error', name: 'EnforcedPause', inputs: [] },
  // the coin (OpenZeppelin ERC-20 and SafeERC20)
  { type: 'error', name: 'ERC20InsufficientBalance', inputs: [{ name: 'sender', type: 'address' }, { name: 'balance', type: 'uint256' }, { name: 'needed', type: 'uint256' }] },
  { type: 'error', name: 'ERC20InsufficientAllowance', inputs: [{ name: 'spender', type: 'address' }, { name: 'allowance', type: 'uint256' }, { name: 'needed', type: 'uint256' }] },
  { type: 'error', name: 'SafeERC20FailedOperation', inputs: [{ name: 'token', type: 'address' }] },
  // the executor's fee
  { type: 'error', name: 'FeeNotPaid', inputs: [] },
] as const;

/** A coin's private version: moving coins in (`wrap`), and the handle of a holder's encrypted balance. */
export const privacyWrapperAbi = [
  { type: 'function', name: 'wrap', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'confidentialBalanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'underlying', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  ...incoPrivacyErrorsAbi,
] as const;

/** The factory's view checks: `requireNotBlocked` and `requireTransferAllowed` revert with `AccountBlocklisted` or `EnforcedPause`. */
export const incoWrapperFactoryAbi = [
  { type: 'function', name: 'paused', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'requireNotBlocked', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [] },
  { type: 'function', name: 'requireTransferAllowed', stateMutability: 'view', inputs: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }], outputs: [] },
  { type: 'function', name: 'getWrapper', stateMutability: 'view', inputs: [{ name: 'erc20', type: 'address' }], outputs: [{ type: 'address' }] },
  ...incoPrivacyErrorsAbi,
] as const;

/** The fee per encrypted input, in wei (1e12 on Base on 2026-12-03). */
export const incoExecutorAbi = [{ type: 'function', name: 'getFee', stateMutability: 'pure', inputs: [], outputs: [{ type: 'uint256' }] }] as const;
