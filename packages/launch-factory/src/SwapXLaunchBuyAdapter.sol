// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

import {ILaunchBuyAdapter} from "./interfaces/ILaunchBuyAdapter.sol";
import {IAerodromeCLFactory} from "./interfaces/IAerodromeCLFactory.sol";
import {ISwapX, IV3PoolFactory} from "./interfaces/ISwapX.sol";
import {LaunchBuyAdapterBase} from "./LaunchBuyAdapterBase.sol";

/// @title SwapXLaunchBuyAdapter
/// @notice Immutable, bounded SwapX route adapter whose final leg must buy the newly launched token.
contract SwapXLaunchBuyAdapter is LaunchBuyAdapterBase {
    using SafeERC20 for IERC20;
    using LPFeeLibrary for uint24;
    using StateLibrary for IPoolManager;

    uint8 internal constant UNISWAP_V3_SWAP_TYPE = 1;
    uint8 internal constant UNISWAP_V4_SWAP_TYPE = 2;
    uint8 internal constant AERODROME_V3_SWAP_TYPE = 4;
    uint256 internal constant MAX_HOPS = 4;
    uint256 internal constant MAX_HOOK_DATA_LENGTH = 64;
    uint24 internal constant MAX_EXTERNAL_POOL_FEE_LIMIT = 50_000;

    address public immutable wrappedNative;
    address public immutable uniswapV3Factory;
    address public immutable pancakeV3Factory;
    bool public immutable usesDeadline;
    bool public immutable allowsExplicitWrappedNative;
    uint24 public immutable maxExternalPoolFee;
    bool public immutable externalV4Enabled;
    address[] internal _aerodromeFactories;

    error InvalidRouteData();
    error UnsupportedRoute();
    error InvalidExternalPool(address pool);
    error RouterConfigurationChanged();
    error RouterPermissionNotCleared(address token, uint256 remainingAllowance);

    constructor(
        address launchFactory,
        address hookAddress,
        address manager,
        address swapXRouter,
        address callbackCaller,
        address expectedWrappedNative,
        bool routerUsesDeadline,
        bool explicitWrappedNativeSupported,
        uint24 externalPoolFeeLimit,
        bool allowExternalV4,
        address[] memory aerodromeFactories
    ) LaunchBuyAdapterBase(launchFactory, hookAddress, manager, swapXRouter, callbackCaller) {
        address configuredUniswapV3Factory = ISwapX(swapXRouter).factoryV3();
        address configuredPancakeV3Factory = ISwapX(swapXRouter).pancakeFactoryV3();
        if (
            expectedWrappedNative == address(0) || expectedWrappedNative.code.length == 0
                || ISwapX(swapXRouter).WETH() != expectedWrappedNative || ISwapX(swapXRouter).feeRate() != 0
                || ISwapX(swapXRouter).paused() || externalPoolFeeLimit == 0
                || externalPoolFeeLimit > MAX_EXTERNAL_POOL_FEE_LIMIT || aerodromeFactories.length > MAX_HOPS
        ) revert InvalidWiring();
        if (configuredUniswapV3Factory != address(0)) {
            _requireFactoryCode(configuredUniswapV3Factory);
        }
        if (configuredPancakeV3Factory != address(0)) {
            _requireFactoryCode(configuredPancakeV3Factory);
        }
        for (uint256 i = 0; i < aerodromeFactories.length; i++) {
            address factoryAddress = aerodromeFactories[i];
            _requireFactoryCode(factoryAddress);
            for (uint256 j = 0; j < i; j++) {
                if (aerodromeFactories[j] == factoryAddress) revert InvalidWiring();
            }
            _aerodromeFactories.push(factoryAddress);
        }
        wrappedNative = expectedWrappedNative;
        uniswapV3Factory = configuredUniswapV3Factory;
        pancakeV3Factory = configuredPancakeV3Factory;
        usesDeadline = routerUsesDeadline;
        allowsExplicitWrappedNative = explicitWrappedNativeSupported;
        maxExternalPoolFee = externalPoolFeeLimit;
        externalV4Enabled = allowExternalV4;
    }

    function aerodromeFactoryCount() external view returns (uint256 count) {
        return _aerodromeFactories.length;
    }

    function aerodromeFactory(uint256 index) external view returns (address factoryAddress) {
        return _aerodromeFactories[index];
    }

    function _validateRequest(ILaunchBuyAdapter.LaunchBuyRequest calldata request) internal view virtual override {
        super._validateRequest(request);
        if (request.amountIn > type(uint128).max || request.minAmountOut > type(uint128).max) {
            revert InvalidRequest();
        }
        if (request.fundingToken == wrappedNative && !allowsExplicitWrappedNative) revert UnsupportedRoute();
        _validateRouterConfiguration();
    }

    function _executeRoute(ILaunchBuyAdapter.LaunchBuyRequest calldata request) internal virtual override {
        _executeSwapXRoute(request);
    }

    function _executeSwapXRoute(ILaunchBuyAdapter.LaunchBuyRequest memory request) internal {
        ISwapX.SwapDesc[] memory descs = abi.decode(request.routeData, (ISwapX.SwapDesc[]));
        if (keccak256(request.routeData) != keccak256(abi.encode(descs))) revert InvalidRouteData();
        _validateRoute(request, descs);

        address[] memory routeAssets = _routeAssets(descs);
        uint256[] memory adapterBalances = _balances(address(this), routeAssets);
        uint256[] memory routerBalances = _balances(_router, routeAssets);
        uint256 routerNativeBalance = _router.balance;

        if (request.fundingToken != address(0)) {
            IERC20(request.fundingToken).forceApprove(_router, request.amountIn);
        }

        address feeToken = request.fundingToken;
        uint256 nativeValue;
        if (request.fundingToken == address(0)) {
            feeToken = address(0);
            nativeValue = request.amountIn;
        }
        _callRouter(descs, feeToken, request.amountIn, request.minAmountOut, request.deadline, nativeValue);

        if (request.fundingToken != address(0)) {
            IERC20(request.fundingToken).forceApprove(_router, 0);
            uint256 remainingAllowance = IERC20(request.fundingToken).allowance(address(this), _router);
            if (remainingAllowance != 0) {
                revert RouterPermissionNotCleared(request.fundingToken, remainingAllowance);
            }
        }

        _requireAdapterIntermediateBalances(request, routeAssets, adapterBalances);
        _requireRouteBalances(_router, routeAssets, routerBalances);
        if (_router.balance != routerNativeBalance) {
            revert ResidualBalance(address(0), routerNativeBalance, _router.balance);
        }
    }

    function _callRouter(
        ISwapX.SwapDesc[] memory descs,
        address feeToken,
        uint256 amountIn,
        uint256 minAmountOut,
        uint256 deadline,
        uint256 nativeValue
    ) internal virtual {
        if (usesDeadline) {
            ISwapX(_router).swap{value: nativeValue}(descs, feeToken, amountIn, minAmountOut, deadline);
        } else {
            ISwapX(_router).swap{value: nativeValue}(descs, feeToken, amountIn, minAmountOut);
        }
    }

    function _validateRoute(ILaunchBuyAdapter.LaunchBuyRequest memory request, ISwapX.SwapDesc[] memory descs)
        internal
        view
    {
        uint256 length = descs.length;
        if (length == 0 || length > MAX_HOPS) revert InvalidRouteData();

        ISwapX.SwapDesc memory first = descs[0];
        address expectedFirstToken = request.fundingToken;
        if (expectedFirstToken == address(0) && length > 1) expectedFirstToken = wrappedNative;
        if (first.tokenIn != expectedFirstToken) revert UnsupportedRoute();

        for (uint256 i = 0; i < length; i++) {
            ISwapX.SwapDesc memory desc = descs[i];
            if (desc.tokenIn == desc.tokenOut) revert UnsupportedRoute();
            if (i != 0 && descs[i - 1].tokenOut != desc.tokenIn) revert UnsupportedRoute();
            if (i + 1 == length) {
                _validateFinalLaunchLeg(request, desc);
            } else {
                _validateExternalLeg(desc);
            }
        }

        address[] memory assets = _routeAssets(descs);
        for (uint256 i = 0; i < assets.length; i++) {
            address normalizedAsset = _normalizeNative(assets[i]);
            for (uint256 j = 0; j < i; j++) {
                if (_normalizeNative(assets[j]) == normalizedAsset) revert UnsupportedRoute();
            }
        }
    }

    function _validateFinalLaunchLeg(ILaunchBuyAdapter.LaunchBuyRequest memory request, ISwapX.SwapDesc memory desc)
        internal
        view
    {
        if (
            desc.swapType != UNISWAP_V4_SWAP_TYPE || desc.tokenIn != request.quoteToken
                || desc.tokenOut != request.launchToken || desc.poolAddress != address(0)
                || desc.fee != request.poolKey.fee || desc.tickSpacing != request.poolKey.tickSpacing
                || desc.hooks != _launchHook || desc.hookData.length > MAX_HOOK_DATA_LENGTH
        ) revert UnsupportedRoute();
        address currency0 = Currency.unwrap(request.poolKey.currency0);
        address currency1 = Currency.unwrap(request.poolKey.currency1);
        if (!((desc.tokenIn == currency0 && desc.tokenOut == currency1)
                    || (desc.tokenIn == currency1 && desc.tokenOut == currency0))) revert UnsupportedRoute();
    }

    function _validateExternalLeg(ISwapX.SwapDesc memory desc) internal view {
        if (
            desc.tokenIn == address(0) || desc.tokenOut == address(0) || desc.tokenIn.code.length == 0
                || desc.tokenOut.code.length == 0 || desc.hooks != address(0) || desc.hookData.length != 0
        ) revert UnsupportedRoute();

        if (desc.swapType == UNISWAP_V3_SWAP_TYPE) {
            if (
                desc.poolAddress == address(0) || desc.poolAddress.code.length == 0 || desc.fee == 0
                    || desc.fee > maxExternalPoolFee || desc.tickSpacing != 0 || !_isApprovedV3Pool(desc)
            ) {
                revert InvalidExternalPool(desc.poolAddress);
            }
            return;
        }
        if (desc.swapType == AERODROME_V3_SWAP_TYPE) {
            if (
                desc.poolAddress == address(0) || desc.poolAddress.code.length == 0 || desc.fee != 0
                    || desc.tickSpacing <= 0 || !_isApprovedAerodromePoolAndFee(desc)
            ) {
                revert InvalidExternalPool(desc.poolAddress);
            }
            return;
        }
        if (desc.swapType == UNISWAP_V4_SWAP_TYPE) {
            _validateExternalV4Pool(desc);
            return;
        }
        revert UnsupportedRoute();
    }

    function _validateExternalV4Pool(ISwapX.SwapDesc memory desc) internal view {
        if (
            !externalV4Enabled || desc.poolAddress != address(0) || desc.fee.isDynamicFee()
                || desc.fee > maxExternalPoolFee || desc.tickSpacing < TickMath.MIN_TICK_SPACING
                || desc.tickSpacing > TickMath.MAX_TICK_SPACING
        ) revert InvalidExternalPool(desc.poolAddress);

        (Currency currency0, Currency currency1) = uint160(desc.tokenIn) < uint160(desc.tokenOut)
            ? (Currency.wrap(desc.tokenIn), Currency.wrap(desc.tokenOut))
            : (Currency.wrap(desc.tokenOut), Currency.wrap(desc.tokenIn));
        PoolKey memory poolKey = PoolKey({
            currency0: currency0,
            currency1: currency1,
            fee: desc.fee,
            tickSpacing: desc.tickSpacing,
            hooks: IHooks(address(0))
        });
        PoolId poolId = poolKey.toId();
        IPoolManager manager = IPoolManager(_poolManager);
        (uint160 sqrtPriceX96,,,) = manager.getSlot0(poolId);
        if (sqrtPriceX96 == 0 || manager.getLiquidity(poolId) == 0) revert InvalidExternalPool(address(0));
    }

    function _isApprovedV3Pool(ISwapX.SwapDesc memory desc) internal view returns (bool) {
        if (_readV3Pool(uniswapV3Factory, desc) == desc.poolAddress) return true;
        if (pancakeV3Factory == address(0)) return false;
        return _readV3Pool(pancakeV3Factory, desc) == desc.poolAddress;
    }

    function _readV3Pool(address factoryAddress, ISwapX.SwapDesc memory desc) internal view returns (address pool) {
        if (factoryAddress == address(0)) return address(0);
        try IV3PoolFactory(factoryAddress).getPool(desc.tokenIn, desc.tokenOut, desc.fee) returns (address value) {
            return value;
        } catch {
            return address(0);
        }
    }

    function _isApprovedAerodromePoolAndFee(ISwapX.SwapDesc memory desc) internal view virtual returns (bool) {
        for (uint256 i = 0; i < _aerodromeFactories.length; i++) {
            IAerodromeCLFactory factory = IAerodromeCLFactory(_aerodromeFactories[i]);
            try factory.getPool(desc.tokenIn, desc.tokenOut, desc.tickSpacing) returns (address value) {
                if (value != desc.poolAddress) continue;
                try factory.getSwapFee(value) returns (uint24 fee) {
                    return fee <= maxExternalPoolFee;
                } catch {
                    return false;
                }
            } catch {}
        }
        return false;
    }

    function _validateRouterConfiguration() internal view {
        if (
            ISwapX(_router).WETH() != wrappedNative || ISwapX(_router).feeRate() != 0 || ISwapX(_router).paused()
                || ISwapX(_router).factoryV3() != uniswapV3Factory
                || ISwapX(_router).pancakeFactoryV3() != pancakeV3Factory
        ) revert RouterConfigurationChanged();
    }

    function _routeAssets(ISwapX.SwapDesc[] memory descs) internal pure returns (address[] memory assets) {
        assets = new address[](descs.length + 1);
        assets[0] = descs[0].tokenIn;
        for (uint256 i = 0; i < descs.length; i++) {
            assets[i + 1] = descs[i].tokenOut;
        }
    }

    function _balances(address account, address[] memory assets) internal view returns (uint256[] memory values) {
        values = new uint256[](assets.length);
        for (uint256 i = 0; i < assets.length; i++) {
            address asset = assets[i];
            values[i] = asset == address(0) ? account.balance : IERC20(asset).balanceOf(account);
        }
    }

    function _requireAdapterIntermediateBalances(
        ILaunchBuyAdapter.LaunchBuyRequest memory request,
        address[] memory assets,
        uint256[] memory expectedBalances
    ) internal view {
        for (uint256 i = 0; i < assets.length; i++) {
            address asset = assets[i];
            if (asset == request.fundingToken || asset == request.quoteToken || asset == request.launchToken) continue;
            uint256 actualBalance = asset == address(0) ? address(this).balance : IERC20(asset).balanceOf(address(this));
            if (actualBalance != expectedBalances[i]) {
                revert ResidualBalance(asset, expectedBalances[i], actualBalance);
            }
        }
    }

    function _requireRouteBalances(address account, address[] memory assets, uint256[] memory expectedBalances)
        internal
        view
    {
        for (uint256 i = 0; i < assets.length; i++) {
            address asset = assets[i];
            uint256 actualBalance = asset == address(0) ? account.balance : IERC20(asset).balanceOf(account);
            if (actualBalance != expectedBalances[i]) {
                revert ResidualBalance(asset, expectedBalances[i], actualBalance);
            }
        }
    }

    function _normalizeNative(address asset) internal view returns (address normalizedAsset) {
        return asset == address(0) ? wrappedNative : asset;
    }

    function _requireFactoryCode(address factoryAddress) internal view {
        if (
            factoryAddress == address(0) || factoryAddress.code.length == 0 || factoryAddress == _factory
                || factoryAddress == _launchHook || factoryAddress == _poolManager || factoryAddress == _router
        ) revert InvalidWiring();
    }
}
