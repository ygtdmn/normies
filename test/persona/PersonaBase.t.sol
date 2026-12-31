// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { LibString } from "solady/utils/LibString.sol";
import { INormiesStorage } from "../../src/interfaces/INormiesStorage.sol";
import { INormiesCanvasStorageV2 } from "../../src/interfaces/INormiesCanvasStorageV2.sol";
import { INormiesZombie } from "../../src/interfaces/INormiesZombie.sol";
import { NormiesPersonaGeneratorV1 } from "../../src/persona/NormiesPersonaGeneratorV1.sol";
import { NormiesPersona } from "../../src/persona/NormiesPersona.sol";
import { PersonaInputs, PersonaOverride } from "../../src/persona/PersonaTypes.sol";
import { MockZombie } from "../mocks/MockZombie.sol";
import { DeployPersona } from "../../script/DeployPersona.s.sol";
import { MockPersonaStorage, MockPersonaCanvasStorage } from "./PersonaMocks.sol";

/// @dev Deploys the persona stack with the real deploy script over mock Normies sources, and loads the fixtures.
abstract contract PersonaBase is Test {
    address internal constant SAFE = 0xAF8e9BDcF6463EA1f50f8f70ECF13d85a092a1Aa;
    uint256 internal constant FALLBACK = type(uint256).max;

    MockPersonaStorage internal store;
    MockPersonaCanvasStorage internal canvas;
    MockZombie internal zombie;
    DeployPersona internal script;
    DeployPersona.Deployment internal d;
    NormiesPersonaGeneratorV1 internal gen;
    NormiesPersona internal persona;

    string internal constant FIXTURES = "test/fixtures/persona/cases.json";

    struct Fixtures {
        string[] labels;
        uint256[] tokenIds;
        bytes[] inputs;
        bytes[] overrides;
        bytes[] expected;
    }

    function setUp() public virtual {
        store = new MockPersonaStorage();
        canvas = new MockPersonaCanvasStorage();
        zombie = new MockZombie();
        script = new DeployPersona();
        d = script.deploy(
            DeployPersona.Config({
                owner: SAFE,
                normiesStorage: INormiesStorage(address(store)),
                canvasStorage: INormiesCanvasStorageV2(address(canvas)),
                zombie: INormiesZombie(address(zombie))
            }),
            address(script)
        );
        gen = d.generator;
        persona = d.persona;
    }

    // ── fixtures ──────────────────────────────────────────────

    /// @dev Parses the fixture file once into memory (keep it out of storage: it is about 300 KB).
    function _load() internal view returns (Fixtures memory f) {
        string memory json = vm.readFile(FIXTURES);
        f.labels = vm.parseJsonStringArray(json, ".labels");
        f.tokenIds = vm.parseJsonUintArray(json, ".tokenIds");
        f.inputs = vm.parseJsonBytesArray(json, ".inputs");
        f.overrides = vm.parseJsonBytesArray(json, ".overrides");
        f.expected = vm.parseJsonBytesArray(json, ".expected");
    }

    function _case(
        Fixtures memory f,
        uint256 i
    )
        internal
        pure
        returns (uint256 tokenId, PersonaInputs memory inputs, PersonaOverride memory ov, bytes memory expected)
    {
        tokenId = f.tokenIds[i];
        inputs = abi.decode(f.inputs[i], (PersonaInputs));
        ov = abi.decode(f.overrides[i], (PersonaOverride));
        expected = f.expected[i];
    }

    /// @dev Finds a fixture case by label.
    function _caseNamed(
        Fixtures memory f,
        string memory name
    )
        internal
        pure
        returns (uint256 tokenId, PersonaInputs memory inputs, PersonaOverride memory ov, bytes memory expected)
    {
        for (uint256 i; i < f.labels.length; ++i) {
            if (keccak256(bytes(f.labels[i])) == keccak256(bytes(name))) return _case(f, i);
        }
        revert(string.concat("no fixture ", name));
    }

    // ── helpers ───────────────────────────────────────────────

    function _empty() internal pure returns (PersonaOverride memory ov) { }

    /// @dev Puts a token on the mock sources so it matches fixture inputs (40x40, overlay chosen for the diff).
    function _mirror(uint256 tokenId, PersonaInputs memory inputs) internal {
        store.setToken(tokenId, inputs.traits, new bytes(200));
        canvas.setCanvas(tokenId, inputs.customized, inputs.actionPoints, 40, new bytes(200));
    }

    function _contains(string memory haystack, string memory needle) internal pure returns (bool) {
        return LibString.indexOf(haystack, needle) != LibString.NOT_FOUND;
    }

    function _traits(
        uint8 t,
        uint8 g,
        uint8 a,
        uint8 h,
        uint8 f,
        uint8 e,
        uint8 x,
        uint8 acc
    ) internal pure returns (bytes8) {
        return bytes8(abi.encodePacked(t, g, a, h, f, e, x, acc));
    }
}
