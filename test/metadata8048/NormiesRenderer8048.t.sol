// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { NormiesRenderer8048 } from "../../src/NormiesRenderer8048.sol";
import { INormiesRenderer } from "../../src/interfaces/INormiesRenderer.sol";
import { LibString } from "solady/utils/LibString.sol";
import { Base64 } from "solady/utils/Base64.sol";

/// @dev Returns whatever tokenURI it was given; exposes the V6 source getters like the art renderers.
contract MockArtRenderer is INormiesRenderer {
    string public uri;
    address public storageContract = address(0x1001);
    address public transformStorageContract = address(0x1002);
    address public zombieContract = address(0x1003);
    address public legendaryCanvasContract = address(0x1004);

    function setJson(string memory json) external {
        uri = string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }

    function setUri(string memory u) external {
        uri = u;
    }

    function tokenURI(uint256) external view returns (string memory) {
        return uri;
    }
}

contract NormiesRenderer8048Test is Test {
    address constant METADATA = 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045;
    string constant PREFIX = "data:application/json;base64,";

    MockArtRenderer art;
    NormiesRenderer8048 wrapper;

    function setUp() public {
        art = new MockArtRenderer();
        wrapper = new NormiesRenderer8048(art, METADATA);
    }

    // ── the fast path (V6 / V7 shape) ────────────────────────────────

    function test_addsMetadataContractAndKeepsEverythingElse() public {
        string memory json = '{"name":"Normie #1","attributes":[{"trait_type":"Type","value":"Human"}],"image":"x"}';
        art.setJson(json);
        string memory out = _decode(wrapper.tokenURI(1));

        assertEq(
            out, string.concat('{ "metadata_contract":"', LibString.toHexStringChecksummed(METADATA), '",', _tail(json))
        );
        assertEq(vm.parseJsonAddress(out, ".metadata_contract"), METADATA);
        assertEq(vm.parseJsonString(out, ".name"), "Normie #1");
        assertEq(vm.parseJsonString(out, ".image"), "x");
    }

    function test_onlyTheFirstBase64GroupChanges() public {
        art.setJson('{"name":"Normie #1","image":"data:image/svg+xml;base64,AAAA"}');
        string memory inner = art.uri();
        string memory out = wrapper.tokenURI(1);
        // Prefix (29) + first group (4) are replaced by prefix + 92 chars; the rest is the same string.
        assertEq(LibString.slice(out, 29 + 92), LibString.slice(inner, 29 + 4));
    }

    /// @dev Every length lines up: base64 groups of the untouched tail stay valid whatever the json length.
    function testFuzz_anyLengthStaysValidJson(uint8 fill, uint8 extra) public {
        string memory name = string(new bytes(fill));
        bytes memory nb = bytes(name);
        for (uint256 i; i < nb.length; ++i) {
            nb[i] = bytes1(uint8(97 + (i % 26)));
        }
        string memory json = string.concat('{"name":"', name, '","n":', LibString.toString(extra), "}");
        art.setJson(json);
        string memory out = _decode(wrapper.tokenURI(1));
        assertEq(
            out, string.concat('{ "metadata_contract":"', LibString.toHexStringChecksummed(METADATA), '",', _tail(json))
        );
        assertEq(vm.parseJsonString(out, ".name"), name);
        assertEq(vm.parseJsonUint(out, ".n"), extra);
    }

    // ── other shapes ─────────────────────────────────────────────────

    function test_otherJsonObjectsTakeTheSlowPath() public {
        art.setJson(' \n{ "name": "spaced" }');
        string memory out = _decode(wrapper.tokenURI(1));
        assertEq(vm.parseJsonAddress(out, ".metadata_contract"), METADATA);
        assertEq(vm.parseJsonString(out, ".name"), "spaced");

        art.setJson("{}");
        out = _decode(wrapper.tokenURI(1));
        assertEq(out, string.concat('{"metadata_contract":"', LibString.toHexStringChecksummed(METADATA), '"}'));
    }

    function test_nonJsonUrisPassThrough() public {
        art.setUri("ipfs://bafy/1.json");
        assertEq(wrapper.tokenURI(1), "ipfs://bafy/1.json");
        art.setUri('data:application/json;utf8,{"name":"x"}');
        assertEq(wrapper.tokenURI(1), 'data:application/json;utf8,{"name":"x"}');
        art.setUri("data:application/json;base64,");
        assertEq(wrapper.tokenURI(1), "data:application/json;base64,");
        art.setJson("[1,2,3]");
        assertEq(wrapper.tokenURI(1), art.uri());
    }

    // ── wiring ───────────────────────────────────────────────────────

    function test_readsTheArtSourcesThroughTheWrappedRenderer() public view {
        assertEq(address(wrapper.storageContract()), address(0x1001));
        assertEq(address(wrapper.transformStorageContract()), address(0x1002));
        assertEq(address(wrapper.zombieContract()), address(0x1003));
        assertEq(address(wrapper.legendaryCanvasContract()), address(0x1004));
        assertEq(address(wrapper.renderer()), address(art));
        assertEq(wrapper.metadataContract(), METADATA);
    }

    function test_refusesToWrapAWrapper() public {
        vm.expectRevert(abi.encodeWithSelector(NormiesRenderer8048.AlreadyWrapped.selector, address(wrapper)));
        new NormiesRenderer8048(wrapper, METADATA);
    }

    function test_constructorRefusesZeroAddresses() public {
        vm.expectRevert(NormiesRenderer8048.ZeroAddress.selector);
        new NormiesRenderer8048(INormiesRenderer(address(0)), METADATA);
        vm.expectRevert(NormiesRenderer8048.ZeroAddress.selector);
        new NormiesRenderer8048(art, address(0));
    }

    function _decode(string memory uri) internal pure returns (string memory) {
        assertTrue(LibString.startsWith(uri, PREFIX));
        return string(Base64.decode(LibString.slice(uri, 29)));
    }

    function _tail(string memory json) internal pure returns (string memory) {
        return LibString.slice(json, 1);
    }
}
