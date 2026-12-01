// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IAerodromeCLFactory {
    event TickSpacingEnabled(int24 indexed tickSpacing, uint24 indexed fee);

    function tickSpacingToFee(int24 tickSpacing) external view returns (uint24 fee);

    function tickSpacings() external view returns (int24[] memory);

    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address pool);

    function getSwapFee(address pool) external view returns (uint24 fee);
}
