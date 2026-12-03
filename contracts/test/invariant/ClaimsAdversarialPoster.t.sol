// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {SpindleClaims} from "../../src/SpindleClaims.sol";
import {ISpindleClaims} from "../../src/interfaces/ISpindleClaims.sol";

/// @dev Shared helpers: the leaf and pair hashing of the backend's Merkle tree.
abstract contract ClaimsTree {
    function _leaf(address o, uint256 c) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(o, c))));
    }

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }
}

/// Audit L-11: the poster (keeper key) is the adversary here. Next to honest roots it posts roots whose single leaf
/// pays an attacker up to the whole balance while reporting a zero increase (M-1(a)), and roots for epochs that have
/// not started (M-1(b)). The guardian sometimes vetoes in time and sometimes does not.
///
/// What the contract can and cannot promise against such a poster:
/// - it cannot tie `totalEarned` to the leaves, so payouts are NOT bounded by the reported totals. That limit is
///   demonstrated (as a passing test) in `ClaimsKnownLimitTest` below, and only the guardian veto stops it;
/// - it does promise: no epoch from the future, a vetoed root never pays, an honest poster can always post again
///   within one epoch whatever was posted or vetoed before, and no USDC is created or lost.
contract AdversarialPosterHandler is Test, ClaimsTree {
    MockERC20 public usdc;
    SpindleClaims public claims;
    address public poster;
    address public guardian;
    uint64 public constant EPOCH = 3600;
    uint64 public constant DELAY = 3600;
    uint256 public constant CAP = 1_000e6;

    address[2] public owners;
    address public attacker;

    // honest cumulatives (only ever grow) and what each posted epoch holds
    uint256[2] public honestCum;
    mapping(uint64 => uint256[2]) public cums;
    uint64[] public honestEpochs;
    mapping(uint64 => uint256) public grabOf; // attacker leaf of an adversarial root
    uint64[] public badEpochs;

    // ghosts
    uint256 public funded;
    uint256 public futureAccepted; // adversarial future-epoch roots the contract accepted (must stay 0)
    uint256 public postedBeforeStart; // roots accepted for an epoch that had not started (must stay 0)
    uint256 public paidFromVetoed; // USDC paid against a vetoed root (must stay 0)
    uint256 public attackerPaid;
    uint256 public maxReportedTotal;
    uint256[2] public maxProven;

    constructor(MockERC20 u, SpindleClaims c, address p, address g) {
        usdc = u;
        claims = c;
        poster = p;
        guardian = g;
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

    function fund(uint256 amount) external {
        amount = bound(amount, 0, 2 * CAP);
        usdc.mint(address(claims), amount);
        funded += amount;
    }

    function postHonest(uint256 inc0, uint256 inc1) external {
        uint256 c0 = honestCum[0] + bound(inc0, 0, CAP / 2);
        uint256 c1 = honestCum[1] + bound(inc1, 0, CAP / 2);
        uint64 epoch = _nextEpoch();
        vm.prank(poster);
        try claims.postRoot(epoch, _pair(_leaf(owners[0], c0), _leaf(owners[1], c1)), c0 + c1) {
            _accepted(epoch, c0 + c1);
            honestCum = [c0, c1];
            cums[epoch] = [c0, c1];
            honestEpochs.push(epoch);
        } catch {} // insolvent or over the cap after a veto rolled lastEpoch back
    }

    /// M-1(a): one leaf pays the attacker `grab` while the reported total does not grow at all.
    function postInflated(uint256 grab, bool guardianVetoes) external {
        uint256 pool = usdc.balanceOf(address(claims));
        grab = bound(grab, 1, pool + claims.totalClaimed() + 1);
        uint64 epoch = _nextEpoch();
        uint256 reported = _prevTotal();
        vm.prank(poster);
        try claims.postRoot(epoch, _leaf(attacker, grab), reported) {
            _accepted(epoch, reported);
            grabOf[epoch] = grab;
            badEpochs.push(epoch);
            if (guardianVetoes) {
                vm.prank(guardian);
                claims.vetoRoot(epoch);
            }
        } catch {}
    }

    /// M-1(b): a root for an epoch that has not started (up to type(uint64).max).
    function postFuture(uint64 ahead) external {
        uint64 current = uint64(block.timestamp / EPOCH);
        uint64 epoch = current + uint64(bound(ahead, 1, type(uint64).max - current));
        uint256 reported = _prevTotal();
        vm.prank(poster);
        try claims.postRoot(epoch, keccak256(abi.encode("future", epoch)), reported) {
            futureAccepted++;
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), ISpindleClaims.EpochInFuture.selector);
        }
    }

    function veto(uint256 seed, bool bad) external {
        uint64[] storage list = bad ? badEpochs : honestEpochs;
        if (list.length == 0) return;
        vm.prank(guardian);
        try claims.vetoRoot(list[seed % list.length]) {} catch {}
    }

    function attackerClaim(uint256 seed, uint256 amount) external {
        if (badEpochs.length == 0) return;
        uint64 epoch = badEpochs[seed % badEpochs.length];
        uint256 grab = grabOf[epoch];
        amount = bound(amount, 1, grab);
        vm.prank(attacker);
        try claims.claim(epoch, grab, new bytes32[](0), amount) {
            (,, uint64 at, bool vetoed) = claims.roots(epoch);
            if (vetoed) paidFromVetoed += amount;
            assertGe(block.timestamp, uint256(at) + DELAY);
            attackerPaid += amount;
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

contract ClaimsAdversarialPosterInvariantTest is StdInvariant, Test {
    MockERC20 usdc;
    SpindleClaims claims;
    AdversarialPosterHandler handler;
    address poster = makeAddr("poster");
    address guardian = makeAddr("guardian");

    function setUp() public {
        vm.warp(1_796_234_400); // 2026-12-02 18:00 UTC
        usdc = new MockERC20("USDC", "USDC", 6);
        claims = new SpindleClaims(usdc, poster, guardian, 1_000e6, 3600, 3600);
        handler = new AdversarialPosterHandler(usdc, claims, poster, guardian);
        targetContract(address(handler));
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
        vm.prank(poster);
        claims.postRoot(epoch, keccak256("honest"), prevTotal); // reverts the invariant if blocked
        vm.revertToState(snap);
    }

    /// The defence M-1(a) relies on: a root the guardian vetoed in time never pays anyone.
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

/// Known limit, kept as passing tests so CI stays green while the limit stays visible. If one of these ever
/// fails, the contract started binding payouts to the reported totals: update the audit notes and SECURITY.md.
contract ClaimsKnownLimitTest is Test, ClaimsTree {
    MockERC20 usdc;
    SpindleClaims claims;
    address poster = makeAddr("poster");
    address guardian = makeAddr("guardian");
    address attacker = makeAddr("attacker");
    uint256 constant CAP = 5_000e6;

    function setUp() public {
        vm.warp(1_796_234_400);
        usdc = new MockERC20("USDC", "USDC", 6);
        claims = new SpindleClaims(usdc, poster, guardian, CAP, 3600, 3600);
    }

    /// M-1(a), KNOWN LIMIT: `totalClaimed <= max posted totalEarned` does NOT hold against a malicious poster. A root
    /// whose leaf pays `grab` passes a zero "increase", and without a veto the attacker takes all of it.
    function testFuzz_KNOWN_LIMIT_M1a_payoutNotBoundedByReportedTotal(uint256 balance, uint256 grab) public {
        balance = bound(balance, 2, 10_000_000e6);
        grab = bound(grab, 1, balance);
        usdc.mint(address(claims), balance);
        uint64 epoch = uint64(block.timestamp / 3600);
        vm.prank(poster);
        claims.postRoot(epoch, _leaf(attacker, grab), 1); // reports 1 micro-USDC earned in total
        vm.warp(block.timestamp + 3600);
        vm.prank(attacker);
        claims.claim(epoch, grab, new bytes32[](0), grab);
        assertEq(usdc.balanceOf(attacker), grab);
        assertEq(claims.totalClaimed(), grab);
        // the limit exists: whenever grab > 1 this pays more than the only total ever reported (1), and it can
        // exceed maxEpochIncrease and take the whole pool
        if (grab > 1) assertGt(claims.totalClaimed(), 1);
    }

    /// The only on-chain defence against M-1(a): a veto inside the claim delay. After it the same root pays nothing.
    function test_KNOWN_LIMIT_M1a_onlyAVetoInTimeStopsIt() public {
        usdc.mint(address(claims), 100_000e6);
        uint64 epoch = uint64(block.timestamp / 3600);
        vm.prank(poster);
        claims.postRoot(epoch, _leaf(attacker, 100_000e6), 0);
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
        claims.postRoot(next, _leaf(attacker, 100_000e6), 0);
        vm.warp(block.timestamp + 3600);
        vm.prank(guardian);
        vm.expectRevert(ISpindleClaims.VetoWindowClosed.selector);
        claims.vetoRoot(next);
    }

    /// M-1(b) fixed: postRoot accepts an epoch exactly when it has started (and is above every posted epoch).
    function testFuzz_epochAcceptedIffStarted(uint64 epoch, uint32 ts) public {
        vm.warp(uint256(ts) + 1);
        epoch = uint64(bound(epoch, 1, type(uint64).max));
        vm.prank(poster);
        if (epoch > block.timestamp / 3600) {
            vm.expectRevert(ISpindleClaims.EpochInFuture.selector);
            claims.postRoot(epoch, keccak256("r"), 0);
        } else {
            claims.postRoot(epoch, keccak256("r"), 0);
            assertEq(claims.maxPostedEpoch(), epoch);
        }
    }
}
