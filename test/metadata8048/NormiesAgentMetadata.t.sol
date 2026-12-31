// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { NormiesAgentMetadata } from "../../src/NormiesAgentMetadata.sol";
import { IERC8048Metadata } from "../../src/interfaces/IERC8048Metadata.sol";
import { INormiesPersonaIdentity } from "../../src/interfaces/INormiesPersonaIdentity.sol";
import { LibString } from "solady/utils/LibString.sol";

contract MockPersonaIdentity is INormiesPersonaIdentity {
    bool public broken;

    function setBroken(bool b) external {
        broken = b;
    }

    function identityOf(uint256 tokenId) external view returns (string memory, string memory) {
        require(!broken, "broken");
        require(tokenId <= 9999, "InvalidTokenId");
        return (tokenId == 7 ? 'Zo"ri' : "Oblor", tokenId % 2 == 0 ? "Cat" : "Human");
    }
}

contract NormiesAgentMetadataTest is Test {
    address constant NORMIES = 0x9Eb6E2025B64f340691e424b7fe7022fFDE12438;
    string constant API = "https://api.normies.art";

    MockPersonaIdentity persona;
    NormiesAgentMetadata metadata;
    NormiesAgentMetadata unnamed;

    event MetadataSet(uint256 indexed tokenId, string indexed indexedKey, string key, bytes value);

    function setUp() public {
        persona = new MockPersonaIdentity();
        metadata = new NormiesAgentMetadata(NORMIES, persona, API);
        unnamed = new NormiesAgentMetadata(NORMIES, INormiesPersonaIdentity(address(0)), API);
    }

    // ── ERC-165 / interface ──────────────────────────────────────────

    function test_supportsErc8048AndErc165() public view {
        assertEq(type(IERC8048Metadata).interfaceId, bytes4(0xdf670be1));
        assertTrue(metadata.supportsInterface(0xdf670be1));
        assertTrue(metadata.supportsInterface(0x01ffc9a7));
        assertFalse(metadata.supportsInterface(0xffffffff));
        // No metadata authority extension: there is nothing to write.
        assertFalse(metadata.supportsInterface(0x04f90b41));
    }

    function test_keysListsTheProfileKeys() public view {
        string[] memory keys = metadata.keys();
        assertEq(keys.length, 3);
        assertEq(keys[0], "context");
        assertEq(keys[1], "endpoint[web]");
        assertEq(keys[2], "endpoint[a2a]");
    }

    // ── endpoints ────────────────────────────────────────────────────

    function test_endpointsAreRoutesThatAnswerForEveryNormie() public view {
        assertEq(string(metadata.metadata(0, "endpoint[web]")), "https://api.normies.art/agents/persona-preview/0");
        assertEq(string(metadata.metadata(42, "endpoint[a2a]")), "https://api.normies.art/agents/agent-card/42");
        assertEq(
            string(metadata.metadata(9999, "endpoint[web]")), "https://api.normies.art/agents/persona-preview/9999"
        );
    }

    function test_unknownAndMiscasedKeysAreUnset() public view {
        assertEq(metadata.metadata(1, "endpoint[WEB]").length, 0);
        assertEq(metadata.metadata(1, "Context").length, 0);
        assertEq(metadata.metadata(1, "endpoint[mcp]").length, 0);
        assertEq(metadata.metadata(1, "address[0x00010000010100]").length, 0);
        assertEq(metadata.metadata(1, "").length, 0);
    }

    function test_idsPastTheCollectionHaveNoRecords() public view {
        assertEq(metadata.metadata(10_000, "context").length, 0);
        assertEq(metadata.metadata(type(uint256).max, "endpoint[web]").length, 0);
    }

    // ── context ──────────────────────────────────────────────────────

    function test_contextNamesTheAgentAndPointsAtThePersona() public view {
        string memory p = LibString.toHexStringChecksummed(address(persona));
        string memory expected = string.concat(
            "# Oblor\n\nNormie #51, a Human agent. Its persona is generated onchain from its traits and canvas: ",
            "call personaJSON(51) on ",
            p,
            ".\n\n```json\n{\"tokenId\":51,\"name\":\"Oblor\",\"type\":\"Human\",\"token\":\"",
            "0x9Eb6E2025B64f340691e424b7fe7022fFDE12438\",\"persona\":\"",
            p,
            "\"}\n```\n"
        );
        assertEq(string(metadata.metadata(51, "context")), expected);
    }

    function test_contextJsonBlockParses() public view {
        string memory json = _jsonBlock(string(metadata.metadata(7, "context")));
        assertEq(vm.parseJsonUint(json, ".tokenId"), 7);
        assertEq(vm.parseJsonString(json, ".name"), 'Zo"ri');
        assertEq(vm.parseJsonString(json, ".type"), "Human");
        assertEq(vm.parseJsonAddress(json, ".token"), NORMIES);
        assertEq(vm.parseJsonAddress(json, ".persona"), address(persona));
    }

    function test_contextWithoutPersonaNamesNoPersona() public view {
        string memory expected = string.concat(
            "# Normie #3\n\nA Normie agent.\n\n```json\n{\"tokenId\":3,\"token\":\"",
            "0x9Eb6E2025B64f340691e424b7fe7022fFDE12438\"}\n```\n"
        );
        assertEq(string(unnamed.metadata(3, "context")), expected);
        assertEq(vm.parseJsonUint(_jsonBlock(expected), ".tokenId"), 3);
    }

    function test_contextFallsBackWhenPersonaReverts() public {
        persona.setBroken(true);
        assertEq(metadata.metadata(3, "context"), unnamed.metadata(3, "context"));
    }

    // ── refresh ──────────────────────────────────────────────────────

    function test_refreshEmitsEveryKeyWithItsValue() public {
        uint256[] memory ids = new uint256[](2);
        ids[0] = 0;
        ids[1] = 9999;
        for (uint256 i; i < ids.length; ++i) {
            vm.expectEmit(address(metadata));
            emit MetadataSet(ids[i], "context", "context", metadata.metadata(ids[i], "context"));
            vm.expectEmit(address(metadata));
            emit MetadataSet(ids[i], "endpoint[web]", "endpoint[web]", metadata.metadata(ids[i], "endpoint[web]"));
            vm.expectEmit(address(metadata));
            emit MetadataSet(ids[i], "endpoint[a2a]", "endpoint[a2a]", metadata.metadata(ids[i], "endpoint[a2a]"));
        }
        vm.prank(makeAddr("anyone"));
        metadata.refresh(ids);
    }

    function test_refreshRefusesIdsPastTheCollection() public {
        uint256[] memory ids = new uint256[](1);
        ids[0] = 10_000;
        vm.expectRevert(abi.encodeWithSelector(NormiesAgentMetadata.InvalidTokenId.selector, 10_000));
        metadata.refresh(ids);
    }

    // ── constructor ──────────────────────────────────────────────────

    function test_constructorChecks() public {
        vm.expectRevert(NormiesAgentMetadata.ZeroAddress.selector);
        new NormiesAgentMetadata(address(0), persona, API);
        vm.expectRevert(NormiesAgentMetadata.InvalidApiBase.selector);
        new NormiesAgentMetadata(NORMIES, persona, "");
        vm.expectRevert(NormiesAgentMetadata.InvalidApiBase.selector);
        new NormiesAgentMetadata(NORMIES, persona, "https://api.normies.art/");
    }

    function test_constructorRefusesAPersonaThatNamesNobody() public {
        address noCode = makeAddr("not deployed");
        vm.expectRevert(abi.encodeWithSelector(NormiesAgentMetadata.InvalidPersona.selector, noCode));
        new NormiesAgentMetadata(NORMIES, INormiesPersonaIdentity(noCode), API);

        // A contract, but another one.
        vm.expectRevert(abi.encodeWithSelector(NormiesAgentMetadata.InvalidPersona.selector, address(metadata)));
        new NormiesAgentMetadata(NORMIES, INormiesPersonaIdentity(address(metadata)), API);

        vm.mockCall(address(persona), abi.encodeCall(persona.identityOf, (0)), abi.encode("", "Cat"));
        vm.expectRevert(abi.encodeWithSelector(NormiesAgentMetadata.InvalidPersona.selector, address(persona)));
        new NormiesAgentMetadata(NORMIES, persona, API);
    }

    function testFuzz_valuesAreStableAndBounded(uint256 tokenId, string calldata key) public view {
        bytes memory value = metadata.metadata(tokenId, key);
        assertEq(value, metadata.metadata(tokenId, key));
        if (tokenId > 9999) assertEq(value.length, 0);
    }

    function _jsonBlock(string memory context) internal pure returns (string memory) {
        uint256 start = LibString.indexOf(context, "```json\n") + 8;
        uint256 end = LibString.indexOf(context, "\n```", start);
        return LibString.slice(context, start, end);
    }
}
