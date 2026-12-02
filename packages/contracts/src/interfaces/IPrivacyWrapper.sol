// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @dev The two functions Bootr's launchers call on Inco's cToken `WrapperFactory` (Base:
///      0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8, a UUPS proxy), written from its ABI as read on chain on
///      2026-12-02 at block 64969223 (implementation 0xcf103bc24727932a00c79614ce778bb6fa61d5ce):
///      - `getWrapper(token)` answers the token's wrapper, or the zero address when it has none;
///      - `createWrapper(token)` is open to anyone, deploys the token's one wrapper (a beacon proxy at a
///        CREATE2 address derived from the token) and registers it. It reverts `WrapperAlreadyExists(token)`
///        when the token has one and `UnderlyingNotContract(token)` when the token has no code, so nobody can
///        create the wrapper of a coin before the coin exists. Creation cost about 388,000 gas.
///      Design: docs/design/private-launches.md section 3.1.
interface IPrivacyWrapperFactory {
    event WrapperCreated(address indexed erc20, address indexed ctoken);

    error WrapperAlreadyExists(address erc20);
    error UnderlyingNotContract(address erc20);

    function createWrapper(address erc20) external returns (address wrapper);
    function getWrapper(address erc20) external view returns (address wrapper);
    /// @dev The vault that holds the wrapped units of every token (Base:
    ///      0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55).
    function commonVault() external view returns (address);
}

/// @dev A coin's wrapper (its private version): the launchers read `underlying()` to check that the wrapper
///      the factory answered is the coin's own. `wrap` moves `amount` of the coin from the caller, who must
///      have approved the wrapper, into the vault and credits `to` with a private balance; the returned value
///      is an encrypted-amount handle. The launchers never wrap: `wrap` is here for the tests.
interface IPrivacyWrapper {
    function underlying() external view returns (address);
    function commonVault() external view returns (address);
    function wrapperFactory() external view returns (address);
    function wrap(address to, uint256 amount) external returns (bytes32 wrappedAmount);
}
