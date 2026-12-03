// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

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

/// Regression for audit M-3: one gas-burning payer wallet fails only its own item.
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

    function test_tooLittleGasRevertsInsteadOfFailingHonestPayer() public {
        IBuyerVault.Settlement[] memory items = new IBuyerVault.Settlement[](1);
        items[0] = _honest(bytes32(uint256(7)));
        vm.prank(keeper, keeper);
        vm.expectRevert(IBuyerVault.BatchGasTooLow.selector);
        vault.settle{gas: 200_000}(items);
    }
}
