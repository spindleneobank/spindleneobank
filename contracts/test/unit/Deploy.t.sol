// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {SpindleRegistry} from "../../src/SpindleRegistry.sol";
import {SpindleClaims} from "../../src/SpindleClaims.sol";
import {BuyerVault} from "../../src/BuyerVault.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

contract SafeStub {
    uint256 public getThreshold;
    address[] internal owners;

    constructor(uint256 threshold, address[] memory owners_) {
        getThreshold = threshold;
        owners = owners_;
    }

    function getOwners() external view returns (address[] memory) {
        return owners;
    }
}

contract PlainContract {}

/// Deploy.s.sol: the guardian guard (audit M-4), the cosigner guard (M-1(a)) and the Claims + Vault redeploy that
/// reuses the registry.
contract DeployScriptTest is Test {
    Deploy d;
    address keeper = makeAddr("keeper");
    address eoa = makeAddr("eoa");
    string constant EOA_MSG =
        "Deploy: GUARDIAN has no contract code (an EOA): use a Safe, or set ALLOW_SINGLE_KEY_GUARDIAN=1";

    function setUp() public {
        d = new Deploy();
    }

    function _safe(uint256 threshold, address extraOwner) internal returns (address) {
        address[] memory o = new address[](3);
        o[0] = makeAddr("s0");
        o[1] = makeAddr("s1");
        o[2] = extraOwner == address(0) ? makeAddr("s2") : extraOwner;
        return address(new SafeStub(threshold, o));
    }

    function test_guardianMustNotBeASingleKey() public {
        vm.expectRevert(bytes(EOA_MSG));
        d.checkRoleHolder("GUARDIAN", eoa, keeper, false);
        d.checkRoleHolder("GUARDIAN", eoa, keeper, true); // explicit override

        address delegated = makeAddr("7702");
        vm.etch(delegated, abi.encodePacked(hex"ef0100", makeAddr("impl")));
        vm.expectRevert(bytes(EOA_MSG));
        d.checkRoleHolder("GUARDIAN", delegated, keeper, false);

        address oneOfThree = _safe(1, address(0));
        vm.expectRevert(bytes("Deploy: GUARDIAN Safe has threshold 1: raise it, or set ALLOW_SINGLE_KEY_GUARDIAN=1"));
        d.checkRoleHolder("GUARDIAN", oneOfThree, keeper, false);
        d.checkRoleHolder("GUARDIAN", oneOfThree, keeper, true);

        d.checkRoleHolder("GUARDIAN", _safe(2, address(0)), keeper, false);
        d.checkRoleHolder("GUARDIAN", address(new PlainContract()), keeper, false); // a contract that is not a Safe
    }

    function test_keeperIsNeverTheGuardian() public {
        vm.expectRevert(bytes("Deploy: GUARDIAN must not be the keeper"));
        d.checkRoleHolder("GUARDIAN", keeper, keeper, true);
        address withKeeper = _safe(2, keeper);
        vm.expectRevert(bytes("Deploy: the keeper is a signer of the GUARDIAN Safe"));
        d.checkRoleHolder("GUARDIAN", withKeeper, keeper, true);
    }

    function test_cosignerMustBeItsOwnKey() public {
        address guardian = makeAddr("guardian");
        address cosigner = makeAddr("cosigner");
        vm.expectRevert(bytes("Deploy: COSIGNER_ADDRESS is the zero address"));
        d.checkCosigner(address(0), keeper, guardian);
        vm.expectRevert(bytes("Deploy: COSIGNER_ADDRESS must not be the keeper"));
        d.checkCosigner(keeper, keeper, guardian);
        vm.expectRevert(bytes("Deploy: COSIGNER_ADDRESS must not be the guardian"));
        d.checkCosigner(guardian, keeper, guardian);
        d.checkCosigner(cosigner, keeper, guardian);
    }

    /// One test, run in order: the env is shared by the whole test process.
    function test_run_mainnetGuardAndRegistryReuse() public {
        MockERC20 usdc = new MockERC20("USDC", "USDC", 6);
        vm.setEnv("USDC", vm.toString(address(usdc)));
        vm.setEnv("PERMIT2", vm.toString(makeAddr("permit2")));
        vm.setEnv("TREASURY", vm.toString(makeAddr("treasury")));
        vm.setEnv("KEEPER", vm.toString(keeper));
        vm.setEnv("GUARDIAN", vm.toString(eoa));
        address cosigner = makeAddr("cosigner");
        vm.setEnv("COSIGNER_ADDRESS", vm.toString(cosigner));
        vm.setEnv("NO_STAKING", "1");
        vm.setEnv("DEPLOY_DEV_STUBS", "false");
        vm.setEnv("ERC8004_IDENTITY", "");
        vm.setEnv("ALLOW_SINGLE_KEY_GUARDIAN", "");
        vm.setEnv("CLAIM_DELAY", "43200");
        vm.setEnv("EPOCH_SECONDS", "3600");

        // a cosigner that is the keeper is refused on any chain, before anything is deployed or written
        vm.setEnv("COSIGNER_ADDRESS", vm.toString(keeper));
        vm.expectRevert(bytes("Deploy: COSIGNER_ADDRESS must not be the keeper"));
        d.run();
        vm.setEnv("COSIGNER_ADDRESS", vm.toString(cosigner));

        // Elysium, not a fork: an EOA guardian is refused before anything is deployed or written
        uint256 chain = block.chainid;
        vm.chainId(99901);
        vm.setEnv("FORK", "0");
        vm.expectRevert(bytes(EOA_MSG));
        d.run();
        vm.chainId(chain);

        // Claims + Vault only, on a scratch chain id so no real deployment file is touched
        SpindleRegistry reg = new SpindleRegistry(address(0));
        vm.chainId(424242);
        vm.setEnv("FORK", "1");
        vm.setEnv("REGISTRY", vm.toString(address(reg)));
        vm.setEnv("REGISTRY_DEPLOY_BLOCK", "15591778");
        d.run();
        string memory file = "deployments/424242-fork.json";
        string memory json = vm.readFile(file);
        vm.removeFile(file);

        assertEq(vm.parseJsonAddress(json, ".addresses.registry"), address(reg), "registry carried over");
        assertEq(vm.parseJsonUint(json, ".deployBlock"), 15591778, "deploy block carried over");
        string[] memory reusedList = vm.parseJsonStringArray(json, ".reused");
        assertEq(reusedList.length, 1);
        assertEq(reusedList[0], "registry");
        assertEq(vm.parseJsonAddress(json, ".addresses.erc8004Identity"), address(0));
        SpindleClaims claims = SpindleClaims(vm.parseJsonAddress(json, ".addresses.claims"));
        BuyerVault vault = BuyerVault(vm.parseJsonAddress(json, ".addresses.vault"));
        assertEq(claims.epochSeconds(), 3600);
        assertEq(claims.claimDelay(), 43200);
        assertEq(vm.parseJsonUint(json, ".args.epochSeconds"), 3600);
        assertEq(claims.cosigner(), cosigner);
        assertEq(vm.parseJsonAddress(json, ".args.cosigner"), cosigner, "cosigner recorded");
        assertEq(vault.claims(), address(claims));
        assertEq(vault.settler(), keeper);

        // without REGISTRY_DEPLOY_BLOCK the block comes from the deployment file that names the registry
        vm.setEnv("REGISTRY_DEPLOY_BLOCK", "0");
        vm.expectRevert(
            bytes("Deploy: REGISTRY is in no deployment file; set REGISTRY_DEPLOY_BLOCK to its deploy block")
        );
        d.run();
        string memory elysium = vm.readFile("deployments/99901.json");
        address live = vm.parseJsonAddress(elysium, ".addresses.registry");
        vm.etch(live, address(reg).code);
        vm.setEnv("REGISTRY", vm.toString(live));
        d.run();
        json = vm.readFile(file);
        vm.removeFile(file);
        assertEq(vm.parseJsonAddress(json, ".addresses.registry"), live);
        assertEq(vm.parseJsonUint(json, ".deployBlock"), vm.parseJsonUint(elysium, ".deployBlock"));
    }
}
