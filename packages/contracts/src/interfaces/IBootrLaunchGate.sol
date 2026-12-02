// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @dev `BootrLaunchGate` as a launcher sees it: the owner-controlled allow-list of launchers in front of
///      `AgentGuardian.registerAgent`. A launcher that is not on the list gets `NotLauncher`.
interface IBootrLaunchGate {
    error NotLauncher();

    function guardian() external view returns (address);
    function launchers(address launcher) external view returns (bool allowed);
    function registerAgent(address kernel, address token, address creator, uint32 dormancyPeriod) external;
}
