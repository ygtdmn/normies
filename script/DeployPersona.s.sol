// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Script } from "forge-std/src/Script.sol";
import { console } from "forge-std/src/console.sol";
import { SSTORE2 } from "solady/utils/SSTORE2.sol";
import { INormiesStorage } from "../src/interfaces/INormiesStorage.sol";
import { INormiesCanvasStorageV2 } from "../src/interfaces/INormiesCanvasStorageV2.sol";
import { INormiesZombie } from "../src/interfaces/INormiesZombie.sol";
import { NormiesPersonaGeneratorV1 } from "../src/persona/NormiesPersonaGeneratorV1.sol";
import { NormiesPersona } from "../src/persona/NormiesPersona.sol";
import { PersonaOverride, PersonaFields } from "../src/persona/PersonaTypes.sol";

/**
 * @title DeployPersona
 * @notice Deploys the on-chain personas: the word-table blob (two SSTORE2 chunks), NormiesPersonaGeneratorV1 and
 *         NormiesPersona. While the broadcaster still owns NormiesPersona it writes the lead agents' role blocks
 *         (#1 to #5) as overrides, the only persona data that is not generated, then hands ownership to the owner.
 *
 *         Inputs come from deploy/persona/, built by `pnpm persona:build-tables` in api-server/. The generator
 *         checks the blob against its hash at construction.
 *
 *         Environment (all optional; defaults are mainnet):
 *           PERSONA_OWNER      final owner of NormiesPersona (default: the Admin Safe)
 *           NORMIES_STORAGE    NormiesStorage
 *           CANVAS_STORAGE_V2  NormiesCanvasStorageV2
 *           NORMIES_ZOMBIE     NormiesZombie (zero to leave zombies out)
 */
contract DeployPersona is Script {
    address internal constant ADMIN_SAFE = 0xAF8e9BDcF6463EA1f50f8f70ECF13d85a092a1Aa;
    address internal constant MAINNET_STORAGE = 0x1B976bAf51cF51F0e369C070d47FBc47A706e602;
    address internal constant MAINNET_CANVAS_STORAGE_V2 = 0x96F2DA32Bb9D429d59ac13dB469f4950cBe02084;
    address internal constant MAINNET_ZOMBIE = 0x18533ad55a54c3847Da06A48b51aD7DcB2551202;

    struct Config {
        address owner;
        INormiesStorage normiesStorage;
        INormiesCanvasStorageV2 canvasStorage;
        INormiesZombie zombie;
    }

    struct Deployment {
        address tables0;
        address tables1;
        NormiesPersonaGeneratorV1 generator;
        NormiesPersona persona;
    }

    function run() external returns (Deployment memory d) {
        Config memory cfg = Config({
            owner: vm.envOr("PERSONA_OWNER", ADMIN_SAFE),
            normiesStorage: INormiesStorage(vm.envOr("NORMIES_STORAGE", MAINNET_STORAGE)),
            canvasStorage: INormiesCanvasStorageV2(vm.envOr("CANVAS_STORAGE_V2", MAINNET_CANVAS_STORAGE_V2)),
            zombie: INormiesZombie(vm.envOr("NORMIES_ZOMBIE", MAINNET_ZOMBIE))
        });
        vm.startBroadcast();
        (, address broadcaster,) = vm.readCallers();
        d = deploy(cfg, broadcaster);
        vm.stopBroadcast();

        console.log("tables0  ", d.tables0);
        console.log("tables1  ", d.tables1);
        console.log("generator", address(d.generator));
        console.log("persona  ", address(d.persona));
        console.log("owner    ", d.persona.owner());
    }

    /// @notice The whole deployment. `deployer` is whoever sends the calls: the broadcaster, or a test contract.
    function deploy(Config memory cfg, address deployer) public returns (Deployment memory d) {
        string memory tables = vm.readFile("deploy/persona/tables.json");
        d.tables0 = SSTORE2.write(vm.parseJsonBytes(tables, ".chunk0"));
        d.tables1 = SSTORE2.write(vm.parseJsonBytes(tables, ".chunk1"));
        d.generator = new NormiesPersonaGeneratorV1(
            cfg.normiesStorage,
            cfg.canvasStorage,
            cfg.zombie,
            d.tables0,
            d.tables1,
            vm.parseJsonBytes32(tables, ".hash")
        );
        d.persona = new NormiesPersona(deployer, d.generator);

        (uint256[] memory ids, PersonaOverride[] memory roles) = leadRoles();
        d.persona.setOverrides(ids, roles);
        if (cfg.owner != deployer) d.persona.transferOwnership(cfg.owner);
    }

    /// @notice The lead agents' role blocks from deploy/persona/lead-roles.json, as role-only overrides.
    function leadRoles() public view returns (uint256[] memory ids, PersonaOverride[] memory roles) {
        string memory json = vm.readFile("deploy/persona/lead-roles.json");
        ids = vm.parseJsonUintArray(json, ".tokenIds");
        string[] memory titles = vm.parseJsonStringArray(json, ".titles");
        string[] memory texts = vm.parseJsonStringArray(json, ".texts");
        roles = new PersonaOverride[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            roles[i].fieldMask = PersonaFields.ROLE;
            roles[i].roleTitle = titles[i];
            roles[i].roleText = texts[i];
        }
    }
}
