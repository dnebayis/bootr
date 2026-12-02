// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";

import {BootrCoinLauncher} from "../src/BootrCoinLauncher.sol";
import {ILaunchFactory, ILaunchHook, IUniswapV3PoolFactory, LaunchSuite} from "../src/interfaces/ILaunchFactory.sol";
import {IPrivacyWrapperFactory} from "../src/interfaces/IPrivacyWrapper.sol";

/// @dev The launch-buy adapter: the Uniswap v3 factory whose pools it admits as a first hop.
interface ICoinLaunchBuyAdapterLike {
    function uniswapV3Factory() external view returns (address);
}

/// @dev The agent launcher that is live today, as this script reads it: the launch fee that is carried over.
interface ICurrentAgentLauncherFee {
    function launchFeeWei() external view returns (uint256);
}

/// @notice Deploys `BootrCoinLauncher`, the launcher for coins without an agent, against Bootr's launch factory
///         (docs/design/private-launches.md sections 2.4 and 8 step 3), with
///         - the platform's locked share of the pool left after the protocol share and its floor, the platform
///           recipient, each side's tax between 1% and 5%, up to six creator rows;
///         - the flat launch fee;
///         - the USDC dev-buy route through Uniswap v3 WETH/USDC 0.05% (dev buys funded in the paired asset
///           itself need no route);
///         - Inco's wrapper factory for private launches (`WRAPPER_FACTORY`; the zero address deploys with
///           private launches off);
///         then pauses the launcher and starts the two-step handover to the admin (`transferOwnership`).
///
///         Paired assets need no set-up: the launcher admits whatever the factory has registered.
///
///         Terms. By the owner's decision of 2026-12-02 the plain launcher starts with the terms of the agent
///         launcher that is live today, and those are the defaults: the platform's share 3000 bps (30%) with a
///         floor of 1000 bps, each side's tax between 1% and 5%, and the launch fee that launcher charges at the
///         time the script runs (`CURRENT_AGENT_LAUNCHER.launchFeeWei()`, 0.0005 ether on 2026-12-02). A value
///         given in the environment replaces its default; a launch fee given there, 0 included, is taken as it
///         is and `CURRENT_AGENT_LAUNCHER` is then not read.
///
///         The script reads the factory first and stops if it is not Bootr's (the address suffix), if its
///         policy does not admit the tax bounds, if the launch-buy adapter's Uniswap v3 factory is not the one
///         the launcher is given, or if the wrapper factory's vault is not among the factory's default dividend
///         exclusions.
///
///         Ownership. This launcher has no gate in front of it, and the deployer is its owner until the admin
///         calls `acceptOwnership()`. So the script leaves it paused: no coin can be launched while the deployer
///         could still change the platform share, the recipient or the fee. The order is: (1) this script,
///         (2) the admin calls `acceptOwnership()`, (3) read back `owner() == admin` and the configuration,
///         (4) only then the admin calls `unpause()`.
///
///         The platform recipient is frozen into every coin's platform slot (the slot's admin is the launcher,
///         which exposes no way to change it), so it should be a wallet whose signers can rotate.
///
///         The variables that set this launcher's own terms carry its name, so that a value exported for
///         another launcher's script is never picked up here by accident.
///
///         Simulate (nothing is sent without --broadcast, and this script has never been broadcast):
///           forge script script/DeployCoinLauncher.s.sol --rpc-url $BASE_RPC_URL --sender <deployer>
///
/// Env:
///   LAUNCH_FACTORY                    required: Bootr's launch factory
///   COIN_LAUNCHER_ADMIN               required: the final owner of the launcher
///   COIN_LAUNCHER_PLATFORM_RECIPIENT  required: the platform slot's recipient of every coin and the launch fee's
///                                     recipient
///   COIN_LAUNCHER_PLATFORM_SHARE_BPS  default 3000: the platform's locked share (1 to 5000)
///   COIN_LAUNCHER_LAUNCH_FEE_WEI      default: CURRENT_AGENT_LAUNCHER.launchFeeWei(); the flat launch fee (0 for
///                                     none, at most 0.05 ether)
///   CURRENT_AGENT_LAUNCHER            required unless COIN_LAUNCHER_LAUNCH_FEE_WEI is given: the agent launcher
///                                     live today, whose launch fee is carried over
///   COIN_LAUNCHER_MIN_PLATFORM_BPS    default 1000: the floor under later changes of the share
///   WRAPPER_FACTORY                   default: Inco's cToken WrapperFactory on Base; 0x0 deploys with privacy off
///   COIN_LAUNCHER_MIN_TAX_BPS / COIN_LAUNCHER_MAX_TAX_BPS  default 10_000 / 50_000 (1% / 5%, hundredths of a bip)
///   COIN_LAUNCHER_MAX_REWARD_ROWS     default 6
contract DeployCoinLauncher is Script {
    struct Params {
        address deployer;
        address factory;
        address admin;
        address recipient;
        address wrapperFactory;
        uint16 platformShareBps;
        uint16 minPlatformBps;
        uint24 minTaxBps;
        uint24 maxTaxBps;
        uint8 maxRewardRows;
        uint256 launchFeeWei;
    }

    // Base mainnet infrastructure that does not depend on the factory.
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    // Uniswap v3 on Base: the factory the launch-buy adapter accepts, and its WETH/USDC 0.05% pool.
    address constant UNISWAP_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant WETH_USDC_500 = 0xd0b53D9277642d899DF5C87A3966A349A798F224;
    uint24 constant WETH_USDC_FEE = 500;
    /// @dev Inco's cToken WrapperFactory on Base (docs/research/private-launches-2026-12.md).
    address public constant INCO_WRAPPER_FACTORY = 0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8;
    /// @dev The platform's share of the agent launcher that is live today (`agentDefaults().platformShareBps`).
    uint16 public constant DEFAULT_PLATFORM_SHARE_BPS = 3000;

    function run() external returns (BootrCoinLauncher) {
        require(msg.sender != DEFAULT_SENDER, "pass --sender <deployer>");
        return deploy(
            Params({
                deployer: msg.sender,
                factory: vm.envAddress("LAUNCH_FACTORY"),
                admin: vm.envAddress("COIN_LAUNCHER_ADMIN"),
                recipient: vm.envAddress("COIN_LAUNCHER_PLATFORM_RECIPIENT"),
                wrapperFactory: vm.envOr("WRAPPER_FACTORY", INCO_WRAPPER_FACTORY),
                platformShareBps: uint16(
                    vm.envOr("COIN_LAUNCHER_PLATFORM_SHARE_BPS", uint256(DEFAULT_PLATFORM_SHARE_BPS))
                ),
                minPlatformBps: uint16(vm.envOr("COIN_LAUNCHER_MIN_PLATFORM_BPS", uint256(1000))),
                minTaxBps: uint24(vm.envOr("COIN_LAUNCHER_MIN_TAX_BPS", uint256(10_000))),
                maxTaxBps: uint24(vm.envOr("COIN_LAUNCHER_MAX_TAX_BPS", uint256(50_000))),
                maxRewardRows: uint8(vm.envOr("COIN_LAUNCHER_MAX_REWARD_ROWS", uint256(6))),
                launchFeeWei: launchFeeFromEnvironment()
            })
        );
    }

    /// @notice The launch fee `run()` deploys with: `COIN_LAUNCHER_LAUNCH_FEE_WEI` when it is given (0 included),
    ///         otherwise the fee the agent launcher live today charges (`CURRENT_AGENT_LAUNCHER`, required then).
    function launchFeeFromEnvironment() public view returns (uint256) {
        if (vm.envExists("COIN_LAUNCHER_LAUNCH_FEE_WEI")) return vm.envUint("COIN_LAUNCHER_LAUNCH_FEE_WEI");
        address current = vm.envAddress("CURRENT_AGENT_LAUNCHER");
        require(current.code.length != 0, "CURRENT_AGENT_LAUNCHER has no code");
        return ICurrentAgentLauncherFee(current).launchFeeWei();
    }

    function deploy(Params memory p) public returns (BootrCoinLauncher launcher) {
        require(block.chainid == 8453, "Base mainnet only");
        require(p.deployer != address(0), "deployer is the zero address");
        require(p.admin != address(0), "COIN_LAUNCHER_ADMIN is the zero address");
        require(p.recipient != address(0), "COIN_LAUNCHER_PLATFORM_RECIPIENT is the zero address");

        _checkFactory(ILaunchFactory(p.factory), p.minTaxBps, p.maxTaxBps, p.wrapperFactory);

        vm.startBroadcast(p.deployer);
        launcher = new BootrCoinLauncher(
            p.deployer,
            p.factory,
            WETH,
            UNISWAP_V3_FACTORY,
            p.wrapperFactory,
            BootrCoinLauncher.CoinDefaults({
                platformShareBps: p.platformShareBps,
                platformRecipient: p.recipient,
                minTaxBps: p.minTaxBps,
                maxTaxBps: p.maxTaxBps,
                maxRewardRows: p.maxRewardRows
            }),
            p.minPlatformBps
        );
        launcher.setDevBuyRoute(USDC, WETH_USDC_500, WETH_USDC_FEE);
        if (p.launchFeeWei > 0) launcher.setLaunchFee(p.launchFeeWei);
        launcher.pause();
        if (p.admin != p.deployer) launcher.transferOwnership(p.admin);
        vm.stopBroadcast();

        _log(launcher, p);
    }

    /// @dev The factory must be Bootr's and must admit what the launcher will send.
    function _checkFactory(ILaunchFactory factory, uint24 minTaxBps, uint24 maxTaxBps, address wrapperFactory)
        internal
        view
    {
        require(address(factory).code.length != 0, "LAUNCH_FACTORY has no code");
        require(factory.TOKEN_ADDRESS_SUFFIX() == LaunchSuite.TOKEN_ADDRESS_SUFFIX, "not Bootr's launch factory");
        address hook = factory.hook();
        require(ILaunchHook(hook).factory() == address(factory), "the hook is not wired to the factory");
        require(ILaunchHook(hook).feeEscrow() != address(0), "the hook has no fee escrow");
        LaunchSuite.TaxFeeBounds memory b = factory.taxPolicy().taxFeeBounds;
        uint32 lo = uint32(minTaxBps) * 100;
        uint32 hi = uint32(maxTaxBps) * 100;
        require(
            lo >= b.minimumBuyTaxRate && hi <= b.maximumBuyTaxRate && lo >= b.minimumSellTaxRate
                && hi <= b.maximumSellTaxRate,
            "tax bounds outside the factory's policy"
        );
        require(
            IUniswapV3PoolFactory(UNISWAP_V3_FACTORY).getPool(WETH, USDC, WETH_USDC_FEE) == WETH_USDC_500,
            "WETH/USDC 0.05% pool moved"
        );
        address adapter = factory.launchBuyAdapter();
        require(adapter != address(0), "the factory has no launch-buy adapter");
        require(
            ICoinLaunchBuyAdapterLike(adapter).uniswapV3Factory() == UNISWAP_V3_FACTORY,
            "the launch-buy adapter's Uniswap v3 factory is another one"
        );
        if (wrapperFactory != address(0)) {
            address vault = IPrivacyWrapperFactory(wrapperFactory).commonVault();
            address[] memory excluded = factory.defaultDividendExclusions();
            bool found;
            for (uint256 i; i < excluded.length; ++i) {
                if (excluded[i] == vault) found = true;
            }
            require(found, "the wrapper factory's vault is not a default dividend exclusion of the factory");
        }
    }

    function _log(BootrCoinLauncher launcher, Params memory p) internal view {
        ILaunchFactory factory = launcher.factory();
        console2.log("chainId                 ", block.chainid);
        console2.log("BootrCoinLauncher       ", address(launcher));
        console2.log("launch factory          ", address(factory));
        console2.log("hook                    ", launcher.hook());
        console2.log("fee escrow              ", launcher.feeEscrow());
        console2.log("wrapper factory         ", launcher.wrapperFactory());
        console2.log("platformShareBps        ", p.platformShareBps);
        console2.log("minPlatformBps          ", launcher.minPlatformBps());
        console2.log("platformRecipient       ", p.recipient);
        console2.log("tax bounds (1e6 = 100%) ", p.minTaxBps, p.maxTaxBps);
        console2.log("maxRewardRows           ", p.maxRewardRows);
        console2.log("pairs                   ", "every pair the factory has registered");
        console2.log("launchFeeWei            ", launcher.launchFeeWei());
        console2.log("owner now               ", launcher.owner());
        console2.log("pending owner           ", launcher.pendingOwner());
        console2.log("simulation block        ", block.number);
        console2.log("factory configVersion   ", factory.configVersion());
        console2.log("factory launches open   ", factory.launchCreationEnabled());
        console2.log("protocol fee recipient  ", factory.taxPolicy().protocolFeeConfiguration.protocolFeeRecipient);
        if (p.recipient.code.length == 0) {
            console2.log(
                "NOTE: the platform recipient has no code: a plain key, frozen into every coin's platform slot"
            );
        }
        if (p.wrapperFactory == address(0)) {
            console2.log("NOTE: no wrapper factory: private launches are off until the owner calls setWrapperFactory");
        }
        console2.log("paused                  ", launcher.paused());
        console2.log("NEXT, in this order (the launcher is paused until step 3):");
        if (p.admin != p.deployer) {
            console2.log("  1. admin: cast send <launcher> 'acceptOwnership()'");
        } else {
            console2.log("  1. (the deployer is the admin: nothing to accept)");
        }
        console2.log("  2. read back: owner() == admin, pendingOwner() == 0, coinDefaults(), minPlatformBps(),");
        console2.log(
            "     launchFeeWei(), devBuyRoute(USDC), wrapperFactory(), factory(), hook(), feeEscrow(), paused()"
        );
        console2.log("  3. admin: cast send <launcher> 'unpause()'");
    }
}
