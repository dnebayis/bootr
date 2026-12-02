// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";

import {AnnouncementRegistry} from "../src/AnnouncementRegistry.sol";
import {FeeEscrow} from "../src/FeeEscrow.sol";
import {MetaDexSwapXLaunchBuyAdapter} from "../src/MetaDexSwapXLaunchBuyAdapter.sol";
import {IRWAQuoteRegistry} from "../src/interfaces/IRWAQuoteRegistry.sol";
import {TaxDividend} from "../src/tax/TaxDividend.sol";
import {TaxDividendClaimHelper} from "../src/tax/TaxDividendClaimHelper.sol";
import {TaxDividendDeployer} from "../src/tax/TaxDividendDeployer.sol";
import {TaxFeeMath} from "../src/tax/TaxFeeMath.sol";
import {TaxLaunchHook} from "../src/tax/TaxLaunchHook.sol";
import {TaxLaunchTokenDeployer} from "../src/tax/TaxLaunchTokenDeployer.sol";
import {TaxLaunchValidation} from "../src/tax/TaxLaunchValidation.sol";
import {TaxLaunchpadFactoryCore} from "../src/tax/TaxLaunchpadFactoryCore.sol";
import {TaxRWAERC20LaunchpadFactory} from "../src/tax/TaxRWAERC20LaunchpadFactory.sol";

/// @notice Deploys the whole launch suite on Base mainnet and leaves it ready for its owner to switch on.
///
///         Order (each step needs the ones before it):
///          1. the hook, through the CREATE2 deployer at a mined address whose low 14 bits are its Uniswap v4
///             permission bits (the hook's constructor rejects any other address);
///          2. the fee escrow, the token deployer, the dividend claim helper, the dividend implementation and the
///             dividend deployer;
///          3. the factory (its constructor creates the launch validation contract), linked against the
///             `TaxLaunchOperations` library, which forge deploys first;
///          4. the one-time bindings: both deployers and the hook learn the factory;
///          5. the announcement registry and the launch-buy adapter, set on the factory;
///          6. the default dividend exclusions, the price updater and the launch fee;
///          7. every pair of the list in docs/research/data/v5-base-quote-tokens.json that the source factory has
///             registered, in address order, 64 per transaction, at the source factory's current start tick;
///          8. the two-step handover of the factory to its owner.
///
///         What is left to the owner afterwards: `acceptOwnership()`, then `setLaunchCreationEnabled(true)`.
///         Until then no coin can be launched, and until `acceptOwnership()` the deployer still owns the factory.
///         The deployer keeps no power over the hook or the two deployers: their bindings are set once.
///
///         Settings. The constants below are the live settings of the source factory, read on chain at block
///         `SETTINGS_BLOCK`. Two things are not copied: the owner and the protocol fee recipient, which are
///         parameters. The source factory's creator admin (its own owner's address) is not copied either: the
///         owner can set one later with `transferCreatorAdmin`. One thing is added: the default dividend
///         exclusions are the source factory's five plus the vault that holds every coin wrapped into its
///         private version (docs/design/private-launches.md section 3.6).
///
///         Stock tokens. 438 of the pairs are Base-native tokens: their code is the single byte 0xef and the
///         chain itself answers calls to them. Stock forge's EVM cannot run them, and registering a pair calls
///         the token's `decimals()`. So, only in the local run, only for tokens with that code and only where
///         the token does not answer, the script answers `decimals()` with the value the source factory stored
///         when it registered the same token on the real chain. The transactions it prepares are unchanged, and
///         on Base (and under `base-forge`, which runs these tokens) the real token answers.
///
///         Simulate (nothing is sent without --broadcast, and this script has never been broadcast to Base).
///         `base-forge` runs the stock tokens, so it simulates every transaction, the pair batches included;
///         stock `forge` needs `--skip-simulation` for them (see the README):
///           base-forge script script/DeployLaunchFactory.s.sol --rpc-url $BASE_RPC_URL --sender <deployer>
///
/// Env:
///   LAUNCH_FACTORY_OWNER                   required: the final owner of the factory (the admin wallet, by the
///                                          owner's decision of 2026-12-02)
///   LAUNCH_FACTORY_PROTOCOL_FEE_RECIPIENT  required: receives the protocol share of every trade and launch fees
///   LAUNCH_FACTORY_PRICE_UPDATER           required: may move pair start ticks beside the owner; the zero
///                                          address sets none
contract DeployLaunchFactory is Script {
    struct Params {
        address deployer;
        address owner;
        address protocolFeeRecipient;
        address priceUpdater;
    }

    struct Deployment {
        TaxLaunchHook hook;
        bytes32 hookSalt;
        FeeEscrow feeEscrow;
        TaxLaunchTokenDeployer tokenDeployer;
        TaxDividendClaimHelper dividendClaimHelper;
        TaxDividend dividendImplementation;
        TaxDividendDeployer dividendDeployer;
        TaxRWAERC20LaunchpadFactory factory;
        TaxLaunchValidation launchValidation;
        AnnouncementRegistry announcementRegistry;
        MetaDexSwapXLaunchBuyAdapter launchBuyAdapter;
        uint256 quotesRegistered;
        uint256 quotesSkipped;
        uint256 nativeQuotes;
    }

    /// @dev One entry of the pair list. forge decodes JSON objects with their keys in alphabetical order:
    ///      address, decimals, kind, name, symbol.
    struct ListedToken {
        address token;
        uint256 decimals;
        string kind;
        string name;
        string symbol;
    }

    // ---- Base mainnet infrastructure the suite is bound to ----
    IPoolManager internal constant POOL_MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    address internal constant WRAPPED_NATIVE = 0x4200000000000000000000000000000000000006;
    /// @dev The deterministic deployment proxy: `call(salt ++ initCode)` creates at a CREATE2 address.
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    /// @dev Uniswap v4 reads a hook's permissions from the low 14 bits of its address. These are the bits of
    ///      `TaxLaunchHook.getHookPermissions()`: beforeInitialize (1 << 13), beforeAddLiquidity (1 << 11),
    ///      beforeRemoveLiquidity (1 << 9), beforeSwap (1 << 7), afterSwap (1 << 6), beforeSwapReturnDelta
    ///      (1 << 3) and afterSwapReturnDelta (1 << 2).
    uint160 internal constant HOOK_PERMISSION_BITS = 0x2ACC;
    uint160 internal constant HOOK_PERMISSION_MASK = 0x3FFF;

    // ---- The source factory, and its live settings at SETTINGS_BLOCK (2026-12-01 21:49 UTC) ----
    address public constant SOURCE_FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    uint256 public constant SETTINGS_BLOCK = 64_856_865;

    uint256 public constant LAUNCH_SUPPLY = 1_000_000_000e18;
    int24 public constant TICK_SPACING = 200;
    uint256 public constant NATIVE_LAUNCH_FEE = 0;
    // One band: the whole supply from the start tick to the far end of the range.
    int24 public constant BAND_LOWER_OFFSET = 0;
    int24 public constant BAND_UPPER_OFFSET = type(int24).max;
    uint16 public constant BAND_SUPPLY_SHARE_BPS = 10_000;
    // Tax policy, on the 1e8 scale (1% = 1_000_000).
    uint32 public constant MINIMUM_BUY_TAX_RATE = 1_000_000;
    uint32 public constant MAXIMUM_BUY_TAX_RATE = 10_000_000;
    uint32 public constant MINIMUM_SELL_TAX_RATE = 1_000_000;
    uint32 public constant MAXIMUM_SELL_TAX_RATE = 10_000_000;
    uint32 public constant PROTOCOL_TAX_SHARE = 10_000_000; // 10% of the tax
    uint32 public constant MINIMUM_PROTOCOL_FEE_RATE = 500_000; // never below 0.5% of the trade
    uint32 public constant MAXIMUM_PROTOCOL_FEE_RATE = 1_000_000; // never above 1% of the trade
    uint32 public constant ANTI_SNIPE_START_TOTAL_FEE_RATE = 99_000_000;
    uint32 public constant ANTI_SNIPE_WINDOW_SECONDS = 20;
    uint256 public constant MINIMUM_DIVIDEND_HOLDING_REQUIREMENT = 10_000e18;

    // Launch-buy adapter: the router it drives and the pool factories it accepts.
    address public constant LAUNCH_BUY_ROUTER = 0xC3aCE43169bbF51752B1603067F91eF60f8A662A;
    address public constant LAUNCH_BUY_SWAP_CALLER = 0xC3aCE43169bbF51752B1603067F91eF60f8A662A;
    bool public constant LAUNCH_BUY_ROUTER_USES_DEADLINE = true;
    bool public constant LAUNCH_BUY_EXPLICIT_WRAPPED_NATIVE = false;
    uint24 public constant LAUNCH_BUY_MAX_EXTERNAL_POOL_FEE = 50_000;
    bool public constant LAUNCH_BUY_ALLOW_EXTERNAL_V4 = false;

    string internal constant QUOTE_LIST = "../../docs/research/data/v5-base-quote-tokens.json";
    uint256 internal constant QUOTE_BATCH_SIZE = 64;

    function run() external returns (Deployment memory) {
        require(msg.sender != DEFAULT_SENDER, "pass --sender <deployer>");
        return deploy(
            Params({
                deployer: msg.sender,
                owner: vm.envAddress("LAUNCH_FACTORY_OWNER"),
                protocolFeeRecipient: vm.envAddress("LAUNCH_FACTORY_PROTOCOL_FEE_RECIPIENT"),
                priceUpdater: vm.envAddress("LAUNCH_FACTORY_PRICE_UPDATER")
            })
        );
    }

    function deploy(Params memory params) public returns (Deployment memory d) {
        require(block.chainid == 8453, "Base mainnet only");
        require(params.deployer != address(0), "deployer is the zero address");
        require(params.owner != address(0), "owner is the zero address");
        require(params.protocolFeeRecipient != address(0), "protocol fee recipient is the zero address");
        require(CREATE2_DEPLOYER.code.length != 0, "no CREATE2 deployer on this chain");

        (IRWAQuoteRegistry.QuoteRegistration[] memory quotes, uint8[] memory decimals, uint256 skipped) = _readQuotes();
        d.quotesSkipped = skipped;

        vm.startBroadcast(params.deployer);

        // 1. hook
        bytes memory hookInitCode =
            abi.encodePacked(type(TaxLaunchHook).creationCode, abi.encode(POOL_MANAGER, params.deployer));
        address predictedHook;
        (d.hookSalt, predictedHook) = mineHookSalt(keccak256(hookInitCode));
        (bool created, bytes memory returned) = CREATE2_DEPLOYER.call(abi.encodePacked(d.hookSalt, hookInitCode));
        require(created && returned.length == 20, "hook creation failed");
        d.hook = TaxLaunchHook(address(bytes20(returned)));
        require(address(d.hook) == predictedHook, "hook is not at the mined address");

        // 2. escrow, deployers and the dividend pieces
        d.feeEscrow = new FeeEscrow(POOL_MANAGER, address(d.hook));
        d.tokenDeployer = new TaxLaunchTokenDeployer(params.deployer);
        d.dividendClaimHelper = new TaxDividendClaimHelper(address(d.hook));
        d.dividendImplementation = new TaxDividend(WRAPPED_NATIVE, address(d.dividendClaimHelper));
        d.dividendDeployer = new TaxDividendDeployer(params.deployer, d.dividendImplementation);

        // 3. factory
        d.factory = new TaxRWAERC20LaunchpadFactory(
            POOL_MANAGER, d.hook, d.tokenDeployer, d.dividendDeployer, _initialization(params.protocolFeeRecipient)
        );
        d.launchValidation = d.factory.launchValidation();

        // 4. one-time bindings
        d.tokenDeployer.initializeFactory(address(d.factory));
        d.dividendDeployer.initializeFactory(address(d.factory));
        d.hook.initialize(address(d.factory), address(d.feeEscrow));

        // 5. announcement registry and launch-buy adapter
        d.announcementRegistry = new AnnouncementRegistry(address(d.factory));
        d.factory.setAnnouncementRegistry(address(d.announcementRegistry));
        d.launchBuyAdapter = new MetaDexSwapXLaunchBuyAdapter(
            address(d.factory),
            address(d.hook),
            address(POOL_MANAGER),
            LAUNCH_BUY_ROUTER,
            LAUNCH_BUY_SWAP_CALLER,
            WRAPPED_NATIVE,
            LAUNCH_BUY_ROUTER_USES_DEADLINE,
            LAUNCH_BUY_EXPLICIT_WRAPPED_NATIVE,
            LAUNCH_BUY_MAX_EXTERNAL_POOL_FEE,
            LAUNCH_BUY_ALLOW_EXTERNAL_V4,
            launchBuyAerodromeFactories(),
            launchBuyPoolFeeAerodromeFactories()
        );
        d.factory.setLaunchBuyAdapter(address(d.launchBuyAdapter));

        // 6. dividend exclusions, price updater, launch fee
        address[] memory exclusions = defaultDividendExclusions();
        for (uint256 i; i < exclusions.length; ++i) {
            d.factory.setDefaultDividendExclusion(exclusions[i], true);
        }
        if (params.priceUpdater != address(0)) d.factory.setPriceUpdater(params.priceUpdater);
        if (NATIVE_LAUNCH_FEE != 0) d.factory.setNativeLaunchFee(NATIVE_LAUNCH_FEE);

        // 7. pairs
        d.nativeQuotes = _answerDecimalsForNativeTokens(quotes, decimals);
        for (uint256 start; start < quotes.length; start += QUOTE_BATCH_SIZE) {
            uint256 end = start + QUOTE_BATCH_SIZE;
            if (end > quotes.length) end = quotes.length;
            IRWAQuoteRegistry.QuoteRegistration[] memory batch = new IRWAQuoteRegistry.QuoteRegistration[](end - start);
            for (uint256 i = start; i < end; ++i) {
                batch[i - start] = quotes[i];
            }
            d.factory.batchRegisterQuotes(batch);
        }
        d.quotesRegistered = quotes.length;
        if (d.nativeQuotes != 0) vm.clearMockedCalls();
        for (uint256 i; i < quotes.length; ++i) {
            (bool registered, uint8 quoteDecimals, int24 startTick) = d.factory.quoteConfig(quotes[i].quoteToken);
            require(
                registered && quoteDecimals == decimals[i] && startTick == quotes[i].startTickToken0Frame,
                "a pair was not registered as on the source factory"
            );
        }

        // 8. handover: the owner still has to accept
        if (params.owner != params.deployer) d.factory.transferOwnership(params.owner);

        vm.stopBroadcast();

        require(!d.factory.launchCreationEnabled(), "launch creation must start disabled");
        _log(d, params);
    }

    // ------------------------------------------------------------------
    // Mirrored settings
    // ------------------------------------------------------------------

    function taxPolicy(address protocolFeeRecipient) public pure returns (TaxFeeMath.TaxPolicy memory) {
        return TaxFeeMath.TaxPolicy({
            taxFeeBounds: TaxFeeMath.TaxFeeBounds({
                minimumBuyTaxRate: MINIMUM_BUY_TAX_RATE,
                maximumBuyTaxRate: MAXIMUM_BUY_TAX_RATE,
                minimumSellTaxRate: MINIMUM_SELL_TAX_RATE,
                maximumSellTaxRate: MAXIMUM_SELL_TAX_RATE
            }),
            protocolFeeConfiguration: TaxFeeMath.ProtocolFeeConfiguration({
                protocolTaxShare: PROTOCOL_TAX_SHARE,
                minimumProtocolFeeRate: MINIMUM_PROTOCOL_FEE_RATE,
                maximumProtocolFeeRate: MAXIMUM_PROTOCOL_FEE_RATE,
                protocolFeeRecipient: protocolFeeRecipient
            }),
            antiSnipeConfiguration: TaxFeeMath.AntiSnipeConfiguration({
                startTotalFeeRate: ANTI_SNIPE_START_TOTAL_FEE_RATE, windowSeconds: ANTI_SNIPE_WINDOW_SECONDS
            }),
            minimumDividendHoldingRequirement: MINIMUM_DIVIDEND_HOLDING_REQUIREMENT
        });
    }

    function bandTemplate() public pure returns (TaxLaunchpadFactoryCore.Band[] memory bands) {
        bands = new TaxLaunchpadFactoryCore.Band[](1);
        bands[0] = TaxLaunchpadFactoryCore.Band({
            lowerOffset: BAND_LOWER_OFFSET, upperOffset: BAND_UPPER_OFFSET, supplyShareBps: BAND_SUPPLY_SHARE_BPS
        });
    }

    /// @dev Inco's CommonVault on Base: the one address that holds every token wrapped into its private
    ///      version (`WrapperFactory.commonVault()`, read on chain 2026-12-02). A coin's dividend tracker would
    ///      credit the dividends of everyone who wrapped to this address, where nobody can claim them, so it is
    ///      excluded: its share goes to the other holders.
    address public constant PRIVACY_VAULT = 0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55;

    /// @dev Holders that never earn dividends on any coin: the source factory's five, in its order, then the
    ///      privacy vault. The factory copies the list into each coin's dividend tracker when the coin is
    ///      launched, so it has to be complete before the first launch; a coin launched under a shorter list
    ///      needs `setLaunchDividendExclusions` for itself.
    function defaultDividendExclusions() public pure returns (address[] memory accounts) {
        accounts = new address[](6);
        accounts[0] = 0x238a358808379702088667322f80aC48bAd5e6c4;
        accounts[1] = 0xBA12222222228d8Ba445958a75a0704d566BF2C8;
        accounts[2] = 0xbA1333333333a1BA1108E8412f11850A5C319bA9;
        accounts[3] = 0x00000000000014aA86C5d3c41765bb24e11bd701;
        accounts[4] = 0x6f25a9e1e677616c1bF7ab54b470b0c82839Adb4;
        accounts[5] = PRIVACY_VAULT;
    }

    /// @dev The concentrated-liquidity pool factories a launch buy may route through.
    function launchBuyAerodromeFactories() public pure returns (address[] memory factories) {
        factories = new address[](4);
        factories[0] = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
        factories[1] = 0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a;
        factories[2] = 0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef;
        factories[3] = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    }

    /// @dev The ones among them whose pools report their own fee.
    function launchBuyPoolFeeAerodromeFactories() public pure returns (address[] memory factories) {
        factories = new address[](1);
        factories[0] = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    }

    function _initialization(address protocolFeeRecipient)
        internal
        pure
        returns (TaxLaunchpadFactoryCore.FactoryInitialization memory)
    {
        return TaxLaunchpadFactoryCore.FactoryInitialization({
            launchSupply: LAUNCH_SUPPLY,
            tickSpacing: TICK_SPACING,
            taxPolicy: taxPolicy(protocolFeeRecipient),
            bandTemplate: bandTemplate()
        });
    }

    // ------------------------------------------------------------------
    // Hook address
    // ------------------------------------------------------------------

    /// @notice The first salt for which the CREATE2 deployer puts `initCodeHash` at an address carrying exactly
    ///         the hook's permission bits. One salt in 16,384 qualifies.
    function mineHookSalt(bytes32 initCodeHash) public pure returns (bytes32 salt, address hook) {
        // 0xff ++ deployer ++ salt ++ initCodeHash, with the salt rewritten in place on every try.
        bytes memory preimage = abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, bytes32(0), initCodeHash);
        for (uint256 i; i < 2_000_000; ++i) {
            bytes32 digest;
            assembly ("memory-safe") {
                mstore(add(preimage, 0x35), i)
                digest := keccak256(add(preimage, 0x20), 85)
            }
            if (uint160(uint256(digest)) & HOOK_PERMISSION_MASK == HOOK_PERMISSION_BITS) {
                return (bytes32(i), address(uint160(uint256(digest))));
            }
        }
        revert("no hook salt found");
    }

    // ------------------------------------------------------------------
    // Pairs
    // ------------------------------------------------------------------

    /// @dev The listed tokens the source factory has registered, sorted by address, at its current start
    ///      ticks, with the decimals it stored for each.
    function _readQuotes()
        internal
        view
        returns (IRWAQuoteRegistry.QuoteRegistration[] memory quotes, uint8[] memory decimals, uint256 skipped)
    {
        ListedToken[] memory tokens = abi.decode(vm.parseJson(vm.readFile(QUOTE_LIST), ".tokens"), (ListedToken[]));
        require(tokens.length != 0, "empty pair list");
        address[] memory listed = new address[](tokens.length);
        for (uint256 i; i < tokens.length; ++i) {
            listed[i] = tokens[i].token;
        }
        _sort(listed);

        quotes = new IRWAQuoteRegistry.QuoteRegistration[](listed.length);
        decimals = new uint8[](listed.length);
        uint256 count;
        for (uint256 i; i < listed.length; ++i) {
            require(i == 0 || listed[i] != listed[i - 1], "duplicate pair in the list");
            (bool registered, uint8 quoteDecimals, int24 startTick) =
                IRWAQuoteRegistry(SOURCE_FACTORY).quoteConfig(listed[i]);
            if (!registered) {
                ++skipped;
                console2.log("skipped, not registered on the source factory:", listed[i]);
                continue;
            }
            quotes[count] =
                IRWAQuoteRegistry.QuoteRegistration({quoteToken: listed[i], startTickToken0Frame: startTick});
            decimals[count] = quoteDecimals;
            ++count;
        }
        assembly ("memory-safe") {
            mstore(quotes, count)
            mstore(decimals, count)
        }
    }

    /// @dev See "Stock tokens" above. Returns how many tokens needed the local answer.
    function _answerDecimalsForNativeTokens(
        IRWAQuoteRegistry.QuoteRegistration[] memory quotes,
        uint8[] memory decimals
    ) internal returns (uint256 count) {
        for (uint256 i; i < quotes.length; ++i) {
            address token = quotes[i].quoteToken;
            if (!isNativeToken(token)) continue;
            // An EVM that cannot run the token burns all the gas it is given, so the probe is capped.
            (bool answered, bytes memory data) = token.staticcall{gas: 100_000}(abi.encodeWithSignature("decimals()"));
            if (answered && data.length == 32) continue; // this EVM runs native tokens: nothing to stand in for
            vm.mockCall(token, abi.encodeWithSignature("decimals()"), abi.encode(decimals[i]));
            ++count;
        }
    }

    /// @notice A Base-native token: an account whose code is the single byte 0xef.
    function isNativeToken(address token) public view returns (bool) {
        bytes memory code = token.code;
        return code.length == 1 && code[0] == 0xef;
    }

    function _sort(address[] memory values) internal pure {
        for (uint256 i = 1; i < values.length; ++i) {
            address value = values[i];
            uint256 j = i;
            while (j != 0 && values[j - 1] > value) {
                values[j] = values[j - 1];
                --j;
            }
            values[j] = value;
        }
    }

    function _log(Deployment memory d, Params memory params) internal pure {
        console2.log("hook                  ", address(d.hook));
        console2.log("hook salt             ", uint256(d.hookSalt));
        console2.log("fee escrow            ", address(d.feeEscrow));
        console2.log("token deployer        ", address(d.tokenDeployer));
        console2.log("dividend claim helper ", address(d.dividendClaimHelper));
        console2.log("dividend implementation", address(d.dividendImplementation));
        console2.log("dividend deployer     ", address(d.dividendDeployer));
        console2.log("factory               ", address(d.factory));
        console2.log("launch validation     ", address(d.launchValidation));
        console2.log("announcement registry ", address(d.announcementRegistry));
        console2.log("launch-buy adapter    ", address(d.launchBuyAdapter));
        console2.log("pairs registered      ", d.quotesRegistered);
        console2.log("pairs skipped         ", d.quotesSkipped);
        console2.log("native-token pairs answered locally", d.nativeQuotes);
        console2.log("owner (must accept)   ", params.owner);
        console2.log("protocol fee recipient", params.protocolFeeRecipient);
        console2.log("price updater         ", params.priceUpdater);
    }
}
