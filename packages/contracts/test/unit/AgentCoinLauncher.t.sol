// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {BootrAgentCoinLauncher} from "../../src/BootrAgentCoinLauncher.sol";
import {BootrLaunchBase} from "../../src/BootrLaunchBase.sol";
import {ILaunchFactory, LaunchSuite} from "../../src/interfaces/ILaunchFactory.sol";
import {KernelLib} from "../../src/interfaces/IKernel.sol";
import {PoolKey} from "../../src/interfaces/IUniswapV4.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {
    MockIdentityRegistry,
    MockKernelFactory,
    MockLaunchFactory,
    MockLaunchGate,
    MockPrivacyWrapper,
    MockV3PoolFactory,
    MockWrapperFactory
} from "../mocks/MockLaunchSuite.sol";

/// @dev An owner that calls `rescue` again while a rescue is paying it ETH.
contract AgentLauncherReenteringOwner {
    BootrAgentCoinLauncher public launcher;
    bytes public reentryError;

    function setLauncher(BootrAgentCoinLauncher launcher_) external {
        launcher = launcher_;
    }

    function accept() external {
        launcher.acceptOwnership();
    }

    function rescue(address token, address to, uint256 amount) external {
        launcher.rescue(token, to, amount);
    }

    receive() external payable {
        try launcher.rescue(address(0), address(this), 1) {}
        catch (bytes memory err) {
            reentryError = err;
        }
    }
}

/// @dev Exposes the launcher's internals that the unit tests check directly: a coin's records (normally written
///      by `launch`) and the factory `LaunchParams` the launcher builds.
contract AgentLauncherHarness is BootrAgentCoinLauncher {
    constructor(address owner_, Deps memory deps, AgentDefaults memory d, uint16 minPlatformBps_)
        BootrAgentCoinLauncher(owner_, deps, d, minPlatformBps_)
    {}

    /// @dev A coin as `launch` records it, with the tick spacing the factory had at that moment.
    function seedCoin(address token, address creator, address quote, bool editable) external {
        coinCreator[token] = creator;
        quoteOf[token] = quote;
        metadataEditable[token] = editable;
        tickSpacingOf[token] = factory.tickSpacing();
    }

    function exposedSuiteParams(LaunchParams calldata p, TokenSettings calldata s, address kernel, address creator)
        external
        view
        returns (LaunchSuite.LaunchParams memory)
    {
        Terms memory t = _terms();
        return _suiteParams(_text(p), s, _feeSlots(s, _slotWeights(s, t), t, kernel), creator, s.expectedConfigVersion);
    }
}

/// @dev No-fork unit tests for BootrAgentCoinLauncher: the agent defaults and their bounds, the paired-asset
///      allow-list, every per-launch rule of the token settings (tax bounds, share sums, reward rows and their
///      admins, the dividend minimum), the slot weights and their rounding, the factory parameters built from the
///      settings, the creator-only image and metadata edits with the lock, and whole launches against mocks of
///      the factory, the kernel factory, the identity registry, the gate and the wrapper factory: fee and
///      refund, the dev buy's route, and privacy at launch, later, with a wrapper that already exists and with
///      no wrapper factory. Launches against the real suite run on the fork (test/fork/LaunchersFork.t.sol).
contract AgentCoinLauncherTest is Test {
    AgentLauncherHarness launcher;
    MockLaunchFactory factory;
    MockV3PoolFactory v3Factory;
    MockWrapperFactory wrapperFactory;
    MockKernelFactory kernelFactory;
    MockIdentityRegistry identity;
    MockLaunchGate gate;
    MockERC20 usdc;
    address weth = makeAddr("weth");
    address owner = makeAddr("owner");
    address platform = makeAddr("platform");
    address guardian = makeAddr("guardian");
    address feeEscrow = makeAddr("feeEscrow");
    address creator = makeAddr("creator");
    address stranger = makeAddr("stranger");
    address constant NATIVE = address(0);
    address USDC;

    // the three events every Bootr agent launcher shares, by signature: one decoder reads every path
    bytes32 constant AGENT_LAUNCHED_TOPIC = keccak256(
        "AgentLaunched(address,address,address,address,uint256,(uint24,uint16,uint16,uint16,uint16,address,uint256,uint32),bytes32,string,string,address)"
    );
    bytes32 constant LAUNCH_CONTEXT_TOPIC = keccak256("LaunchContext(address,string)");
    bytes32 constant LAUNCH_FEE_PAID_TOPIC = keccak256("LaunchFeePaid(address,address,uint256)");

    function _deps() internal view returns (BootrAgentCoinLauncher.Deps memory d) {
        d = BootrAgentCoinLauncher.Deps({
            factory: address(factory),
            weth: weth,
            uniswapV3Factory: address(v3Factory),
            wrapperFactory: address(wrapperFactory),
            usdc: USDC,
            identityRegistry: address(identity),
            kernelFactory: address(kernelFactory),
            guardian: guardian,
            gate: address(gate)
        });
    }

    function _defaults() internal view returns (BootrAgentCoinLauncher.AgentDefaults memory) {
        return BootrAgentCoinLauncher.AgentDefaults({
            agentShareBps: 500,
            platformShareBps: 3000,
            platformRecipient: platform,
            minFuelUsdc: 25e6,
            dormancyPeriod: 90 days,
            minTaxBps: 10_000,
            maxTaxBps: 50_000,
            maxRewardRows: 5
        });
    }

    function setUp() public {
        factory = new MockLaunchFactory(feeEscrow);
        v3Factory = new MockV3PoolFactory();
        wrapperFactory = new MockWrapperFactory();
        kernelFactory = new MockKernelFactory();
        identity = new MockIdentityRegistry();
        gate = new MockLaunchGate();
        usdc = new MockERC20("USD Coin", "USDC", 6);
        USDC = address(usdc);
        factory.setQuoteRegistered(USDC, true);
        launcher = new AgentLauncherHarness(owner, _deps(), _defaults(), 1000);
        gate.setLauncher(address(launcher), true);
        vm.startPrank(owner);
        launcher.setQuoteAllowed(NATIVE, true);
        launcher.setQuoteAllowed(USDC, true);
        vm.stopPrank();

        usdc.mint(creator, 10_000e6);
        vm.deal(creator, 100 ether);
        vm.prank(creator);
        usdc.approve(address(launcher), type(uint256).max);
    }

    /// @dev The recommended settings: ETH, 1.5% both ways, all to creator funds, one row (the creator, admin the
    ///      creator), anti-snipe on, editable metadata, no privacy; pinned to the mock factory's config version.
    function _settings() internal view returns (BootrLaunchBase.TokenSettings memory s) {
        s.quoteToken = NATIVE;
        s.expectedConfigVersion = 7;
        s.expectedAgentShareBps = 500;
        s.expectedPlatformShareBps = 3000;
        s.buyTaxBps = 15_000;
        s.sellTaxBps = 15_000;
        s.rewards = new BootrLaunchBase.RewardInput[](1);
        s.rewards[0] = BootrLaunchBase.RewardInput({recipient: creator, admin: creator, bps: 10_000});
        s.antiSnipe = true;
        s.metadataEditable = true;
        s.contractURI = "https://bootr.fun/tokens/launch-1.json";
    }

    function _rows(uint256 n) internal returns (BootrLaunchBase.RewardInput[] memory rows) {
        rows = new BootrLaunchBase.RewardInput[](n);
        uint16 each = uint16(10_000 / n);
        for (uint256 i; i < n; ++i) {
            address who = makeAddr(string.concat("row", vm.toString(i)));
            rows[i] = BootrLaunchBase.RewardInput({recipient: who, admin: who, bps: each});
        }
        rows[0].bps += uint16(10_000 - uint256(each) * n);
    }

    function _params() internal pure returns (BootrAgentCoinLauncher.LaunchParams memory p) {
        p.name = "Agent";
        p.symbol = "AGT";
        p.image = "https://bootr.fun/images/a.png";
        p.metadata = '{"description":"an agent","socialMediaUrls":[],"auditUrls":[]}';
        p.context = '{"interface":"Bootr","platform":"bootr.fun","id":"draft-1"}';
        p.fuelUsdc = 25e6;
        p.workerHash = keccak256("worker");
        p.model = "model";
        p.agentURI = "https://bootr.fun/agents/a.json";
    }

    function _weights(BootrLaunchBase.TokenSettings memory s) internal view returns (uint16[] memory) {
        return launcher.previewSlotWeights(s);
    }

    function _expectWeightsRevert(BootrLaunchBase.TokenSettings memory s, bytes memory err) internal {
        vm.expectRevert(err);
        launcher.previewSlotWeights(s);
    }

    /// @dev The address the mock factory gives the next coin.
    function _nextToken() internal view returns (address) {
        return vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
    }

    function _launch(
        BootrAgentCoinLauncher.LaunchParams memory p,
        BootrLaunchBase.TokenSettings memory s,
        uint256 value
    ) internal returns (address token, address kernel) {
        vm.prank(creator);
        (token, kernel,,) = launcher.launch{value: value}(p, s);
    }

    // ------------------------------------------------------------------
    // Defaults and constants
    // ------------------------------------------------------------------

    function test_defaultsAndConstants() public view {
        (uint16 a, uint16 p, address r, uint256 f, uint32 d, uint24 lo, uint24 hi, uint8 rows) =
            launcher.agentDefaults();
        assertEq(a, 500, "agent 5% of the pool left after the protocol share");
        assertEq(p, 3000, "platform 30%");
        assertEq(r, platform);
        assertEq(f, 25e6);
        assertEq(d, 90 days);
        assertEq(lo, 10_000, "1% per side");
        assertEq(hi, 50_000, "5% per side");
        assertEq(rows, 5, "the creator's row and four extras");
        assertEq(launcher.minPlatformBps(), 1000);
        assertEq(launcher.MIN_AGENT_SHARE_BPS(), 500);
        assertEq(launcher.MAX_LOCKED_SHARE_BPS(), 5000);
        assertEq(launcher.MAX_REWARD_ROWS(), 5, "7 slots - agent - platform");
        assertEq(launcher.MAX_TAX_CEILING_BPS(), 100_000);
        assertEq(launcher.MAX_LAUNCH_FEE_WEI(), 0.05 ether);
        assertEq(launcher.MIN_DORMANCY_PERIOD(), 30 days);
        assertEq(launcher.launchFeeWei(), 0);
        assertEq(launcher.owner(), owner);
        assertEq(launcher.ROOT_VALIDATION_ID(), KernelLib.validatorId(guardian));
        assertEq(launcher.DEAD(), 0x000000000000000000000000000000000000dEaD);
        // the hook and the fee escrow are read from the factory, not passed in
        assertEq(address(launcher.factory()), address(factory));
        assertEq(launcher.hook(), factory.hook());
        assertEq(launcher.feeEscrow(), feeEscrow);
        assertEq(launcher.weth(), weth);
        assertEq(address(launcher.uniswapV3Factory()), address(v3Factory));
        assertEq(launcher.wrapperFactory(), address(wrapperFactory));
        assertEq(address(launcher.usdc()), USDC);
        assertEq(launcher.guardian(), guardian);
        assertEq(address(launcher.gate()), address(gate));
        assertEq(LaunchSuite.TOKEN_ADDRESS_SUFFIX, 0xbbbb);
    }

    /// @dev The three shared events keep the signatures the indexer's decoder already reads.
    function test_sharedEventSignaturesAreUnchanged() public pure {
        assertEq(BootrAgentCoinLauncher.AgentLaunched.selector, AGENT_LAUNCHED_TOPIC);
        assertEq(
            AGENT_LAUNCHED_TOPIC, 0xc9d967d19e939864ef5550900afe2c9714b71971186da2ce1c7f644c3c6db6c8, "AgentLaunched"
        );
        assertEq(BootrLaunchBase.LaunchContext.selector, LAUNCH_CONTEXT_TOPIC);
        assertEq(
            LAUNCH_CONTEXT_TOPIC, 0xcb51cc1b0009060a63145e9faa643bafb337b78450fb734854d89a0cd87379e2, "LaunchContext"
        );
        assertEq(BootrLaunchBase.LaunchFeePaid.selector, LAUNCH_FEE_PAID_TOPIC);
        assertEq(
            LAUNCH_FEE_PAID_TOPIC, 0x4cef2d27cdf43d743c3c66401182e93989938e77d1be10f3ab9e6afdf799f839, "LaunchFeePaid"
        );
    }

    function test_constructorRejectsZeroDepsAndBadDefaults() public {
        BootrAgentCoinLauncher.Deps memory d = _deps();
        d.factory = address(0);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrAgentCoinLauncher(owner, d, _defaults(), 1000);
        d = _deps();
        d.weth = address(0);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrAgentCoinLauncher(owner, d, _defaults(), 1000);
        d = _deps();
        d.uniswapV3Factory = address(0);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrAgentCoinLauncher(owner, d, _defaults(), 1000);
        address[5] memory agentDeps = [d.usdc, d.identityRegistry, d.kernelFactory, d.guardian, d.gate];
        for (uint256 i; i < agentDeps.length; ++i) {
            d = _deps();
            if (i == 0) d.usdc = address(0);
            if (i == 1) d.identityRegistry = address(0);
            if (i == 2) d.kernelFactory = address(0);
            if (i == 3) d.guardian = address(0);
            if (i == 4) d.gate = address(0);
            vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
            new BootrAgentCoinLauncher(owner, d, _defaults(), 1000);
        }
        // a factory whose hook has no fee escrow yet (the hook is not wired) is refused
        MockLaunchFactory unwired = new MockLaunchFactory(address(0));
        d = _deps();
        d.factory = address(unwired);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrAgentCoinLauncher(owner, d, _defaults(), 1000);
        // a wrapper factory that is not a contract is refused; the zero address is "private launches off"
        d = _deps();
        d.wrapperFactory = makeAddr("notAContract");
        vm.expectRevert(BootrLaunchBase.WrapperFactoryNotContract.selector);
        new BootrAgentCoinLauncher(owner, d, _defaults(), 1000);
        d.wrapperFactory = address(0);
        assertEq(new BootrAgentCoinLauncher(owner, d, _defaults(), 1000).wrapperFactory(), address(0));

        vm.expectRevert(BootrLaunchBase.InvalidMinPlatformBps.selector);
        new BootrAgentCoinLauncher(owner, _deps(), _defaults(), 5001);
        BootrAgentCoinLauncher.AgentDefaults memory bad = _defaults();
        bad.agentShareBps = 499;
        vm.expectRevert(BootrAgentCoinLauncher.InvalidAgentShare.selector);
        new BootrAgentCoinLauncher(owner, _deps(), bad, 1000);
    }

    // ------------------------------------------------------------------
    // Agent defaults: owner-settable within fixed bounds
    // ------------------------------------------------------------------

    function _setDefaultsExpect(BootrAgentCoinLauncher.AgentDefaults memory d, bytes4 err) internal {
        vm.prank(owner);
        vm.expectRevert(err);
        launcher.setAgentDefaults(d);
    }

    function test_setAgentDefaultsBounds() public {
        BootrAgentCoinLauncher.AgentDefaults memory d = _defaults();
        d.agentShareBps = 499;
        _setDefaultsExpect(d, BootrAgentCoinLauncher.InvalidAgentShare.selector);
        d = _defaults();
        d.platformShareBps = 999;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidPlatformShare.selector);
        d = _defaults();
        d.agentShareBps = 2001;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidPlatformShare.selector); // 2001 + 3000 > 5000
        d = _defaults();
        d.minTaxBps = 0;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidTaxBounds.selector);
        d = _defaults();
        d.minTaxBps = 50_001;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidTaxBounds.selector);
        d = _defaults();
        d.maxTaxBps = 100_001;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidTaxBounds.selector);
        d = _defaults();
        d.maxRewardRows = 0;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidRewardRowLimit.selector);
        d.maxRewardRows = 6;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidRewardRowLimit.selector);
        d = _defaults();
        d.dormancyPeriod = 29 days;
        _setDefaultsExpect(d, BootrAgentCoinLauncher.InvalidDormancyPeriod.selector);
        d = _defaults();
        d.platformRecipient = address(0);
        _setDefaultsExpect(d, BootrLaunchBase.ZeroAddress.selector);

        // the extremes are accepted: agent 20%, platform 30% (sum 50%); tax 0.5%..10%
        d = _defaults();
        d.agentShareBps = 2000;
        d.minTaxBps = 5000;
        d.maxTaxBps = 100_000;
        d.maxRewardRows = 1;
        vm.expectEmit(address(launcher));
        emit BootrAgentCoinLauncher.AgentDefaultsUpdated(d);
        vm.prank(owner);
        launcher.setAgentDefaults(d);
        (uint16 a,,,,, uint24 lo, uint24 hi, uint8 rows) = launcher.agentDefaults();
        assertEq(a, 2000);
        assertEq(lo, 5000);
        assertEq(hi, 100_000);
        assertEq(rows, 1);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setAgentDefaults(_defaults());
    }

    function test_minPlatformBpsGuardsThePlatformShare() public {
        // the minimum may not pass the current default (3000): the stored share would sit under its own floor
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.InvalidMinPlatformBps.selector);
        launcher.setMinPlatformBps(3001);
        assertEq(launcher.minPlatformBps(), 1000);
        // raising the floor above today's share takes the share first
        BootrAgentCoinLauncher.AgentDefaults memory d = _defaults();
        d.platformShareBps = 3500;
        vm.prank(owner);
        launcher.setAgentDefaults(d);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.MinPlatformBpsUpdated(3500);
        vm.prank(owner);
        launcher.setMinPlatformBps(3500);
        (, uint16 share,,,,,,) = launcher.agentDefaults();
        assertGe(share, launcher.minPlatformBps(), "the default satisfies the minimum");
        d.platformShareBps = 3499;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidPlatformShare.selector);
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.InvalidMinPlatformBps.selector);
        launcher.setMinPlatformBps(5001);
        // lowering it is always possible
        vm.prank(owner);
        launcher.setMinPlatformBps(0);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setMinPlatformBps(0);
    }

    function test_newDefaultsApplyToFutureWeightsOnly() public {
        BootrAgentCoinLauncher.AgentDefaults memory d = _defaults();
        d.agentShareBps = 1000;
        d.platformShareBps = 2500;
        vm.prank(owner);
        launcher.setAgentDefaults(d);
        uint16[] memory w = _weights(_settings());
        assertEq(w[0], 1000);
        assertEq(w[1], 2500);
        assertEq(w[2], 6500);
    }

    // ------------------------------------------------------------------
    // Paired-asset allow-list
    // ------------------------------------------------------------------

    function test_allowList() public {
        assertTrue(launcher.allowedQuote(NATIVE));
        assertTrue(launcher.allowedQuote(USDC));

        // an asset the factory has registered is still not an agent pair until the owner admits it
        address cbBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
        factory.setQuoteRegistered(cbBTC, true);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = cbBTC;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrAgentCoinLauncher.QuoteNotAllowed.selector, cbBTC));
        vm.expectEmit(address(launcher));
        emit BootrAgentCoinLauncher.QuoteAllowedUpdated(cbBTC, true);
        vm.prank(owner);
        launcher.setQuoteAllowed(cbBTC, true);
        _weights(s);

        // and removing USDC refuses USDC launches
        vm.prank(owner);
        launcher.setQuoteAllowed(USDC, false);
        s.quoteToken = USDC;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrAgentCoinLauncher.QuoteNotAllowed.selector, USDC));

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setQuoteAllowed(cbBTC, true);
    }

    function test_devBuyRouteAdmin() public {
        address pool = makeAddr("pool");
        v3Factory.setPool(weth, USDC, 500, pool);
        assertEq(launcher.MAX_DEV_BUY_ROUTE_FEE(), 3000, "0.3% at most");
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.DevBuyRouteUpdated(USDC, pool, 500);
        vm.prank(owner);
        launcher.setDevBuyRoute(USDC, pool, 500);
        (address p, uint24 fee) = launcher.devBuyRoute(USDC);
        assertEq(p, pool);
        assertEq(fee, 500);
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        launcher.setDevBuyRoute(NATIVE, pool, 500);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setDevBuyRoute(USDC, address(0), 0);
    }

    /// @dev A route must be the Uniswap v3 factory's own WETH / quote pool at that fee, at a fee of 0.3% or less:
    ///      a mistyped pool, a pool of another pair or tier, and the 1% tier are refused by the setter.
    function test_devBuyRouteMustBeTheFactoryPoolWithinTheFeeBound() public {
        address pool = makeAddr("pool");
        address other = makeAddr("otherPool");
        address cbBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
        v3Factory.setPool(weth, USDC, 500, pool);
        v3Factory.setPool(weth, USDC, 3000, other);
        v3Factory.setPool(weth, USDC, 10_000, makeAddr("onePercentPool"));
        v3Factory.setPool(weth, cbBTC, 500, makeAddr("cbBtcPool"));
        vm.startPrank(owner);

        // not a pool of the factory at all (a typo), or the factory's pool of another tier or another pair
        vm.expectRevert(BootrLaunchBase.DevBuyRouteNotFactoryPool.selector);
        launcher.setDevBuyRoute(USDC, makeAddr("typo"), 500);
        vm.expectRevert(BootrLaunchBase.DevBuyRouteNotFactoryPool.selector);
        launcher.setDevBuyRoute(USDC, other, 500);
        vm.expectRevert(BootrLaunchBase.DevBuyRouteNotFactoryPool.selector);
        launcher.setDevBuyRoute(USDC, makeAddr("cbBtcPool"), 500);
        // a tier with no pool: the factory answers address(0), which is not the pool given
        vm.expectRevert(BootrLaunchBase.DevBuyRouteNotFactoryPool.selector);
        launcher.setDevBuyRoute(USDC, pool, 100);

        // the fee bound: 0 and anything above 0.3%, even when the pool is the factory's
        vm.expectRevert(BootrLaunchBase.DevBuyRouteFeeOutOfBounds.selector);
        launcher.setDevBuyRoute(USDC, pool, 0);
        vm.expectRevert(BootrLaunchBase.DevBuyRouteFeeOutOfBounds.selector);
        launcher.setDevBuyRoute(USDC, makeAddr("onePercentPool"), 10_000);
        vm.expectRevert(BootrLaunchBase.DevBuyRouteFeeOutOfBounds.selector);
        launcher.setDevBuyRoute(USDC, other, 3001);

        // the edge of the bound is accepted
        launcher.setDevBuyRoute(USDC, other, 3000);
        (address p, uint24 fee) = launcher.devBuyRoute(USDC);
        assertEq(p, other);
        assertEq(fee, 3000);

        // clearing needs no pool and stores no fee, whatever fee is passed
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.DevBuyRouteUpdated(USDC, address(0), 0);
        launcher.setDevBuyRoute(USDC, address(0), 500);
        (p, fee) = launcher.devBuyRoute(USDC);
        assertEq(p, address(0));
        assertEq(fee, 0);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Tax bounds per side
    // ------------------------------------------------------------------

    function test_taxBoundsPerSide() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.buyTaxBps = 9_999;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.TaxOutOfBounds.selector));
        s.buyTaxBps = 50_001;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.TaxOutOfBounds.selector));
        s = _settings();
        s.sellTaxBps = 9_999;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.TaxOutOfBounds.selector));
        s.sellTaxBps = 50_001;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.TaxOutOfBounds.selector));
        // the edges, and buy != sell
        s.buyTaxBps = 10_000;
        s.sellTaxBps = 50_000;
        _weights(s);
        LaunchSuite.TaxConfiguration memory t = launcher.taxConfigurationFor(s);
        assertEq(t.buyTaxRate, 1_000_000, "1% on the factory's 1e8 scale");
        assertEq(t.sellTaxRate, 5_000_000, "5%");
    }

    // ------------------------------------------------------------------
    // Shares: burn, dividends, creator funds; the dividend minimum
    // ------------------------------------------------------------------

    function test_taxConfigurationCarriesBurnAndDividends() public view {
        BootrLaunchBase.TokenSettings memory s = _settings();
        LaunchSuite.TaxConfiguration memory t = launcher.taxConfigurationFor(s);
        assertEq(t.buyTaxRate, 1_500_000);
        assertEq(t.sellTaxRate, 1_500_000);
        assertEq(t.creatorAllocationShare, 100_000_000, "everything after the protocol share to the slots");
        assertEq(t.burnAllocationShare + t.dividendAllocationShare + t.integratorAllocationShare, 0);
        assertEq(t.minimumDividendHolding, 0);

        s.burnBps = 1500;
        s.dividendBps = 2000;
        s.minDividendHolding = 10_000e18;
        t = launcher.taxConfigurationFor(s);
        assertEq(t.burnAllocationShare, 15_000_000);
        assertEq(t.dividendAllocationShare, 20_000_000);
        assertEq(t.creatorAllocationShare, 65_000_000, "agent + platform + creator funds");
        assertEq(t.integratorAllocationShare, 0, "no integrator share, ever");
        assertEq(t.minimumDividendHolding, 10_000e18);
        assertEq(
            uint256(t.creatorAllocationShare) + t.burnAllocationShare + t.dividendAllocationShare,
            LaunchSuite.PERCENTAGE_SCALE
        );
    }

    function test_sharesMayNotExceedThePool() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 3000;
        s.dividendBps = 3501; // 500 + 3000 + 6501 > 10_000
        s.minDividendHolding = 10_000e18;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.SharesExceedPool.selector));
        s.burnBps = 6501;
        s.dividendBps = 0;
        s.minDividendHolding = 0;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.SharesExceedPool.selector));
    }

    function test_dividendMinimumIffDividends() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.dividendBps = 1000;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.DividendHoldingMismatch.selector));
        s.dividendBps = 0;
        s.minDividendHolding = 10_000e18;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.DividendHoldingMismatch.selector));
        s.dividendBps = 1000;
        _weights(s);
    }

    // ------------------------------------------------------------------
    // Slot weights: order, rounding, sums
    // ------------------------------------------------------------------

    function test_weightsAllToCreatorFunds() public view {
        uint16[] memory w = _weights(_settings());
        assertEq(w.length, 3, "agent, platform, the creator's row");
        assertEq(w[0], 500);
        assertEq(w[1], 3000);
        assertEq(w[2], 6500);
    }

    function test_weightsBurnAndDividendsTakeTheWholeRest() public {
        // burn 30% + dividends 35%: P = 3500, weights 1429 / 8571, no creator rows allowed
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 3000;
        s.dividendBps = 3500;
        s.minDividendHolding = 10_000e18;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));
        s.rewards = new BootrLaunchBase.RewardInput[](0);
        uint16[] memory w = _weights(s);
        assertEq(w.length, 2);
        assertEq(w[0], 1429, "agent rounded up: 5.0015% of the pool");
        assertEq(w[1], 8571, "platform rounded down: 29.9985%");
    }

    function test_weightsWithBurnRoundAgentUpAndPlatformDown() public view {
        // burn 15%, P = 8500: agent 588.2 -> 589, platform 3529.4 -> 3529, creator 5882
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 1500;
        uint16[] memory w = _weights(s);
        assertEq(w[0], 589);
        assertEq(w[1], 3529);
        assertEq(w[2], 5882);
        assertGe(uint256(w[0]) * 8500, 500 * 10_000, "agent never under its floor");
        assertLe(uint256(w[1]) * 8500, 3000 * 10_000, "platform never over its share");
    }

    function test_weightsFiveRowsSplitTheRestWithTheLeftoverToRowZero() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 1000;
        s.dividendBps = 1000;
        s.minDividendHolding = 10_000e18;
        s.rewards = _rows(5);
        s.rewards[0].bps = 4000;
        s.rewards[1].bps = 1500;
        s.rewards[2].bps = 1500;
        s.rewards[3].bps = 1500;
        s.rewards[4].bps = 1500;
        // P = 8000: agent 625 (exact), platform 3750 (exact), rest 5625
        uint16[] memory w = _weights(s);
        assertEq(w.length, 7, "the factory's seven slots");
        assertEq(w[0], 625);
        assertEq(w[1], 3750);
        // rows: 5625 * 0.15 = 843.75 -> 843 each; row 0: 2250 + the leftover 3
        assertEq(w[3], 843);
        assertEq(w[6], 843);
        assertEq(w[2], 2250 + 3);
        uint256 sum;
        for (uint256 i; i < w.length; ++i) {
            sum += w[i];
        }
        assertEq(sum, 10_000);
    }

    function testFuzz_weightsAlwaysSumAndRespectTheFloors(uint16 burn, uint16 dividends, uint8 rowCount, uint16 seed)
        public
    {
        burn = uint16(bound(burn, 0, 6500));
        dividends = uint16(bound(dividends, 0, 6500 - burn));
        uint256 pool = 10_000 - uint256(burn) - dividends;
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = burn;
        s.dividendBps = dividends;
        s.minDividendHolding = dividends == 0 ? 0 : 10_000e18;
        if (pool == 3500) {
            s.rewards = new BootrLaunchBase.RewardInput[](0);
        } else {
            s.rewards = _rows(bound(rowCount, 1, 5));
            // an uneven split: move up to half of row 0 to the last row
            uint16 moved = uint16(bound(seed, 0, s.rewards[0].bps / 2));
            if (s.rewards.length > 1) {
                s.rewards[0].bps -= moved;
                s.rewards[s.rewards.length - 1].bps += moved;
            }
        }
        uint16[] memory w;
        try launcher.previewSlotWeights(s) returns (uint16[] memory out) {
            w = out;
        } catch (bytes memory err) {
            // the only refusal a valid split may hit: a row too small to get one unit of weight
            assertEq(bytes4(err), BootrLaunchBase.ZeroSlotWeight.selector);
            return;
        }
        uint256 sum;
        for (uint256 i; i < w.length; ++i) {
            assertGt(w[i], 0, "every slot weighs at least 1");
            sum += w[i];
        }
        assertEq(sum, 10_000, "weights sum to 10000 (the hook's check)");
        assertEq(w.length, 2 + s.rewards.length);
        assertGe(uint256(w[0]) * pool, 500 * 10_000, "agent at least 5% of the pool");
        assertLe(uint256(w[1]) * pool, 3000 * 10_000, "platform at most 30%");
        assertLt(uint256(w[0]) * pool, 500 * 10_000 + pool, "agent rounded up by less than one weight unit");
    }

    function test_zeroWeightRowRefused() public {
        // creator funds 0.01%: P = 3501, rest = 3; a 0.01% row gets 0 weight
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 6499;
        s.rewards = _rows(2);
        s.rewards[0].bps = 9999;
        s.rewards[1].bps = 1;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.ZeroSlotWeight.selector));
        s.rewards = _rows(1);
        uint16[] memory w = _weights(s);
        assertEq(w[0], 1429);
        assertEq(w[1], 8568);
        assertEq(w[2], 3);
    }

    // ------------------------------------------------------------------
    // Reward rows: count, sums, admins
    // ------------------------------------------------------------------

    function test_rowCount() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.rewards = new BootrLaunchBase.RewardInput[](0);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));
        s.rewards = _rows(6);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));
        s.rewards = _rows(5);
        assertEq(_weights(s).length, 7, "the creator's row and four extras");
        BootrAgentCoinLauncher.AgentDefaults memory d = _defaults();
        d.maxRewardRows = 3;
        vm.prank(owner);
        launcher.setAgentDefaults(d);
        s.rewards = _rows(4);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));
        s.rewards = _rows(3);
        _weights(s);
    }

    function test_rowSums() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.rewards = _rows(2);
        s.rewards[1].bps -= 1;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardBps.selector));
        s.rewards[1].bps += 2;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardBps.selector));
        s.rewards = _rows(2);
        s.rewards[0].bps = 10_000;
        s.rewards[1].bps = 0;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardBps.selector));
    }

    function test_rowAdminsAndRecipients() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.rewards = _rows(2);
        s.rewards[1].admin = address(launcher);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardAdmin.selector));
        s.rewards[1].admin = address(0);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardAdmin.selector));
        s.rewards = _rows(2);
        s.rewards[0].recipient = address(launcher);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardRecipient.selector));
        s.rewards[0].recipient = address(0);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardRecipient.selector));
        // a row's admin may differ from its recipient
        s.rewards = _rows(2);
        s.rewards[1].admin = stranger;
        _weights(s);
    }

    // ------------------------------------------------------------------
    // The factory parameters built from the settings
    // ------------------------------------------------------------------

    function test_suiteParamsSlotsInOrderWithLockedAdmins() public {
        address kernel = makeAddr("kernel");
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.rewards = _rows(3);
        s.rewards[2].admin = stranger;
        LaunchSuite.LaunchParams memory v = launcher.exposedSuiteParams(_params(), s, kernel, creator);
        assertEq(v.feeSlots.length, 5);
        assertEq(v.feeSlots[0].recipient, kernel, "slot 0: the agent");
        assertEq(v.feeSlots[0].admin, address(launcher), "agent slot locked");
        assertEq(v.feeSlots[1].recipient, platform, "slot 1: the platform");
        assertEq(v.feeSlots[1].admin, address(launcher), "platform slot locked");
        for (uint256 i = 2; i < 5; ++i) {
            assertEq(v.feeSlots[i].recipient, s.rewards[i - 2].recipient);
            assertEq(v.feeSlots[i].admin, s.rewards[i - 2].admin, "each row keeps its own admin");
            assertTrue(v.feeSlots[i].admin != address(launcher));
        }
        uint256 sum;
        for (uint256 i; i < 5; ++i) {
            assertFalse(v.feeSlots[i].isCreator, "no factory-managed creator slot");
            sum += v.feeSlots[i].relativeWeightBps;
        }
        assertEq(sum, 10_000);
        assertEq(v.creator, address(0), "the launcher keeps the factory's creator rights");
        assertEq(v.creatorFeeRecipient, creator);
        assertEq(v.integratorFeeRecipient, address(0));
        assertEq(v.expectedConfigVersion, 7);
    }

    /// @dev The launch hands the factory the config version the creator signed (so its stale-config guard works),
    ///      never the live one; the salt-mining view reads the live one and ignores the pin.
    function test_suiteParamsCarryTheCreatorsConfigVersionAndTheViewsTheLiveOne() public view {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.expectedConfigVersion = 3;
        LaunchSuite.LaunchParams memory v = launcher.exposedSuiteParams(_params(), s, address(1), creator);
        assertEq(v.expectedConfigVersion, 3, "the creator's pin, though the factory is at 7");
        s.expectedConfigVersion = 0;
        v = launcher.exposedSuiteParams(_params(), s, address(1), creator);
        assertEq(v.expectedConfigVersion, 0, "an unset pin is passed as it is (the factory refuses it)");
        assertEq(launcher.tokenInitCodeHash(_params(), s), bytes32(uint256(7)), "the view reads the live version");
    }

    function test_suiteParamsCarryAntiSnipeMetadataAndContractUri() public view {
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        BootrLaunchBase.TokenSettings memory s = _settings();
        LaunchSuite.LaunchParams memory v = launcher.exposedSuiteParams(p, s, address(1), creator);
        assertTrue(v.antiSnipeEnabled, "anti-snipe on by default");
        assertTrue(v.metadataEditable);
        assertEq(v.tokenName, p.name);
        assertEq(v.tokenSymbol, p.symbol);
        assertEq(v.tokenContractURI, s.contractURI, "contract URI is its own field");
        assertEq(v.quoteToken, NATIVE);
        assertEq(v.metadataKeys.length, 3);
        assertEq(v.metadataKeys[0], "image");
        assertEq(v.metadataValues[0], p.image);
        assertEq(v.metadataKeys[1], "metadata");
        assertEq(v.metadataValues[1], p.metadata, "the metadata key is the metadata JSON");
        assertEq(v.metadataKeys[2], "context");
        assertEq(v.metadataValues[2], p.context);

        s.antiSnipe = false;
        s.metadataEditable = false;
        s.quoteToken = USDC;
        v = launcher.exposedSuiteParams(p, s, address(1), creator);
        assertFalse(v.antiSnipeEnabled, "anti-snipe off");
        assertFalse(v.metadataEditable);
        assertEq(v.quoteToken, USDC);
    }

    /// @dev The privacy switch is not part of the coin: the factory parameters, and so the coin's address, are
    ///      the same with and without it.
    function test_privacyIsNotPartOfTheFactoryParameters() public view {
        BootrLaunchBase.TokenSettings memory s = _settings();
        bytes32 plain = keccak256(abi.encode(launcher.exposedSuiteParams(_params(), s, address(1), creator)));
        s.privacy = true;
        bytes32 withPrivacy = keccak256(abi.encode(launcher.exposedSuiteParams(_params(), s, address(1), creator)));
        assertEq(plain, withPrivacy);
        assertEq(launcher.predictToken(creator, _params(), s), launcher.predictToken(creator, _params(), _settings()));
    }

    // ------------------------------------------------------------------
    // Launch refusals before any state-changing external call
    // ------------------------------------------------------------------

    function test_launchRefusesBadSettingsAndInputsFirst() public {
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.buyTaxBps = 60_000;
        vm.expectRevert(BootrLaunchBase.TaxOutOfBounds.selector);
        launcher.launch(p, s);
        s = _settings();
        s.quoteToken = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(BootrAgentCoinLauncher.QuoteNotAllowed.selector, address(0xBEEF)));
        launcher.launch(p, s);
        s = _settings();
        p.name = "";
        vm.expectRevert(BootrLaunchBase.EmptyNameOrSymbol.selector);
        launcher.launch(p, s);
        p = _params();
        p.fuelUsdc = 25e6 - 1;
        vm.expectRevert(BootrAgentCoinLauncher.InsufficientFuel.selector);
        launcher.launch(p, s);
        // a dev buy needs the creator's minimum output, into ETH and into USDC alike
        p = _params();
        p.devBuyWei = 0.01 ether;
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.MinDevBuyOutRequired.selector);
        launcher.launch{value: 0.01 ether}(p, s);
        s.quoteToken = USDC;
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.MinDevBuyOutRequired.selector);
        launcher.launch{value: 0.01 ether}(p, s);
        // and a dev buy into USDC needs the owner's v3 route
        s.minDevBuyOut = 1;
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.DevBuyRouteMissing.selector, USDC));
        launcher.launch{value: 0.01 ether}(p, s);
        // nothing was created by any of them
        assertEq(factory.launches(), 0);
        assertEq(kernelFactory.created(), 0);
        assertEq(identity.nextId(), 1);
        assertEq(gate.registrations(), 0);
    }

    /// @dev The creator's pins on the launcher's own terms: the locked shares must be the ones signed for, and the
    ///      launch fee at most the creator's bound. Checked after the settings' own rules, before anything is
    ///      created.
    function test_launchRefusesChangedSharesAndAFeeAboveTheCreatorsMax() public {
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        BootrLaunchBase.TokenSettings memory s = _settings();

        // the creator signed for other shares than the live ones (either one)
        s.expectedPlatformShareBps = 2999;
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 500, 3000));
        launcher.launch(p, s);
        s = _settings();
        s.expectedAgentShareBps = 501;
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 500, 3000));
        launcher.launch(p, s);
        // unset pins are refused like any other mismatch
        s.expectedAgentShareBps = 0;
        s.expectedPlatformShareBps = 0;
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 500, 3000));
        launcher.launch(p, s);

        // the owner moves the shares under a pending launch: the error carries the live values
        BootrAgentCoinLauncher.AgentDefaults memory d = _defaults();
        d.platformShareBps = 4500;
        vm.prank(owner);
        launcher.setAgentDefaults(d);
        s = _settings();
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 500, 4500));
        launcher.launch(p, s);
        // ... even in the creator's favour: what was signed is what runs
        d.platformShareBps = 1000;
        vm.prank(owner);
        launcher.setAgentDefaults(d);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 500, 1000));
        launcher.launch(p, s);
        vm.prank(owner);
        launcher.setAgentDefaults(_defaults());

        // the launch fee above the creator's bound
        vm.prank(owner);
        launcher.setLaunchFee(0.0005 ether);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LaunchFeeAboveMax.selector, 0.0005 ether, uint256(0)));
        launcher.launch(p, s);
        s.maxLaunchFeeWei = 0.0005 ether - 1;
        vm.expectRevert(
            abi.encodeWithSelector(BootrLaunchBase.LaunchFeeAboveMax.selector, 0.0005 ether, 0.0005 ether - 1)
        );
        launcher.launch(p, s);
        assertEq(factory.launches(), 0, "nothing was created");
        // at the bound the pins pass and the launch runs
        s.maxLaunchFeeWei = 0.0005 ether;
        _launch(p, s, 0.0005 ether);
        assertEq(factory.launches(), 1);
    }

    function test_launchFeeCap() public {
        vm.startPrank(owner);
        vm.expectRevert(BootrLaunchBase.LaunchFeeTooHigh.selector);
        launcher.setLaunchFee(0.05 ether + 1);
        vm.expectRevert(BootrLaunchBase.LaunchFeeTooHigh.selector);
        launcher.setLaunchFee(type(uint256).max);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.LaunchFeeUpdated(0.05 ether);
        launcher.setLaunchFee(0.05 ether);
        assertEq(launcher.launchFeeWei(), 0.05 ether, "the cap itself is admitted");
        launcher.setLaunchFee(0);
        assertEq(launcher.launchFeeWei(), 0);
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setLaunchFee(0);
    }

    // ------------------------------------------------------------------
    // A whole launch against the mocks
    // ------------------------------------------------------------------

    function test_launchCreatesEverythingAndEmitsTheSharedEvents() public {
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        p.salt = bytes32(uint256(11));
        p.supervisorSessionKey = makeAddr("sessionKey");
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 1000;
        address token = _nextToken();
        address kernel = launcher.predictKernel(creator, p.salt);

        vm.expectEmit(address(launcher));
        emit BootrAgentCoinLauncher.AgentLaunched(
            token,
            kernel,
            creator,
            launcher.DEAD(),
            1,
            BootrAgentCoinLauncher.LaunchDefaults({
                lpFeeBps: 15_000,
                agentBps: 500,
                creatorBps: 5500,
                burnBps: 1000,
                platformBps: 3000,
                platformRecipient: platform,
                minFuelUsdc: 25e6,
                dormancyPeriod: 90 days
            }),
            p.workerHash,
            p.model,
            p.agentURI,
            p.supervisorSessionKey
        );
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.LaunchContext(token, p.context);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.LaunchSettings(
            token,
            keccak256(abi.encode(token)),
            factory.hook(),
            feeEscrow,
            NATIVE,
            200,
            15_000,
            15_000,
            1000,
            0,
            true,
            true,
            false
        );
        vm.prank(creator);
        (address launched, address launchedKernel, address burner, uint256 agentId) = launcher.launch(p, s);

        assertEq(launched, token);
        assertEq(launchedKernel, kernel);
        assertEq(burner, launcher.DEAD(), "a burn share names the dead address");
        assertEq(agentId, 1);
        // the launcher's records
        assertEq(launcher.coinCreator(token), creator);
        assertEq(launcher.quoteOf(token), NATIVE);
        assertEq(launcher.tickSpacingOf(token), 200);
        assertTrue(launcher.metadataEditable(token));
        assertEq(launcher.wrapperOf(token), address(0), "a plain launch records no wrapper");
        assertEq(wrapperFactory.created(), 0, "and asks for none");
        // the agent
        assertEq(identity.ownerOf(agentId), kernel, "identity handed to the kernel");
        assertEq(identity.tokenURI(agentId), p.agentURI);
        assertEq(usdc.balanceOf(kernel), 25e6, "fuel in the kernel");
        assertEq(usdc.balanceOf(address(launcher)), 0);
        assertEq(gate.lastKernel(), kernel);
        assertEq(gate.lastToken(), token);
        assertEq(gate.lastCreator(), creator);
        assertEq(gate.lastDormancy(), 90 days);
        // what the factory was handed
        LaunchSuite.LaunchParams memory v = factory.lastParams();
        assertEq(factory.lastCaller(), address(launcher));
        assertEq(v.creatorSalt, keccak256(abi.encode(creator, p.salt)), "the salt is scoped to the creator");
        assertEq(v.feeSlots.length, 3);
        assertEq(v.feeSlots[0].recipient, kernel);
        assertEq(v.feeSlots[1].recipient, platform);
        assertEq(v.feeSlots[2].recipient, creator);
        assertEq(v.deadline, block.timestamp);
        assertEq(v.taxConfiguration.burnAllocationShare, 10_000_000);
    }

    function test_launchWithoutABurnNamesNoBurner() public {
        vm.prank(creator);
        (,, address burner,) = launcher.launch(_params(), _settings());
        assertEq(burner, address(0));
    }

    /// @dev The factory's stale-config guard is the creator's: a launch pinned to another version reverts.
    function test_launchUnderAnotherConfigVersionReverts() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        factory.setConfigVersion(8);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.StaleConfig.selector, uint64(7), uint64(8)));
        launcher.launch(_params(), s);
        assertEq(kernelFactory.created(), 0, "the whole launch reverted, kernel included");
    }

    function test_launchFeePaidExcessRefundedAndTheFactoryFeePassedThrough() public {
        vm.prank(owner);
        launcher.setLaunchFee(0.0005 ether);
        factory.setNativeLaunchFee(0.0001 ether);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.maxLaunchFeeWei = 0.0005 ether;
        s.minDevBuyOut = 1;
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        p.devBuyWei = 0.01 ether;
        address token = _nextToken();

        // one wei short of dev buy + launch fee + the factory's own fee
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.InsufficientValue.selector);
        launcher.launch{value: 0.0106 ether - 1}(p, s);

        uint256 before = creator.balance;
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.LaunchFeePaid(token, platform, 0.0005 ether);
        _launch(p, s, 1 ether);
        assertEq(before - creator.balance, 0.0106 ether, "dev buy + fee + factory fee spent, excess refunded");
        assertEq(platform.balance, 0.0005 ether, "fee paid to the platform");
        assertEq(factory.lastValue(), 0.0101 ether, "the factory got the dev buy and its own fee");
        assertEq(address(launcher).balance, 0, "nothing stays on the launcher");
    }

    /// @dev The dev buy's route: one hop through the launch pool into an ETH pool, two (Uniswap v3 WETH -> USDC,
    ///      then the launch pool) into a USDC pool, always funded in ETH; the coins are forwarded whole.
    function test_devBuyRoutesAndForwardsTheCoins() public {
        address v3Pool = makeAddr("wethUsdcPool");
        v3Factory.setPool(weth, USDC, 500, v3Pool);
        vm.prank(owner);
        launcher.setDevBuyRoute(USDC, v3Pool, 500);
        factory.setDevBuyOut(777e18);

        address[2] memory quotes = [NATIVE, USDC];
        for (uint256 i; i < quotes.length; ++i) {
            BootrLaunchBase.TokenSettings memory s = _settings();
            s.quoteToken = quotes[i];
            s.minDevBuyOut = 700e18;
            BootrAgentCoinLauncher.LaunchParams memory p = _params();
            p.devBuyWei = 0.01 ether;
            p.salt = bytes32(i);
            (address token,) = _launch(p, s, 0.01 ether);

            assertEq(MockERC20(token).balanceOf(creator), 777e18, "the whole buy forwarded to the creator");
            assertEq(MockERC20(token).balanceOf(address(launcher)), 0);
            LaunchSuite.LaunchBuyParams memory buy = factory.lastBuy();
            assertEq(buy.fundingToken, NATIVE, "funded in ETH");
            assertEq(buy.amountIn, 0.01 ether);
            assertEq(buy.minAmountOut, 700e18, "the creator's minimum");
            LaunchSuite.SwapDesc[] memory route = abi.decode(buy.routeData, (LaunchSuite.SwapDesc[]));
            assertEq(route.length, i + 1);
            LaunchSuite.SwapDesc memory last = route[route.length - 1];
            assertEq(last.swapType, LaunchSuite.SWAP_TYPE_LAUNCH_POOL);
            assertEq(last.tokenIn, quotes[i]);
            assertEq(last.tokenOut, launcher.predictToken(creator, p, s), "the route names the predicted coin");
            assertEq(last.poolAddress, address(0));
            assertEq(last.fee, 0);
            assertEq(last.tickSpacing, 200);
            assertEq(last.hooks, factory.hook());
            if (i == 1) {
                assertEq(route[0].swapType, LaunchSuite.SWAP_TYPE_UNISWAP_V3);
                assertEq(route[0].tokenIn, weth);
                assertEq(route[0].tokenOut, USDC);
                assertEq(route[0].poolAddress, v3Pool);
                assertEq(route[0].fee, 500);
            }
        }
        // under the creator's minimum the whole launch reverts
        BootrLaunchBase.TokenSettings memory strict = _settings();
        strict.minDevBuyOut = 777e18 + 1;
        BootrAgentCoinLauncher.LaunchParams memory q = _params();
        q.devBuyWei = 0.01 ether;
        q.salt = bytes32(uint256(9));
        vm.prank(creator);
        vm.expectRevert(bytes("mock: output below minimum"));
        launcher.launch{value: 0.01 ether}(q, strict);
    }

    function test_launchNeedsTheGate() public {
        gate.setLauncher(address(launcher), false);
        vm.prank(creator);
        vm.expectRevert(MockLaunchGate.NotLauncher.selector);
        launcher.launch(_params(), _settings());
        assertEq(factory.launches(), 0, "the whole launch reverted");
    }

    // ------------------------------------------------------------------
    // Privacy: at launch, off, later, a wrapper that already exists, no wrapper factory
    // ------------------------------------------------------------------

    function test_privateLaunchCreatesAndRecordsTheWrapper() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.privacy = true;
        address token = _nextToken();
        address wrapper = vm.computeCreateAddress(address(wrapperFactory), vm.getNonce(address(wrapperFactory)));

        vm.recordLogs();
        _launch(_params(), s, 0);
        assertEq(launcher.wrapperOf(token), wrapper, "the wrapper is recorded");
        assertEq(wrapperFactory.getWrapper(token), wrapper);
        assertEq(MockPrivacyWrapper(wrapper).underlying(), token);
        assertEq(wrapperFactory.created(), 1);

        // AgentLaunched, LaunchContext, LaunchSettings (privacy = true), then PrivacyEnabled, in that order
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 n;
        bytes32[4] memory order = [
            BootrAgentCoinLauncher.AgentLaunched.selector,
            BootrLaunchBase.LaunchContext.selector,
            BootrLaunchBase.LaunchSettings.selector,
            BootrLaunchBase.PrivacyEnabled.selector
        ];
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(launcher)) continue;
            assertEq(logs[i].topics[0], order[n], "event order");
            if (n == 2) {
                (,,,,,,,,,,, bool privacy) = abi.decode(
                    logs[i].data,
                    (bytes32, address, address, address, int24, uint24, uint24, uint16, uint16, bool, bool, bool)
                );
                assertTrue(privacy, "LaunchSettings carries the privacy switch");
            }
            if (n == 3) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), token);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), wrapper);
                (address wf, bool created) = abi.decode(logs[i].data, (address, bool));
                assertEq(wf, address(wrapperFactory));
                assertTrue(created, "this launch created the wrapper");
            }
            ++n;
        }
        assertEq(n, 4);
    }

    function test_privateLaunchWithoutAWrapperFactoryRevertsAndPlainLaunchesGoOn() public {
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.WrapperFactoryUpdated(address(0));
        vm.prank(owner);
        launcher.setWrapperFactory(address(0));

        BootrLaunchBase.TokenSettings memory s = _settings();
        s.privacy = true;
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.PrivacyUnavailable.selector);
        launcher.launch(_params(), s);
        assertEq(factory.launches(), 0, "refused before anything was created");
        assertEq(kernelFactory.created(), 0);

        // a plain launch is untouched
        (address token,) = _launch(_params(), _settings(), 0);
        assertEq(launcher.wrapperOf(token), address(0));
        // and so is switching privacy on later: off means off
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.PrivacyUnavailable.selector);
        launcher.enablePrivacy(token);
    }

    function test_setWrapperFactory() public {
        MockWrapperFactory other = new MockWrapperFactory();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setWrapperFactory(address(other));
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.WrapperFactoryNotContract.selector);
        launcher.setWrapperFactory(makeAddr("notAContract"));

        // a coin launched private under the first wrapper factory keeps its recorded wrapper
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.privacy = true;
        (address first,) = _launch(_params(), s, 0);
        address firstWrapper = launcher.wrapperOf(first);

        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.WrapperFactoryUpdated(address(other));
        vm.prank(owner);
        launcher.setWrapperFactory(address(other));
        assertEq(launcher.wrapperFactory(), address(other));
        assertEq(launcher.wrapperOf(first), firstWrapper, "recorded wrappers stay recorded");

        // later launches use the new one
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        p.salt = bytes32(uint256(2));
        (address second,) = _launch(p, s, 0);
        assertEq(launcher.wrapperOf(second), other.getWrapper(second));
        assertEq(wrapperFactory.getWrapper(second), address(0));
        assertEq(other.created(), 1);
    }

    function test_enablePrivacyLaterOnlyTheCreatorOnlyOnce() public {
        (address token,) = _launch(_params(), _settings(), 0);
        assertEq(launcher.wrapperOf(token), address(0));

        address[3] memory others = [stranger, owner, platform];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
            launcher.enablePrivacy(token);
        }
        // a token this launcher never launched has no creator here: nobody can ask for its wrapper
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        launcher.enablePrivacy(USDC);
        vm.prank(address(0));
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        launcher.enablePrivacy(USDC);
        assertEq(wrapperFactory.created(), 0);

        address expected = vm.computeCreateAddress(address(wrapperFactory), vm.getNonce(address(wrapperFactory)));
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.PrivacyEnabled(token, expected, address(wrapperFactory), true);
        vm.prank(creator);
        address wrapper = launcher.enablePrivacy(token);
        assertEq(wrapper, expected);
        assertEq(launcher.wrapperOf(token), wrapper);

        // once: there is no second switch-on and no switch-off
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.PrivacyAlreadyEnabled.selector, token, wrapper));
        launcher.enablePrivacy(token);
        (bool ok,) = address(launcher).call(abi.encodeWithSignature("disablePrivacy(address)", token));
        assertFalse(ok, "no way off");
    }

    /// @dev Anyone may create a coin's wrapper on the wrapper factory. A stranger doing it first does not block
    ///      the creator: the launcher records the wrapper that exists.
    function test_enablePrivacyRecordsAWrapperSomeoneElseCreated() public {
        (address token,) = _launch(_params(), _settings(), 0);
        vm.prank(stranger);
        address strangers = wrapperFactory.createWrapper(token);
        assertEq(launcher.wrapperOf(token), address(0), "a wrapper made elsewhere is not recorded by itself");

        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.PrivacyEnabled(token, strangers, address(wrapperFactory), false);
        vm.prank(creator);
        address wrapper = launcher.enablePrivacy(token);
        assertEq(wrapper, strangers, "the existing wrapper, not a revert");
        assertEq(launcher.wrapperOf(token), strangers);
        assertEq(wrapperFactory.created(), 1, "no second wrapper");
    }

    /// @dev Switching privacy on is not a launch: it works while launches are paused.
    function test_enablePrivacyWorksWhilePaused() public {
        (address token,) = _launch(_params(), _settings(), 0);
        vm.prank(owner);
        launcher.pause();
        vm.prank(creator);
        launcher.enablePrivacy(token);
        assertTrue(launcher.wrapperOf(token) != address(0));
    }

    // ------------------------------------------------------------------
    // Rescue: stray assets out, owner only
    // ------------------------------------------------------------------

    function test_rescueSendsOutAStrayErc20OwnerOnly() public {
        MockERC20 stray = new MockERC20("Stray", "STRAY", 18);
        stray.mint(address(launcher), 100e18);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.rescue(address(stray), stranger, 1);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, creator));
        launcher.rescue(address(stray), creator, 1);
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        launcher.rescue(address(stray), address(0), 1);

        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.Rescued(address(stray), stranger, 40e18);
        vm.prank(owner);
        launcher.rescue(address(stray), stranger, 40e18);
        assertEq(stray.balanceOf(stranger), 40e18);
        assertEq(stray.balanceOf(address(launcher)), 60e18);

        // no more than is there
        vm.prank(owner);
        vm.expectRevert();
        launcher.rescue(address(stray), stranger, 60e18 + 1);
        vm.prank(owner);
        launcher.rescue(address(stray), stranger, 60e18);
        assertEq(stray.balanceOf(address(launcher)), 0);
    }

    /// @dev The launcher has no `receive`: ETH can only be forced onto it, and `rescue(address(0), ...)` sends
    ///      that out.
    function test_rescueSendsOutForcedEth() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok,) = address(launcher).call{value: 1 ether}("");
        assertFalse(ok, "a plain transfer is refused");

        vm.deal(address(launcher), 0.3 ether); // as a self-destruct would
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.rescue(NATIVE, stranger, 0.3 ether);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.Rescued(NATIVE, platform, 0.3 ether);
        vm.prank(owner);
        launcher.rescue(NATIVE, platform, 0.3 ether);
        assertEq(platform.balance, 0.3 ether);
        assertEq(address(launcher).balance, 0);
    }

    /// @dev `rescue` shares the launch's reentrancy lock: a call made while the launcher is paying out cannot
    ///      enter it (the same lock keeps it out of a running launch).
    function test_rescueCannotBeReentered() public {
        AgentLauncherReenteringOwner reenterer = new AgentLauncherReenteringOwner();
        reenterer.setLauncher(launcher);
        vm.prank(owner);
        launcher.transferOwnership(address(reenterer));
        reenterer.accept();
        vm.deal(address(launcher), 1 ether);

        reenterer.rescue(NATIVE, address(reenterer), 0.5 ether);
        assertEq(
            bytes4(reenterer.reentryError()),
            ReentrancyGuard.ReentrancyGuardReentrantCall.selector,
            "inner call refused"
        );
        assertEq(address(reenterer).balance, 0.5 ether, "only the outer rescue paid");
        assertEq(address(launcher).balance, 0.5 ether);
    }

    // ------------------------------------------------------------------
    // The launcher always has an owner
    // ------------------------------------------------------------------

    function test_renounceOwnershipIsDisabled() public {
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.RenounceDisabled.selector);
        launcher.renounceOwnership();
        vm.prank(stranger);
        vm.expectRevert(BootrLaunchBase.RenounceDisabled.selector);
        launcher.renounceOwnership();
        assertEq(launcher.owner(), owner);

        // the two-step handover is untouched
        vm.prank(owner);
        launcher.transferOwnership(stranger);
        assertEq(launcher.owner(), owner, "until the new owner accepts");
        assertEq(launcher.pendingOwner(), stranger);
        vm.prank(stranger);
        launcher.acceptOwnership();
        assertEq(launcher.owner(), stranger);
        vm.prank(stranger);
        vm.expectRevert(BootrLaunchBase.RenounceDisabled.selector);
        launcher.renounceOwnership();
    }

    // ------------------------------------------------------------------
    // String caps
    // ------------------------------------------------------------------

    function _fill(uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; ++i) {
            b[i] = "a";
        }
        return string(b);
    }

    /// @dev `launch` and the salt-mining view refuse the same string, with the field, its length and the cap.
    function _expectTooLong(
        BootrAgentCoinLauncher.LaunchParams memory p,
        BootrLaunchBase.TokenSettings memory s,
        string memory field,
        uint256 max
    ) internal {
        bytes memory err = abi.encodeWithSelector(BootrLaunchBase.StringTooLong.selector, field, max + 1, max);
        vm.expectRevert(err);
        launcher.launch(p, s);
        vm.expectRevert(err);
        launcher.tokenInitCodeHash(p, s);
    }

    function test_stringCaps() public {
        assertEq(launcher.MAX_NAME_BYTES(), 160);
        assertEq(launcher.MAX_SYMBOL_BYTES(), 32);
        assertEq(launcher.MAX_URI_BYTES(), 512);
        assertEq(launcher.MAX_METADATA_BYTES(), 4096);
        assertEq(launcher.MAX_CONTEXT_BYTES(), 512);
        assertEq(launcher.MAX_MODEL_BYTES(), 128);

        // every string at its cap is admitted
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        BootrLaunchBase.TokenSettings memory s = _settings();
        p.name = _fill(160);
        p.symbol = _fill(32);
        p.image = _fill(512);
        p.metadata = _fill(4096);
        p.context = _fill(512);
        p.agentURI = _fill(512);
        p.model = _fill(128);
        s.contractURI = _fill(512);
        launcher.tokenInitCodeHash(p, s);

        // one byte over, field by field
        p.name = _fill(161);
        _expectTooLong(p, s, "name", 160);
        p.name = _fill(160);
        p.symbol = _fill(33);
        _expectTooLong(p, s, "symbol", 32);
        p.symbol = _fill(32);
        p.image = _fill(513);
        _expectTooLong(p, s, "image", 512);
        p.image = _fill(512);
        p.metadata = _fill(4097);
        _expectTooLong(p, s, "metadata", 4096);
        p.metadata = _fill(4096);
        p.context = _fill(513);
        _expectTooLong(p, s, "context", 512);
        p.context = _fill(512);
        s.contractURI = _fill(513);
        _expectTooLong(p, s, "contractURI", 512);
        s.contractURI = _fill(512);
        p.agentURI = _fill(513);
        _expectTooLong(p, s, "agentURI", 512);
        p.agentURI = _fill(512);
        p.model = _fill(129);
        _expectTooLong(p, s, "model", 128);
        p.model = _fill(128);
        launcher.tokenInitCodeHash(p, s);
        // and a launch with every string at its cap goes through
        _launch(p, s, 0);

        // an empty name or symbol is refused by the view as by the launch
        p.symbol = "";
        vm.expectRevert(BootrLaunchBase.EmptyNameOrSymbol.selector);
        launcher.tokenInitCodeHash(p, s);
    }

    function test_editsAreCappedLikeTheLaunch() public {
        address token = makeAddr("token");
        launcher.seedCoin(token, creator, NATIVE, true);
        vm.startPrank(creator);
        launcher.updateImage(token, _fill(512));
        launcher.updateMetadata(token, _fill(4096));
        assertEq(factory.edits(), 2, "at the cap both edits reach the factory");
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.StringTooLong.selector, "image", 513, 512));
        launcher.updateImage(token, _fill(513));
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.StringTooLong.selector, "metadata", 4097, 4096));
        launcher.updateMetadata(token, _fill(4097));
        vm.stopPrank();
        assertEq(factory.edits(), 2);
        // the cap is checked after the editor: a stranger learns nothing new
        vm.prank(stranger);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        launcher.updateImage(token, _fill(513));
    }

    function test_pauseRefusesLaunches() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.pause();
        vm.prank(owner);
        launcher.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        launcher.launch(_params(), _settings());
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.unpause();
        vm.prank(owner);
        launcher.unpause();
        assertFalse(launcher.paused());
        _launch(_params(), _settings(), 0);
        assertEq(factory.launches(), 1);
    }

    // ------------------------------------------------------------------
    // Image and metadata: the coin's creator only, while editable; the lock; no handover
    // ------------------------------------------------------------------

    function test_creatorEditsImageAndMetadata() public {
        (address token,) = _launch(_params(), _settings(), 0);
        assertTrue(launcher.metadataEditable(token));

        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.CoinImageUpdated(token, "ipfs://new");
        vm.prank(creator);
        launcher.updateImage(token, "ipfs://new");
        assertEq(factory.lastEditedToken(), token);
        assertEq(factory.lastKey(), "image");
        assertEq(factory.lastEditValue(), "ipfs://new");

        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.CoinMetadataUpdated(token, '{"description":"new"}');
        vm.prank(creator);
        launcher.updateMetadata(token, '{"description":"new"}');
        assertEq(factory.lastKey(), "metadata");
        assertEq(factory.lastEditValue(), '{"description":"new"}');
        assertEq(factory.edits(), 2);
    }

    function test_onlyTheCreatorEdits() public {
        address token = makeAddr("token");
        launcher.seedCoin(token, creator, NATIVE, true);
        address[3] memory others = [stranger, owner, platform];
        for (uint256 i; i < others.length; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
            launcher.updateImage(token, "x");
            vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
            launcher.updateMetadata(token, "x");
            vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
            launcher.lockMetadata(token);
            vm.stopPrank();
        }
        // an unknown coin has no creator
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        launcher.updateImage(makeAddr("other"), "x");
        assertEq(factory.edits(), 0);
    }

    function test_lockIsForGood() public {
        address token = makeAddr("token");
        launcher.seedCoin(token, creator, NATIVE, true);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.CoinMetadataLocked(token);
        vm.prank(creator);
        launcher.lockMetadata(token);
        assertFalse(launcher.metadataEditable(token));
        vm.startPrank(creator);
        vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
        launcher.updateImage(token, "x");
        vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
        launcher.updateMetadata(token, "x");
        vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
        launcher.lockMetadata(token);
        vm.stopPrank();
        assertEq(factory.edits(), 0);
    }

    function test_notEditableAtLaunchStaysFrozen() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.metadataEditable = false;
        (address token,) = _launch(_params(), s, 0);
        assertFalse(launcher.metadataEditable(token));
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
        launcher.updateImage(token, "x");
    }

    /// @dev No forwarder for the name, symbol, contract URI, creator rights or the locked slots, and no
    ///      editor handover: the selectors do not exist on the launcher.
    function test_noForwardersAndNoHandover() public {
        address token = makeAddr("token");
        launcher.seedCoin(token, creator, NATIVE, true);
        bytes[8] memory calls = [
            abi.encodeWithSignature("updateTokenName(address,string)", token, "x"),
            abi.encodeWithSignature("updateTokenSymbol(address,string)", token, "x"),
            abi.encodeWithSignature("updateTokenContractURI(address,string)", token, "x"),
            abi.encodeWithSignature("proposeCreatorRightsTransfer(address,address)", token, stranger),
            abi.encodeWithSignature("updateFeeSlotRecipient(bytes32,uint256,address)", bytes32(0), 0, stranger),
            abi.encodeWithSignature("updateFeeSlotAdmin(bytes32,uint256,address)", bytes32(0), 0, stranger),
            abi.encodeWithSignature("proposeCoinCreator(address,address)", token, stranger),
            abi.encodeWithSignature("setCoinCreator(address,address)", token, stranger)
        ];
        for (uint256 i; i < calls.length; ++i) {
            vm.prank(creator);
            (bool ok,) = address(launcher).call(calls[i]);
            assertFalse(ok);
        }
        assertEq(launcher.coinCreator(token), creator);
    }

    // ------------------------------------------------------------------
    // Pool keys and salts
    // ------------------------------------------------------------------

    function test_poolKeys() public {
        address token = address(uint160(0xbbbb));
        launcher.seedCoin(token, creator, NATIVE, false);
        PoolKey memory key = launcher.poolKeyFor(token);
        assertEq(key.currency0, NATIVE, "native ETH is always currency0");
        assertEq(key.currency1, token);
        assertEq(key.fee, 0, "pools carry fee 0; the hook takes the tax");
        assertEq(key.tickSpacing, 200);
        assertEq(launcher.tickSpacingOf(token), 200);
        assertEq(key.hooks, factory.hook());
        // a USDC coin sorts by address
        address high = address(type(uint160).max - 0x4444); // 0xffff...bbbb
        launcher.seedCoin(high, creator, USDC, false);
        key = launcher.poolKeyFor(high);
        assertEq(key.currency0, USDC);
        assertEq(key.currency1, high);
        key = launcher.poolKeyFor(token, USDC, 200);
        assertEq(key.currency0, token);
        assertEq(key.currency1, USDC);
    }

    /// @dev A coin's pool key keeps the tick spacing its pool was created with: the factory changing its own
    ///      spacing moves the key of later coins only.
    function test_poolKeyKeepsTheTickSpacingOfTheLaunch() public {
        (address first,) = _launch(_params(), _settings(), 0);
        factory.setTickSpacing(100);
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        p.salt = bytes32(uint256(2));
        (address second,) = _launch(p, _settings(), 0);
        assertEq(launcher.poolKeyFor(first).tickSpacing, 200, "the first coin's key did not move");
        assertEq(launcher.poolKeyFor(second).tickSpacing, 100);
        assertEq(launcher.tickSpacingOf(first), 200);
        assertEq(launcher.tickSpacingOf(second), 100);
        // a token never launched here has no stored spacing (and no quote): the key is not a pool's
        assertEq(launcher.poolKeyFor(makeAddr("unknown")).tickSpacing, 0);
    }

    function test_scopedSaltAndPrediction() public view {
        bytes32 salt = bytes32(uint256(7));
        bytes32 scoped = keccak256(abi.encode(address(launcher), keccak256(abi.encode(creator, salt))));
        assertEq(launcher.scopedSalt(creator, salt), scoped, "the factory scopes keccak(creator, salt) by its caller");
        // predictToken is CREATE2 from the factory's token deployer over the scoped salt and the init code hash
        BootrAgentCoinLauncher.LaunchParams memory p = _params();
        p.salt = salt;
        BootrLaunchBase.TokenSettings memory s = _settings();
        bytes32 initCodeHash = launcher.tokenInitCodeHash(p, s);
        address expected = address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), factory.tokenDeployer(), scoped, initCodeHash))))
        );
        assertEq(launcher.predictToken(creator, p, s), expected);
        assertTrue(launcher.predictToken(stranger, p, s) != expected, "another wallet, another address");
    }
}
