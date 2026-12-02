// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {BootrAgentCoinLauncher} from "../../src/BootrAgentCoinLauncher.sol";
import {BootrCoinLauncher} from "../../src/BootrCoinLauncher.sol";
import {BootrLaunchBase} from "../../src/BootrLaunchBase.sol";
import {IBootrLaunchGate} from "../../src/interfaces/IBootrLaunchGate.sol";
import {IKernel, IKernelFactory, KernelLib} from "../../src/interfaces/IKernel.sol";
import {ILaunchFactory, ILaunchHook, LaunchSuite} from "../../src/interfaces/ILaunchFactory.sol";
import {IPrivacyWrapper, IPrivacyWrapperFactory} from "../../src/interfaces/IPrivacyWrapper.sol";
import {DeployAgentCoinLauncher, ICurrentAgentLauncher} from "../../script/DeployAgentCoinLauncher.s.sol";
import {DeployCoinLauncher} from "../../script/DeployCoinLauncher.s.sol";
import {ILaunchFactoryOwner, LaunchSuiteFixture} from "../fork/LaunchSuiteFixture.sol";

/// @dev The live guardian and gate as the review reads them.
interface IOwnedLike {
    function owner() external view returns (address);
}

interface ILiveGateLike {
    function addLauncher(address launcher) external;
}

interface ILiveGuardianLike {
    function isRegistered(address kernel) external view returns (bool);
}

interface IPausableLike {
    function pause() external;
    function paused() external view returns (bool);
}

/// @dev A wrapper factory that answers something that is not the coin's wrapper, the way an upgraded or
///      mistaken one could.
contract HostileWrapperFactory {
    enum Answer {
        Zero, // the zero address
        NoCode, // an address without code
        TheCoin, // the coin itself
        AnotherTokensWrapper, // a real wrapper, of another token
        NotAWrapper // a contract that is no wrapper at all
    }

    Answer public answer;
    /// @dev Whether the answer comes from `getWrapper` (as a wrapper that "already exists") or `createWrapper`.
    bool public throughGet;
    bool public getReverts;
    address public anotherTokensWrapper;
    address public notAWrapper;
    uint256 public createCalls;

    constructor(address anotherTokensWrapper_, address notAWrapper_) {
        anotherTokensWrapper = anotherTokensWrapper_;
        notAWrapper = notAWrapper_;
    }

    function set(Answer answer_, bool throughGet_, bool getReverts_) external {
        answer = answer_;
        throughGet = throughGet_;
        getReverts = getReverts_;
    }

    function getWrapper(address erc20) external view returns (address) {
        require(!getReverts, "hostile: getWrapper");
        return throughGet ? _answer(erc20) : address(0);
    }

    function createWrapper(address erc20) external returns (address) {
        ++createCalls;
        return _answer(erc20);
    }

    function _answer(address erc20) internal view returns (address) {
        if (answer == Answer.Zero) return address(0);
        if (answer == Answer.NoCode) return address(0xBADC0DE);
        if (answer == Answer.TheCoin) return erc20;
        if (answer == Answer.AnotherTokensWrapper) return anotherTokensWrapper;
        return notAWrapper;
    }
}

/// @dev A wrapper that names the token it was made for.
contract PlainWrapper {
    address public underlying;

    constructor(address underlying_) {
        underlying = underlying_;
    }
}

/// @dev A creator contract that tries to get back into the launcher from every call the launcher makes to the
///      outside during its launch: from the wrapper factory's `createWrapper` (through `ReenteringWrapperFactory`)
///      and from the ETH refund. It also tries the hook and the factory directly, as someone who hoped the
///      launcher's rights had leaked.
contract ReenteringCreator {
    BootrCoinLauncher public launcher;
    ILaunchFactory public factory;
    ILaunchHook public hook;
    BootrCoinLauncher.CoinParams internal _again;
    BootrLaunchBase.TokenSettings internal _againSettings;
    address public launched;

    bytes4[] public fromWrapperCall;
    bytes4[] public fromRefund;
    uint256 public refunds;

    constructor(BootrCoinLauncher launcher_) {
        launcher = launcher_;
        factory = launcher_.factory();
        hook = ILaunchHook(launcher_.hook());
    }

    function launch(BootrCoinLauncher.CoinParams calldata p, BootrLaunchBase.TokenSettings calldata s)
        external
        payable
        returns (address token)
    {
        _again = p;
        _againSettings = s;
        token = launcher.launch{value: msg.value}(p, s);
    }

    function fromWrapperCallCount() external view returns (uint256) {
        return fromWrapperCall.length;
    }

    function fromRefundCount() external view returns (uint256) {
        return fromRefund.length;
    }

    /// @dev Called by the wrapper factory in the middle of `createWrapper`, during the launch.
    function reenter(address token) external {
        launched = token;
        _attack(token, fromWrapperCall);
    }

    receive() external payable {
        ++refunds;
        if (launched != address(0)) _attack(launched, fromRefund);
    }

    function _attack(address token, bytes4[] storage results) internal {
        bytes32 poolId = factory.creatorRights(token).poolId;
        // the launcher's own entry points, as the coin's creator
        results.push(_try(address(launcher), abi.encodeCall(BootrLaunchBase.enablePrivacy, (token))));
        results.push(_try(address(launcher), abi.encodeCall(BootrLaunchBase.lockMetadata, (token))));
        results.push(_try(address(launcher), abi.encodeCall(BootrLaunchBase.updateImage, (token, "ipfs://hostile"))));
        results.push(_try(address(launcher), abi.encodeCall(BootrLaunchBase.updateMetadata, (token, "{}"))));
        results.push(_try(address(launcher), abi.encodeCall(BootrCoinLauncher.launch, (_again, _againSettings))));
        results.push(_try(address(launcher), abi.encodeCall(BootrLaunchBase.rescue, (address(0), address(this), 1))));
        // the launcher's rights on the suite, directly
        results.push(
            _try(address(hook), abi.encodeCall(ILaunchHook.updateFeeSlotRecipient, (poolId, 0, address(this))))
        );
        results.push(_try(address(hook), abi.encodeCall(ILaunchHook.updateFeeSlotAdmin, (poolId, 0, address(this)))));
        results.push(
            _try(address(factory), abi.encodeCall(ILaunchFactory.updateTokenExtraMetadata, (token, "image", "x")))
        );
        results.push(
            _try(address(factory), abi.encodeCall(ILaunchFactory.setCreatorFeeRecipient, (token, address(this))))
        );
    }

    /// @dev The selector of the error the call failed with; `0xffffffff` if it went through.
    function _try(address target, bytes memory data) internal returns (bytes4 err) {
        (bool ok, bytes memory ret) = target.call(data);
        if (ok) return 0xffffffff;
        if (ret.length >= 4) err = bytes4(ret);
    }
}

/// @dev A wrapper factory that hands control to the coin's creator contract in the middle of `createWrapper`
///      and then answers with a wrapper of the coin.
contract ReenteringWrapperFactory {
    mapping(address => address) public getWrapper;
    ReenteringCreator public creator;

    function setCreator(ReenteringCreator creator_) external {
        creator = creator_;
    }

    function createWrapper(address erc20) external returns (address wrapper) {
        creator.reenter(erc20);
        wrapper = address(new PlainWrapper(erc20));
        getWrapper[erc20] = wrapper;
    }
}

/// @dev A token that counts every call it receives and tries to get back into the launcher when it is moved.
contract HostileToken {
    BootrCoinLauncher public launcher;
    uint256 public calls;

    constructor(BootrCoinLauncher launcher_) {
        launcher = launcher_;
    }

    function balanceOf(address) external pure returns (uint256) {
        return 1e30;
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function approve(address, uint256) external returns (bool) {
        ++calls;
        return true;
    }

    function transferFrom(address, address, uint256) external returns (bool) {
        ++calls;
        launcher.rescue(address(0), address(this), 0);
        return true;
    }
}

/// @notice Security review of the two launchers on Bootr's launch factory (2026-12-02), against Base mainnet
///         state with the real factory suite and Inco's real wrapper factory. Each `test_review_*` is one
///         question the review asked of the new code (the privacy path, the plain launcher's handling of the
///         paired asset, the deploy order) or one property carried over from the review of the earlier agent
///         launcher, shown holding on the new ones.
///         How the stack is stood up and the RPC: `test/fork/LaunchSuiteFixture.sol`.
contract LaunchersReviewTest is LaunchSuiteFixture {
    /// @dev The agent launcher that is live on Base today: `DeployAgentCoinLauncher` reads the guardian, the
    ///      gate, the identity registry, the kernel factory and the numbers it carries over from it.
    address constant LIVE_AGENT_LAUNCHER = 0xA70D4fCbcD7979609E0e66E7b581bE2711A8FE69;
    /// @dev The suite Bootr's factory was copied from: its token addresses end in 0xcccc.
    address constant SOURCE_FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;

    address thief = makeAddr("bootr.review.launchers.thief");

    function setUp() public {
        _setUpStack();
    }

    // ------------------------------------------------------------------
    // Privacy: nobody can block a coin's wrapper, or make the launcher record a wrong one
    // ------------------------------------------------------------------

    /// @notice Inco's `createWrapper` is open to anyone and reverts when a wrapper exists. If the launcher
    ///         called it blindly, a stranger could create the wrapper of a coin first and make the creator's
    ///         switch-on revert for good. The launcher reads `getWrapper` first: the stranger's wrapper is the
    ///         coin's one wrapper (Inco derives its address from the coin alone), and it is recorded. Before a
    ///         coin exists Inco refuses to create its wrapper, so a private launch cannot be blocked either.
    function test_review_strangerCannotBlockPrivacyByCreatingTheWrapperFirst() public {
        // a private launch: the stranger knows the coin's address from the mempool and tries to get there first
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.privacy = true;
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(1)));
        address predicted = agentLauncher.predictToken(creator, p, s);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IPrivacyWrapperFactory.UnderlyingNotContract.selector, predicted));
        _wrapperFactory().createWrapper(predicted);
        vm.prank(creator);
        (address agentCoin,,,) = agentLauncher.launch(p, s);
        assertEq(agentLauncher.wrapperOf(agentCoin), _wrapperFactory().getWrapper(agentCoin));
        assertTrue(agentLauncher.wrapperOf(agentCoin) != address(0));

        // a plain launch on each launcher, then the stranger creates both wrappers before the creator asks
        (address plainAgentCoin,,) = _launchAgent(_agentParams(0), _agentSettings(NATIVE), bytes32(uint256(2)));
        address plainCoin = _launchCoin(_coinParams(0, 0), _coinSettings(NATIVE), bytes32(uint256(3)));
        vm.startPrank(stranger);
        address first = _wrapperFactory().createWrapper(plainAgentCoin);
        address second = _wrapperFactory().createWrapper(plainCoin);
        vm.stopPrank();
        // a wrapper made elsewhere does not make the coin private on Bootr
        assertEq(agentLauncher.wrapperOf(plainAgentCoin), address(0));
        assertEq(coinLauncher.wrapperOf(plainCoin), address(0));
        // and a stranger cannot make the launcher record it either
        vm.prank(stranger);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        agentLauncher.enablePrivacy(plainAgentCoin);

        vm.startPrank(creator);
        assertEq(agentLauncher.enablePrivacy(plainAgentCoin), first, "the creator's switch-on did not revert");
        assertEq(coinLauncher.enablePrivacy(plainCoin), second);
        vm.stopPrank();
        assertEq(IPrivacyWrapper(first).underlying(), plainAgentCoin, "and the wrapper is the coin's own");
        assertEq(IPrivacyWrapper(second).underlying(), plainCoin);
    }

    /// @notice The launchers ask for a wrapper of a coin they launched and of nothing else: not of a paired
    ///         asset, a stock token or another launcher's coin, whoever asks. (Design decision D4: no private
    ///         versions of the stock tokens.)
    function test_review_noWrapperForAnythingButTheLaunchersOwnCoins() public {
        (address agentCoin,,) = _launchAgent(_agentParams(0), _agentSettings(NATIVE), bytes32(uint256(4)));
        address plainCoin = _launchCoin(_coinParams(0, 0), _coinSettings(AAPL), bytes32(uint256(5)));
        address[5] memory notTheirs = [AAPL, CBBTC, USDC, WETH, makeAddr("bootr.review.launchers.random")];
        address[4] memory callers = [creator, address(this), stranger, address(0)];
        for (uint256 i; i < notTheirs.length; ++i) {
            for (uint256 j; j < callers.length; ++j) {
                vm.prank(callers[j]);
                vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
                coinLauncher.enablePrivacy(notTheirs[i]);
                vm.prank(callers[j]);
                vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
                agentLauncher.enablePrivacy(notTheirs[i]);
            }
        }
        // each launcher knows only its own coins
        vm.startPrank(creator);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        coinLauncher.enablePrivacy(agentCoin);
        vm.expectRevert(BootrLaunchBase.NotCoinCreator.selector);
        agentLauncher.enablePrivacy(plainCoin);
        vm.stopPrank();
        assertEq(_wrapperFactory().getWrapper(AAPL), address(0), "the stock token has no wrapper");
        assertEq(_wrapperFactory().getWrapper(CBBTC), address(0));
        // no other function of the launchers reaches the wrapper factory
        (bool ok,) = address(coinLauncher).call(abi.encodeWithSignature("createWrapper(address)", AAPL));
        assertFalse(ok);
    }

    /// @notice The wrapper factory is another party's upgradeable contract. Whatever it answers, the launcher
    ///         records only a contract that is not the coin and names the coin as its underlying token; anything
    ///         else reverts the private launch as a whole (nothing created, nothing spent), on both launchers,
    ///         whether the answer comes as an existing wrapper or as a new one. Plain launches do not touch the
    ///         wrapper factory and go on.
    function test_review_wrongWrapperFromTheWrapperFactoryIsRefused() public {
        HostileWrapperFactory hostile = new HostileWrapperFactory(CUSDC, POOL_MANAGER);
        agentLauncher.setWrapperFactory(address(hostile));
        coinLauncher.setWrapperFactory(address(hostile));

        WrongWrapperCase memory c;
        c.settings = _agentSettings(NATIVE);
        c.settings.privacy = true;
        c.params = _agentParams(0.01 ether);
        c.params.salt = _mineAgentSalt(creator, c.params, c.settings, bytes32(uint256(6)));
        c.agentCoin = agentLauncher.predictToken(creator, c.params, c.settings);
        c.coinSettings = _coinSettings(USDC);
        c.coinSettings.privacy = true;
        c.coinParams = _coinParams(0, 50e6);
        c.coinParams.salt = _mineCoinSalt(creator, c.coinParams, c.coinSettings, bytes32(uint256(7)));
        c.plainCoin = coinLauncher.predictToken(creator, c.coinParams, c.coinSettings);
        vm.prank(creator);
        IERC20(USDC).approve(address(coinLauncher), type(uint256).max);

        uint256 ethBefore = creator.balance;
        uint256 usdcBefore = IERC20(USDC).balanceOf(creator);
        for (uint256 a; a < 4; ++a) {
            _expectInvalidWrapper(hostile, c, HostileWrapperFactory.Answer(a), false);
            _expectInvalidWrapper(hostile, c, HostileWrapperFactory.Answer(a), true);
        }
        // a contract that is no wrapper at all, and a wrapper factory that fails: the launch reverts too
        hostile.set(HostileWrapperFactory.Answer.NotAWrapper, false, false);
        vm.prank(creator);
        vm.expectRevert();
        coinLauncher.launch(c.coinParams, c.coinSettings);
        hostile.set(HostileWrapperFactory.Answer.Zero, false, true);
        vm.prank(creator);
        vm.expectRevert(bytes("hostile: getWrapper"));
        agentLauncher.launch{value: 0.01 ether}(c.params, c.settings);

        assertEq(creator.balance, ethBefore, "no ETH was spent by any of them");
        assertEq(IERC20(USDC).balanceOf(creator), usdcBefore, "no USDC was pulled");
        assertEq(c.agentCoin.code.length + c.plainCoin.code.length, 0, "no coin was created");
        assertEq(agentLauncher.predictKernel(creator, c.params.salt).code.length, 0, "and no kernel");

        // the same signed launches without privacy go through under the same wrapper factory
        c.settings.privacy = false;
        c.coinSettings.privacy = false;
        vm.prank(creator);
        (address launched,,,) = agentLauncher.launch{value: 0.01 ether}(c.params, c.settings);
        assertEq(launched, c.agentCoin);
        vm.prank(creator);
        assertEq(coinLauncher.launch(c.coinParams, c.coinSettings), c.plainCoin);
        assertEq(agentLauncher.wrapperOf(c.agentCoin), address(0));

        // and a later switch-on is refused the same way, leaving nothing recorded
        hostile.set(HostileWrapperFactory.Answer.AnotherTokensWrapper, true, false);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrLaunchBase.InvalidWrapper.selector, c.plainCoin, CUSDC));
        coinLauncher.enablePrivacy(c.plainCoin);
        assertEq(coinLauncher.wrapperOf(c.plainCoin), address(0));
        // with Inco's factory back, the same coin gets its real wrapper
        coinLauncher.setWrapperFactory(WRAPPER_FACTORY);
        vm.prank(creator);
        address wrapper = coinLauncher.enablePrivacy(c.plainCoin);
        assertEq(IPrivacyWrapper(wrapper).underlying(), c.plainCoin);
    }

    /// @dev One private launch on each launcher, signed and mined, with the coins they would create.
    struct WrongWrapperCase {
        BootrAgentCoinLauncher.LaunchParams params;
        BootrLaunchBase.TokenSettings settings;
        address agentCoin;
        BootrCoinLauncher.CoinParams coinParams;
        BootrLaunchBase.TokenSettings coinSettings;
        address plainCoin;
    }

    /// @dev Both private launches revert `InvalidWrapper(coin, answer)` for one wrong answer of the wrapper
    ///      factory, given through `getWrapper` (as a wrapper that already exists) or through `createWrapper`.
    function _expectInvalidWrapper(
        HostileWrapperFactory hostile,
        WrongWrapperCase memory c,
        HostileWrapperFactory.Answer answer,
        bool throughGet
    ) internal {
        hostile.set(answer, throughGet, false);
        address wrong;
        if (answer == HostileWrapperFactory.Answer.NoCode) wrong = address(0xBADC0DE);
        if (answer == HostileWrapperFactory.Answer.AnotherTokensWrapper) wrong = CUSDC;
        bool theCoin = answer == HostileWrapperFactory.Answer.TheCoin;
        vm.prank(creator);
        vm.expectRevert(
            abi.encodeWithSelector(BootrLaunchBase.InvalidWrapper.selector, c.agentCoin, theCoin ? c.agentCoin : wrong)
        );
        agentLauncher.launch{value: 0.01 ether}(c.params, c.settings);
        vm.prank(creator);
        vm.expectRevert(
            abi.encodeWithSelector(BootrLaunchBase.InvalidWrapper.selector, c.plainCoin, theCoin ? c.plainCoin : wrong)
        );
        coinLauncher.launch(c.coinParams, c.coinSettings);
    }

    /// @notice The launch makes three kinds of calls that can hand control to someone else: the wrapper
    ///         factory's `createWrapper`, the launch fee's payment and the ETH refund. Here the coin's creator
    ///         is a contract that the wrapper factory calls back in the middle of `createWrapper`, and that
    ///         reacts to the refund, each time trying every entry point of the launcher as the coin's creator
    ///         (a second switch-on, the metadata edits and the lock, a second launch, `rescue`) and the
    ///         launcher's rights on the hook and the factory directly. Every attempt on the launcher fails on
    ///         the reentrancy lock, every direct attempt on the access control of the suite, and the launch
    ///         ends as if nobody had tried.
    function test_review_reentrancyThroughTheWrapperCallAndTheRefund() public {
        ReenteringWrapperFactory reentering = new ReenteringWrapperFactory();
        ReenteringCreator attacker = new ReenteringCreator(coinLauncher);
        reentering.setCreator(attacker);
        coinLauncher.setWrapperFactory(address(reentering));
        coinLauncher.setLaunchFee(0.0005 ether);

        BootrLaunchBase.TokenSettings memory s = _coinSettings(NATIVE);
        s.privacy = true;
        s.rewards[0] =
            BootrLaunchBase.RewardInput({recipient: address(attacker), admin: address(attacker), bps: 10_000});
        BootrCoinLauncher.CoinParams memory p = _coinParams(0.01 ether, 0);
        p.salt = _mine(
            address(coinLauncher), address(attacker), coinLauncher.tokenInitCodeHash(p, s), bytes32(uint256(8)), 0xbbbb
        );

        vm.deal(address(this), 1 ether);
        address token = attacker.launch{value: 1 ether}(p, s);

        // from inside createWrapper: the launcher's entry points are locked, the suite's rights are the launcher's
        bytes4 locked = ReentrancyGuard.ReentrancyGuardReentrantCall.selector;
        bytes4[10] memory expected = [
            locked, // enablePrivacy
            locked, // lockMetadata
            locked, // updateImage
            locked, // updateMetadata
            locked, // launch
            Ownable.OwnableUnauthorizedAccount.selector, // rescue: the owner check comes first
            ILaunchHook.NotSlotAdmin.selector, // the platform's slot: its admin is the launcher
            ILaunchHook.NotSlotAdmin.selector,
            ILaunchFactory.NotCurrentCreator.selector, // the creator rights are the launcher's
            ILaunchFactory.NotCurrentCreator.selector
        ];
        assertEq(attacker.fromWrapperCallCount(), 10, "the attack ran inside createWrapper");
        assertEq(attacker.fromRefundCount(), 10, "and again on the refund");
        assertEq(attacker.refunds(), 1, "one refund");
        for (uint256 i; i < 10; ++i) {
            assertEq(
                attacker.fromWrapperCall(i), expected[i], string.concat("from createWrapper, attempt ", vm.toString(i))
            );
            assertEq(attacker.fromRefund(i), expected[i], string.concat("from the refund, attempt ", vm.toString(i)));
        }

        // the launch ended as if nobody had tried
        assertEq(coinLauncher.coinCreator(token), address(attacker));
        assertEq(coinLauncher.wrapperOf(token), reentering.getWrapper(token), "one wrapper, recorded once");
        assertTrue(coinLauncher.metadataEditable(token), "not locked");
        assertEq(address(attacker).balance, 1 ether - 0.01 ether - 0.0005 ether, "refunded exactly the excess");
        assertEq(platformRecipient.balance, 0.0005 ether, "the launch fee went to the platform");
        assertEq(address(coinLauncher).balance, 0);
        assertGt(IERC20(token).balanceOf(address(attacker)), 0, "the dev buy was delivered");
        LaunchSuite.FeeSlot[] memory slots = hook.poolFeeSlots(_poolId(coinLauncher, token));
        assertEq(slots[0].recipient, platformRecipient, "the platform's slot is untouched");
        assertEq(slots[0].admin, address(coinLauncher));
        assertEq(factory.creatorRights(token).currentCreator, address(coinLauncher));
    }

    // ------------------------------------------------------------------
    // The plain launcher's handling of the paired asset
    // ------------------------------------------------------------------

    /// @notice A dev buy funded in the paired asset makes the launcher pull a token from the creator and
    ///         approve the adapter for it. That token is whatever the creator names as the pair. The launcher
    ///         reads the factory's registry before it touches anything, so a token the factory does not know,
    ///         however it behaves, is never called.
    function test_review_unregisteredPairedAssetIsNeverCalled() public {
        HostileToken hostileToken = new HostileToken(coinLauncher);
        BootrLaunchBase.TokenSettings memory s = _coinSettings(address(hostileToken));
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 1e18);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrCoinLauncher.QuoteNotRegistered.selector, address(hostileToken)));
        coinLauncher.launch(p, s);
        assertEq(hostileToken.calls(), 0, "the token was never called");
        // without a dev buy it is refused the same way
        p = _coinParams(0, 0);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(BootrCoinLauncher.QuoteNotRegistered.selector, address(hostileToken)));
        coinLauncher.launch(p, s);
    }

    /// @notice The paired asset of a dev buy is pulled from the caller and from nobody else. A wallet that left
    ///         the launcher an unlimited approval is not charged for a stranger's launch, and a balance of the
    ///         paired asset that sits on the launcher by mistake is not spent on anyone's dev buy.
    function test_review_devBuyInThePairedAssetSpendsOnlyTheCallersOwn() public {
        // the victim: an earlier creator with an unlimited approval left on the launcher
        address victim = makeAddr("bootr.review.launchers.victim");
        deal(USDC, victim, 5_000e6);
        vm.prank(victim);
        IERC20(USDC).approve(address(coinLauncher), type(uint256).max);
        // a stray balance on the launcher
        deal(USDC, address(coinLauncher), 500e6);

        // the thief has no USDC: the launch reverts, and neither the victim nor the stray balance pays
        BootrLaunchBase.TokenSettings memory s = _coinSettings(USDC);
        s.rewards[0] = BootrLaunchBase.RewardInput({recipient: thief, admin: thief, bps: 10_000});
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 50e6);
        p.salt = _mine(address(coinLauncher), thief, coinLauncher.tokenInitCodeHash(p, s), bytes32(uint256(9)), 0xbbbb);
        vm.startPrank(thief);
        IERC20(USDC).approve(address(coinLauncher), type(uint256).max);
        vm.expectRevert();
        coinLauncher.launch(p, s);
        vm.stopPrank();
        assertEq(IERC20(USDC).balanceOf(victim), 5_000e6, "the victim's USDC is untouched");
        assertEq(IERC20(USDC).balanceOf(address(coinLauncher)), 500e6, "the stray balance is untouched");

        // with USDC of their own the same launch goes through, paid by the caller alone
        deal(USDC, thief, 50e6);
        vm.prank(thief);
        address token = coinLauncher.launch(p, s);
        assertEq(IERC20(USDC).balanceOf(thief), 0, "the caller paid the dev buy");
        assertGt(IERC20(token).balanceOf(thief), 0);
        assertEq(IERC20(USDC).balanceOf(victim), 5_000e6);
        assertEq(IERC20(USDC).balanceOf(address(coinLauncher)), 500e6, "exactly what was pulled was passed on");
        assertEq(IERC20(USDC).allowance(address(coinLauncher), suite.launchBuyAdapter), 0, "no allowance left");
        // the stray balance comes back out through rescue, by the owner only
        vm.prank(thief);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, thief));
        coinLauncher.rescue(USDC, thief, 500e6);
        coinLauncher.rescue(USDC, victim, 500e6);
        assertEq(IERC20(USDC).balanceOf(address(coinLauncher)), 0);
    }

    /// @notice The factory may charge its own native launch fee. The launcher passes it through exactly, in
    ///         each way of funding the dev buy (the factory refuses any other value), it reaches Bootr's
    ///         protocol fee recipient, and a launch signed before the fee existed is stale.
    function test_review_factoryLaunchFeeIsPassedThroughInEveryFundingMode() public {
        BootrLaunchBase.TokenSettings memory signedBefore = _coinSettings(NATIVE);
        vm.prank(factoryOwner);
        ILaunchFactoryOwner(suite.factory).setNativeLaunchFee(0.001 ether);
        BootrCoinLauncher.CoinParams memory stale = _coinParams(0, 0);
        vm.prank(creator);
        vm.expectPartialRevert(ILaunchFactory.StaleConfig.selector);
        coinLauncher.launch{value: 0.001 ether}(stale, signedBefore);

        coinLauncher.setLaunchFee(0.0005 ether);
        vm.prank(creator);
        IERC20(USDC).approve(address(coinLauncher), type(uint256).max);
        // no dev buy; ETH into an ETH pool; ETH into a USDC pool (two hops); USDC into a USDC pool
        address[4] memory quotes = [NATIVE, NATIVE, USDC, USDC];
        uint256[4] memory weiIn = [uint256(0), 0.01 ether, 0.01 ether, 0];
        uint256[4] memory quoteIn = [uint256(0), 0, 0, 50e6];
        for (uint256 i; i < 4; ++i) {
            BootrLaunchBase.TokenSettings memory s = _coinSettings(quotes[i]);
            BootrCoinLauncher.CoinParams memory p = _coinParams(weiIn[i], quoteIn[i]);
            p.salt = _mineCoinSalt(creator, p, s, bytes32(10 + i));
            // one wei short of dev buy + launch fee + the factory's fee
            vm.prank(creator);
            vm.expectRevert(BootrLaunchBase.InsufficientValue.selector);
            coinLauncher.launch{value: weiIn[i] + 0.0015 ether - 1}(p, s);

            uint256 before = creator.balance;
            uint256 protocolBefore = protocolFeeRecipient.balance;
            uint256 platformBefore = platformRecipient.balance;
            vm.prank(creator);
            address token = coinLauncher.launch{value: 1 ether}(p, s);
            assertEq(before - creator.balance, weiIn[i] + 0.0015 ether, "dev buy + both fees, the rest refunded");
            assertEq(protocolFeeRecipient.balance - protocolBefore, 0.001 ether, "the factory's fee is Bootr's");
            assertEq(platformRecipient.balance - platformBefore, 0.0005 ether, "the launch fee is the platform's");
            assertEq(address(coinLauncher).balance, 0);
            assertEq(IERC20(token).balanceOf(address(coinLauncher)), 0);
            assertEq(IERC20(token).balanceOf(creator) > 0, weiIn[i] + quoteIn[i] > 0);
        }
    }

    // ------------------------------------------------------------------
    // What the creator signs is what runs
    // ------------------------------------------------------------------

    /// @notice A creator mines the salt and signs under today's policy. Before the transaction lands the
    ///         factory's owner raises the protocol share to 99% of the tax. The launch reverts `StaleConfig`
    ///         on both launchers; a launch under the policy that was signed keeps what was shown.
    function test_review_policyChangeBetweenSigningAndLaunchReverts() public {
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(20)));
        BootrCoinLauncher.CoinParams memory cp = _coinParams(0, 0);
        BootrLaunchBase.TokenSettings memory cs = _coinSettings(NATIVE);
        cp.salt = _mineCoinSalt(creator, cp, cs, bytes32(uint256(21)));
        uint64 versionWhenSigned = factory.configVersion();
        LaunchSuite.ProtocolFeeConfiguration memory live = factory.taxPolicy().protocolFeeConfiguration;

        LaunchSuite.ProtocolFeeConfiguration memory raised = LaunchSuite.ProtocolFeeConfiguration({
            protocolTaxShare: 99_000_000,
            minimumProtocolFeeRate: live.minimumProtocolFeeRate,
            maximumProtocolFeeRate: 99_000_000,
            protocolFeeRecipient: live.protocolFeeRecipient
        });
        vm.prank(factoryOwner);
        ILaunchFactoryOwner(suite.factory).setProtocolFeeConfiguration(raised);
        uint64 versionAfter = factory.configVersion();
        assertGt(versionAfter, versionWhenSigned, "the factory bumped its config version");

        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.StaleConfig.selector, versionWhenSigned, versionAfter));
        agentLauncher.launch(p, s);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(ILaunchFactory.StaleConfig.selector, versionWhenSigned, versionAfter));
        coinLauncher.launch(cp, cs);
        assertEq(agentLauncher.predictToken(creator, p, s).code.length, 0, "no coin under the raised policy");
        assertEq(agentLauncher.predictKernel(creator, p.salt).code.length, 0, "and no kernel");

        // the numbers go back; that is one more version, so the old signature stays refused
        vm.prank(factoryOwner);
        ILaunchFactoryOwner(suite.factory).setProtocolFeeConfiguration(live);
        vm.prank(creator);
        vm.expectPartialRevert(ILaunchFactory.StaleConfig.selector);
        agentLauncher.launch(p, s);

        // the creator reads the policy again and signs under it: the slots share the 1% that was shown
        s.expectedConfigVersion = factory.configVersion();
        vm.prank(creator);
        (address token,,,) = agentLauncher.launch(p, s);
        _passAntiSnipe();
        (LaunchSuite.Rates memory buy,) = hook.effectiveFeeRates(factory.creatorRights(token).poolId, true);
        assertEq(buy.protocolRate, 500_000 * 1e16, "the protocol: 0.5% of every trade");
        assertEq(buy.creatorRate, 1_000_000 * 1e16, "all slots together: 1% of every trade, as signed");
    }

    /// @notice A stranger who learns the creator's salt deploys the kernel first (the Kernel factory is open to
    ///         anyone). The launch still goes through on the same kernel, with the guardian as its root; and
    ///         the same parameters from another wallet give another coin address, which is not mined.
    function test_review_strangerCanNeitherBlockNorUseTheCreatorsSalt() public {
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.privacy = true;
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(22)));
        address predictedKernel = agentLauncher.predictKernel(creator, p.salt);
        address predictedToken = agentLauncher.predictToken(creator, p, s);

        bytes memory initData = abi.encodeCall(
            IKernel.initialize,
            (KernelLib.validatorId(address(guardian)), address(guardian), bytes(""), hex"00", new bytes[](0))
        );
        vm.prank(stranger);
        address squatted =
            IKernelFactory(KERNEL_FACTORY).createAccount(initData, keccak256(abi.encode(creator, p.salt)));
        assertEq(squatted, predictedKernel, "the stranger deployed the creator's kernel");
        assertFalse(guardian.isRegistered(predictedKernel));

        deal(USDC, stranger, FUEL);
        vm.startPrank(stranger);
        IERC20(USDC).approve(address(agentLauncher), FUEL);
        vm.expectPartialRevert(ILaunchFactory.InvalidTokenAddressSuffix.selector);
        agentLauncher.launch(p, s);
        vm.stopPrank();

        vm.prank(creator);
        (address token, address kernel,,) = agentLauncher.launch(p, s);
        assertEq(kernel, predictedKernel);
        assertEq(token, predictedToken);
        assertEq(IKernel(kernel).rootValidator(), KernelLib.validatorId(address(guardian)));
        assertEq(guardian.agentInfo(kernel).creator, creator);
        assertEq(guardian.agentInfo(kernel).token, token);
        assertEq(hook.poolFeeSlots(factory.creatorRights(token).poolId)[0].recipient, kernel);
        assertEq(agentLauncher.coinCreator(token), creator);
        assertTrue(agentLauncher.wrapperOf(token) != address(0));
    }

    /// @notice Money in and out of one private agent launch with a dev buy and a launch fee: the launcher ends
    ///         with no ETH, no WETH, no USDC and none of the coin; the wrapper call moved nothing; the kernel's
    ///         fee share from the dev buy is claimable as plain ETH by anyone and lands on the kernel.
    function test_review_nothingStaysOnTheLauncherAndTheKernelIsPaidInEth() public {
        agentLauncher.setLaunchFee(0.0005 ether);
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0.5 ether);
        BootrLaunchBase.TokenSettings memory s = _agentSettings(NATIVE);
        s.privacy = true;
        p.salt = _mineAgentSalt(creator, p, s, bytes32(uint256(23)));

        uint256 before = creator.balance;
        uint256 usdcBefore = IERC20(USDC).balanceOf(creator);
        vm.prank(creator);
        (address token, address kernel,,) = agentLauncher.launch{value: 2 ether}(p, s);

        assertEq(before - creator.balance, 0.5 ether + 0.0005 ether, "dev buy + fee, the rest refunded");
        assertEq(platformRecipient.balance, 0.0005 ether);
        assertEq(usdcBefore - IERC20(USDC).balanceOf(creator), FUEL);
        assertEq(IERC20(USDC).balanceOf(kernel), FUEL);
        assertEq(address(agentLauncher).balance, 0);
        assertEq(IERC20(WETH).balanceOf(address(agentLauncher)), 0);
        assertEq(IERC20(USDC).balanceOf(address(agentLauncher)), 0);
        assertEq(IERC20(token).balanceOf(address(agentLauncher)), 0);
        assertGt(IERC20(token).balanceOf(creator), 0);
        address wrapper = agentLauncher.wrapperOf(token);
        assertEq(IERC20(token).balanceOf(wrapper) + IERC20(token).balanceOf(PRIVACY_VAULT), 0, "nothing was wrapped");
        assertEq(wrapper.balance, 0);

        uint256 owed = escrow.owed(kernel, NATIVE);
        assertGt(owed, 0, "the dev buy paid the buy tax: the agent's slot was credited");
        vm.prank(stranger);
        escrow.claimFor(kernel, NATIVE);
        assertEq(kernel.balance, owed);
    }

    // ------------------------------------------------------------------
    // The deploy scripts: ownership is settled before any coin can be launched
    // ------------------------------------------------------------------

    /// @notice Runs `DeployAgentCoinLauncher` against the live agent launcher's gate and guardian and the forked
    ///         factory. The script stops on a factory that is not Bootr's and on one whose default dividend
    ///         exclusions lack the wrapper factory's vault. No launch is possible while the deployer is still
    ///         the owner (the gate is closed); once the admin has accepted, the deployer can change nothing,
    ///         the read-back shows the terms, and the first coin's platform slot pays the recipient given.
    function test_review_agentDeployScript_ownershipIsSettledBeforeTheGateOpens() public {
        ICurrentAgentLauncher live = ICurrentAgentLauncher(LIVE_AGENT_LAUNCHER);
        address liveGate = live.gate();
        address admin = IOwnedLike(liveGate).owner();
        address deployer = makeAddr("bootr.review.launchers.deployer");
        DeployAgentCoinLauncher script = new DeployAgentCoinLauncher();
        DeployAgentCoinLauncher.Params memory params = DeployAgentCoinLauncher.Params({
            deployer: deployer,
            factory: suite.factory,
            admin: admin,
            recipient: platformRecipient,
            current: LIVE_AGENT_LAUNCHER,
            wrapperFactory: WRAPPER_FACTORY,
            agentShareBps: 500,
            platformShareBps: 3000,
            minTaxBps: 10_000,
            maxTaxBps: 50_000,
            maxRewardRows: 5,
            launchFeeWei: live.launchFeeWei()
        });

        // the wrong factory: the suite Bootr's was copied from
        params.factory = SOURCE_FACTORY;
        vm.expectRevert(bytes("not Bootr's launch factory"));
        script.deploy(params);
        params.factory = suite.factory;
        // no admin, no recipient
        params.admin = address(0);
        vm.expectRevert(bytes("AGENT_LAUNCHER_ADMIN is the zero address"));
        script.deploy(params);
        params.admin = admin;
        params.recipient = address(0);
        vm.expectRevert(bytes("AGENT_LAUNCHER_PLATFORM_RECIPIENT is the zero address"));
        script.deploy(params);
        params.recipient = platformRecipient;
        // tax bounds the factory's policy does not admit
        params.maxTaxBps = 100_001;
        vm.expectRevert(bytes("tax bounds outside the factory's policy"));
        script.deploy(params);
        params.maxTaxBps = 50_000;
        // the vault is not a default dividend exclusion: wrapped coins' dividends would be stuck
        uint256 snap = vm.snapshotState();
        vm.prank(factoryOwner);
        factory.setDefaultDividendExclusion(PRIVACY_VAULT, false);
        vm.expectRevert(bytes("the wrapper factory's vault is not a default dividend exclusion of the factory"));
        script.deploy(params);
        vm.revertToState(snap);
        assertEq(vm.getNonce(deployer), 0, "nothing was deployed");

        BootrAgentCoinLauncher launcher = script.deploy(params);

        // step 1 done: deployed, the handover started, the gate untouched
        assertEq(launcher.owner(), deployer, "two-step handover: the deployer until the admin accepts");
        assertEq(launcher.pendingOwner(), admin);
        assertFalse(IBootrLaunchGate(liveGate).launchers(address(launcher)), "the script never touches the gate");

        // while the deployer is the owner no coin can be launched, whatever the deployer sets
        BootrAgentCoinLauncher.LaunchParams memory p = _agentParams(0);
        BootrLaunchBase.TokenSettings memory s = _baseSettings(NATIVE);
        s.privacy = true;
        s.expectedAgentShareBps = 500;
        s.expectedPlatformShareBps = 3000;
        s.maxLaunchFeeWei = launcher.launchFeeWei();
        p.salt = _mine(address(launcher), creator, launcher.tokenInitCodeHash(p, s), bytes32(uint256(30)), 0xbbbb);
        uint256 fee = launcher.launchFeeWei();
        vm.prank(creator);
        IERC20(USDC).approve(address(launcher), type(uint256).max);
        vm.prank(creator);
        vm.expectRevert(IBootrLaunchGate.NotLauncher.selector);
        launcher.launch{value: fee}(p, s);

        // step 2: the admin accepts; the deployer is out for good
        vm.prank(admin);
        launcher.acceptOwnership();
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, deployer);
        vm.startPrank(deployer);
        vm.expectRevert(unauthorized);
        launcher.setAgentDefaults(_agentDefaults());
        vm.expectRevert(unauthorized);
        launcher.setLaunchFee(0);
        vm.expectRevert(unauthorized);
        launcher.setWrapperFactory(address(0));
        vm.expectRevert(unauthorized);
        launcher.setQuoteAllowed(CBBTC, true);
        vm.expectRevert(unauthorized);
        launcher.setDevBuyRoute(USDC, address(0), 0);
        vm.expectRevert(unauthorized);
        launcher.rescue(USDC, thief, 0);
        vm.expectRevert(unauthorized);
        launcher.pause();
        vm.expectRevert(unauthorized);
        launcher.transferOwnership(thief);
        vm.stopPrank();

        // step 3: the read-back the runbook lists
        assertEq(launcher.owner(), admin);
        assertEq(launcher.pendingOwner(), address(0));
        _assertAgentReadBack(launcher, live);

        // step 4: only now the gate's owner opens the gate, and the first coin pays the recipient read back
        vm.prank(admin);
        ILiveGateLike(liveGate).addLauncher(address(launcher));
        vm.prank(creator);
        (address token, address kernel,,) = launcher.launch{value: fee}(p, s);
        LaunchSuite.FeeSlot[] memory slots = hook.poolFeeSlots(factory.creatorRights(token).poolId);
        assertEq(slots[0].recipient, kernel, "the agent's slot");
        assertEq(slots[1].recipient, platformRecipient, "the platform slot pays the recipient given");
        assertEq(slots[1].admin, address(launcher));
        assertEq(platformRecipient.balance, fee, "and so does the launch fee");
        assertTrue(ILiveGuardianLike(live.guardian()).isRegistered(kernel), "registered on the live guardian");
        assertEq(IPrivacyWrapper(launcher.wrapperOf(token)).underlying(), token, "a private launch, on Inco's factory");

        // step 5: the launcher that was live stops taking launches
        address liveOwner = IOwnedLike(LIVE_AGENT_LAUNCHER).owner();
        vm.prank(liveOwner);
        IPausableLike(LIVE_AGENT_LAUNCHER).pause();
        assertTrue(IPausableLike(LIVE_AGENT_LAUNCHER).paused());
    }

    function _assertAgentReadBack(BootrAgentCoinLauncher launcher, ICurrentAgentLauncher live) internal view {
        (
            uint16 agentBps,
            uint16 platformBps,
            address recipient,
            uint256 minFuel,
            uint32 dormancy,
            uint24 lo,
            uint24 hi,
            uint8 rows
        ) = launcher.agentDefaults();
        assertEq(agentBps, 500);
        assertEq(platformBps, 3000);
        assertEq(recipient, platformRecipient, "the recipient given, not one copied from the live launcher");
        (,,, uint256 liveFuel, uint32 liveDormancy,,,) = live.agentDefaults();
        assertEq(minFuel, liveFuel, "the fuel minimum of the live launcher");
        assertEq(dormancy, liveDormancy, "the dormancy period of the live launcher");
        assertEq(lo, 10_000);
        assertEq(hi, 50_000);
        assertEq(rows, 5);
        assertEq(launcher.minPlatformBps(), live.minPlatformBps());
        assertEq(launcher.launchFeeWei(), live.launchFeeWei());
        assertTrue(launcher.allowedQuote(NATIVE) && launcher.allowedQuote(USDC));
        assertFalse(launcher.allowedQuote(CBBTC));
        (address routePool, uint24 routeFee) = launcher.devBuyRoute(USDC);
        assertEq(routePool, WETH_USDC_500);
        assertEq(routeFee, 500);
        assertFalse(launcher.paused());
        assertEq(address(launcher.factory()), suite.factory);
        assertEq(launcher.hook(), suite.hook);
        assertEq(launcher.feeEscrow(), suite.feeEscrow);
        assertEq(launcher.wrapperFactory(), WRAPPER_FACTORY);
        assertEq(address(launcher.gate()), live.gate());
        assertEq(launcher.guardian(), live.guardian());
        assertEq(address(launcher.identityRegistry()), live.identityRegistry());
        assertEq(address(launcher.kernelFactory()), live.kernelFactory());
        assertEq(address(launcher.usdc()), USDC);
        assertEq(address(launcher.uniswapV3Factory()), UNISWAP_V3_FACTORY);
        assertEq(launcher.weth(), WETH);
    }

    /// @notice Runs `DeployCoinLauncher`. The plain launcher has no gate in front of it, so the script leaves it
    ///         paused: no coin can be launched while the deployer is still the owner, and only the admin, after
    ///         accepting, can open it.
    function test_review_coinDeployScript_launcherStaysPausedUntilTheAdminOpensIt() public {
        address admin = makeAddr("bootr.review.launchers.admin");
        address deployer = makeAddr("bootr.review.launchers.deployer");
        DeployCoinLauncher script = new DeployCoinLauncher();
        DeployCoinLauncher.Params memory params = DeployCoinLauncher.Params({
            deployer: deployer,
            factory: suite.factory,
            admin: admin,
            recipient: platformRecipient,
            wrapperFactory: WRAPPER_FACTORY,
            platformShareBps: 2500,
            minPlatformBps: 1000,
            minTaxBps: 10_000,
            maxTaxBps: 50_000,
            maxRewardRows: 6,
            launchFeeWei: 0.0003 ether
        });

        params.factory = SOURCE_FACTORY;
        vm.expectRevert(bytes("not Bootr's launch factory"));
        script.deploy(params);
        params.factory = suite.factory;
        params.admin = address(0);
        vm.expectRevert(bytes("COIN_LAUNCHER_ADMIN is the zero address"));
        script.deploy(params);
        params.admin = admin;
        params.recipient = address(0);
        vm.expectRevert(bytes("COIN_LAUNCHER_PLATFORM_RECIPIENT is the zero address"));
        script.deploy(params);
        params.recipient = platformRecipient;
        uint256 snap = vm.snapshotState();
        vm.prank(factoryOwner);
        factory.setDefaultDividendExclusion(PRIVACY_VAULT, false);
        vm.expectRevert(bytes("the wrapper factory's vault is not a default dividend exclusion of the factory"));
        script.deploy(params);
        // without a wrapper factory there is no vault to check: the script deploys with private launches off
        params.wrapperFactory = address(0);
        assertEq(script.deploy(params).wrapperFactory(), address(0));
        vm.revertToState(snap);
        params.wrapperFactory = WRAPPER_FACTORY;

        BootrCoinLauncher launcher = script.deploy(params);
        assertEq(launcher.owner(), deployer, "two-step handover: the deployer until the admin accepts");
        assertEq(launcher.pendingOwner(), admin);
        assertTrue(launcher.paused(), "paused by the script");

        // while the deployer is the owner no coin can be launched
        BootrCoinLauncher.CoinParams memory p = _coinParams(0, 0);
        BootrLaunchBase.TokenSettings memory s = _baseSettings(NATIVE);
        s.privacy = true;
        s.expectedPlatformShareBps = 2500;
        s.maxLaunchFeeWei = 0.0003 ether;
        p.salt = _mine(address(launcher), creator, launcher.tokenInitCodeHash(p, s), bytes32(uint256(31)), 0xbbbb);
        vm.prank(creator);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        launcher.launch{value: 0.0003 ether}(p, s);
        // the admin cannot open it before accepting
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, admin));
        launcher.unpause();

        vm.prank(admin);
        launcher.acceptOwnership();
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, deployer);
        vm.startPrank(deployer);
        vm.expectRevert(unauthorized);
        launcher.unpause();
        vm.expectRevert(unauthorized);
        launcher.setCoinDefaults(_coinDefaults());
        vm.expectRevert(unauthorized);
        launcher.setLaunchFee(0);
        vm.expectRevert(unauthorized);
        launcher.setWrapperFactory(address(0));
        vm.expectRevert(unauthorized);
        launcher.setQuoteBlocked(NATIVE, true);
        vm.expectRevert(unauthorized);
        launcher.transferOwnership(thief);
        vm.stopPrank();

        // the read-back, then the admin opens it
        (uint16 share, address recipient, uint24 lo, uint24 hi, uint8 rows) = launcher.coinDefaults();
        assertEq(share, 2500);
        assertEq(recipient, platformRecipient);
        assertEq(lo, 10_000);
        assertEq(hi, 50_000);
        assertEq(rows, 6);
        assertEq(launcher.minPlatformBps(), 1000);
        assertEq(launcher.launchFeeWei(), 0.0003 ether);
        (address routePool, uint24 routeFee) = launcher.devBuyRoute(USDC);
        assertEq(routePool, WETH_USDC_500);
        assertEq(routeFee, 500);
        assertEq(address(launcher.factory()), suite.factory);
        assertEq(launcher.hook(), suite.hook);
        assertEq(launcher.feeEscrow(), suite.feeEscrow);
        assertEq(launcher.wrapperFactory(), WRAPPER_FACTORY);
        vm.prank(admin);
        launcher.unpause();

        vm.prank(creator);
        address token = launcher.launch{value: 0.0003 ether}(p, s);
        LaunchSuite.FeeSlot[] memory slots = hook.poolFeeSlots(factory.creatorRights(token).poolId);
        assertEq(slots[0].recipient, platformRecipient, "the platform slot pays the recipient given");
        assertEq(slots[0].weightBps, 2500);
        assertEq(slots[0].admin, address(launcher));
        assertEq(platformRecipient.balance, 0.0003 ether, "and so does the launch fee");
        assertEq(IPrivacyWrapper(launcher.wrapperOf(token)).underlying(), token);
    }

    /// @notice Both scripts read their parameters from the environment through `run()`, and stop when a
    ///         required one is missing. (One test for both: environment variables are shared by every test of
    ///         a run. The sender here is this test contract; with `forge script` it is `--sender`.)
    function test_review_deployScriptsReadTheirParametersFromTheEnvironment() public {
        address admin = makeAddr("bootr.review.launchers.admin");
        vm.setEnv("LAUNCH_FACTORY", vm.toString(suite.factory));
        // The plain launcher's fee is carried over from the live agent launcher: with neither that launcher nor
        // a fee of its own in the environment, the script stops.
        vm.setEnv("COIN_LAUNCHER_ADMIN", vm.toString(admin));
        vm.setEnv("COIN_LAUNCHER_PLATFORM_RECIPIENT", vm.toString(platformRecipient));
        DeployCoinLauncher coinScript = new DeployCoinLauncher();
        vm.expectRevert();
        coinScript.run();
        vm.setEnv("CURRENT_AGENT_LAUNCHER", vm.toString(address(0xdead)));
        vm.expectRevert(bytes("CURRENT_AGENT_LAUNCHER has no code"));
        coinScript.run();
        vm.setEnv("CURRENT_AGENT_LAUNCHER", vm.toString(LIVE_AGENT_LAUNCHER));
        vm.setEnv("AGENT_LAUNCHER_PLATFORM_RECIPIENT", vm.toString(platformRecipient));
        DeployAgentCoinLauncher agentScript = new DeployAgentCoinLauncher();
        // the admin has no default
        vm.expectRevert();
        agentScript.run();
        vm.setEnv("AGENT_LAUNCHER_ADMIN", vm.toString(admin));
        BootrAgentCoinLauncher agent = agentScript.run();
        assertEq(agent.owner(), address(this), "the sender deployed it");
        assertEq(agent.pendingOwner(), admin, "admin from the environment");
        assertEq(address(agent.factory()), suite.factory, "factory from the environment");
        (uint16 agentBps, uint16 platformBps, address recipient,,,,,) = agent.agentDefaults();
        assertEq(agentBps, 500, "default");
        assertEq(platformBps, 3000, "default");
        assertEq(recipient, platformRecipient, "recipient from the environment");
        assertEq(agent.wrapperFactory(), WRAPPER_FACTORY, "Inco's wrapper factory by default");
        assertEq(agent.launchFeeWei(), ICurrentAgentLauncher(LIVE_AGENT_LAUNCHER).launchFeeWei());

        // The plain launcher with nothing but the required variables: the live agent launcher's terms (the
        // owner's decision of 2026-12-02), read here from that launcher on chain.
        (, uint16 livePlatformBps,,,, uint24 liveMinTax, uint24 liveMaxTax,) =
            ICurrentAgentLauncher(LIVE_AGENT_LAUNCHER).agentDefaults();
        uint256 liveFee = ICurrentAgentLauncher(LIVE_AGENT_LAUNCHER).launchFeeWei();
        BootrCoinLauncher coin = coinScript.run();
        assertEq(coin.owner(), address(this));
        assertEq(coin.pendingOwner(), admin);
        assertTrue(coin.paused());
        (uint16 share, address coinRecipient, uint24 minTax, uint24 maxTax, uint8 rows) = coin.coinDefaults();
        assertEq(share, 3000, "default share");
        assertEq(share, livePlatformBps, "which is the live agent launcher's");
        assertEq(coinRecipient, platformRecipient);
        assertEq(minTax, 10_000, "default: 1%");
        assertEq(maxTax, 50_000, "default: 5%");
        assertEq(minTax, liveMinTax, "the live agent launcher's lower tax bound");
        assertEq(maxTax, liveMaxTax, "the live agent launcher's upper tax bound");
        assertEq(rows, 6, "default");
        assertEq(coin.minPlatformBps(), 1000, "default floor");
        assertEq(coin.minPlatformBps(), ICurrentAgentLauncher(LIVE_AGENT_LAUNCHER).minPlatformBps(), "the live floor");
        assertEq(coin.launchFeeWei(), liveFee, "the fee carried over from the live agent launcher");
        assertEq(coinScript.launchFeeFromEnvironment(), liveFee);
        assertEq(coin.wrapperFactory(), WRAPPER_FACTORY, "Inco's wrapper factory by default");

        // every one of them can be given instead
        vm.setEnv("COIN_LAUNCHER_LAUNCH_FEE_WEI", "300000000000000");
        vm.setEnv("COIN_LAUNCHER_PLATFORM_SHARE_BPS", "2500");
        vm.setEnv("WRAPPER_FACTORY", vm.toString(address(0)));
        coin = coinScript.run();
        assertEq(coin.owner(), address(this));
        assertEq(coin.pendingOwner(), admin);
        assertTrue(coin.paused());
        (share, coinRecipient,,, rows) = coin.coinDefaults();
        assertEq(share, 2500, "share from the environment");
        assertEq(coinRecipient, platformRecipient);
        assertEq(rows, 6, "default");
        assertEq(coin.launchFeeWei(), 0.0003 ether, "fee from the environment");
        assertEq(coin.wrapperFactory(), address(0), "WRAPPER_FACTORY=0x0 deploys with private launches off");
        // a fee of 0 given in the environment means no fee, not the default, and the live launcher is not read
        vm.setEnv("COIN_LAUNCHER_LAUNCH_FEE_WEI", "0");
        vm.setEnv("CURRENT_AGENT_LAUNCHER", vm.toString(address(0xdead)));
        assertEq(coinScript.run().launchFeeWei(), 0, "an explicit 0 is no launch fee");
        // a share the launcher refuses still stops the script (above the 50% cap)
        vm.setEnv("COIN_LAUNCHER_PLATFORM_SHARE_BPS", "5001");
        vm.expectRevert();
        coinScript.run();
        console2.log("BootrAgentCoinLauncher by the script:", address(agent));
        console2.log("BootrCoinLauncher by the script:     ", address(coin));
    }
}
