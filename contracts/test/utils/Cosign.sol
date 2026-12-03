// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";

/// @notice The SpindleClaims cosigner in tests: computes the EIP-712 RootApproval digest independently of the
///         contract (no external call, so it never uses up a `vm.prank`) and signs it with the cosigner key.
abstract contract Cosign is Test {
    uint256 internal constant COSIGNER_KEY = 0xC051C9E5;
    address internal immutable cosigner = vm.addr(COSIGNER_KEY);

    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant ROOT_APPROVAL_TYPEHASH =
        keccak256("RootApproval(uint64 epoch,bytes32 root,uint256 totalEarned)");

    function approvalDigest(address claims, uint64 epoch, bytes32 root, uint256 totalEarned)
        internal
        view
        returns (bytes32)
    {
        bytes32 domain = keccak256(
            abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("SpindleClaims"), keccak256("2"), block.chainid, claims)
        );
        bytes32 structHash = keccak256(abi.encode(ROOT_APPROVAL_TYPEHASH, epoch, root, totalEarned));
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    function signDigest(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// The honest cosigner's approval of (epoch, root, totalEarned) on `claims`.
    function cosign(address claims, uint64 epoch, bytes32 root, uint256 totalEarned)
        internal
        view
        returns (bytes memory)
    {
        return signDigest(COSIGNER_KEY, approvalDigest(claims, epoch, root, totalEarned));
    }
}
