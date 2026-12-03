// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {BuyerVault} from "../../src/BuyerVault.sol";
import {IBuyerVault} from "../../src/interfaces/IBuyerVault.sol";
import {Permit2Sig} from "../utils/Permit2Sig.sol";

/// ERC-1271 wallet: valid in eth_call (backend check), burns all gas when the keeper sends the settle tx.
contract GriefWallet {
    address immutable keeper;

    constructor(address keeper_, IERC20 usdc, address permit2) {
        keeper = keeper_;
        usdc.approve(permit2, type(uint256).max);
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        if (tx.origin == keeper) {
            assembly ("memory-safe") {
                for {} 1 {} {}
            }
        }
        return 0x1626ba7e;
    }
}

/// Honest ERC-1271 wallet with an expensive check (a multisig, or an on-chain passkey verifier): burns `burn` gas,
/// then accepts. Like a real wallet, it runs out of gas (reverts) when it gets less than that.
contract HeavyWallet {
    uint256 immutable burn;

    constructor(uint256 burn_, IERC20 usdc, address permit2) {
        burn = burn_;
        usdc.approve(permit2, type(uint256).max);
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        uint256 stop = gasleft() - burn;
        while (gasleft() > stop) {}
        return 0x1626ba7e;
    }
}

/// Regression for audit M-3: one gas-burning payer wallet fails only its own item.
/// (M-3b, the estimate-divergence and return-data-bomb wallets: VaultSettleStop.t.sol.)
contract VaultItemGasCapTest is Permit2Sig {
    MockERC20 usdc;
    BuyerVault vault;
    address claims = makeAddr("claims");
    address treasury = makeAddr("treasury");
    address keeper = makeAddr("keeper");
    uint256 payerKey = 0xA11CE;
    address payer;
    GriefWallet grief;
    uint256 nonceCtr;

    function setUp() public {
        etchPermit2();
        usdc = new MockERC20("USDC", "USDC", 6);
        vault = new BuyerVault(IERC20(address(usdc)), ISignatureTransfer(PERMIT2_ADDR), claims, treasury, keeper);
        payer = vm.addr(payerKey);
        usdc.mint(payer, 1_000e6);
        vm.prank(payer);
        usdc.approve(PERMIT2_ADDR, type(uint256).max);
        grief = new GriefWallet(keeper, IERC20(address(usdc)), PERMIT2_ADDR);
        usdc.mint(address(grief), 50_000); // $0.05
        vm.warp(1_800_000_000);
    }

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

    function _batch() internal returns (IBuyerVault.Settlement[] memory items) {
        items = new IBuyerVault.Settlement[](25);
        items[0] =
            IBuyerVault.Settlement(_permit(50_000), address(grief), keccak256("grief"), 5_000, 0, 45_000, hex"01");
        for (uint256 i = 1; i < 25; ++i) {
            items[i] = _honest(bytes32(i));
        }
    }

    event SettleFailed(bytes32 indexed paymentId, address indexed payer, bytes4 reason);

    function test_griefWalletFailsAloneAndHonestItemsSettle() public {
        IBuyerVault.Settlement[] memory items = _batch();
        vm.expectEmit(true, true, false, false);
        emit SettleFailed(keccak256("grief"), address(grief), bytes4(0));
        vm.prank(keeper, keeper);
        vault.settle{gas: 32_000_000}(items);
        assertEq(usdc.balanceOf(treasury), 24 * (1_000 + 5_000), "all 24 honest items collected");
        assertEq(usdc.balanceOf(address(grief)), 50_000, "griefer paid nothing");
    }

    event SettleStopped(uint256 nextIndex);

    /// M-3b: too little gas for a full item stops the batch before it (no revert, nothing pulled); the same signed
    /// payment settles when sent again with enough gas.
    function test_tooLittleGasStopsBeforeTheItemAndItSettlesLater() public {
        IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](1);
        items[0] = _honest(bytes32(uint256(7)));
        vm.expectEmit(address(vault));
        emit SettleStopped(0);
        vm.prank(keeper, keeper);
        vault.settle{gas: 200_000}(items);
        assertEq(usdc.balanceOf(payer), 1_000e6, "nothing pulled");
        vm.prank(keeper, keeper);
        vault.settle(items);
        assertEq(usdc.balanceOf(treasury), 1_000 + 5_000, "settled on the resend");
    }

    function _heavy(bytes32 id, uint256 burn) internal returns (IBuyerVault.Settlement memory) {
        HeavyWallet w = new HeavyWallet(burn, IERC20(address(usdc)), PERMIT2_ADDR);
        usdc.mint(address(w), 10_000);
        return IBuyerVault.Settlement(_permit(10_000), address(w), id, 5_000, 0, 5_000, hex"01");
    }

    /// A contract wallet whose check costs 400k gas (more than a pure-Solidity P-256 passkey verifier, and ten
    /// times a 3-of-5 Safe) still fits under SETTLE_ITEM_GAS together with Permit2's own work.
    function test_expensiveHonestWalletStillSettles() public {
        IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](1);
        items[0] = _heavy(keccak256("heavy"), 400_000);
        vm.prank(keeper, keeper);
        vault.settle(items);
        assertEq(usdc.balanceOf(treasury), 1_000 + 5_000, "heavy wallet item collected");
    }

    /// At no gas limit may an honest item inside the cap be starved into SettleFailed: the batch stops before an item
    /// it can't finish (SettleStopped), so every item either settles or is left untouched for the resend. The heavy
    /// wallet sits near the cap, so the margin in the per-item gas check matters.
    function test_noGasLimitStarvesAnHonestItem() public {
        IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](3);
        items[0] = _honest(bytes32(uint256(1)));
        items[1] = _honest(bytes32(uint256(2)));
        items[2] = _heavy(keccak256("heavy"), 440_000);
        uint256 mined;
        uint256 complete;
        for (uint256 g = 200_000; g <= 1_400_000; g += 5_000) {
            uint256 snap = vm.snapshotState();
            vm.recordLogs();
            vm.prank(keeper, keeper);
            try vault.settle{gas: g}(items) {
                ++mined;
                (uint256 settled, uint256 failed, uint256 stopAt) = _tally(vm.getRecordedLogs());
                assertEq(failed, 0, "an honest item failed for want of gas");
                assertEq(settled, stopAt, "items before the stop settled, none after");
                assertEq(usdc.balanceOf(treasury), settled * (1_000 + 5_000));
                if (settled == 3) ++complete;
            } catch {}
            vm.revertToState(snap);
        }
        assertGt(complete, 0, "the batch settles once it has enough gas");
        assertGt(mined, complete, "lower limits stop part-way instead of reverting");
    }

    /// Settled and SettleFailed counts, and the SettleStopped index (items.length when the batch ran to the end).
    function _tally(Vm.Log[] memory logs) internal pure returns (uint256 settled, uint256 failed, uint256 stopAt) {
        stopAt = type(uint256).max;
        for (uint256 i; i < logs.length; ++i) {
            bytes32 t = logs[i].topics[0];
            if (t == IBuyerVault.Settled.selector) ++settled;
            else if (t == IBuyerVault.SettleFailed.selector) ++failed;
            else if (t == IBuyerVault.SettleStopped.selector) stopAt = abi.decode(logs[i].data, (uint256));
        }
        if (stopAt == type(uint256).max) stopAt = settled + failed;
    }

    /// Worst case for the keeper: a full batch (backend BATCH_SIZE 25) of gas-burning payers still fits Elysium's
    /// 32M per-transaction gas cap, so the batch is mined, every item fails alone, and every payer gets barred.
    function test_fullBatchOfGriefersFitsTheTxGasCap() public {
        IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](25);
        for (uint256 i; i < 25; ++i) {
            items[i] = IBuyerVault.Settlement(
                _permit(50_000), address(grief), keccak256(abi.encode("grief", i)), 5_000, 0, 45_000, hex"01"
            );
        }
        vm.prank(keeper, keeper);
        uint256 before = gasleft();
        vault.settle{gas: 32_000_000}(items);
        uint256 used = before - gasleft();
        assertLt(used, 16_000_000, "25 jammed items use under half the tx cap");
        assertEq(usdc.balanceOf(treasury), 0);
    }
}
