// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {SpindleRegistry} from "../../src/SpindleRegistry.sol";
import {SpindleStaking} from "../../src/SpindleStaking.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// @notice Fork test on Elysium (chain 99901). No ERC-8004 IdentityRegistry is deployed there, so the registry is
/// deployed with address(0): registration and staking work, identity linking is off (linkIdentity reverts).
/// RPC: ELYSIUM_RPC_URL, default the public Elysium RPC.
contract RegistryForkTest is Test {
    uint256 constant FORK_BLOCK = 14_400_000;

    function setUp() public {
        vm.createSelectFork(vm.envOr("ELYSIUM_RPC_URL", string("https://rpc.elysium.kinetiq.xyz")), FORK_BLOCK);
    }

    function test_fork_registerStakeWithIdentityOff() public {
        assertEq(block.chainid, 99901);
        SpindleRegistry reg = new SpindleRegistry(address(0));
        assertEq(address(reg.identityRegistry()), address(0));
        MockERC20 spdl = new MockERC20("Spindle", "SPDL", 18);
        SpindleStaking st = new SpindleStaking(spdl, reg, address(0x51), address(0x52), 5e17, 1e18, 2e18, 3e18, 4e18);

        address owner = makeAddr("owner");
        uint256 pk = uint256(keccak256("fork-node-key"));
        address key = vm.addr(pk);
        uint256 dl = block.timestamp + 1 hours;
        bytes32 dom = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("SpindleRegistry"),
                keccak256("1"),
                block.chainid,
                address(reg)
            )
        );
        bytes32 sh = keccak256(abi.encode(reg.NODE_BINDING_TYPEHASH(), owner, key, uint8(2), false, dl));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", dom, sh)));
        vm.prank(owner);
        uint256 nid = reg.registerNode(key, 2, false, bytes32(0), dl, abi.encodePacked(r, s, v));

        // staking works on Elysium (transient-storage reentrancy guard included)
        spdl.mint(owner, 10e18);
        vm.startPrank(owner);
        spdl.approve(address(st), 10e18);
        st.stake(nid, 10e18);
        vm.stopPrank();
        (uint256 active,,) = st.stakeOf(nid);
        assertEq(active, 10e18);

        // identity linking is off: the call into address(0) reverts and the node keeps no agent id
        vm.prank(owner);
        vm.expectRevert();
        reg.linkIdentity(nid, 1);
        assertEq(reg.getNode(nid).agentId, 0);
    }
}
