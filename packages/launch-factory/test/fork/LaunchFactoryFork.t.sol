// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm, console2} from "forge-std/Test.sol";

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";

import {DeployLaunchFactory} from "../../script/DeployLaunchFactory.s.sol";
import {FeeEscrow} from "../../src/FeeEscrow.sol";
import {MetaDexSwapXLaunchBuyAdapter} from "../../src/MetaDexSwapXLaunchBuyAdapter.sol";
import {IRWAQuoteRegistry} from "../../src/interfaces/IRWAQuoteRegistry.sol";
import {TaxFeeMath} from "../../src/tax/TaxFeeMath.sol";
import {TaxLaunchHook} from "../../src/tax/TaxLaunchHook.sol";
import {TaxLaunchTokenDeployer} from "../../src/tax/TaxLaunchTokenDeployer.sol";
import {TaxLaunchpadFactoryCore} from "../../src/tax/TaxLaunchpadFactoryCore.sol";
import {TaxRWAERC20LaunchpadFactory} from "../../src/tax/TaxRWAERC20LaunchpadFactory.sol";

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @dev Inco's wrapper factory: the vault that holds every wrapped token.
interface IWrapperFactoryLike {
    function commonVault() external view returns (address);
}

/// @dev v4-periphery `IV4Router.ExactInputSingleParams`.
struct ExactInputSingleParams {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountIn;
    uint128 amountOutMinimum;
    bytes hookData;
}

/// @notice Fork test of the launch suite on Base mainnet. Every test starts from `DeployLaunchFactory.deploy`,
///         the same code path the deploy script runs, and then acts as the owner would.
///
///         RPC: `BASE_RPC_URL`, or a public endpoint. The deploy path touches about 460 token accounts, so the
///         fork is pinned to a recent round block: every test of one run then shares the same fetched state,
///         and forge keeps it on disk for the next run. `LAUNCH_FACTORY_FORK_BLOCK` pins another block.
///
///         Stock pairs. 443 of the 457 pairs are Base-native tokens (code 0xef): the chain itself answers calls
///         to them. Stock `forge` cannot run them. With it a coin can still be launched against one, because a
///         launch never calls the paired token, but it cannot be bought or sold, and the deploy path takes each
///         token's decimals from the source factory's record. `base-forge`, Base's build of forge, runs them:
///         with it the deploy path asks the tokens themselves, and `test_stockPair_launches_andTradesWhereTheEvmRunsTheStockToken`
///         also buys, sells and pays out in the stock token. Every test passes under both (`_runsNativeTokens`).
contract LaunchFactoryForkTest is Test {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    address constant SOURCE_FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    IPoolManager constant POOL_MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    address constant UNIVERSAL_ROUTER = 0x6fF5693b99212Da76ad316178A184AB56D299b43;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant NATIVE = address(0);
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address constant AAPL = 0xb200000000000000000000C2e324d24d7eEcd1fb; // AAPLc, a Base-native stock token
    address constant WRAPPER_FACTORY = 0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8; // Inco's cToken WrapperFactory
    string constant QUOTE_LIST = "../../docs/research/data/v5-base-quote-tokens.json";

    // Universal Router `Commands.V4_SWAP` and the v4-periphery actions of one exact-input swap.
    uint8 constant CMD_V4_SWAP = 0x10;
    uint8 constant ACTION_SWAP_EXACT_IN_SINGLE = 0x06;
    uint8 constant ACTION_SETTLE_ALL = 0x0c;
    uint8 constant ACTION_TAKE_ALL = 0x0f;

    uint256 constant SCALE = 100_000_000; // tax rates: 1% = 1_000_000
    uint256 constant FORK_BLOCK_ROUNDING = 30_000; // 100 minutes of 0.2 s blocks

    DeployLaunchFactory script;
    DeployLaunchFactory.Deployment d;
    TaxRWAERC20LaunchpadFactory factory;
    TaxLaunchHook hook;
    FeeEscrow escrow;

    // Labels are namespaced: generic labels resolve to contracts on mainnet.
    address deployer = makeAddr("bootr.fork.launchfactory.deployer");
    address owner = makeAddr("bootr.fork.launchfactory.owner");
    address protocolFeeRecipient = makeAddr("bootr.fork.launchfactory.protocolFeeRecipient");
    address priceUpdater = makeAddr("bootr.fork.launchfactory.priceUpdater");
    address creator = makeAddr("bootr.fork.launchfactory.creator");
    address trader = makeAddr("bootr.fork.launchfactory.trader");
    address stranger = makeAddr("bootr.fork.launchfactory.stranger");

    /// @dev What the hook credited in one swap, read from its logs.
    struct SwapCredits {
        uint256 quoteFee; // Trade.quoteFeeAmount: the whole tax of the swap, in the paired asset
        uint256 protocol; // ProtocolFeeCredited.amount
        address protocolRecipient;
        uint256 antiSnipe; // AntiSnipeFeeCredited.amount
        address antiSnipeRecipient;
        uint256 creator; // CreatorTaxCredited.amount, all slots
    }

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://base-rpc.publicnode.com"));
        uint256 forkBlock = vm.envOr("LAUNCH_FACTORY_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) {
            vm.createSelectFork(rpc);
            forkBlock = block.number - block.number % FORK_BLOCK_ROUNDING;
        }
        vm.createSelectFork(rpc, forkBlock);
        require(block.chainid == 8453, "not a Base mainnet fork");

        script = new DeployLaunchFactory();
        d = script.deploy(
            DeployLaunchFactory.Params({
                deployer: deployer, owner: owner, protocolFeeRecipient: protocolFeeRecipient, priceUpdater: priceUpdater
            })
        );
        factory = d.factory;
        hook = d.hook;
        escrow = d.feeEscrow;
    }

    // ------------------------------------------------------------------
    // Deployment
    // ------------------------------------------------------------------

    function test_deployment_isWiredAndMirrorsTheSourceSettings() public view {
        TaxRWAERC20LaunchpadFactory source = TaxRWAERC20LaunchpadFactory(SOURCE_FACTORY);

        // the one change
        assertEq(factory.TOKEN_ADDRESS_SUFFIX(), 0xbbbb, "our suffix");
        assertEq(source.TOKEN_ADDRESS_SUFFIX(), 0xcccc, "the source's suffix");

        // the hook sits at an address carrying exactly its permission bits
        assertEq(uint160(address(hook)) & 0x3FFF, 0x2ACC, "hook permission bits");
        assertEq(uint160(address(source.hook())) & 0x3FFF, 0x2ACC, "the source hook has the same bits");

        // wiring
        assertEq(address(factory.poolManager()), address(POOL_MANAGER), "pool manager");
        assertEq(address(factory.hook()), address(hook), "factory.hook");
        assertEq(address(factory.tokenDeployer()), address(d.tokenDeployer), "factory.tokenDeployer");
        assertEq(address(factory.dividendDeployer()), address(d.dividendDeployer), "factory.dividendDeployer");
        assertEq(address(factory.launchValidation()), address(d.launchValidation), "factory.launchValidation");
        assertEq(factory.announcementRegistry(), address(d.announcementRegistry), "factory.announcementRegistry");
        assertEq(factory.launchBuyAdapter(), address(d.launchBuyAdapter), "factory.launchBuyAdapter");
        assertTrue(hook.wired(), "hook wired");
        assertEq(hook.factory(), address(factory), "hook.factory");
        assertEq(hook.feeEscrow(), address(escrow), "hook.feeEscrow");
        assertEq(hook.deployer(), deployer, "hook.deployer");
        assertEq(escrow.hook(), address(hook), "escrow.hook");
        assertEq(d.tokenDeployer.factory(), address(factory), "tokenDeployer.factory");
        assertEq(d.dividendDeployer.factory(), address(factory), "dividendDeployer.factory");
        assertEq(address(d.dividendDeployer.implementation()), address(d.dividendImplementation), "implementation");
        assertEq(d.dividendImplementation.claimHelper(), address(d.dividendClaimHelper), "claim helper");
        assertEq(d.dividendClaimHelper.hook(), address(hook), "claimHelper.hook");
        assertEq(d.dividendClaimHelper.factory(), address(factory), "claimHelper.factory");
        assertEq(d.announcementRegistry.factory(), address(factory), "registry.factory");
        assertEq(d.launchBuyAdapter.factory(), address(factory), "adapter.factory");
        assertEq(d.launchBuyAdapter.launchHook(), address(hook), "adapter.launchHook");

        // ownership: handed over, not yet accepted, and closed
        assertEq(factory.owner(), deployer, "the deployer owns the factory until the owner accepts");
        assertEq(factory.pendingOwner(), owner, "pending owner");
        assertFalse(factory.launchCreationEnabled(), "launch creation starts disabled");
        assertEq(factory.priceUpdater(), priceUpdater, "price updater");
        assertEq(factory.creatorAdmin(), address(0), "no creator admin");

        // settings equal the source factory's live ones (a failure here means the source changed its settings
        // after DeployLaunchFactory.SETTINGS_BLOCK and the script's constants need another look)
        assertEq(factory.launchSupply(), source.launchSupply(), "launch supply");
        assertEq(factory.tickSpacing(), source.tickSpacing(), "tick spacing");
        assertEq(factory.nativeLaunchFee(), source.nativeLaunchFee(), "launch fee");
        assertEq(
            keccak256(abi.encode(factory.bandTemplate())), keccak256(abi.encode(source.bandTemplate())), "band template"
        );
        // dividend exclusions: the source factory's, in its order, plus the vault of the private versions
        address[] memory excluded = factory.defaultDividendExclusions();
        address[] memory sourceExcluded = source.defaultDividendExclusions();
        assertEq(excluded.length, sourceExcluded.length + 1, "one exclusion more than the source");
        for (uint256 i; i < sourceExcluded.length; ++i) {
            assertEq(excluded[i], sourceExcluded[i], "dividend exclusion copied from the source");
        }
        assertEq(excluded[sourceExcluded.length], script.PRIVACY_VAULT(), "the privacy vault is excluded");
        assertEq(script.PRIVACY_VAULT(), 0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55, "Inco's CommonVault on Base");
        assertEq(
            IWrapperFactoryLike(WRAPPER_FACTORY).commonVault(), script.PRIVACY_VAULT(), "the wrapper factory's vault"
        );

        TaxFeeMath.TaxPolicy memory ours = factory.taxPolicy();
        TaxFeeMath.TaxPolicy memory theirs = source.taxPolicy();
        assertEq(ours.protocolFeeConfiguration.protocolFeeRecipient, protocolFeeRecipient, "our fee recipient");
        assertTrue(theirs.protocolFeeConfiguration.protocolFeeRecipient != protocolFeeRecipient, "not theirs");
        theirs.protocolFeeConfiguration.protocolFeeRecipient = protocolFeeRecipient;
        assertEq(keccak256(abi.encode(ours)), keccak256(abi.encode(theirs)), "tax policy apart from the recipient");
        // and they are what the design note states: 1%-10% tax, 10% share clamped to 0.5%-1%, 99% for 20 s
        assertEq(ours.taxFeeBounds.minimumBuyTaxRate, 1_000_000);
        assertEq(ours.taxFeeBounds.maximumSellTaxRate, 10_000_000);
        assertEq(ours.protocolFeeConfiguration.protocolTaxShare, 10_000_000);
        assertEq(ours.protocolFeeConfiguration.minimumProtocolFeeRate, 500_000);
        assertEq(ours.protocolFeeConfiguration.maximumProtocolFeeRate, 1_000_000);
        assertEq(ours.antiSnipeConfiguration.startTotalFeeRate, 99_000_000);
        assertEq(ours.antiSnipeConfiguration.windowSeconds, 20);
        assertEq(ours.minimumDividendHoldingRequirement, 10_000e18);

        // the launch-buy adapter is configured like the source's live one
        MetaDexSwapXLaunchBuyAdapter a = d.launchBuyAdapter;
        MetaDexSwapXLaunchBuyAdapter b = MetaDexSwapXLaunchBuyAdapter(source.launchBuyAdapter());
        assertEq(a.router(), b.router(), "adapter.router");
        assertEq(a.swapCaller(), b.swapCaller(), "adapter.swapCaller");
        assertEq(a.wrappedNative(), b.wrappedNative(), "adapter.wrappedNative");
        assertEq(a.uniswapV3Factory(), b.uniswapV3Factory(), "adapter.uniswapV3Factory");
        assertEq(a.pancakeV3Factory(), b.pancakeV3Factory(), "adapter.pancakeV3Factory");
        assertEq(a.usesDeadline(), b.usesDeadline(), "adapter.usesDeadline");
        assertEq(a.allowsExplicitWrappedNative(), b.allowsExplicitWrappedNative(), "adapter.explicit wrapped native");
        assertEq(a.maxExternalPoolFee(), b.maxExternalPoolFee(), "adapter.maxExternalPoolFee");
        assertEq(a.externalV4Enabled(), b.externalV4Enabled(), "adapter.externalV4Enabled");
        assertEq(a.aerodromeFactoryCount(), b.aerodromeFactoryCount(), "adapter pool factories");
        for (uint256 i; i < a.aerodromeFactoryCount(); ++i) {
            assertEq(a.aerodromeFactory(i), b.aerodromeFactory(i), "adapter pool factory");
        }
        assertEq(a.poolFeeAerodromeFactoryCount(), b.poolFeeAerodromeFactoryCount(), "adapter pool-fee factories");
        for (uint256 i; i < a.poolFeeAerodromeFactoryCount(); ++i) {
            assertEq(a.poolFeeAerodromeFactory(i), b.poolFeeAerodromeFactory(i), "adapter pool-fee factory");
        }
    }

    function test_launchesStayClosedUntilTheOwnerAcceptsAndOpensThem() public {
        TaxLaunchpadFactoryCore.LaunchParams memory params = _launchParams(NATIVE, 2_000_000, false);
        params.creatorSalt = _mineSalt(params, creator, 0xbbbb);

        vm.prank(creator);
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.LaunchCreationDisabled.selector);
        factory.createLaunch(params);

        // only the named owner can take the factory
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        factory.acceptOwnership();
        // and the owner cannot open launches before accepting
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        factory.setLaunchCreationEnabled(true);

        vm.prank(owner);
        factory.acceptOwnership();
        assertEq(factory.owner(), owner, "owner after accepting");
        assertEq(factory.pendingOwner(), address(0), "no pending owner");

        // the deployer has nothing left
        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, deployer));
        factory.setLaunchCreationEnabled(true);
        vm.prank(deployer);
        vm.expectRevert(); // Initializable: the hook's wiring is set once
        hook.initialize(address(factory), address(escrow));
        vm.prank(deployer);
        vm.expectRevert(TaxLaunchTokenDeployer.AlreadyInitialized.selector);
        d.tokenDeployer.initializeFactory(address(factory));

        vm.prank(owner);
        factory.setLaunchCreationEnabled(true);
        params.expectedConfigVersion = factory.configVersion();
        params.creatorSalt = _mineSalt(params, creator, 0xbbbb);
        vm.prank(creator);
        (address token,) = factory.createLaunch(params);
        assertTrue(factory.isLaunchToken(token), "launched once open");
    }

    /// @dev `run()` deploys from its sender. A test cannot prank across a broadcast, so the sender here is this
    ///      test contract; with `forge script` it is the address given as `--sender`.
    function test_run_readsItsParametersFromTheEnvironment() public {
        vm.setEnv("LAUNCH_FACTORY_OWNER", vm.toString(owner));
        vm.setEnv("LAUNCH_FACTORY_PROTOCOL_FEE_RECIPIENT", vm.toString(protocolFeeRecipient));
        vm.setEnv("LAUNCH_FACTORY_PRICE_UPDATER", vm.toString(priceUpdater));
        DeployLaunchFactory.Deployment memory other = script.run();

        assertTrue(address(other.factory) != address(factory), "a second, separate suite");
        assertTrue(address(other.hook) != address(hook), "with its own hook");
        assertEq(uint160(address(other.hook)) & 0x3FFF, 0x2ACC, "hook permission bits");
        assertEq(other.factory.owner(), address(this), "the sender deployed it");
        assertEq(other.hook.deployer(), address(this), "the sender wired the hook");
        assertEq(other.factory.pendingOwner(), owner, "owner from the environment");
        assertEq(other.factory.priceUpdater(), priceUpdater, "price updater from the environment");
        assertEq(
            other.factory.taxPolicy().protocolFeeConfiguration.protocolFeeRecipient,
            protocolFeeRecipient,
            "fee recipient from the environment"
        );
        assertEq(other.quotesRegistered, d.quotesRegistered, "same pairs");
        assertFalse(other.factory.launchCreationEnabled(), "closed");
    }

    // ------------------------------------------------------------------
    // Pairs
    // ------------------------------------------------------------------

    /// @dev Where the EVM cannot run Base-native tokens (stock `forge`), their decimals on our side come from the
    ///      source factory's record (see the deploy script), so for them only the registered flag and the start
    ///      tick are independent checks. Where it can (`base-forge`), the factory asked each token itself and no
    ///      local answer was needed.
    function test_allPairsAreRegisteredAsOnTheSource() public view {
        DeployLaunchFactory.ListedToken[] memory tokens =
            abi.decode(vm.parseJson(vm.readFile(QUOTE_LIST), ".tokens"), (DeployLaunchFactory.ListedToken[]));
        assertEq(tokens.length, 457, "pairs in the list");
        assertEq(d.quotesRegistered, 457, "pairs registered");
        assertEq(d.quotesSkipped, 0, "pairs skipped");

        TaxRWAERC20LaunchpadFactory source = TaxRWAERC20LaunchpadFactory(SOURCE_FACTORY);
        int24 spacing = factory.tickSpacing();
        uint256 native;
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i].token;
            (bool registered, uint8 decimals, int24 startTick) = factory.quoteConfig(token);
            (bool theirRegistered, uint8 theirDecimals, int24 theirStartTick) = source.quoteConfig(token);
            assertTrue(theirRegistered, "registered on the source");
            assertTrue(registered, "registered on ours");
            assertEq(decimals, theirDecimals, "decimals");
            assertEq(decimals, tokens[i].decimals, "decimals as listed");
            assertEq(startTick, theirStartTick, "start tick");
            assertEq(startTick % spacing, 0, "start tick on the spacing grid");
            assertEq(factory.quoteRevision(token), 1, "first revision");
            if (script.isNativeToken(token)) ++native;
        }
        assertEq(native, 443, "Base-native tokens among the pairs");
        if (_runsNativeTokens()) {
            assertEq(d.nativeQuotes, 0, "this EVM runs native tokens: no local decimals answer was needed");
        } else {
            assertEq(d.nativeQuotes, native, "every native token needed the local decimals answer");
        }

        // a token outside the list is not a pair
        (bool unlisted,,) = factory.quoteConfig(address(0xdead));
        assertFalse(unlisted, "unlisted token");
    }

    // ------------------------------------------------------------------
    // Token address suffix
    // ------------------------------------------------------------------

    function test_tokenAddressMustEndInBbbb() public {
        _openLaunches();
        TaxLaunchpadFactoryCore.LaunchParams memory params = _launchParams(NATIVE, 2_000_000, false);

        // a salt that the source factory would accept: its token address ends in 0xcccc
        params.creatorSalt = _mineSalt(params, creator, 0xcccc);
        address rejected = _predict(params, creator);
        assertEq(uint160(rejected) & 0xffff, 0xcccc, "the mined address ends in cccc");
        vm.prank(creator);
        vm.expectRevert(
            abi.encodeWithSelector(TaxRWAERC20LaunchpadFactory.InvalidTokenAddressSuffix.selector, rejected)
        );
        factory.createLaunch(params);

        // an unmined salt
        params.creatorSalt = keccak256("bootr.fork.launchfactory.unmined");
        address unmined = _predict(params, creator);
        assertTrue(uint160(unmined) & 0xffff != 0xbbbb, "the unmined address does not end in bbbb");
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(TaxRWAERC20LaunchpadFactory.InvalidTokenAddressSuffix.selector, unmined));
        factory.createLaunch(params);

        // the mined 0xbbbb salt launches, at the predicted address
        params.creatorSalt = _mineSalt(params, creator, 0xbbbb);
        address predicted = _predict(params, creator);
        vm.prank(creator);
        (address token,) = factory.createLaunch(params);
        assertEq(token, predicted, "token at the predicted address");
        assertEq(uint160(token) & 0xffff, 0xbbbb, "token address ends in bbbb");
    }

    // ------------------------------------------------------------------
    // Launch, buy, sell and the protocol share
    // ------------------------------------------------------------------

    /// @dev 2% tax: a tenth of it would be 0.2% of the trade, so the 0.5% floor applies.
    function test_ethPair_launchBuySell_protocolShareAtTheFloor() public {
        _openLaunches();
        _launchBuySellAndCheckShare(NATIVE, 2_000_000, 500_000, 0.01 ether);
    }

    /// @dev 7% tax: the protocol share is the plain tenth, 0.7% of the trade.
    function test_usdcPair_launchBuySell_protocolShareIsATenthOfTheTax() public {
        _openLaunches();
        _launchBuySellAndCheckShare(USDC, 7_000_000, 700_000, 50e6);
    }

    /// @dev 10% tax, the highest allowed: a tenth of it is 1% of the trade, which is also the ceiling.
    function test_cbbtcPair_launchBuySell_protocolShareAtTheCeiling() public {
        _openLaunches();
        _launchBuySellAndCheckShare(CBBTC, 10_000_000, 1_000_000, 100_000);
    }

    /// @dev In the first 20 seconds a buy pays 99% in total, and everything above the tax goes to the protocol
    ///      fee recipient too.
    function test_antiSnipeSurchargeGoesToOurRecipient() public {
        _openLaunches();
        (address token, PoolKey memory key) = _launch(NATIVE, 5_000_000, true);
        uint256 amountIn = 0.01 ether;

        uint256 owedBefore = escrow.owed(protocolFeeRecipient, NATIVE);
        SwapCredits memory credits = _swap(key, NATIVE, token, amountIn);

        assertEq(credits.quoteFee, amountIn * 99 / 100, "99% of the buy is taken at the start");
        assertEq(credits.protocolRecipient, protocolFeeRecipient, "protocol share recipient");
        assertEq(credits.antiSnipeRecipient, protocolFeeRecipient, "surcharge recipient");
        assertApproxEqAbs(credits.protocol, amountIn * 500_000 / SCALE, 1, "protocol share: 0.5% of the buy");
        assertApproxEqAbs(credits.antiSnipe, amountIn * 94_000_000 / SCALE, 1, "surcharge: 99% - 5%");
        assertEq(
            escrow.owed(protocolFeeRecipient, NATIVE) - owedBefore,
            credits.protocol + credits.antiSnipe,
            "both are owed to our recipient"
        );
        assertEq(credits.quoteFee, credits.protocol + credits.antiSnipe + credits.creator, "nothing else was taken");

        // after the window the buy pays the plain tax
        vm.warp(block.timestamp + 21);
        credits = _swap(key, NATIVE, token, amountIn);
        assertEq(credits.quoteFee, amountIn * 5_000_000 / SCALE, "5% after the window");
        assertEq(credits.antiSnipe, 0, "no surcharge after the window");
    }

    /// @dev A launch never calls the paired token, so a coin can be launched against a Base-native stock token
    ///      on any fork. Buying or selling it moves the stock token, which stock `forge` cannot execute and
    ///      `base-forge` can: the second half of this test (a buy, a sell and the protocol share paid out, all in
    ///      the stock token) runs only where the EVM runs it.
    function test_stockPair_launches_andTradesWhereTheEvmRunsTheStockToken() public {
        _openLaunches();
        assertTrue(script.isNativeToken(AAPL), "AAPLc is a Base-native token");
        (bool registered, uint8 decimals, int24 frame) = factory.quoteConfig(AAPL);
        assertTrue(registered, "AAPLc is a pair");
        assertEq(decimals, 8, "AAPLc decimals");

        (address token, PoolKey memory key) = _launch(AAPL, 5_000_000, false);
        assertEq(uint160(token) & 0xffff, 0xbbbb, "token address ends in bbbb");

        // the pool opens at the pair's start tick, with the whole supply in it
        bool tokenIsCurrency0 = Currency.unwrap(key.currency0) == token;
        int24 expectedTick = tokenIsCurrency0 ? frame - factory.tickSpacing() : -frame;
        (uint160 sqrtPriceX96, int24 tick,,) = POOL_MANAGER.getSlot0(key.toId());
        assertTrue(sqrtPriceX96 != 0, "pool initialized");
        assertEq(tick, expectedTick, "pool opens at the pair's start tick");
        // the whole supply went into the pool (liquidity rounding can leave dust with the hook)
        uint256 seeded = IERC20(token).balanceOf(address(POOL_MANAGER));
        assertEq(seeded + IERC20(token).balanceOf(address(hook)), factory.launchSupply(), "supply is in the pool");
        assertApproxEqRel(seeded, factory.launchSupply(), 1e12, "all but dust seeded");
        (bool initialized,, address poolToken, address quoteToken,,,,,,,,,) = hook.poolConfig(key.toId());
        assertTrue(initialized && poolToken == token && quoteToken == AAPL, "pool registered against AAPLc");

        if (!_runsNativeTokens()) {
            console2.log("stock pair: this EVM cannot run Base-native tokens, so the pair was launched but not traded");
            console2.log("            (run this test with base-forge for the buy, the sell and the payout)");
            return;
        }
        // 5% tax: a tenth of it is 0.5% of the trade, which is also the floor. Half an AAPLc in.
        _buySellAndCheckShare(token, key, AAPL, 5_000_000, 500_000, 0.5e8);
        console2.log("stock pair: buy, sell and the protocol share's payout in AAPLc ran on this EVM");
    }

    // ------------------------------------------------------------------
    // Access control
    // ------------------------------------------------------------------

    function test_ownerOnlyFunctionsRejectStrangers() public {
        _openLaunches();
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        IRWAQuoteRegistry.QuoteRegistration[] memory registrations = new IRWAQuoteRegistry.QuoteRegistration[](1);
        registrations[0] = IRWAQuoteRegistry.QuoteRegistration({quoteToken: USDC, startTickToken0Frame: 0});
        address[] memory tokens = new address[](1);
        tokens[0] = USDC;
        TaxFeeMath.TaxPolicy memory policy = factory.taxPolicy();
        policy.protocolFeeConfiguration.protocolFeeRecipient = stranger;
        TaxLaunchpadFactoryCore.Band[] memory bands = script.bandTemplate();
        (,, int24 startTick) = factory.quoteConfig(USDC);
        IRWAQuoteRegistry.QuoteTickUpdate[] memory updates = new IRWAQuoteRegistry.QuoteTickUpdate[](1);
        updates[0] = IRWAQuoteRegistry.QuoteTickUpdate({
            quoteToken: USDC, newStartTickToken0Frame: startTick + 200, expectedRevision: 1
        });

        vm.startPrank(stranger);
        vm.expectRevert(unauthorized);
        factory.registerQuote(address(0xdead), 0);
        vm.expectRevert(unauthorized);
        factory.batchRegisterQuotes(registrations);
        vm.expectRevert(unauthorized);
        factory.unregisterQuote(USDC);
        vm.expectRevert(unauthorized);
        factory.batchUnregisterQuotes(tokens);
        vm.expectRevert(unauthorized);
        factory.setPriceUpdater(stranger);
        vm.expectRevert(unauthorized);
        factory.setLaunchCreationEnabled(false);
        vm.expectRevert(unauthorized);
        factory.setBandTemplate(bands);
        vm.expectRevert(unauthorized);
        factory.setTaxPolicy(policy);
        vm.expectRevert(unauthorized);
        factory.setTaxFeeBounds(policy.taxFeeBounds);
        vm.expectRevert(unauthorized);
        factory.setProtocolFeeConfiguration(policy.protocolFeeConfiguration);
        vm.expectRevert(unauthorized);
        factory.setAntiSnipeConfiguration(policy.antiSnipeConfiguration);
        vm.expectRevert(unauthorized);
        factory.setMinimumDividendHoldingRequirement(1);
        vm.expectRevert(unauthorized);
        factory.setDefaultDividendExclusion(stranger, true);
        vm.expectRevert(unauthorized);
        factory.setLaunchSupply(1_000_000e18);
        vm.expectRevert(unauthorized);
        factory.setTickSpacing(60);
        vm.expectRevert(unauthorized);
        factory.setAnnouncementRegistry(stranger);
        vm.expectRevert(unauthorized);
        factory.setLaunchBuyAdapter(address(0));
        vm.expectRevert(unauthorized);
        factory.setNativeLaunchFee(1);
        vm.expectRevert(unauthorized);
        factory.transferCreatorAdmin(stranger);
        vm.expectRevert(unauthorized);
        factory.cancelCreatorAdminTransfer();
        vm.expectRevert(unauthorized);
        factory.revokeCreatorAdmin();
        vm.expectRevert(unauthorized);
        factory.transferOwnership(stranger);
        vm.expectRevert(unauthorized);
        factory.renounceOwnership();

        // pair start ticks: the owner and the price updater only
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.UnauthorizedPriceUpdater.selector);
        factory.setQuoteStartTick(USDC, startTick + 200, 1);
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.UnauthorizedPriceUpdater.selector);
        factory.batchSetQuoteStartTicks(updates);

        // the pieces around the factory take orders from the factory or the hook only
        vm.expectRevert(TaxLaunchHook.NotFactory.selector);
        hook.setLaunchBuyAdapter(stranger);
        vm.expectRevert(FeeEscrow.NotHook.selector);
        escrow.credit(stranger, NATIVE, 1);
        vm.expectRevert(TaxLaunchTokenDeployer.Unauthorized.selector);
        d.tokenDeployer.initializeFactory(address(factory));
        vm.stopPrank();

        // the price updater moves a start tick and can do nothing else
        vm.startPrank(priceUpdater);
        factory.batchSetQuoteStartTicks(updates);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, priceUpdater));
        factory.unregisterQuote(USDC);
        vm.stopPrank();
        (,, int24 moved) = factory.quoteConfig(USDC);
        assertEq(moved, startTick + 200, "the price updater moved the start tick");
        assertEq(factory.quoteRevision(USDC), 2, "second revision");

        // the owner is let through
        vm.prank(owner);
        factory.setNativeLaunchFee(1);
        assertEq(factory.nativeLaunchFee(), 1, "the owner set the launch fee");
    }

    // ------------------------------------------------------------------
    // Fixture
    // ------------------------------------------------------------------

    /// @dev What the owner does after the deploy script.
    function _openLaunches() internal {
        vm.startPrank(owner);
        factory.acceptOwnership();
        factory.setLaunchCreationEnabled(true);
        vm.stopPrank();
    }

    /// @dev Launch against `quote` with `taxRate` on both sides, buy with `amountIn`, sell half of what was
    ///      bought, and check after each trade that `protocolRate` of the trade is owed to our recipient and
    ///      that it can be paid out.
    function _launchBuySellAndCheckShare(address quote, uint32 taxRate, uint256 protocolRate, uint256 amountIn)
        internal
    {
        (address token, PoolKey memory key) = _launch(quote, taxRate, false);
        _buySellAndCheckShare(token, key, quote, taxRate, protocolRate, amountIn);
    }

    /// @dev The trading half of `_launchBuySellAndCheckShare`, for a coin that is already launched.
    function _buySellAndCheckShare(
        address token,
        PoolKey memory key,
        address quote,
        uint32 taxRate,
        uint256 protocolRate,
        uint256 amountIn
    ) internal {
        assertEq(uint160(token) & 0xffff, 0xbbbb, "token address ends in bbbb");
        assertEq(IERC20(token).totalSupply(), factory.launchSupply(), "supply");
        (bool initialized,, address poolToken, address quoteToken,,,,,,,,,) = hook.poolConfig(key.toId());
        assertTrue(initialized && poolToken == token && quoteToken == quote, "pool registered against the pair");
        // the rate the hook reports is the clamped tenth of the tax
        (TaxFeeMath.Rates memory rates,) = hook.effectiveFeeRates(key.toId(), true);
        assertEq(rates.protocolRate, protocolRate * SCALE * SCALE, "protocol rate reported by the hook");
        assertEq(rates.quoteRate, uint256(taxRate) * SCALE * SCALE, "whole tax reported by the hook");

        // ---- buy ----
        uint256 protocolOwed = escrow.owed(protocolFeeRecipient, quote);
        uint256 creatorOwed = escrow.owed(creator, quote);
        uint256 coinsBefore = IERC20(token).balanceOf(trader);
        SwapCredits memory credits = _swap(key, quote, token, amountIn);
        uint256 bought = IERC20(token).balanceOf(trader) - coinsBefore;
        assertGt(bought, 0, "the buy returned coins");
        assertEq(credits.quoteFee, amountIn * taxRate / SCALE, "buy: the tax is taxRate of what was paid");
        _checkShare(credits, amountIn, taxRate, protocolRate);
        assertEq(escrow.owed(protocolFeeRecipient, quote) - protocolOwed, credits.protocol, "buy: owed to us");
        assertEq(escrow.owed(creator, quote) - creatorOwed, credits.creator, "buy: owed to the creator");

        // ---- sell half ----
        protocolOwed = escrow.owed(protocolFeeRecipient, quote);
        uint256 quoteBefore = _balance(quote, trader);
        credits = _swap(key, token, quote, bought / 2);
        uint256 received = _balance(quote, trader) - quoteBefore;
        assertGt(received, 0, "the sell paid out");
        // the tax is taken from what the pool paid: the seller gets the rest
        uint256 gross = received + credits.quoteFee;
        assertEq(credits.quoteFee, gross * taxRate / SCALE, "sell: the tax is taxRate of what the pool paid");
        _checkShare(credits, gross, taxRate, protocolRate);
        assertEq(escrow.owed(protocolFeeRecipient, quote) - protocolOwed, credits.protocol, "sell: owed to us");

        // ---- pay out ----
        uint256 owed = escrow.owed(protocolFeeRecipient, quote);
        uint256 balanceBefore = _balance(quote, protocolFeeRecipient);
        vm.prank(stranger); // anyone may trigger it, the money goes to the recipient
        escrow.claimFor(protocolFeeRecipient, quote);
        assertEq(_balance(quote, protocolFeeRecipient) - balanceBefore, owed, "the protocol share reached us");
        assertEq(escrow.owed(protocolFeeRecipient, quote), 0, "nothing left owed");
    }

    /// @dev The protocol share of one swap: credited to our recipient, `protocolRate` of the traded amount, the
    ///      rest of the tax to the creator.
    function _checkShare(SwapCredits memory credits, uint256 traded, uint32 taxRate, uint256 protocolRate)
        internal
        view
    {
        assertEq(credits.protocolRecipient, protocolFeeRecipient, "protocol share recipient");
        assertEq(credits.protocol, credits.quoteFee * protocolRate / taxRate, "protocol share of the tax");
        assertApproxEqAbs(credits.protocol, traded * protocolRate / SCALE, 1, "protocol share of the trade");
        assertEq(credits.antiSnipe, 0, "no surcharge");
        assertEq(credits.creator, credits.quoteFee - credits.protocol, "the creator gets the rest");
    }

    function _launchParams(address quote, uint32 taxRate, bool antiSnipe)
        internal
        view
        returns (TaxLaunchpadFactoryCore.LaunchParams memory params)
    {
        params.tokenName = "Fork Coin";
        params.tokenSymbol = "FORK";
        params.tokenContractURI = "https://bootr.fun/tokens/fork-launch.json";
        params.quoteToken = quote;
        params.expectedConfigVersion = factory.configVersion();
        params.deadline = uint64(block.timestamp + 1 hours);
        params.taxConfiguration.buyTaxRate = taxRate;
        params.taxConfiguration.sellTaxRate = taxRate;
        params.taxConfiguration.creatorAllocationShare = uint32(SCALE); // all of the tax left after the protocol
        params.creatorFeeRecipient = creator;
        params.antiSnipeEnabled = antiSnipe;
        params.metadataKeys = new string[](0);
        params.metadataValues = new string[](0);
        params.feeSlots = new TaxLaunchHook.FeeSlotInput[](0);
    }

    function _launch(address quote, uint32 taxRate, bool antiSnipe)
        internal
        returns (address token, PoolKey memory key)
    {
        TaxLaunchpadFactoryCore.LaunchParams memory params = _launchParams(quote, taxRate, antiSnipe);
        params.creatorSalt = _mineSalt(params, creator, 0xbbbb);
        vm.prank(creator);
        PoolId poolId;
        (token, poolId) = factory.createLaunch(params);

        (Currency currency0, Currency currency1) = uint160(token) < uint160(quote)
            ? (Currency.wrap(token), Currency.wrap(quote))
            : (Currency.wrap(quote), Currency.wrap(token));
        key = PoolKey(currency0, currency1, 0, factory.tickSpacing(), IHooks(address(hook)));
        assertEq(PoolId.unwrap(key.toId()), PoolId.unwrap(poolId), "pool id");
    }

    function _predict(TaxLaunchpadFactoryCore.LaunchParams memory params, address originalCreator)
        internal
        view
        returns (address)
    {
        bytes32 scopedSalt = keccak256(abi.encode(originalCreator, params.creatorSalt));
        bytes32 initCodeHash = factory.launchTokenInitCodeHash(params);
        return address(
            uint160(
                uint256(keccak256(abi.encodePacked(bytes1(0xff), address(d.tokenDeployer), scopedSalt, initCodeHash)))
            )
        );
    }

    /// @dev The first creator salt whose token address ends in `suffix`: what the launch form does off chain.
    ///      The factory scopes the salt to the launcher: `keccak256(abi.encode(originalCreator, creatorSalt))`.
    function _mineSalt(TaxLaunchpadFactoryCore.LaunchParams memory params, address originalCreator, uint16 suffix)
        internal
        view
        returns (bytes32)
    {
        bytes32 initCodeHash = factory.launchTokenInitCodeHash(params);
        bytes memory preimage = abi.encodePacked(bytes1(0xff), address(d.tokenDeployer), bytes32(0), initCodeHash);
        for (uint256 i; i < 5_000_000; ++i) {
            bytes32 digest;
            assembly ("memory-safe") {
                mstore(0x00, originalCreator)
                mstore(0x20, i)
                mstore(add(preimage, 0x35), keccak256(0x00, 0x40))
                digest := keccak256(add(preimage, 0x20), 85)
            }
            if (uint16(uint160(uint256(digest))) == suffix) return bytes32(i);
        }
        revert("no salt found");
    }

    function _balance(address asset, address who) internal view returns (uint256) {
        return asset == NATIVE ? who.balance : IERC20(asset).balanceOf(who);
    }

    /// @dev Whether this EVM runs Base-native tokens (the stock tokens): `base-forge` does, stock `forge` does
    ///      not. The probe is gas-capped because an EVM that cannot run the token burns all the gas it is given.
    function _runsNativeTokens() internal view returns (bool) {
        (bool answered, bytes memory ret) = AAPL.staticcall{gas: 100_000}(abi.encodeCall(IERC20.balanceOf, (trader)));
        return answered && ret.length == 32;
    }

    /// @dev One exact-input swap by the trader through the Universal Router, as a wallet does it (native ETH
    ///      from msg.value, tokens through Permit2). Returns what the hook credited.
    function _swap(PoolKey memory key, address tokenIn, address tokenOut, uint256 amountIn)
        internal
        returns (SwapCredits memory credits)
    {
        uint256 value;
        if (tokenIn == NATIVE) {
            vm.deal(trader, trader.balance + amountIn);
            value = amountIn;
        } else if (script.isNativeToken(tokenIn)) {
            // A Base-native token has no storage for `deal` to write, so it is moved from the largest holder at
            // hand, the Uniswap v4 pool manager (test-only: the pools it belongs to are not used here).
            vm.prank(address(POOL_MANAGER));
            IERC20(tokenIn).transfer(trader, amountIn);
        } else if (!factory.isLaunchToken(tokenIn)) {
            deal(tokenIn, trader, IERC20(tokenIn).balanceOf(trader) + amountIn);
        }
        vm.startPrank(trader);
        if (tokenIn != NATIVE) {
            IERC20(tokenIn).approve(PERMIT2, amountIn);
            IPermit2(PERMIT2).approve(tokenIn, UNIVERSAL_ROUTER, uint160(amountIn), uint48(block.timestamp + 1 hours));
        }
        bytes[] memory actionParams = new bytes[](3);
        actionParams[0] = abi.encode(
            ExactInputSingleParams({
                poolKey: key,
                zeroForOne: tokenIn == Currency.unwrap(key.currency0),
                amountIn: uint128(amountIn),
                amountOutMinimum: 1,
                hookData: ""
            })
        );
        actionParams[1] = abi.encode(tokenIn, amountIn);
        actionParams[2] = abi.encode(tokenOut, uint256(1));
        bytes[] memory inputs = new bytes[](1);
        inputs[0] =
            abi.encode(abi.encodePacked(ACTION_SWAP_EXACT_IN_SINGLE, ACTION_SETTLE_ALL, ACTION_TAKE_ALL), actionParams);
        vm.recordLogs();
        IUniversalRouter(UNIVERSAL_ROUTER).execute{value: value}(abi.encodePacked(CMD_V4_SWAP), inputs, block.timestamp);
        vm.stopPrank();
        credits = _credits(vm.getRecordedLogs(), PoolId.unwrap(key.toId()));
    }

    function _credits(Vm.Log[] memory logs, bytes32 poolId) internal view returns (SwapCredits memory credits) {
        uint256 trades;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (entry.emitter != address(hook) || entry.topics.length < 2 || entry.topics[1] != poolId) continue;
            bytes32 signature = entry.topics[0];
            if (signature == TaxLaunchHook.Trade.selector) {
                (, credits.quoteFee,) = abi.decode(entry.data, (address, uint256, bytes32));
                ++trades;
            } else if (signature == TaxLaunchHook.ProtocolFeeCredited.selector) {
                (, uint256 amount) = abi.decode(entry.data, (address, uint256));
                credits.protocol += amount;
                credits.protocolRecipient = address(uint160(uint256(entry.topics[2])));
            } else if (signature == TaxLaunchHook.AntiSnipeFeeCredited.selector) {
                (, uint256 amount) = abi.decode(entry.data, (address, uint256));
                credits.antiSnipe += amount;
                credits.antiSnipeRecipient = address(uint160(uint256(entry.topics[2])));
            } else if (signature == TaxLaunchHook.CreatorTaxCredited.selector) {
                (, uint256 amount) = abi.decode(entry.data, (address, uint256));
                credits.creator += amount;
            }
        }
        assertEq(trades, 1, "one trade on the pool");
    }
}
