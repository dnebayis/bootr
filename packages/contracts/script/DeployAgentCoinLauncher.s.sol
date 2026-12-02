// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";

import {BootrAgentCoinLauncher} from "../src/BootrAgentCoinLauncher.sol";
import {IBootrLaunchGate} from "../src/interfaces/IBootrLaunchGate.sol";
import {ILaunchFactory, ILaunchHook, IUniswapV3PoolFactory, LaunchSuite} from "../src/interfaces/ILaunchFactory.sol";
import {IPrivacyWrapperFactory} from "../src/interfaces/IPrivacyWrapper.sol";

/// @dev The agent launcher that is live today, as this script reads it: the stack it launches into and the
///      numbers that are carried over.
interface ICurrentAgentLauncher {
    function gate() external view returns (address);
    function guardian() external view returns (address);
    function identityRegistry() external view returns (address);
    function kernelFactory() external view returns (address);
    function usdc() external view returns (address);
    function minPlatformBps() external view returns (uint16);
    function launchFeeWei() external view returns (uint256);
    function agentDefaults()
        external
        view
        returns (
            uint16 agentShareBps,
            uint16 platformShareBps,
            address platformRecipient,
            uint256 minFuelUsdc,
            uint32 dormancyPeriod,
            uint24 minTaxBps,
            uint24 maxTaxBps,
            uint8 maxRewardRows
        );
}

/// @dev The launch-buy adapter: the Uniswap v3 factory whose pools it admits as a first hop.
interface ILaunchBuyAdapterLike {
    function uniswapV3Factory() external view returns (address);
}

/// @notice Deploys `BootrAgentCoinLauncher` against Bootr's launch factory (docs/design/private-launches.md
///         sections 2.4 and 8 step 3) and the live guardian, gate, identity registry and kernel factory, which
///         it reads from the agent launcher that is live today (`CURRENT_AGENT_LAUNCHER`), with
///         - the agent defaults: agent 5% and platform 30% of the pool left after the protocol share, each
///           side's tax between 1% and 5%, up to five creator rows, the platform recipient given, the minimum
///           fuel and dormancy period of the current launcher;
///         - `minPlatformBps` and the launch fee copied from the current launcher;
///         - the paired-asset allow-list: native ETH and Base USDC;
///         - the USDC dev-buy route through Uniswap v3 WETH/USDC 0.05%;
///         - Inco's wrapper factory for private launches (`WRAPPER_FACTORY`; the zero address deploys with
///           private launches off);
///         then starts the two-step handover to the admin (`transferOwnership`).
///
///         Nothing here names the factory: `LAUNCH_FACTORY` is required, and the hook and the fee escrow are
///         read from it by the launcher's constructor. The script reads the factory first and stops if it is
///         not Bootr's (the address suffix), if its policy does not admit the tax bounds or a pair, if the
///         launch-buy adapter's Uniswap v3 factory is not the one the launcher is given, or if the wrapper
///         factory's vault is not among the factory's default dividend exclusions (coins launched before that
///         exclusion would pay the dividends of wrapped coins to the vault, where nobody can claim them).
///
///         Ownership. The deployer is the launcher's owner until the admin calls `acceptOwnership()`. The
///         script never touches the gate, and every launch reverts `NotLauncher` until the gate's owner adds
///         the launcher, so the order that leaves the deployer no coin to touch is: (1) this script, (2) the
///         admin calls `acceptOwnership()`, (3) read back `owner() == admin` and the configuration, (4) only
///         then `gate.addLauncher(launcher)`, (5) `pause()` on the current launcher. The admin has no default
///         for that reason.
///
///         The platform recipient is frozen into every coin's platform slot (the slot's admin is the launcher,
///         which exposes no way to change it), so it should be a wallet whose signers can rotate.
///
///         The variables that set this launcher's own terms carry its name, so that a value exported for
///         another launcher's script is never picked up here by accident.
///
///         Simulate (nothing is sent without --broadcast, and this script has never been broadcast):
///           forge script script/DeployAgentCoinLauncher.s.sol --rpc-url $BASE_RPC_URL --sender <deployer>
///
/// Env:
///   LAUNCH_FACTORY                     required: Bootr's launch factory
///   AGENT_LAUNCHER_ADMIN               required: the final owner of the launcher (the guardian and gate owner)
///   AGENT_LAUNCHER_PLATFORM_RECIPIENT  required: the platform slot's recipient of every coin and the launch
///                                      fee's recipient
///   CURRENT_AGENT_LAUNCHER             required: the agent launcher live today (guardian, gate, identity, kernel
///                                      factory, USDC, fuel minimum, dormancy period, minPlatformBps, launch fee)
///   WRAPPER_FACTORY                    default: Inco's cToken WrapperFactory on Base; 0x0 deploys with privacy off
///   AGENT_LAUNCHER_AGENT_SHARE_BPS     default 500 (5%, the floor)
///   AGENT_LAUNCHER_PLATFORM_SHARE_BPS  default 3000 (30%)
///   AGENT_LAUNCHER_MIN_TAX_BPS / AGENT_LAUNCHER_MAX_TAX_BPS  default 10_000 / 50_000 (1% / 5%, hundredths of a bip)
///   AGENT_LAUNCHER_MAX_REWARD_ROWS     default 5
///   AGENT_LAUNCHER_LAUNCH_FEE_WEI      default: CURRENT_AGENT_LAUNCHER.launchFeeWei()
contract DeployAgentCoinLauncher is Script {
    struct Params {
        address deployer;
        address factory;
        address admin;
        address recipient;
        address current;
        address wrapperFactory;
        uint16 agentShareBps;
        uint16 platformShareBps;
        uint24 minTaxBps;
        uint24 maxTaxBps;
        uint8 maxRewardRows;
        uint256 launchFeeWei;
    }

    // Base mainnet infrastructure that does not depend on the factory.
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant NATIVE = address(0);
    // Uniswap v3 on Base: the factory the launch-buy adapter accepts, and its WETH/USDC 0.05% pool.
    address constant UNISWAP_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant WETH_USDC_500 = 0xd0b53D9277642d899DF5C87A3966A349A798F224;
    uint24 constant WETH_USDC_FEE = 500;
    /// @dev Inco's cToken WrapperFactory on Base (docs/research/private-launches-2026-12.md).
    address public constant INCO_WRAPPER_FACTORY = 0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8;

    function run() external returns (BootrAgentCoinLauncher) {
        require(msg.sender != DEFAULT_SENDER, "pass --sender <deployer>");
        ICurrentAgentLauncher current = ICurrentAgentLauncher(vm.envAddress("CURRENT_AGENT_LAUNCHER"));
        return deploy(
            Params({
                deployer: msg.sender,
                factory: vm.envAddress("LAUNCH_FACTORY"),
                // both required: no default to the deployer, no recipient copied from the current launcher
                admin: vm.envAddress("AGENT_LAUNCHER_ADMIN"),
                recipient: vm.envAddress("AGENT_LAUNCHER_PLATFORM_RECIPIENT"),
                current: address(current),
                wrapperFactory: vm.envOr("WRAPPER_FACTORY", INCO_WRAPPER_FACTORY),
                agentShareBps: uint16(vm.envOr("AGENT_LAUNCHER_AGENT_SHARE_BPS", uint256(500))),
                platformShareBps: uint16(vm.envOr("AGENT_LAUNCHER_PLATFORM_SHARE_BPS", uint256(3000))),
                minTaxBps: uint24(vm.envOr("AGENT_LAUNCHER_MIN_TAX_BPS", uint256(10_000))),
                maxTaxBps: uint24(vm.envOr("AGENT_LAUNCHER_MAX_TAX_BPS", uint256(50_000))),
                maxRewardRows: uint8(vm.envOr("AGENT_LAUNCHER_MAX_REWARD_ROWS", uint256(5))),
                launchFeeWei: vm.envOr("AGENT_LAUNCHER_LAUNCH_FEE_WEI", current.launchFeeWei())
            })
        );
    }

    function deploy(Params memory p) public returns (BootrAgentCoinLauncher launcher) {
        require(block.chainid == 8453, "Base mainnet only");
        require(p.deployer != address(0), "deployer is the zero address");
        require(p.admin != address(0), "AGENT_LAUNCHER_ADMIN is the zero address");
        require(p.recipient != address(0), "AGENT_LAUNCHER_PLATFORM_RECIPIENT is the zero address");
        ICurrentAgentLauncher current = ICurrentAgentLauncher(p.current);
        require(current.usdc() == USDC, "the current launcher's USDC is not Base USDC");
        require(IBootrLaunchGate(current.gate()).guardian() == current.guardian(), "the gate is not the guardian's");
        BootrAgentCoinLauncher.AgentDefaults memory d = _defaults(p, current);

        _checkFactory(ILaunchFactory(p.factory), d.minTaxBps, d.maxTaxBps, p.wrapperFactory);

        vm.startBroadcast(p.deployer);
        launcher = new BootrAgentCoinLauncher(
            p.deployer,
            BootrAgentCoinLauncher.Deps({
                factory: p.factory,
                weth: WETH,
                uniswapV3Factory: UNISWAP_V3_FACTORY,
                wrapperFactory: p.wrapperFactory,
                usdc: USDC,
                identityRegistry: current.identityRegistry(),
                kernelFactory: current.kernelFactory(),
                guardian: current.guardian(),
                gate: current.gate()
            }),
            d,
            current.minPlatformBps()
        );
        launcher.setQuoteAllowed(NATIVE, true);
        launcher.setQuoteAllowed(USDC, true);
        launcher.setDevBuyRoute(USDC, WETH_USDC_500, WETH_USDC_FEE);
        if (p.launchFeeWei > 0) launcher.setLaunchFee(p.launchFeeWei);
        if (p.admin != p.deployer) launcher.transferOwnership(p.admin);
        vm.stopBroadcast();

        _log(launcher, p, d);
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
        (bool ethRegistered,,) = factory.quoteConfig(NATIVE);
        (bool usdcRegistered,,) = factory.quoteConfig(USDC);
        require(ethRegistered && usdcRegistered, "ETH or USDC is not a registered pair");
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
            ILaunchBuyAdapterLike(adapter).uniswapV3Factory() == UNISWAP_V3_FACTORY,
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

    /// @dev The agent defaults: shares, tax bounds and rows as given, the platform recipient given, the fuel
    ///      minimum and dormancy period of the current launcher.
    function _defaults(Params memory p, ICurrentAgentLauncher current)
        internal
        view
        returns (BootrAgentCoinLauncher.AgentDefaults memory)
    {
        (,,, uint256 minFuelUsdc, uint32 dormancyPeriod,,,) = current.agentDefaults();
        return BootrAgentCoinLauncher.AgentDefaults({
            agentShareBps: p.agentShareBps,
            platformShareBps: p.platformShareBps,
            platformRecipient: p.recipient,
            minFuelUsdc: minFuelUsdc,
            dormancyPeriod: dormancyPeriod,
            minTaxBps: p.minTaxBps,
            maxTaxBps: p.maxTaxBps,
            maxRewardRows: p.maxRewardRows
        });
    }

    function _log(BootrAgentCoinLauncher launcher, Params memory p, BootrAgentCoinLauncher.AgentDefaults memory d)
        internal
        view
    {
        ILaunchFactory factory = launcher.factory();
        console2.log("chainId                 ", block.chainid);
        console2.log("BootrAgentCoinLauncher  ", address(launcher));
        console2.log("launch factory          ", address(factory));
        console2.log("hook                    ", launcher.hook());
        console2.log("fee escrow              ", launcher.feeEscrow());
        console2.log("wrapper factory         ", launcher.wrapperFactory());
        console2.log("current agent launcher  ", p.current);
        console2.log("gate                    ", address(launcher.gate()));
        console2.log("guardian                ", launcher.guardian());
        console2.log("agentShareBps           ", d.agentShareBps);
        console2.log("platformShareBps        ", d.platformShareBps);
        console2.log("platformRecipient       ", d.platformRecipient);
        console2.log("minFuelUsdc             ", d.minFuelUsdc);
        console2.log("dormancyPeriod          ", d.dormancyPeriod);
        console2.log("tax bounds (1e6 = 100%) ", d.minTaxBps, d.maxTaxBps);
        console2.log("maxRewardRows           ", d.maxRewardRows);
        console2.log("agent pairs             ", "native ETH, USDC");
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
        console2.log("NEXT, in this order (launches revert NotLauncher until step 3):");
        if (p.admin != p.deployer) {
            console2.log("  1. admin: cast send <launcher> 'acceptOwnership()'");
        } else {
            console2.log("  1. (the deployer is the admin: nothing to accept)");
        }
        console2.log("  2. read back: owner() == admin, pendingOwner() == 0, agentDefaults(), minPlatformBps(),");
        console2.log("     launchFeeWei(), allowedQuote(0x0), allowedQuote(USDC), devBuyRoute(USDC), wrapperFactory(),");
        console2.log("     factory(), hook(), feeEscrow(), paused()");
        console2.log("  3. gate owner: cast send <gate> 'addLauncher(address)' <launcher>");
        console2.log("  4. owner of the current agent launcher: cast send <current launcher> 'pause()'");
    }
}
