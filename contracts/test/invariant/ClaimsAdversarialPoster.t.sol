// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {SpindleClaims} from "../../src/SpindleClaims.sol";
import {ISpindleClaims} from "../../src/interfaces/ISpindleClaims.sol";
import {Cosign} from "../utils/Cosign.sol";

/// @dev Shared helpers: the leaf and pair hashing of the backend's Merkle tree.
abstract contract ClaimsTree {
    function _leaf(address o, uint256 c) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(o, c))));
    }

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }
}

/// Audit L-11 / M-1(a): the poster (keeper key) is the adversary here, and it holds no cosigner key. Next to honest
/// roots, which the independent cosigner approves after checking the leaves, it posts roots whose single leaf pays an
/// attacker up to the whole balance while reporting a zero increase (M-1(a)), signed every way it can without the
/// cosigner key: no signature, its own key, a stranger's key, an honest approval of another root (replayed or for the
/// same epoch), and an approval made for another deployment. It also posts roots for epochs that have not started
/// (M-1(b)). The guardian sometimes vetoes in time and sometimes does not.
///
/// What the contract promises against such a poster: no root without the cosigner's approval of exactly that root,
/// so payouts stay within the reported totals; no epoch from the future; a vetoed root never pays; an honest poster
/// can always post again within one epoch; and no USDC is created or lost.
contract AdversarialPosterHandler is Cosign, ClaimsTree {
    MockERC20 public usdc;
    SpindleClaims public claims;
    address public poster;
    uint256 public posterKey;
    address public guardian;
    /// @dev Same cosigner, another deployment: its approvals must not work here.
    address public otherDeployment;
    uint64 public constant EPOCH = 3600;
    uint64 public constant DELAY = 3600;
    uint256 public constant CAP = 1_000e6;

    address[2] public owners;
    address public attacker;

    // honest cumulatives (only ever grow) and what each posted epoch holds
    uint256[2] public honestCum;
    mapping(uint64 => uint256[2]) public cums;
    uint64[] public honestEpochs;
    /// @dev Approvals the cosigner gave so far (the attacker sees them on chain and may replay them).
    bytes[] public seenApprovals;

    // ghosts
    uint256 public funded;
    uint256 public inflatedAccepted; // adversarial roots the contract accepted (must stay 0)
    uint256 public futureAccepted; // adversarial future-epoch roots the contract accepted (must stay 0)
    uint256 public postedBeforeStart; // roots accepted for an epoch that had not started (must stay 0)
    uint256 public paidFromVetoed; // USDC paid against a vetoed root (must stay 0)
    uint256 public attackerPaid; // must stay 0
    uint256 public maxReportedTotal;
    uint256[2] public maxProven;

    constructor(MockERC20 u, SpindleClaims c, uint256 posterKey_, address g, address other) {
        usdc = u;
        claims = c;
        posterKey = posterKey_;
        poster = vm.addr(posterKey_);
        guardian = g;
        otherDeployment = other;
        owners[0] = makeAddr("o0");
        owners[1] = makeAddr("o1");
        attacker = makeAddr("attacker");
    }

    function _prevTotal() internal view returns (uint256) {
        uint64 last = claims.lastEpoch();
        if (last == 0) return 0;
        (, uint256 t,,) = claims.roots(last);
        return t;
    }

    /// The lowest epoch the poster may use now; waits for the next epoch when the current one is taken.
    function _nextEpoch() internal returns (uint64 e) {
        uint64 current = uint64(block.timestamp / EPOCH);
        uint64 maxPosted = claims.maxPostedEpoch();
        if (current <= maxPosted) {
            vm.warp(uint256(maxPosted + 1) * EPOCH);
            current = maxPosted + 1;
        }
        return current;
    }

    function _accepted(uint64 epoch, uint256 total) internal {
        if (epoch > block.timestamp / EPOCH) postedBeforeStart++;
        if (total > maxReportedTotal) maxReportedTotal = total;
    }

    /// The honest cosigner: approves a root only after checking that its two leaves sum to the total, that no
    /// cumulative decreased and that the increase is within the cap.
    function _cosignHonest(uint64 epoch, uint256 c0, uint256 c1) internal returns (bytes memory sig, bool ok) {
        uint256 prev = _prevTotal();
        if (c0 < honestCum[0] || c1 < honestCum[1] || c0 + c1 < prev || c0 + c1 - prev > CAP) return (sig, false);
        sig = cosign(address(claims), epoch, _pair(_leaf(owners[0], c0), _leaf(owners[1], c1)), c0 + c1);
        seenApprovals.push(sig);
        return (sig, true);
    }

    function fund(uint256 amount) external {
        amount = bound(amount, 0, 2 * CAP);
        usdc.mint(address(claims), amount);
        funded += amount;
    }

    function postHonest(uint256 inc0, uint256 inc1) external {
        uint256 c0 = honestCum[0] + bound(inc0, 0, CAP / 2);
        uint256 c1 = honestCum[1] + bound(inc1, 0, CAP / 2);
        uint64 epoch = _nextEpoch();
        (bytes memory sig, bool ok) = _cosignHonest(epoch, c0, c1);
        if (!ok) return;
        vm.prank(poster);
        try claims.postRoot(epoch, _pair(_leaf(owners[0], c0), _leaf(owners[1], c1)), c0 + c1, sig) {
            _accepted(epoch, c0 + c1);
            honestCum = [c0, c1];
            cums[epoch] = [c0, c1];
            honestEpochs.push(epoch);
        } catch {} // insolvent or over the cap after a veto rolled lastEpoch back
    }

    /// M-1(a): one leaf pays the attacker `grab` while the reported total does not grow at all. The poster has no
    /// cosigner key, so it tries every signature it can get.
    function postInflated(uint256 grab, uint8 mode, uint256 seed, bool guardianVetoes) external {
        uint256 pool = usdc.balanceOf(address(claims));
        grab = bound(grab, 1, pool + claims.totalClaimed() + 1);
        uint64 epoch = _nextEpoch();
        uint256 reported = _prevTotal();
        bytes32 root = _leaf(attacker, grab);
        bytes memory sig;
        mode = uint8(bound(mode, 0, 5));
        if (mode == 1) {
            sig = signDigest(posterKey, approvalDigest(address(claims), epoch, root, reported));
        } else if (mode == 2) {
            uint256 strangerKey = uint256(keccak256(abi.encode("stranger", seed))) % 1e70 + 1;
            sig = signDigest(strangerKey, approvalDigest(address(claims), epoch, root, reported));
        } else if (mode == 3 && seenApprovals.length != 0) {
            sig = seenApprovals[seed % seenApprovals.length]; // replay of an earlier honest approval
        } else if (mode == 4) {
            // the cosigner approved an honest root for this very epoch; the poster swaps in its own root
            (sig,) = _cosignHonest(epoch, honestCum[0], honestCum[1]);
        } else if (mode == 5) {
            sig = cosign(otherDeployment, epoch, root, reported); // approved for another deployment
        }
        vm.prank(poster);
        try claims.postRoot(epoch, root, reported, sig) {
            inflatedAccepted++;
            _accepted(epoch, reported);
            if (guardianVetoes) {
                vm.prank(guardian);
                claims.vetoRoot(epoch);
            }
        } catch {}
    }

    /// M-1(b): a root for an epoch that has not started (up to type(uint64).max), even with a valid approval.
    function postFuture(uint64 ahead) external {
        uint64 current = uint64(block.timestamp / EPOCH);
        uint64 epoch = current + uint64(bound(ahead, 1, type(uint64).max - current));
        uint256 reported = _prevTotal();
        bytes32 root = keccak256(abi.encode("future", epoch));
        bytes memory sig = cosign(address(claims), epoch, root, reported);
        vm.prank(poster);
        try claims.postRoot(epoch, root, reported, sig) {
            futureAccepted++;
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), ISpindleClaims.EpochInFuture.selector);
        }
    }

    function veto(uint256 seed) external {
        if (honestEpochs.length == 0) return;
        vm.prank(guardian);
        try claims.vetoRoot(honestEpochs[seed % honestEpochs.length]) {} catch {}
    }

    /// The attacker tries its own leaf against every posted root.
    function attackerClaim(uint256 seed, uint256 grab) external {
        uint256 n = claims.postedEpochsLength();
        if (n == 0) return;
        uint64 epoch = claims.postedEpochs(seed % n);
        grab = bound(grab, 1, usdc.balanceOf(address(claims)) + 1);
        vm.prank(attacker);
        try claims.claim(epoch, grab, new bytes32[](0), grab) {
            attackerPaid += grab;
        } catch {}
    }

    function honestClaim(uint256 seed, uint256 who, uint256 amount) external {
        if (honestEpochs.length == 0) return;
        uint64 epoch = honestEpochs[seed % honestEpochs.length];
        uint256 i = who % 2;
        uint256 cum = cums[epoch][i];
        amount = bound(amount, 0, cum + 1);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = _leaf(owners[1 - i], cums[epoch][1 - i]);
        vm.prank(owners[i]);
        try claims.claim(epoch, cum, proof, amount) {
            (,,, bool vetoed) = claims.roots(epoch);
            if (vetoed) paidFromVetoed += amount;
            if (cum > maxProven[i]) maxProven[i] = cum;
        } catch {}
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 2 * EPOCH));
    }
}

contract ClaimsAdversarialPosterInvariantTest is StdInvariant, Cosign {
    MockERC20 usdc;
    SpindleClaims claims;
    AdversarialPosterHandler handler;
    uint256 constant POSTER_KEY = 0x9057E8;
    address poster = vm.addr(POSTER_KEY);
    address guardian = makeAddr("guardian");

    function setUp() public {
        vm.warp(1_796_234_400); // 2026-12-02 18:00 UTC
        usdc = new MockERC20("USDC", "USDC", 6);
        claims = new SpindleClaims(usdc, poster, guardian, cosigner, 1_000e6, 3600, 3600);
        SpindleClaims other = new SpindleClaims(usdc, poster, guardian, cosigner, 1_000e6, 3600, 3600);
        handler = new AdversarialPosterHandler(usdc, claims, POSTER_KEY, guardian, address(other));
        targetContract(address(handler));
    }

    /// M-1(a) closed: the poster alone never gets a root accepted, so the attacker's leaf never pays.
    function invariant_noRootWithoutCosignerApproval() public view {
        assertEq(handler.inflatedAccepted(), 0, "adversarial root accepted");
        assertEq(handler.attackerPaid(), 0, "attacker paid");
    }

    /// The invariant audit L-11 asked for (it failed before the cosigner): payouts stay within the reported totals.
    function invariant_totalClaimedBoundedByReportedTotals() public view {
        assertLe(claims.totalClaimed(), handler.maxReportedTotal());
    }

    /// M-1(b) stays fixed: no root for an epoch that has not started is ever accepted.
    function invariant_noEpochFromTheFuture() public view {
        assertEq(handler.futureAccepted(), 0, "future epoch accepted");
        assertEq(handler.postedBeforeStart(), 0, "epoch posted before it started");
        assertLe(claims.maxPostedEpoch(), block.timestamp / handler.EPOCH());
    }

    /// Whatever the adversary posted and the guardian vetoed, an honest poster can post again within one epoch
    /// (no permanent block, unlike the type(uint64).max root of M-1(b)).
    function invariant_honestPosterNeverBlockedForMoreThanOneEpoch() public {
        uint256 snap = vm.snapshotState();
        uint64 epochLen = handler.EPOCH();
        uint64 epoch = claims.maxPostedEpoch() + 1;
        uint64 current = uint64(block.timestamp / epochLen);
        if (epoch < current) epoch = current;
        uint256 startsAt = uint256(epoch) * epochLen;
        if (startsAt > block.timestamp) {
            assertLe(startsAt - block.timestamp, epochLen, "waited more than one epoch");
            vm.warp(startsAt);
        }
        uint64 last = claims.lastEpoch();
        uint256 prevTotal;
        if (last != 0) (, prevTotal,,) = claims.roots(last);
        bytes memory sig = cosign(address(claims), epoch, keccak256("honest"), prevTotal);
        vm.prank(poster);
        claims.postRoot(epoch, keccak256("honest"), prevTotal, sig); // reverts the invariant if blocked
        vm.revertToState(snap);
    }

    /// A root the guardian vetoed in time never pays anyone.
    function invariant_vetoedRootsNeverPay() public view {
        assertEq(handler.paidFromVetoed(), 0);
    }

    /// No USDC is created or lost: everything funded is either still held or was claimed.
    function invariant_conservation() public view {
        assertEq(usdc.balanceOf(address(claims)) + claims.totalClaimed(), handler.funded());
    }

    /// Honest owners never get more than their largest honest cumulative they proved.
    function invariant_honestClaimsBoundedByProven() public view {
        assertLe(claims.claimed(handler.owners(0)), handler.maxProven(0));
        assertLe(claims.claimed(handler.owners(1)), handler.maxProven(1));
    }
}

/// M-1(a) closed, and what is left. The poster key alone can no longer post the audit's drain root. If BOTH root keys
/// (poster and cosigner) are compromised, the drain root goes through and only a guardian veto inside the claim delay
/// stops it: that residual is kept as a passing test so it stays visible (SECURITY.md, Accepted risks).
contract ClaimsKnownLimitTest is Cosign, ClaimsTree {
    MockERC20 usdc;
    SpindleClaims claims;
    uint256 constant POSTER_KEY = 0x9057E8;
    address poster = vm.addr(POSTER_KEY);
    address guardian = makeAddr("guardian");
    address attacker = makeAddr("attacker");
    uint256 constant CAP = 5_000e6;

    function setUp() public {
        vm.warp(1_796_234_400);
        usdc = new MockERC20("USDC", "USDC", 6);
        claims = new SpindleClaims(usdc, poster, guardian, cosigner, CAP, 3600, 3600);
    }

    /// M-1(a): a root whose leaf pays `grab` while reporting 1 micro-USDC is refused whatever the poster signs with.
    function testFuzz_M1a_posterAloneCannotPostTheDrainRoot(uint256 balance, uint256 grab, uint256 otherKey) public {
        balance = bound(balance, 2, 10_000_000e6);
        grab = bound(grab, 1, balance);
        otherKey = bound(otherKey, 1, 1e70);
        vm.assume(otherKey != COSIGNER_KEY);
        usdc.mint(address(claims), balance);
        uint64 epoch = uint64(block.timestamp / 3600);
        bytes32 root = _leaf(attacker, grab);
        bytes[3] memory sigs = [
            bytes(""),
            signDigest(POSTER_KEY, approvalDigest(address(claims), epoch, root, 1)),
            signDigest(otherKey, approvalDigest(address(claims), epoch, root, 1))
        ];
        for (uint256 i; i < sigs.length; ++i) {
            vm.prank(poster);
            vm.expectRevert(ISpindleClaims.BadCosignature.selector);
            claims.postRoot(epoch, root, 1, sigs[i]);
        }
        assertEq(claims.postedEpochsLength(), 0);
        assertEq(usdc.balanceOf(address(claims)), balance);
    }

    /// Residual, both root keys compromised: only a veto inside the claim delay stops the drain root. After it the
    /// same root pays nothing; a missed window is final.
    function test_KNOWN_LIMIT_bothKeys_onlyAVetoInTimeStopsIt() public {
        usdc.mint(address(claims), 100_000e6);
        uint64 epoch = uint64(block.timestamp / 3600);
        bytes32 root = _leaf(attacker, 100_000e6);
        vm.prank(poster);
        claims.postRoot(epoch, root, 0, cosign(address(claims), epoch, root, 0));
        vm.prank(guardian);
        claims.vetoRoot(epoch);
        vm.warp(block.timestamp + 3600);
        vm.prank(attacker);
        vm.expectRevert(ISpindleClaims.RootIsVetoed.selector);
        claims.claim(epoch, 100_000e6, new bytes32[](0), 100_000e6);
        // and a missed window is final: no veto after the delay
        vm.warp(block.timestamp + 3600);
        uint64 next = uint64(block.timestamp / 3600);
        vm.prank(poster);
        claims.postRoot(next, root, 0, cosign(address(claims), next, root, 0));
        vm.warp(block.timestamp + 3600);
        vm.prank(guardian);
        vm.expectRevert(ISpindleClaims.VetoWindowClosed.selector);
        claims.vetoRoot(next);
    }

    /// M-1(b) fixed: postRoot accepts an epoch exactly when it has started (and is above every posted epoch).
    function testFuzz_epochAcceptedIffStarted(uint64 epoch, uint32 ts) public {
        vm.warp(uint256(ts) + 1);
        epoch = uint64(bound(epoch, 1, type(uint64).max));
        bytes memory sig = cosign(address(claims), epoch, keccak256("r"), 0);
        vm.prank(poster);
        if (epoch > block.timestamp / 3600) {
            vm.expectRevert(ISpindleClaims.EpochInFuture.selector);
            claims.postRoot(epoch, keccak256("r"), 0, sig);
        } else {
            claims.postRoot(epoch, keccak256("r"), 0, sig);
            assertEq(claims.maxPostedEpoch(), epoch);
        }
    }
}
