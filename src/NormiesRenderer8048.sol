// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { INormiesRenderer } from "./interfaces/INormiesRenderer.sol";
import { INormiesRendererV6 } from "./interfaces/INormiesRendererV6.sol";
import { INormiesStorage } from "./interfaces/INormiesStorage.sol";
import { INormiesCanvasStorageV2 } from "./interfaces/INormiesCanvasStorageV2.sol";
import { INormiesZombie } from "./interfaces/INormiesZombie.sol";
import { INormiesLegendaryCanvas } from "./interfaces/INormiesLegendaryCanvas.sol";
import { LibString } from "solady/utils/LibString.sol";
import { Base64 } from "solady/utils/Base64.sol";

interface INormiesRenderer8048 {
    function metadataContract() external view returns (address);
}

/**
 * @title NormiesRenderer8048
 * @author Normies by Serc (https://x.com/serc1n)
 * @author Smart Contract by Yigit Duman (https://x.com/yigitduman)
 * @notice Wraps the art renderer (V6, or V7 and later) and adds ERC-8048's "metadata_contract" field to its tokenURI
 *         JSON, so clients find the Normies metadata contract. Everything else is the wrapped renderer's output.
 * @dev The wrapped renderer returns "data:application/json;base64," + base64(json) with json starting `{"`. Only the
 *      first base64 group is decoded: `{` is replaced by `{ "metadata_contract":"0x…",` (padded with one space to a
 *      multiple of three bytes), so the rest of the base64 is reused as is. Other JSON data URLs take a full decode;
 *      anything else is returned unchanged. Both addresses are immutable: a change is a new wrapper and one Safe call
 *      to Normies.setRendererContract, which also tells marketplaces to refresh.
 */
contract NormiesRenderer8048 is INormiesRenderer, INormiesRenderer8048 {
    string internal constant JSON_PREFIX = "data:application/json;base64,";
    uint256 internal constant PREFIX_LENGTH = 29;

    /// @notice The art renderer whose tokenURI is extended.
    INormiesRenderer public immutable renderer;
    /// @notice The ERC-8048 metadata contract named in every tokenURI.
    address public immutable metadataContract;

    error ZeroAddress();
    error AlreadyWrapped(address renderer);

    constructor(INormiesRenderer renderer_, address metadataContract_) {
        if (address(renderer_) == address(0) || metadataContract_ == address(0)) revert ZeroAddress();
        // Wrapping a wrapper would add the field twice.
        try INormiesRenderer8048(address(renderer_)).metadataContract() returns (address existing) {
            if (existing != address(0)) revert AlreadyWrapped(address(renderer_));
        } catch { }
        renderer = renderer_;
        metadataContract = metadataContract_;
    }

    function tokenURI(uint256 tokenId) external view returns (string memory) {
        return _withMetadataContract(renderer.tokenURI(tokenId));
    }

    // The art sources, read through to the wrapped renderer. Deploy scripts that copy the live renderer's sources
    // (DeployRendererV7) keep working while this wrapper is the live renderer.

    function storageContract() external view returns (INormiesStorage) {
        return INormiesRendererV6(address(renderer)).storageContract();
    }

    function transformStorageContract() external view returns (INormiesCanvasStorageV2) {
        return INormiesRendererV6(address(renderer)).transformStorageContract();
    }

    function zombieContract() external view returns (INormiesZombie) {
        return INormiesRendererV6(address(renderer)).zombieContract();
    }

    function legendaryCanvasContract() external view returns (INormiesLegendaryCanvas) {
        return INormiesRendererV6(address(renderer)).legendaryCanvasContract();
    }

    // ──────────────────────────────────────────────
    //  JSON
    // ──────────────────────────────────────────────

    function _withMetadataContract(string memory uri) internal view returns (string memory) {
        uint256 length = bytes(uri).length;
        if (length < PREFIX_LENGTH + 4 || !LibString.startsWith(uri, JSON_PREFIX)) return uri;

        bytes memory head = Base64.decode(LibString.slice(uri, PREFIX_LENGTH, PREFIX_LENGTH + 4));
        if (head.length == 3 && head[0] == "{" && head[1] == '"') {
            // 69 bytes: base64 without padding, so the untouched tail lines up.
            bytes memory first = abi.encodePacked('{ "metadata_contract":"', _address(), '",', head[1], head[2]);
            return string(
                abi.encodePacked(JSON_PREFIX, Base64.encode(first), LibString.slice(uri, PREFIX_LENGTH + 4, length))
            );
        }
        return _insertSlow(uri, length);
    }

    /// @dev Any other JSON object: decode it all, insert the field after the opening brace, encode again.
    function _insertSlow(string memory uri, uint256 length) internal view returns (string memory) {
        bytes memory json = Base64.decode(LibString.slice(uri, PREFIX_LENGTH, length));
        uint256 open = _skipSpace(json, 0);
        if (open >= json.length || json[open] != "{") return uri;
        uint256 next = _skipSpace(json, open + 1);
        if (next >= json.length) return uri;
        bytes memory field = abi.encodePacked('"metadata_contract":"', _address(), '"', json[next] == "}" ? "" : ",");
        return string(
            abi.encodePacked(
                JSON_PREFIX,
                Base64.encode(
                    abi.encodePacked(
                        LibString.slice(string(json), 0, open + 1),
                        field,
                        LibString.slice(string(json), open + 1, json.length)
                    )
                )
            )
        );
    }

    function _skipSpace(bytes memory json, uint256 i) internal pure returns (uint256) {
        while (i < json.length && (json[i] == " " || json[i] == "\n" || json[i] == "\r" || json[i] == "\t")) ++i;
        return i;
    }

    function _address() internal view returns (string memory) {
        return LibString.toHexStringChecksummed(metadataContract);
    }
}
