// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test, console } from "forge-std/src/Test.sol";
import { NormiesAgentMetadata } from "../../src/NormiesAgentMetadata.sol";
import { NormiesRenderer8048 } from "../../src/NormiesRenderer8048.sol";
import { INormiesRendererV6 } from "../../src/interfaces/INormiesRendererV6.sol";
import { DeployMetadata8048 } from "../../script/DeployMetadata8048.s.sol";
import { LibString } from "solady/utils/LibString.sol";
import { Base64 } from "solady/utils/Base64.sol";

interface INormiesLive {
    function owner() external view returns (address);
    function rendererContract() external view returns (address);
    function setRendererContract(address renderer) external;
    function tokenURI(uint256 tokenId) external view returns (string memory);
}

/// @dev The wrapper over the live mainnet renderer (V6 at this block), deployed with the real script.
contract NormiesRenderer8048ForkTest is Test {
    INormiesLive constant NORMIES = INormiesLive(0x9Eb6E2025B64f340691e424b7fe7022fFDE12438);
    uint256 constant FORK_BLOCK = 26_670_000;

    event BatchMetadataUpdate(uint256 _fromTokenId, uint256 _toTokenId);

    INormiesRendererV6 live;
    NormiesAgentMetadata metadata;
    NormiesRenderer8048 wrapper;

    function setUp() public {
        if (bytes(vm.envOr("API_KEY_ALCHEMY", string(""))).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork("mainnet", FORK_BLOCK);
        live = INormiesRendererV6(NORMIES.rendererContract());

        DeployMetadata8048 script = new DeployMetadata8048();
        DeployMetadata8048.Config memory cfg = script.config();
        (metadata, wrapper) = script.deploy(cfg);
    }

    function _ids() internal pure returns (uint256[10] memory) {
        // Plain, zombies (1, 2, 4652), customized (2060), Legendary Canvas (386, 6576), #9753 of PR #32, edges.
        return [uint256(0), 1, 2, 3, 386, 2060, 4652, 6576, 9753, 9999];
    }

    function test_fork_wrapsTheLiveRendererByteForByte() public view {
        string memory field =
            string.concat('{ "metadata_contract":"', LibString.toHexStringChecksummed(address(metadata)), '",');
        uint256[10] memory ids = _ids();
        for (uint256 i; i < ids.length; ++i) {
            string memory inner = _decode(live.tokenURI(ids[i]));
            string memory outer = _decode(wrapper.tokenURI(ids[i]));
            assertEq(outer, string.concat(field, LibString.slice(inner, 1)), LibString.toString(ids[i]));
            assertEq(vm.parseJsonAddress(outer, ".metadata_contract"), address(metadata));
            assertEq(vm.parseJsonString(outer, ".name"), string.concat("Normie #", LibString.toString(ids[i])));
        }
    }

    function test_fork_goingLiveIsOneSafeCall() public {
        vm.expectEmit(address(NORMIES));
        emit BatchMetadataUpdate(0, type(uint256).max);
        vm.prank(NORMIES.owner());
        NORMIES.setRendererContract(address(wrapper));

        uint256[10] memory ids = _ids();
        for (uint256 i; i < ids.length; ++i) {
            assertEq(NORMIES.tokenURI(ids[i]), wrapper.tokenURI(ids[i]));
        }
        // What DeployRendererV7 (PR #32) reads from the live renderer still resolves.
        INormiesRendererV6 nowLive = INormiesRendererV6(NORMIES.rendererContract());
        assertEq(address(nowLive.storageContract()), address(live.storageContract()));
        assertEq(address(nowLive.transformStorageContract()), address(live.transformStorageContract()));
        assertEq(address(nowLive.zombieContract()), address(live.zombieContract()));
        assertEq(address(nowLive.legendaryCanvasContract()), address(live.legendaryCanvasContract()));
        // And a second wrapper over it is refused, so the field can't appear twice.
        DeployMetadata8048 script = new DeployMetadata8048();
        DeployMetadata8048.Config memory cfg = script.config();
        vm.expectRevert(abi.encodeWithSelector(NormiesRenderer8048.AlreadyWrapped.selector, address(wrapper)));
        script.deploy(cfg);
    }

    function test_fork_recordsForAZombieAndAPlainNormie() public view {
        assertEq(string(metadata.metadata(1, "endpoint[web]")), "https://api.normies.art/agents/persona-preview/1");
        assertEq(string(metadata.metadata(4652, "endpoint[a2a]")), "https://api.normies.art/agents/agent-card/4652");
        assertTrue(LibString.startsWith(string(metadata.metadata(0, "context")), "# Normie #0\n"));
    }

    function test_fork_wrapperCost() public view {
        live.tokenURI(2060); // warm the art reads, so both measurements below pay the same storage costs
        uint256 g0 = gasleft();
        live.tokenURI(2060);
        uint256 g1 = gasleft();
        wrapper.tokenURI(2060);
        uint256 g2 = gasleft();
        uint256 innerGas = g0 - g1;
        uint256 outerGas = g1 - g2;
        console.log("live renderer tokenURI gas", innerGas);
        console.log("wrapper tokenURI gas", outerGas);
        assertLt(outerGas - innerGas, 300_000);
    }

    function _decode(string memory uri) internal pure returns (string memory) {
        assertTrue(LibString.startsWith(uri, "data:application/json;base64,"));
        return string(Base64.decode(LibString.slice(uri, 29)));
    }
}
