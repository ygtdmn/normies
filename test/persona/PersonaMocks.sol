// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Persona, PersonaInputs, PersonaOverride } from "../../src/persona/PersonaTypes.sol";

/// @dev The NormiesStorage reads the generator makes.
contract MockPersonaStorage {
    mapping(uint256 => bytes8) public traits;
    mapping(uint256 => bytes) internal _image;
    mapping(uint256 => bool) public isTokenDataSet;

    function setToken(uint256 tokenId, bytes8 t, bytes memory image) external {
        traits[tokenId] = t;
        _image[tokenId] = image;
        isTokenDataSet[tokenId] = true;
    }

    function getTokenTraits(uint256 tokenId) external view returns (bytes8) {
        return traits[tokenId];
    }

    function getTokenRawImageData(uint256 tokenId) external view returns (bytes memory) {
        return _image[tokenId];
    }
}

/// @dev The NormiesCanvasStorageV2 reads the generator makes.
contract MockPersonaCanvasStorage {
    mapping(uint256 => bool) public isTransformed;
    mapping(uint256 => uint256) public attachedOf;
    mapping(uint256 => bool) public baseCleared;
    mapping(uint256 => uint256) internal _grid;
    mapping(uint256 => bytes) internal _overlay;

    function setCanvas(
        uint256 tokenId,
        bool transformed,
        uint256 attached,
        uint256 grid,
        bytes memory overlay
    ) external {
        isTransformed[tokenId] = transformed;
        attachedOf[tokenId] = attached;
        _grid[tokenId] = grid;
        _overlay[tokenId] = overlay;
    }

    function setBaseCleared(uint256 tokenId, bool cleared) external {
        baseCleared[tokenId] = cleared;
    }

    function gridSize(uint256 tokenId) external view returns (uint256) {
        uint256 g = _grid[tokenId];
        return g == 0 ? 40 : g;
    }

    function getTransformedImageData(uint256 tokenId) external view returns (bytes memory) {
        require(isTransformed[tokenId], "not transformed");
        return _overlay[tokenId];
    }
}

/// @dev A stand-in V2 generator that answers with fixed text, to test moving NormiesPersona to a new generator.
contract MockGeneratorV2 {
    uint256 public constant COUNT_FALLBACK = type(uint256).max;
    PersonaOverride internal _lastOverride;

    function personaOf(uint256, uint256, PersonaOverride calldata) external pure returns (Persona memory p) {
        p.name = "V2";
        p.agentType = "V2";
    }

    function personaJSON(
        uint256 tokenId,
        uint256 count,
        PersonaOverride calldata ov
    ) external pure returns (string memory) {
        return string(abi.encodePacked("v2:", _u(tokenId), ":", _u(count), ":", _u(ov.fieldMask)));
    }

    function identityOf(uint256) external pure returns (string memory, string memory) {
        return ("V2", "V2");
    }

    function _u(uint256 v) internal pure returns (bytes memory) {
        if (v == type(uint256).max) return "max";
        if (v == 0) return "0";
        bytes memory out;
        while (v != 0) {
            out = abi.encodePacked(bytes1(uint8(48 + (v % 10))), out);
            v /= 10;
        }
        return out;
    }
}
