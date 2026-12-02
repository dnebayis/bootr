// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {AgentGuardian} from "../../src/AgentGuardian.sol";
import {BootrAgentCoinLauncher} from "../../src/BootrAgentCoinLauncher.sol";
import {BootrCoinLauncher} from "../../src/BootrCoinLauncher.sol";
import {BootrLaunchBase} from "../../src/BootrLaunchBase.sol";
import {BootrLaunchGate} from "../../src/BootrLaunchGate.sol";
import {IERC8004IdentityRegistry} from "../../src/interfaces/IERC8004IdentityRegistry.sol";
import {IKernel, KernelLib} from "../../src/interfaces/IKernel.sol";
import {
    ILaunchDividend,
    ILaunchFactory,
    ILaunchHook,
    ILaunchToken,
    LaunchSuite
} from "../../src/interfaces/ILaunchFactory.sol";
import {IPrivacyWrapper, IPrivacyWrapperFactory} from "../../src/interfaces/IPrivacyWrapper.sol";
import {ILaunchFactoryOwner, LaunchSuiteFixture} from "./LaunchSuiteFixture.sol";

/// @notice Fork tests of Bootr's two launchers on Bootr's own launch factory, against Base mainnet state: the
///         factory suite from the proven bytecode of `packages/launch-factory`, `BootrAgentCoinLauncher` and
///         `BootrCoinLauncher` from this package, the live Uniswap v4 pool manager, the live launch-buy router,
///         the live Kernel factory and ERC-8004 registry, and Inco's live wrapper factory and vault.
///         How the stack is stood up, the RPC and the limit on stock pairs: `LaunchSuiteFixture`.
///         Design: docs/design/private-launches.md sections 2.4, 3.1, 3.5 and 3.6.
contract LaunchersForkTest is LaunchSuiteFixture {
    /// @dev The data of `BootrLaunchBase.LaunchSettings` (every field is static, so it decodes as one struct).
    struct SettingsEvent {
        bytes32 poolId;
        address hook;
        address feeEscrow;
        address quoteToken;
        int24 tickSpacing;
        uint24 buyTaxBps;
        uint24 sellTaxBps;
        uint16 burnBps;
        uint16 dividendBps;
        bool antiSnipe;
        bool metadataEditable;
        bool privacy;
    }

    function setUp() public {
        _setUpStack();
    }

    // ------------------------------------------------------------------
    // The stack
    // ------------------------------------------------------------------

    function test_stackIsBootrsOwnAndWired() public view {
        assertEq(factory.TOKEN_ADDRESS_SUFFIX(), 0xbbbb, "Bootr's factory");
        assertTrue(factory.launchCreationEnabled());
        assertEq(factory.owner(), factoryOwner);
        assertEq(factory.hook(), suite.hook);
        assertEq(hook.factory(), suite.factory);
        assertEq(hook.feeEscrow(), suite.feeEscrow);
        assertEq(factory.tokenDeployer(), suite.tokenDeployer);
        assertEq(factory.launchBuyAdapter(), suite.launchBuyAdapter);
        assertEq(factory.launchSupply(), TOTAL_SUPPLY);
        assertEq(factory.tickSpacing(), 200);
        assertEq(factory.nativeLaunchFee(), 0);
        LaunchSuite.TaxPolicy memory policy = factory.taxPolicy();
        assertEq(
            policy.protocolFeeConfiguration.protocolFeeRecipient, protocolFeeRecipient, "the protocol share is Bootr's"
        );
        assertEq(policy.protocolFeeConfiguration.protocolTaxShare, 10_000_000, "10% of the tax");
        assertEq(policy.protocolFeeConfiguration.minimumProtocolFeeRate, 500_000, "at least 0.5% of the trade");
        assertEq(policy.protocolFeeConfiguration.maximumProtocolFeeRate, 1_000_000, "at most 1% of the trade");
        assertEq(policy.minimumDividendHoldingRequirement, MIN_HOLDING);

        // both launchers read the hook and the fee escrow from the factory
        assertEq(address(agentLauncher.factory()), suite.factory);
        assertEq(agentLauncher.hook(), suite.hook);
        assertEq(agentLauncher.feeEscrow(), suite.feeEscrow);
        assertEq(address(coinLauncher.factory()), suite.factory);
        assertEq(coinLauncher.hook(), suite.hook);
        assertEq(coinLauncher.feeEscrow(), suite.feeEscrow);
        assertEq(agentLauncher.wrapperFactory(), WRAPPER_FACTORY);
        assertEq(coinLauncher.wrapperFactory(), WRAPPER_FACTORY);
        // the agent launcher's tax bounds sit inside the factory's policy
        (,,,,, uint24 lo, uint24 hi,) = agentLauncher.agentDefaults();
        assertLe(policy.taxFeeBounds.minimumBuyTaxRate, uint32(lo) * 100);
        assertGe(policy.taxFeeBounds.maximumBuyTaxRate, uint32(hi) * 100);

        // Inco as the launchers expect it
        assertEq(_wrapperFactory().commonVault(), PRIVACY_VAULT);
        assertEq(_wrapperFactory().getWrapper(USDC), CUSDC, "USDC has its wrapper");
        assertEq(IPrivacyWrapper(CUSDC).underlying(), USDC);
        // the vault is excluded from dividends by default
        address[] memory excluded = factory.defaultDividendExclusions();
        assertEq(excluded.length, 6);
        assertEq(excluded[5], PRIVACY_VAULT);
    }

    /// @dev Each deployed launcher stays under the 24,576-byte limit with at least 1 KB to spare.
    function test_codeSizes() public view {
        console2.log("BootrAgentCoinLauncher runtime bytes:", address(agentLauncher).code.length);
        console2.log("BootrCoinLauncher runtime bytes:     ", address(coinLauncher).code.length);
        assertLe(address(agentLauncher).code.length + 1024, MAX_CODE_SIZE, "BootrAgentCoinLauncher");
        assertLe(address(coinLauncher).code.length + 1024, MAX_CODE_SIZE, "BootrCoinLauncher");
    }

    // ------------------------------------------------------------------
    // Agent launcher: plain and private, ETH and USDC, dev buy, buy and sell, where the fees land
    // ------------------------------------------------------------------

    /// @dev ETH pair, plain, a dev buy, the creator's row and four extra rows, burn and dividends: the launch,
    ///      then a buy and a sell with each slot's share to the wei, the protocol share to Bootr's recipient,
    ///      and the claims.
    function test_agent_ethPlain_devBuy_buySell_feesLandInTheSlots() public {
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.buyTaxBps = 10_000;
        s.sellTaxBps = 30_000;
        s.burnBps = 1000;
        s.dividendBps = 1000;
        s.minDividendHolding = MIN_HOLDING;
        s.rewards = _rows(4);
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0.01 ether);
        uint256 before = creator.balance;
        (address token, address kernel, uint256 agentId) = _launchAgent(p, s, bytes32(uint256(1)));
        _assertAgentLaunch(token, kernel, agentId, p, s);
        assertEq(before - creator.balance, 0.01 ether, "exactly the dev buy was spent");
        assertGt(IERC20(token).balanceOf(creator), 0, "dev buy delivered to the creator");
        assertEq(agentLauncher.wrapperOf(token), address(0), "plain: no wrapper recorded");
        assertEq(_wrapperFactory().getWrapper(token), address(0), "plain: no wrapper created");

        bytes32 poolId = _poolId(agentLauncher, token);
        address tracker = factory.dividendOf(token);
        // the dev buy itself paid the tax: the escrow already holds the agent's share of it
        uint256 kernelOwed = escrow.owed(kernel, NATIVE);
        uint256 platformOwed = escrow.owed(platformRecipient, NATIVE);
        uint256 creatorOwed = escrow.owed(creator, NATIVE);
        uint256 protocolOwed = escrow.owed(protocolFeeRecipient, NATIVE);
        assertGt(kernelOwed, 0, "the dev buy's tax credited the agent");
        assertGt(protocolOwed, 0, "and Bootr's protocol share");
        _passAntiSnipe();

        Credits memory b = _buy(agentLauncher, token, 1 ether);
        _assertSplit(b, agentLauncher, s, "buy");
        assertEq(b.protocol, 1 ether * 5 / 1000, "1% buy: the 0.5% floor of the trade, to Bootr");
        assertGt(b.burn, 0, "buy: burn taken in the coin");
        assertGt(b.dividend, 0, "buy: dividends credited to the tracker");
        assertEq(b.antiSnipe, 0);
        assertEq(b.slotRecipients[0], kernel, "slot 0 pays the agent");
        assertEq(b.slotRecipients[1], platformRecipient, "slot 1 pays the platform");
        assertEq(b.slotRecipients[2], creator, "slot 2 pays the creator");
        // the agent gets at least its 5% of the quote part of the pool, the platform at most its 30%
        uint256 quotePool = b.slotsTotal + b.dividend;
        assertGe(b.slots[0], quotePool * 500 / 9000, "agent >= its 5%");
        assertLe(b.slots[1] * 9000, quotePool * 3000, "platform <= its 30%");

        Credits memory sl = _sell(agentLauncher, token, IERC20(token).balanceOf(trader) / 2);
        _assertSplit(sl, agentLauncher, s, "sell");
        assertGt(sl.quoteFee, 0, "sell: the quote tax comes out of the ETH output");
        (LaunchSuite.Rates memory sellRate,) = hook.effectiveFeeRates(poolId, false);
        assertEq(sellRate.quoteRate + sellRate.burnRate, 3_000_000 * 1e16, "sell tax 3%");
        assertEq(sellRate.protocolRate, 500_000 * 1e16, "3% sell: Bootr's 0.5% floor");

        // the escrow holds exactly both sides per slot, and the protocol share
        assertEq(escrow.owed(kernel, NATIVE) - kernelOwed, b.slots[0] + sl.slots[0], "agent");
        assertEq(escrow.owed(platformRecipient, NATIVE) - platformOwed, b.slots[1] + sl.slots[1], "platform");
        assertEq(escrow.owed(creator, NATIVE) - creatorOwed, b.slots[2] + sl.slots[2], "creator");
        assertEq(escrow.owed(protocolFeeRecipient, NATIVE) - protocolOwed, b.protocol + sl.protocol, "protocol");
        assertEq(escrow.owed(tracker, NATIVE) > 0, true, "dividends in the escrow for the tracker");

        // anyone triggers the payouts; each lands on its recipient
        assertGt(_claim(protocolFeeRecipient, NATIVE), 0, "the protocol share reached Bootr's recipient");
        assertGt(_claim(kernel, NATIVE), 0, "the agent's share landed on the kernel");
        assertGt(_claim(platformRecipient, NATIVE), 0, "the platform's share landed on its recipient");
        // the burn is finalised by anyone: the coin lands at 0x...dEaD
        assertGt(_claim(DEAD, token), 0, "the burn share landed at the dead address, in the coin");
        // the creator held through both trades and claims dividends in ETH
        _withdrawDividends(ILaunchDividend(tracker), creator);
    }

    /// @dev USDC pair with privacy: the launch creates the coin's wrapper on Inco's live wrapper factory and
    ///      records it; the dev buy goes ETH -> WETH -> USDC -> coin; fees land in USDC.
    function test_agent_usdcPrivate_devBuy_buySell_feesLandInTheSlots() public {
        BootrLaunchBase.TokenSettings memory s = _agentSettings(USDC);
        s.privacy = true;
        s.sellTaxBps = 25_000;
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0.01 ether);
        uint256 before = creator.balance;
        vm.recordLogs();
        (address token, address kernel, uint256 agentId) = _launchAgent(p, s, bytes32(uint256(2)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _assertAgentLaunch(token, kernel, agentId, p, s);
        assertEq(before - creator.balance, 0.01 ether, "funded in ETH");
        assertGt(IERC20(token).balanceOf(creator), 0, "dev buy delivered through WETH -> USDC -> coin");
        assertEq(IERC20(USDC).balanceOf(address(agentLauncher)), 0, "no USDC left behind");

        address wrapper = _assertPrivate(agentLauncher, token);
        _assertLaunchEvents(logs, address(agentLauncher), BootrAgentCoinLauncher.AgentLaunched.selector, token, wrapper);
        // privacy is for the holders: the agent's treasury keeps a plain balance and plain fuel
        assertEq(IERC20(USDC).balanceOf(kernel), FUEL);
        assertEq(IERC20(token).balanceOf(PRIVACY_VAULT), 0, "nothing was wrapped by the launch");

        _passAntiSnipe();
        Credits memory b = _buy(agentLauncher, token, 1000e6);
        _assertSplit(b, agentLauncher, s, "buy");
        assertEq(b.quoteFee, 1000e6 * uint256(TAX) / 1_000_000, "1.5% of the USDC input");
        assertEq(b.protocol, 5e6, "Bootr's 0.5%");
        Credits memory sl = _sell(agentLauncher, token, IERC20(token).balanceOf(trader) / 2);
        _assertSplit(sl, agentLauncher, s, "sell");

        assertEq(escrow.owed(kernel, NATIVE), 0, "nothing in ETH on a USDC pool");
        assertGe(escrow.owed(kernel, USDC), b.slots[0] + sl.slots[0]);
        uint256 claimed = _claim(kernel, USDC);
        assertEq(IERC20(USDC).balanceOf(kernel), FUEL + claimed, "claimed USDC is fuel");
        assertGt(_claim(protocolFeeRecipient, USDC), 0, "the protocol share reached Bootr's recipient");
    }

    function test_agent_ethPrivate_withoutDevBuy() public {
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.privacy = true;
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        (address token, address kernel, uint256 agentId) = _launchAgent(p, s, bytes32(uint256(3)));
        _assertAgentLaunch(token, kernel, agentId, p, s);
        _assertPrivate(agentLauncher, token);
        assertEq(IERC20(token).balanceOf(creator), 0);
        // the pool trades as any other
        _passAntiSnipe();
        Credits memory b = _buy(agentLauncher, token, 0.1 ether);
        _assertSplit(b, agentLauncher, s, "buy");
    }

    function test_agent_usdcPlain_withoutDevBuy() public {
        BootrLaunchBase.TokenSettings memory s = _agentSettings(USDC);
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        (address token, address kernel, uint256 agentId) = _launchAgent(p, s, bytes32(uint256(4)));
        _assertAgentLaunch(token, kernel, agentId, p, s);
        assertEq(agentLauncher.wrapperOf(token), address(0));
    }

    /// @dev Agent coins pair with the allow-list only: cbBTC and a stock token are pairs of the factory, and of
    ///      the plain launcher, but not of the agent launcher.
    function test_agent_pairsOutsideTheAllowListAreRefused() public {
        address[2] memory quotes = [CBBTC, AAPL];
        for (uint256 i; i < quotes.length; ++i) {
            (bool registered,,) = factory.quoteConfig(quotes[i]);
            assertTrue(registered, "a pair of the factory");
            BootrLaunchBase.TokenSettings memory s = _agentSettings(quotes[i]);
            BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
            vm.prank(creator);
            vm.expectRevert(abi.encodeWithSelector(BootrAgentCoinLauncher.QuoteNotAllowed.selector, quotes[i]));
            agentLauncher.launch(p, s);
        }
    }

    /// @dev The dev buy's minimum output is the creator's, on the one-hop (ETH) and the two-hop (USDC) route.
    function test_agent_devBuyMinimumOutputIsEnforced() public {
        address[2] memory quotes = [NATIVE, USDC];
        for (uint256 i; i < quotes.length; ++i) {
            BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0.01 ether);
            BootrLaunchBase.TokenSettings memory s = _agentSettings(quotes[i]);
            p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(40 + i)));

            s.minDevBuyOut = 0;
            vm.prank(creator);
            vm.expectRevert(BootrLaunchBase.MinDevBuyOutRequired.selector);
            agentLauncher.launch{value: 0.01 ether}(p, s);

            // what the route delivers right now
            s.minDevBuyOut = 1;
            uint256 snap = vm.snapshotState();
            vm.prank(creator);
            (address token,,,) = agentLauncher.launch{value: 0.01 ether}(p, s);
            uint256 delivered = IERC20(token).balanceOf(creator);
            assertGt(delivered, 0);
            vm.revertToState(snap);

            uint256 before = creator.balance;
            s.minDevBuyOut = delivered + 1;
            vm.prank(creator);
            vm.expectRevert();
            agentLauncher.launch{value: 0.01 ether}(p, s);
            assertEq(creator.balance, before, "a launch under the minimum spends nothing");
            assertEq(token.code.length, 0, "and creates no coin");

            s.minDevBuyOut = delivered;
            vm.prank(creator);
            (address again,,,) = agentLauncher.launch{value: 0.01 ether}(p, s);
            assertEq(again, token);
            assertEq(IERC20(token).balanceOf(creator), delivered, "exactly the minimum is enough");
        }
    }

    /// @dev The factory's stale-config guard is the creator's: a launch pinned to any version but the live one
    ///      reverts `StaleConfig(expected, actual)`, on both launchers.
    function test_staleConfigVersionReverts() public {
        uint64 live = factory.configVersion();
        uint64[3] memory stale = [uint64(0), live - 1, live + 1];
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(50)));
        BootrCoinLauncher.CoinParams memory cp = _coinParams(0, 0);
        BootrLaunchBase.TokenSettings memory cs = _coinSettings(NATIVE);
        cp.salt = _mineCoinSalt(creator, cp, cs, bytes32(uint256(51)));
        for (uint256 i; i < stale.length; ++i) {
            s.expectedConfigVersion = stale[i];
            vm.prank(creator);
            vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.StaleConfig.selector, stale[i], live));
            agentLauncher.launch(p, s);
            cs.expectedConfigVersion = stale[i];
            vm.prank(creator);
            vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.StaleConfig.selector, stale[i], live));
            coinLauncher.launch(cp, cs);
            // the pin is not part of the token's init code: the mined salts stay valid
            assertEq(uint160(agentLauncher.predictToken(creator, p, s)) & 0xffff, 0xbbbb);
            assertEq(uint160(coinLauncher.predictToken(creator, cp, cs)) & 0xffff, 0xbbbb);
        }
        assertEq(agentLauncher.predictKernel(creator, p.salt).code.length, 0, "nothing was created");
    }

    /// @dev Token addresses end in 0xbbbb: the views predict the launch, a salt mined for another suffix (the
    ///      source suite's 0xcccc included) is refused by the factory, and a launch cannot be replayed.
    function test_agent_predictsKernelAndTokenAndRejectsOtherSuffixesAndReplay() public {
        BootrLaunchBase.TokenSettings memory s = _agentSettings(USDC);
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);

        // a salt whose address ends in 0xcccc
        p.salt =
            _mine(address(agentLauncher), creator, agentLauncher.tokenInitCodeHash(p, s), bytes32(uint256(5)), 0xcccc);
        address rejected = agentLauncher.predictToken(creator, p, s);
        assertEq(uint160(rejected) & 0xffff, 0xcccc);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.InvalidTokenAddressSuffix.selector, rejected));
        agentLauncher.launch(p, s);
        // an unmined salt
        p.salt = bytes32(uint256(1));
        address unmined = agentLauncher.predictToken(creator, p, s);
        if (uint160(unmined) & 0xffff != 0xbbbb) {
            vm.prank(creator);
            vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.InvalidTokenAddressSuffix.selector, unmined));
            agentLauncher.launch(p, s);
        }

        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(5)));
        address predictedKernel = agentLauncher.predictKernel(creator, p.salt);
        address predictedToken = agentLauncher.predictToken(creator, p, s);
        assertEq(uint160(predictedToken) & 0xffff, 0xbbbb, "mined salt ends in bbbb");
        assertEq(
            predictedToken,
            address(
                uint160(
                    uint256(
                        keccak256(
                            abi.encodePacked(
                                bytes1(0xff),
                                suite.tokenDeployer,
                                agentLauncher.scopedSalt(creator, p.salt),
                                agentLauncher.tokenInitCodeHash(p, s)
                            )
                        )
                    )
                )
            ),
            "predictToken is CREATE2 from the token deployer over scopedSalt and tokenInitCodeHash"
        );
        assertFalse(factory.isLaunchSaltUsed(agentLauncher.scopedSalt(creator, p.salt)));
        vm.prank(creator);
        (address token, address kernel,,) = agentLauncher.launch(p, s);
        assertEq(kernel, predictedKernel, "predictKernel");
        assertEq(token, predictedToken, "predictToken");
        assertTrue(factory.isLaunchSaltUsed(agentLauncher.scopedSalt(creator, p.salt)), "the factory's scoped salt");
        vm.prank(creator);
        vm.expectRevert();
        agentLauncher.launch(p, s);
        assertTrue(agentLauncher.predictToken(stranger, p, s) != predictedToken);
        // the settings that change the init code change the address; the tax, the rows and privacy do not
        s.metadataEditable = false;
        assertTrue(agentLauncher.predictToken(creator, p, s) != predictedToken, "metadataEditable is in the init code");
        s = _agentSettings(USDC);
        s.contractURI = "https://bootr.fun/tokens/other.json";
        assertTrue(agentLauncher.predictToken(creator, p, s) != predictedToken, "the contract URI is in the init code");
        s = _agentSettings(USDC);
        s.buyTaxBps = 20_000;
        s.rewards = _rows(4);
        s.privacy = true;
        assertEq(agentLauncher.predictToken(creator, p, s), predictedToken, "the tax, the rows and privacy are not");
    }

    function test_agent_launchFeePaidAndExcessRefunded() public {
        agentLauncher.setLaunchFee(0.0005 ether);
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.privacy = true;
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0.01 ether);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(9)));
        uint256 before = creator.balance;
        vm.prank(creator);
        (address token,,,) = agentLauncher.launch{value: 0.5 ether}(p, s);
        assertEq(before - creator.balance, 0.0105 ether, "dev buy + fee spent, excess refunded");
        assertEq(platformRecipient.balance, 0.0005 ether, "fee paid to the platform");
        _assertNothingOnLauncher(address(agentLauncher), token, USDC);

        p = _agentParams(0.01 ether);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(10)));
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.InsufficientValue.selector);
        agentLauncher.launch{value: 0.01 ether}(p, s);
        // the fee above the creator's bound
        agentLauncher.setLaunchFee(0.05 ether);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LaunchFeeAboveMax.selector, 0.05 ether, 0.0005 ether));
        agentLauncher.launch{value: 1 ether}(p, s);
        // the shares moved under the signed launch
        agentLauncher.setLaunchFee(0.0005 ether);
        BootrAgentCoinLauncher.AgentDefaults memory d = _agentDefaults();
        d.platformShareBps = 4500;
        agentLauncher.setAgentDefaults(d);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 500, 4500));
        agentLauncher.launch{value: 1 ether}(p, s);
    }

    function test_agent_lockedSlotsAndRowAdmins() public {
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.rewards = _rows(4);
        (address token,,) = _launchAgent(_agentParams(0), s, bytes32(uint256(11)));
        bytes32 poolId = _poolId(agentLauncher, token);
        address[3] memory callers = [address(this), creator, s.rewards[1].admin];
        for (uint256 i; i < callers.length; ++i) {
            vm.startPrank(callers[i]);
            for (uint256 slot; slot < 2; ++slot) {
                vm.expectRevert(ILaunchHook.NotSlotAdmin.selector);
                hook.updateFeeSlotRecipient(poolId, slot, stranger);
                vm.expectRevert(ILaunchHook.NotSlotAdmin.selector);
                hook.updateFeeSlotAdmin(poolId, slot, stranger);
            }
            vm.expectRevert(ILaunchFactory.NotCurrentCreator.selector);
            factory.setCreatorFeeRecipient(token, stranger);
            vm.expectRevert(ILaunchFactory.NotCurrentCreator.selector);
            factory.proposeCreatorRightsTransfer(token, stranger);
            vm.stopPrank();
        }
        // the launcher (slot admin and creator-rights holder) exposes no pass-through
        (bool ok,) =
            address(agentLauncher).call(abi.encodeCall(ILaunchHook.updateFeeSlotRecipient, (poolId, 0, stranger)));
        assertFalse(ok);
        (ok,) = address(agentLauncher).call(abi.encodeCall(ILaunchFactory.updateTokenName, (token, "x")));
        assertFalse(ok);
        (ok,) = address(agentLauncher).call(abi.encodeCall(ILaunchFactory.setCreatorFeeRecipient, (token, stranger)));
        assertFalse(ok);

        // each creator row's admin manages that row, and only that row
        address rowAdmin = s.rewards[3].admin;
        vm.prank(rowAdmin);
        hook.updateFeeSlotRecipient(poolId, 5, stranger);
        vm.prank(rowAdmin);
        vm.expectRevert(ILaunchHook.NotSlotAdmin.selector);
        hook.updateFeeSlotRecipient(poolId, 4, stranger);
        LaunchSuite.FeeSlot[] memory slots = hook.poolFeeSlots(poolId);
        assertEq(slots[5].recipient, stranger);
        assertEq(slots[0].admin, address(agentLauncher));
        assertEq(slots[1].admin, address(agentLauncher));
        LaunchSuite.CreatorRights memory rights = factory.creatorRights(token);
        assertEq(rights.currentCreator, address(agentLauncher), "creator rights belong to the launcher");
        assertEq(rights.originalCreator, address(agentLauncher));
        assertEq(rights.creatorFeeRecipient, creator);
    }

    function test_agent_gateForwardsOnlyForAllowlistedLaunchers() public {
        assertEq(guardian.launcher(), address(gate));
        assertTrue(gate.launchers(address(agentLauncher)));
        (, address kernel,) = _launchAgent(_agentParams(0), _agentSettings(NATIVE), bytes32(uint256(12)));
        assertTrue(guardian.isRegistered(kernel), "registered through the gate");
        gate.removeLauncher(address(agentLauncher));
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(13)));
        vm.prank(creator);
        vm.expectRevert(BootrLaunchGate.NotLauncher.selector);
        agentLauncher.launch(p, s);
        gate.addLauncher(address(agentLauncher));
        vm.prank(creator);
        agentLauncher.launch(p, s);
    }

    function test_pausedLaunchersReject() public {
        agentLauncher.pause();
        coinLauncher.pause();
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        vm.prank(creator);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        agentLauncher.launch(p, s);
        BootrLaunchBase.TokenSettings memory cs = _coinSettings(NATIVE);
        BootrCoinLauncher.CoinParams memory cp = _coinParams(0, 0);
        vm.prank(creator);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        coinLauncher.launch(cp, cs);
        agentLauncher.unpause();
        coinLauncher.unpause();
        _launchAgent(_agentParams(0), _agentSettings(NATIVE), bytes32(uint256(14)));
        _launchCoin(_coinParams(0, 0), _coinSettings(NATIVE), bytes32(uint256(15)));
    }

    // ------------------------------------------------------------------
    // Metadata on the real coin: the creator edits image and metadata, nobody else; the lock
    // ------------------------------------------------------------------

    function test_creatorEditsImageAndMetadataOnBothLaunchers() public {
        (address agentCoin,,) = _launchAgent(_agentParams(0), _agentSettings(NATIVE), bytes32(uint256(16)));
        address plainCoin = _launchCoin(_coinParams(0, 0), _coinSettings(NATIVE), bytes32(uint256(17)));
        BootrLaunchBase[2] memory launchers = [BootrLaunchBase(agentLauncher), BootrLaunchBase(coinLauncher)];
        address[2] memory coins = [agentCoin, plainCoin];
        for (uint256 i; i < 2; ++i) {
            BootrLaunchBase launcher = launchers[i];
            address token = coins[i];
            assertEq(ILaunchToken(token).metadataAuthority(), suite.factory, "editable: the factory is the authority");
            assertTrue(factory.creatorRights(token).metadataEditable);

            address[3] memory others = [stranger, address(this), platformRecipient];
            for (uint256 j; j < others.length; ++j) {
                vm.startPrank(others[j]);
                vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
                launcher.updateImage(token, "x");
                vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
                launcher.updateMetadata(token, "x");
                vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
                launcher.lockMetadata(token);
                vm.stopPrank();
            }
            // nobody but the launcher holds the factory's rights: direct calls refuse everyone, the creator too
            vm.startPrank(creator);
            vm.expectRevert(ILaunchFactory.NotCurrentCreator.selector);
            factory.updateTokenExtraMetadata(token, "image", "x");
            vm.expectRevert(ILaunchFactory.NotCurrentCreator.selector);
            factory.updateTokenName(token, "x");
            vm.expectRevert(ILaunchFactory.NotCurrentCreator.selector);
            factory.updateTokenSymbol(token, "x");
            vm.expectRevert(ILaunchFactory.NotCurrentCreator.selector);
            factory.updateTokenContractURI(token, "x");

            launcher.updateImage(token, "ipfs://bafy-new-image");
            string memory json =
                '{"description":"edited","socialMediaUrls":[{"platform":"x","url":"https://x.com/a"}],"auditUrls":[]}';
            launcher.updateMetadata(token, json);
            assertEq(ILaunchToken(token).extraMetadata("image"), "ipfs://bafy-new-image");
            assertEq(ILaunchToken(token).extraMetadata("metadata"), json);
            // name, symbol and contract URI stay as launched
            assertEq(ILaunchToken(token).contractURI(), CONTRACT_URI);
            assertEq(IERC20Metadata(token).symbol(), i == 0 ? "BAC" : "BPC");

            launcher.lockMetadata(token);
            vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
            launcher.updateImage(token, "ipfs://after-lock");
            vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
            launcher.updateMetadata(token, "{}");
            vm.stopPrank();
            assertEq(ILaunchToken(token).extraMetadata("image"), "ipfs://bafy-new-image");
        }
    }

    function test_notEditableLaunchIsFrozen() public {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(NATIVE);
        s.metadataEditable = false;
        address token = _launchCoin(_coinParams(0, 0), s, bytes32(uint256(18)));
        assertEq(ILaunchToken(token).metadataAuthority(), address(0), "no metadata authority at all");
        assertFalse(factory.creatorRights(token).metadataEditable);
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.MetadataNotEditable.selector);
        coinLauncher.updateImage(token, "x");
    }

    // ------------------------------------------------------------------
    // Plain launcher: plain and private, ETH, USDC and cbBTC, dev buys in ETH and in the paired asset
    // ------------------------------------------------------------------

    /// @dev ETH pair, plain, a dev buy, six creator rows: the platform's locked slot first, then the rows; a buy
    ///      and a sell with each slot's share to the wei; the protocol share to Bootr's recipient.
    function test_coin_ethPlain_devBuy_buySell_feesLandInTheSlots() public {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(NATIVE);
        s.sellTaxBps = 30_000;
        s.burnBps = 500;
        s.rewards = _rows(5);
        BootrCoinLauncher.CoinParams memory p = _coinParams(0.01 ether, 0);
        uint256 before = creator.balance;
        vm.recordLogs();
        address token = _launchCoin(p, s, bytes32(uint256(20)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _assertCoinLaunch(token, p, s);
        _assertLaunchEvents(logs, address(coinLauncher), BootrCoinLauncher.CoinLaunched.selector, token, address(0));
        assertEq(before - creator.balance, 0.01 ether, "exactly the dev buy was spent");
        assertGt(IERC20(token).balanceOf(creator), 0, "dev buy delivered to the creator");
        assertEq(coinLauncher.wrapperOf(token), address(0), "plain: no wrapper recorded");
        assertEq(_wrapperFactory().getWrapper(token), address(0), "plain: no wrapper created");

        bytes32 poolId = _poolId(coinLauncher, token);
        LaunchSuite.FeeSlot[] memory slots = hook.poolFeeSlots(poolId);
        assertEq(slots.length, 7, "the platform's slot and six rows");
        uint256 platformOwed = escrow.owed(platformRecipient, NATIVE);
        uint256 creatorOwed = escrow.owed(creator, NATIVE);
        uint256 protocolOwed = escrow.owed(protocolFeeRecipient, NATIVE);
        assertGt(platformOwed, 0, "the dev buy's tax credited the platform");
        _passAntiSnipe();

        Credits memory b = _buy(coinLauncher, token, 1 ether);
        _assertSplit(b, coinLauncher, s, "buy");
        // 1.5% of the buy: 0.5% to the protocol, and of the 1% left the 5% burn share is taken in the coin
        assertApproxEqAbs(b.quoteFee, 1 ether * 145 / 10_000, 2, "buy: the quote side of the tax");
        assertGt(b.burn, 0, "buy: the burn share, in the coin");
        assertEq(b.protocol, 1 ether * 5 / 1000, "1.5% buy: Bootr's 0.5% floor");
        assertEq(b.slotRecipients[0], platformRecipient, "slot 0 pays the platform");
        assertEq(b.slotRecipients[1], creator, "slot 1 pays the creator");
        // the platform gets at most its 20% of the pool left after the protocol share and the burn
        assertLe(b.slots[0] * 9500, b.slotsTotal * 2000, "platform <= its 20%");
        assertGt(
            (b.slots[0] + b.slotsTotal / 10_000 + 1) * 9500, b.slotsTotal * 2000, "and within one weight unit of it"
        );

        Credits memory sl = _sell(coinLauncher, token, IERC20(token).balanceOf(trader) / 2);
        _assertSplit(sl, coinLauncher, s, "sell");
        assertEq(escrow.owed(platformRecipient, NATIVE) - platformOwed, b.slots[0] + sl.slots[0], "platform");
        assertEq(escrow.owed(creator, NATIVE) - creatorOwed, b.slots[1] + sl.slots[1], "creator");
        assertEq(escrow.owed(protocolFeeRecipient, NATIVE) - protocolOwed, b.protocol + sl.protocol, "protocol");

        assertGt(_claim(protocolFeeRecipient, NATIVE), 0, "the protocol share reached Bootr's recipient");
        assertGt(_claim(platformRecipient, NATIVE), 0, "the platform's share landed on its recipient");
        assertGt(_claim(creator, NATIVE), 0, "the creator's share landed on the creator");

        // the platform's slot is locked; a row is its admin's
        vm.prank(address(this));
        vm.expectRevert(ILaunchHook.NotSlotAdmin.selector);
        hook.updateFeeSlotRecipient(poolId, 0, stranger);
        vm.prank(creator);
        vm.expectRevert(ILaunchHook.NotSlotAdmin.selector);
        hook.updateFeeSlotAdmin(poolId, 0, creator);
        vm.prank(creator);
        hook.updateFeeSlotRecipient(poolId, 1, stranger);
        assertEq(hook.poolFeeSlots(poolId)[1].recipient, stranger);
        assertEq(hook.poolFeeSlots(poolId)[0].admin, address(coinLauncher));
        assertEq(factory.creatorRights(token).currentCreator, address(coinLauncher));
    }

    /// @dev USDC pair with privacy and a dev buy funded in USDC itself: pulled from the creator, one hop through
    ///      the launch pool by the real launch-buy adapter, the coins forwarded whole.
    function test_coin_usdcPrivate_devBuyInUsdc_buySell() public {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(USDC);
        s.privacy = true;
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 50e6);
        uint256 ethBefore = creator.balance;
        uint256 usdcBefore = IERC20(USDC).balanceOf(creator);
        vm.recordLogs();
        address token = _launchCoin(p, s, bytes32(uint256(21)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _assertCoinLaunch(token, p, s);
        address wrapper = _assertPrivate(coinLauncher, token);
        _assertLaunchEvents(logs, address(coinLauncher), BootrCoinLauncher.CoinLaunched.selector, token, wrapper);
        assertEq(creator.balance, ethBefore, "no ETH was spent");
        assertEq(usdcBefore - IERC20(USDC).balanceOf(creator), 50e6, "exactly the dev buy was pulled, in USDC");
        _assertDevBuy(logs, token, address(coinLauncher), USDC, 50e6);
        _assertNothingOnLauncher(address(coinLauncher), token, USDC);
        assertEq(IERC20(USDC).allowance(address(coinLauncher), suite.launchBuyAdapter), 0, "no allowance left");
        assertEq(IERC20(USDC).allowance(creator, address(coinLauncher)), 0, "the creator's approval was used up");

        _passAntiSnipe();
        Credits memory b = _buy(coinLauncher, token, 1000e6);
        _assertSplit(b, coinLauncher, s, "buy");
        assertEq(b.quoteFee, 1000e6 * uint256(TAX) / 1_000_000, "1.5% of the USDC input");
        assertEq(b.protocol, 5e6, "Bootr's 0.5%");
        Credits memory sl = _sell(coinLauncher, token, IERC20(token).balanceOf(trader) / 2);
        _assertSplit(sl, coinLauncher, s, "sell");
        assertGe(escrow.owed(platformRecipient, USDC), b.slots[0] + sl.slots[0]);
        assertGt(_claim(platformRecipient, USDC), 0, "the platform is paid in USDC");
    }

    /// @dev USDC pair, the dev buy funded in ETH through the owner's Uniswap v3 route (two hops).
    function test_coin_usdcPlain_devBuyInEth() public {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(USDC);
        BootrCoinLauncher.CoinParams memory p = _coinParams(0.01 ether, 0);
        uint256 ethBefore = creator.balance;
        uint256 usdcBefore = IERC20(USDC).balanceOf(creator);
        vm.recordLogs();
        address token = _launchCoin(p, s, bytes32(uint256(22)));
        _assertDevBuy(vm.getRecordedLogs(), token, address(coinLauncher), NATIVE, 0.01 ether);
        _assertCoinLaunch(token, p, s);
        assertEq(ethBefore - creator.balance, 0.01 ether, "funded in ETH");
        assertEq(IERC20(USDC).balanceOf(creator), usdcBefore, "the creator's USDC is untouched");
        _assertNothingOnLauncher(address(coinLauncher), token, USDC);
    }

    /// @dev cbBTC is a pair of the factory and so of the plain launcher, with no allow-list entry and no route:
    ///      the dev buy is funded in cbBTC itself. Launch private, buy and sell.
    function test_coin_cbbtcPrivate_devBuyInCbbtc_buySell() public {
        assertFalse(coinLauncher.blockedQuote(CBBTC));
        (address routePool,) = coinLauncher.devBuyRoute(CBBTC);
        assertEq(routePool, address(0), "no ETH route for cbBTC");
        deal(CBBTC, creator, 1e8);
        BootrLaunchBase.TokenSettings memory s = _coinSettings(CBBTC);
        s.privacy = true;
        s.buyTaxBps = 50_000;
        s.sellTaxBps = 50_000;

        // an ETH-funded dev buy has no route into cbBTC
        BootrCoinLauncher.CoinParams memory p = _coinParams(0.01 ether, 0);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.DevBuyRouteMissing.selector, CBBTC));
        coinLauncher.launch{value: 0.01 ether}(p, s);

        p = _coinParams(0, 100_000); // 0.001 cbBTC
        vm.recordLogs();
        address token = _launchCoin(p, s, bytes32(uint256(23)));
        _assertDevBuy(vm.getRecordedLogs(), token, address(coinLauncher), CBBTC, 100_000);
        _assertCoinLaunch(token, p, s);
        _assertPrivate(coinLauncher, token);
        assertEq(IERC20(CBBTC).balanceOf(creator), 1e8 - 100_000, "exactly the dev buy was pulled, in cbBTC");
        assertGt(IERC20(token).balanceOf(creator), 0);
        _assertNothingOnLauncher(address(coinLauncher), token, CBBTC);

        _passAntiSnipe();
        Credits memory b = _buy(coinLauncher, token, 100_000);
        _assertSplit(b, coinLauncher, s, "buy");
        assertEq(b.quoteFee, 5000, "5% of the cbBTC input");
        assertEq(b.protocol, 500, "a tenth of the tax: 0.5% of the trade");
        Credits memory sl = _sell(coinLauncher, token, IERC20(token).balanceOf(trader) / 2);
        _assertSplit(sl, coinLauncher, s, "sell");
        assertGt(_claim(protocolFeeRecipient, CBBTC), 0, "Bootr's protocol share, in cbBTC");
    }

    /// @dev A coin paired with a stock token, plain and with privacy. The launch never calls the paired token,
    ///      so it runs on any fork. The private version is the coin's: the stock token gets no wrapper.
    ///      Trading a stock pair moves the stock token, a Base-native token that stock `forge` cannot execute and
    ///      `base-forge` can (see `LaunchSuiteFixture`): the second half of this test, a dev buy funded in the
    ///      stock token, a buy, a sell and the payouts in the stock token, runs only where the EVM runs it.
    function test_coin_stockPair_launchesPlainAndPrivate_andTheStockTokenGetsNoWrapper() public {
        bytes memory code = AAPL.code;
        assertTrue(code.length == 1 && code[0] == 0xef, "AAPLc is a Base-native token");
        (bool registered, uint8 decimals,) = factory.quoteConfig(AAPL);
        assertTrue(registered, "AAPLc is a pair of the factory");
        assertEq(decimals, 8);
        assertEq(_wrapperFactory().getWrapper(AAPL), address(0), "no wrapper of the stock token before");

        BootrLaunchBase.TokenSettings memory s = _coinSettings(AAPL);
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 0);
        address plain = _launchCoin(p, s, bytes32(uint256(24)));
        _assertCoinLaunch(plain, p, s);
        assertEq(coinLauncher.wrapperOf(plain), address(0));

        s.privacy = true;
        p = _coinParams(0, 0);
        address withPrivacy = _launchCoin(p, s, bytes32(uint256(25)));
        _assertCoinLaunch(withPrivacy, p, s);
        address wrapper = _assertPrivate(coinLauncher, withPrivacy);
        assertEq(IPrivacyWrapper(wrapper).underlying(), withPrivacy, "the wrapper is the coin's");
        assertEq(_wrapperFactory().getWrapper(AAPL), address(0), "the stock token still has no wrapper");
        // and nobody can ask the launcher for one: the stock token is not a coin of this launcher
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        coinLauncher.enablePrivacy(AAPL);

        ILaunchHook.PoolConfig memory cfg = _poolConfig(_poolId(coinLauncher, withPrivacy));
        assertTrue(cfg.initialized && cfg.token == withPrivacy && cfg.quoteToken == AAPL, "pool against AAPLc");

        if (!_runsNativeTokens()) {
            console2.log("stock pair: this EVM cannot run Base-native tokens, so the pair was launched but not traded");
            console2.log("            (run this test with base-forge for the dev buy, the buy and the sell)");
            return;
        }
        _stockPairDevBuyBuySell();
    }

    /// @dev The stock pair end to end, where the EVM runs Base-native tokens: a private coin with a dev buy
    ///      funded in the stock token itself, then a buy and a sell, with every share and payout in the stock
    ///      token.
    function _stockPairDevBuyBuySell() internal {
        _giveStock(creator, 1e8); // one AAPLc
        BootrLaunchBase.TokenSettings memory s = _coinSettings(AAPL);
        s.privacy = true;
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 0.1e8);
        vm.recordLogs();
        address token = _launchCoin(p, s, bytes32(uint256(19)));
        _assertDevBuy(vm.getRecordedLogs(), token, address(coinLauncher), AAPL, 0.1e8);
        _assertCoinLaunch(token, p, s);
        _assertPrivate(coinLauncher, token);
        assertEq(IERC20(AAPL).balanceOf(creator), 0.9e8, "exactly the dev buy was pulled, in the stock token");
        assertGt(IERC20(token).balanceOf(creator), 0, "the dev buy delivered coins");
        _assertNothingOnLauncher(address(coinLauncher), token, AAPL);
        assertEq(IERC20(AAPL).allowance(address(coinLauncher), suite.launchBuyAdapter), 0, "no allowance left");

        _passAntiSnipe();
        _giveStock(trader, 0.5e8);
        Credits memory b = _swapAs(trader, coinLauncher, token, AAPL, 0.5e8);
        _assertSplit(b, coinLauncher, s, "buy");
        assertEq(b.quoteFee, 0.5e8 * uint256(TAX) / 1_000_000, "1.5% of the stock-token input");
        assertEq(b.protocol, 0.5e8 * 5 / 1000, "Bootr's 0.5%");
        assertGt(IERC20(token).balanceOf(trader), 0, "the buy returned coins");
        uint256 stockBefore = IERC20(AAPL).balanceOf(trader);
        Credits memory sl = _sell(coinLauncher, token, IERC20(token).balanceOf(trader) / 2);
        _assertSplit(sl, coinLauncher, s, "sell");
        assertGt(IERC20(AAPL).balanceOf(trader), stockBefore, "the sell paid out in the stock token");
        assertGt(_claim(protocolFeeRecipient, AAPL), 0, "Bootr's protocol share, in the stock token");
        assertGt(_claim(platformRecipient, AAPL), 0, "the platform's share, in the stock token");
        assertGt(_claim(creator, AAPL), 0, "the creator's share, in the stock token");
        console2.log("stock pair: dev buy in AAPLc, buy, sell and payouts ran on this EVM");
    }

    /// @dev The plain launcher's paired assets are the factory's: an unregistered token is refused, the owner's
    ///      block list takes single assets off, and a pair the factory drops is gone here too.
    function test_coin_pairsFollowTheFactoryAndTheBlockList() public {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(WETH);
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 0);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrCoinLauncher.QuoteNotRegistered.selector, WETH));
        coinLauncher.launch(p, s);

        coinLauncher.setQuoteBlocked(CBBTC, true);
        s = _coinSettings(CBBTC);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrCoinLauncher.QuoteBlocked.selector, CBBTC));
        coinLauncher.launch(p, s);
        coinLauncher.setQuoteBlocked(CBBTC, false);
        _launchCoin(_coinParams(0, 0), _coinSettings(CBBTC), bytes32(uint256(26)));

        vm.prank(factoryOwner);
        ILaunchFactoryOwner(suite.factory).unregisterQuote(CBBTC);
        s = _coinSettings(CBBTC);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrCoinLauncher.QuoteNotRegistered.selector, CBBTC));
        coinLauncher.launch(p, s);
    }

    function test_coin_devBuyInThePairedAssetHoldsTheCreatorsMinimum() public {
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 50e6);
        BootrLaunchBase.TokenSettings memory s = _coinSettings(USDC);
        p.salt = _mineCoinSalt(creator, p, s, bytes32(uint256(27)));
        vm.prank(creator);
        IERC20(USDC).approve(address(coinLauncher), type(uint256).max);

        uint256 snap = vm.snapshotState();
        vm.prank(creator);
        address token = coinLauncher.launch(p, s);
        uint256 delivered = IERC20(token).balanceOf(creator);
        assertGt(delivered, 0);
        vm.revertToState(snap);

        uint256 usdcBefore = IERC20(USDC).balanceOf(creator);
        s.minDevBuyOut = delivered + 1;
        vm.prank(creator);
        vm.expectRevert();
        coinLauncher.launch(p, s);
        assertEq(IERC20(USDC).balanceOf(creator), usdcBefore, "a launch under the minimum pulls nothing");
        assertEq(token.code.length, 0, "and creates no coin");

        s.minDevBuyOut = delivered;
        vm.prank(creator);
        assertEq(coinLauncher.launch(p, s), token);
        assertEq(IERC20(token).balanceOf(creator), delivered, "exactly the minimum is enough");
    }

    function test_coin_launchFeePaidAndExcessRefunded_andThePinsHold() public {
        coinLauncher.setLaunchFee(0.0005 ether);
        BootrLaunchBase.TokenSettings memory s = _coinSettings(NATIVE);
        BootrCoinLauncher.CoinParams memory p = _coinParams(0.01 ether, 0);
        p.salt = _mineCoinSalt(creator, p, s, bytes32(uint256(28)));
        uint256 before = creator.balance;
        vm.prank(creator);
        address token = coinLauncher.launch{value: 0.5 ether}(p, s);
        assertEq(before - creator.balance, 0.0105 ether, "dev buy + fee spent, excess refunded");
        assertEq(platformRecipient.balance, 0.0005 ether, "fee paid to the platform");
        _assertNothingOnLauncher(address(coinLauncher), token, USDC);

        p = _coinParams(0.01 ether, 0);
        p.salt = _mineCoinSalt(creator, p, s, bytes32(uint256(29)));
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.InsufficientValue.selector);
        coinLauncher.launch{value: 0.01 ether}(p, s);

        // the owner moves the platform share under the signed launch
        BootrCoinLauncher.CoinDefaults memory d = _coinDefaults();
        d.platformShareBps = 4000;
        coinLauncher.setCoinDefaults(d);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LockedSharesChanged.selector, 0, 4000));
        coinLauncher.launch{value: 1 ether}(p, s);
        coinLauncher.setCoinDefaults(_coinDefaults());
        coinLauncher.setLaunchFee(0.001 ether);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.LaunchFeeAboveMax.selector, 0.001 ether, 0.0005 ether));
        coinLauncher.launch{value: 1 ether}(p, s);
        // new shares apply to later coins only
        d.platformShareBps = 4000;
        coinLauncher.setCoinDefaults(d);
        s = _coinSettings(NATIVE);
        address later = _launchCoin(_coinParams(0, 0), s, bytes32(uint256(30)));
        assertEq(
            hook.poolFeeSlots(_poolId(coinLauncher, token))[0].weightBps, 2000, "launched coins keep their weights"
        );
        assertEq(hook.poolFeeSlots(_poolId(coinLauncher, later))[0].weightBps, 4000);
    }

    function test_coin_predictsTheTokenAndRejectsOtherSuffixesAndReplay() public {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(NATIVE);
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 0);
        p.salt =
            _mine(address(coinLauncher), creator, coinLauncher.tokenInitCodeHash(p, s), bytes32(uint256(6)), 0xcccc);
        address rejected = coinLauncher.predictToken(creator, p, s);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.InvalidTokenAddressSuffix.selector, rejected));
        coinLauncher.launch(p, s);

        p.salt = _mineCoinSalt(creator, p, s, bytes32(uint256(6)));
        address predicted = coinLauncher.predictToken(creator, p, s);
        assertEq(uint160(predicted) & 0xffff, 0xbbbb);
        // the same parameters from another wallet give another address, which is not mined
        vm.prank(stranger);
        vm.expectPartialRevert(ILaunchFactory.InvalidTokenAddressSuffix.selector);
        coinLauncher.launch(p, s);
        vm.prank(creator);
        assertEq(coinLauncher.launch(p, s), predicted, "predictToken");
        assertEq(coinLauncher.coinCreator(predicted), creator);
        vm.prank(creator);
        vm.expectRevert();
        coinLauncher.launch(p, s);
        // a salt is scoped to the launcher: the agent launcher's coin for the same wallet and salt is another
        assertTrue(agentLauncher.scopedSalt(creator, p.salt) != coinLauncher.scopedSalt(creator, p.salt));
    }

    /// @dev Each coin keeps the tick spacing of its own launch: after the factory changes its spacing the first
    ///      coin's `poolKeyFor` still hashes to its pool and still trades.
    function test_poolKeySurvivesATickSpacingChange() public {
        address first = _launchCoin(_coinParams(0, 0), _coinSettings(NATIVE), bytes32(uint256(31)));
        bytes32 firstPool = factory.creatorRights(first).poolId;
        assertEq(_poolId(coinLauncher, first), firstPool);
        vm.prank(factoryOwner);
        ILaunchFactoryOwner(suite.factory).setTickSpacing(100);
        assertEq(coinLauncher.tickSpacingOf(first), 200, "stored at launch");
        assertEq(_poolId(coinLauncher, first), firstPool, "the first coin's key is still its pool's");
        _passAntiSnipe();
        _buy(coinLauncher, first, 0.01 ether);
        assertGt(IERC20(first).balanceOf(trader), 0, "and the pool trades through that key");
        // a coin launched afterwards, under the new config version, carries the new spacing
        address second = _launchCoin(_coinParams(0.01 ether, 0), _coinSettings(NATIVE), bytes32(uint256(32)));
        assertEq(coinLauncher.tickSpacingOf(second), 100);
        assertEq(_poolId(coinLauncher, second), factory.creatorRights(second).poolId);
        assertGt(IERC20(second).balanceOf(creator), 0, "its dev buy went through the 100-spaced pool");
    }

    // ------------------------------------------------------------------
    // Privacy on the real wrapper factory
    // ------------------------------------------------------------------

    /// @dev A coin launched plain: the creator switches privacy on later, once; a holder then wraps into the
    ///      vault through the recorded wrapper.
    function test_enablePrivacyLater_thenAHolderWraps() public {
        address token = _launchCoin(_coinParams(0.01 ether, 0), _coinSettings(NATIVE), bytes32(uint256(33)));
        assertEq(coinLauncher.wrapperOf(token), address(0));
        vm.prank(stranger);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        coinLauncher.enablePrivacy(token);

        address predicted = _computeWrapper(token);
        vm.expectEmit(address(coinLauncher));
        emit BootrLaunchBase.PrivacyEnabled(token, predicted, WRAPPER_FACTORY, true);
        vm.prank(creator);
        address wrapper = coinLauncher.enablePrivacy(token);
        assertEq(wrapper, predicted);
        assertEq(_assertPrivate(coinLauncher, token), wrapper);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.PrivacyAlreadyEnabled.selector, token, wrapper));
        coinLauncher.enablePrivacy(token);

        // the creator holds the dev buy's coins and shields half of them
        uint256 held = IERC20(token).balanceOf(creator);
        vm.startPrank(creator);
        IERC20(token).approve(wrapper, held / 2);
        IPrivacyWrapper(wrapper).wrap(creator, held / 2);
        vm.stopPrank();
        assertEq(IERC20(token).balanceOf(PRIVACY_VAULT), held / 2, "the wrapped coins sit in the vault");
        assertEq(IERC20(token).balanceOf(creator), held - held / 2);
    }

    /// @dev Anyone may create a coin's wrapper on Inco's factory once the coin exists. A stranger doing it first
    ///      does not block the creator's switch-on (`createWrapper` would revert `WrapperAlreadyExists`): the
    ///      launcher records the wrapper that exists. Before the coin exists nobody can create its wrapper at
    ///      all, so a private launch cannot be blocked that way.
    function test_wrapperCreatedBySomeoneElseDoesNotBlock() public {
        // before the launch: the coin's address is known from the mined salt, but it has no code
        BootrLaunchBase.TokenSettings memory s = _coinSettings(NATIVE);
        s.privacy = true;
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 0);
        p.salt = _mineCoinSalt(creator, p, s, bytes32(uint256(34)));
        address predicted = coinLauncher.predictToken(creator, p, s);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IPrivacyWrapperFactory.UnderlyingNotContract.selector, predicted));
        _wrapperFactory().createWrapper(predicted);
        vm.prank(creator);
        address privateCoin = coinLauncher.launch(p, s);
        assertEq(privateCoin, predicted);
        _assertPrivate(coinLauncher, privateCoin);

        // after a plain launch: the stranger creates the wrapper, and the launcher does not record it by itself
        address plainCoin = _launchCoin(_coinParams(0, 0), _coinSettings(NATIVE), bytes32(uint256(35)));
        vm.prank(stranger);
        address strangers = _wrapperFactory().createWrapper(plainCoin);
        assertEq(coinLauncher.wrapperOf(plainCoin), address(0), "a plain coin stays plain on Bootr");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IPrivacyWrapperFactory.WrapperAlreadyExists.selector, plainCoin));
        _wrapperFactory().createWrapper(plainCoin);

        vm.expectEmit(address(coinLauncher));
        emit BootrLaunchBase.PrivacyEnabled(plainCoin, strangers, WRAPPER_FACTORY, false);
        vm.prank(creator);
        assertEq(coinLauncher.enablePrivacy(plainCoin), strangers, "the existing wrapper is recorded");
        assertEq(coinLauncher.wrapperOf(plainCoin), strangers);
    }

    /// @dev With the wrapper factory unset, private launches and switch-ons revert with a clear error and plain
    ///      launches are untouched, on both launchers.
    function test_wrapperFactoryUnsetTurnsPrivateLaunchesOff() public {
        address plainBefore = _launchCoin(_coinParams(0, 0), _coinSettings(NATIVE), bytes32(uint256(36)));
        agentLauncher.setWrapperFactory(address(0));
        coinLauncher.setWrapperFactory(address(0));

        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.privacy = true;
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(37)));
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.PrivacyUnavailable.selector);
        agentLauncher.launch(p, s);
        assertEq(agentLauncher.predictKernel(creator, p.salt).code.length, 0, "nothing was created");

        BootrLaunchBase.TokenSettings memory cs = _coinSettings(NATIVE);
        cs.privacy = true;
        BootrCoinLauncher.CoinParams memory cp = _coinParams(0, 0);
        cp.salt = _mineCoinSalt(creator, cp, cs, bytes32(uint256(38)));
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.PrivacyUnavailable.selector);
        coinLauncher.launch(cp, cs);
        vm.prank(creator);
        vm.expectRevert(BootrLaunchBase.PrivacyUnavailable.selector);
        coinLauncher.enablePrivacy(plainBefore);

        // plain launches go on
        s.privacy = false;
        vm.prank(creator);
        agentLauncher.launch(p, s);
        cs.privacy = false;
        vm.prank(creator);
        coinLauncher.launch(cp, cs);

        // back on
        coinLauncher.setWrapperFactory(WRAPPER_FACTORY);
        vm.prank(creator);
        coinLauncher.enablePrivacy(plainBefore);
        _assertPrivate(coinLauncher, plainBefore);
    }

    // ------------------------------------------------------------------
    // Dividends and the vault (design note section 3.6)
    // ------------------------------------------------------------------

    /// @dev A coin with dividends and privacy. A holder wraps: the coins move to Inco's vault, which is excluded
    ///      from dividends by the factory's default list, so the vault has no share and earns nothing, the
    ///      wrapped holder earns nothing while wrapped, and the whole dividend goes to the holders who did not
    ///      wrap.
    function test_dividends_coinsInTheVaultEarnNothingAndTheOtherHoldersGetIt() public {
        (address token, ILaunchDividend tracker, address wrapper) = _launchDividendCoin(bytes32(uint256(60)));
        assertTrue(tracker.excludedFromDividends(PRIVACY_VAULT), "the vault is excluded on this coin");

        // two holders: the creator (dev buy) and `holder` (a buy), both above the minimum
        _passAntiSnipe();
        _buyAs(holder, coinLauncher, token, 0.05 ether);
        uint256 creatorCoins = IERC20(token).balanceOf(creator);
        uint256 holderCoins = IERC20(token).balanceOf(holder);
        assertGe(creatorCoins, MIN_HOLDING);
        assertGe(holderCoins, MIN_HOLDING);
        assertEq(tracker.totalShares(), creatorCoins + holderCoins, "both hold a share");

        // the holder shields everything
        vm.startPrank(holder);
        IERC20(token).approve(wrapper, holderCoins);
        IPrivacyWrapper(wrapper).wrap(holder, holderCoins);
        vm.stopPrank();
        assertEq(IERC20(token).balanceOf(PRIVACY_VAULT), holderCoins, "the coins sit in the vault");
        assertEq(IERC20(token).balanceOf(holder), 0);
        assertEq(tracker.totalShares(), creatorCoins, "the vault holds no share: only the creator is left");

        // a trade pays dividends
        uint256 holderBefore = tracker.withdrawableDividendOf(holder);
        uint256 creatorBefore = tracker.withdrawableDividendOf(creator);
        Credits memory b = _buy(coinLauncher, token, 1 ether);
        assertGt(b.dividend, 0, "the buy credited dividends to the tracker");
        assertEq(b.dividendRedirected, 0);
        assertEq(tracker.withdrawableDividendOf(PRIVACY_VAULT), 0, "the vault earned nothing");
        assertEq(tracker.withdrawableDividendOf(holder), holderBefore, "the wrapped holder earned nothing");
        uint256 traderEarned = tracker.withdrawableDividendOf(trader);
        uint256 creatorEarned = tracker.withdrawableDividendOf(creator) - creatorBefore;
        assertGt(creatorEarned, 0, "the holder who did not wrap earned");
        assertApproxEqAbs(creatorEarned + traderEarned, b.dividend, 2, "all of it went to the unwrapped holders");
        // had the vault held a share, the creator would have got only creatorCoins / (creatorCoins + holderCoins)
        assertGt(creatorEarned + traderEarned, b.dividend * creatorCoins / (creatorCoins + holderCoins));

        // the creator is paid, in ETH
        _withdrawDividends(tracker, creator);
    }

    /// @dev The factory copies its default exclusions into a coin's dividend tracker when the coin is launched:
    ///      it does not read them afterwards. A coin launched while the vault was not on the list pays the
    ///      dividends of wrapped coins to the vault until the factory's owner excludes the vault on that coin;
    ///      a coin launched with the list complete is unaffected by a later change of the list.
    function test_dividends_exclusionsAreCopiedAtLaunch() public {
        (address covered, ILaunchDividend coveredTracker,) = _launchDividendCoin(bytes32(uint256(61)));

        // the owner takes the vault off the default list: a new config version, later coins only
        vm.prank(factoryOwner);
        factory.setDefaultDividendExclusion(PRIVACY_VAULT, false);
        assertEq(factory.defaultDividendExclusions().length, 5);
        assertTrue(coveredTracker.excludedFromDividends(PRIVACY_VAULT), "the coin launched before keeps its copy");

        (address uncovered, ILaunchDividend tracker, address wrapper) = _launchDividendCoin(bytes32(uint256(62)));
        assertFalse(tracker.excludedFromDividends(PRIVACY_VAULT), "launched under the shorter list");

        _passAntiSnipe();
        _buyAs(holder, coinLauncher, uncovered, 0.05 ether);
        uint256 creatorCoins = IERC20(uncovered).balanceOf(creator);
        uint256 holderCoins = IERC20(uncovered).balanceOf(holder);
        vm.startPrank(holder);
        IERC20(uncovered).approve(wrapper, holderCoins);
        IPrivacyWrapper(wrapper).wrap(holder, holderCoins);
        vm.stopPrank();
        assertEq(tracker.totalShares(), creatorCoins + holderCoins, "the vault holds the wrapped coins' share");

        Credits memory b = _buy(coinLauncher, uncovered, 1 ether);
        uint256 stuck = tracker.withdrawableDividendOf(PRIVACY_VAULT);
        assertGt(stuck, 0, "dividends accrued to the vault, where nobody can claim them");
        assertLt(tracker.withdrawableDividendOf(creator) + tracker.withdrawableDividendOf(trader), b.dividend);

        // only the factory's owner (or its creator admin) can exclude the vault on a coin that is launched
        address[] memory accounts = new address[](1);
        accounts[0] = PRIVACY_VAULT;
        vm.prank(creator);
        vm.expectRevert(ILaunchFactory.NotOwnerOrCreatorAdmin.selector);
        factory.setLaunchDividendExclusions(uncovered, accounts, true);
        vm.prank(factoryOwner);
        factory.setLaunchDividendExclusions(uncovered, accounts, true);
        assertTrue(tracker.excludedFromDividends(PRIVACY_VAULT));
        assertEq(tracker.totalShares(), creatorCoins + IERC20(uncovered).balanceOf(trader), "the vault's share is gone");
        uint256 vaultBefore = tracker.withdrawableDividendOf(PRIVACY_VAULT);
        _buy(coinLauncher, uncovered, 1 ether);
        assertEq(tracker.withdrawableDividendOf(PRIVACY_VAULT), vaultBefore, "nothing more accrues to the vault");

        // the coin launched with the full list never paid the vault
        assertEq(coveredTracker.withdrawableDividendOf(PRIVACY_VAULT), 0);
        assertEq(IERC20(covered).balanceOf(PRIVACY_VAULT), 0);
    }

    /// @dev A private coin on the plain launcher with a 20% dividend share and a dev buy (so the creator holds
    ///      coins above the minimum from the first block).
    function _launchDividendCoin(bytes32 seed)
        internal
        returns (address token, ILaunchDividend tracker, address wrapper)
    {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(NATIVE);
        s.privacy = true;
        s.dividendBps = 2000;
        s.minDividendHolding = MIN_HOLDING;
        s.antiSnipe = false; // so that the first trades pay the plain tax
        token = _launchCoin(_coinParams(0.05 ether, 0), s, seed);
        tracker = _dividend(token);
        assertTrue(address(tracker) != address(0), "a dividend tracker for the coin");
        wrapper = coinLauncher.wrapperOf(token);
    }

    // ------------------------------------------------------------------
    // Gas of every launch variant, and a launch with every string at its cap
    // ------------------------------------------------------------------

    /// @dev One launch per test, so that no earlier launch has warmed the accounts and slots it touches. The
    ///      figure is the gas of the call itself: the 21,000 base cost and the calldata are not in it.
    function _agentLaunchGas(address quote, bool privacy, uint256 devBuyWei, string memory label) internal {
        BootrLaunchBase.TokenSettings memory s = _agentSettings(quote);
        s.privacy = privacy;
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(devBuyWei);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(100)));
        vm.prank(creator);
        uint256 g = gasleft();
        agentLauncher.launch{value: devBuyWei}(p, s);
        console2.log(string.concat("launch gas, agent, ", label), g - gasleft());
    }

    function _coinLaunchGas(address quote, bool privacy, uint256 devBuyWei, uint256 devBuyQuote, string memory label)
        internal
    {
        BootrLaunchBase.TokenSettings memory s = _coinSettings(quote);
        s.privacy = privacy;
        BootrCoinLauncher.CoinParams memory p = _coinParams(devBuyWei, devBuyQuote);
        p.salt = _mineCoinSalt(creator, p, s, bytes32(uint256(101)));
        if (devBuyQuote != 0) {
            vm.prank(creator);
            IERC20(quote).approve(address(coinLauncher), devBuyQuote);
        }
        vm.prank(creator);
        uint256 g = gasleft();
        coinLauncher.launch{value: devBuyWei}(p, s);
        console2.log(string.concat("launch gas, coin,  ", label), g - gasleft());
    }

    function test_gas_agent_eth_plain() public {
        _agentLaunchGas(NATIVE, false, 0, "ETH pair,  plain,   no dev buy:  ");
    }

    function test_gas_agent_eth_plain_devBuy() public {
        _agentLaunchGas(NATIVE, false, 0.01 ether, "ETH pair,  plain,   ETH dev buy: ");
    }

    function test_gas_agent_eth_private() public {
        _agentLaunchGas(NATIVE, true, 0, "ETH pair,  private, no dev buy:  ");
    }

    function test_gas_agent_eth_private_devBuy() public {
        _agentLaunchGas(NATIVE, true, 0.01 ether, "ETH pair,  private, ETH dev buy: ");
    }

    function test_gas_agent_usdc_plain_devBuy() public {
        _agentLaunchGas(USDC, false, 0.01 ether, "USDC pair, plain,   ETH dev buy: ");
    }

    function test_gas_agent_usdc_private_devBuy() public {
        _agentLaunchGas(USDC, true, 0.01 ether, "USDC pair, private, ETH dev buy: ");
    }

    function test_gas_coin_eth_plain() public {
        _coinLaunchGas(NATIVE, false, 0, 0, "ETH pair,  plain,   no dev buy:  ");
    }

    function test_gas_coin_eth_plain_devBuy() public {
        _coinLaunchGas(NATIVE, false, 0.01 ether, 0, "ETH pair,  plain,   ETH dev buy: ");
    }

    function test_gas_coin_eth_private() public {
        _coinLaunchGas(NATIVE, true, 0, 0, "ETH pair,  private, no dev buy:  ");
    }

    function test_gas_coin_eth_private_devBuy() public {
        _coinLaunchGas(NATIVE, true, 0.01 ether, 0, "ETH pair,  private, ETH dev buy: ");
    }

    function test_gas_coin_usdc_plain_devBuyInEth() public {
        _coinLaunchGas(USDC, false, 0.01 ether, 0, "USDC pair, plain,   ETH dev buy: ");
    }

    function test_gas_coin_usdc_plain_devBuyInUsdc() public {
        _coinLaunchGas(USDC, false, 0, 50e6, "USDC pair, plain,   USDC dev buy:");
    }

    function test_gas_coin_usdc_private_devBuyInUsdc() public {
        _coinLaunchGas(USDC, true, 0, 50e6, "USDC pair, private, USDC dev buy:");
    }

    /// @dev What the wrapper costs by itself: switching privacy on later creates it on Inco's factory.
    function test_gas_enablePrivacy() public {
        address plain = _launchCoin(_coinParams(0, 0), _coinSettings(NATIVE), bytes32(uint256(150)));
        vm.prank(creator);
        uint256 g = gasleft();
        coinLauncher.enablePrivacy(plain);
        console2.log("enablePrivacy gas (creates the wrapper):", g - gasleft());
    }

    function _fill(uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; ++i) {
            b[i] = "a";
        }
        return string(b);
    }

    /// @dev The caps fit the factory and the chain: a launch with every string at its cap and the heaviest
    ///      settings (USDC, every row, burn, dividends, privacy, a dev buy) goes through under the 2^24 gas a
    ///      single transaction may use (EIP-7825), on both launchers.
    function test_launchWithEveryStringAtItsCap() public {
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0.01 ether);
        p.name = _fill(agentLauncher.MAX_NAME_BYTES());
        p.symbol = _fill(agentLauncher.MAX_SYMBOL_BYTES());
        p.image = _fill(agentLauncher.MAX_URI_BYTES());
        p.metadata = _fill(agentLauncher.MAX_METADATA_BYTES());
        p.context = _fill(agentLauncher.MAX_CONTEXT_BYTES());
        p.agentURI = _fill(agentLauncher.MAX_URI_BYTES());
        p.model = _fill(agentLauncher.MAX_MODEL_BYTES());
        BootrLaunchBase.TokenSettings memory s = _agentSettings(USDC);
        s.contractURI = _fill(agentLauncher.MAX_URI_BYTES());
        s.burnBps = 1000;
        s.dividendBps = 1000;
        s.minDividendHolding = MIN_HOLDING;
        s.rewards = _rows(4);
        s.privacy = true;
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(160)));
        vm.prank(creator);
        uint256 g = gasleft();
        (address token,,,) = agentLauncher.launch{value: 0.01 ether}(p, s);
        uint256 used = g - gasleft();
        console2.log("agent launch gas with every string at its cap:", used);
        assertLt(used, 15_000_000, "a launch at the caps must fit one transaction (2^24 gas)");
        assertEq(bytes(ILaunchToken(token).extraMetadata("metadata")).length, 4096);
        assertEq(bytes(ILaunchToken(token).contractURI()).length, 512);
        _assertPrivate(agentLauncher, token);
        // one byte over on the launch itself
        p.metadata = _fill(4097);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.StringTooLong.selector, "metadata", 4097, 4096));
        agentLauncher.launch{value: 0.01 ether}(p, s);

        BootrCoinLauncher.CoinParams memory cp = _coinParams(0, 50e6);
        cp.name = _fill(coinLauncher.MAX_NAME_BYTES());
        cp.symbol = _fill(coinLauncher.MAX_SYMBOL_BYTES());
        cp.image = _fill(coinLauncher.MAX_URI_BYTES());
        cp.metadata = _fill(coinLauncher.MAX_METADATA_BYTES());
        cp.context = _fill(coinLauncher.MAX_CONTEXT_BYTES());
        BootrLaunchBase.TokenSettings memory cs = _coinSettings(USDC);
        cs.contractURI = _fill(coinLauncher.MAX_URI_BYTES());
        cs.burnBps = 1000;
        cs.dividendBps = 1000;
        cs.minDividendHolding = MIN_HOLDING;
        cs.rewards = _rows(5);
        cs.privacy = true;
        cp.salt = _mineCoinSalt(creator, cp, cs, bytes32(uint256(161)));
        vm.prank(creator);
        IERC20(USDC).approve(address(coinLauncher), 50e6);
        vm.prank(creator);
        g = gasleft();
        address coin = coinLauncher.launch(cp, cs);
        used = g - gasleft();
        console2.log("coin launch gas with every string at its cap: ", used);
        assertLt(used, 15_000_000, "a launch at the caps must fit one transaction (2^24 gas)");
        _assertPrivate(coinLauncher, coin);
        // the wrapper's own name is built from the coin's: a name at the cap does not break its creation
        assertEq(hook.poolFeeSlots(_poolId(coinLauncher, coin)).length, 7);
    }

    // ------------------------------------------------------------------
    // Payouts
    // ------------------------------------------------------------------

    /// @dev A stranger triggers the escrow's payout of everything owed to `who` in `asset` (`asset == 0`: ETH);
    ///      it lands on `who`. Returns what was paid.
    function _claim(address who, address asset) internal returns (uint256 owed) {
        owed = escrow.owed(who, asset);
        uint256 before = _balance(asset, who);
        vm.prank(stranger);
        escrow.claimFor(who, asset);
        assertEq(_balance(asset, who) - before, owed, "the payout landed on its recipient");
        assertEq(escrow.owed(who, asset), 0, "nothing left owed");
    }

    /// @dev `who` withdraws its dividends from the tracker of an ETH-paired coin and is paid in ETH.
    function _withdrawDividends(ILaunchDividend tracker, address who) internal {
        uint256 owed = tracker.withdrawableDividendOf(who);
        assertGt(owed, 0, "dividends to withdraw");
        uint256 before = who.balance;
        vm.prank(who);
        tracker.withdrawDividends();
        assertEq(who.balance - before, owed, "dividends paid in ETH");
    }

    // ------------------------------------------------------------------
    // Invariants of a launch
    // ------------------------------------------------------------------

    /// @dev The coin of a private launch has its wrapper on Inco's factory, recorded on the launcher, with the
    ///      coin as its underlying token and the shared vault behind it.
    function _assertPrivate(BootrLaunchBase launcher, address token) internal view returns (address wrapper) {
        wrapper = launcher.wrapperOf(token);
        assertTrue(wrapper != address(0), "a wrapper is recorded");
        assertGt(wrapper.code.length, 0, "the wrapper is a contract");
        assertEq(_wrapperFactory().getWrapper(token), wrapper, "it is the one Inco's factory has for the coin");
        assertEq(wrapper, _computeWrapper(token), "at the address the factory derives from the coin");
        assertEq(IPrivacyWrapper(wrapper).underlying(), token, "the coin is its underlying token");
        assertEq(IPrivacyWrapper(wrapper).commonVault(), PRIVACY_VAULT, "wrapped coins go to the shared vault");
        assertEq(IPrivacyWrapper(wrapper).wrapperFactory(), WRAPPER_FACTORY);
        assertEq(IERC20Metadata(wrapper).decimals(), 18);
        assertEq(IERC20Metadata(wrapper).symbol(), string.concat("c", IERC20Metadata(token).symbol()));
    }

    function _computeWrapper(address token) internal view returns (address wrapper) {
        (bool ok, bytes memory ret) =
            WRAPPER_FACTORY.staticcall(abi.encodeWithSignature("computeWrapperAddress(address)", token));
        require(ok, "computeWrapperAddress failed");
        wrapper = abi.decode(ret, (address));
    }

    /// @dev The launcher's events of one launch, in order: its launch event, `LaunchContext`, `LaunchSettings`
    ///      carrying the settings, and `PrivacyEnabled` iff the launch was private (`wrapper != 0`).
    function _assertLaunchEvents(
        Vm.Log[] memory logs,
        address launcher,
        bytes32 launchTopic,
        address token,
        address wrapper
    ) internal view {
        uint256 n;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != launcher) continue;
            if (n == 0) {
                assertEq(l.topics[0], launchTopic, "first: the launch event");
                assertEq(address(uint160(uint256(l.topics[1]))), token);
            } else if (n == 1) {
                assertEq(l.topics[0], BootrLaunchBase.LaunchContext.selector, "second: LaunchContext");
            } else if (n == 2) {
                assertEq(l.topics[0], BootrLaunchBase.LaunchSettings.selector, "third: LaunchSettings");
                SettingsEvent memory e = abi.decode(l.data, (SettingsEvent));
                assertEq(e.poolId, factory.creatorRights(token).poolId);
                assertEq(e.hook, suite.hook);
                assertEq(e.feeEscrow, suite.feeEscrow);
                assertEq(e.quoteToken, BootrLaunchBase(launcher).quoteOf(token));
                assertEq(e.tickSpacing, BootrLaunchBase(launcher).tickSpacingOf(token));
                assertEq(e.metadataEditable, BootrLaunchBase(launcher).metadataEditable(token));
                assertEq(e.privacy, wrapper != address(0));
            } else if (n == 3) {
                assertEq(l.topics[0], BootrLaunchBase.PrivacyEnabled.selector, "fourth: PrivacyEnabled");
                assertEq(address(uint160(uint256(l.topics[1]))), token);
                assertEq(address(uint160(uint256(l.topics[2]))), wrapper);
                (address wf, bool created) = abi.decode(l.data, (address, bool));
                assertEq(wf, WRAPPER_FACTORY);
                assertTrue(created);
            }
            ++n;
        }
        assertEq(n, wrapper == address(0) ? 3 : 4, "the launcher's events of the launch");
    }

    /// @dev The factory's `LaunchBuyExecuted` of a dev buy: funded in `fundingToken`, bought for the launcher,
    ///      forwarded whole to the creator.
    function _assertDevBuy(
        Vm.Log[] memory logs,
        address token,
        address launcher,
        address fundingToken,
        uint256 amountIn
    ) internal view {
        bool saw;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != suite.factory || logs[i].topics[0] != ILaunchFactory.LaunchBuyExecuted.selector) {
                continue;
            }
            saw = true;
            assertEq(address(uint160(uint256(logs[i].topics[3]))), launcher, "originalCreator is the launcher");
            (address funding, uint256 inAmount, uint256 amountOut, address adapter) =
                abi.decode(logs[i].data, (address, uint256, uint256, address));
            assertEq(funding, fundingToken, "the funding token");
            assertEq(inAmount, amountIn);
            assertEq(adapter, suite.launchBuyAdapter);
            assertEq(IERC20(token).balanceOf(creator), amountOut, "the whole buy forwarded to the creator");
        }
        assertTrue(saw, "LaunchBuyExecuted");
    }

    function _assertNothingOnLauncher(address launcher, address token, address quote) internal view {
        assertEq(launcher.balance, 0, "no ETH on the launcher");
        assertEq(IERC20(token).balanceOf(launcher), 0, "none of the coin");
        assertEq(IERC20(quote).balanceOf(launcher), 0, "none of the paired asset");
        assertEq(IERC20(WETH).balanceOf(launcher), 0, "no WETH");
        assertEq(IERC20(USDC).balanceOf(launcher), 0, "no USDC");
        assertEq(escrow.owed(launcher, NATIVE) + escrow.owed(launcher, USDC), 0, "no fees accrue to the launcher");
    }

    /// @dev What every coin of either launcher is: a coin of Bootr's factory at an address ending in 0xbbbb,
    ///      with the fixed supply, the three metadata keys, the settings' contract URI, a registered pool with
    ///      the settings' tax and shares, and the launcher's records.
    function _assertCoin(
        BootrLaunchBase launcher,
        address token,
        BootrLaunchBase.CoinText memory text,
        BootrLaunchBase.TokenSettings memory s
    ) internal view {
        assertEq(uint160(token) & 0xffff, 0xbbbb, "token address suffix");
        assertTrue(factory.isLaunchToken(token));
        assertEq(ILaunchToken(token).factory(), suite.factory);
        assertEq(IERC20(token).totalSupply(), TOTAL_SUPPLY);
        assertEq(IERC20Metadata(token).name(), text.name);
        assertEq(IERC20Metadata(token).symbol(), text.symbol);
        assertEq(ILaunchToken(token).contractURI(), s.contractURI);
        assertEq(ILaunchToken(token).extraMetadata("image"), text.image);
        assertEq(ILaunchToken(token).extraMetadata("metadata"), text.metadata);
        assertEq(ILaunchToken(token).extraMetadata("context"), text.context);
        assertEq(ILaunchToken(token).metadataAuthority(), s.metadataEditable ? suite.factory : address(0));

        // the launcher's records
        assertEq(launcher.quoteOf(token), s.quoteToken);
        assertEq(launcher.coinCreator(token), creator);
        assertEq(launcher.metadataEditable(token), s.metadataEditable);
        assertEq(launcher.tickSpacingOf(token), factory.tickSpacing());
        assertEq(launcher.wrapperOf(token) != address(0), s.privacy, "a wrapper iff the launch was private");

        _assertPool(launcher, token, s);
        _assertSlots(launcher, token, s);
        // nothing stays on the launcher
        _assertNothingOnLauncher(address(launcher), token, USDC);
    }

    /// @dev The coin's pool on the hook: the settings' pair, tax and shares, the launcher as creator-rights
    ///      holder, a dividend tracker iff dividends, the protocol share to Bootr's recipient.
    function _assertPool(BootrLaunchBase launcher, address token, BootrLaunchBase.TokenSettings memory s)
        internal
        view
    {
        bytes32 poolId = _poolId(launcher, token);
        assertEq(poolId, factory.creatorRights(token).poolId, "poolKeyFor is the pool's key");
        ILaunchHook.PoolConfig memory cfg = _poolConfig(poolId);
        assertTrue(cfg.initialized, "pool registered on the hook");
        assertEq(cfg.token, token);
        assertEq(cfg.quoteToken, s.quoteToken);
        assertEq(cfg.currentCreator, address(launcher), "the launcher holds the creator rights");
        assertEq(cfg.antiSnipeEnabled, s.antiSnipe);
        assertEq(cfg.integratorFeeRecipient, address(0));
        assertEq(cfg.dividend != address(0), s.dividendBps > 0, "a tracker iff dividends");
        assertEq(
            cfg.protocolFeeConfiguration.protocolFeeRecipient, protocolFeeRecipient, "the protocol share is Bootr's"
        );
        LaunchSuite.TaxConfiguration memory want = launcher.taxConfigurationFor(s);
        assertEq(keccak256(abi.encode(cfg.taxConfiguration)), keccak256(abi.encode(want)), "the tax configuration");
    }

    /// @dev The coin's fee slots: the launcher's weights, no factory-managed creator slot, the locked ones first
    ///      with the launcher as admin, then the creator rows with their own admins.
    function _assertSlots(BootrLaunchBase launcher, address token, BootrLaunchBase.TokenSettings memory s)
        internal
        view
    {
        LaunchSuite.FeeSlot[] memory slots = hook.poolFeeSlots(_poolId(launcher, token));
        uint16[] memory w = launcher.previewSlotWeights(s);
        assertEq(slots.length, w.length);
        uint256 locked = w.length - s.rewards.length;
        for (uint256 i; i < slots.length; ++i) {
            assertEq(slots[i].weightBps, w[i]);
            assertFalse(slots[i].isCreator);
            if (i < locked) {
                assertEq(slots[i].admin, address(launcher), "a locked slot");
            } else {
                assertEq(slots[i].recipient, s.rewards[i - locked].recipient);
                assertEq(slots[i].admin, s.rewards[i - locked].admin);
            }
        }
        assertEq(slots[locked - 1].recipient, platformRecipient, "the platform's slot");
    }

    function _assertCoinLaunch(
        address token,
        BootrCoinLauncher.CoinParams memory p,
        BootrLaunchBase.TokenSettings memory s
    ) internal view {
        _assertCoin(
            coinLauncher,
            token,
            BootrLaunchBase.CoinText({
                name: p.name, symbol: p.symbol, image: p.image, metadata: p.metadata, context: p.context
            }),
            s
        );
        assertEq(hook.poolFeeSlots(_poolId(coinLauncher, token)).length, 1 + s.rewards.length, "one locked slot");
    }

    function _assertAgentLaunch(
        address token,
        address kernel,
        uint256 agentId,
        BootrAgentCoinLauncher.LaunchParams memory p,
        BootrLaunchBase.TokenSettings memory s
    ) internal view {
        _assertCoin(
            agentLauncher,
            token,
            BootrLaunchBase.CoinText({
                name: p.name, symbol: p.symbol, image: p.image, metadata: p.metadata, context: p.context
            }),
            s
        );
        LaunchSuite.FeeSlot[] memory slots = hook.poolFeeSlots(_poolId(agentLauncher, token));
        assertEq(slots.length, 2 + s.rewards.length, "two locked slots");
        assertEq(slots[0].recipient, kernel, "the agent's slot pays the kernel");

        // kernel: root validator + hook = guardian, fuel inside
        assertEq(IKernel(kernel).rootValidator(), KernelLib.validatorId(address(guardian)), "root is the guardian");
        assertEq(IKernel(kernel).validationConfig(KernelLib.validatorId(address(guardian))).hook, address(guardian));
        assertEq(IERC20(USDC).balanceOf(kernel), p.fuelUsdc, "fuel in the kernel");
        // ERC-8004 identity owned by the kernel
        assertEq(IERC8004IdentityRegistry(IDENTITY).ownerOf(agentId), kernel, "identity owned by the kernel");
        assertEq(IERC8004IdentityRegistry(IDENTITY).tokenURI(agentId), p.agentURI);
        // guardian
        AgentGuardian.AgentInfo memory a = guardian.agentInfo(kernel);
        assertEq(a.token, token);
        assertEq(a.creator, creator);
        assertEq(a.dormancyPeriod, DORMANCY);
        assertFalse(a.paused);
    }
}
