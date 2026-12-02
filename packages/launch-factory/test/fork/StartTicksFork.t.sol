// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, console2} from "forge-std/Test.sol";

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";

import {DeployLaunchFactory} from "../../script/DeployLaunchFactory.s.sol";
import {IRWAQuoteRegistry} from "../../src/interfaces/IRWAQuoteRegistry.sol";
import {TaxLaunchHook} from "../../src/tax/TaxLaunchHook.sol";
import {TaxLaunchpadFactoryCore} from "../../src/tax/TaxLaunchpadFactoryCore.sol";
import {TaxRWAERC20LaunchpadFactory} from "../../src/tax/TaxRWAERC20LaunchpadFactory.sol";

/// @notice Fork test of the pair start ticks on the launch factory: what the supervisor's start-tick mirror does
///         on chain (apps/supervisor/src/start-ticks.ts; docs/design/private-launches.md section 2.2, decision D5).
///
///         A coin opens at the start tick of the asset it is paired with. The owner and the price updater, and
///         nobody else, move that tick, one pair at a time or up to 64 pairs in one transaction, each guarded by
///         the revision the sender read. The mirror sends batches of that kind, sorted by token address, with the
///         source factory's start ticks.
///
///         Setup and RPC are those of `LaunchFactoryFork.t.sol`: `DeployLaunchFactory.deploy` on a Base mainnet
///         fork pinned to a recent round block (`BASE_RPC_URL`, `LAUNCH_FACTORY_FORK_BLOCK`). Nothing here trades,
///         so every test runs the same under stock `forge` and under `base-forge`.
contract StartTicksForkTest is Test {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPoolManager constant POOL_MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    address constant NATIVE = address(0);
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address constant AAPL = 0xb200000000000000000000C2e324d24d7eEcd1fb; // AAPLc, a Base-native stock token
    string constant QUOTE_LIST = "../../docs/research/data/v5-base-quote-tokens.json";

    uint256 constant SCALE = 100_000_000;
    uint256 constant FORK_BLOCK_ROUNDING = 30_000;
    uint256 constant MAX_BATCH = 64;

    DeployLaunchFactory script;
    DeployLaunchFactory.Deployment d;
    TaxRWAERC20LaunchpadFactory factory;
    int24 spacing;
    uint256 launched;

    // Labels are namespaced: generic labels resolve to contracts on mainnet.
    address deployer = makeAddr("bootr.fork.startticks.deployer");
    address owner = makeAddr("bootr.fork.startticks.owner");
    address protocolFeeRecipient = makeAddr("bootr.fork.startticks.protocolFeeRecipient");
    address priceUpdater = makeAddr("bootr.fork.startticks.priceUpdater");
    address creator = makeAddr("bootr.fork.startticks.creator");
    address stranger = makeAddr("bootr.fork.startticks.stranger");

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://base-rpc.publicnode.com"));
        uint256 forkBlock = vm.envOr("LAUNCH_FACTORY_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) {
            vm.createSelectFork(rpc);
            forkBlock = block.number - block.number % FORK_BLOCK_ROUNDING;
        }
        vm.createSelectFork(rpc, forkBlock);
        require(block.chainid == 8453, "not a Base mainnet fork");

        script = new DeployLaunchFactory();
        d = script.deploy(
            DeployLaunchFactory.Params({
                deployer: deployer, owner: owner, protocolFeeRecipient: protocolFeeRecipient, priceUpdater: priceUpdater
            })
        );
        factory = d.factory;
        spacing = factory.tickSpacing();

        // what the owner does after the deploy script
        vm.startPrank(owner);
        factory.acceptOwnership();
        factory.setLaunchCreationEnabled(true);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Who may move a start tick
    // ------------------------------------------------------------------

    function test_theOwnerAndThePriceUpdaterMoveAStartTickWithTheRevisionTheyRead() public {
        (, uint8 decimals, int24 start) = factory.quoteConfig(USDC);
        assertEq(factory.quoteRevision(USDC), 1, "a registered pair starts at revision 1");
        uint64 configVersion = factory.configVersion();

        // the price updater, one pair
        vm.expectEmit(true, false, false, true, address(factory));
        emit TaxLaunchpadFactoryCore.QuoteStartTickUpdated(USDC, start, start + spacing, 2);
        vm.prank(priceUpdater);
        factory.setQuoteStartTick(USDC, start + spacing, 1);
        _assertPair(USDC, decimals, start + spacing, 2);

        // the owner, the batch form, with the revision the first update left
        vm.prank(owner);
        factory.batchSetQuoteStartTicks(_one(USDC, start - 3 * spacing, 2));
        _assertPair(USDC, decimals, start - 3 * spacing, 3);

        // and the price updater's batch form
        vm.prank(priceUpdater);
        factory.batchSetQuoteStartTicks(_one(USDC, start, 3));
        _assertPair(USDC, decimals, start, 4);

        // an update to the tick the pair already has changes nothing, not even the revision
        vm.prank(priceUpdater);
        factory.setQuoteStartTick(USDC, start, 4);
        _assertPair(USDC, decimals, start, 4);

        // a start tick is not part of the launch configuration: moving it does not make a launch that was
        // prepared before the move stale
        assertEq(factory.configVersion(), configVersion, "config version unchanged by start-tick updates");
        // the other pairs were not touched
        assertEq(factory.quoteRevision(NATIVE), 1, "ETH untouched");
        assertEq(factory.quoteRevision(AAPL), 1, "AAPLc untouched");
    }

    function test_aWrongRevisionReverts_andOneStaleEntryRevertsTheWholeBatch() public {
        (,, int24 usdcStart) = factory.quoteConfig(USDC);
        (,, int24 ethStart) = factory.quoteConfig(NATIVE);

        // too new and too old
        vm.startPrank(priceUpdater);
        vm.expectRevert(abi.encodeWithSelector(TaxRWAERC20LaunchpadFactory.StaleQuoteRevision.selector, USDC, 2, 1));
        factory.setQuoteStartTick(USDC, usdcStart + spacing, 2);
        vm.expectRevert(abi.encodeWithSelector(TaxRWAERC20LaunchpadFactory.StaleQuoteRevision.selector, USDC, 0, 1));
        factory.setQuoteStartTick(USDC, usdcStart + spacing, 0);
        vm.stopPrank();

        // The case the revision exists for: somebody moves the pair after the mirror read it. The mirror's batch,
        // built on revision 1, must not overwrite the newer value, and the rest of the batch goes down with it.
        vm.prank(owner);
        factory.setQuoteStartTick(USDC, usdcStart + 10 * spacing, 1);
        IRWAQuoteRegistry.QuoteTickUpdate[] memory batch = new IRWAQuoteRegistry.QuoteTickUpdate[](2);
        batch[0] = _update(NATIVE, ethStart + spacing, 1); // fine by itself
        batch[1] = _update(USDC, usdcStart + spacing, 1); // read before the owner's move
        vm.prank(priceUpdater);
        vm.expectRevert(abi.encodeWithSelector(TaxRWAERC20LaunchpadFactory.StaleQuoteRevision.selector, USDC, 1, 2));
        factory.batchSetQuoteStartTicks(batch);
        _assertPair(USDC, 6, usdcStart + 10 * spacing, 2);
        _assertPair(NATIVE, 18, ethStart, 1);

        // read again, send again: it goes
        batch[1] = _update(USDC, usdcStart + spacing, 2);
        vm.prank(priceUpdater);
        factory.batchSetQuoteStartTicks(batch);
        _assertPair(USDC, 6, usdcStart + spacing, 3);
        _assertPair(NATIVE, 18, ethStart + spacing, 2);
    }

    function test_aStrangerCannotMoveAStartTick_norAPriceUpdaterTheOwnerRemoved() public {
        (,, int24 start) = factory.quoteConfig(USDC);

        vm.startPrank(stranger);
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.UnauthorizedPriceUpdater.selector);
        factory.setQuoteStartTick(USDC, start + spacing, 1);
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.UnauthorizedPriceUpdater.selector);
        factory.batchSetQuoteStartTicks(_one(USDC, start + spacing, 1));
        vm.stopPrank();
        // the deployer handed the factory over and has nothing left
        vm.prank(deployer);
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.UnauthorizedPriceUpdater.selector);
        factory.batchSetQuoteStartTicks(_one(USDC, start + spacing, 1));
        _assertPair(USDC, 6, start, 1);

        // the owner takes the role away: the old price updater is a stranger, the owner still updates
        vm.prank(owner);
        factory.setPriceUpdater(address(0));
        vm.prank(priceUpdater);
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.UnauthorizedPriceUpdater.selector);
        factory.batchSetQuoteStartTicks(_one(USDC, start + spacing, 1));
        vm.prank(owner);
        factory.batchSetQuoteStartTicks(_one(USDC, start + spacing, 1));
        _assertPair(USDC, 6, start + spacing, 2);

        // one wallet in both roles (the owner as its own price updater) works as either
        vm.prank(owner);
        factory.setPriceUpdater(owner);
        vm.prank(owner);
        factory.setQuoteStartTick(USDC, start, 2);
        _assertPair(USDC, 6, start, 3);
    }

    // ------------------------------------------------------------------
    // The shape of a batch
    // ------------------------------------------------------------------

    function test_aBatchMustBeSortedByAddressAndHoldOneTo64Updates() public {
        address[] memory listed = _listedSorted();
        assertEq(listed.length, 457, "pairs in the list");
        assertEq(factory.MAX_QUOTE_BATCH_SIZE(), MAX_BATCH, "the factory's batch limit");

        // The batches are built first: building one reads the factory, and `expectRevert` is for the next call.
        IRWAQuoteRegistry.QuoteTickUpdate[] memory tooMany = _moveEach(listed, 0, MAX_BATCH + 1, spacing);
        IRWAQuoteRegistry.QuoteTickUpdate[] memory unsorted = _moveEach(listed, 0, MAX_BATCH, spacing);
        (unsorted[10], unsorted[11]) = (unsorted[11], unsorted[10]);
        IRWAQuoteRegistry.QuoteTickUpdate[] memory twice = _moveEach(listed, 0, 2, spacing);
        twice[1] = twice[0];
        IRWAQuoteRegistry.QuoteTickUpdate[] memory offGrid = _moveEach(listed, 0, 2, spacing);
        offGrid[1].newStartTickToken0Frame += 1;

        vm.startPrank(priceUpdater);

        // empty, and one more than the limit
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.QuoteBatchOutOfBounds.selector);
        factory.batchSetQuoteStartTicks(new IRWAQuoteRegistry.QuoteTickUpdate[](0));
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.QuoteBatchOutOfBounds.selector);
        factory.batchSetQuoteStartTicks(tooMany);

        // 64 pairs, but two of them swapped: not in address order
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.QuoteBatchNotSorted.selector);
        factory.batchSetQuoteStartTicks(unsorted);
        // the same pair twice
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.QuoteBatchNotSorted.selector);
        factory.batchSetQuoteStartTicks(twice);

        // a tick off the factory's grid, and a token that is not a pair
        vm.expectRevert(TaxRWAERC20LaunchpadFactory.MisalignedStartTick.selector);
        factory.batchSetQuoteStartTicks(offGrid);
        vm.expectRevert(TaxLaunchpadFactoryCore.QuoteNotRegistered.selector);
        factory.batchSetQuoteStartTicks(_one(address(0xdead), 0, 0));

        // none of that changed anything
        for (uint256 i; i < MAX_BATCH + 1; ++i) {
            assertEq(factory.quoteRevision(listed[i]), 1, "untouched after the refused batches");
        }

        // exactly 64, sorted: one transaction moves them all. Then the next 64, as the mirror sends them.
        IRWAQuoteRegistry.QuoteTickUpdate[] memory full = _moveEach(listed, 0, MAX_BATCH, spacing);
        IRWAQuoteRegistry.QuoteTickUpdate[] memory next = _moveEach(listed, MAX_BATCH, MAX_BATCH, -spacing);
        uint256 gasBefore = gasleft();
        factory.batchSetQuoteStartTicks(full);
        console2.log("gas of a batch of 64 start-tick updates:", gasBefore - gasleft());
        factory.batchSetQuoteStartTicks(next);
        vm.stopPrank();

        for (uint256 i; i < 2 * MAX_BATCH; ++i) {
            (bool registered,, int24 tick) = factory.quoteConfig(listed[i]);
            (,, int24 sourceTick) = IRWAQuoteRegistry(script.SOURCE_FACTORY()).quoteConfig(listed[i]);
            assertTrue(registered, "still a pair");
            assertEq(tick, i < MAX_BATCH ? sourceTick + spacing : sourceTick - spacing, "moved by the batch");
            assertEq(factory.quoteRevision(listed[i]), 2, "second revision");
        }
        assertEq(factory.quoteRevision(listed[2 * MAX_BATCH]), 1, "the pair after the two batches is untouched");
    }

    // ------------------------------------------------------------------
    // What a start tick is for
    // ------------------------------------------------------------------

    /// @dev The same for an ERC-20 pair, for native ETH and for a Base-native stock token: a launch never calls
    ///      the paired token, so the stock pair opens here under stock `forge` too.
    function test_aCoinLaunchedAfterTheUpdateOpensAtTheNewTick() public {
        _launchBeforeAndAfterAMove(USDC, 10);
        _launchBeforeAndAfterAMove(NATIVE, -7);
        _launchBeforeAndAfterAMove(AAPL, 3);
    }

    /// @dev A whole mirror run on chain: the source factory moved pairs since ours were registered (made up here
    ///      by moving ours away), and one sorted batch built from the source's `quoteConfig` and our
    ///      `quoteRevision` brings ours back in step.
    function test_aBatchBuiltFromTheSourceFactoryBringsOurPairsBackInStep() public {
        IRWAQuoteRegistry source = IRWAQuoteRegistry(script.SOURCE_FACTORY());
        address[] memory listed = _listedSorted();
        // ours drift: three pairs away from the source by different amounts
        address[3] memory drifted = [listed[5], listed[200], listed[456]];
        vm.startPrank(owner);
        for (uint256 i; i < drifted.length; ++i) {
            (,, int24 tick) = factory.quoteConfig(drifted[i]);
            factory.setQuoteStartTick(drifted[i], tick + int24(int256(i + 1)) * spacing, 1);
        }
        vm.stopPrank();

        // the mirror: compare every pair, queue the ones that differ, in address order, with our revision
        IRWAQuoteRegistry.QuoteTickUpdate[] memory queue = new IRWAQuoteRegistry.QuoteTickUpdate[](listed.length);
        uint256 count;
        for (uint256 i; i < listed.length; ++i) {
            (bool ourRegistered,, int24 ourTick) = factory.quoteConfig(listed[i]);
            (bool theirRegistered,, int24 theirTick) = source.quoteConfig(listed[i]);
            if (!ourRegistered || !theirRegistered || ourTick == theirTick) continue;
            queue[count++] = _update(listed[i], theirTick, factory.quoteRevision(listed[i]));
        }
        assembly ("memory-safe") {
            mstore(queue, count)
        }
        assertEq(count, 3, "exactly the drifted pairs differ");

        vm.prank(priceUpdater);
        factory.batchSetQuoteStartTicks(queue);
        for (uint256 i; i < listed.length; ++i) {
            (,, int24 ourTick) = factory.quoteConfig(listed[i]);
            (,, int24 theirTick) = source.quoteConfig(listed[i]);
            assertEq(ourTick, theirTick, "in step with the source factory");
        }
        for (uint256 i; i < drifted.length; ++i) {
            assertEq(factory.quoteRevision(drifted[i]), 3, "registered, drifted, brought back");
        }
    }

    // ------------------------------------------------------------------
    // Fixture
    // ------------------------------------------------------------------

    /// @dev A coin against `quote` at the pair's start tick as registered, then the price updater moves the start
    ///      tick by `steps` tick spacings, then a second coin. Each pool opens at the start tick of its launch.
    function _launchBeforeAndAfterAMove(address quote, int24 steps) internal {
        (,, int24 before) = factory.quoteConfig(quote);
        (address first, PoolKey memory firstKey) = _launch(quote);
        assertEq(_poolTick(firstKey), _openingTick(first, quote, before), "the first coin opens at the registered tick");

        int24 moved = before + steps * spacing;
        uint64 revision = factory.quoteRevision(quote);
        vm.prank(priceUpdater);
        factory.batchSetQuoteStartTicks(_one(quote, moved, revision));

        (address second, PoolKey memory secondKey) = _launch(quote);
        assertEq(_poolTick(secondKey), _openingTick(second, quote, moved), "the second coin opens at the new tick");
        assertTrue(
            _openingTick(second, quote, moved) != _openingTick(second, quote, before), "and that is another tick"
        );
        // the first coin's pool is where it was: a start tick only decides where new pools open
        assertEq(_poolTick(firstKey), _openingTick(first, quote, before), "the first coin's pool did not move");
    }

    /// @dev Where a pool opens for a pair whose start tick is `frame`: the factory stores the tick as if the coin
    ///      were currency0. With the coin as currency0 the pool opens one spacing below it (the whole supply sits
    ///      above the price); with the coin as currency1 the price is the inverse, so the tick is the negative.
    function _openingTick(address token, address quote, int24 frame) internal view returns (int24) {
        return uint160(token) < uint160(quote) ? frame - spacing : -frame;
    }

    function _poolTick(PoolKey memory key) internal view returns (int24 tick) {
        uint160 sqrtPriceX96;
        (sqrtPriceX96, tick,,) = POOL_MANAGER.getSlot0(key.toId());
        assertTrue(sqrtPriceX96 != 0, "pool initialized");
    }

    function _assertPair(address quote, uint8 decimals, int24 startTick, uint64 revision) internal view {
        (bool registered, uint8 quoteDecimals, int24 tick) = factory.quoteConfig(quote);
        assertTrue(registered, "registered");
        assertEq(quoteDecimals, decimals, "decimals");
        assertEq(tick, startTick, "start tick");
        assertEq(factory.quoteRevision(quote), revision, "revision");
    }

    function _update(address quote, int24 tick, uint64 revision)
        internal
        pure
        returns (IRWAQuoteRegistry.QuoteTickUpdate memory)
    {
        return IRWAQuoteRegistry.QuoteTickUpdate({
            quoteToken: quote, newStartTickToken0Frame: tick, expectedRevision: revision
        });
    }

    function _one(address quote, int24 tick, uint64 revision)
        internal
        pure
        returns (IRWAQuoteRegistry.QuoteTickUpdate[] memory updates)
    {
        updates = new IRWAQuoteRegistry.QuoteTickUpdate[](1);
        updates[0] = _update(quote, tick, revision);
    }

    /// @dev `count` updates for `listed[from...]`, each moving its pair by `by` ticks from where it is now, with
    ///      the pair's current revision: sorted, because `listed` is.
    function _moveEach(address[] memory listed, uint256 from, uint256 count, int24 by)
        internal
        view
        returns (IRWAQuoteRegistry.QuoteTickUpdate[] memory updates)
    {
        updates = new IRWAQuoteRegistry.QuoteTickUpdate[](count);
        for (uint256 i; i < count; ++i) {
            address quote = listed[from + i];
            (,, int24 tick) = factory.quoteConfig(quote);
            updates[i] = _update(quote, tick + by, factory.quoteRevision(quote));
        }
    }

    /// @dev The listed pairs in address order, as a batch wants them.
    function _listedSorted() internal view returns (address[] memory listed) {
        DeployLaunchFactory.ListedToken[] memory tokens =
            abi.decode(vm.parseJson(vm.readFile(QUOTE_LIST), ".tokens"), (DeployLaunchFactory.ListedToken[]));
        listed = new address[](tokens.length);
        for (uint256 i; i < tokens.length; ++i) {
            listed[i] = tokens[i].token;
        }
        for (uint256 i = 1; i < listed.length; ++i) {
            address value = listed[i];
            uint256 j = i;
            while (j != 0 && listed[j - 1] > value) {
                listed[j] = listed[j - 1];
                --j;
            }
            listed[j] = value;
        }
    }

    /// @dev Every coin gets its own name: the token's address comes from its name, symbol and salt, not from its
    ///      pair, and a creator's salt is good for one launch.
    function _launch(address quote) internal returns (address token, PoolKey memory key) {
        TaxLaunchpadFactoryCore.LaunchParams memory params;
        params.tokenName = string.concat("Start Tick Coin ", vm.toString(++launched));
        params.tokenSymbol = "TICK";
        params.tokenContractURI = "https://bootr.fun/tokens/start-tick.json";
        params.quoteToken = quote;
        params.expectedConfigVersion = factory.configVersion();
        params.deadline = uint64(block.timestamp + 1 hours);
        params.taxConfiguration.buyTaxRate = 2_000_000;
        params.taxConfiguration.sellTaxRate = 2_000_000;
        params.taxConfiguration.creatorAllocationShare = uint32(SCALE);
        params.creatorFeeRecipient = creator;
        params.metadataKeys = new string[](0);
        params.metadataValues = new string[](0);
        params.feeSlots = new TaxLaunchHook.FeeSlotInput[](0);
        params.creatorSalt = _mineSalt(params);

        vm.prank(creator);
        PoolId poolId;
        (token, poolId) = factory.createLaunch(params);
        assertEq(uint160(token) & 0xffff, 0xbbbb, "token address ends in bbbb");

        (Currency currency0, Currency currency1) = uint160(token) < uint160(quote)
            ? (Currency.wrap(token), Currency.wrap(quote))
            : (Currency.wrap(quote), Currency.wrap(token));
        key = PoolKey(currency0, currency1, 0, spacing, IHooks(address(d.hook)));
        assertEq(PoolId.unwrap(key.toId()), PoolId.unwrap(poolId), "pool id");
    }

    /// @dev The first creator salt whose token address ends in 0xbbbb: what the launch form does off chain.
    function _mineSalt(TaxLaunchpadFactoryCore.LaunchParams memory params) internal view returns (bytes32) {
        bytes32 initCodeHash = factory.launchTokenInitCodeHash(params);
        bytes memory preimage = abi.encodePacked(bytes1(0xff), address(d.tokenDeployer), bytes32(0), initCodeHash);
        address originalCreator = creator;
        for (uint256 i; i < 5_000_000; ++i) {
            bytes32 digest;
            assembly ("memory-safe") {
                mstore(0x00, originalCreator)
                mstore(0x20, i)
                mstore(add(preimage, 0x35), keccak256(0x00, 0x40))
                digest := keccak256(add(preimage, 0x20), 85)
            }
            if (uint16(uint160(uint256(digest))) == 0xbbbb) return bytes32(i);
        }
        revert("no salt found");
    }
}
