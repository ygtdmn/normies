// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { PixelMarketBase } from "./PixelMarketBase.t.sol";
import { MockZombie } from "./mocks/MockZombie.sol";
import { NormiesRendererV7 } from "../src/NormiesRendererV7.sol";
import { INormiesCanvasV2 } from "../src/interfaces/INormiesCanvasV2.sol";
import { INormiesZombie } from "../src/interfaces/INormiesZombie.sol";
import { INormiesStorage } from "../src/interfaces/INormiesStorage.sol";
import { INormiesRenderer } from "../src/interfaces/INormiesRenderer.sol";
import { INormiesCanvasStorageV2 } from "../src/interfaces/INormiesCanvasStorageV2.sol";
import { INormiesLegendaryCanvas } from "../src/interfaces/INormiesLegendaryCanvas.sol";
import { NormiesLegendaryCanvas } from "../src/NormiesLegendaryCanvas.sol";
import { DeployRendererV7 } from "../script/DeployRendererV7.s.sol";

contract MockMetadataWrapper {
    address public constant metadataContract = address(0x8048);
}

/// @notice V7 only changes the "Customized" trait: it follows the art, not whether an overlay is stored.
contract NormiesRendererV7Test is PixelMarketBase {
    INormiesCanvasV2.PaySource constant WALLET = INormiesCanvasV2.PaySource.Wallet;

    string constant CUSTOMIZED_YES = '"trait_type":"Customized","value":"Yes"';
    string constant CUSTOMIZED_NO = '"trait_type":"Customized","value":"No"';

    NormiesRendererV7 v7;

    function setUp() public override {
        super.setUp();
        v7 = new NormiesRendererV7(
            INormiesStorage(address(normiesStorage)), INormiesCanvasStorageV2(address(storageV2))
        );
        normies.setRendererContract(INormiesRenderer(address(v7)));
    }

    function testFreshMintIsNotCustomized() public {
        _mintRealTo(user, 1);
        assertTrue(_contains(_json(1), CUSTOMIZED_NO));
    }

    function testPaintedIsCustomized() public {
        _mintRealTo(user, 1);
        _giveTokenPixels(user, 1, 1);
        vm.prank(user);
        canvas.setTransformBitmap(1, _createBitmapWithPixels(1));
        assertTrue(_contains(_json(1), CUSTOMIZED_YES));
    }

    /// @dev Normie #9753 on mainnet: painted one pixel, saved an empty overlay, then had no pixels attached.
    function testEmptyOverlayWithZeroPointsIsNotCustomized() public {
        _mintRealTo(user, 1);
        uint256 got = _giveTokenPixels(user, 1, 1);
        vm.startPrank(user);
        canvas.setTransformBitmap(1, _createBitmapWithPixels(1));
        canvas.setTransformBitmap(1, new bytes(200));
        canvas.withdrawPixels(1, got, false);
        vm.stopPrank();

        assertTrue(storageV2.isTransformed(1));
        assertEq(storageV2.attachedOf(1), 0);
        string memory json = _json(1);
        assertTrue(_contains(json, '"trait_type":"Action Points","value":0'));
        assertTrue(_contains(json, CUSTOMIZED_NO));
        // V6 called this customized.
        assertTrue(_contains(_decodeTokenURI(renderer.tokenURI(1)), CUSTOMIZED_YES));
    }

    function testPointsWithoutEditsAreNotCustomized() public {
        _mintRealTo(user, 1);
        _giveTokenPixels(user, 1, 48);
        string memory json = _json(1);
        assertFalse(_contains(json, '"trait_type":"Action Points","value":0'));
        assertTrue(_contains(json, CUSTOMIZED_NO));
    }

    function testOverlayRemovedByCeilingIsNotCustomized() public {
        _mintRealTo(user, 1);
        uint256 got = _giveTokenPixels(user, 1, 1);
        vm.startPrank(user);
        canvas.setTransformBitmap(1, _createBitmapWithPixels(1));
        canvas.withdrawPixels(1, got, true);
        vm.stopPrank();
        assertTrue(_contains(_json(1), CUSTOMIZED_NO));
    }

    function testBlankCanvasIsCustomized() public {
        _mintRealTo(user, 1);
        canvas.setBlankCanvasPrice(0);
        vm.prank(user);
        canvas.clearBase(1, WALLET, false);
        assertTrue(_contains(_json(1), CUSTOMIZED_YES));
    }

    /// @dev Pixel-for-pixel the original again, even though the base is blank underneath.
    function testBlankCanvasRepaintedToOriginalIsNotCustomized() public {
        bytes memory art = new bytes(200);
        _setPixel(art, 3, 4, 40);
        _setPixel(art, 20, 20, 40);
        _mintRevealedTo(user, 1, art);
        _giveTokenPixels(user, 1, 2);
        canvas.setBlankCanvasPrice(0);
        vm.startPrank(user);
        canvas.clearBase(1, WALLET, false);
        canvas.setTransformBitmap(1, art);
        vm.stopPrank();
        assertTrue(_contains(_json(1), '"trait_type":"Blank Canvas","value":"Yes"'));
        assertTrue(_contains(_json(1), CUSTOMIZED_NO));
    }

    function testEnlargedCanvasIsCustomized() public {
        _mintRealTo(user, 1);
        canvas.setEnlargePrice(50, 0);
        vm.prank(user);
        canvas.enlargeCanvas(1, 50, WALLET, false);
        assertTrue(_contains(_json(1), CUSTOMIZED_YES));
    }

    function testZombieComparesAgainstZombieArt() public {
        MockZombie zombie = new MockZombie();
        canvas.setZombieContract(INormiesZombie(address(zombie)));
        v7.setZombieContract(INormiesZombie(address(zombie)));
        _mintRealTo(user, 1);
        bytes memory zart = new bytes(200);
        _setPixel(zart, 0, 0, 40);
        zombie.setZombie(1, zart);
        assertTrue(_contains(_json(1), CUSTOMIZED_NO));

        _giveTokenPixels(user, 1, 1);
        bytes memory overlay = new bytes(200);
        _setPixel(overlay, 5, 5, 40);
        vm.prank(user);
        canvas.setTransformBitmap(1, overlay);
        assertTrue(_contains(_json(1), CUSTOMIZED_YES));

        vm.prank(user);
        canvas.setTransformBitmap(1, new bytes(200));
        assertTrue(_contains(_json(1), CUSTOMIZED_NO));
    }

    function testLegacyOverlayIsCustomized() public {
        _mintRealTo(user, 1);
        uint256 got = _giveTokenPixelsV1(user, 1, 48);
        canvasV1.setPaused(false);
        vm.prank(user);
        canvasV1.setTransformBitmap(1, _createBitmapWithPixels(got));
        canvasV1.setPaused(true);
        assertTrue(_contains(_json(1), CUSTOMIZED_YES));
    }

    /// @dev Everything but the Customized value is byte-identical to V6.
    function testOutputMatchesV6WhenTheyAgree() public {
        _mintRealTo(user, 1);
        assertEq(v7.tokenURI(1), renderer.tokenURI(1));

        _giveTokenPixels(user, 1, 3);
        vm.prank(user);
        canvas.setTransformBitmap(1, _createBitmapWithPixels(3));
        assertEq(v7.tokenURI(1), renderer.tokenURI(1));

        canvas.setEnlargePrice(60, 0);
        vm.prank(user);
        canvas.enlargeCanvas(1, 60, WALLET, false);
        assertEq(v7.tokenURI(1), renderer.tokenURI(1));
    }

    function testOutputMatchesV6ExceptTraitForEmptyOverlay() public {
        _mintRealTo(user, 1);
        _giveTokenPixels(user, 1, 1);
        vm.prank(user);
        canvas.setTransformBitmap(1, new bytes(200));
        string memory a = _json(1);
        string memory b = _decodeTokenURI(renderer.tokenURI(1));
        assertEq(_extractSvg(a), _extractSvg(b));
        assertEq(bytes(a).length + 1, bytes(b).length); // "No" vs "Yes"
    }

    function testAnyArtistNameKeepsTheJsonValid() public {
        _mintRealTo(user, 1);
        NormiesLegendaryCanvas legendary = new NormiesLegendaryCanvas();
        v7.setLegendaryCanvasContract(INormiesLegendaryCanvas(address(legendary)));
        renderer.setLegendaryCanvasContract(INormiesLegendaryCanvas(address(legendary)));

        // A plain name reads exactly as in V6.
        legendary.setLegendaryCanvas(1, unicode"Mad Døg Jones");
        assertEq(_json(1), _decodeTokenURI(renderer.tokenURI(1)));

        string[4] memory names = ['Mad "Dog" Jones', '"', "back\\slash\\", "two\nlines\tand a tab"];
        for (uint256 i; i < names.length; ++i) {
            legendary.setLegendaryCanvas(1, names[i]);
            string memory json = _json(1);
            assertEq(vm.parseJsonString(json, ".attributes[9].trait_type"), "Legendary Canvas");
            assertEq(vm.parseJsonString(json, ".attributes[9].value"), names[i]);
        }
    }

    function testDeployScriptNoticesAMetadataWrapper() public {
        DeployRendererV7 script = new DeployRendererV7();
        assertEq(script.metadataContractOf(address(new MockMetadataWrapper())), address(0x8048));
        assertEq(script.metadataContractOf(address(renderer)), address(0));
        assertEq(script.metadataContractOf(address(v7)), address(0));
    }

    function testNormiesServesV7() public {
        _mintRealTo(user, 1);
        assertEq(normies.tokenURI(1), v7.tokenURI(1));
    }

    function _json(uint256 tokenId) internal view returns (string memory) {
        return _decodeTokenURI(v7.tokenURI(tokenId));
    }
}
