// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {AgentGuardian} from "../../src/AgentGuardian.sol";
import {BootrAgentCoinLauncher} from "../../src/BootrAgentCoinLauncher.sol";
import {BootrCoinLauncher} from "../../src/BootrCoinLauncher.sol";
import {BootrLaunchBase} from "../../src/BootrLaunchBase.sol";
import {BootrLaunchGate} from "../../src/BootrLaunchGate.sol";
import {
    ILaunchDividend,
    ILaunchFactory,
    ILaunchFeeEscrow,
    ILaunchHook,
    LaunchSuite
} from "../../src/interfaces/ILaunchFactory.sol";
import {IPrivacyWrapperFactory} from "../../src/interfaces/IPrivacyWrapper.sol";
import {IPermit2, IUniversalRouter, IV4Router, PoolKey, V4Constants} from "../../src/interfaces/IUniswapV4.sol";

/// @dev The owner-only functions of the launch factory that the fork tests call as the factory's owner.
interface ILaunchFactoryOwner {
    function acceptOwnership() external;
    function setLaunchCreationEnabled(bool creationEnabled) external;
    function setTickSpacing(int24 newTickSpacing) external;
    function setProtocolFeeConfiguration(LaunchSuite.ProtocolFeeConfiguration calldata configuration) external;
    function unregisterQuote(address quoteToken) external;
    function setNativeLaunchFee(uint256 newNativeLaunchFee) external;
}

/// @notice Stands up Bootr's whole launch stack on a Base mainnet fork for the fork tests of the two launchers.
///
///         The launch factory suite is not compiled here. It is created from the artifacts of
///         `packages/launch-factory/out`: the bytecode that package's `scripts/verify-bytecode.mjs` proves
///         equal to the suite live on Base apart from the `0xbbbb` suffix. The fixture loads that package's
///         compiled deploy script (`DeployLaunchFactory`), links it against a `TaxLaunchOperations` library it
///         deploys from the same artifacts, and calls its `deploy(Params)`: the same code path
///         `forge script` runs (the hook at a mined address, the wiring, the six default dividend exclusions,
///         all 457 pairs). The launchers are this package's own build, so each side runs the bytecode that
///         would be deployed, and neither package compiles the other's sources against its own libraries.
///
///         Needs `packages/launch-factory` built first (from that directory: `pnpm run setup`, `forge build`).
///
///         RPC: `BASE_RPC_URL`, or a public endpoint. As in `packages/launch-factory`'s own fork test, the fork
///         is pinned to a recent round block so that every test of a run shares one fetched state and forge
///         keeps it on disk; `LAUNCH_FACTORY_FORK_BLOCK` pins another block.
///
///         Stock pairs. The stock tokens are Base-native tokens: their code is the single byte 0xef and the
///         chain itself answers calls to them. Stock `forge` cannot run them, so there a coin can be launched
///         against one (a launch never calls the paired token) but not traded. `base-forge`, Base's build of
///         forge, runs them: with it the stock pair is traded end to end (`_runsNativeTokens`, `_giveStock`).
abstract contract LaunchSuiteFixture is Test {
    // --- the suite's artifacts ---
    string constant SUITE_OUT = "../launch-factory/out/";
    string constant SUITE_LIBRARY = "src/tax/TaxLaunchOperations.sol:TaxLaunchOperations";

    // --- Base mainnet ---
    address constant POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address constant AAPL = 0xb200000000000000000000C2e324d24d7eEcd1fb; // AAPLc, a Base-native stock token
    address constant UNISWAP_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant WETH_USDC_500 = 0xd0b53D9277642d899DF5C87A3966A349A798F224;
    address constant IDENTITY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address constant KERNEL_FACTORY = 0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419;
    address constant ENTRY_POINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
    address constant UNIVERSAL_ROUTER = 0x6fF5693b99212Da76ad316178A184AB56D299b43;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    // --- Inco on Base ---
    address constant WRAPPER_FACTORY = 0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8;
    address constant PRIVACY_VAULT = 0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55;
    address constant CUSDC = 0xFf49729d315d923739A6c3dD72fDdf1F97a58647; // the wrapper of USDC

    address constant NATIVE = address(0);
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant TOTAL_SUPPLY = 1_000_000_000e18;
    uint256 constant MIN_HOLDING = 10_000e18; // the factory's policy minimum for dividends
    uint256 constant ANTI_SNIPE_WINDOW = 20;
    uint256 constant MAX_CODE_SIZE = 24_576;
    uint256 constant FORK_BLOCK_ROUNDING = 30_000; // 100 minutes of 0.2 s blocks
    uint24 constant TAX = 15_000; // 1.5%
    uint32 constant DORMANCY = 90 days;
    uint256 constant FUEL = 100e6;
    string constant CONTRACT_URI = "https://bootr.fun/tokens/fork-launch.json";

    /// @dev `DeployLaunchFactory.Deployment` (contract types as addresses).
    struct Suite {
        address hook;
        bytes32 hookSalt;
        address feeEscrow;
        address tokenDeployer;
        address dividendClaimHelper;
        address dividendImplementation;
        address dividendDeployer;
        address factory;
        address launchValidation;
        address announcementRegistry;
        address launchBuyAdapter;
        uint256 quotesRegistered;
        uint256 quotesSkipped;
        uint256 nativeQuotes;
    }

    /// @dev `DeployLaunchFactory.Params`.
    struct SuiteParams {
        address deployer;
        address owner;
        address protocolFeeRecipient;
        address priceUpdater;
    }

    /// @dev What one swap credited, decoded from the hook's logs of one pool.
    struct Credits {
        uint256 quoteFee; // Trade.quoteFeeAmount: the whole quote-side tax
        uint256 protocol; // ProtocolFeeCredited
        address protocolRecipient;
        uint256 antiSnipe; // AntiSnipeFeeCredited
        uint256 burn; // BurnTaxCredited (in the coin)
        uint256 dividend; // DividendTaxCredited (to the tracker)
        uint256 dividendRedirected; // DividendTaxRedirected (nobody qualified yet)
        uint256[] slots; // CreatorTaxCredited, in slot order
        address[] slotRecipients;
        uint256 slotsTotal;
    }

    Suite suite;
    ILaunchFactory factory;
    ILaunchHook hook;
    ILaunchFeeEscrow escrow;
    AgentGuardian guardian;
    BootrLaunchGate gate;
    BootrAgentCoinLauncher agentLauncher;
    BootrCoinLauncher coinLauncher;

    // Labels are namespaced: generic labels resolve to contracts on mainnet that forward ETH.
    address suiteDeployer = makeAddr("bootr.fork.launchers.suiteDeployer");
    address factoryOwner = makeAddr("bootr.fork.launchers.factoryOwner");
    address protocolFeeRecipient = makeAddr("bootr.fork.launchers.protocolFeeRecipient");
    address priceUpdater = makeAddr("bootr.fork.launchers.priceUpdater");
    address platformRecipient = makeAddr("bootr.fork.launchers.platformRecipient");
    address treasury = makeAddr("bootr.fork.launchers.treasury");
    address trader = makeAddr("bootr.fork.launchers.trader");
    address holder = makeAddr("bootr.fork.launchers.holder");
    address stranger = makeAddr("bootr.fork.launchers.stranger");
    address creator = makeAddr("bootr.fork.launchers.creator");
    address sessionKey = makeAddr("bootr.fork.launchers.sessionKey");

    // ------------------------------------------------------------------
    // Set-up
    // ------------------------------------------------------------------

    /// @dev Fork, deploy the suite, open launches as the factory's owner does, deploy the guardian, the gate and
    ///      both launchers as their deploy scripts configure them, and fund the creator.
    function _setUpStack() internal {
        _fork();
        suite = _deploySuite(
            SuiteParams({
                deployer: suiteDeployer,
                owner: factoryOwner,
                protocolFeeRecipient: protocolFeeRecipient,
                priceUpdater: priceUpdater
            })
        );
        factory = ILaunchFactory(suite.factory);
        hook = ILaunchHook(suite.hook);
        escrow = ILaunchFeeEscrow(suite.feeEscrow);
        vm.startPrank(factoryOwner);
        ILaunchFactoryOwner(suite.factory).acceptOwnership();
        ILaunchFactoryOwner(suite.factory).setLaunchCreationEnabled(true);
        vm.stopPrank();

        guardian = new AgentGuardian(address(this), ENTRY_POINT, USDC, WETH);
        gate = new BootrLaunchGate(address(this), address(guardian));
        guardian.setLauncher(address(gate));
        guardian.setPlatformTreasury(treasury);

        agentLauncher = new BootrAgentCoinLauncher(address(this), _agentDeps(), _agentDefaults(), 1000);
        agentLauncher.setQuoteAllowed(NATIVE, true);
        agentLauncher.setQuoteAllowed(USDC, true);
        agentLauncher.setDevBuyRoute(USDC, WETH_USDC_500, 500);
        gate.addLauncher(address(agentLauncher));

        coinLauncher = new BootrCoinLauncher(
            address(this), suite.factory, WETH, UNISWAP_V3_FACTORY, WRAPPER_FACTORY, _coinDefaults(), 1000
        );
        coinLauncher.setDevBuyRoute(USDC, WETH_USDC_500, 500);

        deal(USDC, creator, 100_000e6);
        vm.deal(creator, 100 ether);
        vm.prank(creator);
        IERC20(USDC).approve(address(agentLauncher), type(uint256).max);
    }

    function _fork() internal {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://base-rpc.publicnode.com"));
        uint256 forkBlock = vm.envOr("LAUNCH_FACTORY_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) {
            vm.createSelectFork(rpc);
            forkBlock = block.number - block.number % FORK_BLOCK_ROUNDING;
        }
        vm.createSelectFork(rpc, forkBlock);
        require(block.chainid == 8453, "not a Base mainnet fork");
    }

    /// @dev Create the suite from the launch-factory package's artifacts by running its compiled deploy script.
    function _deploySuite(SuiteParams memory params) internal returns (Suite memory deployed) {
        string memory libraryPath = string.concat(SUITE_OUT, "TaxLaunchOperations.sol/TaxLaunchOperations.json");
        string memory scriptPath = string.concat(SUITE_OUT, "DeployLaunchFactory.s.sol/DeployLaunchFactory.json");
        require(
            vm.exists(libraryPath) && vm.exists(scriptPath),
            "packages/launch-factory is not built: run `pnpm run setup` and `forge build` there first"
        );
        address operations = _create(vm.parseJsonBytes(vm.readFile(libraryPath), ".bytecode.object"));

        // link: the artifact names the library by a placeholder made of the first 34 hex digits of the hash of
        // its fully qualified name
        string memory code = vm.parseJsonString(vm.readFile(scriptPath), ".bytecode.object");
        string memory placeholder = string.concat("__$", _hexDigits(keccak256(bytes(SUITE_LIBRARY)), 34), "$__");
        require(vm.indexOf(code, placeholder) != type(uint256).max, "the deploy script no longer links the library");
        code = vm.replace(code, placeholder, _hexDigits(bytes32(bytes20(operations)), 40));
        require(vm.indexOf(code, "__$") == type(uint256).max, "an unlinked library is left in the deploy script");
        address script = _create(vm.parseBytes(code));

        (bool ok, bytes memory ret) =
            script.call(abi.encodeWithSignature("deploy((address,address,address,address))", params));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        deployed = abi.decode(ret, (Suite));
        require(deployed.quotesRegistered == 457 && deployed.quotesSkipped == 0, "not all 457 pairs were registered");
    }

    function _create(bytes memory creationCode) internal returns (address created) {
        assembly ("memory-safe") {
            created := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        require(created != address(0), "creation from an artifact failed");
    }

    /// @dev The first `digits` hex digits of `value`, lowercase, without a prefix.
    function _hexDigits(bytes32 value, uint256 digits) internal pure returns (string memory) {
        bytes memory all = bytes(vm.toString(value)); // "0x" + 64 digits
        bytes memory out = new bytes(digits);
        for (uint256 i; i < digits; ++i) {
            out[i] = all[2 + i];
        }
        return string(out);
    }

    // ------------------------------------------------------------------
    // The launchers' deploy configuration
    // ------------------------------------------------------------------

    function _agentDeps() internal view returns (BootrAgentCoinLauncher.Deps memory) {
        return BootrAgentCoinLauncher.Deps({
            factory: suite.factory,
            weth: WETH,
            uniswapV3Factory: UNISWAP_V3_FACTORY,
            wrapperFactory: WRAPPER_FACTORY,
            usdc: USDC,
            identityRegistry: IDENTITY,
            kernelFactory: KERNEL_FACTORY,
            guardian: address(guardian),
            gate: address(gate)
        });
    }

    /// @dev Agent 5%, platform 30%, tax 1%..5% per side, five creator rows.
    function _agentDefaults() internal view returns (BootrAgentCoinLauncher.AgentDefaults memory) {
        return BootrAgentCoinLauncher.AgentDefaults({
            agentShareBps: 500,
            platformShareBps: 3000,
            platformRecipient: platformRecipient,
            minFuelUsdc: 25e6,
            dormancyPeriod: DORMANCY,
            minTaxBps: 10_000,
            maxTaxBps: 50_000,
            maxRewardRows: 5
        });
    }

    /// @dev Platform 20%, tax 1%..5% per side, six creator rows.
    function _coinDefaults() internal view returns (BootrCoinLauncher.CoinDefaults memory) {
        return BootrCoinLauncher.CoinDefaults({
            platformShareBps: 2000,
            platformRecipient: platformRecipient,
            minTaxBps: 10_000,
            maxTaxBps: 50_000,
            maxRewardRows: 6
        });
    }

    // ------------------------------------------------------------------
    // Launch parameters
    // ------------------------------------------------------------------

    function _agentParams(uint256 devBuyWei) internal view returns (BootrAgentCoinLauncher.LaunchParams memory p) {
        p = BootrAgentCoinLauncher.LaunchParams({
            name: "Bootr Agent Coin",
            symbol: "BAC",
            image: "https://bootr.fun/images/test.png",
            metadata: '{"description":"mainnet fork launch of an agent coin","socialMediaUrls":[],"auditUrls":[]}',
            context: '{"interface":"Bootr","platform":"bootr.fun","id":"draft-7"}',
            salt: bytes32(0),
            buybackBurn: false,
            fuelUsdc: FUEL,
            devBuyWei: devBuyWei,
            workerHash: keccak256("worker"),
            model: "claude-sonnet-4-5",
            agentURI: "https://bootr.fun/agents/test.json",
            supervisorSessionKey: sessionKey
        });
    }

    function _coinParams(uint256 devBuyWei, uint256 devBuyQuote)
        internal
        pure
        returns (BootrCoinLauncher.CoinParams memory p)
    {
        p = BootrCoinLauncher.CoinParams({
            name: "Bootr Plain Coin",
            symbol: "BPC",
            image: "https://bootr.fun/images/coin.png",
            metadata: '{"description":"mainnet fork launch of a coin without an agent","socialMediaUrls":[],"auditUrls":[]}',
            context: '{"interface":"Bootr","platform":"bootr.fun","id":"draft-8"}',
            salt: bytes32(0),
            devBuyWei: devBuyWei,
            devBuyQuote: devBuyQuote
        });
    }

    /// @dev The settings every test starts from on `quote`: 1.5% both ways, all to creator funds, one row (the
    ///      creator, admin the creator), anti-snipe on, editable metadata, no privacy. The pins are what the web
    ///      reads before signing: the factory's config version and the launch fee. The locked-share pins are set
    ///      by `_agentSettings` / `_coinSettings`.
    function _baseSettings(address quote) internal view returns (BootrLaunchBase.TokenSettings memory s) {
        s.quoteToken = quote;
        s.minDevBuyOut = 1;
        s.expectedConfigVersion = factory.configVersion();
        s.buyTaxBps = TAX;
        s.sellTaxBps = TAX;
        s.rewards = new BootrLaunchBase.RewardInput[](1);
        s.rewards[0] = BootrLaunchBase.RewardInput({recipient: creator, admin: creator, bps: 10_000});
        s.antiSnipe = true;
        s.metadataEditable = true;
        s.contractURI = CONTRACT_URI;
    }

    function _agentSettings(address quote) internal view returns (BootrLaunchBase.TokenSettings memory s) {
        s = _baseSettings(quote);
        (s.expectedAgentShareBps, s.expectedPlatformShareBps,,,,,,) = agentLauncher.agentDefaults();
        s.maxLaunchFeeWei = agentLauncher.launchFeeWei();
    }

    function _coinSettings(address quote) internal view returns (BootrLaunchBase.TokenSettings memory s) {
        s = _baseSettings(quote);
        (s.expectedPlatformShareBps,,,,) = coinLauncher.coinDefaults();
        s.maxLaunchFeeWei = coinLauncher.launchFeeWei();
    }

    /// @dev The creator's row plus `extra` more rows, each with its own admin; the creator keeps what the
    ///      others (15% each) leave.
    function _rows(uint256 extra) internal returns (BootrLaunchBase.RewardInput[] memory rows) {
        rows = new BootrLaunchBase.RewardInput[](1 + extra);
        rows[0] = BootrLaunchBase.RewardInput({recipient: creator, admin: creator, bps: uint16(10_000 - 1500 * extra)});
        for (uint256 i = 1; i <= extra; ++i) {
            rows[i] = BootrLaunchBase.RewardInput({
                recipient: makeAddr(string.concat("bootr.fork.launchers.row", vm.toString(i))),
                admin: makeAddr(string.concat("bootr.fork.launchers.rowAdmin", vm.toString(i))),
                bps: 1500
            });
        }
    }

    // ------------------------------------------------------------------
    // Salt mining and launches
    // ------------------------------------------------------------------

    /// @dev What the web does before signing: one `tokenInitCodeHash` read, then local keccaks until the
    ///      predicted token address ends in `suffix` (about 65k tries on average). In assembly over a fixed
    ///      scratch region so that the search allocates no memory.
    function _mine(address launcher, address who, bytes32 initCodeHash, bytes32 seed, uint256 suffix)
        internal
        view
        returns (bytes32 salt)
    {
        address deployer = suite.tokenDeployer;
        bool found;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            // [ptr, +0x40): abi.encode(who, salt); [ptr+0x40, +0x40): abi.encode(launcher, inner);
            // [ptr+0x80, +0x55): 0xff ++ deployer ++ scoped ++ initCodeHash (the CREATE2 preimage)
            mstore(ptr, who)
            mstore(add(ptr, 0x40), launcher)
            mstore8(add(ptr, 0x80), 0xff)
            mstore(add(ptr, 0x81), shl(96, deployer))
            mstore(add(ptr, 0xb5), initCodeHash)
            for { let i := 0 } lt(i, 4000000) { i := add(i, 1) } {
                mstore(0x00, seed)
                mstore(0x20, i)
                salt := keccak256(0x00, 0x40)
                mstore(add(ptr, 0x20), salt)
                mstore(add(ptr, 0x60), keccak256(ptr, 0x40))
                mstore(add(ptr, 0x95), keccak256(add(ptr, 0x40), 0x40))
                if eq(and(keccak256(add(ptr, 0x80), 0x55), 0xffff), suffix) {
                    found := 1
                    break
                }
            }
        }
        require(found, "no salt found");
    }

    function _mineAgentSalt(
        address who,
        BootrAgentCoinLauncher.LaunchParams memory p,
        BootrLaunchBase.TokenSettings memory s,
        bytes32 seed
    ) internal view returns (bytes32) {
        return _mine(address(agentLauncher), who, agentLauncher.tokenInitCodeHash(p, s), seed, 0xbbbb);
    }

    function _mineCoinSalt(
        address who,
        BootrCoinLauncher.CoinParams memory p,
        BootrLaunchBase.TokenSettings memory s,
        bytes32 seed
    ) internal view returns (bytes32) {
        return _mine(address(coinLauncher), who, coinLauncher.tokenInitCodeHash(p, s), seed, 0xbbbb);
    }

    function _launchAgent(
        BootrAgentCoinLauncher.LaunchParams memory p,
        BootrLaunchBase.TokenSettings memory s,
        bytes32 seed
    ) internal returns (address token, address kernel, uint256 agentId) {
        p.salt = _mineAgentSalt(creator, p, s, seed);
        uint256 value = p.devBuyWei + agentLauncher.launchFeeWei();
        vm.prank(creator);
        (token, kernel,, agentId) = agentLauncher.launch{value: value}(p, s);
    }

    function _launchCoin(BootrCoinLauncher.CoinParams memory p, BootrLaunchBase.TokenSettings memory s, bytes32 seed)
        internal
        returns (address token)
    {
        p.salt = _mineCoinSalt(creator, p, s, seed);
        if (p.devBuyQuote != 0) {
            vm.prank(creator);
            IERC20(s.quoteToken).approve(address(coinLauncher), p.devBuyQuote);
        }
        uint256 value = p.devBuyWei + coinLauncher.launchFeeWei();
        vm.prank(creator);
        token = coinLauncher.launch{value: value}(p, s);
    }

    // ------------------------------------------------------------------
    // Trading and reading the hook
    // ------------------------------------------------------------------

    /// @dev Past the anti-snipe window (20 s): buys pay the plain tax and exact-output swaps are allowed again.
    function _passAntiSnipe() internal {
        vm.warp(vm.getBlockTimestamp() + ANTI_SNIPE_WINDOW + 1);
        vm.roll(block.number + 100);
    }

    function _poolId(BootrLaunchBase launcher, address token) internal view returns (bytes32) {
        return V4Constants.poolId(launcher.poolKeyFor(token));
    }

    /// @dev One exact-input swap by `who` through the Universal Router on the coin's pool (what traders do;
    ///      native ETH settles from msg.value, ERC-20s through Permit2). Returns what the hook credited.
    function _swapAs(address who, BootrLaunchBase launcher, address token, address tokenIn, uint256 amountIn)
        internal
        returns (Credits memory)
    {
        PoolKey memory key = launcher.poolKeyFor(token);
        address tokenOut = tokenIn == token ? launcher.quoteOf(token) : token;
        uint256 value;
        if (tokenIn == NATIVE) {
            vm.deal(who, who.balance + amountIn);
            value = amountIn;
        }
        vm.startPrank(who);
        if (tokenIn != NATIVE) {
            IERC20(tokenIn).approve(PERMIT2, amountIn);
            IPermit2(PERMIT2).approve(tokenIn, UNIVERSAL_ROUTER, uint160(amountIn), uint48(block.timestamp + 1 hours));
        }
        bytes memory actions = abi.encodePacked(
            V4Constants.ACTION_SWAP_EXACT_IN_SINGLE, V4Constants.ACTION_SETTLE_ALL, V4Constants.ACTION_TAKE_ALL
        );
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: key,
                zeroForOne: tokenIn == key.currency0,
                amountIn: uint128(amountIn),
                amountOutMinimum: 1,
                hookData: ""
            })
        );
        params[1] = abi.encode(tokenIn, amountIn);
        params[2] = abi.encode(tokenOut, uint256(1));
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(actions, params);
        vm.recordLogs();
        IUniversalRouter(UNIVERSAL_ROUTER).execute{value: value}(
            abi.encodePacked(V4Constants.CMD_V4_SWAP), inputs, block.timestamp
        );
        vm.stopPrank();
        return _credits(vm.getRecordedLogs(), V4Constants.poolId(key));
    }

    /// @dev `who` buys the coin with `amountIn` of its paired asset (dealt first).
    function _buyAs(address who, BootrLaunchBase launcher, address token, uint256 amountIn)
        internal
        returns (Credits memory)
    {
        address quote = launcher.quoteOf(token);
        if (quote != NATIVE) deal(quote, who, IERC20(quote).balanceOf(who) + amountIn);
        return _swapAs(who, launcher, token, quote, amountIn);
    }

    function _buy(BootrLaunchBase launcher, address token, uint256 amountIn) internal returns (Credits memory) {
        return _buyAs(trader, launcher, token, amountIn);
    }

    /// @dev The trader sells `amountIn` of the coin for its paired asset.
    function _sell(BootrLaunchBase launcher, address token, uint256 amountIn) internal returns (Credits memory) {
        return _swapAs(trader, launcher, token, token, amountIn);
    }

    /// @dev The hook's credits of one swap, from the recorded logs of the pool `poolId`.
    function _credits(Vm.Log[] memory logs, bytes32 poolId) internal view returns (Credits memory c) {
        uint256 slotCount = hook.poolFeeSlots(poolId).length;
        c.slots = new uint256[](slotCount);
        c.slotRecipients = new address[](slotCount);
        uint256 n;
        uint256 trades;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(hook) || l.topics.length < 2 || l.topics[1] != poolId) continue;
            bytes32 sig = l.topics[0];
            if (sig == ILaunchHook.Trade.selector) {
                (, uint256 amount,) = abi.decode(l.data, (address, uint256, bytes32));
                c.quoteFee += amount;
                ++trades;
            } else if (sig == ILaunchHook.ProtocolFeeCredited.selector) {
                (, uint256 amount) = abi.decode(l.data, (address, uint256));
                c.protocol += amount;
                c.protocolRecipient = address(uint160(uint256(l.topics[2])));
            } else if (sig == ILaunchHook.AntiSnipeFeeCredited.selector) {
                (, uint256 amount) = abi.decode(l.data, (address, uint256));
                c.antiSnipe += amount;
            } else if (sig == ILaunchHook.BurnTaxCredited.selector) {
                c.burn += abi.decode(l.data, (uint256));
            } else if (sig == ILaunchHook.DividendTaxCredited.selector) {
                (, uint256 amount) = abi.decode(l.data, (address, uint256));
                c.dividend += amount;
            } else if (sig == ILaunchHook.DividendTaxRedirected.selector) {
                c.dividendRedirected += abi.decode(l.data, (uint256));
            } else if (sig == ILaunchHook.CreatorTaxCredited.selector) {
                (, uint256 amount) = abi.decode(l.data, (address, uint256));
                c.slotRecipients[n] = address(uint160(uint256(l.topics[2])));
                c.slots[n++] = amount;
                c.slotsTotal += amount;
            }
        }
        assertEq(trades, 1, "one trade on the pool");
        assertEq(n, slotCount, "one credit per slot");
    }

    /// @dev Each slot's exact share of one swap, as the hook computes it from the settings: the quote-side tax
    ///      after the protocol share (and any anti-snipe surcharge) is split between the slots and the dividends
    ///      by their shares, the slots by their weights (floored), the last slot taking the wei remainder. The
    ///      protocol share goes to Bootr's recipient.
    function _assertSplit(
        Credits memory c,
        BootrLaunchBase launcher,
        BootrLaunchBase.TokenSettings memory s,
        string memory side
    ) internal view {
        uint16[] memory w = launcher.previewSlotWeights(s);
        assertEq(c.protocolRecipient, protocolFeeRecipient, string.concat(side, ": the protocol share is Bootr's"));
        uint256 remaining = c.quoteFee - c.protocol - c.antiSnipe;
        uint256 creatorShare = 10_000 - uint256(s.burnBps) - s.dividendBps;
        uint256 expected = remaining * creatorShare / (creatorShare + s.dividendBps);
        assertEq(c.slotsTotal, expected, string.concat(side, ": the slots' part of the quote tax"));
        assertEq(c.dividend + c.dividendRedirected, remaining - expected, string.concat(side, ": the dividends' part"));
        uint256 given;
        for (uint256 i; i + 1 < w.length; ++i) {
            assertEq(c.slots[i], expected * w[i] / 10_000, string.concat(side, ": slot ", vm.toString(i)));
            given += c.slots[i];
        }
        assertEq(c.slots[w.length - 1], expected - given, string.concat(side, ": the last slot takes the remainder"));
    }

    /// @dev `hook.poolConfig(poolId)` as the struct (the getter's tuple is static, so it decodes as one).
    function _poolConfig(bytes32 poolId) internal view returns (ILaunchHook.PoolConfig memory cfg) {
        (bool ok, bytes memory ret) =
            address(hook).staticcall(abi.encodeWithSelector(ILaunchHook.poolConfig.selector, poolId));
        require(ok, "poolConfig read failed");
        cfg = abi.decode(ret, (ILaunchHook.PoolConfig));
    }

    /// @dev Whether this EVM runs Base-native tokens (the stock tokens): `base-forge` does, stock `forge` does
    ///      not. The probe is gas-capped because an EVM that cannot run the token burns all the gas it is given.
    function _runsNativeTokens() internal view returns (bool) {
        (bool answered, bytes memory ret) = AAPL.staticcall{gas: 100_000}(abi.encodeCall(IERC20.balanceOf, (trader)));
        return answered && ret.length == 32;
    }

    /// @dev Hand `amount` of the stock token to `to`. A Base-native token has no storage for `deal` to write, so
    ///      it is moved from the largest holder at hand, the Uniswap v4 pool manager (test-only: the pools it
    ///      belongs to are not used here).
    function _giveStock(address to, uint256 amount) internal {
        vm.prank(POOL_MANAGER);
        IERC20(AAPL).transfer(to, amount);
    }

    function _balance(address asset, address who) internal view returns (uint256) {
        return asset == NATIVE ? who.balance : IERC20(asset).balanceOf(who);
    }

    function _wrapperFactory() internal pure returns (IPrivacyWrapperFactory) {
        return IPrivacyWrapperFactory(WRAPPER_FACTORY);
    }

    function _dividend(address token) internal view returns (ILaunchDividend) {
        return ILaunchDividend(factory.dividendOf(token));
    }
}
