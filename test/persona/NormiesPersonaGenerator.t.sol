// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { SSTORE2 } from "solady/utils/SSTORE2.sol";
import { INormiesStorage } from "../../src/interfaces/INormiesStorage.sol";
import { INormiesCanvasStorageV2 } from "../../src/interfaces/INormiesCanvasStorageV2.sol";
import { INormiesZombie } from "../../src/interfaces/INormiesZombie.sol";
import { NormiesTraits } from "../../src/NormiesTraits.sol";
import { NormiesBitmap } from "../../src/NormiesBitmap.sol";
import { NormiesPersonaGeneratorV1 } from "../../src/persona/NormiesPersonaGeneratorV1.sol";
import { Persona, PersonaInputs, PersonaOverride } from "../../src/persona/PersonaTypes.sol";
import { PersonaBase } from "./PersonaBase.t.sol";

contract NormiesPersonaGeneratorTest is PersonaBase {
    // ── Byte-for-byte against the TypeScript generator ─────────

    function test_fixturesMatchTypeScriptByteForByte() public view {
        Fixtures memory f = _load();
        assertEq(f.labels.length, 40);
        for (uint256 i; i < f.labels.length; ++i) {
            (uint256 tokenId, PersonaInputs memory inputs, PersonaOverride memory ov, bytes memory expected) =
                _case(f, i);
            assertEq(bytes(gen.generateJSON(tokenId, inputs, ov)), expected, f.labels[i]);
        }
    }

    function test_structMatchesJson() public view {
        (uint256 tokenId, PersonaInputs memory inputs, PersonaOverride memory ov, bytes memory expected) =
            _caseNamed(_load(), "lead-2-late");
        Persona memory p = gen.generate(tokenId, inputs, ov);
        assertTrue(_contains(string(expected), string.concat('"name":"', p.name, '"')));
        assertTrue(_contains(p.systemPrompt, unicode"LEAD AGENT ROLE — Art & Aesthetics Whisperer:"));
        assertEq(p.personalityTraits.length, 9);
        assertEq(p.quirks.length, 7);
    }

    function test_tablesHashMatchesBuild() public view {
        assertEq(gen.tablesHash(), vm.parseJsonBytes32(vm.readFile(FIXTURES), ".tablesHash"));
        string memory tables = vm.readFile("deploy/persona/tables.json");
        assertEq(gen.tablesHash(), vm.parseJsonBytes32(tables, ".hash"));
        assertEq(
            SSTORE2.read(gen.tables0()).length + SSTORE2.read(gen.tables1()).length, vm.parseJsonUint(tables, ".bytes")
        );
    }

    // ── Trait names agree with NormiesTraits ───────────────────

    function test_traitNamesMatchNormiesTraits() public {
        for (uint8 t; t < 4; ++t) {
            store.setToken(100 + t, _traits(t, 0, 0, 0, 0, 0, 0, 0), new bytes(200));
            (, string memory agentType) = gen.identityOf(100 + t);
            assertEq(agentType, NormiesTraits.typeName(t));
        }
        PersonaInputs memory inputs;
        inputs.level = 1;
        for (uint8 i; i < 21; ++i) {
            inputs.traits = _traits(0, i % 3, i % 3, i, i % 17, i % 14, i % 7, i % 15);
            string memory prompt = gen.generate(7, inputs, _empty()).systemPrompt;
            assertTrue(_contains(prompt, string.concat("- Gender: ", NormiesTraits.genderName(i % 3), "\n")));
            assertTrue(_contains(prompt, string.concat("- Age: ", NormiesTraits.ageName(i % 3), "\n")));
            assertTrue(_contains(prompt, string.concat("- Hair: ", NormiesTraits.hairStyleName(i), "\n")));
            assertTrue(_contains(prompt, string.concat("- Face: ", NormiesTraits.facialFeatureName(i % 17), "\n")));
            assertTrue(_contains(prompt, string.concat("- Eyes: ", NormiesTraits.eyesName(i % 14), "\n")));
            assertTrue(_contains(prompt, string.concat("- Expression: ", NormiesTraits.expressionName(i % 7), "\n")));
            assertTrue(_contains(prompt, string.concat("- Accessory: ", NormiesTraits.accessoryName(i % 15), "\n")));
        }
    }

    // ── Bounds ─────────────────────────────────────────────────

    function test_revertsOnTokenIdPastSupply() public {
        PersonaInputs memory inputs;
        vm.expectRevert(abi.encodeWithSelector(NormiesPersonaGeneratorV1.InvalidTokenId.selector, 10_000));
        gen.generate(10_000, inputs, _empty());
        vm.expectRevert(abi.encodeWithSelector(NormiesPersonaGeneratorV1.InvalidTokenId.selector, 10_000));
        gen.inputsOf(10_000, 0);
    }

    function test_revertsOnBadTraitIndex() public {
        PersonaInputs memory inputs;
        inputs.traits = _traits(0, 0, 0, 21, 0, 0, 0, 0); // hair has 21 values: 0..20
        vm.expectRevert(abi.encodeWithSelector(NormiesPersonaGeneratorV1.TableIndexOutOfRange.selector, 19, 21));
        gen.generate(1, inputs, _empty());
        inputs.traits = _traits(4, 0, 0, 0, 0, 0, 0, 0); // type has 4 values
        vm.expectRevert();
        gen.generate(1, inputs, _empty());
    }

    function test_revertsWhenTokenDataNotSet() public {
        vm.expectRevert(abi.encodeWithSelector(NormiesPersonaGeneratorV1.TokenDataNotSet.selector, 42));
        gen.inputsOf(42, 0);
        vm.expectRevert(abi.encodeWithSelector(NormiesPersonaGeneratorV1.TokenDataNotSet.selector, 42));
        gen.identityOf(42);
    }

    function test_constructorChecksTablesAndAddresses() public {
        address t0 = gen.tables0();
        address t1 = gen.tables1();
        bytes32 h = gen.tablesHash();
        INormiesStorage s = INormiesStorage(address(store));
        INormiesCanvasStorageV2 c = INormiesCanvasStorageV2(address(canvas));
        INormiesZombie z = INormiesZombie(address(0));

        vm.expectRevert(
            abi.encodeWithSelector(NormiesPersonaGeneratorV1.TablesHashMismatch.selector, bytes32(uint256(1)), h)
        );
        new NormiesPersonaGeneratorV1(s, c, z, t0, t1, bytes32(uint256(1)));

        // Chunks swapped: a different blob, so a different hash.
        vm.expectRevert();
        new NormiesPersonaGeneratorV1(s, c, z, t1, t0, h);

        vm.expectRevert(NormiesPersonaGeneratorV1.ZeroAddress.selector);
        new NormiesPersonaGeneratorV1(INormiesStorage(address(0)), c, z, t0, t1, h);
        vm.expectRevert(NormiesPersonaGeneratorV1.ZeroAddress.selector);
        new NormiesPersonaGeneratorV1(s, INormiesCanvasStorageV2(address(0)), z, t0, t1, h);
        vm.expectRevert(NormiesPersonaGeneratorV1.ZeroAddress.selector);
        new NormiesPersonaGeneratorV1(s, c, z, address(0), t1, h);

        // Zombie may be zero.
        NormiesPersonaGeneratorV1 noZombie = new NormiesPersonaGeneratorV1(s, c, z, t0, t1, h);
        assertEq(address(noZombie.zombie()), address(0));
    }

    // ── On-chain inputs ────────────────────────────────────────

    function test_inputsOfUntouchedToken() public {
        bytes8 t = _traits(1, 2, 1, 5, 6, 7, 3, 9);
        store.setToken(10, t, new bytes(200));
        canvas.setCanvas(10, false, 37, 40, "");
        PersonaInputs memory inputs = gen.inputsOf(10, FALLBACK);
        assertEq(inputs.traits, t);
        assertFalse(inputs.customized);
        assertEq(inputs.actionPoints, 37);
        assertEq(inputs.level, 4);
        assertEq(inputs.transformationCount, 0);
        assertFalse(inputs.hasDiff);
        assertEq(gen.inputsOf(10, 7).transformationCount, 7);
    }

    function test_inputsOfCustomizedTokenCountsDiff() public {
        bytes memory base = new bytes(200);
        bytes memory overlay = new bytes(200);
        base[0] = 0xF0; // pixels 0..3 on
        overlay[0] = 0xCC; // pixels 0,1 (on in base: removed) and 4,5 (off in base: added)
        overlay[199] = 0x01; // last pixel added
        store.setToken(11, _traits(0, 0, 0, 0, 0, 0, 0, 0), base);
        canvas.setCanvas(11, true, 125, 40, overlay);
        PersonaInputs memory inputs = gen.inputsOf(11, FALLBACK);
        assertTrue(inputs.customized);
        assertEq(inputs.level, 13);
        assertEq(inputs.transformationCount, 1);
        assertTrue(inputs.hasDiff);
        assertEq(inputs.added, 3);
        assertEq(inputs.removed, 2);

        Persona memory p = gen.generate(11, inputs, _empty());
        assertTrue(_contains(p.systemPrompt, "\n- Pixels added: 3, removed: 2, net: 1\n"));
    }

    function test_diffUsesZombieBase() public {
        bytes memory original = new bytes(200);
        bytes memory zombieArt = new bytes(200);
        bytes memory overlay = new bytes(200);
        zombieArt[10] = 0xFF;
        overlay[10] = 0x0F; // on in the zombie base: 4 removed
        store.setToken(12, _traits(0, 0, 0, 0, 0, 0, 0, 0), original);
        zombie.setZombie(12, zombieArt);
        canvas.setCanvas(12, true, 10, 40, overlay);
        PersonaInputs memory inputs = gen.inputsOf(12, 3);
        assertEq(inputs.added, 0);
        assertEq(inputs.removed, 4);
    }

    function test_diffOnEnlargedCanvas() public {
        // 50x50 grid: the 40x40 base is embedded at offset 5. Pixel (0,0) of the base is (5,5) on the grid.
        bytes memory base = new bytes(200);
        base[0] = 0x80;
        uint256 grid = 50;
        bytes memory overlay = new bytes(NormiesBitmap.bytesForGrid(grid));
        uint256 onBase = 5 * grid + 5;
        overlay[onBase >> 3] = bytes1(uint8(0x80 >> (onBase & 7))); // removed
        overlay[0] = 0x80; // corner, outside the base: added
        overlay[overlay.length - 1] = 0xFF; // padding bits of a 50x50 grid (2500 % 8 = 4) must not count
        store.setToken(13, _traits(0, 0, 0, 0, 0, 0, 0, 0), base);
        canvas.setCanvas(13, true, 10, grid, overlay);
        PersonaInputs memory inputs = gen.inputsOf(13, 1);
        assertTrue(inputs.hasDiff);
        assertEq(inputs.removed, 1);
        assertEq(inputs.added, 1 + 4); // corner + the 4 real pixels of the last byte
    }

    function test_diffEmbedsAForty40OverlayOnEnlargedCanvas() public {
        bytes memory base = new bytes(200);
        bytes memory overlay = new bytes(200);
        overlay[0] = 0x80; // pixel (0,0) of the old 40x40 layer, off in the base
        store.setToken(14, _traits(0, 0, 0, 0, 0, 0, 0, 0), base);
        canvas.setCanvas(14, true, 10, 60, overlay);
        PersonaInputs memory inputs = gen.inputsOf(14, 1);
        assertTrue(inputs.hasDiff);
        assertEq(inputs.added, 1);
        assertEq(inputs.removed, 0);
    }

    function test_everyPixelIsAddedOnABlankCanvas() public {
        bytes memory art = new bytes(200);
        bytes memory overlay = new bytes(200);
        art[0] = 0xFF;
        overlay[0] = 0xF0; // on in the old art too, which a blank canvas no longer has
        store.setToken(16, _traits(0, 0, 0, 0, 0, 0, 0, 0), art);
        zombie.setZombie(17, art);
        store.setToken(17, _traits(0, 0, 0, 0, 0, 0, 0, 0), art);
        for (uint256 id = 16; id <= 17; ++id) {
            canvas.setCanvas(id, true, 10, 50, overlay);
            assertEq(gen.inputsOf(id, 1).removed, 4);
            canvas.setBaseCleared(id, true);
            PersonaInputs memory inputs = gen.inputsOf(id, 1);
            assertTrue(inputs.hasDiff);
            assertEq(inputs.added, 4);
            assertEq(inputs.removed, 0);
        }
    }

    function test_noDiffWhenOverlayIsLargerThanGrid() public {
        store.setToken(15, _traits(0, 0, 0, 0, 0, 0, 0, 0), new bytes(200));
        canvas.setCanvas(15, true, 10, 40, new bytes(313));
        PersonaInputs memory inputs = gen.inputsOf(15, 1);
        assertTrue(inputs.customized);
        assertFalse(inputs.hasDiff);
        Persona memory p = gen.generate(15, inputs, _empty());
        assertFalse(_contains(p.systemPrompt, "Pixels added"));
        assertTrue(_contains(p.systemPrompt, "- Transformations: 1\n"));
    }

    function test_personaOfReadsChain() public {
        (uint256 tokenId, PersonaInputs memory inputs, PersonaOverride memory ov, bytes memory expected) =
            _caseNamed(_load(), "spread-0");
        assertFalse(inputs.customized);
        _mirror(tokenId, inputs);
        assertEq(bytes(gen.personaJSON(tokenId, FALLBACK, ov)), expected);
        assertEq(abi.encode(gen.personaOf(tokenId, FALLBACK, ov)), abi.encode(gen.generate(tokenId, inputs, ov)));
    }

    function test_identityOfMatchesFullPersona() public {
        bytes8 t = _traits(2, 1, 1, 3, 4, 5, 6, 7);
        store.setToken(777, t, new bytes(200));
        (string memory name, string memory agentType) = gen.identityOf(777);
        PersonaInputs memory inputs;
        inputs.traits = t;
        inputs.level = 1;
        Persona memory p = gen.generate(777, inputs, _empty());
        assertEq(name, p.name);
        assertEq(agentType, "Alien");
        assertEq(agentType, p.agentType);
    }

    // ── Gas and robustness ─────────────────────────────────────

    function test_readGasStaysUnderCeiling() public {
        (uint256 tokenId, PersonaInputs memory inputs, PersonaOverride memory ov,) = _caseNamed(_load(), "lead-2-late");
        uint256 before = gasleft();
        gen.generateJSON(tokenId, inputs, ov);
        uint256 used = before - gasleft();
        emit log_named_uint("generateJSON gas, lead late case", used);
        assertLt(used, 10_000_000);
    }

    function testFuzz_generateNeverReverts(
        uint256 tokenId,
        uint8[8] memory raw,
        bool customized,
        uint256 ap,
        uint256 count,
        bool hasDiff,
        uint256 added,
        uint256 removed
    ) public view {
        tokenId = bound(tokenId, 0, 9999);
        uint8[8] memory sizes = [4, 3, 3, 21, 17, 14, 7, 15];
        bytes memory t = new bytes(8);
        for (uint256 i; i < 8; ++i) {
            t[i] = bytes1(raw[i] % sizes[i]);
        }
        PersonaInputs memory inputs;
        inputs.traits = bytes8(t);
        inputs.customized = customized;
        inputs.actionPoints = bound(ap, 0, 1_000_000);
        inputs.level = inputs.actionPoints / 10 + 1;
        inputs.transformationCount = bound(count, 0, 10_000);
        inputs.hasDiff = hasDiff;
        inputs.added = bound(added, 0, 6400);
        inputs.removed = bound(removed, 0, 6400);
        Persona memory p = gen.generate(tokenId, inputs, _empty());
        assertGt(bytes(p.systemPrompt).length, 3000);
        assertGt(bytes(p.name).length, 2);
    }
}
