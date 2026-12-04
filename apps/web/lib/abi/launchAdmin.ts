/**
 * The owner's side of Bootr's launch factory and the fee escrow, for the admin console and the coin page's Withdraw,
 * declared by hand from packages/launch-factory/src (`TaxRWAERC20LaunchpadFactory.sol`, `TaxLaunchpadFactoryCore.sol`,
 * OpenZeppelin's `Ownable2Step`, `FeeEscrow.sol`). The views the launch form reads stay in lib/abi/launchSuite.ts.
 */

/** The factory's roles and the start-tick registry; `acceptOwnership` is the one write the console sends to it. */
export const launchFactoryAdminAbi = [
  { type: 'function', name: 'owner', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'pendingOwner', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'priceUpdater', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'launchCreationEnabled', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'tickSpacing', stateMutability: 'view', inputs: [], outputs: [{ type: 'int24' }] },
  { type: 'function', name: 'quoteRevision', stateMutability: 'view', inputs: [{ name: 'quoteToken', type: 'address' }], outputs: [{ type: 'uint64' }] },
  { type: 'function', name: 'acceptOwnership', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'error', name: 'OwnableUnauthorizedAccount', inputs: [{ name: 'account', type: 'address' }] },
  { type: 'error', name: 'OwnableInvalidOwner', inputs: [{ name: 'owner', type: 'address' }] },
  { type: 'error', name: 'ReentrancyGuardReentrantCall', inputs: [] },
] as const;

/**
 * Bootr's fee escrow (`FeeEscrow.sol`): `owed(recipient, currency)` is one balance per recipient and currency across
 * every coin of the factory (the zero address is native ETH). `claimFor(recipient, currency)` may be sent by anyone and
 * always pays all of it to `recipient`; `claimTo(currency, destination)` pays the caller's own balance elsewhere. Both
 * revert `NothingToClaim` on a zero balance. The payout leaves through the PoolManager's `take`, whose transfer errors
 * are listed so a recipient that cannot receive gets a sentence of its own.
 */
export const launchFeeEscrowAbi = [
  {
    type: 'function',
    name: 'owed',
    stateMutability: 'view',
    inputs: [
      { name: 'recipient', type: 'address' },
      { name: 'currency', type: 'address' },
    ],
    outputs: [{ name: 'claimableAmount', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'claimFor',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'recipient', type: 'address' },
      { name: 'currency', type: 'address' },
    ],
    outputs: [],
  },
  { type: 'error', name: 'NothingToClaim', inputs: [] },
  { type: 'error', name: 'ZeroDestination', inputs: [] },
  { type: 'error', name: 'ZeroAddress', inputs: [] },
  { type: 'error', name: 'NotHook', inputs: [] },
  { type: 'error', name: 'NotPoolManager', inputs: [] },
  { type: 'error', name: 'ReentrancyGuardReentrantCall', inputs: [] },
  // Uniswap v4's PoolManager, on the payout
  { type: 'error', name: 'NativeTransferFailed', inputs: [] },
  { type: 'error', name: 'ERC20TransferFailed', inputs: [] },
  {
    type: 'error',
    name: 'WrappedError',
    inputs: [
      { name: 'target', type: 'address' },
      { name: 'selector', type: 'bytes4' },
      { name: 'reason', type: 'bytes' },
      { name: 'details', type: 'bytes' },
    ],
  },
] as const;
