// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { Base64 } from "solady/utils/Base64.sol";
import { LibString } from "solady/utils/LibString.sol";
import { NormiesRendererV7 } from "../src/NormiesRendererV7.sol";
import { INormiesRendererV6 } from "../src/interfaces/INormiesRendererV6.sol";
import { INormiesRenderer } from "../src/interfaces/INormiesRenderer.sol";

interface INormiesOwnable {
    function owner() external view returns (address);
    function rendererContract() external view returns (address);
    function setRendererContract(INormiesRenderer renderer) external;
    function tokenURI(uint256 tokenId) external view returns (string memory);
}

/// @notice V7 against the live V6 on mainnet: the only difference V7 may make is the "Customized" value. Yes -> No
///         where an overlay is stored but the art matches the base; No -> Yes for an enlarged or blank canvas with
///         no overlay. Set V7_CHECK_TOKENS (comma separated) to sweep more ids, V7_FORK_BLOCK to move the fork.
contract NormiesRendererV7ForkTest is Test {
    address constant NORMIES = 0x9Eb6E2025B64f340691e424b7fe7022fFDE12438;
    uint256 constant FORK_BLOCK = 26_459_756;

    string constant CUSTOMIZED_YES = '"trait_type":"Customized","value":"Yes"';
    string constant CUSTOMIZED_NO = '"trait_type":"Customized","value":"No"';

    INormiesRendererV6 live;
    NormiesRendererV7 v7;

    function setUp() public {
        if (bytes(vm.envOr("API_KEY_ALCHEMY", string(""))).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork("mainnet", vm.envOr("V7_FORK_BLOCK", FORK_BLOCK));
        live = INormiesRendererV6(INormiesOwnable(NORMIES).rendererContract());
        v7 = new NormiesRendererV7(live.storageContract(), live.transformStorageContract());
        v7.setZombieContract(live.zombieContract());
        v7.setLegendaryCanvasContract(live.legendaryCanvasContract());
    }

    /// @dev Painted one pixel, then saved an empty overlay; 0 action points.
    function testNormie9753IsNoLongerCustomized() public view {
        string memory before = _json(live.tokenURI(9753));
        string memory afterV7 = _json(v7.tokenURI(9753));
        assertTrue(LibString.contains(before, CUSTOMIZED_YES));
        assertTrue(LibString.contains(afterV7, CUSTOMIZED_NO));
        assertEq(LibString.replace(before, CUSTOMIZED_YES, CUSTOMIZED_NO), afterV7);
    }

    function testPaintedNormieIsUnchanged() public view {
        assertEq(v7.tokenURI(1), live.tokenURI(1));
        assertTrue(LibString.contains(_json(v7.tokenURI(1)), CUSTOMIZED_YES));
    }

    function testUntouchedNormieIsUnchanged() public view {
        assertEq(v7.tokenURI(3), live.tokenURI(3));
    }

    function testSwapThroughOwner() public {
        INormiesOwnable normies = INormiesOwnable(NORMIES);
        vm.prank(normies.owner());
        normies.setRendererContract(INormiesRenderer(address(v7)));
        assertEq(normies.tokenURI(9753), v7.tokenURI(9753));
    }

    function testSweepFromEnv() public {
        uint256[] memory ids = vm.envOr("V7_CHECK_TOKENS", ",", new uint256[](0));
        uint256 toNo;
        uint256 toYes;
        for (uint256 i; i < ids.length; i++) {
            string memory a = _json(live.tokenURI(ids[i]));
            string memory b = _json(v7.tokenURI(ids[i]));
            if (keccak256(bytes(a)) == keccak256(bytes(b))) continue;
            if (LibString.contains(a, CUSTOMIZED_YES)) {
                assertEq(LibString.replace(a, CUSTOMIZED_YES, CUSTOMIZED_NO), b);
                toNo++;
                emit log_named_uint("flipped to Customized: No", ids[i]);
            } else {
                assertEq(LibString.replace(a, CUSTOMIZED_NO, CUSTOMIZED_YES), b);
                toYes++;
                emit log_named_uint("flipped to Customized: Yes", ids[i]);
            }
        }
        emit log_named_uint("checked", ids.length);
        emit log_named_uint("flipped to No", toNo);
        emit log_named_uint("flipped to Yes", toYes);
    }

    function _json(string memory uri) internal pure returns (string memory) {
        return string(Base64.decode(LibString.slice(uri, 29)));
    }
}
