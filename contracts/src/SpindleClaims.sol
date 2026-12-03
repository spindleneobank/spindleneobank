// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ISpindleClaims} from "./interfaces/ISpindleClaims.sol";

/// @title SpindleClaims
/// @notice Owner-less cumulative-Merkle payout contract. An immutable poster posts roots, each approved by an
///         immutable cosigner (a second, independent key that checks the leaves), an immutable guardian may veto a
///         root during its delay, and owners claim USDC with a proof.
///         Leaf = keccak256(bytes.concat(keccak256(abi.encode(owner, cumulative)))) (OZ StandardMerkleTree).
/// @dev The contract can't tie `totalEarned` to the leaves, so one key alone must not be able to post a root (audit
///      M-1(a)): the cosigner signs the EIP-712 `RootApproval(epoch, root, totalEarned)` only after checking that the
///      leaves sum to the total, no cumulative decreases and the increase is within the cap.
contract SpindleClaims is ISpindleClaims, EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice EIP-712 type of the cosigner's approval (domain: name "SpindleClaims", version "2").
    bytes32 public constant ROOT_APPROVAL_TYPEHASH =
        keccak256("RootApproval(uint64 epoch,bytes32 root,uint256 totalEarned)");

    IERC20 public immutable usdc;
    address public immutable poster;
    address public immutable guardian;
    /// @notice Independent root verifier: every root needs its EIP-712 approval (EOA or ERC-1271 contract).
    address public immutable cosigner;
    uint256 public immutable maxEpochIncrease;
    uint64 public immutable claimDelay;
    /// @notice Epoch length in seconds; an epoch can't be posted before it has started.
    uint64 public immutable epochSeconds;

    /// @notice Last posted, non-vetoed epoch (0 if none).
    uint64 public lastEpoch;
    /// @notice Highest epoch ever posted (including vetoed); new epochs must exceed it.
    uint64 public maxPostedEpoch;
    uint256 public totalClaimed;
    mapping(uint64 => Root) public roots;
    mapping(address => uint256) public claimed;

    /// @dev All epochs ever posted, ascending (vetoed ones remain; they are skipped on walks).
    uint64[] public postedEpochs;

    constructor(
        IERC20 usdc_,
        address poster_,
        address guardian_,
        address cosigner_,
        uint256 maxEpochIncrease_,
        uint64 claimDelay_,
        uint64 epochSeconds_
    ) EIP712("SpindleClaims", "2") {
        if (epochSeconds_ == 0) revert ZeroEpochSeconds();
        if (cosigner_ == address(0) || cosigner_ == poster_ || cosigner_ == guardian_) revert InvalidCosigner();
        usdc = usdc_;
        poster = poster_;
        guardian = guardian_;
        cosigner = cosigner_;
        maxEpochIncrease = maxEpochIncrease_;
        claimDelay = claimDelay_;
        epochSeconds = epochSeconds_;
    }

    /// @notice Post a new cumulative root. Poster only, with the cosigner's approval of exactly this root.
    /// @param epoch Strictly greater than every posted epoch (gaps allowed) and not in the future:
    ///        at most `block.timestamp / epochSeconds`, so one bad root can't block every later epoch.
    /// @param root Merkle root of (owner, cumulative) leaves.
    /// @param totalEarned Sum of all cumulative amounts; bounded by cap and solvency.
    /// @param cosignature The cosigner's signature over `rootApprovalDigest(epoch, root, totalEarned)`: 65-byte ECDSA
    ///        for an EOA cosigner, or whatever its ERC-1271 `isValidSignature` accepts for a contract.
    function postRoot(uint64 epoch, bytes32 root, uint256 totalEarned, bytes calldata cosignature) external {
        if (msg.sender != poster) revert NotPoster();
        if (epoch <= maxPostedEpoch) revert EpochNotIncreasing();
        if (epoch > block.timestamp / epochSeconds) revert EpochInFuture();
        if (root == bytes32(0)) revert ZeroRoot();

        uint256 prevTotal = lastEpoch == 0 ? 0 : roots[lastEpoch].totalEarned;
        if (totalEarned < prevTotal) revert TotalDecreased();
        if (totalEarned - prevTotal > maxEpochIncrease) revert IncreaseTooLarge();
        if (usdc.balanceOf(address(this)) + totalClaimed < totalEarned) revert Insolvent();
        // The epoch only grows, so an approval can be used once; the domain binds it to this chain and contract.
        bytes32 digest = _rootApprovalDigest(epoch, root, totalEarned);
        if (!SignatureChecker.isValidSignatureNowCalldata(cosigner, digest, cosignature)) revert BadCosignature();

        roots[epoch] = Root(root, totalEarned, uint64(block.timestamp), false);
        postedEpochs.push(epoch);
        lastEpoch = epoch;
        maxPostedEpoch = epoch;
        emit RootPosted(epoch, root, totalEarned);
    }

    /// @notice Veto a pending root during its delay. Guardian only; cannot move funds.
    function vetoRoot(uint64 epoch) external {
        if (msg.sender != guardian) revert NotGuardian();
        Root storage r = roots[epoch];
        if (r.postedAt == 0) revert UnknownRoot();
        if (r.vetoed) revert RootIsVetoed();
        if (block.timestamp >= uint256(r.postedAt) + claimDelay) revert VetoWindowClosed();
        r.vetoed = true;

        if (epoch == lastEpoch) {
            uint64 prev = 0;
            uint256 i = postedEpochs.length;
            while (i > 0) {
                unchecked {
                    --i;
                }
                uint64 e = postedEpochs[i];
                if (e < epoch && !roots[e].vetoed) {
                    prev = e;
                    break;
                }
            }
            lastEpoch = prev;
        }
        emit RootVetoed(epoch);
    }

    /// @notice Claim USDC against a root. Pays msg.sender.
    /// @param epoch Root to prove against (must be non-vetoed and past its delay).
    /// @param cumulative msg.sender's cumulative earnings in that root.
    /// @param proof Merkle proof.
    /// @param amount Amount to pay now; claimed[msg.sender] + amount <= cumulative.
    function claim(uint64 epoch, uint256 cumulative, bytes32[] calldata proof, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Root storage r = roots[epoch];
        if (r.postedAt == 0) revert UnknownRoot();
        if (r.vetoed) revert RootIsVetoed();
        if (block.timestamp < uint256(r.postedAt) + claimDelay) revert RootNotYetClaimable();

        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(msg.sender, cumulative))));
        if (!MerkleProof.verifyCalldata(proof, r.root, leaf)) revert BadProof();

        uint256 newClaimed = claimed[msg.sender] + amount;
        if (newClaimed > cumulative) revert ExceedsCumulative();

        claimed[msg.sender] = newClaimed;
        totalClaimed += amount;
        emit Claimed(msg.sender, epoch, amount, newClaimed);
        usdc.safeTransfer(msg.sender, amount);
    }

    /// @notice Remaining claimable for `owner` given a proven `cumulative`.
    function claimable(address owner, uint256 cumulative) external view returns (uint256) {
        uint256 c = claimed[owner];
        return cumulative > c ? cumulative - c : 0;
    }

    /// @notice Newest non-vetoed root that is past its delay, or 0.
    function latestClaimableEpoch() external view returns (uint64) {
        uint256 i = postedEpochs.length;
        while (i > 0) {
            unchecked {
                --i;
            }
            uint64 e = postedEpochs[i];
            Root storage r = roots[e];
            if (!r.vetoed && block.timestamp >= uint256(r.postedAt) + claimDelay) return e;
        }
        return 0;
    }

    /// @notice The EIP-712 digest the cosigner signs to approve a root.
    function rootApprovalDigest(uint64 epoch, bytes32 root, uint256 totalEarned) external view returns (bytes32) {
        return _rootApprovalDigest(epoch, root, totalEarned);
    }

    function _rootApprovalDigest(uint64 epoch, bytes32 root, uint256 totalEarned) internal view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(ROOT_APPROVAL_TYPEHASH, epoch, root, totalEarned)));
    }

    /// @notice Number of epochs ever posted (including vetoed).
    function postedEpochsLength() external view returns (uint256) {
        return postedEpochs.length;
    }
}
