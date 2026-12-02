/**
 * The parts of Bootr's launch factory suite the web reads for coins without an agent, written from
 * packages/contracts/src/interfaces/ILaunchFactory.sol (`ILaunchFactory`, `ILaunchHook`, `ILaunchToken`). The factory's
 * address is never configured: it is the launcher's `factory()`, and the hook its `hook()`.
 */

const TAX_POLICY = {
  type: 'tuple',
  components: [
    {
      name: 'taxFeeBounds',
      type: 'tuple',
      components: [
        { name: 'minimumBuyTaxRate', type: 'uint32' },
        { name: 'maximumBuyTaxRate', type: 'uint32' },
        { name: 'minimumSellTaxRate', type: 'uint32' },
        { name: 'maximumSellTaxRate', type: 'uint32' },
      ],
    },
    {
      name: 'protocolFeeConfiguration',
      type: 'tuple',
      components: [
        { name: 'protocolTaxShare', type: 'uint32' },
        { name: 'minimumProtocolFeeRate', type: 'uint32' },
        { name: 'maximumProtocolFeeRate', type: 'uint32' },
        { name: 'protocolFeeRecipient', type: 'address' },
      ],
    },
    {
      name: 'antiSnipeConfiguration',
      type: 'tuple',
      components: [
        { name: 'startTotalFeeRate', type: 'uint32' },
        { name: 'windowSeconds', type: 'uint32' },
      ],
    },
    { name: 'minimumDividendHoldingRequirement', type: 'uint256' },
  ],
} as const;

/** The factory's views and its own reverts, which reach the creator through the launcher. */
export const launchFactoryAbi = [
  {
    type: 'function',
    name: 'quoteConfig',
    stateMutability: 'view',
    inputs: [{ name: 'quoteToken', type: 'address' }],
    outputs: [
      { name: 'registered', type: 'bool' },
      { name: 'quoteDecimals', type: 'uint8' },
      { name: 'startTickToken0Frame', type: 'int24' },
    ],
  },
  { type: 'function', name: 'TOKEN_ADDRESS_SUFFIX', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint16' }] },
  /** Bumped by every policy, tick-spacing, native-fee or pair change; the creator pins it (`expectedConfigVersion`). */
  { type: 'function', name: 'configVersion', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
  { type: 'function', name: 'nativeLaunchFee', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'launchSupply', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'launchCreationEnabled', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'launchBuyAdapter', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'tokenDeployer', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'taxPolicy', stateMutability: 'view', inputs: [], outputs: [TAX_POLICY] },
  {
    type: 'error',
    name: 'StaleConfig',
    inputs: [
      { name: 'expectedConfigVersion', type: 'uint64' },
      { name: 'actualConfigVersion', type: 'uint64' },
    ],
  },
  { type: 'error', name: 'LaunchExpired', inputs: [{ name: 'deadline', type: 'uint64' }] },
  { type: 'error', name: 'InvalidTokenAddressSuffix', inputs: [{ name: 'predictedToken', type: 'address' }] },
  { type: 'error', name: 'LaunchSaltUsed', inputs: [{ name: 'scopedSalt', type: 'bytes32' }] },
  /** The factory's own (no argument): the launcher's `QuoteNotRegistered(address)` normally answers first. */
  { type: 'error', name: 'QuoteNotRegistered', inputs: [] },
  { type: 'error', name: 'LaunchCreationDisabled', inputs: [] },
  { type: 'error', name: 'LaunchBuyAdapterNotConfigured', inputs: [] },
  { type: 'error', name: 'InvalidLaunchBuyParams', inputs: [] },
  { type: 'error', name: 'InvalidTaxConfiguration', inputs: [] },
  { type: 'error', name: 'InvalidMinimumDividendHoldingRequirement', inputs: [] },
  { type: 'error', name: 'AntiSnipeUnavailable', inputs: [] },
  { type: 'error', name: 'UnknownLaunchToken', inputs: [] },
  { type: 'error', name: 'NotCurrentCreator', inputs: [] },
] as const;

/** The hook's stored fee slots of a pool (`poolFeeSlots`): the platform's first, then the creator rows. */
export const launchHookAbi = [
  {
    type: 'function',
    name: 'poolFeeSlots',
    stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [
      {
        type: 'tuple[]',
        components: [
          { name: 'recipient', type: 'address' },
          { name: 'admin', type: 'address' },
          { name: 'weightBps', type: 'uint16' },
          { name: 'isCreator', type: 'bool' },
        ],
      },
    ],
  },
] as const;

/** A coin's own metadata keys (`image`, `metadata`, `context`), as the chain has them now. */
export const launchTokenAbi = [
  { type: 'function', name: 'extraMetadata', stateMutability: 'view', inputs: [{ name: 'key', type: 'string' }], outputs: [{ type: 'string' }] },
] as const;
