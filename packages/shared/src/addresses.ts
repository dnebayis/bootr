import type { Address } from 'viem';

/**
 * Per-chain contract addresses used by Bootr.
 *
 * The Base mainnet block was verified on-chain and against primary sources on 2026-10-27 (sources in the
 * comments; `packages/contracts/test/fork/MainnetDryRun.t.sol` exercises the whole set on a mainnet fork).
 * Re-run that dry-run before the mainnet deploy and whenever RWAGMI rotates a module.
 */

export const BASE_MAINNET_CHAIN_ID = 8453 as const;
export const BASE_SEPOLIA_CHAIN_ID = 84532 as const;

export type SupportedChainId = typeof BASE_MAINNET_CHAIN_ID | typeof BASE_SEPOLIA_CHAIN_ID;

export interface ChainAddresses {
  /**
   * RWAGMI v3 (B20) token launcher stack: BootrLauncher launches every coin through `rwagmiLauncherV3` into a
   * Uniswap v4 pool behind `rwagmiHookV3`; `rwagmiLockerV3` holds the LP, the locked reward slots and the WETH
   * fee ledger (`launchInfo`, `pendingQuote`, `claimableQuote`, `settleAndClaim`, `claimQuote`). `null` where
   * RWAGMI has no deployment (see docs/rwagmi-migration.md).
   */
  rwagmiLauncherV3: Address | null;
  rwagmiHookV3: Address | null;
  rwagmiLockerV3: Address | null;
  /** Optional ETH creator buy extension (WETH pool only). */
  rwagmiDevBuyV3: Address | null;
  /**
   * Clanker v4 (the "Launch through Clanker" path, docs/design/clanker-launch.md): BootrClankerLauncher calls
   * `factory.deployToken` with `hookStaticFeeV2`, the `lpLockerFeeConversion` locker, the `univ4EthDevBuy`
   * extension and one of the MEV modules; every reward slot's fees land in `feeLocker` (`availableFees`,
   * `claim(feeOwner, token)` pays the owner, callable by anyone). `null` where not verified for the chain.
   */
  clanker: {
    factory: Address;
    feeLocker: Address;
    lpLockerFeeConversion: Address;
    hookStaticFeeV2: Address;
    hookDynamicFeeV2: Address | null;
    univ4EthDevBuy: Address;
    /** ClankerSniperAuctionV2: what clanker.world and the SDK launch with; the launcher's default MEV module. */
    sniperAuctionV2: Address | null;
    /** ClankerMevBlockDelay: the MEV module Bootr launcher v1 shipped with; the fallback. */
    mevBlockDelay: Address;
  };
  /**
   * Clanker v5 (the tax suite; docs/design/clanker-v5-migration.md section 1): BootrClankerLauncherV5 calls
   * `factory.createLaunch` / `createLaunchAndBuy`; every v5 pool sits on the one `hook`, every slot's fees land in
   * `feeEscrow` (`owed(recipient, currency)`, `claimFor(recipient, currency)` pays the recipient, callable by anyone;
   * `currency == 0x0` is native ETH); `tokenDeployer` is the CREATE2 deployer the web mines the `cccc` salt against;
   * `launchBuyAdapter` runs the dev buy. `null` where not verified for the chain.
   */
  clankerV5: {
    factory: Address;
    hook: Address;
    feeEscrow: Address;
    tokenDeployer: Address;
    launchBuyAdapter: Address;
  } | null;
  /** ERC-8004 registries. `null` when not yet verified for the chain. */
  erc8004: {
    identityRegistry: Address | null;
    reputationRegistry: Address | null;
  };
  /** Wrapped ether. */
  weth: Address;
  /** Circle USDC. */
  usdc: Address;
  /** Uniswap v4 + periphery, plus the v3 SwapRouter02 used by BootrSwapHelper. */
  uniswap: {
    poolManager: Address;
    universalRouter: Address;
    permit2: Address;
    /** v4-core PoolSwapTest router (testnets only). */
    poolSwapTest: Address | null;
    /** Uniswap v3 `SwapRouter02` (`swap-router-contracts`), the router behind `bootr.swapHelper`. */
    swapRouter02: Address;
  };
  /** ERC-4337 EntryPoint v0.7. */
  entryPointV07: Address;
  /** ZeroDev Kernel v3.1 + permission modules. */
  zerodev: {
    kernelV31Implementation: Address;
    kernelFactory: Address;
    metaFactory: Address;
    ecdsaValidator: Address;
    ecdsaSigner: Address | null;
    callPolicy: Address | null;
    gasPolicy: Address | null;
    rateLimitPolicy: Address | null;
    sudoPolicy: Address | null;
    timestampPolicy: Address | null;
    signaturePolicy: Address | null;
  };
  /**
   * Bootr contracts (filled in by `forge script script/Deploy.s.sol`, `script/DeployCallPolicy.s.sol` and
   * `script/DeploySwapHelper.s.sol`).
   */
  bootr: {
    launcher: Address | null;
    guardian: Address | null;
    /**
     * BootrLaunchGate: `guardian.launcher` since launcher v3.1; an owner-controlled allowlist of launchers that
     * forwards `registerAgent`. `null` until the Clanker-path deploy (script/DeployClankerLauncher.s.sol).
     */
    launchGate: Address | null;
    /** BootrClankerLauncher: the "Launch through Clanker" launcher on Clanker v4, same `LaunchParams` ABI as `launcher`. */
    clankerLauncher: Address | null;
    /**
     * BootrClankerLauncherV5: the Clanker v5 launcher (same `LaunchParams` ABI; the preset's `lpFeeBps` is the tax).
     * `null` until `script/DeployClankerLauncherV5.s.sol` has run (docs/design/clanker-v5-migration.md section 8).
     */
    clankerLauncherV5: Address | null;
    burnerImplementation: Address | null;
    /**
     * BootrCallPolicy: the session-key call allow-list module. Replaces ZeroDev's CallPolicy, which
     * cannot parse the `executeUserOp`-wrapped callData that hooked Kernel permissions require.
     */
    callPolicy: Address | null;
    /**
     * BootrSwapHelper: the only WETH sink a session key may use (`WETH.approve(helper)` +
     * `helper.swapWethToUsdc`), swapping through SwapRouter02 with a Chainlink floor and paying the caller.
     */
    swapHelper: Address | null;
  };
}

export const addresses = {
  [BASE_MAINNET_CHAIN_ID]: {
    // Every entry verified 2026-10-27 against Base mainnet (`cast code` / `cast call` through
    // https://mainnet.base.org and https://base-rpc.publicnode.com) and the primary source named next to it.
    // `packages/contracts/test/fork/MainnetDryRun.t.sol` launches through this exact set on a mainnet fork.
    //
    // RWAGMI v3: @rwagmi/token-launcher-sdk 0.3.0 (github.com/RWAGMI/token-launcher-sdk) and the verified contracts
    // on Basescan; launcher creation block 52,861,401 (SDK `DEFAULT_LAUNCHER_V3`). Listed in docs/rwagmi-migration.md.
    rwagmiLauncherV3: '0xB205c9e7B43ca3a4aA99b82D449354CCB3294B20',
    rwagmiHookV3: '0xB20B00367E37F826a0652c85a6DF375D784B20Ec',
    rwagmiLockerV3: '0xB205CE7CC26C35ed5E1f9655FF9d0115af4a1B20',
    rwagmiDevBuyV3: '0xb20A2dCBC4AA42474072381aEb52CbFc5C751B20',
    // Clanker v4, re-verified 2026-11-04 (docs/design/clanker-launch.md section 1): clanker.gitbook.io "deployed
    // contracts", clanker-sdk `src/utils/clankers.ts` (chainId 8453, `clanker_v4` + `related`), Basescan / Sourcify
    // verified sources, and `cast call` through https://mainnet.base.org at block 53501740.
    // `packages/contracts/test/fork/ClankerFork.t.sol::test_clankerAllowlistsOnFork` reads every allowlist on a fork.
    clanker: {
      // "Clanker v4.0.0" on Basescan (exact match), Sourcify match; `deprecated() == false`, `teamFeeRecipient() ==
      // 0xFC535Ead…`. "v4.1" is the set of modules below enabled on this same factory, not a new factory.
      factory: '0xE85A59c628F7d27878ACeB4bf3b35733630083a9',
      // ClankerFeeLocker (Sourcify-verified as `CornersFeeLocker`, same ABI): `allowedDepositors(lpLockerFeeConversion)
      // == true`; `claim(feeOwner, token)` pays the owner, anyone may call; `availableFees(feeOwner, token)`.
      feeLocker: '0xF3622742b1E446D92e45E22923Ef11C2fcD55D68',
      // ClankerLpLockerFeeConversion, clanker-sdk `related.locker`: `enabledLockers(this, hookStaticFeeV2) == true`
      // (and for the dynamic V2 hook), `feeLocker() == feeLocker`, `MAX_REWARD_PARTICIPANTS() == 7`. NOT the README's
      // 0x63D2DfEA64b3433F4071A98665bcD7Ca14d93496: `enabledLockers(0x63D2…, hookStaticFeeV2) == false`, a launch
      // through it reverts `LockerNotEnabled`. Not source-verified on Sourcify (the SDK and the chain are the sources).
      lpLockerFeeConversion: '0xffA37784D619F228D8B379d287a4D7282e500762',
      // ClankerHookStaticFeeV2 (Sourcify): `MAX_LP_FEE() == 100_000`, `PROTOCOL_FEE_NUMERATOR() == 200_000` (20% of
      // the LP fee, charged on top), `MAX_MEV_MODULE_DELAY() == 120`, `MAX_MEV_LP_FEE() == 800_000`.
      hookStaticFeeV2: '0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC',
      // ClankerHookDynamicFeeV2 (docs "deployed contracts"); not used by Bootr.
      hookDynamicFeeV2: '0xd60D6B218116cFd801E28F78d011a203D2b068Cc',
      // ClankerUniv4EthDevBuy (Sourcify): `factory() == factory`; `pairedTokenAmountOutMinimum` is unused on a WETH
      // pair, the extension swaps with `amountOutMinimum = 1` itself.
      univ4EthDevBuy: '0x1331f0788F9c08C8F38D52c7a1152250A9dE00be',
      // ClankerSniperAuctionV2 (Sourcify): clanker-sdk / clanker.world default MEV module;
      // `blocksBetweenDeploymentAndFirstAuction() == 2`, `maxRounds() == 5`; init data `abi.encode(FeeConfig
      // {startingFee, endingFee, secondsToDecay})`, SDK defaults 666_777 / 41_673 / 15. Enabled on the factory per the
      // fork read of 2026-11-04 (`enabledMevModules` is private: storage slot 8).
      sniperAuctionV2: '0xebB25BB797D82CB78E1bc70406b13233c0854413',
      // ClankerMevBlockDelay (docs "deployed contracts"; bytecode present, not Sourcify-verified): the module Bootr
      // launcher v1 shipped with; the fallback if Clanker disables the auction (empty init data).
      mevBlockDelay: '0xE143f9872A33c955F23cF442BB4B1EFB3A7402A2',
    },
    // Clanker v5, read 2026-11-10 (docs/design/clanker-v5-migration.md section 1): Sourcify exact matches of the
    // factory (`TaxRWAERC20LaunchpadFactory`), the hook (`TaxLaunchHook`), the escrow (`FeeEscrow`) and the adapter
    // (`SwapXLaunchBuyAdapter`), and `cast call` at block 55346749: `factory.hook() == hook`, `hook.feeEscrow() ==
    // feeEscrow`, `factory.tokenDeployer() == tokenDeployer`, `factory.launchBuyAdapter() == launchBuyAdapter`,
    // `launchCreationEnabled() == true`, `quoteConfig(0x0)` registered (native ETH), `quoteConfig(WETH)` not.
    // The adapter was replaced after that read: `factory.launchBuyAdapter()` and `hook.launchBuyAdapter()` both
    // answer `MetaDexSwapXLaunchBuyAdapter` 0xb1C2…e544 at block 64969223 (2026-12-02); the first one,
    // `SwapXLaunchBuyAdapter` 0x5C65…DA4d, is no longer wired.
    // `packages/contracts/test/fork/ClankerV5Fork.t.sol::test_livePolicyMatchesAssumptions` re-reads all of it.
    clankerV5: {
      factory: '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0',
      hook: '0x5E320eA6278107968C119942E57d876c5F922AcC',
      feeEscrow: '0x5dd237d1f716C65426CCd2FAe82B95109825FA61',
      tokenDeployer: '0xc25FfE6374EdcCb5bFCcA3b9684046a426AbCE6A',
      launchBuyAdapter: '0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544',
    },
    erc8004: {
      // github.com/erc-8004/erc-8004-contracts README (same pair on every ERC-8004 mainnet, Base listed);
      // `name() == "AgentIdentity"`, `symbol() == "AGENT"`, `reputation.getIdentityRegistry() == identity`.
      identityRegistry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
      reputationRegistry: '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
    },
    // OP-stack predeploy (docs.base.org base-contracts "WETH9"); `symbol() == "WETH"`.
    weth: '0x4200000000000000000000000000000000000006',
    // Circle native USDC on Base (circle.com/multi-chain-usdc); `symbol() == "USDC"`, `decimals() == 6`.
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    uniswap: {
      // developers.uniswap.org/docs/protocols/v4/deployments, Base mainnet row.
      poolManager: '0x498581fF718922c3f8e6A244956aF099B2652b2b',
      universalRouter: '0x6fF5693b99212Da76ad316178A184AB56D299b43',
      permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      // v4-core PoolSwapTest is not deployed on Base mainnet (testnets only).
      poolSwapTest: null,
      // docs.base.org Base contracts "swapRouter" (Uniswap v3 SwapRouter02); `factory() == 0x33128a8fC17869897dcE68Ed026d694621f6FDfD`
      // (UniswapV3Factory on Base), `WETH9() == weth`. WETH/USDC 0.05% pool: 0xd0b53D9277642d899DF5C87A3966A349A798F224.
      swapRouter02: '0x2626664c2603336E57B271c5C0b26F421741e481',
    },
    // Canonical ERC-4337 EntryPoint v0.7 (eth-infinitism/account-abstraction v0.7.0, same on every chain).
    entryPointV07: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    zerodev: {
      // @zerodev/sdk constants.js `KernelVersionToAddressesMap["0.3.1"]` and @zerodev/permissions constants.js
      // (deterministic deploys); bytecode present on 8453 for every entry. `kernelFactory.implementation() ==
      // kernelV31Implementation`, `metaFactory.approved(kernelFactory) == true`, implementation
      // `eip712Domain() == ("Kernel", "0.3.1")`, `entrypoint() == entryPointV07`.
      kernelV31Implementation: '0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D',
      kernelFactory: '0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419',
      metaFactory: '0xd703aaE79538628d27099B8c4f621bE4CCd142d5',
      ecdsaValidator: '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57',
      ecdsaSigner: '0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF',
      // ZeroDev CallPolicy v0.0.5; not used by Bootr (see bootr.callPolicy).
      callPolicy: '0x85770b902D1e503D5f5141d9eaC16d0d08eEaDd2',
      gasPolicy: '0xaeFC5AbC67FfD258abD0A3E54f65E70326F84b23',
      rateLimitPolicy: '0xf63d4139B25c836334edD76641356c6b74C86873',
      sudoPolicy: '0x67b436caD8a6D025DF6C82C5BB43fbF11fC5B9B7',
      timestampPolicy: '0xB9f8f524bE6EcD8C945b1b87f9ae5C192FdCE20F',
      signaturePolicy: '0xF6A936c88D97E6fad13b98d2FD731Ff17eeD591d',
    },
    bootr: {
      // Launcher redeployed 2026-11-03 at block 53433988 (6k opening cap, docs/deploy/mainnet.md, Launcher switch); the rest from the 2026-10-27 cutover.
      launcher: '0x62c038dA8A409ad1CD811df980A6F9867cd453fd',
      guardian: '0x799Ab875294E37839883D12084aB4BE3f7633630',
      // Deployed 2026-11-04 at block 53,503,025 by script/DeployClankerLauncher.s.sol (Sourcify/Basescan verified);
      // docs/deploy/mainnet.md "Clanker path". `launcher` above is v3.1 (registers through the gate).
      launchGate: '0x7ddaf2A1FC0861B288c7b0BDfA8314621C47c3a5',
      clankerLauncher: '0x387f1B0aC128D534E822c344D829645336BDAbbB',
      // Clanker v5 launcher with token settings, deployed 2026-11-11 at block 56,190,112 by script/DeployClankerLauncherV5.s.sol
      // (Sourcify exact match); owner the platform admin, on the gate since block 56,190,529. docs/deploy/mainnet.md, Launcher history.
      clankerLauncherV5: '0xA70D4fCbcD7979609E0e66E7b581bE2711A8FE69',
      burnerImplementation: '0x7539bF645960Fc47556ECd449370BCc3A7D96Ed7',
      callPolicy: '0x8586BdE0339b85bb9c0f0612954CCdF7fDCF9cE8',
      swapHelper: '0x5723152f21ed7E305312fd90a2Bb94864BA9D80d',
    },
  },
  [BASE_SEPOLIA_CHAIN_ID]: {
    // RWAGMI v3 has no Base Sepolia deployment: contract tests use a Base mainnet fork, the web e2e suite runs in
    // mock mode.
    rwagmiLauncherV3: null,
    rwagmiHookV3: null,
    rwagmiLockerV3: null,
    rwagmiDevBuyV3: null,
    // Clanker v4 on Base Sepolia, from the launcher v1 address book (commit 390468e, verified 2026-10-27 then; not
    // re-verified on 2026-11-04). The sniper auction's Sepolia address was never recorded. Unused today: the Clanker
    // path is tested on a Base mainnet fork and `script/DeployClankerLauncher.s.sol` is mainnet-only.
    clanker: {
      factory: '0xE85A59c628F7d27878ACeB4bf3b35733630083a9',
      feeLocker: '0x42A95190B4088C88Dd904d930c79deC1158bF09D',
      lpLockerFeeConversion: '0x824bB048a5EC6e06a09aEd115E9eEA4618DC2c8f',
      hookStaticFeeV2: '0x11b51DBC2f7F683b81CeDa83DC0078D57bA328cc',
      hookDynamicFeeV2: '0xBF4983dC0f2F8FE78C5cf8Fc621f294A993728Cc',
      univ4EthDevBuy: '0x691f97752E91feAcD7933F32a1FEdCeDae7bB59c',
      sniperAuctionV2: null,
      mevBlockDelay: '0x71DB365E93e170ba3B053339A917c11024e7a9d4',
    },
    // Clanker v5 on Base Sepolia: not recorded (the v5 path is tested on a Base mainnet fork).
    clankerV5: null,
    erc8004: {
      identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
      reputationRegistry: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
    },
    weth: '0x4200000000000000000000000000000000000006',
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    uniswap: {
      poolManager: '0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408',
      universalRouter: '0x492E6456D9528771018DeB9E87ef7750EF184104',
      permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      poolSwapTest: '0x8B5bcC363ddE2614281aD875bad385E0A785D3B9',
      // Verified 2026-10-27: factory() = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24, WETH9() = 0x4200...0006.
      swapRouter02: '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4',
    },
    entryPointV07: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    zerodev: {
      kernelV31Implementation: '0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D',
      kernelFactory: '0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419',
      metaFactory: '0xd703aaE79538628d27099B8c4f621bE4CCd142d5',
      ecdsaValidator: '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57',
      ecdsaSigner: '0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF',
      callPolicy: '0x85770b902D1e503D5f5141d9eaC16d0d08eEaDd2',
      gasPolicy: '0xaeFC5AbC67FfD258abD0A3E54f65E70326F84b23',
      rateLimitPolicy: '0xf63d4139B25c836334edD76641356c6b74C86873',
      sudoPolicy: '0x67b436caD8a6D025DF6C82C5BB43fbF11fC5B9B7',
      timestampPolicy: '0xB9f8f524bE6EcD8C945b1b87f9ae5C192FdCE20F',
      signaturePolicy: '0xF6A936c88D97E6fad13b98d2FD731Ff17eeD591d',
    },
    bootr: {
      // Deployed 2026-10-24 (block 49367726), Sourcify exact match.
      launcher: '0x7ddaf2A1FC0861B288c7b0BDfA8314621C47c3a5',
      guardian: '0xD3CE024ddC37465510E6c9a1D7942f003338B1F3',
      // No gate / Clanker launcher on Base Sepolia (the Clanker path is mainnet-only).
      launchGate: null,
      clankerLauncher: null,
      clankerLauncherV5: null,
      burnerImplementation: '0x52f8Ad63ad88a40199a81B39C333C158651caE90',
      // TODO: redeploy with `forge script script/DeployCallPolicy.s.sol` (SUM_PER_WINDOW rules), then rotate every session key.
      callPolicy: '0x7DcD91d4a1c520217F7258558Cf3560f93337802',
      // TODO: fill after `forge script script/DeploySwapHelper.s.sol`, then rotate every session key.
      swapHelper: '0x31d94A762a698fC1fD6502CFAcCB921088307569',
    },
  },
} as const satisfies Record<SupportedChainId, ChainAddresses>;

export function getAddresses(chainId: number): ChainAddresses {
  if (chainId === BASE_MAINNET_CHAIN_ID || chainId === BASE_SEPOLIA_CHAIN_ID) {
    return addresses[chainId];
  }
  throw new Error(`Unsupported chain id: ${chainId}`);
}
