// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SpindleClaims} from "../../src/SpindleClaims.sol";
import {Cosign} from "../utils/Cosign.sol";

contract ClaimsForkTest is Cosign {
    IERC20 constant USDC = IERC20(0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65);
    /// @dev Holds ~752k USDC at the fork block.
    address constant HOLDER = 0xf70da97812CB96acDF810712Aa562db8dfA3dbEF;

    function test_fork_postWarpClaim() public {
        vm.createSelectFork(vm.envOr("ELYSIUM_RPC_URL", string("https://rpc.elysium.kinetiq.xyz")), 14_400_000);
        assertEq(block.chainid, 99901);
        address poster = makeAddr("poster");
        address guardian = makeAddr("guardian");
        address alice = makeAddr("alice");
        address bob = makeAddr("bob");
        SpindleClaims claims = new SpindleClaims(USDC, poster, guardian, cosigner, 5_000e6, 3600, 3600);

        uint256 funded = 1_000e6;
        deal(address(USDC), address(claims), funded);
        if (USDC.balanceOf(address(claims)) != funded) {
            vm.prank(HOLDER);
            USDC.transfer(address(claims), funded);
        }
        emit log_named_uint("deal worked (1=yes)", USDC.balanceOf(address(claims)) == funded ? 1 : 0);
        assertEq(USDC.balanceOf(address(claims)), funded);

        uint256 ca = 100e6;
        uint256 cb = 50e6;
        bytes32 la = keccak256(bytes.concat(keccak256(abi.encode(alice, ca))));
        bytes32 lb = keccak256(bytes.concat(keccak256(abi.encode(bob, cb))));
        bytes32 root = la < lb ? keccak256(abi.encodePacked(la, lb)) : keccak256(abi.encodePacked(lb, la));

        vm.prank(poster);
        uint256 g = gasleft();
        claims.postRoot(1, root, ca + cb, cosign(address(claims), 1, root, ca + cb));
        emit log_named_uint("fork postRoot gas", g - gasleft());

        vm.warp(block.timestamp + 3600);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = lb;
        vm.prank(alice);
        g = gasleft();
        claims.claim(1, ca, proof, ca);
        uint256 used = g - gasleft();
        emit log_named_uint("fork claim gas", used);
        assertLe(used, 150_000);
        assertEq(USDC.balanceOf(alice), ca);
        assertEq(USDC.balanceOf(address(claims)), funded - ca);
    }
}
