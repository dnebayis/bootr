// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IAerodromeCLFactory} from "./interfaces/IAerodromeCLFactory.sol";
import {IAerodromeCLPool} from "./interfaces/IAerodromeCLPool.sol";
import {ISwapX} from "./interfaces/ISwapX.sol";
import {SwapXLaunchBuyAdapter} from "./SwapXLaunchBuyAdapter.sol";

/// @title MetaDexSwapXLaunchBuyAdapter
/// @notice Base SwapX launch-buy adapter that also routes through Aero (Dromos MetaDEX) Slipstream pools.
/// @dev The Aero MetaDEX CL factory has no `getSwapFee(pool)`; each of its pools reports its fee through `fee()`.
/// The factories that use that fee source are fixed at deployment, like every other adapter dependency. A factory
/// not listed keeps the inherited `getSwapFee` check, so the older Aerodrome factories behave exactly as before.
contract MetaDexSwapXLaunchBuyAdapter is SwapXLaunchBuyAdapter {
    mapping(address factoryAddress => bool) internal _usesPoolFee;
    address[] internal _poolFeeAerodromeFactories;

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
        address[] memory aerodromeFactories,
        address[] memory poolFeeAerodromeFactories
    )
        SwapXLaunchBuyAdapter(
            launchFactory,
            hookAddress,
            manager,
            swapXRouter,
            callbackCaller,
            expectedWrappedNative,
            routerUsesDeadline,
            explicitWrappedNativeSupported,
            externalPoolFeeLimit,
            allowExternalV4,
            aerodromeFactories
        )
    {
        if (poolFeeAerodromeFactories.length == 0) revert InvalidWiring();
        for (uint256 i = 0; i < poolFeeAerodromeFactories.length; i++) {
            address factoryAddress = poolFeeAerodromeFactories[i];
            if (_usesPoolFee[factoryAddress] || !_isConfiguredAerodromeFactory(factoryAddress)) revert InvalidWiring();
            _usesPoolFee[factoryAddress] = true;
            _poolFeeAerodromeFactories.push(factoryAddress);
        }
    }

    function poolFeeAerodromeFactoryCount() external view returns (uint256 count) {
        return _poolFeeAerodromeFactories.length;
    }

    function poolFeeAerodromeFactory(uint256 index) external view returns (address factoryAddress) {
        return _poolFeeAerodromeFactories[index];
    }

    function usesPoolFee(address factoryAddress) external view returns (bool) {
        return _usesPoolFee[factoryAddress];
    }

    function _isApprovedAerodromePoolAndFee(ISwapX.SwapDesc memory desc) internal view override returns (bool) {
        for (uint256 i = 0; i < _aerodromeFactories.length; i++) {
            IAerodromeCLFactory factory = IAerodromeCLFactory(_aerodromeFactories[i]);
            try factory.getPool(desc.tokenIn, desc.tokenOut, desc.tickSpacing) returns (address value) {
                if (value != desc.poolAddress) continue;
                if (_usesPoolFee[address(factory)]) {
                    try IAerodromeCLPool(value).fee() returns (uint24 fee) {
                        return fee <= maxExternalPoolFee;
                    } catch {
                        return false;
                    }
                }
                try factory.getSwapFee(value) returns (uint24 fee) {
                    return fee <= maxExternalPoolFee;
                } catch {
                    return false;
                }
            } catch {}
        }
        return false;
    }

    function _isConfiguredAerodromeFactory(address factoryAddress) internal view returns (bool) {
        for (uint256 i = 0; i < _aerodromeFactories.length; i++) {
            if (_aerodromeFactories[i] == factoryAddress) return true;
        }
        return false;
    }
}
