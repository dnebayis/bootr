// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";

import {BootrLaunchBase} from "./BootrLaunchBase.sol";
import {IBootrLaunchGate} from "./interfaces/IBootrLaunchGate.sol";
import {IERC8004IdentityRegistry} from "./interfaces/IERC8004IdentityRegistry.sol";
import {IKernel, IKernelFactory, KernelLib} from "./interfaces/IKernel.sol";
import {LaunchSuite} from "./interfaces/ILaunchFactory.sol";

/// @title BootrAgentCoinLauncher
/// @notice The one-transaction agent launch on Bootr's launch factory (docs/design/private-launches.md section
///         2.4), with the creator's token settings and privacy choice (`BootrLaunchBase`):
///         Kernel v3.1 treasury (root = AgentGuardian) -> coin + Uniswap v4 pool on the factory's hook (the whole
///         supply seeded single-sided, locked for good) -> ERC-8004 identity transferred to the kernel -> USDC
///         fuel pulled into the kernel -> guardian registration through `BootrLaunchGate` -> the coin's private
///         version when the creator chose privacy.
///
///         `LaunchParams`, `LaunchDefaults`, `AgentLaunched`, `LaunchContext` and `LaunchFeePaid` are the ones
///         every Bootr agent launcher uses, so one decoder reads every path.
///
///         Two fee slots come first and are locked: the agent (the kernel) and the platform, each at this
///         launcher's share of the pool left after the protocol share (5% and 30% at deploy), both with this
///         contract as admin. Agent coins pair with the assets on the owner's allow-list (native ETH and USDC at
///         deploy). The dev buy is funded in native ETH.
///
///         Privacy on an agent coin is for its holders: the agent's treasury keeps a plain balance.
contract BootrAgentCoinLauncher is BootrLaunchBase, IERC721Receiver {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------

    /// @notice The numbers of one launch as `AgentLaunched` reports them (the struct every Bootr agent launcher
    ///         emits). On this launcher: `lpFeeBps` = the buy tax (hundredths of a bip), `agentBps` /
    ///         `platformBps` = the locked shares, `burnBps` = the creator's burn share, `creatorBps` =
    ///         everything else (creator funds and holder dividends), all of the pool left after the protocol
    ///         share; they sum to 10_000.
    struct LaunchDefaults {
        uint24 lpFeeBps;
        uint16 agentBps;
        uint16 creatorBps;
        uint16 burnBps;
        uint16 platformBps;
        address platformRecipient;
        uint256 minFuelUsdc;
        uint32 dormancyPeriod;
    }

    /// @notice Unchanged from the other agent launchers. `metadata` is the coin's metadata JSON; `buybackBurn`
    ///         is ignored here (the burn is `TokenSettings.burnBps`).
    struct LaunchParams {
        string name;
        string symbol;
        string image;
        string metadata;
        string context;
        bytes32 salt; // mined by the web so that predictToken(creator, p, s) ends in 0xbbbb
        bool buybackBurn;
        uint256 fuelUsdc;
        uint256 devBuyWei;
        bytes32 workerHash;
        string model;
        string agentURI;
        address supervisorSessionKey; // informational; installed later via AgentGuardian.approveSessionKey
    }

    /// @notice The launcher's own numbers for future agent launches (owner-settable within fixed bounds).
    struct AgentDefaults {
        uint16 agentShareBps; // the agent's slot, of the pool left after the protocol share (>= 500, rounded up)
        uint16 platformShareBps; // the platform's slot (>= minPlatformBps, rounded down); agent + platform <= 5000
        address platformRecipient;
        uint256 minFuelUsdc;
        uint32 dormancyPeriod;
        uint24 minTaxBps; // each side's tax, hundredths of a bip (the factory's policy is enforced on top)
        uint24 maxTaxBps;
        uint8 maxRewardRows; // creator rows: the creator's own row plus extras, 1..5 (7 slots - agent - platform)
    }

    struct Deps {
        address factory; // Bootr's launch factory (its hook and fee escrow are read from it)
        address weth; // the launch-buy adapter's wrapped native (first token of a two-hop dev buy)
        address uniswapV3Factory; // the Uniswap v3 factory every dev-buy first hop must be a pool of
        address wrapperFactory; // Inco's wrapper factory; the zero address starts with private launches off
        address usdc;
        address identityRegistry; // ERC-8004
        address kernelFactory; // ZeroDev KernelFactory (Kernel v3.1)
        address guardian; // AgentGuardian (kernel root validator + hook)
        address gate; // BootrLaunchGate (guardian.launcher)
    }

    // ------------------------------------------------------------------
    // Constants / immutables / storage
    // ------------------------------------------------------------------

    /// @notice The agent's share never goes below 5% of the pool left after the protocol share.
    uint16 public constant MIN_AGENT_SHARE_BPS = 500;
    /// @notice Creator rows: the factory's seven slots minus the agent's and the platform's.
    uint8 public constant MAX_REWARD_ROWS = LaunchSuite.MAX_FEE_SLOTS - 2;
    uint32 public constant MIN_DORMANCY_PERIOD = 30 days;
    uint256 public constant MAX_MODEL_BYTES = 128;

    IERC20 public immutable usdc;
    IERC8004IdentityRegistry public immutable identityRegistry;
    IKernelFactory public immutable kernelFactory;
    address public immutable guardian;
    IBootrLaunchGate public immutable gate;
    bytes21 public immutable ROOT_VALIDATION_ID;

    AgentDefaults public agentDefaults;
    /// @notice Paired assets admitted for agent coins (the factory's own registration is checked by the factory).
    mapping(address quote => bool) public allowedQuote;

    // ------------------------------------------------------------------
    // Events / errors
    // ------------------------------------------------------------------

    event AgentLaunched(
        address indexed token,
        address indexed kernel,
        address indexed creator,
        address burner,
        uint256 agentId,
        LaunchDefaults defaults,
        bytes32 workerHash,
        string model,
        string agentURI,
        address supervisorSessionKey
    );
    event AgentDefaultsUpdated(AgentDefaults defaults);
    event QuoteAllowedUpdated(address indexed quote, bool allowed);

    error InvalidAgentShare();
    error InvalidDormancyPeriod();
    error QuoteNotAllowed(address quote);
    error InsufficientFuel();

    // ------------------------------------------------------------------
    // Constructor / admin
    // ------------------------------------------------------------------

    constructor(address owner_, Deps memory deps, AgentDefaults memory defaults, uint16 minPlatformBps_)
        BootrLaunchBase(
            owner_, deps.factory, deps.weth, deps.uniswapV3Factory, deps.wrapperFactory, minPlatformBps_
        )
    {
        if (
            deps.usdc == address(0) || deps.identityRegistry == address(0) || deps.kernelFactory == address(0)
                || deps.guardian == address(0) || deps.gate == address(0)
        ) revert ZeroAddress();
        usdc = IERC20(deps.usdc);
        identityRegistry = IERC8004IdentityRegistry(deps.identityRegistry);
        kernelFactory = IKernelFactory(deps.kernelFactory);
        guardian = deps.guardian;
        gate = IBootrLaunchGate(deps.gate);
        ROOT_VALIDATION_ID = KernelLib.validatorId(deps.guardian);
        _setAgentDefaults(defaults);
    }

    function setAgentDefaults(AgentDefaults calldata d) external onlyOwner {
        _setAgentDefaults(d);
    }

    /// @notice Admit or remove a paired asset for agent coins (`address(0)` = native ETH).
    function setQuoteAllowed(address quote, bool allowed) external onlyOwner {
        allowedQuote[quote] = allowed;
        emit QuoteAllowedUpdated(quote, allowed);
    }

    // ------------------------------------------------------------------
    // Launch
    // ------------------------------------------------------------------

    function launch(LaunchParams calldata p, TokenSettings calldata s)
        external
        payable
        nonReentrant
        whenNotPaused
        returns (address token, address kernel, address burner, uint256 agentId)
    {
        AgentDefaults memory d = agentDefaults;
        Terms memory t = _termsOf(d);
        DevBuy memory buy = DevBuy({weiIn: p.devBuyWei, quoteIn: 0});
        // every per-launch rule, before any external call that changes state
        uint16[] memory weights = _slotWeights(s, t);
        _checkStrings(p, s);
        if (p.fuelUsdc < d.minFuelUsdc) revert InsufficientFuel();
        (uint256 fee, uint256 factoryFee) = _checkLaunch(s, t, buy);

        address creator = msg.sender;

        // (a) agent treasury: Kernel v3.1 with root validator + hook = guardian
        kernel = kernelFactory.createAccount(_kernelInitData(), keccak256(abi.encode(creator, p.salt)));

        // (b) burn: the burn share is credited to the dead address by the hook; no burner contract
        if (s.burnBps > 0) burner = DEAD;

        // (c) coin + pool + seeded liquidity (+ dev buy, forwarded to the creator), then the launcher's records
        bytes32 poolId;
        int24 spacing;
        (token, poolId, spacing) =
            _createToken(_text(p), s, _feeSlots(s, weights, t, kernel), creator, p.salt, buy, factoryFee);
        _recordCoin(token, s, creator, spacing);

        // (d) ERC-8004 identity: minted to this contract, handed to the kernel
        agentId = identityRegistry.register(p.agentURI);
        identityRegistry.transferFrom(address(this), kernel, agentId);

        // (e) fuel
        if (p.fuelUsdc > 0) {
            usdc.safeTransferFrom(creator, kernel, p.fuelUsdc);
        }

        // (f) guardian registration through the gate
        gate.registerAgent(kernel, token, creator, d.dormancyPeriod);

        // (g) events, the coin's private version when the creator chose privacy, the launch fee to the
        //     platform, excess ETH back to the creator
        emit AgentLaunched(
            token,
            kernel,
            creator,
            burner,
            agentId,
            _launchDefaults(s, d),
            p.workerHash,
            p.model,
            p.agentURI,
            p.supervisorSessionKey
        );
        _finishLaunch(token, poolId, spacing, s, p.context, d.platformRecipient, fee, p.devBuyWei + factoryFee);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function predictKernel(address creator, bytes32 salt) public view returns (address) {
        return kernelFactory.getAddress(_kernelInitData(), keccak256(abi.encode(creator, salt)));
    }

    /// @notice The init code hash of the token `launch(p, s)` would create. The web mines `p.salt` locally
    ///         against it: `predictToken` must end in `0xbbbb`. Reverts on the strings exactly as `launch` would.
    function tokenInitCodeHash(LaunchParams calldata p, TokenSettings calldata s) public view returns (bytes32) {
        _checkStrings(p, s);
        return _initCodeHash(_text(p), s);
    }

    /// @notice The token address `launch(p, s)` by `creator` creates.
    function predictToken(address creator, LaunchParams calldata p, TokenSettings calldata s)
        external
        view
        returns (address)
    {
        return _predictToken(creator, p.salt, tokenInitCodeHash(p, s));
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure override returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _setAgentDefaults(AgentDefaults memory d) internal {
        if (d.agentShareBps < MIN_AGENT_SHARE_BPS) revert InvalidAgentShare();
        _checkTerms(_termsOf(d), MAX_REWARD_ROWS);
        if (d.dormancyPeriod < MIN_DORMANCY_PERIOD) revert InvalidDormancyPeriod();
        agentDefaults = d;
        emit AgentDefaultsUpdated(d);
    }

    function _terms() internal view override returns (Terms memory) {
        return _termsOf(agentDefaults);
    }

    function _termsOf(AgentDefaults memory d) internal pure returns (Terms memory) {
        return Terms({
            agentShareBps: d.agentShareBps,
            platformShareBps: d.platformShareBps,
            platformRecipient: d.platformRecipient,
            minTaxBps: d.minTaxBps,
            maxTaxBps: d.maxTaxBps,
            maxRewardRows: d.maxRewardRows
        });
    }

    function _checkQuote(address quote) internal view override {
        if (!allowedQuote[quote]) revert QuoteNotAllowed(quote);
    }

    function _checkStrings(LaunchParams calldata p, TokenSettings calldata s) internal pure {
        _checkCoinStrings(p.name, p.symbol, p.image, p.metadata, p.context, s.contractURI);
        _cap(p.agentURI, MAX_URI_BYTES, "agentURI");
        _cap(p.model, MAX_MODEL_BYTES, "model");
    }

    function _text(LaunchParams calldata p) internal pure returns (CoinText memory) {
        return CoinText({name: p.name, symbol: p.symbol, image: p.image, metadata: p.metadata, context: p.context});
    }

    function _launchDefaults(TokenSettings calldata s, AgentDefaults memory d)
        internal
        pure
        returns (LaunchDefaults memory)
    {
        return LaunchDefaults({
            lpFeeBps: s.buyTaxBps,
            agentBps: d.agentShareBps,
            creatorBps: BPS - d.agentShareBps - d.platformShareBps - s.burnBps,
            burnBps: s.burnBps,
            platformBps: d.platformShareBps,
            platformRecipient: d.platformRecipient,
            minFuelUsdc: d.minFuelUsdc,
            dormancyPeriod: d.dormancyPeriod
        });
    }

    function _kernelInitData() internal view returns (bytes memory) {
        // hookData = 0x00: 1 flag byte, Kernel calls guardian.onInstall(hookData[1:]) on first install
        return abi.encodeCall(IKernel.initialize, (ROOT_VALIDATION_ID, guardian, bytes(""), hex"00", new bytes[](0)));
    }
}
