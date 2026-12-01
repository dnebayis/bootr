// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title ISwapX
/// @notice Minimal interface for the reviewed SwapX exact-input route shape.
interface ISwapX {
    struct SwapDesc {
        uint8 swapType;
        address tokenIn;
        address tokenOut;
        address poolAddress;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bytes hookData;
    }

    function WETH() external view returns (address wrappedNative);
    function factoryV3() external view returns (address factory);
    function pancakeFactoryV3() external view returns (address factory);
    function feeRate() external view returns (uint256 rate);
    function paused() external view returns (bool isPaused);

    function swap(SwapDesc[] calldata descs, address feeToken, uint256 amountIn, uint256 minReturn, uint256 deadline)
        external
        payable;

    function swap(SwapDesc[] calldata descs, address feeToken, uint256 amountIn, uint256 minReturn) external payable;
}

interface IV3PoolFactory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}
