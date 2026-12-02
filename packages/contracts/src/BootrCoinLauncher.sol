// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BootrLaunchBase} from "./BootrLaunchBase.sol";
import {LaunchSuite} from "./interfaces/ILaunchFactory.sol";

/// @title BootrCoinLauncher
/// @notice Launches a coin without an agent on Bootr's launch factory (docs/design/private-launches.md section
///         2.4): no treasury, no identity, no fuel, no guardian. One transaction creates the coin and its Uniswap
///         v4 pool with the creator's token settings and privacy choice (`BootrLaunchBase`), runs the dev buy,
///         and pays the launch fee.
///
///         One fee slot comes first and is locked: the platform's, at this launcher's share of the pool left
///         after the protocol share, rounded down, with this contract as admin. The creator rows follow (up to
///         six: the factory's seven slots minus the platform's), each with its own admin.
///
///         Paired assets. A coin may pair with anything the factory has registered, stock tokens included: the
///         factory's own registry is the list. The owner can block single assets (`setQuoteBlocked`).
///
///         Dev buy, at most one of:
///         - `devBuyWei`: funded in native ETH. One hop into an ETH pool; into an ERC-20 pool it needs the
///           owner's Uniswap v3 WETH -> quote route (`setDevBuyRoute`).
///         - `devBuyQuote`: funded in the pool's own ERC-20 paired asset, pulled from the creator (who approves
///           this contract for that amount). One hop, no route needed, so it works for every pair.
contract BootrCoinLauncher is BootrLaunchBase {
    // ------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------

    /// @notice What the creator launches besides the token settings.
    struct CoinParams {
        string name;
        string symbol;
        string image;
        string metadata; // the coin's metadata JSON
        string context;
        bytes32 salt; // mined by the web so that predictToken(creator, p, s) ends in 0xbbbb
        uint256 devBuyWei; // dev buy funded in native ETH (sent with the call)
        uint256 devBuyQuote; // dev buy funded in the ERC-20 paired asset, pulled from the creator
    }

    /// @notice The launcher's own numbers for future launches (owner-settable within fixed bounds).
    struct CoinDefaults {
        uint16 platformShareBps; // the platform's slot, of the pool left after the protocol share: at least
            // minPlatformBps and 1, at most 5000, rounded down
        address platformRecipient;
        uint24 minTaxBps; // each side's tax, hundredths of a bip (the factory's policy is enforced on top)
        uint24 maxTaxBps;
        uint8 maxRewardRows; // creator rows: the creator's own row plus extras, 1..6 (7 slots - platform)
    }

    // ------------------------------------------------------------------
    // Constants / storage
    // ------------------------------------------------------------------

    /// @notice Creator rows: the factory's seven slots minus the platform's.
    uint8 public constant MAX_REWARD_ROWS = LaunchSuite.MAX_FEE_SLOTS - 1;

    CoinDefaults public coinDefaults;
    /// @notice Paired assets the owner has taken off this launcher (everything else the factory has registered
    ///         is admitted).
    mapping(address quote => bool) public blockedQuote;

    // ------------------------------------------------------------------
    // Events / errors
    // ------------------------------------------------------------------

    /// @notice A coin without an agent was launched. `platformShareBps` and `platformRecipient` are the locked
    ///         slot's terms; the settings are in `LaunchSettings` of the same receipt.
    event CoinLaunched(
        address indexed token, address indexed creator, uint16 platformShareBps, address platformRecipient
    );
    event CoinDefaultsUpdated(CoinDefaults defaults);
    event QuoteBlockedUpdated(address indexed quote, bool blocked);

    /// @notice The owner has blocked this paired asset on this launcher.
    error QuoteBlocked(address quote);
    /// @notice The factory has no such paired asset.
    error QuoteNotRegistered(address quote);

    // ------------------------------------------------------------------
    // Constructor / admin
    // ------------------------------------------------------------------

    /// @param factory_ Bootr's launch factory (its hook and fee escrow are read from it).
    /// @param weth_ The launch-buy adapter's wrapped native (first token of a two-hop dev buy).
    /// @param uniswapV3Factory_ The Uniswap v3 factory every dev-buy first hop must be a pool of.
    /// @param wrapperFactory_ Inco's wrapper factory; the zero address starts with private launches off.
    constructor(
        address owner_,
        address factory_,
        address weth_,
        address uniswapV3Factory_,
        address wrapperFactory_,
        CoinDefaults memory defaults,
        uint16 minPlatformBps_
    ) BootrLaunchBase(owner_, factory_, weth_, uniswapV3Factory_, wrapperFactory_, minPlatformBps_) {
        _setCoinDefaults(defaults);
    }

    function setCoinDefaults(CoinDefaults calldata d) external onlyOwner {
        _setCoinDefaults(d);
    }

    /// @notice Block or admit again a paired asset on this launcher (`address(0)` = native ETH).
    function setQuoteBlocked(address quote, bool blocked) external onlyOwner {
        blockedQuote[quote] = blocked;
        emit QuoteBlockedUpdated(quote, blocked);
    }

    // ------------------------------------------------------------------
    // Launch
    // ------------------------------------------------------------------

    function launch(CoinParams calldata p, TokenSettings calldata s)
        external
        payable
        nonReentrant
        whenNotPaused
        returns (address token)
    {
        Terms memory t = _terms();
        DevBuy memory buy = DevBuy({weiIn: p.devBuyWei, quoteIn: p.devBuyQuote});
        // every per-launch rule, before any external call that changes state
        uint16[] memory weights = _slotWeights(s, t);
        _checkStrings(p, s);
        (uint256 fee, uint256 factoryFee) = _checkLaunch(s, t, buy);

        address creator = msg.sender;

        // coin + pool + seeded liquidity (+ dev buy, forwarded to the creator), then the launcher's records
        bytes32 poolId;
        int24 spacing;
        (token, poolId, spacing) =
            _createToken(_text(p), s, _feeSlots(s, weights, t, address(0)), creator, p.salt, buy, factoryFee);
        _recordCoin(token, s, creator, spacing);

        // events, the coin's private version when the creator chose privacy, the launch fee to the platform,
        // excess ETH back to the creator
        emit CoinLaunched(token, creator, t.platformShareBps, t.platformRecipient);
        _finishLaunch(token, poolId, spacing, s, p.context, t.platformRecipient, fee, p.devBuyWei + factoryFee);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice The init code hash of the token `launch(p, s)` would create. The web mines `p.salt` locally
    ///         against it: `predictToken` must end in `0xbbbb`. Reverts on the strings exactly as `launch` would.
    function tokenInitCodeHash(CoinParams calldata p, TokenSettings calldata s) public view returns (bytes32) {
        _checkStrings(p, s);
        return _initCodeHash(_text(p), s);
    }

    /// @notice The token address `launch(p, s)` by `creator` creates.
    function predictToken(address creator, CoinParams calldata p, TokenSettings calldata s)
        external
        view
        returns (address)
    {
        return _predictToken(creator, p.salt, tokenInitCodeHash(p, s));
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _setCoinDefaults(CoinDefaults memory d) internal {
        _checkTerms(_termsOf(d), MAX_REWARD_ROWS);
        coinDefaults = d;
        emit CoinDefaultsUpdated(d);
    }

    function _terms() internal view override returns (Terms memory) {
        return _termsOf(coinDefaults);
    }

    function _termsOf(CoinDefaults memory d) internal pure returns (Terms memory) {
        return Terms({
            agentShareBps: 0,
            platformShareBps: d.platformShareBps,
            platformRecipient: d.platformRecipient,
            minTaxBps: d.minTaxBps,
            maxTaxBps: d.maxTaxBps,
            maxRewardRows: d.maxRewardRows
        });
    }

    /// @dev Any paired asset the factory has registered, unless the owner blocked it. The registration is read
    ///      here, before anything moves, so that a dev buy funded in the paired asset never touches a token the
    ///      factory does not know.
    function _checkQuote(address quote) internal view override {
        if (blockedQuote[quote]) revert QuoteBlocked(quote);
        (bool registered,,) = factory.quoteConfig(quote);
        if (!registered) revert QuoteNotRegistered(quote);
    }

    function _checkStrings(CoinParams calldata p, TokenSettings calldata s) internal pure {
        _checkCoinStrings(p.name, p.symbol, p.image, p.metadata, p.context, s.contractURI);
    }

    function _text(CoinParams calldata p) internal pure returns (CoinText memory) {
        return CoinText({name: p.name, symbol: p.symbol, image: p.image, metadata: p.metadata, context: p.context});
    }
}
