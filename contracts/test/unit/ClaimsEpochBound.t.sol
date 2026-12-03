// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SpindleClaims} from "../../src/SpindleClaims.sol";
import {ISpindleClaims} from "../../src/interfaces/ISpindleClaims.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {Cosign} from "../utils/Cosign.sol";

/// Regression for audit M-1(b): a root for a future epoch must not block every later root.
contract ClaimsEpochBoundTest is Cosign {
    MockERC20 usdc;
    SpindleClaims claims;
    address poster = makeAddr("poster");
    address guardian = makeAddr("guardian");

    function setUp() public {
        vm.warp(1_796_234_400); // 2026-12-02 18:00 UTC, epoch 498954 at 1 h
        usdc = new MockERC20("USDC", "USDC", 6);
        claims = new SpindleClaims(usdc, poster, guardian, cosigner, 5_000e6, 3600, 3600);
        usdc.mint(address(claims), 10_000e6);
    }

    function test_futureEpochRejected() public {
        vm.prank(poster);
        vm.expectRevert(ISpindleClaims.EpochInFuture.selector);
        claims.postRoot(
            type(uint64).max, keccak256("x"), 1e6, cosign(address(claims), type(uint64).max, keccak256("x"), 1e6)
        );
        vm.prank(poster);
        vm.expectRevert(ISpindleClaims.EpochInFuture.selector);
        claims.postRoot(498_955, keccak256("x"), 1e6, cosign(address(claims), 498_955, keccak256("x"), 1e6));
    }

    function test_vetoedCurrentEpochOnlyCostsOneEpoch() public {
        vm.prank(poster);
        claims.postRoot(498_954, keccak256("bad"), 1e6, cosign(address(claims), 498_954, keccak256("bad"), 1e6));
        vm.prank(guardian);
        claims.vetoRoot(498_954);
        vm.warp(block.timestamp + 3600);
        vm.prank(poster);
        claims.postRoot(498_955, keccak256("good"), 1e6, cosign(address(claims), 498_955, keccak256("good"), 1e6));
        assertEq(claims.lastEpoch(), 498_955);
    }

    function test_zeroEpochSecondsRejected() public {
        vm.expectRevert(ISpindleClaims.ZeroEpochSeconds.selector);
        new SpindleClaims(usdc, poster, guardian, cosigner, 5_000e6, 3600, 0);
    }
}
