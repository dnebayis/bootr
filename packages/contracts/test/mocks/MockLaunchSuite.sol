// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {ILaunchFactory, LaunchSuite} from "../../src/interfaces/ILaunchFactory.sol";
import {IPrivacyWrapperFactory} from "../../src/interfaces/IPrivacyWrapper.sol";
import {MockERC20} from "./MockERC20.sol";

/// @dev The hook as the launchers read it at deploy: where the fees land.
contract MockLaunchHook {
    address public feeEscrow;

    constructor(address feeEscrow_) {
        feeEscrow = feeEscrow_;
    }
}

/// @dev The launch-buy adapter's funding step: it pulls the funding token from the factory's caller.
contract MockLaunchBuyAdapter {
    function pull(address token, address from, uint256 amount) external {
        IERC20(token).transferFrom(from, address(this), amount);
    }
}

/// @dev Bootr's launch factory as far as the launchers' unit tests reach it. It keeps the rules a launcher
///      depends on (the native fee must be paid exactly, the config version must be the live one, the paired
///      asset must be registered, a dev buy delivers at least the minimum to the caller and takes its funding
///      from the caller through the adapter) and records what it was handed. The coin is a plain mock ERC-20 at
///      an ordinary address: address prediction and the 0xbbbb suffix are tested on the fork.
contract MockLaunchFactory {
    address public hook;
    address public tokenDeployer = address(0xDE9107E4);
    address public launchBuyAdapter;
    uint64 public configVersion = 7;
    int24 public tickSpacing = 200;
    uint256 public nativeLaunchFee;
    /// @dev What a dev buy delivers.
    uint256 public devBuyOut = 1_000_000e18;
    mapping(address quote => bool) public registeredQuote;

    // recorded
    uint256 public launches;
    address public lastLaunched;
    address public lastCaller;
    uint256 public lastValue;
    bytes internal _lastParams;
    bytes internal _lastBuy;
    address public lastEditedToken;
    string public lastKey;
    string public lastEditValue;
    uint256 public edits;

    constructor(address feeEscrow_) {
        hook = address(new MockLaunchHook(feeEscrow_));
        launchBuyAdapter = address(new MockLaunchBuyAdapter());
        registeredQuote[address(0)] = true;
    }

    // --- test controls ---

    function setConfigVersion(uint64 v) external {
        configVersion = v;
    }

    function setTickSpacing(int24 spacing) external {
        tickSpacing = spacing;
    }

    function setNativeLaunchFee(uint256 fee) external {
        nativeLaunchFee = fee;
    }

    function setDevBuyOut(uint256 amount) external {
        devBuyOut = amount;
    }

    function setLaunchBuyAdapter(address adapter) external {
        launchBuyAdapter = adapter;
    }

    function setQuoteRegistered(address quote, bool registered) external {
        registeredQuote[quote] = registered;
    }

    function lastParams() external view returns (LaunchSuite.LaunchParams memory) {
        return abi.decode(_lastParams, (LaunchSuite.LaunchParams));
    }

    function lastBuy() external view returns (LaunchSuite.LaunchBuyParams memory) {
        return abi.decode(_lastBuy, (LaunchSuite.LaunchBuyParams));
    }

    // --- the factory surface ---

    function quoteConfig(address quote) external view returns (bool, uint8, int24) {
        return (registeredQuote[quote], 18, 0);
    }

    /// @dev Answers with the config version it was handed, so a test sees which one a view passed.
    function launchTokenInitCodeHash(LaunchSuite.LaunchParams calldata lp) external pure returns (bytes32) {
        return bytes32(uint256(lp.expectedConfigVersion));
    }

    function updateTokenExtraMetadata(address token, string calldata key, string calldata value) external {
        lastEditedToken = token;
        lastKey = key;
        lastEditValue = value;
        ++edits;
    }

    function createLaunch(LaunchSuite.LaunchParams calldata lp) external payable returns (address token, bytes32) {
        require(msg.value == nativeLaunchFee, "mock: native launch fee");
        token = _create(lp);
        delete _lastBuy;
        return (token, keccak256(abi.encode(token)));
    }

    function createLaunchAndBuy(LaunchSuite.LaunchParams calldata lp, LaunchSuite.LaunchBuyParams calldata buy)
        external
        payable
        returns (address token, bytes32, uint256 amountOut)
    {
        if (launchBuyAdapter == address(0)) revert ILaunchFactory.LaunchBuyAdapterNotConfigured();
        if (buy.amountIn == 0 || buy.minAmountOut == 0 || buy.routeData.length == 0) {
            revert ILaunchFactory.InvalidLaunchBuyParams();
        }
        uint256 expected = nativeLaunchFee + (buy.fundingToken == address(0) ? buy.amountIn : 0);
        require(msg.value == expected, "mock: launch buy payment");
        token = _create(lp);
        if (buy.fundingToken != address(0)) {
            MockLaunchBuyAdapter(launchBuyAdapter).pull(buy.fundingToken, msg.sender, buy.amountIn);
        }
        amountOut = devBuyOut;
        require(amountOut >= buy.minAmountOut, "mock: output below minimum");
        MockERC20(token).mint(msg.sender, amountOut);
        _lastBuy = abi.encode(buy);
        return (token, keccak256(abi.encode(token)), amountOut);
    }

    function _create(LaunchSuite.LaunchParams calldata lp) internal returns (address token) {
        if (lp.expectedConfigVersion != configVersion) {
            revert ILaunchFactory.StaleConfig(lp.expectedConfigVersion, configVersion);
        }
        if (!registeredQuote[lp.quoteToken]) revert ILaunchFactory.QuoteNotRegistered();
        token = address(new MockERC20(lp.tokenName, lp.tokenSymbol, 18));
        ++launches;
        lastLaunched = token;
        lastCaller = msg.sender;
        lastValue = msg.value;
        _lastParams = abi.encode(lp);
    }
}

/// @dev A coin's private version as the launchers check it.
contract MockPrivacyWrapper {
    address public underlying;

    constructor(address underlying_) {
        underlying = underlying_;
    }
}

/// @dev Inco's wrapper factory as read on chain: one wrapper per token, `createWrapper` open to anyone,
///      reverting when the token has a wrapper or has no code.
contract MockWrapperFactory {
    mapping(address erc20 => address) public getWrapper;
    uint256 public created;

    function createWrapper(address erc20) external returns (address wrapper) {
        if (getWrapper[erc20] != address(0)) revert IPrivacyWrapperFactory.WrapperAlreadyExists(erc20);
        if (erc20.code.length == 0) revert IPrivacyWrapperFactory.UnderlyingNotContract(erc20);
        wrapper = address(new MockPrivacyWrapper(erc20));
        getWrapper[erc20] = wrapper;
        ++created;
        emit IPrivacyWrapperFactory.WrapperCreated(erc20, wrapper);
    }
}

/// @dev The Uniswap v3 factory's `getPool`: the pools the test registers, order-insensitive, zero for none.
contract MockV3PoolFactory {
    mapping(bytes32 => address) internal _pools;

    function setPool(address a, address b, uint24 fee, address pool) external {
        _pools[_key(a, b, fee)] = pool;
    }

    function getPool(address a, address b, uint24 fee) external view returns (address) {
        return _pools[_key(a, b, fee)];
    }

    function _key(address a, address b, uint24 fee) internal pure returns (bytes32) {
        (address lo, address hi) = a < b ? (a, b) : (b, a);
        return keccak256(abi.encode(lo, hi, fee));
    }
}

/// @dev An account the kernel factory created.
contract MockAgentAccount {}

/// @dev The kernel factory: one account per (init data, salt), at an address `getAddress` predicts; creating it
///      again answers the same account.
contract MockKernelFactory {
    mapping(bytes32 => address) public accounts;
    uint256 public created;

    function createAccount(bytes calldata data, bytes32 salt) external payable returns (address account) {
        bytes32 key = keccak256(abi.encode(data, salt));
        account = accounts[key];
        if (account == address(0)) {
            account = address(new MockAgentAccount{salt: key}());
            accounts[key] = account;
            ++created;
        }
    }

    function getAddress(bytes calldata data, bytes32 salt) external view returns (address) {
        bytes32 key = keccak256(abi.encode(data, salt));
        return address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(
                            bytes1(0xff), address(this), key, keccak256(type(MockAgentAccount).creationCode)
                        )
                    )
                )
            )
        );
    }
}

/// @dev The ERC-8004 identity registry: `register` mints the next id to the caller, `transferFrom` moves it.
contract MockIdentityRegistry {
    uint256 public nextId = 1;
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => string) public tokenURI;

    function register(string calldata agentURI) external returns (uint256 agentId) {
        agentId = nextId++;
        ownerOf[agentId] = msg.sender;
        tokenURI[agentId] = agentURI;
    }

    function transferFrom(address from, address to, uint256 tokenId) external {
        require(ownerOf[tokenId] == from && msg.sender == from, "mock: not the owner");
        ownerOf[tokenId] = to;
    }
}

/// @dev The launch gate: records the registration, and refuses a launcher that is not on its list.
contract MockLaunchGate {
    mapping(address launcher => bool) public launchers;
    address public lastKernel;
    address public lastToken;
    address public lastCreator;
    uint32 public lastDormancy;
    uint256 public registrations;

    error NotLauncher();

    function setLauncher(address launcher, bool allowed) external {
        launchers[launcher] = allowed;
    }

    function registerAgent(address kernel, address token, address creator, uint32 dormancyPeriod) external {
        if (!launchers[msg.sender]) revert NotLauncher();
        lastKernel = kernel;
        lastToken = token;
        lastCreator = creator;
        lastDormancy = dormancyPeriod;
        ++registrations;
    }
}
