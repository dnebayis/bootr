// A coin's private version: Inco's cToken wrapper, one contract per coin, created by Inco's `WrapperFactory` (Base:
// 0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8) and recorded for a coin by `BootrCoinLauncher.PrivacyEnabled`
// (docs/design/private-launches.md section 3). Written from the event and function declarations of the wrapper's
// verified source (Sourcify exact match of the implementation 0x6D8Dee9416219D2Aeb83967ba093D1C76bC89b75, read
// 2026-12-01: `IIncoERC7984`, `IIncoERC7984Burnable`, `IIncoERC7984ERC20Wrapper`, `ICTokenWrapper`); only the ABI, none of
// the code. `euint256` and `ebool` are `bytes32` handles of encrypted values. The topics and the decoding are pinned
// against real logs of the live cUSDC wrapper 0xFf49729d315d923739A6c3dD72fDdf1F97a58647 (src/lib/privacy.test.ts).
//
// What the logs say (checked on those receipts):
// - `wrap(to, amount)` moves `amount` of the coin from the caller to Inco's shared vault (the coin's own `Transfer`,
//   amount in the clear) and mints: `ConfidentialTransfer(from = 0x0, to, handle)`. There is no "Wrapped" event.
// - `unwrap(to, amount, …)` burns: `ConfidentialTransfer(from, to = 0x0, handle)`, `Burn(from, value, success)`, the
//   vault pays the coin out (the coin's `Transfer`), then `Unwrapped(from, to, amount)`, amount in the clear.
// - a private send is one `ConfidentialTransfer(from, to, handle)`: both addresses are public, the amount is not.
// - `AmountDisclosed(handle, amount)` makes one encrypted amount public, when someone with access chooses to.

/** The wrapper's events and the views the indexer reads. */
export const PrivacyWrapperAbi = [
  {
    type: 'event',
    name: 'ConfidentialTransfer',
    anonymous: false,
    inputs: [
      { name: 'from', type: 'address', indexed: true, internalType: 'address' },
      { name: 'to', type: 'address', indexed: true, internalType: 'address' },
      { name: 'amount', type: 'bytes32', indexed: true, internalType: 'euint256' },
    ],
  },
  {
    type: 'event',
    name: 'Unwrapped',
    anonymous: false,
    inputs: [
      { name: 'from', type: 'address', indexed: true, internalType: 'address' },
      { name: 'to', type: 'address', indexed: true, internalType: 'address' },
      { name: 'amount', type: 'uint256', indexed: false, internalType: 'uint256' },
    ],
  },
  {
    type: 'event',
    name: 'Burn',
    anonymous: false,
    inputs: [
      { name: 'from', type: 'address', indexed: true, internalType: 'address' },
      { name: 'value', type: 'uint256', indexed: false, internalType: 'uint256' },
      { name: 'success', type: 'bytes32', indexed: true, internalType: 'ebool' },
    ],
  },
  {
    type: 'event',
    name: 'AmountDisclosed',
    anonymous: false,
    inputs: [
      { name: 'encryptedAmount', type: 'bytes32', indexed: true, internalType: 'euint256' },
      { name: 'amount', type: 'uint256', indexed: false, internalType: 'uint256' },
    ],
  },
  {
    type: 'event',
    name: 'OperatorSet',
    anonymous: false,
    inputs: [
      { name: 'holder', type: 'address', indexed: true, internalType: 'address' },
      { name: 'operator', type: 'address', indexed: true, internalType: 'address' },
      { name: 'until', type: 'uint48', indexed: false, internalType: 'uint48' },
    ],
  },
  { type: 'function', name: 'underlying', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address', internalType: 'address' }] },
  { type: 'function', name: 'commonVault', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address', internalType: 'address' }] },
  { type: 'function', name: 'wrapperFactory', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address', internalType: 'address' }] },
  { type: 'function', name: 'inferredTotalSupply', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint256', internalType: 'uint256' }] },
] as const;
