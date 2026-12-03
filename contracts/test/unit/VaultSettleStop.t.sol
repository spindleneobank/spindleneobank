// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {BuyerVault} from "../../src/BuyerVault.sol";
import {IBuyerVault} from "../../src/interfaces/IBuyerVault.sol";
import {Permit2Sig} from "../utils/Permit2Sig.sol";

interface IPermit2Nonces {
    function nonceBitmap(address owner, uint256 word) external view returns (uint256);
}

/// Cheap and valid when basefee == 0 (eth_estimateGas / eth_call with no fee fields on Elysium Nitro), burns all the
/// gas it gets when the settle tx is really mined. From the audit rescore PoC (SettleEstimateDivergencePoC).
contract DivergentWallet {
    constructor(IERC20 usdc, address permit2) {
        usdc.approve(permit2, type(uint256).max);
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        if (block.basefee != 0) {
            assembly ("memory-safe") {
                for {} 1 {} {}
            }
        }
        return 0x1626ba7e;
    }
}

/// Valid and cheap under basefee 0; when mined, reverts with `words` * 32 bytes, which Permit2 bubbles up. The old
/// `catch (bytes memory reason)` paid for copying all of it outside the item cap. From the same PoC.
contract BombWallet {
    uint256 immutable words;

    constructor(uint256 words_, IERC20 usdc, address permit2) {
        words = words_;
        usdc.approve(permit2, type(uint256).max);
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        if (block.basefee != 0) {
            uint256 n = words * 32;
            assembly ("memory-safe") {
                revert(0, n)
            }
        }
        return 0x1626ba7e;
    }
}

/// Regression for audit M-3b: a payer wallet that is cheap in the keeper's gas estimate (basefee 0) and expensive
/// when mined, or that reverts with a huge reason, now fails only its own item. A batch that runs short of gas stops
/// with SettleStopped(i) instead of reverting: the items before i stay settled and items i.. are untouched.
contract VaultSettleStopTest is Permit2Sig {
    MockERC20 usdc;
    BuyerVault vault;
    address claims = makeAddr("claims");
    address treasury = makeAddr("treasury");
    address keeper = makeAddr("keeper");
    uint256 payerKey = 0xA11CE;
    address payer;
    uint256 nonceCtr;
    mapping(bytes32 => bool) isBad;

    uint256 constant HONEST_TO_TREASURY = 1_000 + 5_000; // 20% of used 5,000 + surcharge 5,000
    uint256 constant ELYSIUM_BASEFEE = 500_000_000; // 0.5 gwei, read 2026-12-03

    function setUp() public {
        etchPermit2();
        usdc = new MockERC20("USDC", "USDC", 6);
        vault = new BuyerVault(IERC20(address(usdc)), ISignatureTransfer(PERMIT2_ADDR), claims, treasury, keeper);
        payer = vm.addr(payerKey);
        usdc.mint(payer, 1_000e6);
        vm.prank(payer);
        usdc.approve(PERMIT2_ADDR, type(uint256).max);
        vm.warp(1_800_000_000);
    }

    // ---- items ----

    function _permit(uint256 cap) internal returns (ISignatureTransfer.PermitTransferFrom memory) {
        return ISignatureTransfer.PermitTransferFrom({
            permitted: ISignatureTransfer.TokenPermissions({token: address(usdc), amount: cap}),
            nonce: ++nonceCtr,
            deadline: block.timestamp + 1 hours
        });
    }

    function _honest(bytes32 id) internal returns (IBuyerVault.Settlement memory) {
        ISignatureTransfer.PermitTransferFrom memory p = _permit(10_000);
        return
            IBuyerVault.Settlement(
                p, payer, id, 5_000, 0, 5_000, signWitness(payerKey, p, address(vault), id, 5_000, 0)
            );
    }

    function _divergent(bytes32 id) internal returns (IBuyerVault.Settlement memory) {
        DivergentWallet w = new DivergentWallet(IERC20(address(usdc)), PERMIT2_ADDR);
        usdc.mint(address(w), 50_000);
        isBad[id] = true;
        return IBuyerVault.Settlement(_permit(50_000), address(w), id, 5_000, 0, 45_000, hex"01");
    }

    function _bomb(bytes32 id, uint256 words) internal returns (IBuyerVault.Settlement memory) {
        BombWallet w = new BombWallet(words, IERC20(address(usdc)), PERMIT2_ADDR);
        usdc.mint(address(w), 50_000);
        isBad[id] = true;
        return IBuyerVault.Settlement(_permit(50_000), address(w), id, 5_000, 0, 45_000, hex"01");
    }

    function _batch(uint256 n, uint256[] memory badAt, bool bombs)
        internal
        returns (IBuyerVault.Settlement[] memory a)
    {
        a = new IBuyerVault.Settlement[](n);
        for (uint256 i; i < n; ++i) {
            bool bad;
            for (uint256 j; j < badAt.length; ++j) {
                if (badAt[j] == i) bad = true;
            }
            bytes32 id = keccak256(abi.encode("item", i));
            a[i] = bad ? (bombs ? _bomb(id, 10_000) : _divergent(id)) : _honest(id);
        }
    }

    function _at(uint256 i) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = i;
    }

    function _at(uint256 i, uint256 j) internal pure returns (uint256[] memory a) {
        a = new uint256[](2);
        a[0] = i;
        a[1] = j;
    }

    // ---- sending ----

    struct Outcome {
        uint256 settled;
        uint256 badFailed;
        uint256 honestFailed;
        uint256 stopAt; // items.length when the batch ran to the end
    }

    /// Lowest gas limit at which the whole batch runs (no SettleStopped) with basefee 0: what the keeper's old
    /// `eth_estimateGas` without fee fields saw for a batch that settles.
    function _estimate(IBuyerVault.Settlement[] memory items) internal returns (uint256) {
        vm.fee(0);
        uint256 lo = 100_000;
        uint256 hi = 30_000_000;
        while (hi - lo > 1_000) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.recordLogs();
            vm.prank(keeper, keeper);
            bool full;
            try vault.settle{gas: mid}(items) {
                full = _outcome(items, vm.getRecordedLogs()).stopAt == items.length;
            } catch {}
            vm.revertToState(snap);
            if (full) hi = mid;
            else lo = mid;
        }
        return hi;
    }

    /// Sends like the mined tx (Elysium basefee) with `limit` gas; the call must not revert.
    function _mined(IBuyerVault.Settlement[] memory items, uint256 limit) internal returns (Outcome memory o) {
        vm.fee(ELYSIUM_BASEFEE);
        vm.txGasPrice(ELYSIUM_BASEFEE + 50_000_000);
        vm.recordLogs();
        vm.prank(keeper, keeper);
        vault.settle{gas: limit}(items);
        o = _outcome(items, vm.getRecordedLogs());
    }

    function _outcome(IBuyerVault.Settlement[] memory items, Vm.Log[] memory logs)
        internal
        view
        returns (Outcome memory o)
    {
        o.stopAt = items.length;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(vault)) continue;
            bytes32 t = logs[i].topics[0];
            if (t == IBuyerVault.Settled.selector) {
                ++o.settled;
            } else if (t == IBuyerVault.SettleFailed.selector) {
                if (isBad[logs[i].topics[1]]) ++o.badFailed;
                else ++o.honestFailed;
            } else if (t == IBuyerVault.SettleStopped.selector) {
                o.stopAt = abi.decode(logs[i].data, (uint256));
            }
        }
    }

    /// Items at or after `from` were not touched: no Permit2 nonce used, nothing pulled from their payers.
    function _assertUntouchedFrom(IBuyerVault.Settlement[] memory items, uint256 from) internal view {
        for (uint256 i = from; i < items.length; ++i) {
            uint256 nonce = items[i].permit.nonce;
            uint256 bitmap = IPermit2Nonces(PERMIT2_ADDR).nonceBitmap(items[i].payer, nonce >> 8);
            assertEq(bitmap & (1 << (nonce & 0xff)), 0, "a stopped item's nonce was used");
        }
    }

    function _tail(IBuyerVault.Settlement[] memory items, uint256 from)
        internal
        pure
        returns (IBuyerVault.Settlement[] memory t)
    {
        t = new IBuyerVault.Settlement[](items.length - from);
        for (uint256 i; i < t.length; ++i) {
            t[i] = items[from + i];
        }
    }

    /// The rescore PoC's batch, sent with the old keeper limit (basefee-0 estimate x 1.2): it used to revert
    /// BatchGasTooLow. Now the bad wallet fails alone, nothing honest fails, the rest is untouched and settles on
    /// the resend.
    function _checkEstimateLimit(IBuyerVault.Settlement[] memory items, uint256 bad) internal {
        uint256 limit = _estimate(items) * 12 / 10;
        uint256 treasury0 = usdc.balanceOf(treasury);
        Outcome memory o = _mined(items, limit);
        assertEq(o.honestFailed, 0, "an honest payer failed");
        assertLt(o.stopAt, items.length, "the mined batch ran short and stopped");
        assertEq(o.settled + o.badFailed, o.stopAt, "every item before the stop settled or failed alone");
        assertEq(usdc.balanceOf(treasury) - treasury0, o.settled * HONEST_TO_TREASURY);
        _assertUntouchedFrom(items, o.stopAt);

        // the keeper requeues the untouched tail; with a fixed budget per item it all goes through
        IBuyerVault.Settlement[] memory rest = _tail(items, o.stopAt);
        Outcome memory r = _mined(rest, rest.length * 700_000 + 100_000);
        assertEq(r.stopAt, rest.length);
        assertEq(r.honestFailed, 0);
        assertEq(o.settled + r.settled, items.length - bad, "every honest item settled in the end");
        assertEq(o.badFailed + r.badFailed, bad, "each bad wallet failed alone");
    }

    function test_M3b_oneDivergentOfFive() public {
        _checkEstimateLimit(_batch(5, _at(0), false), 1);
    }

    function test_M3b_twoDivergentOfTwentyFive() public {
        _checkEstimateLimit(_batch(25, _at(0, 1), false), 2);
    }

    function test_M3b_divergentInTheMiddle() public {
        _checkEstimateLimit(_batch(10, _at(4), false), 1);
    }

    /// With a fixed budget that covers every item's cap (the backend fix), the same batches settle in one go.
    function test_M3b_fixedBudgetSettlesEverythingHonest() public {
        IBuyerVault.Settlement[] memory items = _batch(25, _at(0, 1), false);
        uint256 reserve = vault.SETTLE_ITEM_GAS() + vault.SETTLE_ITEM_GAS() / 63 + vault.ITEM_GAS_MARGIN();
        Outcome memory o = _mined(items, items.length * reserve + 100_000);
        assertEq(o.stopAt, 25);
        assertEq(o.settled, 23);
        assertEq(o.badFailed, 2);
        assertEq(o.honestFailed, 0);
    }

    /// PoC test_loneBombRevertsMinedTx: a lone bomb item at the old keeper limit no longer reverts, whatever its size.
    function test_M3b_loneBombFailsAloneAtAnySize() public {
        for (uint256 words = 8_000; words <= 10_400; words += 400) {
            IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](1);
            items[0] = _bomb(keccak256(abi.encode("bomb", words)), words);
            uint256 snap = vm.snapshotState();
            Outcome memory o = _mined(items, _estimate(items) * 12 / 10);
            assertEq(o.badFailed, 1, "the bomb failed its own item");
            assertEq(o.stopAt, 1);
            vm.revertToState(snap);
        }
    }

    /// The bomb's revert data is never copied: the item costs no more than a plain failing one.
    function test_M3b_bombCostsNoMoreThanItsCap() public {
        IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](1);
        items[0] = _bomb(keccak256("bomb"), 10_000);
        vm.fee(ELYSIUM_BASEFEE);
        vm.prank(keeper, keeper);
        uint256 g = gasleft();
        vault.settle(items);
        uint256 used = g - gasleft();
        emit log_named_uint("bomb item gas", used);
        assertLt(used, vault.SETTLE_ITEM_GAS() + 40_000);
    }

    /// Bombs and divergent wallets mixed into a batch, sent with the old estimate: nothing reverts, nothing honest fails.
    function test_M3b_bombsInABatch() public {
        _checkEstimateLimit(_batch(12, _at(0, 6), true), 2);
    }

    /// Stopping leaves no half-done item: whatever the gas limit, items before the stop are final (settled or failed
    /// alone) and the rest keep their nonces and funds.
    function testFuzz_stopLeavesTheTailUntouched(uint256 limit) public {
        IBuyerVault.Settlement[] memory items = _batch(6, _at(2), false);
        limit = bound(limit, 120_000, 4_000_000);
        uint256 payer0 = usdc.balanceOf(payer);
        Outcome memory o = _mined(items, limit);
        assertEq(o.honestFailed, 0);
        assertEq(o.settled + o.badFailed, o.stopAt);
        _assertUntouchedFrom(items, o.stopAt);
        assertEq(payer0 - usdc.balanceOf(payer), o.settled * 10_000, "only settled honest items were pulled");
    }

    /// A signature above MAX_SIGNATURE_BYTES fails its item (copying it would cost gas outside the cap).
    function test_overlongSignatureFailsItsItem() public {
        IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](2);
        items[0] = _honest(bytes32(uint256(1)));
        items[0].signature = new bytes(vault.MAX_SIGNATURE_BYTES() + 1);
        items[1] = _honest(bytes32(uint256(2)));
        vm.expectEmit(address(vault));
        emit IBuyerVault.SettleFailed(bytes32(uint256(1)), payer, IBuyerVault.SignatureTooLong.selector);
        vm.prank(keeper, keeper);
        vault.settle(items);
        assertEq(usdc.balanceOf(treasury), HONEST_TO_TREASURY);
    }
}
