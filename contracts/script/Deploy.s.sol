// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {SpindleRegistry} from "../src/SpindleRegistry.sol";
import {SpindleStaking} from "../src/SpindleStaking.sol";
import {SpindleClaims} from "../src/SpindleClaims.sol";
import {BuyerVault} from "../src/BuyerVault.sol";
import {ISpindleRegistry} from "../src/interfaces/ISpindleRegistry.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {RelayStubDepository} from "../src/dev/RelayStubDepository.sol";

interface ISafeLike {
    function getThreshold() external view returns (uint256);
    function getOwners() external view returns (address[] memory);
}

/// @notice Deploys Registry -> Staking -> Claims -> Vault. Env: USDC, PERMIT2, SPDL, ERC8004_IDENTITY (optional:
/// unset, empty or the zero address deploys the registry with identity linking off), TREASURY, KEEPER, GUARDIAN,
/// COSIGNER_ADDRESS (required: the independent root verifier; not zero, not the keeper, not the guardian), SLASHER,
/// SLASH_RECIPIENT, MIN_STAKE_0..4, MAX_EPOCH_INCREASE, CLAIM_DELAY,
/// EPOCH_SECONDS (must equal the backend's), optional DEPLOY_DEV_STUBS (MockERC20 SPDL if unset + RelayStubDepository),
/// FORK, ALLOW_MAINNET, COMMIT.
/// NO_STAKING=1 skips SpindleStaking (no SPDL yet): SPDL, SLASHER and MIN_STAKE_* are then ignored and the
/// deployment file records staking and spdl as the zero address. Staking can be deployed on its own later, since
/// Registry, Claims and Vault never reference it.
/// REGISTRY=<address> reuses that SpindleRegistry instead of deploying one (a redeploy of Claims + Vault: nodes keep
/// their on-chain registration). Its identity registry is read from it, the file lists it under `reused`, and
/// `deployBlock` carries the registry's deploy block over (from the existing deployment file that names it, or from
/// REGISTRY_DEPLOY_BLOCK), so an indexer started at DEPLOY_BLOCK still sees every registration.
/// On chain 99901 (not FORK=1) GUARDIAN, and SLASHER when staking is deployed, must be contracts (a Safe) other than
/// the keeper: an EOA, an EIP-7702 account or a Safe with threshold 1 is refused unless ALLOW_SINGLE_KEY_GUARDIAN=1,
/// and the keeper, as the holder or as one of its Safe's signers, is always refused.
contract Deploy is Script {
    struct Params {
        address usdc;
        address permit2;
        address spdl;
        address identity;
        address treasury;
        address keeper;
        address guardian;
        address cosigner;
        address slasher;
        address slashRecipient;
        uint256 maxEpochIncrease;
        uint64 claimDelay;
        uint64 epochSeconds;
    }

    address private stub;
    address private registry;
    address private staking;
    address private claims;
    address private vault;
    string[] private reused;

    function run() external {
        bool stubs = vm.envOr("DEPLOY_DEV_STUBS", false);
        bool isFork = vm.envOr("FORK", uint256(0)) == 1;
        bool noStaking = vm.envOr("NO_STAKING", uint256(0)) == 1;
        if (stubs && block.chainid == 99901 && !isFork && !_eq(vm.envOr("ALLOW_MAINNET", string("")), "1")) {
            revert("Deploy: dev stubs refused on chain 99901 (set FORK=1 for the anvil fork)");
        }

        Params memory p;
        p.usdc = vm.envAddress("USDC");
        p.permit2 = vm.envAddress("PERMIT2");
        p.spdl = noStaking ? address(0) : vm.envOr("SPDL", address(0));
        string memory identity = vm.envOr("ERC8004_IDENTITY", string(""));
        p.identity = bytes(identity).length == 0 ? address(0) : vm.parseAddress(identity);
        p.treasury = vm.envAddress("TREASURY");
        p.keeper = vm.envAddress("KEEPER");
        p.guardian = vm.envAddress("GUARDIAN");
        p.cosigner = vm.envAddress("COSIGNER_ADDRESS");
        checkCosigner(p.cosigner, p.keeper, p.guardian);
        p.slasher = noStaking ? address(0) : vm.envAddress("SLASHER");
        p.slashRecipient = noStaking ? address(0) : vm.envOr("SLASH_RECIPIENT", p.treasury);
        p.maxEpochIncrease = vm.envOr("MAX_EPOCH_INCREASE", uint256(5_000e6));
        p.claimDelay = uint64(vm.envOr("CLAIM_DELAY", uint256(3600)));
        // must equal the backend's EPOCH_SECONDS
        p.epochSeconds = uint64(vm.envOr("EPOCH_SECONDS", uint256(3600)));
        uint256[5] memory mins = [
            vm.envOr("MIN_STAKE_0", uint256(100e18)),
            vm.envOr("MIN_STAKE_1", uint256(1_000e18)),
            vm.envOr("MIN_STAKE_2", uint256(5_000e18)),
            vm.envOr("MIN_STAKE_3", uint256(25_000e18)),
            vm.envOr("MIN_STAKE_4", uint256(50_000e18))
        ];

        if (noStaking) mins = [uint256(0), 0, 0, 0, 0];
        if (block.chainid == 99901 && !isFork) {
            bool allowSingleKey = _eq(vm.envOr("ALLOW_SINGLE_KEY_GUARDIAN", string("")), "1");
            checkRoleHolder("GUARDIAN", p.guardian, p.keeper, allowSingleKey);
            if (!noStaking) checkRoleHolder("SLASHER", p.slasher, p.keeper, allowSingleKey);
        }
        uint256 deployBlock = block.number;
        address reuseRegistry = vm.envOr("REGISTRY", address(0));
        if (reuseRegistry != address(0)) {
            require(reuseRegistry.code.length > 0, "Deploy: REGISTRY has no code on this chain");
            address linked = address(SpindleRegistry(reuseRegistry).identityRegistry());
            require(
                bytes(identity).length == 0 || p.identity == linked,
                "Deploy: ERC8004_IDENTITY differs from the reused registry's identityRegistry"
            );
            p.identity = linked;
            deployBlock = _carriedDeployBlock(reuseRegistry, isFork);
            registry = reuseRegistry;
            reused.push("registry");
        }
        vm.startBroadcast();
        if (stubs) {
            if (p.spdl == address(0) && !noStaking) p.spdl = address(new MockERC20("Spindle", "SPDL", 18));
            stub = address(new RelayStubDepository());
        }
        require(noStaking || p.spdl != address(0), "Deploy: SPDL unset (set NO_STAKING=1 to deploy without staking)");
        if (registry == address(0)) registry = address(new SpindleRegistry(p.identity));
        if (!noStaking) {
            staking = address(
                new SpindleStaking(
                    IERC20(p.spdl),
                    ISpindleRegistry(registry),
                    p.slasher,
                    p.slashRecipient,
                    mins[0],
                    mins[1],
                    mins[2],
                    mins[3],
                    mins[4]
                )
            );
        }
        claims = address(
            new SpindleClaims(
                IERC20(p.usdc), p.keeper, p.guardian, p.cosigner, p.maxEpochIncrease, p.claimDelay, p.epochSeconds
            )
        );
        vault = address(new BuyerVault(IERC20(p.usdc), ISignatureTransfer(p.permit2), claims, p.treasury, p.keeper));
        vm.stopBroadcast();

        _write(p, mins, deployBlock, isFork);
    }

    /// @notice The cosigner approves every root next to the keeper, so it must be its own key: not zero, not the keeper
    ///         (poster) and not the guardian. SpindleClaims enforces the same in its constructor.
    function checkCosigner(address cosigner, address keeper, address guardian) public pure {
        require(cosigner != address(0), "Deploy: COSIGNER_ADDRESS is the zero address");
        require(cosigner != keeper, "Deploy: COSIGNER_ADDRESS must not be the keeper");
        require(cosigner != guardian, "Deploy: COSIGNER_ADDRESS must not be the guardian");
    }

    /// @notice Refuses a role holder that is a single key: no code (an EOA), an EIP-7702 delegated EOA, or a Safe
    ///         with threshold 1, unless `allowSingleKey`. Never accepts the keeper, nor a Safe the keeper signs for.
    function checkRoleHolder(string memory role, address who, address keeper, bool allowSingleKey) public view {
        require(who != address(0), string.concat("Deploy: ", role, " is the zero address"));
        require(who != keeper, string.concat("Deploy: ", role, " must not be the keeper"));
        bytes memory code = who.code;
        // EIP-7702: an EOA whose code is the 0xef0100 || address delegation designator is still one key
        bool delegated = code.length == 23 && code[0] == 0xef && code[1] == 0x01 && code[2] == 0x00;
        if (code.length == 0 || delegated) {
            require(
                allowSingleKey,
                string.concat(
                    "Deploy: ", role, " has no contract code (an EOA): use a Safe, or set ALLOW_SINGLE_KEY_GUARDIAN=1"
                )
            );
            return;
        }
        try ISafeLike(who).getThreshold() returns (uint256 threshold) {
            require(
                threshold >= 2 || allowSingleKey,
                string.concat("Deploy: ", role, " Safe has threshold 1: raise it, or set ALLOW_SINGLE_KEY_GUARDIAN=1")
            );
        } catch {}
        try ISafeLike(who).getOwners() returns (address[] memory signers) {
            for (uint256 i; i < signers.length; ++i) {
                require(signers[i] != keeper, string.concat("Deploy: the keeper is a signer of the ", role, " Safe"));
            }
        } catch {}
    }

    /// @dev Deploy block of a reused registry: REGISTRY_DEPLOY_BLOCK, else the existing deployment file that names
    ///      it (this chain's, then the Elysium record that a fork mirrors).
    function _carriedDeployBlock(address reuseRegistry, bool isFork) private view returns (uint256) {
        uint256 explicitBlock = vm.envOr("REGISTRY_DEPLOY_BLOCK", uint256(0));
        if (explicitBlock != 0) return explicitBlock;
        string[2] memory files = [
            string.concat("deployments/", vm.toString(block.chainid), isFork ? "-fork" : "", ".json"),
            "deployments/99901.json"
        ];
        for (uint256 i; i < files.length; ++i) {
            if (!vm.isFile(files[i])) continue;
            string memory json = vm.readFile(files[i]);
            if (vm.parseJsonAddress(json, ".addresses.registry") == reuseRegistry) {
                return vm.parseJsonUint(json, ".deployBlock");
            }
        }
        revert("Deploy: REGISTRY is in no deployment file; set REGISTRY_DEPLOY_BLOCK to its deploy block");
    }

    function _write(Params memory p, uint256[5] memory mins, uint256 deployBlock, bool isFork) private {
        string memory a = "addresses";
        vm.serializeAddress(a, "usdc", p.usdc);
        vm.serializeAddress(a, "permit2", p.permit2);
        vm.serializeAddress(a, "spdl", p.spdl);
        vm.serializeAddress(a, "erc8004Identity", p.identity);
        vm.serializeAddress(a, "relayStub", stub);
        vm.serializeAddress(a, "registry", registry);
        vm.serializeAddress(a, "staking", staking);
        vm.serializeAddress(a, "claims", claims);
        string memory addrJson = vm.serializeAddress(a, "vault", vault);

        string memory g = "args";
        vm.serializeAddress(g, "treasury", p.treasury);
        vm.serializeAddress(g, "keeper", p.keeper);
        vm.serializeAddress(g, "guardian", p.guardian);
        vm.serializeAddress(g, "cosigner", p.cosigner);
        vm.serializeAddress(g, "slasher", p.slasher);
        vm.serializeAddress(g, "slashRecipient", p.slashRecipient);
        vm.serializeUint(g, "maxEpochIncrease", p.maxEpochIncrease);
        vm.serializeUint(g, "claimDelay", p.claimDelay);
        vm.serializeUint(g, "epochSeconds", p.epochSeconds);
        vm.serializeUint(g, "minStake0", mins[0]);
        vm.serializeUint(g, "minStake1", mins[1]);
        vm.serializeUint(g, "minStake2", mins[2]);
        vm.serializeUint(g, "minStake3", mins[3]);
        string memory argsJson = vm.serializeUint(g, "minStake4", mins[4]);

        string memory root = "deployment";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "deployBlock", deployBlock);
        vm.serializeString(root, "commit", vm.envOr("COMMIT", string("")));
        vm.serializeString(root, "reused", reused);
        vm.serializeString(root, "addresses", addrJson);
        string memory out = vm.serializeString(root, "args", argsJson);
        string memory file = string.concat("deployments/", vm.toString(block.chainid), isFork ? "-fork" : "", ".json");
        vm.writeJson(out, file);
    }

    function _eq(string memory x, string memory y) private pure returns (bool) {
        return keccak256(bytes(x)) == keccak256(bytes(y));
    }
}
