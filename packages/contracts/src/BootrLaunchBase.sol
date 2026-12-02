// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {ILaunchFactory, ILaunchHook, IUniswapV3PoolFactory, LaunchSuite} from "./interfaces/ILaunchFactory.sol";
import {IPrivacyWrapper, IPrivacyWrapperFactory} from "./interfaces/IPrivacyWrapper.sol";
import {PoolKey} from "./interfaces/IUniswapV4.sol";

/// @title BootrLaunchBase
/// @notice What Bootr's two launchers share (docs/design/private-launches.md sections 2.4 and 3.1). Both create a
///         coin and its Uniswap v4 pool through Bootr's launch factory (`createLaunch`, or `createLaunchAndBuy`
///         for a dev buy) with the creator's token settings, and both carry the creator's privacy choice:
///         - `BootrAgentCoinLauncher`: a coin with an agent (treasury, identity, fuel, guardian registration);
///         - `BootrCoinLauncher`: a coin without one.
///
///         Token settings (`TokenSettings`): the paired asset, a buy and a sell tax inside the owner's bounds,
///         burn and holder-dividend shares of the pool left after the protocol share, the anti-snipe window on
///         or off, editable metadata, and the creator funds' recipients (the creator's own row and extra rows,
///         each with its own admin). The locked slots come first: the agent's (agent launcher only) and the
///         platform's, each at the launcher's share of that pool, the agent's weight rounded up and the
///         platform's down, with the launcher as admin. Nobody can change them: no function here calls the
///         hook's `updateFeeSlotRecipient` or `updateFeeSlotAdmin`.
///
///         Creator rights. The launcher holds the factory's creator rights of every coin (`creator =
///         address(0)` in the factory call) and never hands them over. When the creator launched with editable
///         metadata, only the coin's creator wallet (`coinCreator[token]`, fixed at launch) may change the
///         `image` and `metadata` keys, and may lock them for good. Name, symbol and contract URI stay as
///         launched.
///
///         Privacy. With `TokenSettings.privacy` the launcher gets the coin's private version from the wrapper
///         factory in the launch transaction and records it (`wrapperOf`, `PrivacyEnabled`). "Gets" means: the
///         wrapper the wrapper factory already has for the coin, otherwise a new one, so a wrapper made by
///         someone else first never blocks a launch or a later switch-on. A plain launch does nothing about
///         privacy; the coin's creator wallet may switch it on later with `enablePrivacy`, and nobody can
///         switch it off. The launcher never asks for a wrapper of anything but a coin it launched.
///
///         What the creator signs is what runs (the pins in `TokenSettings`): the launch reverts when the
///         factory's config version is not the one the creator read, when the locked shares are not the ones
///         previewed, when the launch fee is above `maxLaunchFeeWei`, and when a dev buy would deliver fewer
///         coins than `minDevBuyOut`.
///
///         Token addresses on Bootr's factory end in `0xbbbb`: the web mines the salt against
///         `tokenInitCodeHash` / `predictToken` before signing. The opening price is the factory's start tick
///         of the paired asset. Not upgradeable, and never without an owner (`renounceOwnership` reverts).
abstract contract BootrLaunchBase is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------

    /// @notice One creator-funds recipient: a fee slot on the hook with its own admin, who may change the slot's
    ///         recipient and admin there (`updateFeeSlotRecipient` / `updateFeeSlotAdmin`).
    struct RewardInput {
        address recipient; // non-zero, not this launcher
        address admin; // non-zero, not this launcher (launcher-admin slots are the locked ones)
        uint16 bps; // share of the creator funds; the rows sum to 10_000
    }

    /// @notice The creator's token settings. Shares are bps of the tax pool left after the protocol share
    ///         (10_000 = all of it).
    struct TokenSettings {
        address quoteToken; // address(0) = native ETH
        uint24 buyTaxBps; // hundredths of a bip: 15_000 = 1.5%
        uint24 sellTaxBps;
        uint16 burnBps; // taken in the coin and credited to 0xdEaD
        uint16 dividendBps; // paid in the quote to holders through the coin's dividend tracker
        uint256 minDividendHolding; // raw token units (18 decimals); 0 iff dividendBps == 0
        RewardInput[] rewards; // the creator funds' recipients; row 0 is the creator's own row
        bool antiSnipe; // the factory's anti-snipe window on the first buys, frozen per pool
        bool metadataEditable; // the creator may later change image and metadata (and lock them)
        bool privacy; // the coin gets its private version in the launch transaction
        string contractURI; // the token's contractURI(): Bootr's hosted document
        // --- pins: what the creator read before signing; the launch reverts when the live value differs ---
        uint256 minDevBuyOut; // least coins (raw units) the dev buy must deliver; required (> 0) with a dev buy
        uint64 expectedConfigVersion; // `factory.configVersion()` (tax policy, tick spacing, native fee, pairs)
        uint256 maxLaunchFeeWei; // the most this launcher may charge as its flat launch fee
        uint16 expectedAgentShareBps; // the agent's locked share; 0 on the launcher without agents
        uint16 expectedPlatformShareBps; // the platform's locked share
    }

    /// @notice The launcher's own terms a launch runs under, as the shared code reads them.
    struct Terms {
        uint16 agentShareBps; // 0: no agent slot
        uint16 platformShareBps;
        address platformRecipient;
        uint24 minTaxBps; // each side's tax, hundredths of a bip (the factory's policy is enforced on top)
        uint24 maxTaxBps;
        uint8 maxRewardRows;
    }

    /// @notice The texts of a coin: name and symbol, and the three metadata keys the factory stores.
    struct CoinText {
        string name;
        string symbol;
        string image;
        string metadata;
        string context;
    }

    /// @notice A dev buy: funded in native ETH (`weiIn`) or in the paired asset pulled from the creator
    ///         (`quoteIn`, ERC-20 quotes only), never both.
    struct DevBuy {
        uint256 weiIn;
        uint256 quoteIn;
    }

    /// @notice The first hop of an ETH-funded dev buy into an ERC-20-quoted pool: Uniswap v3 WETH -> quote (the
    ///         second hop is the launch pool). Always the Uniswap v3 factory's own pool for WETH / quote at
    ///         `fee` (`setDevBuyRoute`).
    struct DevBuyRoute {
        address pool;
        uint24 fee;
    }

    // ------------------------------------------------------------------
    // Constants
    // ------------------------------------------------------------------

    uint16 public constant BPS = 10_000;
    /// @notice The locked slots never take more than half of the pool left after the protocol share.
    uint16 public constant MAX_LOCKED_SHARE_BPS = 5000;
    /// @notice No side's tax bound may exceed the factory's ceiling (10%).
    uint24 public constant MAX_TAX_CEILING_BPS = 100_000;
    /// @dev hundredths of a bip (1e6 = 100%) -> the factory's 1e8 rate scale.
    uint32 internal constant TAX_RATE_MULTIPLIER = 100;
    /// @dev bps (1e4 = 100%) -> the factory's 1e8 share scale.
    uint32 internal constant SHARE_MULTIPLIER = 10_000;
    /// @notice Length caps in bytes. The factory sets none of its own (only "name and symbol not empty"); these
    ///         keep a launch's storage, logs and gas bounded (a launch with every string at its cap stays under
    ///         the 2^24 per-transaction gas cap of EIP-7825) and sit above what the web sends.
    uint256 public constant MAX_NAME_BYTES = 160;
    uint256 public constant MAX_SYMBOL_BYTES = 32;
    /// @notice `image`, `contractURI` and (agent launcher) `agentURI`.
    uint256 public constant MAX_URI_BYTES = 512;
    uint256 public constant MAX_METADATA_BYTES = 4096;
    uint256 public constant MAX_CONTEXT_BYTES = 512;
    /// @notice The flat launch fee can never be set above this (the creator's own bound is
    ///         `TokenSettings.maxLaunchFeeWei`).
    uint256 public constant MAX_LAUNCH_FEE_WEI = 0.05 ether;
    /// @notice The highest Uniswap v3 fee tier a dev-buy first hop may use (0.3%, hundredths of a bip).
    uint24 public constant MAX_DEV_BUY_ROUTE_FEE = 3000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    // ------------------------------------------------------------------
    // Immutables
    // ------------------------------------------------------------------

    /// @notice Bootr's launch factory.
    ILaunchFactory public immutable factory;
    /// @notice The factory's hook (`factory.hook()`, fixed in the factory): every pool sits on it.
    address public immutable hook;
    /// @notice The hook's fee escrow (`hook.feeEscrow()`, set once): where every slot's fees land.
    address public immutable feeEscrow;
    /// @notice The launch-buy adapter's wrapped native (first token of a two-hop dev buy).
    address public immutable weth;
    /// @notice The Uniswap v3 factory every dev-buy first hop must be a pool of.
    IUniswapV3PoolFactory public immutable uniswapV3Factory;

    // ------------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------------

    /// @notice The floor under the platform's share (a guard on the owner's own setter).
    uint16 public minPlatformBps;
    /// @notice Flat ETH fee charged per launch on top of the dev buy, paid to the platform recipient.
    ///         Owner-settable for future launches; 0 disables it.
    uint256 public launchFeeWei;
    /// @notice The v3 first hop of an ETH-funded dev buy per ERC-20 quote (native ETH needs none).
    mapping(address quote => DevBuyRoute) public devBuyRoute;
    /// @notice The contract that creates a coin's private version (Inco's wrapper factory). Owner-settable for
    ///         future launches and switch-ons; the zero address turns private launches off.
    address public wrapperFactory;

    /// @notice The pool's paired asset of each coin launched here.
    mapping(address token => address) public quoteOf;
    /// @notice The tick spacing of each coin's pool, fixed at launch (the factory may change its own later).
    mapping(address token => int24) public tickSpacingOf;
    /// @notice The wallet that launched each coin: the only one that may edit its image and metadata and
    ///         switch its privacy on.
    mapping(address token => address) public coinCreator;
    /// @notice Whether the creator may still edit the coin's image and metadata (launched editable, not locked).
    mapping(address token => bool) public metadataEditable;
    /// @notice The private version of each coin that has one recorded here (zero: a plain coin).
    mapping(address token => address) public wrapperOf;

    // ------------------------------------------------------------------
    // Events / errors
    // ------------------------------------------------------------------

    /// @notice The pool and the creator's settings of a launch. The fee slots (the locked ones, then the creator
    ///         rows, in that order) are the hook's `FeeSlotCreated` logs and the full split with the dividend
    ///         minimum is the factory's `LaunchTaxConfigured`, both in the same receipt.
    event LaunchSettings(
        address indexed token,
        bytes32 poolId,
        address hook,
        address feeEscrow,
        address quoteToken,
        int24 tickSpacing,
        uint24 buyTaxBps,
        uint24 sellTaxBps,
        uint16 burnBps,
        uint16 dividendBps,
        bool antiSnipe,
        bool metadataEditable,
        bool privacy
    );
    /// @notice The launch form's context string (`{"interface":"Bootr","platform":"bootr.fun","id":<draft>}`),
    ///         emitted in the launch tx so the supervisor can bind the draft to the coin.
    event LaunchContext(address indexed token, string context);
    event LaunchFeePaid(address indexed token, address indexed recipient, uint256 amount);
    /// @notice The coin has a private version: `wrapper`, from `wrapperFactory`. `created` is false when the
    ///         wrapper factory already had it. Emitted in the launch tx of a coin launched with privacy, or by
    ///         `enablePrivacy` later; once per coin.
    event PrivacyEnabled(address indexed token, address indexed wrapper, address wrapperFactory, bool created);
    event WrapperFactoryUpdated(address indexed wrapperFactory);
    event MinPlatformBpsUpdated(uint16 minPlatformBps);
    event LaunchFeeUpdated(uint256 launchFeeWei);
    event DevBuyRouteUpdated(address indexed quote, address pool, uint24 fee);
    /// @notice The creator changed the coin's `image` key (the token also emits `ExtraMetadataUpdated`).
    event CoinImageUpdated(address indexed token, string image);
    /// @notice The creator changed the coin's `metadata` key (the metadata JSON).
    event CoinMetadataUpdated(address indexed token, string metadata);
    /// @notice The creator locked the coin's image and metadata for good.
    event CoinMetadataLocked(address indexed token);
    /// @notice The owner sent out an asset that had landed on this contract (`token == address(0)`: native ETH).
    event Rescued(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error InvalidPlatformShare();
    error InvalidTaxBounds();
    error InvalidRewardRowLimit();
    error InvalidMinPlatformBps();
    error TaxOutOfBounds();
    error SharesExceedPool();
    error DividendHoldingMismatch();
    error InvalidRewardCount();
    error InvalidRewardBps();
    error InvalidRewardRecipient();
    error InvalidRewardAdmin();
    error ZeroSlotWeight();
    error DevBuyRouteMissing(address quote);
    error InsufficientValue();
    error EmptyNameOrSymbol();
    error NotCoinCreator();
    error MetadataNotEditable();
    /// @notice A dev buy needs the creator's minimum output (`TokenSettings.minDevBuyOut > 0`).
    error MinDevBuyOutRequired();
    /// @notice A dev buy funded in the paired asset needs an ERC-20 pair and no ETH-funded dev buy beside it.
    error InvalidDevBuy();
    /// @notice The paired asset pulled from the creator for a dev buy did not arrive whole.
    error DevBuyFundingMismatch(uint256 expected, uint256 received);
    /// @notice A string is longer than its cap (`field` is the parameter's name).
    error StringTooLong(string field, uint256 length, uint256 max);
    /// @notice The launcher always has an owner.
    error RenounceDisabled();
    /// @notice The locked shares are not the ones the creator signed for (the live values are returned).
    error LockedSharesChanged(uint16 agentShareBps, uint16 platformShareBps);
    /// @notice The launch fee is above the creator's `maxLaunchFeeWei`.
    error LaunchFeeAboveMax(uint256 launchFeeWei, uint256 maxLaunchFeeWei);
    /// @notice `setLaunchFee` above `MAX_LAUNCH_FEE_WEI`.
    error LaunchFeeTooHigh();
    /// @notice A dev-buy route's fee is 0 or above `MAX_DEV_BUY_ROUTE_FEE`.
    error DevBuyRouteFeeOutOfBounds();
    /// @notice A dev-buy route's pool is not the Uniswap v3 factory's pool for WETH / quote at that fee.
    error DevBuyRouteNotFactoryPool();
    /// @notice No wrapper factory is set: private launches and `enablePrivacy` are off.
    error PrivacyUnavailable();
    /// @notice The coin already has its private version recorded here.
    error PrivacyAlreadyEnabled(address token, address wrapper);
    /// @notice The wrapper factory answered something that is not the coin's wrapper: the zero address, an
    ///         address without code, the coin itself, or a wrapper of another token.
    error InvalidWrapper(address token, address wrapper);
    /// @notice `setWrapperFactory` with a non-zero address that has no code.
    error WrapperFactoryNotContract();

    // ------------------------------------------------------------------
    // Constructor
    // ------------------------------------------------------------------

    /// @param factory_ Bootr's launch factory; its hook and the hook's fee escrow are read from it.
    /// @param wrapperFactory_ Inco's wrapper factory, or the zero address to start with private launches off.
    constructor(
        address owner_,
        address factory_,
        address weth_,
        address uniswapV3Factory_,
        address wrapperFactory_,
        uint16 minPlatformBps_
    ) Ownable(owner_) {
        if (factory_ == address(0) || weth_ == address(0) || uniswapV3Factory_ == address(0)) {
            revert ZeroAddress();
        }
        factory = ILaunchFactory(factory_);
        address hook_ = ILaunchFactory(factory_).hook();
        if (hook_ == address(0)) revert ZeroAddress();
        hook = hook_;
        address feeEscrow_ = ILaunchHook(hook_).feeEscrow();
        if (feeEscrow_ == address(0)) revert ZeroAddress();
        feeEscrow = feeEscrow_;
        weth = weth_;
        uniswapV3Factory = IUniswapV3PoolFactory(uniswapV3Factory_);

        if (minPlatformBps_ > MAX_LOCKED_SHARE_BPS) revert InvalidMinPlatformBps();
        minPlatformBps = minPlatformBps_;
        emit MinPlatformBpsUpdated(minPlatformBps_);
        _setWrapperFactory(wrapperFactory_);
    }

    // ------------------------------------------------------------------
    // Admin (future launches only; nothing here reaches an existing coin)
    // ------------------------------------------------------------------

    /// @notice The floor under the platform's share. Never above the cap on the locked shares, and never above
    ///         the current share (so the stored share always satisfies the stored minimum).
    function setMinPlatformBps(uint16 minPlatformBps_) external onlyOwner {
        if (minPlatformBps_ > MAX_LOCKED_SHARE_BPS || minPlatformBps_ > _terms().platformShareBps) {
            revert InvalidMinPlatformBps();
        }
        minPlatformBps = minPlatformBps_;
        emit MinPlatformBpsUpdated(minPlatformBps_);
    }

    /// @notice Flat ETH launch fee for FUTURE launches (0 disables it), at most `MAX_LAUNCH_FEE_WEI`. A launch
    ///         signed under a lower fee reverts instead of paying more (`TokenSettings.maxLaunchFeeWei`).
    function setLaunchFee(uint256 launchFeeWei_) external onlyOwner {
        if (launchFeeWei_ > MAX_LAUNCH_FEE_WEI) revert LaunchFeeTooHigh();
        launchFeeWei = launchFeeWei_;
        emit LaunchFeeUpdated(launchFeeWei_);
    }

    /// @notice The Uniswap v3 WETH -> `quote` pool an ETH-funded dev buy into a `quote` pool goes through first
    ///         (`pool = address(0)` clears it: such dev buys then revert). The pool must be the Uniswap v3
    ///         factory's own pool for WETH / `quote` at `fee`, and `fee` at most `MAX_DEV_BUY_ROUTE_FEE`, so a
    ///         mistyped address or tier is refused here. The contract cannot judge a pool's depth: the
    ///         creator's `minDevBuyOut` is what protects a dev buy from a thin route.
    function setDevBuyRoute(address quote, address pool, uint24 fee) external onlyOwner {
        if (quote == address(0)) revert ZeroAddress();
        if (pool == address(0)) {
            fee = 0;
        } else {
            if (fee == 0 || fee > MAX_DEV_BUY_ROUTE_FEE) revert DevBuyRouteFeeOutOfBounds();
            if (uniswapV3Factory.getPool(weth, quote, fee) != pool) revert DevBuyRouteNotFactoryPool();
        }
        devBuyRoute[quote] = DevBuyRoute({pool: pool, fee: fee});
        emit DevBuyRouteUpdated(quote, pool, fee);
    }

    /// @notice The wrapper factory for FUTURE private launches and switch-ons (Inco may move it). The zero
    ///         address turns them off: a private launch then reverts `PrivacyUnavailable`, plain launches are
    ///         untouched. Wrappers already recorded stay recorded.
    function setWrapperFactory(address wrapperFactory_) external onlyOwner {
        _setWrapperFactory(wrapperFactory_);
    }

    /// @notice Send out an asset that landed on this contract by mistake (`token == address(0)`: native ETH,
    ///         which can only arrive by force: there is no `receive`). The launcher holds nothing between
    ///         transactions: a launch moves the creator's funds straight through, forwards the dev buy's coins
    ///         whole and refunds the unspent ETH before it returns, and fees accrue in the fee escrow to the
    ///         slot recipients, never here. So anything `rescue` can reach is a stray transfer, not a coin's or
    ///         a creator's money; it cannot run inside a launch (`nonReentrant`).
    function rescue(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (token == address(0)) {
            Address.sendValue(payable(to), amount);
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
        emit Rescued(token, to, amount);
    }

    /// @notice Disabled: the launcher must always have an owner to pause launches and manage its settings.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ------------------------------------------------------------------
    // The creator's image and metadata
    // ------------------------------------------------------------------

    /// @notice Change the coin's image (the `image` key). Only the coin's creator wallet, while editable.
    function updateImage(address token, string calldata image) external nonReentrant {
        _requireEditor(token);
        _cap(image, MAX_URI_BYTES, "image");
        factory.updateTokenExtraMetadata(token, "image", image);
        emit CoinImageUpdated(token, image);
    }

    /// @notice Change the coin's metadata JSON (the `metadata` key: description, social links, audit URLs).
    ///         Only the coin's creator wallet, while editable.
    function updateMetadata(address token, string calldata metadata) external nonReentrant {
        _requireEditor(token);
        _cap(metadata, MAX_METADATA_BYTES, "metadata");
        factory.updateTokenExtraMetadata(token, "metadata", metadata);
        emit CoinMetadataUpdated(token, metadata);
    }

    /// @notice Lock the coin's image and metadata for good. Only the coin's creator wallet, while editable.
    function lockMetadata(address token) external nonReentrant {
        _requireEditor(token);
        metadataEditable[token] = false;
        emit CoinMetadataLocked(token);
    }

    // ------------------------------------------------------------------
    // Privacy: switching it on after launch (design decision D7; self-contained so it can be removed)
    // ------------------------------------------------------------------

    /// @notice Give a coin launched plain through this launcher its private version. Only the coin's creator
    ///         wallet, once, and only on: there is no way to switch privacy off, because holders would already
    ///         have private balances. Works while launches are paused; the owner stops it, together with
    ///         private launches, by setting the wrapper factory to the zero address.
    function enablePrivacy(address token) external nonReentrant returns (address wrapper) {
        // a token this launcher did not launch has no creator here, whoever asks
        address creator = coinCreator[token];
        if (creator == address(0) || msg.sender != creator) revert NotCoinCreator();
        wrapper = wrapperOf[token];
        if (wrapper != address(0)) revert PrivacyAlreadyEnabled(token, wrapper);
        wrapper = _enablePrivacy(token);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice The scoped CREATE2 salt the factory uses for a launch by `creator` with `salt`:
    ///         `keccak256(this, keccak256(creator, salt))`.
    function scopedSalt(address creator, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), keccak256(abi.encode(creator, salt))));
    }

    /// @notice The fee-slot weights `launch` would create for `s` under the current terms (the locked slots,
    ///         then one per reward row; sum 10_000). Reverts exactly as `launch` would on the settings' own
    ///         rules; the pins (`minDevBuyOut`, `expectedConfigVersion`, `maxLaunchFeeWei`, the expected
    ///         shares) are not read here: `launch` alone checks them.
    function previewSlotWeights(TokenSettings calldata s) external view returns (uint16[] memory) {
        return _slotWeights(s, _terms());
    }

    /// @notice The factory's `TaxConfiguration` `launch` builds from `s` (shares on the factory's 1e8 scale).
    function taxConfigurationFor(TokenSettings calldata s) external pure returns (LaunchSuite.TaxConfiguration memory) {
        return _taxConfiguration(s);
    }

    /// @notice The v4 pool key of a coin launched here: its quote, fee 0, the tick spacing its pool was created
    ///         with (stored at launch), the hook.
    function poolKeyFor(address token) external view returns (PoolKey memory) {
        return poolKeyFor(token, quoteOf[token], tickSpacingOf[token]);
    }

    /// @notice The v4 pool key the factory creates for `token` paired with `quote`: currencies sorted (native
    ///         ETH is `address(0)` and so always currency0), fee 0, `tickSpacing`, the hook.
    function poolKeyFor(address token, address quote, int24 tickSpacing) public view returns (PoolKey memory key) {
        (address c0, address c1) = token < quote ? (token, quote) : (quote, token);
        key = PoolKey({currency0: c0, currency1: c1, fee: 0, tickSpacing: tickSpacing, hooks: hook});
    }

    // ------------------------------------------------------------------
    // What each launcher supplies
    // ------------------------------------------------------------------

    /// @dev The launcher's current terms.
    function _terms() internal view virtual returns (Terms memory);

    /// @dev Reverts when the launcher does not admit `quote` as a paired asset. The factory's own registry is
    ///      checked by the factory on top.
    function _checkQuote(address quote) internal view virtual;

    // ------------------------------------------------------------------
    // Internals: terms, settings, slots
    // ------------------------------------------------------------------

    /// @dev The bounds every launcher's terms must satisfy. `maxRows` is the factory's seven slots minus the
    ///      launcher's locked ones.
    function _checkTerms(Terms memory t, uint8 maxRows) internal view {
        if (t.platformRecipient == address(0)) revert ZeroAddress();
        if (t.platformShareBps == 0 || t.platformShareBps < minPlatformBps) revert InvalidPlatformShare();
        if (uint256(t.agentShareBps) + t.platformShareBps > MAX_LOCKED_SHARE_BPS) revert InvalidPlatformShare();
        if (t.minTaxBps == 0 || t.minTaxBps > t.maxTaxBps || t.maxTaxBps > MAX_TAX_CEILING_BPS) {
            revert InvalidTaxBounds();
        }
        if (t.maxRewardRows == 0 || t.maxRewardRows > maxRows) revert InvalidRewardRowLimit();
    }

    /// @dev Every per-launch rule of the settings, then the slot weights over the slot pool
    ///      `P = 10_000 - burn - dividends`: the agent's (when there is one) rounded up, never under its share;
    ///      the platform's rounded down, never over its share; the rows splitting the rest by their bps
    ///      (floored, the leftover to row 0); every weight at least 1.
    function _slotWeights(TokenSettings calldata s, Terms memory t) internal view returns (uint16[] memory w) {
        _checkQuote(s.quoteToken);
        if (
            s.buyTaxBps < t.minTaxBps || s.buyTaxBps > t.maxTaxBps || s.sellTaxBps < t.minTaxBps
                || s.sellTaxBps > t.maxTaxBps
        ) revert TaxOutOfBounds();
        uint256 locked = uint256(t.agentShareBps) + t.platformShareBps;
        if (locked + s.burnBps + s.dividendBps > BPS) revert SharesExceedPool();
        if ((s.dividendBps == 0) != (s.minDividendHolding == 0)) revert DividendHoldingMismatch();

        uint256 pool = BPS - uint256(s.burnBps) - s.dividendBps;
        uint256 rows = s.rewards.length;
        if (pool == locked ? rows != 0 : (rows == 0 || rows > t.maxRewardRows)) revert InvalidRewardCount();

        uint256 first = t.agentShareBps == 0 ? 1 : 2; // index of row 0: after the locked slots
        w = new uint16[](first + rows);
        uint256 agentWeight = (uint256(t.agentShareBps) * BPS + pool - 1) / pool; // 0 without an agent
        uint256 platformWeight = uint256(t.platformShareBps) * BPS / pool;
        // The casts to uint16 below are safe: a locked share is at most `pool`, so its weight is at most 10_000,
        // and every row weight is at most `rest`, which is at most 10_000.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (first == 2) w[0] = uint16(agentWeight);
        // forge-lint: disable-next-line(unsafe-typecast)
        w[first - 1] = uint16(platformWeight);
        if (rows == 0) return w; // the locked weights sum to 10_000 when the pool is theirs alone

        uint256 rest = BPS - agentWeight - platformWeight;
        uint256 bpsSum;
        uint256 given;
        for (uint256 i; i < rows; ++i) {
            RewardInput calldata r = s.rewards[i];
            if (r.recipient == address(0) || r.recipient == address(this)) revert InvalidRewardRecipient();
            if (r.admin == address(0) || r.admin == address(this)) revert InvalidRewardAdmin();
            if (r.bps == 0) revert InvalidRewardBps();
            bpsSum += r.bps;
            uint256 rw = rest * r.bps / BPS;
            // forge-lint: disable-next-line(unsafe-typecast)
            w[first + i] = uint16(rw);
            given += rw;
        }
        if (bpsSum != BPS) revert InvalidRewardBps();
        // forge-lint: disable-next-line(unsafe-typecast)
        w[first] += uint16(rest - given);
        for (uint256 i = first; i < w.length; ++i) {
            if (w[i] == 0) revert ZeroSlotWeight();
        }
    }

    /// @dev Slots in order: the agent's (`agent`, when the terms have an agent share), the platform's, then the
    ///      creator rows. The locked slots are administered by this contract; every row by its own admin. No
    ///      `isCreator` slot.
    function _feeSlots(TokenSettings calldata s, uint16[] memory w, Terms memory t, address agent)
        internal
        view
        returns (LaunchSuite.FeeSlotInput[] memory slots)
    {
        uint256 first = t.agentShareBps == 0 ? 1 : 2;
        slots = new LaunchSuite.FeeSlotInput[](w.length);
        if (first == 2) {
            slots[0] = LaunchSuite.FeeSlotInput({
                recipient: agent, admin: address(this), relativeWeightBps: w[0], isCreator: false
            });
        }
        slots[first - 1] = LaunchSuite.FeeSlotInput({
            recipient: t.platformRecipient, admin: address(this), relativeWeightBps: w[first - 1], isCreator: false
        });
        for (uint256 i = first; i < w.length; ++i) {
            RewardInput calldata r = s.rewards[i - first];
            slots[i] = LaunchSuite.FeeSlotInput({
                recipient: r.recipient, admin: r.admin, relativeWeightBps: w[i], isCreator: false
            });
        }
    }

    /// @dev The rules of a launch that are not the settings' own: the dev buy's shape, the privacy switch, and
    ///      the creator's pins on this launcher's terms (the factory's are pinned by `expectedConfigVersion`).
    ///      Returns the launch fee and the factory's own native launch fee, which is paid through to it
    ///      (changing it bumps the factory's config version, so a launch signed under another fee is stale).
    function _checkLaunch(TokenSettings calldata s, Terms memory t, DevBuy memory buy)
        internal
        view
        returns (uint256 fee, uint256 factoryFee)
    {
        if (buy.weiIn != 0 || buy.quoteIn != 0) {
            if (s.minDevBuyOut == 0) revert MinDevBuyOutRequired();
            if (buy.quoteIn != 0) {
                if (buy.weiIn != 0 || s.quoteToken == address(0)) revert InvalidDevBuy();
            } else if (s.quoteToken != address(0) && devBuyRoute[s.quoteToken].pool == address(0)) {
                revert DevBuyRouteMissing(s.quoteToken);
            }
        }
        if (s.privacy && wrapperFactory == address(0)) revert PrivacyUnavailable();
        if (s.expectedAgentShareBps != t.agentShareBps || s.expectedPlatformShareBps != t.platformShareBps) {
            revert LockedSharesChanged(t.agentShareBps, t.platformShareBps);
        }
        fee = launchFeeWei;
        if (fee > s.maxLaunchFeeWei) revert LaunchFeeAboveMax(fee, s.maxLaunchFeeWei);
        factoryFee = factory.nativeLaunchFee();
        if (msg.value < buy.weiIn + fee + factoryFee) revert InsufficientValue();
    }

    function _requireEditor(address token) internal view {
        if (msg.sender != coinCreator[token]) revert NotCoinCreator();
        if (!metadataEditable[token]) revert MetadataNotEditable();
    }

    /// @dev The string rules every launch shares: name and symbol not empty, every string within its cap.
    function _checkCoinStrings(
        string calldata name,
        string calldata symbol,
        string calldata image,
        string calldata metadata,
        string calldata context,
        string calldata contractURI
    ) internal pure {
        if (bytes(name).length == 0 || bytes(symbol).length == 0) {
            revert EmptyNameOrSymbol();
        }
        _cap(name, MAX_NAME_BYTES, "name");
        _cap(symbol, MAX_SYMBOL_BYTES, "symbol");
        _cap(image, MAX_URI_BYTES, "image");
        _cap(metadata, MAX_METADATA_BYTES, "metadata");
        _cap(context, MAX_CONTEXT_BYTES, "context");
        _cap(contractURI, MAX_URI_BYTES, "contractURI");
    }

    function _cap(string calldata value, uint256 max, string memory field) internal pure {
        if (bytes(value).length > max) revert StringTooLong(field, bytes(value).length, max);
    }

    // ------------------------------------------------------------------
    // Internals: the factory call
    // ------------------------------------------------------------------

    /// @dev `createLaunch`, or `createLaunchAndBuy` when there is a dev buy. A dev buy is one hop through the
    ///      launch pool when it is funded in the pool's own paired asset (native ETH into an ETH pool, or the
    ///      ERC-20 quote pulled from the creator), and two (Uniswap v3 WETH -> quote, then the launch pool) when
    ///      it is funded in ETH into an ERC-20 pool. The bought coins land on this contract (`originalCreator`
    ///      of the factory call) and are forwarded whole; the buy reverts under the creator's `minDevBuyOut`.
    ///      The factory's `expectedConfigVersion` is the creator's pin.
    function _createToken(
        CoinText memory c,
        TokenSettings calldata s,
        LaunchSuite.FeeSlotInput[] memory slots,
        address creator,
        bytes32 userSalt,
        DevBuy memory buy,
        uint256 factoryFee
    ) internal returns (address token, bytes32 poolId, int24 spacing) {
        spacing = factory.tickSpacing();
        LaunchSuite.LaunchParams memory params = _suiteParams(c, s, slots, creator, s.expectedConfigVersion);
        params.creatorSalt = keccak256(abi.encode(creator, userSalt));
        if (buy.weiIn == 0 && buy.quoteIn == 0) {
            (token, poolId) = factory.createLaunch{value: factoryFee}(params);
            return (token, poolId, spacing);
        }
        // the route names the token, so it is predicted first (the factory checks the prediction itself)
        address predicted =
            _create2(factory.tokenDeployer(), scopedSalt(creator, userSalt), factory.launchTokenInitCodeHash(params));
        bool twoHops = buy.quoteIn == 0 && s.quoteToken != address(0);
        LaunchSuite.SwapDesc[] memory route = new LaunchSuite.SwapDesc[](twoHops ? 2 : 1);
        if (twoHops) {
            DevBuyRoute memory r = devBuyRoute[s.quoteToken];
            route[0] = LaunchSuite.SwapDesc({
                swapType: LaunchSuite.SWAP_TYPE_UNISWAP_V3,
                tokenIn: weth,
                tokenOut: s.quoteToken,
                poolAddress: r.pool,
                fee: r.fee,
                tickSpacing: 0,
                hooks: address(0),
                hookData: ""
            });
        }
        route[route.length - 1] = LaunchSuite.SwapDesc({
            swapType: LaunchSuite.SWAP_TYPE_LAUNCH_POOL,
            tokenIn: s.quoteToken,
            tokenOut: predicted,
            poolAddress: address(0),
            fee: 0,
            tickSpacing: spacing,
            hooks: hook,
            hookData: ""
        });
        LaunchSuite.LaunchBuyParams memory buyParams = LaunchSuite.LaunchBuyParams({
            fundingToken: address(0), amountIn: buy.weiIn, minAmountOut: s.minDevBuyOut, routeData: abi.encode(route)
        });
        address adapter;
        if (buy.quoteIn != 0) {
            buyParams.fundingToken = s.quoteToken;
            buyParams.amountIn = buy.quoteIn;
            adapter = _fundDevBuy(IERC20(s.quoteToken), creator, buy.quoteIn);
        }
        uint256 amountOut;
        (token, poolId, amountOut) = factory.createLaunchAndBuy{value: factoryFee + buy.weiIn}(params, buyParams);
        if (adapter != address(0)) IERC20(s.quoteToken).forceApprove(adapter, 0);
        IERC20(token).safeTransfer(creator, amountOut);
    }

    /// @dev Pull the paired asset of a quote-funded dev buy from the creator and let the launch-buy adapter take
    ///      exactly that amount (the adapter pulls it from the factory's caller, this contract, and reverts
    ///      unless it receives all of it). Without an adapter nothing moves: the factory call that follows
    ///      reverts `LaunchBuyAdapterNotConfigured`.
    function _fundDevBuy(IERC20 quote, address creator, uint256 amount) private returns (address adapter) {
        adapter = factory.launchBuyAdapter();
        if (adapter == address(0)) return adapter;
        uint256 before = quote.balanceOf(address(this));
        quote.safeTransferFrom(creator, address(this), amount);
        uint256 received = quote.balanceOf(address(this)) - before;
        if (received != amount) revert DevBuyFundingMismatch(amount, received);
        quote.forceApprove(adapter, amount);
    }

    /// @dev The launcher's records of a new coin.
    function _recordCoin(address token, TokenSettings calldata s, address creator, int24 spacing) internal {
        quoteOf[token] = s.quoteToken;
        tickSpacingOf[token] = spacing;
        coinCreator[token] = creator;
        if (s.metadataEditable) metadataEditable[token] = true;
    }

    /// @dev The end of every launch, after the launcher's own launch event: the shared events, the coin's
    ///      private version when the creator chose one (so `PrivacyEnabled` follows the events that introduce
    ///      the coin), then the launch fee to the platform and the excess ETH back to the creator. `spentWei`
    ///      is what the factory call took: the dev buy's ETH and the factory's own fee.
    function _finishLaunch(
        address token,
        bytes32 poolId,
        int24 spacing,
        TokenSettings calldata s,
        string calldata context,
        address platformRecipient,
        uint256 fee,
        uint256 spentWei
    ) internal {
        emit LaunchContext(token, context);
        emit LaunchSettings(
            token,
            poolId,
            hook,
            feeEscrow,
            s.quoteToken,
            spacing,
            s.buyTaxBps,
            s.sellTaxBps,
            s.burnBps,
            s.dividendBps,
            s.antiSnipe,
            s.metadataEditable,
            s.privacy
        );
        if (s.privacy) _enablePrivacy(token);
        if (fee > 0) {
            Address.sendValue(payable(platformRecipient), fee);
            emit LaunchFeePaid(token, platformRecipient, fee);
        }
        uint256 refund = msg.value - spentWei - fee;
        if (refund > 0) {
            Address.sendValue(payable(msg.sender), refund);
        }
    }

    /// @dev The init code hash of the coin a launch with these texts and settings would create
    ///      (`factory.launchTokenInitCodeHash`): it depends on the name, symbol, contract URI, metadata keys,
    ///      `metadataEditable` and whether dividends are on, not on the salt, the tax, the slots, the privacy
    ///      switch or the pins. Reads the factory's live config version, not the pin.
    function _initCodeHash(CoinText memory c, TokenSettings calldata s) internal view returns (bytes32) {
        return factory.launchTokenInitCodeHash(
            _suiteParams(c, s, new LaunchSuite.FeeSlotInput[](0), address(0), factory.configVersion())
        );
    }

    /// @dev The address of the coin a launch by `creator` with `userSalt` creates (CREATE2 from the factory's
    ///      token deployer).
    function _predictToken(address creator, bytes32 userSalt, bytes32 initCodeHash) internal view returns (address) {
        return _create2(factory.tokenDeployer(), scopedSalt(creator, userSalt), initCodeHash);
    }

    /// @dev The factory's `LaunchParams` for a coin. The views pass no slots and no creator (the init code hash
    ///      depends on neither) and the factory's live config version; a launch passes the creator's pin, so
    ///      the factory reverts `StaleConfig` when its policy moved after the creator read it. `creatorSalt` is
    ///      set by the caller; `creator = address(0)` makes this contract the creator-rights holder.
    function _suiteParams(
        CoinText memory c,
        TokenSettings calldata s,
        LaunchSuite.FeeSlotInput[] memory slots,
        address creator,
        uint64 configVersion
    ) internal view returns (LaunchSuite.LaunchParams memory params) {
        string[] memory keys = new string[](3);
        string[] memory values = new string[](3);
        keys[0] = "image";
        values[0] = c.image;
        keys[1] = "metadata";
        values[1] = c.metadata;
        keys[2] = "context";
        values[2] = c.context;

        params = LaunchSuite.LaunchParams({
            creator: address(0),
            feeSlots: slots,
            tokenName: c.name,
            tokenSymbol: c.symbol,
            tokenContractURI: s.contractURI,
            creatorSalt: bytes32(0),
            quoteToken: s.quoteToken,
            expectedConfigVersion: configVersion,
            deadline: uint64(block.timestamp),
            metadataEditable: s.metadataEditable,
            metadataKeys: keys,
            metadataValues: values,
            taxConfiguration: _taxConfiguration(s),
            // unused for payouts (no slot is the creator slot); must be a valid recipient
            creatorFeeRecipient: creator == address(0) ? _terms().platformRecipient : creator,
            integratorFeeRecipient: address(0),
            antiSnipeEnabled: s.antiSnipe
        });
    }

    function _taxConfiguration(TokenSettings calldata s) internal pure returns (LaunchSuite.TaxConfiguration memory) {
        uint32 burnShare = uint32(s.burnBps) * SHARE_MULTIPLIER;
        uint32 dividendShare = uint32(s.dividendBps) * SHARE_MULTIPLIER;
        return LaunchSuite.TaxConfiguration({
            buyTaxRate: uint32(s.buyTaxBps) * TAX_RATE_MULTIPLIER,
            sellTaxRate: uint32(s.sellTaxBps) * TAX_RATE_MULTIPLIER,
            creatorAllocationShare: LaunchSuite.PERCENTAGE_SCALE - burnShare - dividendShare,
            burnAllocationShare: burnShare,
            dividendAllocationShare: dividendShare,
            integratorAllocationShare: 0,
            minimumDividendHolding: s.minDividendHolding
        });
    }

    function _create2(address deployer, bytes32 salt, bytes32 initCodeHash) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), deployer, salt, initCodeHash)))));
    }

    // ------------------------------------------------------------------
    // Internals: privacy
    // ------------------------------------------------------------------

    function _setWrapperFactory(address wrapperFactory_) private {
        if (wrapperFactory_ != address(0) && wrapperFactory_.code.length == 0) revert WrapperFactoryNotContract();
        wrapperFactory = wrapperFactory_;
        emit WrapperFactoryUpdated(wrapperFactory_);
    }

    /// @dev Get the coin's wrapper and record it: the one the wrapper factory already has, otherwise a new one.
    ///      Reading first is what keeps a wrapper created by someone else from blocking this call
    ///      (`createWrapper` reverts when one exists). The answer is checked before it is recorded: it must be
    ///      a contract, not the coin, and name the coin as its underlying token. Callers hold the reentrancy
    ///      lock and have checked that `token` is a coin of this launcher without a recorded wrapper.
    function _enablePrivacy(address token) private returns (address wrapper) {
        IPrivacyWrapperFactory wf = IPrivacyWrapperFactory(wrapperFactory);
        if (address(wf) == address(0)) revert PrivacyUnavailable();
        wrapper = wf.getWrapper(token);
        bool created = wrapper == address(0);
        if (created) wrapper = wf.createWrapper(token);
        if (
            wrapper == address(0) || wrapper == token || wrapper.code.length == 0
                || IPrivacyWrapper(wrapper).underlying() != token
        ) revert InvalidWrapper(token, wrapper);
        wrapperOf[token] = wrapper;
        emit PrivacyEnabled(token, wrapper, address(wf), created);
    }
}
