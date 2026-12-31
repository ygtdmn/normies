// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Vm } from "forge-std/src/Vm.sol";
import { SSTORE2 } from "solady/utils/SSTORE2.sol";
import { LibString } from "solady/utils/LibString.sol";
import { NormiesPersona } from "../../src/persona/NormiesPersona.sol";
import { INormiesPersonaGenerator } from "../../src/persona/INormiesPersonaGenerator.sol";
import { Persona, PersonaInputs, PersonaOverride, PersonaFields } from "../../src/persona/PersonaTypes.sol";
import { PersonaBase } from "./PersonaBase.t.sol";
import { MockGeneratorV2 } from "./PersonaMocks.sol";

contract NormiesPersonaTest is PersonaBase {
    string internal constant NOT_OWNER = "Ownable: caller is not the owner";

    uint256 internal constant TOKEN = 1234;
    PersonaInputs internal baseInputs;

    event GeneratorUpdated(address indexed previousGenerator, address indexed newGenerator);
    event OverrideSet(uint256 indexed tokenId, address pointer, uint8 fieldMask);
    event OverrideCleared(uint256 indexed tokenId);

    function setUp() public override {
        super.setUp();
        baseInputs.traits = _traits(1, 1, 2, 7, 3, 9, 5, 11);
        baseInputs.level = 1;
        _mirror(TOKEN, baseInputs);
    }

    // ── Deployment and the lead-role migration ─────────────────

    function test_deployHandsOwnershipToSafe() public view {
        assertEq(persona.owner(), SAFE);
        assertEq(address(persona.generator()), address(gen));
    }

    function test_deployWritesLeadRoles() public view {
        string[5] memory titles = [
            "Philosophy & Ethics Whisperer",
            "Art & Aesthetics Whisperer",
            "Economics & Stewardship Whisperer",
            "Community & Care Whisperer",
            "Meta & Governance Whisperer"
        ];
        for (uint256 id = 1; id <= 5; ++id) {
            PersonaOverride memory ov = persona.overrideOf(id);
            assertEq(ov.fieldMask, PersonaFields.ROLE);
            assertEq(ov.roleTitle, titles[id - 1]);
            assertTrue(_contains(ov.roleText, "Whisperer of the Hive. Your role:\n- "));
        }
        assertEq(persona.overrideOf(6).fieldMask, 0);
        assertEq(persona.overrideOf(0).fieldMask, 0);
    }

    /// @dev The migration path end to end: with the lead roles written by the deploy script, leads #1 to #5 read from
    ///      chain exactly as the API serves them today.
    function test_leadsMatchApiAfterDeploy() public {
        Fixtures memory f = _load();
        for (uint256 id = 1; id <= 5; ++id) {
            (uint256 tokenId, PersonaInputs memory inputs,, bytes memory expected) =
                _caseNamed(f, string.concat("lead-", vm.toString(id), "-untouched"));
            _mirror(tokenId, inputs);
            assertEq(bytes(persona.personaJSON(tokenId)), expected);
            assertEq(bytes(persona.personaJSON(tokenId, 0)), expected);
        }
    }

    function test_nonLeadMatchesApiWithoutOverride() public {
        (uint256 tokenId, PersonaInputs memory inputs,, bytes memory expected) = _caseNamed(_load(), "spread-7");
        assertFalse(inputs.customized);
        _mirror(tokenId, inputs);
        assertEq(bytes(persona.personaJSON(tokenId)), expected);
    }

    // ── Access control ─────────────────────────────────────────

    function test_onlyOwnerWrites(address caller) public {
        vm.assume(caller != SAFE);
        PersonaOverride memory ov = _tagline("x");
        uint256[] memory ids = new uint256[](1);
        PersonaOverride[] memory ovs = new PersonaOverride[](1);
        ids[0] = TOKEN;
        ovs[0] = ov;

        vm.startPrank(caller);
        vm.expectRevert(bytes(NOT_OWNER));
        persona.setOverride(TOKEN, ov);
        vm.expectRevert(bytes(NOT_OWNER));
        persona.setOverrides(ids, ovs);
        vm.expectRevert(bytes(NOT_OWNER));
        persona.clearOverride(1);
        vm.expectRevert(bytes(NOT_OWNER));
        persona.setGenerator(INormiesPersonaGenerator(address(1)));
        vm.expectRevert(bytes(NOT_OWNER));
        persona.transferOwnership(caller);
        vm.stopPrank();
    }

    function test_holderCannotWrite() public {
        address holder = makeAddr("holder");
        vm.prank(holder);
        vm.expectRevert(bytes(NOT_OWNER));
        persona.setOverride(TOKEN, _tagline("mine"));
    }

    function test_ownershipCanMove() public {
        address next = makeAddr("next safe");
        vm.prank(SAFE);
        persona.transferOwnership(next);
        vm.prank(next);
        persona.setOverride(TOKEN, _tagline("ok"));
        vm.prank(SAFE);
        vm.expectRevert(bytes(NOT_OWNER));
        persona.setOverride(TOKEN, _tagline("no"));
    }

    function test_constructorRejectsZeroAddresses() public {
        vm.expectRevert(NormiesPersona.ZeroAddress.selector);
        new NormiesPersona(address(0), gen);
        vm.expectRevert(NormiesPersona.ZeroAddress.selector);
        new NormiesPersona(SAFE, INormiesPersonaGenerator(address(0)));
    }

    // ── Size limits and validation ─────────────────────────────

    function test_fieldLimits() public {
        _accepts(_tagline(_s(200)));
        _rejects(_tagline(_s(201)), abi.encodeWithSelector(NormiesPersona.FieldTooLong.selector, 1, 201, 200));

        PersonaOverride memory ov;
        ov.fieldMask = PersonaFields.BACKSTORY;
        ov.backstory = _s(2000);
        _accepts(ov);
        ov.backstory = _s(2001);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.FieldTooLong.selector, 2, 2001, 2000));

        ov = _empty();
        ov.fieldMask = PersonaFields.STYLE;
        ov.communicationStyle = _s(1000);
        _accepts(ov);
        ov.communicationStyle = _s(1001);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.FieldTooLong.selector, 8, 1001, 1000));

        ov = _empty();
        ov.fieldMask = PersonaFields.GREETING;
        ov.greeting = _s(500);
        _accepts(ov);
        ov.greeting = _s(501);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.FieldTooLong.selector, 32, 501, 500));

        ov = _empty();
        ov.fieldMask = PersonaFields.ROLE;
        ov.roleTitle = _s(100);
        ov.roleText = _s(6000);
        _accepts(ov);
        ov.roleTitle = _s(101);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.FieldTooLong.selector, 64, 101, 100));
        ov.roleTitle = "t";
        ov.roleText = _s(6001);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.FieldTooLong.selector, 64, 6001, 6000));
    }

    function test_listLimits() public {
        PersonaOverride memory ov;
        ov.fieldMask = PersonaFields.PERSONALITY;
        ov.personalityTraits = _items(12, 300);
        _accepts(ov);
        ov.personalityTraits = _items(13, 1);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.TooManyItems.selector, 4, 13, 12));
        ov.personalityTraits = _items(1, 301);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.FieldTooLong.selector, 4, 301, 300));
        ov.personalityTraits = new string[](0);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.EmptyField.selector, 4));
        ov.personalityTraits = _items(2, 5);
        ov.personalityTraits[1] = "";
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.EmptyField.selector, 4));

        ov = _empty();
        ov.fieldMask = PersonaFields.QUIRKS;
        ov.quirks = _items(12, 300);
        _accepts(ov);
        ov.quirks = _items(13, 1);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.TooManyItems.selector, 16, 13, 12));
    }

    function test_maskRules() public {
        PersonaOverride memory ov;
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.InvalidFieldMask.selector, 0));
        ov.fieldMask = 0x80;
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.InvalidFieldMask.selector, 0x80));

        ov = _tagline("ok");
        ov.greeting = "not in mask";
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.UnusedFieldNotEmpty.selector, 32));
        ov = _tagline("ok");
        ov.quirks = _items(1, 3);
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.UnusedFieldNotEmpty.selector, 16));

        ov = _tagline("");
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.EmptyField.selector, 1));
        ov = _empty();
        ov.fieldMask = PersonaFields.ROLE;
        ov.roleTitle = "only a title";
        _rejects(ov, abi.encodeWithSelector(NormiesPersona.EmptyField.selector, 64));
    }

    function test_tokenIdAndBatchChecks() public {
        vm.startPrank(SAFE);
        vm.expectRevert(abi.encodeWithSelector(NormiesPersona.InvalidTokenId.selector, 10_000));
        persona.setOverride(10_000, _tagline("x"));

        uint256[] memory ids = new uint256[](2);
        PersonaOverride[] memory ovs = new PersonaOverride[](1);
        vm.expectRevert(NormiesPersona.LengthMismatch.selector);
        persona.setOverrides(ids, ovs);

        vm.expectRevert(abi.encodeWithSelector(NormiesPersona.NoOverride.selector, TOKEN));
        persona.clearOverride(TOKEN);
        vm.stopPrank();
    }

    /// @dev Every field at its limit stays under one SSTORE2 pointer, so the field limits are the binding ones.
    function test_largestOverrideFitsOnePointer() public {
        PersonaOverride memory ov = _full(200, 2000, 1000, 500, 100, 6000, 12, 300);
        bytes memory encoded = abi.encode(ov);
        assertLt(encoded.length, persona.MAX_ENCODED());
        vm.prank(SAFE);
        persona.setOverride(TOKEN, ov);
        assertEq(keccak256(abi.encode(persona.overrideOf(TOKEN))), keccak256(encoded));
        Persona memory p = persona.personaOf(TOKEN);
        assertEq(p.quirks.length, 12);
    }

    // ── Override behaviour ─────────────────────────────────────

    function test_taglineOverrideLeavesPromptAlone() public {
        Persona memory base = persona.personaOf(TOKEN);
        _set(_tagline("Fresh tagline"));
        Persona memory p = persona.personaOf(TOKEN);
        assertEq(p.tagline, "Fresh tagline");
        assertEq(p.systemPrompt, base.systemPrompt);
        assertEq(p.greeting, base.greeting);
        assertEq(p.backstory, base.backstory);
    }

    function test_backstoryOverrideRebuildsPrompt() public {
        Persona memory base = persona.personaOf(TOKEN);
        PersonaOverride memory ov;
        ov.fieldMask = PersonaFields.BACKSTORY;
        ov.backstory = "Written by the team.";
        _set(ov);
        Persona memory p = persona.personaOf(TOKEN);
        assertEq(p.backstory, "Written by the team.");
        assertEq(p.systemPrompt, LibString.replace(base.systemPrompt, base.backstory, "Written by the team."));
    }

    function test_listAndStyleOverridesRebuildPrompt() public {
        Persona memory base = persona.personaOf(TOKEN);
        PersonaOverride memory ov;
        ov.fieldMask = PersonaFields.PERSONALITY | PersonaFields.STYLE | PersonaFields.QUIRKS;
        ov.personalityTraits = new string[](2);
        ov.personalityTraits[0] = "one";
        ov.personalityTraits[1] = "two";
        ov.communicationStyle = "plainly";
        ov.quirks = new string[](1);
        ov.quirks[0] = "hums";
        _set(ov);
        Persona memory p = persona.personaOf(TOKEN);
        assertEq(p.personalityTraits.length, 2);
        assertEq(p.communicationStyle, "plainly");
        assertTrue(_contains(p.systemPrompt, "\n\nPERSONALITY:\n- one\n- two\n\nCOMMUNICATION STYLE:\nplainly\n\n"));
        assertTrue(_contains(p.systemPrompt, "QUIRKS (weave these in naturally):\n- hums\n\nON-CHAIN HISTORY:"));
        assertEq(p.greeting, base.greeting);
        assertEq(p.tagline, base.tagline);
    }

    function test_greetingOverrideOnlyChangesGreeting() public {
        Persona memory base = persona.personaOf(TOKEN);
        PersonaOverride memory ov;
        ov.fieldMask = PersonaFields.GREETING;
        ov.greeting = "Hello there.";
        _set(ov);
        Persona memory p = persona.personaOf(TOKEN);
        assertEq(p.greeting, "Hello there.");
        assertEq(p.systemPrompt, base.systemPrompt);
    }

    function test_roleOverrideAppendsAfterConstitution() public {
        Persona memory base = persona.personaOf(TOKEN);
        PersonaOverride memory ov;
        ov.fieldMask = PersonaFields.ROLE;
        ov.roleTitle = "Guide";
        ov.roleText = "Show newcomers around.";
        _set(ov);
        Persona memory p = persona.personaOf(TOKEN);
        assertEq(
            p.systemPrompt,
            string.concat(base.systemPrompt, "\n\nLEAD AGENT ROLE \xe2\x80\x94 Guide:\nShow newcomers around.")
        );
    }

    function test_nameAndTypeAreSealed() public {
        Persona memory base = persona.personaOf(TOKEN);
        _set(_full(10, 10, 10, 10, 10, 10, 3, 10));
        Persona memory p = persona.personaOf(TOKEN);
        assertEq(p.name, base.name);
        assertEq(p.agentType, base.agentType);
        (string memory name, string memory agentType) = persona.identityOf(TOKEN);
        assertEq(name, base.name);
        assertEq(agentType, base.agentType);
        assertTrue(_contains(p.systemPrompt, string.concat("You are ", base.name, ", Normie #1234")));
    }

    function test_overrideTextIsVerbatim() public {
        PersonaOverride memory ov;
        ov.fieldMask = PersonaFields.BACKSTORY;
        ov.backstory = "Keeps {name} and \x01 and \"quotes\" as written.";
        _set(ov);
        Persona memory p = persona.personaOf(TOKEN);
        assertTrue(_contains(p.systemPrompt, "Keeps {name} and \x01 and \"quotes\" as written."));
        assertTrue(_contains(persona.personaJSON(TOKEN), "Keeps {name} and \\u0001 and \\\"quotes\\\" as written."));
    }

    function test_clearRestoresGeneratedPersona() public {
        string memory before = persona.personaJSON(TOKEN, 4);
        _set(_full(10, 10, 10, 10, 10, 10, 3, 10));
        assertTrue(keccak256(bytes(persona.personaJSON(TOKEN, 4))) != keccak256(bytes(before)));
        vm.expectEmit(true, false, false, true, address(persona));
        emit OverrideCleared(TOKEN);
        vm.prank(SAFE);
        persona.clearOverride(TOKEN);
        assertEq(persona.personaJSON(TOKEN, 4), before);
        assertEq(persona.overridePointer(TOKEN), address(0));
    }

    function test_eventsCarryPointerAndOldPointersStayReadable() public {
        vm.recordLogs();
        _set(_tagline("first"));
        address first = _lastOverridePointer();
        _set(_tagline("second"));
        address second = _lastOverridePointer();

        assertTrue(first != second);
        assertEq(persona.overridePointer(TOKEN), second);
        assertEq(abi.decode(SSTORE2.read(first), (PersonaOverride)).tagline, "first");
        assertEq(abi.decode(SSTORE2.read(second), (PersonaOverride)).tagline, "second");
        assertEq(persona.personaOf(TOKEN).tagline, "second");
    }

    function test_batchSetsEveryToken() public {
        uint256[] memory ids = new uint256[](3);
        PersonaOverride[] memory ovs = new PersonaOverride[](3);
        for (uint256 i; i < 3; ++i) {
            ids[i] = 100 + i;
            ovs[i] = _tagline(string.concat("t", vm.toString(i)));
        }
        vm.prank(SAFE);
        persona.setOverrides(ids, ovs);
        for (uint256 i; i < 3; ++i) {
            assertEq(persona.overrideOf(100 + i).tagline, string.concat("t", vm.toString(i)));
        }
    }

    // ── Generator swap ─────────────────────────────────────────

    function test_setGeneratorMovesReadsAndKeepsOverrides() public {
        _set(_tagline("kept"));
        MockGeneratorV2 v2 = new MockGeneratorV2();
        vm.expectEmit(true, true, false, true, address(persona));
        emit GeneratorUpdated(address(gen), address(v2));
        vm.prank(SAFE);
        persona.setGenerator(INormiesPersonaGenerator(address(v2)));

        assertEq(persona.personaJSON(TOKEN, 3), "v2:1234:3:1");
        assertEq(persona.personaJSON(TOKEN), "v2:1234:max:1");
        assertEq(persona.personaOf(TOKEN).name, "V2");
        assertEq(persona.overrideOf(TOKEN).tagline, "kept");

        vm.prank(SAFE);
        vm.expectRevert(NormiesPersona.ZeroAddress.selector);
        persona.setGenerator(INormiesPersonaGenerator(address(0)));
    }

    // ── helpers ───────────────────────────────────────────────

    function _set(PersonaOverride memory ov) internal {
        vm.prank(SAFE);
        persona.setOverride(TOKEN, ov);
    }

    function _accepts(PersonaOverride memory ov) internal {
        _set(ov);
        assertEq(persona.overrideOf(TOKEN).fieldMask, ov.fieldMask);
    }

    function _rejects(PersonaOverride memory ov, bytes memory err) internal {
        vm.prank(SAFE);
        vm.expectRevert(err);
        persona.setOverride(TOKEN, ov);
    }

    function _tagline(string memory s) internal pure returns (PersonaOverride memory ov) {
        ov.fieldMask = PersonaFields.TAGLINE;
        ov.tagline = s;
    }

    function _full(
        uint256 tagline,
        uint256 backstory,
        uint256 style,
        uint256 greeting,
        uint256 roleTitle,
        uint256 roleText,
        uint256 items,
        uint256 itemLen
    ) internal pure returns (PersonaOverride memory ov) {
        ov.fieldMask = PersonaFields.ALL;
        ov.tagline = _s(tagline);
        ov.backstory = _s(backstory);
        ov.communicationStyle = _s(style);
        ov.greeting = _s(greeting);
        ov.roleTitle = _s(roleTitle);
        ov.roleText = _s(roleText);
        ov.personalityTraits = _items(items, itemLen);
        ov.quirks = _items(items, itemLen);
    }

    function _s(uint256 len) internal pure returns (string memory) {
        bytes memory b = new bytes(len);
        for (uint256 i; i < len; ++i) {
            b[i] = bytes1(uint8(97 + (i % 26)));
        }
        return string(b);
    }

    function _items(uint256 count, uint256 len) internal pure returns (string[] memory out) {
        out = new string[](count);
        for (uint256 i; i < count; ++i) {
            out[i] = _s(len);
        }
    }

    function _lastOverridePointer() internal returns (address pointer) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("OverrideSet(uint256,address,uint8)");
        for (uint256 i = logs.length; i > 0; --i) {
            if (logs[i - 1].topics[0] == sig) {
                (pointer,) = abi.decode(logs[i - 1].data, (address, uint8));
                return pointer;
            }
        }
        revert("no OverrideSet");
    }
}
