// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {BootrCoinLauncher} from "../../src/BootrCoinLauncher.sol";
import {BootrLaunchBase} from "../../src/BootrLaunchBase.sol";
import {ILaunchFactory, LaunchSuite} from "../../src/interfaces/ILaunchFactory.sol";
import {PoolKey} from "../../src/interfaces/IUniswapV4.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {
    MockLaunchFactory,
    MockPrivacyWrapper,
    MockV3PoolFactory,
    MockWrapperFactory
} from "../mocks/MockLaunchSuite.sol";

/// @dev A paired asset that keeps 1% of every transfer.
contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee On Transfer", "FOT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 kept = value / 100;
            super._update(from, address(0xFEE), kept);
            value -= kept;
        }
        super._update(from, to, value);
    }
}

/// @dev An owner that calls `rescue` again while a rescue is paying it ETH.
contract CoinLauncherReenteringOwner {
    BootrCoinLauncher public launcher;
    bytes public reentryError;

    function setLauncher(BootrCoinLauncher launcher_) external {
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

/// @dev Exposes a coin's records (normally written by `launch`) for the tests that need a coin at a chosen
///      address.
contract CoinLauncherHarness is BootrCoinLauncher {
    constructor(
        address owner_,
        address factory_,
        address weth_,
        address uniswapV3Factory_,
        address wrapperFactory_,
        CoinDefaults memory d,
        uint16 minPlatformBps_
    ) BootrCoinLauncher(owner_, factory_, weth_, uniswapV3Factory_, wrapperFactory_, d, minPlatformBps_) {}

    function seedCoin(address token, address creator, address quote, bool editable) external {
        coinCreator[token] = creator;
        quoteOf[token] = quote;
        metadataEditable[token] = editable;
        tickSpacingOf[token] = factory.tickSpacing();
    }
}

/// @dev No-fork unit tests for BootrCoinLauncher, the launcher for coins without an agent: its defaults and
///      their bounds, the paired assets it admits (anything the factory has registered, minus the owner's block
///      list), the one locked slot and the weights around it, the creator's pins, whole launches against a mock
///      factory (fee and refund, the three ways to fund a dev buy, what the factory is handed), privacy at
///      launch, later, with a wrapper that already exists and with no wrapper factory, and the creator's
///      metadata rights. Launches against the real suite run on the fork (test/fork/LaunchersFork.t.sol).
contract CoinLauncherTest is Test {
    CoinLauncherHarness launcher;
    MockLaunchFactory factory;
    MockV3PoolFactory v3Factory;
    MockWrapperFactory wrapperFactory;
    MockERC20 quote;
    address weth = makeAddr("weth");
    address owner = makeAddr("owner");
    address platform = makeAddr("platform");
    address feeEscrow = makeAddr("feeEscrow");
    address creator = makeAddr("creator");
    address stranger = makeAddr("stranger");
    address constant NATIVE = address(0);
    address QUOTE;

    function _defaults() internal view returns (BootrCoinLauncher.CoinDefaults memory) {
        return BootrCoinLauncher.CoinDefaults({
            platformShareBps: 2000, platformRecipient: platform, minTaxBps: 10_000, maxTaxBps: 50_000, maxRewardRows: 6
        });
    }

    function _deploy(BootrCoinLauncher.CoinDefaults memory d, uint16 minPlatformBps)
        internal
        returns (CoinLauncherHarness)
    {
        return new CoinLauncherHarness(
            owner, address(factory), weth, address(v3Factory), address(wrapperFactory), d, minPlatformBps
        );
    }

    function setUp() public {
        factory = new MockLaunchFactory(feeEscrow);
        v3Factory = new MockV3PoolFactory();
        wrapperFactory = new MockWrapperFactory();
        quote = new MockERC20("Paired Asset", "PAIR", 8);
        QUOTE = address(quote);
        factory.setQuoteRegistered(QUOTE, true);
        launcher = _deploy(_defaults(), 1000);

        quote.mint(creator, 1_000e8);
        vm.deal(creator, 100 ether);
    }

    /// @dev ETH, 1.5% both ways, all to creator funds, one row (the creator, admin the creator), anti-snipe on,
    ///      editable metadata, no privacy; pinned to the mock factory's config version and the live share.
    function _settings() internal view returns (BootrLaunchBase.TokenSettings memory s) {
        s.quoteToken = NATIVE;
        s.expectedConfigVersion = 7;
        s.expectedPlatformShareBps = 2000;
        s.buyTaxBps = 15_000;
        s.sellTaxBps = 15_000;
        s.rewards = new BootrLaunchBase.RewardInput[](1);
        s.rewards[0] = BootrLaunchBase.RewardInput({recipient: creator, admin: creator, bps: 10_000});
        s.antiSnipe = true;
        s.metadataEditable = true;
        s.contractURI = "https://bootr.fun/tokens/coin-1.json";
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

    function _params() internal pure returns (BootrCoinLauncher.CoinParams memory p) {
        p.name = "Coin";
        p.symbol = "COIN";
        p.image = "https://bootr.fun/images/c.png";
        p.metadata = '{"description":"a coin","socialMediaUrls":[],"auditUrls":[]}';
        p.context = '{"interface":"Bootr","platform":"bootr.fun","id":"draft-2"}';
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

    function _launch(BootrCoinLauncher.CoinParams memory p, BootrLaunchBase.TokenSettings memory s, uint256 value)
        internal
        returns (address token)
    {
        vm.prank(creator);
        token = launcher.launch{value: value}(p, s);
    }

    // ------------------------------------------------------------------
    // Defaults, constants, constructor
    // ------------------------------------------------------------------

    function test_defaultsAndConstants() public view {
        (uint16 share, address recipient, uint24 lo, uint24 hi, uint8 rows) = launcher.coinDefaults();
        assertEq(share, 2000);
        assertEq(recipient, platform);
        assertEq(lo, 10_000);
        assertEq(hi, 50_000);
        assertEq(rows, 6, "the creator's row and five extras");
        assertEq(launcher.MAX_REWARD_ROWS(), 6, "7 slots - the platform's");
        assertEq(launcher.MAX_LOCKED_SHARE_BPS(), 5000);
        assertEq(launcher.MAX_TAX_CEILING_BPS(), 100_000);
        assertEq(launcher.MAX_LAUNCH_FEE_WEI(), 0.05 ether);
        assertEq(launcher.minPlatformBps(), 1000);
        assertEq(launcher.launchFeeWei(), 0);
        assertEq(launcher.owner(), owner);
        assertEq(address(launcher.factory()), address(factory));
        assertEq(launcher.hook(), factory.hook(), "read from the factory");
        assertEq(launcher.feeEscrow(), feeEscrow, "read from the hook");
        assertEq(launcher.weth(), weth);
        assertEq(address(launcher.uniswapV3Factory()), address(v3Factory));
        assertEq(launcher.wrapperFactory(), address(wrapperFactory));
    }

    function test_constructorRejectsZeroDepsAndBadDefaults() public {
        BootrCoinLauncher.CoinDefaults memory d = _defaults();
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrCoinLauncher(owner, address(0), weth, address(v3Factory), address(wrapperFactory), d, 1000);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrCoinLauncher(owner, address(factory), address(0), address(v3Factory), address(wrapperFactory), d, 1000);
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrCoinLauncher(owner, address(factory), weth, address(0), address(wrapperFactory), d, 1000);
        // a factory whose hook has no fee escrow yet is refused
        MockLaunchFactory unwired = new MockLaunchFactory(address(0));
        vm.expectRevert(BootrLaunchBase.ZeroAddress.selector);
        new BootrCoinLauncher(owner, address(unwired), weth, address(v3Factory), address(wrapperFactory), d, 1000);
        // a wrapper factory without code is refused; the zero address is "private launches off"
        vm.expectRevert(BootrLaunchBase.WrapperFactoryNotContract.selector);
        new BootrCoinLauncher(owner, address(factory), weth, address(v3Factory), makeAddr("notAContract"), d, 1000);
        assertEq(
            new BootrCoinLauncher(owner, address(factory), weth, address(v3Factory), address(0), d, 1000)
                .wrapperFactory(),
            address(0)
        );
        vm.expectRevert(BootrLaunchBase.InvalidMinPlatformBps.selector);
        new BootrCoinLauncher(owner, address(factory), weth, address(v3Factory), address(wrapperFactory), d, 5001);
        d.platformShareBps = 999; // under the floor given
        vm.expectRevert(BootrLaunchBase.InvalidPlatformShare.selector);
        new BootrCoinLauncher(owner, address(factory), weth, address(v3Factory), address(wrapperFactory), d, 1000);
    }

    function _setDefaultsExpect(BootrCoinLauncher.CoinDefaults memory d, bytes4 err) internal {
        vm.prank(owner);
        vm.expectRevert(err);
        launcher.setCoinDefaults(d);
    }

    function test_setCoinDefaultsBounds() public {
        BootrCoinLauncher.CoinDefaults memory d = _defaults();
        d.platformShareBps = 999;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidPlatformShare.selector);
        d.platformShareBps = 5001; // the locked share never passes half of the pool
        _setDefaultsExpect(d, BootrLaunchBase.InvalidPlatformShare.selector);
        d = _defaults();
        d.platformRecipient = address(0);
        _setDefaultsExpect(d, BootrLaunchBase.ZeroAddress.selector);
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
        d.maxRewardRows = 7;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidRewardRowLimit.selector);

        // the extremes are accepted: platform 50%, tax 0.5%..10%, one row
        d = _defaults();
        d.platformShareBps = 5000;
        d.minTaxBps = 5000;
        d.maxTaxBps = 100_000;
        d.maxRewardRows = 1;
        vm.expectEmit(address(launcher));
        emit BootrCoinLauncher.CoinDefaultsUpdated(d);
        vm.prank(owner);
        launcher.setCoinDefaults(d);
        (uint16 share,, uint24 lo, uint24 hi, uint8 rows) = launcher.coinDefaults();
        assertEq(share, 5000);
        assertEq(lo, 5000);
        assertEq(hi, 100_000);
        assertEq(rows, 1);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setCoinDefaults(_defaults());
    }

    /// @dev A platform share of zero is not a setting: the slot would have no weight. With no floor the least
    ///      share is 1 bps.
    function test_platformShareIsNeverZero() public {
        CoinLauncherHarness noFloor = _deploy(_defaults(), 0);
        BootrCoinLauncher.CoinDefaults memory d = _defaults();
        d.platformShareBps = 0;
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.InvalidPlatformShare.selector);
        noFloor.setCoinDefaults(d);
        d.platformShareBps = 1;
        vm.prank(owner);
        noFloor.setCoinDefaults(d);
        BootrLaunchBase.TokenSettings memory s = _settings();
        uint16[] memory w = noFloor.previewSlotWeights(s);
        assertEq(w[0], 1);
        assertEq(w[1], 9999);
    }

    function test_minPlatformBpsGuardsThePlatformShare() public {
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.InvalidMinPlatformBps.selector);
        launcher.setMinPlatformBps(2001); // above the current share
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.MinPlatformBpsUpdated(2000);
        vm.prank(owner);
        launcher.setMinPlatformBps(2000);
        BootrCoinLauncher.CoinDefaults memory d = _defaults();
        d.platformShareBps = 1999;
        _setDefaultsExpect(d, BootrLaunchBase.InvalidPlatformShare.selector);
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.InvalidMinPlatformBps.selector);
        launcher.setMinPlatformBps(5001);
        vm.prank(owner);
        launcher.setMinPlatformBps(0);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setMinPlatformBps(0);
    }

    // ------------------------------------------------------------------
    // Paired assets: whatever the factory has registered, minus the owner's block list
    // ------------------------------------------------------------------

    function test_anyRegisteredQuoteIsAdmittedWithoutAnAllowList() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        _weights(s); // native ETH
        s.quoteToken = QUOTE;
        _weights(s);
        // a third asset: nothing to do on the launcher once the factory has it
        address stock = makeAddr("stockToken");
        s.quoteToken = stock;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrCoinLauncher.QuoteNotRegistered.selector, stock));
        factory.setQuoteRegistered(stock, true);
        _weights(s);
        // and it leaves with the factory's registration
        factory.setQuoteRegistered(stock, false);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrCoinLauncher.QuoteNotRegistered.selector, stock));
    }

    function test_ownerBlocksAndReadmitsAQuote() public {
        assertFalse(launcher.blockedQuote(QUOTE));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setQuoteBlocked(QUOTE, true);

        vm.expectEmit(address(launcher));
        emit BootrCoinLauncher.QuoteBlockedUpdated(QUOTE, true);
        vm.prank(owner);
        launcher.setQuoteBlocked(QUOTE, true);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = QUOTE;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrCoinLauncher.QuoteBlocked.selector, QUOTE));
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrCoinLauncher.QuoteBlocked.selector, QUOTE));
        launcher.launch(_params(), s);
        // other assets are untouched
        s.quoteToken = NATIVE;
        _weights(s);
        // native ETH can be blocked like any other
        vm.prank(owner);
        launcher.setQuoteBlocked(NATIVE, true);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrCoinLauncher.QuoteBlocked.selector, NATIVE));

        vm.startPrank(owner);
        launcher.setQuoteBlocked(QUOTE, false);
        launcher.setQuoteBlocked(NATIVE, false);
        vm.stopPrank();
        s.quoteToken = QUOTE;
        _weights(s);
    }

    /// @dev A launch against an asset the factory does not know is refused by the launcher itself, before it
    ///      touches that asset: a dev buy funded in it pulls nothing.
    function test_unregisteredQuoteIsRefusedBeforeItIsTouched() public {
        MockERC20 unknown = new MockERC20("Unknown", "UNK", 18);
        unknown.mint(creator, 100e18);
        vm.prank(creator);
        unknown.approve(address(launcher), type(uint256).max);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = address(unknown);
        s.minDevBuyOut = 1;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyQuote = 10e18;
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrCoinLauncher.QuoteNotRegistered.selector, address(unknown)));
        launcher.launch(p, s);
        assertEq(unknown.balanceOf(creator), 100e18);
        assertEq(factory.launches(), 0);
    }

    // ------------------------------------------------------------------
    // Settings: tax bounds, shares, the dividend minimum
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
        s.buyTaxBps = 10_000;
        s.sellTaxBps = 50_000;
        _weights(s);
        LaunchSuite.TaxConfiguration memory t = launcher.taxConfigurationFor(s);
        assertEq(t.buyTaxRate, 1_000_000, "1% on the factory's 1e8 scale");
        assertEq(t.sellTaxRate, 5_000_000, "5%");
        assertEq(t.creatorAllocationShare, LaunchSuite.PERCENTAGE_SCALE);
        assertEq(t.integratorAllocationShare, 0);
    }

    function test_sharesMayNotExceedThePool() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 4000;
        s.dividendBps = 4001; // 2000 + 8001 > 10_000
        s.minDividendHolding = 10_000e18;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.SharesExceedPool.selector));
        s.dividendBps = 4000; // exactly the rest: the platform alone
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));
        s.rewards = new BootrLaunchBase.RewardInput[](0);
        uint16[] memory w = _weights(s);
        assertEq(w.length, 1, "the platform's slot alone");
        assertEq(w[0], 10_000);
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
        LaunchSuite.TaxConfiguration memory t = launcher.taxConfigurationFor(s);
        assertEq(t.dividendAllocationShare, 10_000_000);
        assertEq(t.creatorAllocationShare, 90_000_000);
        assertEq(t.minimumDividendHolding, 10_000e18);
    }

    // ------------------------------------------------------------------
    // Slot weights: the platform's locked slot first, rounded down; the rows share the rest
    // ------------------------------------------------------------------

    function test_weightsAllToCreatorFunds() public view {
        uint16[] memory w = _weights(_settings());
        assertEq(w.length, 2, "the platform, the creator's row");
        assertEq(w[0], 2000);
        assertEq(w[1], 8000);
    }

    function test_weightsWithBurnRoundThePlatformDown() public view {
        // burn 15%, P = 8500: platform 2352.9 -> 2352, the creator's row 7648
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 1500;
        uint16[] memory w = _weights(s);
        assertEq(w[0], 2352);
        assertEq(w[1], 7648);
        assertLe(uint256(w[0]) * 8500, 2000 * 10_000, "platform never over its share");
        assertGt((uint256(w[0]) + 1) * 8500, 2000 * 10_000, "and under it by less than one weight unit");
    }

    function test_weightsSixRowsSplitTheRestWithTheLeftoverToRowZero() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 1000;
        s.dividendBps = 1000;
        s.minDividendHolding = 10_000e18;
        s.rewards = _rows(6);
        s.rewards[0].bps = 2500;
        for (uint256 i = 1; i < 6; ++i) {
            s.rewards[i].bps = 1500;
        }
        // P = 8000: platform 2500 (exact), rest 7500; rows: 1875 and five of 1125
        uint16[] memory w = _weights(s);
        assertEq(w.length, 7, "the factory's seven slots");
        assertEq(w[0], 2500);
        assertEq(w[1], 1875);
        for (uint256 i = 2; i < 7; ++i) {
            assertEq(w[i], 1125);
        }
        // an uneven split: 7500 * 0.3333 = 2499.75 -> 2499 each, the leftover 2 + the first row's own share
        s.rewards = _rows(3);
        s.rewards[0].bps = 3334;
        s.rewards[1].bps = 3333;
        s.rewards[2].bps = 3333;
        w = _weights(s);
        assertEq(w[2], 2499);
        assertEq(w[3], 2499);
        assertEq(w[1], 7500 - 2 * 2499);
    }

    function testFuzz_weightsAlwaysSumAndThePlatformNeverExceedsItsShare(
        uint16 share,
        uint16 burn,
        uint16 dividends,
        uint8 rowCount,
        uint16 seed
    ) public {
        share = uint16(bound(share, 1000, 5000));
        BootrCoinLauncher.CoinDefaults memory d = _defaults();
        d.platformShareBps = share;
        vm.prank(owner);
        launcher.setCoinDefaults(d);
        burn = uint16(bound(burn, 0, 10_000 - share));
        dividends = uint16(bound(dividends, 0, 10_000 - share - burn));
        uint256 pool = 10_000 - uint256(burn) - dividends;
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = burn;
        s.dividendBps = dividends;
        s.minDividendHolding = dividends == 0 ? 0 : 10_000e18;
        if (pool == share) {
            s.rewards = new BootrLaunchBase.RewardInput[](0);
        } else {
            s.rewards = _rows(bound(rowCount, 1, 6));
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
        assertEq(w.length, 1 + s.rewards.length);
        assertLe(uint256(w[0]) * pool, uint256(share) * 10_000, "platform at most its share of the pool");
        assertGt((uint256(w[0]) + 1) * pool, uint256(share) * 10_000, "rounded down by less than one weight unit");
    }

    function test_zeroWeightRowRefused() public {
        // P = 2001, platform 9995 (floor of 9995.002), rest 5: a 0.01% row gets no weight
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.burnBps = 7999;
        s.rewards = _rows(2);
        s.rewards[0].bps = 9999;
        s.rewards[1].bps = 1;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.ZeroSlotWeight.selector));
        s.rewards = _rows(1);
        uint16[] memory w = _weights(s);
        assertEq(w[0], 9995);
        assertEq(w[1], 5);
    }

    function test_rowCountSumsAdminsAndRecipients() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.rewards = new BootrLaunchBase.RewardInput[](0);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));
        s.rewards = _rows(7);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));
        s.rewards = _rows(6);
        assertEq(_weights(s).length, 7);
        // the owner's own limit
        BootrCoinLauncher.CoinDefaults memory d = _defaults();
        d.maxRewardRows = 2;
        vm.prank(owner);
        launcher.setCoinDefaults(d);
        s.rewards = _rows(3);
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardCount.selector));

        // sums
        s.rewards = _rows(2);
        s.rewards[1].bps -= 1;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardBps.selector));
        s.rewards[1].bps += 2;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardBps.selector));
        s.rewards = _rows(2);
        s.rewards[0].bps = 10_000;
        s.rewards[1].bps = 0;
        _expectWeightsRevert(s, abi.encodeWithSelector(BootrLaunchBase.InvalidRewardBps.selector));

        // admins and recipients: never the launcher (its admin slots are the locked ones), never zero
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
        s.rewards = _rows(2);
        s.rewards[1].admin = stranger;
        _weights(s);
    }

    // ------------------------------------------------------------------
    // A whole launch against the mock factory
    // ------------------------------------------------------------------

    function test_launchEmitsItsEventsAndHandsTheFactoryTheLockedSlot() public {
        BootrCoinLauncher.CoinParams memory p = _params();
        p.salt = bytes32(uint256(5));
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = QUOTE;
        s.sellTaxBps = 30_000;
        s.burnBps = 500;
        s.antiSnipe = false;
        s.rewards = _rows(3);
        s.rewards[2].admin = stranger;
        address token = _nextToken();
        uint16[] memory w = _weights(s);

        vm.expectEmit(address(launcher));
        emit BootrCoinLauncher.CoinLaunched(token, creator, 2000, platform);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.LaunchContext(token, p.context);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.LaunchSettings(
            token,
            keccak256(abi.encode(token)),
            factory.hook(),
            feeEscrow,
            QUOTE,
            200,
            15_000,
            30_000,
            500,
            0,
            false,
            true,
            false
        );
        assertEq(_launch(p, s, 0), token);

        // the launcher's records
        assertEq(launcher.coinCreator(token), creator);
        assertEq(launcher.quoteOf(token), QUOTE);
        assertEq(launcher.tickSpacingOf(token), 200);
        assertTrue(launcher.metadataEditable(token));
        assertEq(launcher.wrapperOf(token), address(0), "a plain launch records no wrapper");
        assertEq(wrapperFactory.created(), 0, "and asks for none");

        // what the factory was handed
        LaunchSuite.LaunchParams memory v = factory.lastParams();
        assertEq(factory.lastCaller(), address(launcher));
        assertEq(v.creator, address(0), "the launcher keeps the factory's creator rights");
        assertEq(v.creatorFeeRecipient, creator);
        assertEq(v.integratorFeeRecipient, address(0));
        assertEq(v.creatorSalt, keccak256(abi.encode(creator, p.salt)), "the salt is scoped to the creator");
        assertEq(v.quoteToken, QUOTE);
        assertEq(v.expectedConfigVersion, 7);
        assertEq(v.deadline, block.timestamp);
        assertEq(v.tokenName, p.name);
        assertEq(v.tokenSymbol, p.symbol);
        assertEq(v.tokenContractURI, s.contractURI);
        assertTrue(v.metadataEditable);
        assertFalse(v.antiSnipeEnabled);
        assertEq(v.metadataKeys.length, 3);
        assertEq(v.metadataKeys[0], "image");
        assertEq(v.metadataValues[0], p.image);
        assertEq(v.metadataKeys[1], "metadata");
        assertEq(v.metadataValues[1], p.metadata);
        assertEq(v.metadataKeys[2], "context");
        assertEq(v.metadataValues[2], p.context);
        assertEq(v.taxConfiguration.buyTaxRate, 1_500_000);
        assertEq(v.taxConfiguration.sellTaxRate, 3_000_000);
        assertEq(v.taxConfiguration.burnAllocationShare, 5_000_000);
        // slots: the platform's first and locked, then the rows with their own admins; no agent slot
        assertEq(v.feeSlots.length, 4);
        assertEq(v.feeSlots[0].recipient, platform, "slot 0: the platform");
        assertEq(v.feeSlots[0].admin, address(launcher), "locked: the launcher is its admin");
        uint256 sum;
        for (uint256 i; i < 4; ++i) {
            assertEq(v.feeSlots[i].relativeWeightBps, w[i]);
            assertFalse(v.feeSlots[i].isCreator, "no factory-managed creator slot");
            sum += w[i];
            if (i == 0) continue;
            assertEq(v.feeSlots[i].recipient, s.rewards[i - 1].recipient);
            assertEq(v.feeSlots[i].admin, s.rewards[i - 1].admin, "each row keeps its own admin");
            assertTrue(v.feeSlots[i].admin != address(launcher));
        }
        assertEq(sum, 10_000);
    }

    /// @dev The creator's pins: the platform share must be the one signed for, the agent share pin must be zero
    ///      (this launcher has no agent slot), the launch fee at most the creator's bound, and the factory's
    ///      config version the one the creator read.
    function test_pinsHoldAgainstTheOwnerAndTheFactory() public {
        BootrCoinLauncher.CoinParams memory p = _params();
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.expectedPlatformShareBps = 1999;
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 0, 2000));
        launcher.launch(p, s);
        s = _settings();
        s.expectedAgentShareBps = 500;
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 0, 2000));
        launcher.launch(p, s);

        // the owner raises the share under a pending launch, or lowers it: both are a change of what was signed
        s = _settings();
        BootrCoinLauncher.CoinDefaults memory d = _defaults();
        d.platformShareBps = 4500;
        vm.prank(owner);
        launcher.setCoinDefaults(d);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 0, 4500));
        launcher.launch(p, s);
        d.platformShareBps = 1000;
        vm.prank(owner);
        launcher.setCoinDefaults(d);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 0, 1000));
        launcher.launch(p, s);
        vm.prank(owner);
        launcher.setCoinDefaults(_defaults());

        // the launch fee above the creator's bound
        vm.prank(owner);
        launcher.setLaunchFee(0.0005 ether);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LaunchFeeAboveMax.selector, 0.0005 ether, uint256(0)));
        launcher.launch(p, s);
        s.maxLaunchFeeWei = 0.0005 ether;

        // the factory's policy moved after the creator read it
        factory.setConfigVersion(8);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.StaleConfig.selector, uint64(7), uint64(8)));
        launcher.launch{value: 0.0005 ether}(p, s);
        assertEq(factory.launches(), 0, "nothing was created by any of them");
        factory.setConfigVersion(7);

        // under the terms that were signed it runs
        _launch(p, s, 0.0005 ether);
        assertEq(factory.lastParams().feeSlots[0].relativeWeightBps, 2000);
    }

    function test_launchFeeCap() public {
        vm.startPrank(owner);
        vm.expectRevert(BootrLaunchBase.LaunchFeeTooHigh.selector);
        launcher.setLaunchFee(0.05 ether + 1);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.LaunchFeeUpdated(0.05 ether);
        launcher.setLaunchFee(0.05 ether);
        launcher.setLaunchFee(0);
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setLaunchFee(0);
    }

    function test_launchFeePaidExcessRefundedAndTheFactoryFeePassedThrough() public {
        vm.prank(owner);
        launcher.setLaunchFee(0.0005 ether);
        factory.setNativeLaunchFee(0.0001 ether);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.maxLaunchFeeWei = 0.001 ether; // a bound above the live fee: the creator pays the live fee
        s.minDevBuyOut = 1;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyWei = 0.01 ether;
        address token = _nextToken();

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

        // without a fee and without a dev buy the whole value comes back
        vm.prank(owner);
        launcher.setLaunchFee(0);
        factory.setNativeLaunchFee(0);
        p = _params();
        p.salt = bytes32(uint256(1));
        before = creator.balance;
        _launch(p, _settings(), 1 ether);
        assertEq(creator.balance, before);
    }

    // ------------------------------------------------------------------
    // Dev buy: in ETH (one hop, or two through the owner's v3 route) or in the paired asset (one hop)
    // ------------------------------------------------------------------

    function _lastRoute()
        internal
        view
        returns (LaunchSuite.LaunchBuyParams memory buy, LaunchSuite.SwapDesc[] memory route)
    {
        buy = factory.lastBuy();
        route = abi.decode(buy.routeData, (LaunchSuite.SwapDesc[]));
    }

    function test_devBuyInEthIntoAnEthPool() public {
        factory.setDevBuyOut(500e18);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.minDevBuyOut = 500e18;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyWei = 0.02 ether;
        address token = _launch(p, s, 0.02 ether);
        assertEq(MockERC20(token).balanceOf(creator), 500e18, "the whole buy forwarded to the creator");
        assertEq(MockERC20(token).balanceOf(address(launcher)), 0);
        (LaunchSuite.LaunchBuyParams memory buy, LaunchSuite.SwapDesc[] memory route) = _lastRoute();
        assertEq(buy.fundingToken, NATIVE);
        assertEq(buy.amountIn, 0.02 ether);
        assertEq(buy.minAmountOut, 500e18);
        assertEq(route.length, 1, "one hop: the launch pool");
        assertEq(route[0].swapType, LaunchSuite.SWAP_TYPE_LAUNCH_POOL);
        assertEq(route[0].tokenIn, NATIVE);
        assertEq(route[0].tokenOut, launcher.predictToken(creator, p, s));
        assertEq(route[0].tickSpacing, 200);
        assertEq(route[0].hooks, factory.hook());
    }

    function test_devBuyInEthIntoAnErc20PoolNeedsTheOwnersRoute() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = QUOTE;
        s.minDevBuyOut = 1;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyWei = 0.02 ether;
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.DevBuyRouteMissing.selector, QUOTE));
        launcher.launch{value: 0.02 ether}(p, s);

        address v3Pool = makeAddr("wethQuotePool");
        v3Factory.setPool(weth, QUOTE, 3000, v3Pool);
        vm.prank(owner);
        launcher.setDevBuyRoute(QUOTE, v3Pool, 3000);
        uint256 quoteBefore = quote.balanceOf(creator);
        address token = _launch(p, s, 0.02 ether);
        assertEq(quote.balanceOf(creator), quoteBefore, "funded in ETH: the creator's paired asset is untouched");
        assertGt(MockERC20(token).balanceOf(creator), 0);
        (LaunchSuite.LaunchBuyParams memory buy, LaunchSuite.SwapDesc[] memory route) = _lastRoute();
        assertEq(buy.fundingToken, NATIVE);
        assertEq(route.length, 2, "Uniswap v3 WETH -> quote, then the launch pool");
        assertEq(route[0].swapType, LaunchSuite.SWAP_TYPE_UNISWAP_V3);
        assertEq(route[0].tokenIn, weth);
        assertEq(route[0].tokenOut, QUOTE);
        assertEq(route[0].poolAddress, v3Pool);
        assertEq(route[0].fee, 3000);
        assertEq(route[1].swapType, LaunchSuite.SWAP_TYPE_LAUNCH_POOL);
        assertEq(route[1].tokenIn, QUOTE);
    }

    /// @dev A dev buy funded in the paired asset: pulled from the creator, taken by the adapter, one hop, no
    ///      route needed. Nothing stays on the launcher, and the adapter keeps no allowance.
    function test_devBuyInThePairedAsset() public {
        factory.setDevBuyOut(900e18);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = QUOTE;
        s.minDevBuyOut = 900e18;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyQuote = 25e8;

        // the creator has to approve the launcher for the amount
        vm.prank(creator);
        vm.expectRevert();
        launcher.launch(p, s);
        vm.prank(creator);
        quote.approve(address(launcher), 25e8);

        uint256 ethBefore = creator.balance;
        address adapter = factory.launchBuyAdapter();
        address token = _launch(p, s, 1 ether);
        assertEq(quote.balanceOf(creator), 1_000e8 - 25e8, "exactly the dev buy was pulled");
        assertEq(quote.balanceOf(adapter), 25e8, "and taken by the adapter");
        assertEq(quote.balanceOf(address(launcher)), 0);
        assertEq(quote.allowance(address(launcher), adapter), 0, "no allowance left behind");
        assertEq(quote.allowance(creator, address(launcher)), 0);
        assertEq(creator.balance, ethBefore, "no ETH was spent: the whole value came back");
        assertEq(factory.lastValue(), 0);
        assertEq(MockERC20(token).balanceOf(creator), 900e18, "the whole buy forwarded to the creator");
        assertEq(MockERC20(token).balanceOf(address(launcher)), 0);

        (LaunchSuite.LaunchBuyParams memory buy, LaunchSuite.SwapDesc[] memory route) = _lastRoute();
        assertEq(buy.fundingToken, QUOTE, "funded in the paired asset");
        assertEq(buy.amountIn, 25e8);
        assertEq(buy.minAmountOut, 900e18);
        assertEq(route.length, 1, "one hop: the launch pool");
        assertEq(route[0].swapType, LaunchSuite.SWAP_TYPE_LAUNCH_POOL);
        assertEq(route[0].tokenIn, QUOTE);
        assertEq(route[0].tokenOut, launcher.predictToken(creator, p, s));
        assertEq(route[0].poolAddress, address(0));
        assertEq(route[0].fee, 0);
        assertEq(route[0].tickSpacing, 200);
        assertEq(route[0].hooks, factory.hook());
    }

    function test_devBuyShapesThatAreRefused() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        BootrCoinLauncher.CoinParams memory p = _params();
        // no minimum output, in either funding
        p.devBuyWei = 0.01 ether;
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.MinDevBuyOutRequired.selector);
        launcher.launch{value: 0.01 ether}(p, s);
        p = _params();
        p.devBuyQuote = 1e8;
        s.quoteToken = QUOTE;
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.MinDevBuyOutRequired.selector);
        launcher.launch(p, s);
        // both fundings at once
        s.minDevBuyOut = 1;
        p.devBuyWei = 0.01 ether;
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.InvalidDevBuy.selector);
        launcher.launch{value: 0.01 ether}(p, s);
        // "the paired asset" of an ETH pool is ETH: devBuyQuote has no meaning there
        p = _params();
        p.devBuyQuote = 1e8;
        s.quoteToken = NATIVE;
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.InvalidDevBuy.selector);
        launcher.launch(p, s);
        assertEq(factory.launches(), 0);
    }

    /// @dev A paired asset that does not arrive whole is refused by the launcher: it never tops a dev buy up
    ///      from a balance that happens to sit on it.
    function test_devBuyInAFeeOnTransferAssetIsRefused() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        factory.setQuoteRegistered(address(fot), true);
        fot.mint(creator, 100e18);
        fot.mint(address(launcher), 50e18); // a stray balance that could cover the shortfall
        vm.prank(creator);
        fot.approve(address(launcher), type(uint256).max);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = address(fot);
        s.minDevBuyOut = 1;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyQuote = 10e18;
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.DevBuyFundingMismatch.selector, 10e18, 9.9e18));
        launcher.launch(p, s);
        assertEq(fot.balanceOf(creator), 100e18);
        assertEq(fot.balanceOf(address(launcher)), 50e18, "the stray balance was not spent");
    }

    /// @dev Without a launch-buy adapter the launcher moves nothing and the factory's own error surfaces.
    function test_devBuyInThePairedAssetWithoutAnAdapter() public {
        factory.setLaunchBuyAdapter(address(0));
        vm.prank(creator);
        quote.approve(address(launcher), 25e8);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = QUOTE;
        s.minDevBuyOut = 1;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyQuote = 25e8;
        vm.prank(creator);
        vm.expectRevert(ILaunchFactory.LaunchBuyAdapterNotConfigured.selector);
        launcher.launch(p, s);
        assertEq(quote.balanceOf(creator), 1_000e8);
    }

    function test_devBuyUnderTheCreatorsMinimumRevertsTheLaunch() public {
        factory.setDevBuyOut(100e18);
        vm.prank(creator);
        quote.approve(address(launcher), 25e8);
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.quoteToken = QUOTE;
        s.minDevBuyOut = 100e18 + 1;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.devBuyQuote = 25e8;
        vm.prank(creator);
        vm.expectRevert(bytes("mock: output below minimum"));
        launcher.launch(p, s);
        assertEq(quote.balanceOf(creator), 1_000e8, "the paired asset never left");
        s.minDevBuyOut = 100e18;
        _launch(p, s, 0);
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

        // CoinLaunched, LaunchContext, LaunchSettings (privacy = true), then PrivacyEnabled, in that order
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 n;
        bytes32[4] memory order = [
            BootrCoinLauncher.CoinLaunched.selector,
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

    /// @dev The privacy switch changes neither the coin nor its address.
    function test_privacyIsNotPartOfTheCoin() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        address plain = launcher.predictToken(creator, _params(), s);
        s.privacy = true;
        assertEq(launcher.predictToken(creator, _params(), s), plain);
        _launch(_params(), s, 0);
        bytes memory withPrivacy = abi.encode(factory.lastParams());
        // the same launch without privacy, under another salt: the factory is handed the same parameters
        BootrCoinLauncher.CoinParams memory p = _params();
        p.salt = bytes32(uint256(1));
        _launch(p, _settings(), 0);
        LaunchSuite.LaunchParams memory v = factory.lastParams();
        v.creatorSalt = keccak256(abi.encode(creator, bytes32(0)));
        assertEq(keccak256(abi.encode(v)), keccak256(withPrivacy), "the same factory parameters");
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

        address token = _launch(_params(), _settings(), 0);
        assertEq(launcher.wrapperOf(token), address(0));
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.PrivacyUnavailable.selector);
        launcher.enablePrivacy(token);

        // back on: the same coin can now be switched
        vm.prank(owner);
        launcher.setWrapperFactory(address(wrapperFactory));
        vm.prank(creator);
        launcher.enablePrivacy(token);
        assertEq(launcher.wrapperOf(token), wrapperFactory.getWrapper(token));
    }

    function test_setWrapperFactory() public {
        MockWrapperFactory other = new MockWrapperFactory();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        launcher.setWrapperFactory(address(other));
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.WrapperFactoryNotContract.selector);
        launcher.setWrapperFactory(makeAddr("notAContract"));

        BootrLaunchBase.TokenSettings memory s = _settings();
        s.privacy = true;
        address first = _launch(_params(), s, 0);
        address firstWrapper = launcher.wrapperOf(first);

        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.WrapperFactoryUpdated(address(other));
        vm.prank(owner);
        launcher.setWrapperFactory(address(other));
        assertEq(launcher.wrapperOf(first), firstWrapper, "recorded wrappers stay recorded");
        BootrCoinLauncher.CoinParams memory p = _params();
        p.salt = bytes32(uint256(2));
        address second = _launch(p, s, 0);
        assertEq(launcher.wrapperOf(second), other.getWrapper(second), "later launches use the new one");
        assertEq(wrapperFactory.getWrapper(second), address(0));
    }

    function test_enablePrivacyLaterOnlyTheCreatorOnlyOnce() public {
        address token = _launch(_params(), _settings(), 0);
        address[3] memory others = [stranger, owner, platform];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
            launcher.enablePrivacy(token);
        }
        // a token this launcher never launched (a paired asset, say) has no creator here, whoever asks
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        launcher.enablePrivacy(QUOTE);
        vm.prank(address(0));
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        launcher.enablePrivacy(QUOTE);
        assertEq(wrapperFactory.created(), 0);

        address expected = vm.computeCreateAddress(address(wrapperFactory), vm.getNonce(address(wrapperFactory)));
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.PrivacyEnabled(token, expected, address(wrapperFactory), true);
        vm.prank(creator);
        assertEq(launcher.enablePrivacy(token), expected);
        assertEq(launcher.wrapperOf(token), expected);

        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.PrivacyAlreadyEnabled.selector, token, expected));
        launcher.enablePrivacy(token);
        // a coin launched private is already on
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.privacy = true;
        BootrCoinLauncher.CoinParams memory p = _params();
        p.salt = bytes32(uint256(3));
        address privateCoin = _launch(p, s, 0);
        vm.prank(creator);
        vm.expectPartialRevert(BootrLaunchBase.PrivacyAlreadyEnabled.selector);
        launcher.enablePrivacy(privateCoin);
        (bool ok,) = address(launcher).call(abi.encodeWithSignature("disablePrivacy(address)", token));
        assertFalse(ok, "no way off");
    }

    /// @dev Anyone may create a coin's wrapper on the wrapper factory. A stranger doing it first does not block
    ///      the creator: the launcher records the wrapper that exists.
    function test_enablePrivacyRecordsAWrapperSomeoneElseCreated() public {
        address token = _launch(_params(), _settings(), 0);
        vm.prank(stranger);
        address strangers = wrapperFactory.createWrapper(token);
        assertEq(launcher.wrapperOf(token), address(0), "a wrapper made elsewhere is not recorded by itself");

        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.PrivacyEnabled(token, strangers, address(wrapperFactory), false);
        vm.prank(creator);
        assertEq(launcher.enablePrivacy(token), strangers, "the existing wrapper, not a revert");
        assertEq(launcher.wrapperOf(token), strangers);
        assertEq(wrapperFactory.created(), 1, "no second wrapper");
    }

    function test_enablePrivacyWorksWhilePaused() public {
        address token = _launch(_params(), _settings(), 0);
        vm.prank(owner);
        launcher.pause();
        vm.prank(creator);
        launcher.enablePrivacy(token);
        assertTrue(launcher.wrapperOf(token) != address(0));
    }

    // ------------------------------------------------------------------
    // Metadata rights, pause, rescue, ownership, string caps
    // ------------------------------------------------------------------

    function test_creatorEditsImageAndMetadataAndLocksThem() public {
        address token = _launch(_params(), _settings(), 0);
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
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        launcher.updateImage(makeAddr("other"), "x");
        assertEq(factory.edits(), 0);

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
        assertEq(factory.edits(), 2);

        // the caps of the launch hold for edits
        vm.startPrank(creator);
        launcher.updateImage(token, _fill(512));
        launcher.updateMetadata(token, _fill(4096));
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.StringTooLong.selector, "image", 513, 512));
        launcher.updateImage(token, _fill(513));
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.StringTooLong.selector, "metadata", 4097, 4096));
        launcher.updateMetadata(token, _fill(4097));
        vm.stopPrank();

        // the lock is for good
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
        assertEq(factory.edits(), 4);
    }

    function test_notEditableAtLaunchStaysFrozen() public {
        BootrLaunchBase.TokenSettings memory s = _settings();
        s.metadataEditable = false;
        address token = _launch(_params(), s, 0);
        assertFalse(launcher.metadataEditable(token));
        assertFalse(factory.lastParams().metadataEditable);
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
        launcher.updateImage(token, "x");
    }

    /// @dev No forwarder for the name, symbol, contract URI, creator rights or the locked slot, and no editor
    ///      handover: the selectors do not exist on the launcher.
    function test_noForwardersAndNoHandover() public {
        address token = _launch(_params(), _settings(), 0);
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
        address[2] memory callers = [creator, owner];
        for (uint256 c; c < callers.length; ++c) {
            for (uint256 i; i < calls.length; ++i) {
                vm.prank(callers[c]);
                (bool ok,) = address(launcher).call(calls[i]);
                assertFalse(ok);
            }
        }
        assertEq(launcher.coinCreator(token), creator);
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
        _launch(_params(), _settings(), 0);
        assertEq(factory.launches(), 1);
    }

    function test_rescueSendsOutStrayAssetsOwnerOnly() public {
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
        emit BootrLaunchBase.Rescued(address(stray), stranger, 100e18);
        vm.prank(owner);
        launcher.rescue(address(stray), stranger, 100e18);
        assertEq(stray.balanceOf(stranger), 100e18);

        // no `receive`: ETH can only be forced onto the launcher, and comes back out the same way
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok,) = address(launcher).call{value: 1 ether}("");
        assertFalse(ok, "a plain transfer is refused");
        vm.deal(address(launcher), 0.3 ether);
        vm.expectEmit(address(launcher));
        emit BootrLaunchBase.Rescued(NATIVE, platform, 0.3 ether);
        vm.prank(owner);
        launcher.rescue(NATIVE, platform, 0.3 ether);
        assertEq(platform.balance, 0.3 ether);
    }

    function test_rescueCannotBeReentered() public {
        CoinLauncherReenteringOwner reenterer = new CoinLauncherReenteringOwner();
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
    }

    function test_renounceOwnershipIsDisabled() public {
        vm.prank(owner);
        vm.expectRevert(BootrLaunchBase.RenounceDisabled.selector);
        launcher.renounceOwnership();
        vm.prank(stranger);
        vm.expectRevert(BootrLaunchBase.RenounceDisabled.selector);
        launcher.renounceOwnership();
        // the two-step handover is untouched
        vm.prank(owner);
        launcher.transferOwnership(stranger);
        assertEq(launcher.owner(), owner, "until the new owner accepts");
        vm.prank(stranger);
        launcher.acceptOwnership();
        assertEq(launcher.owner(), stranger);
    }

    function _fill(uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; ++i) {
            b[i] = "a";
        }
        return string(b);
    }

    /// @dev `launch` and the salt-mining view refuse the same string, with the field, its length and the cap.
    function _expectTooLong(
        BootrCoinLauncher.CoinParams memory p,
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
        BootrCoinLauncher.CoinParams memory p = _params();
        BootrLaunchBase.TokenSettings memory s = _settings();
        p.name = _fill(160);
        p.symbol = _fill(32);
        p.image = _fill(512);
        p.metadata = _fill(4096);
        p.context = _fill(512);
        s.contractURI = _fill(512);
        launcher.tokenInitCodeHash(p, s);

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
        // a launch with every string at its cap goes through
        _launch(p, s, 0);

        p.name = "";
        vm.expectRevert(BootrLaunchBase.EmptyNameOrSymbol.selector);
        launcher.tokenInitCodeHash(p, s);
        vm.expectRevert(BootrLaunchBase.EmptyNameOrSymbol.selector);
        launcher.launch(p, s);
        p.name = "Coin";
        p.symbol = "";
        vm.expectRevert(BootrLaunchBase.EmptyNameOrSymbol.selector);
        launcher.launch(p, s);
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
        assertEq(key.hooks, factory.hook());
        address high = address(type(uint160).max - 0x4444); // 0xffff...bbbb
        launcher.seedCoin(high, creator, QUOTE, false);
        key = launcher.poolKeyFor(high);
        assertEq(key.currency0, QUOTE);
        assertEq(key.currency1, high);
        key = launcher.poolKeyFor(token, QUOTE, 200);
        assertEq(key.currency0, token);
        assertEq(key.currency1, QUOTE);
    }

    function test_poolKeyKeepsTheTickSpacingOfTheLaunch() public {
        address first = _launch(_params(), _settings(), 0);
        factory.setTickSpacing(100);
        BootrCoinLauncher.CoinParams memory p = _params();
        p.salt = bytes32(uint256(2));
        address second = _launch(p, _settings(), 0);
        assertEq(launcher.poolKeyFor(first).tickSpacing, 200, "the first coin's key did not move");
        assertEq(launcher.poolKeyFor(second).tickSpacing, 100);
        assertEq(launcher.poolKeyFor(makeAddr("unknown")).tickSpacing, 0);
    }

    function test_scopedSaltAndPrediction() public view {
        bytes32 salt = bytes32(uint256(7));
        bytes32 scoped = keccak256(abi.encode(address(launcher), keccak256(abi.encode(creator, salt))));
        assertEq(launcher.scopedSalt(creator, salt), scoped, "the factory scopes keccak(creator, salt) by its caller");
        BootrCoinLauncher.CoinParams memory p = _params();
        p.salt = salt;
        BootrLaunchBase.TokenSettings memory s = _settings();
        // the view reads the factory's live config version (7), not the pin
        s.expectedConfigVersion = 3;
        bytes32 initCodeHash = launcher.tokenInitCodeHash(p, s);
        assertEq(initCodeHash, bytes32(uint256(7)));
        address expected = address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), factory.tokenDeployer(), scoped, initCodeHash))))
        );
        assertEq(launcher.predictToken(creator, p, s), expected);
        assertTrue(launcher.predictToken(stranger, p, s) != expected, "another wallet, another address");
        // the dev buy and the pins are not part of the address
        p.devBuyWei = 1 ether;
        s.minDevBuyOut = 5;
        s.maxLaunchFeeWei = 1;
        assertEq(launcher.predictToken(creator, p, s), expected);
    }
}
