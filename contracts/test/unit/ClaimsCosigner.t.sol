// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SpindleClaims} from "../../src/SpindleClaims.sol";
import {ISpindleClaims} from "../../src/interfaces/ISpindleClaims.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {Cosign} from "../utils/Cosign.sol";

/// ERC-1271 cosigner (a Safe or a contract account): accepts a digest signed by its owner key.
contract Erc1271Cosigner {
    address immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        (address got, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, sig);
        return err == ECDSA.RecoverError.NoError && got == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// Regression for audit M-1(a): the poster (keeper hot key) can't post a root without the cosigner's EIP-712 approval
/// of exactly that (epoch, root, totalEarned) on this chain and contract.
contract ClaimsCosignerTest is Cosign {
    MockERC20 usdc;
    SpindleClaims claims;
    uint256 constant POSTER_KEY = 0x9057E8;
    address poster = vm.addr(POSTER_KEY);
    address guardian = makeAddr("guardian");
    address attacker = makeAddr("attacker");
    uint256 constant CAP = 5_000e6;

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        claims = new SpindleClaims(usdc, poster, guardian, cosigner, CAP, 3600, 3600);
        usdc.mint(address(claims), 100_000e6);
        vm.warp(3600 * 1000); // epochs up to 1000 have started
    }

    function _leaf(address who, uint256 cumulative) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(who, cumulative))));
    }

    function _post(uint64 epoch, bytes32 root, uint256 total, bytes memory sig) internal {
        vm.prank(poster);
        claims.postRoot(epoch, root, total, sig);
    }

    function _postExpectBad(uint64 epoch, bytes32 root, uint256 total, bytes memory sig) internal {
        vm.prank(poster);
        vm.expectRevert(ISpindleClaims.BadCosignature.selector);
        claims.postRoot(epoch, root, total, sig);
    }

    // ---- constructor ----

    function test_constructor_cosignerMustBeItsOwnKey() public {
        vm.expectRevert(ISpindleClaims.InvalidCosigner.selector);
        new SpindleClaims(usdc, poster, guardian, address(0), CAP, 3600, 3600);
        vm.expectRevert(ISpindleClaims.InvalidCosigner.selector);
        new SpindleClaims(usdc, poster, guardian, poster, CAP, 3600, 3600);
        vm.expectRevert(ISpindleClaims.InvalidCosigner.selector);
        new SpindleClaims(usdc, poster, guardian, guardian, CAP, 3600, 3600);
        assertEq(claims.cosigner(), cosigner);
    }

    // ---- the approval is required, and only the cosigner's counts ----

    function test_postWithApproval() public {
        bytes32 root = keccak256("r1");
        _post(1, root, 10e6, cosign(address(claims), 1, root, 10e6));
        assertEq(claims.lastEpoch(), 1);
    }

    function test_noApprovalRejected() public {
        _postExpectBad(1, keccak256("r1"), 10e6, "");
        _postExpectBad(1, keccak256("r1"), 10e6, new bytes(65));
    }

    function test_wrongSignerRejected() public {
        bytes32 root = keccak256("r1");
        bytes32 digest = claims.rootApprovalDigest(1, root, 10e6);
        _postExpectBad(1, root, 10e6, signDigest(POSTER_KEY, digest)); // the poster's own key
        _postExpectBad(1, root, 10e6, signDigest(0xBAD, digest));
        _post(1, root, 10e6, signDigest(COSIGNER_KEY, digest));
    }

    function test_approvalBindsEpochRootAndTotal() public {
        bytes32 root = keccak256("r2");
        bytes memory sig = cosign(address(claims), 2, root, 10e6);
        _postExpectBad(3, root, 10e6, sig); // other epoch
        _postExpectBad(2, keccak256("other"), 10e6, sig); // other root
        _postExpectBad(2, root, 10e6 + 1, sig); // other total
        _postExpectBad(2, root, 10e6 - 1, sig);
        _post(2, root, 10e6, sig);
    }

    /// The same cosigner key on another deployment (a testnet, or the deployment this one replaces): its approvals
    /// don't work here, nor do approvals made for another chain id.
    function test_replayAgainstAnotherDeploymentRejected() public {
        SpindleClaims other = new SpindleClaims(usdc, poster, guardian, cosigner, CAP, 3600, 3600);
        usdc.mint(address(other), 100_000e6);
        bytes32 root = keccak256("r1");
        bytes memory sigOther = cosign(address(other), 1, root, 10e6);
        assertEq(claims.rootApprovalDigest(1, root, 10e6) == other.rootApprovalDigest(1, root, 10e6), false);
        _postExpectBad(1, root, 10e6, sigOther);
        vm.prank(poster);
        other.postRoot(1, root, 10e6, sigOther); // valid where it was made

        uint256 chain = block.chainid;
        vm.chainId(chain + 1);
        bytes memory sigOtherChain = cosign(address(claims), 1, root, 10e6);
        vm.chainId(chain);
        _postExpectBad(1, root, 10e6, sigOtherChain);
    }

    /// An approval is good for one post: the epoch must grow, so it can't be replayed, even after a veto.
    function test_replayOnTheSameDeploymentRejected() public {
        bytes32 root = keccak256("r1");
        bytes memory sig = cosign(address(claims), 1, root, 10e6);
        _post(1, root, 10e6, sig);
        vm.prank(guardian);
        claims.vetoRoot(1);
        vm.prank(poster);
        vm.expectRevert(ISpindleClaims.EpochNotIncreasing.selector);
        claims.postRoot(1, root, 10e6, sig);
    }

    function test_erc1271CosignerAccepted() public {
        uint256 ownerKey = 0x5AFE;
        Erc1271Cosigner wallet = new Erc1271Cosigner(vm.addr(ownerKey));
        SpindleClaims c = new SpindleClaims(usdc, poster, guardian, address(wallet), CAP, 3600, 3600);
        usdc.mint(address(c), 10e6);
        bytes32 root = keccak256("r1");
        bytes32 digest = c.rootApprovalDigest(1, root, 10e6);
        vm.prank(poster);
        vm.expectRevert(ISpindleClaims.BadCosignature.selector);
        c.postRoot(1, root, 10e6, signDigest(0xBAD, digest));
        vm.prank(poster);
        c.postRoot(1, root, 10e6, signDigest(ownerKey, digest));
        assertEq(c.lastEpoch(), 1);
    }

    /// The other checks still apply to an approved root: the cosigner is an extra key, not a bypass.
    function test_approvalDoesNotBypassTheOtherChecks() public {
        bytes32 root = keccak256("r1");
        vm.startPrank(poster);
        vm.expectRevert(ISpindleClaims.IncreaseTooLarge.selector);
        claims.postRoot(1, root, CAP + 1, cosign(address(claims), 1, root, CAP + 1));
        vm.expectRevert(ISpindleClaims.EpochInFuture.selector);
        claims.postRoot(1001, root, 1, cosign(address(claims), 1001, root, 1));
        vm.stopPrank();
        vm.prank(attacker);
        vm.expectRevert(ISpindleClaims.NotPoster.selector);
        claims.postRoot(1, root, 1, cosign(address(claims), 1, root, 1)); // the cosigner's approval alone isn't enough
    }

    // ---- the digest the off-chain cosigner signs ----

    function test_digestIsEip712RootApproval() public view {
        bytes32 root = keccak256("r1");
        assertEq(claims.rootApprovalDigest(7, root, 42), approvalDigest(address(claims), 7, root, 42));
        assertEq(
            claims.ROOT_APPROVAL_TYPEHASH(), keccak256("RootApproval(uint64 epoch,bytes32 root,uint256 totalEarned)")
        );
        (bytes1 fields, string memory name, string memory version, uint256 chainId, address verifying,,) =
            claims.eip712Domain();
        assertEq(fields, hex"0f");
        assertEq(name, "SpindleClaims");
        assertEq(version, "2");
        assertEq(chainId, block.chainid);
        assertEq(verifying, address(claims));
    }

    /// Pins the encoding against viem's hashTypedData (domain SpindleClaims/2, chain 99901, verifyingContract
    /// 0x…C1A1C1A1; RootApproval(498954, keccak256("root"), 123456789)).
    function test_digestMatchesViemVector() public {
        vm.chainId(99901);
        address at = 0x00000000000000000000000000000000C1A1C1A1;
        assertEq(
            approvalDigest(at, 498_954, keccak256("root"), 123_456_789),
            0x72bbf2517c31fcf110ecc0744db7a262993cd95023e51be888ac5c703d9a215d
        );
        vm.etch(at, address(claims).code); // the cached domain is for another address, so it is rebuilt for `at`
        assertEq(
            SpindleClaims(at).rootApprovalDigest(498_954, keccak256("root"), 123_456_789),
            0x72bbf2517c31fcf110ecc0744db7a262993cd95023e51be888ac5c703d9a215d
        );
    }

    // ---- the audit's M-1(a) PoC, now refused ----

    /// ClaimsPosterPoC.test_posterGrantsWholeBalanceDespiteCap: 95,000 USDC of honest history, then one root that
    /// reports +0 and pays the attacker 100,000 USDC. The poster can't get it posted without the cosigner, which
    /// would refuse it (its leaves sum to 100,000, not the 95,000 reported); and the cosigner's approval of the honest
    /// root for that epoch can't carry the attack root.
    function test_M1a_attackRootFailsWithoutCosignerApproval() public {
        for (uint64 e = 1; e <= 19; ++e) {
            bytes32 r = keccak256(abi.encode(e));
            _post(e, r, uint256(e) * CAP, cosign(address(claims), e, r, uint256(e) * CAP));
        }
        bytes32 attack = _leaf(attacker, 100_000e6);
        _postExpectBad(20, attack, 95_000e6, "");
        _postExpectBad(20, attack, 95_000e6, signDigest(POSTER_KEY, claims.rootApprovalDigest(20, attack, 95_000e6)));
        bytes32 honest = keccak256("honest 20");
        _postExpectBad(20, attack, 95_000e6, cosign(address(claims), 20, honest, 95_000e6));

        vm.warp(block.timestamp + 3600);
        vm.prank(attacker);
        vm.expectRevert(ISpindleClaims.UnknownRoot.selector);
        claims.claim(20, 100_000e6, new bytes32[](0), 100_000e6);
        assertEq(usdc.balanceOf(address(claims)), 100_000e6, "nothing left Claims");
        assertEq(claims.lastEpoch(), 19);
    }

    // ---- gas ----

    function test_gas_postRoot() public {
        bytes32 root = keccak256("r1");
        bytes memory sig = cosign(address(claims), 1, root, 150e6);
        vm.prank(poster);
        uint256 g = gasleft();
        claims.postRoot(1, root, 150e6, sig);
        emit log_named_uint("postRoot gas (EOA cosigner)", g - gasleft());
    }
}
