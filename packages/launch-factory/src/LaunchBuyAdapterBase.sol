// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {ILaunchBuyAdapter} from "./interfaces/ILaunchBuyAdapter.sol";

interface ILaunchBuyFactoryWiring {
    function hook() external view returns (address hookAddress);
    function poolManager() external view returns (IPoolManager manager);
}

/// @title LaunchBuyAdapterBase
/// @notice Shared custody and reciprocal-wiring checks for immutable router-specific launch-buy adapters.
abstract contract LaunchBuyAdapterBase is ILaunchBuyAdapter, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant MAX_ROUTE_DATA_LENGTH = 4_096;

    address internal immutable _factory;
    address internal immutable _launchHook;
    address internal immutable _poolManager;
    address internal immutable _router;
    address internal immutable _swapCaller;

    error NotLaunchHook();
    error InvalidWiring();
    error InvalidRequest();
    error InvalidFunding(uint256 expectedValue, uint256 actualValue);
    error FundingTransferMismatch(uint256 expectedAmount, uint256 receivedAmount);
    error OutputBelowMinimum(uint256 minimumAmountOut, uint256 actualAmountOut);
    error ResidualBalance(address asset, uint256 expectedBalance, uint256 actualBalance);

    struct BalanceSnapshot {
        uint256 nativeBalance;
        uint256 fundingBalance;
        uint256 quoteBalance;
        uint256 launchBalance;
    }

    modifier onlyLaunchHook() {
        if (msg.sender != _launchHook) revert NotLaunchHook();
        _;
    }

    constructor(
        address launchFactory,
        address hookAddress,
        address manager,
        address underlyingRouter,
        address callbackCaller
    ) {
        if (
            launchFactory == address(0) || launchFactory.code.length == 0 || hookAddress == address(0)
                || hookAddress.code.length == 0 || manager == address(0) || manager.code.length == 0
                || underlyingRouter == address(0) || underlyingRouter.code.length == 0 || callbackCaller == address(0)
                || callbackCaller.code.length == 0 || launchFactory == hookAddress || launchFactory == manager
                || hookAddress == manager || underlyingRouter == launchFactory || underlyingRouter == hookAddress
                || underlyingRouter == manager || callbackCaller == launchFactory || callbackCaller == hookAddress
                || callbackCaller == manager
        ) revert InvalidWiring();
        if (
            ILaunchBuyFactoryWiring(launchFactory).hook() != hookAddress
                || address(ILaunchBuyFactoryWiring(launchFactory).poolManager()) != manager
        ) revert InvalidWiring();

        _factory = launchFactory;
        _launchHook = hookAddress;
        _poolManager = manager;
        _router = underlyingRouter;
        _swapCaller = callbackCaller;
    }

    function factory() external view returns (address launchFactory) {
        return _factory;
    }

    function launchHook() external view returns (address hookAddress) {
        return _launchHook;
    }

    function poolManager() external view returns (address manager) {
        return _poolManager;
    }

    function router() external view returns (address underlyingRouter) {
        return _router;
    }

    function swapCaller() external view returns (address callbackCaller) {
        return _swapCaller;
    }

    function executeLaunchBuy(LaunchBuyRequest calldata request)
        external
        payable
        onlyLaunchHook
        nonReentrant
        returns (uint256 amountOut)
    {
        _validateRequest(request);
        BalanceSnapshot memory snapshot = _snapshotBeforeFunding(request);
        _receiveFunding(request, snapshot);
        _executeRoute(request);

        uint256 launchBalanceAfter = IERC20(request.launchToken).balanceOf(address(this));
        if (launchBalanceAfter <= snapshot.launchBalance) {
            revert OutputBelowMinimum(request.minAmountOut, 0);
        }
        amountOut = launchBalanceAfter - snapshot.launchBalance;
        if (amountOut < request.minAmountOut) revert OutputBelowMinimum(request.minAmountOut, amountOut);

        IERC20(request.launchToken).safeTransfer(request.originalCreator, amountOut);
        _validateCommonBalances(request, snapshot);
    }

    function _validateRequest(LaunchBuyRequest calldata request) internal view virtual {
        if (
            request.originalCreator == address(0) || request.launchToken == address(0)
                || request.launchToken.code.length == 0 || request.amountIn == 0 || request.minAmountOut == 0
                || request.launchToken == request.fundingToken || request.routeData.length == 0
                || request.routeData.length > MAX_ROUTE_DATA_LENGTH
        ) revert InvalidRequest();
        // forge-lint: disable-next-line(block-timestamp) the Factory supplies the user's transaction deadline
        if (block.timestamp > request.deadline) revert InvalidRequest();
        if (request.fundingToken != address(0) && request.fundingToken.code.length == 0) revert InvalidRequest();

        address currency0 = Currency.unwrap(request.poolKey.currency0);
        address currency1 = Currency.unwrap(request.poolKey.currency1);
        bool currenciesMatch = (currency0 == request.launchToken && currency1 == request.quoteToken)
            || (currency1 == request.launchToken && currency0 == request.quoteToken);
        if (
            !currenciesMatch || uint160(currency0) >= uint160(currency1) || request.poolKey.fee != 0
                || request.poolKey.tickSpacing <= 0 || address(request.poolKey.hooks) != _launchHook
        ) revert InvalidRequest();

        uint256 expectedValue = request.fundingToken == address(0) ? request.amountIn : 0;
        if (msg.value != expectedValue) revert InvalidFunding(expectedValue, msg.value);
    }

    function _snapshotBeforeFunding(LaunchBuyRequest calldata request)
        internal
        view
        virtual
        returns (BalanceSnapshot memory snapshot)
    {
        snapshot.nativeBalance = address(this).balance - msg.value;
        if (request.fundingToken != address(0)) {
            snapshot.fundingBalance = IERC20(request.fundingToken).balanceOf(address(this));
        }
        if (request.quoteToken != address(0)) {
            snapshot.quoteBalance = IERC20(request.quoteToken).balanceOf(address(this));
        }
        snapshot.launchBalance = IERC20(request.launchToken).balanceOf(address(this));
    }

    function _receiveFunding(LaunchBuyRequest calldata request, BalanceSnapshot memory snapshot) internal {
        if (request.fundingToken == address(0)) return;
        IERC20 fundingAsset = IERC20(request.fundingToken);
        fundingAsset.safeTransferFrom(request.originalCreator, address(this), request.amountIn);
        uint256 balanceAfter = fundingAsset.balanceOf(address(this));
        uint256 received = balanceAfter >= snapshot.fundingBalance ? balanceAfter - snapshot.fundingBalance : 0;
        if (received != request.amountIn) revert FundingTransferMismatch(request.amountIn, received);
    }

    function _validateCommonBalances(LaunchBuyRequest calldata request, BalanceSnapshot memory snapshot) internal view {
        _requireBalance(address(0), snapshot.nativeBalance, address(this).balance);
        if (request.fundingToken != address(0)) {
            _requireBalance(
                request.fundingToken, snapshot.fundingBalance, IERC20(request.fundingToken).balanceOf(address(this))
            );
        }
        if (request.quoteToken != address(0)) {
            _requireBalance(
                request.quoteToken, snapshot.quoteBalance, IERC20(request.quoteToken).balanceOf(address(this))
            );
        }
        _requireBalance(
            request.launchToken, snapshot.launchBalance, IERC20(request.launchToken).balanceOf(address(this))
        );
    }

    function _requireBalance(address asset, uint256 expectedBalance, uint256 actualBalance) internal pure {
        if (actualBalance != expectedBalance) revert ResidualBalance(asset, expectedBalance, actualBalance);
    }

    function _executeRoute(LaunchBuyRequest calldata request) internal virtual;
}
