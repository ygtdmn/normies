// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { SSTORE2 } from "solady/utils/SSTORE2.sol";
import { INormiesPersonaGenerator } from "./INormiesPersonaGenerator.sol";
import { Persona, PersonaOverride, PersonaFields } from "./PersonaTypes.sol";

/**
 * @title NormiesPersona
 * @author Normies by Serc (https://x.com/serc1n)
 * @author Smart Contract by Yigit Duman (https://x.com/yigitduman)
 * @notice The on-chain source of Normies agent personas, at one address that does not move. Personas are generated
 *         from each Normie's traits and canvas by the current generator; the owner (the Admin Safe) can point at a
 *         newer generator and store overrides for single Normies. Holders cannot write.
 *
 *         Overrides replace generated fields (tagline, backstory, personality, communication style, quirks,
 *         greeting) and can add a role block to the system prompt. Name and type are sealed. Each override is one
 *         SSTORE2 pointer per token id, overwritten in place; every write emits the pointer, and old pointers stay
 *         readable forever, so the full history is rebuilt from events.
 */
contract NormiesPersona is Ownable {
    error ZeroAddress();
    error InvalidTokenId(uint256 tokenId);
    error InvalidFieldMask(uint8 fieldMask);
    error FieldTooLong(uint8 field, uint256 length, uint256 max);
    error EmptyField(uint8 field);
    error UnusedFieldNotEmpty(uint8 field);
    error TooManyItems(uint8 field, uint256 count, uint256 max);
    error OverrideTooLarge(uint256 length, uint256 max);
    error NoOverride(uint256 tokenId);
    error LengthMismatch();

    event GeneratorUpdated(address indexed previousGenerator, address indexed newGenerator);
    event OverrideSet(uint256 indexed tokenId, address pointer, uint8 fieldMask);
    event OverrideCleared(uint256 indexed tokenId);

    uint256 public constant MAX_TOKEN_ID = 9999;

    uint256 public constant MAX_TAGLINE = 200;
    uint256 public constant MAX_BACKSTORY = 2000;
    uint256 public constant MAX_STYLE = 1000;
    uint256 public constant MAX_GREETING = 500;
    uint256 public constant MAX_ITEMS = 12;
    uint256 public constant MAX_ITEM = 300;
    uint256 public constant MAX_ROLE_TITLE = 100;
    uint256 public constant MAX_ROLE_TEXT = 6000;
    /// @dev The most an SSTORE2 pointer can hold.
    uint256 public constant MAX_ENCODED = 24_575;

    INormiesPersonaGenerator public generator;

    /// @notice SSTORE2 pointer holding the abi-encoded PersonaOverride of a token, or zero.
    mapping(uint256 tokenId => address pointer) public overridePointer;

    constructor(address initialOwner, INormiesPersonaGenerator initialGenerator) {
        if (initialOwner == address(0) || address(initialGenerator) == address(0)) revert ZeroAddress();
        generator = initialGenerator;
        emit GeneratorUpdated(address(0), address(initialGenerator));
        _transferOwnership(initialOwner);
    }

    // ──────────────────────────────────────────────
    //  Reads
    // ──────────────────────────────────────────────

    /// @notice The persona as it stands now. `transformationCount` is the token's count of on-chain transform events
    ///         (the indexer's history length); pass the generator's COUNT_FALLBACK when it is not known.
    function personaOf(uint256 tokenId, uint256 transformationCount) external view returns (Persona memory) {
        return generator.personaOf(tokenId, transformationCount, overrideOf(tokenId));
    }

    /// @notice personaOf with the fallback count (`customized ? 1 : 0`).
    function personaOf(uint256 tokenId) external view returns (Persona memory) {
        INormiesPersonaGenerator g = generator;
        return g.personaOf(tokenId, g.COUNT_FALLBACK(), overrideOf(tokenId));
    }

    /// @notice personaOf as the API's JSON (the bytes of JSON.stringify).
    function personaJSON(uint256 tokenId, uint256 transformationCount) external view returns (string memory) {
        return generator.personaJSON(tokenId, transformationCount, overrideOf(tokenId));
    }

    function personaJSON(uint256 tokenId) external view returns (string memory) {
        INormiesPersonaGenerator g = generator;
        return g.personaJSON(tokenId, g.COUNT_FALLBACK(), overrideOf(tokenId));
    }

    /// @notice Name and type: sealed, never overridden.
    function identityOf(uint256 tokenId) external view returns (string memory name, string memory agentType) {
        return generator.identityOf(tokenId);
    }

    /// @notice The stored override, or an empty one (fieldMask 0) when there is none.
    function overrideOf(uint256 tokenId) public view returns (PersonaOverride memory ov) {
        address pointer = overridePointer[tokenId];
        if (pointer != address(0)) ov = abi.decode(SSTORE2.read(pointer), (PersonaOverride));
    }

    // ──────────────────────────────────────────────
    //  Owner
    // ──────────────────────────────────────────────

    function setGenerator(INormiesPersonaGenerator newGenerator) external onlyOwner {
        if (address(newGenerator) == address(0)) revert ZeroAddress();
        emit GeneratorUpdated(address(generator), address(newGenerator));
        generator = newGenerator;
    }

    function setOverride(uint256 tokenId, PersonaOverride calldata ov) external onlyOwner {
        _setOverride(tokenId, ov);
    }

    function setOverrides(uint256[] calldata tokenIds, PersonaOverride[] calldata ovs) external onlyOwner {
        if (tokenIds.length != ovs.length) revert LengthMismatch();
        for (uint256 i; i < tokenIds.length; ++i) {
            _setOverride(tokenIds[i], ovs[i]);
        }
    }

    function clearOverride(uint256 tokenId) external onlyOwner {
        if (overridePointer[tokenId] == address(0)) revert NoOverride(tokenId);
        delete overridePointer[tokenId];
        emit OverrideCleared(tokenId);
    }

    // ──────────────────────────────────────────────
    //  Validation
    // ──────────────────────────────────────────────

    function _setOverride(uint256 tokenId, PersonaOverride calldata ov) internal {
        if (tokenId > MAX_TOKEN_ID) revert InvalidTokenId(tokenId);
        _validate(ov);
        bytes memory encoded = abi.encode(ov);
        if (encoded.length > MAX_ENCODED) revert OverrideTooLarge(encoded.length, MAX_ENCODED);
        address pointer = SSTORE2.write(encoded);
        overridePointer[tokenId] = pointer;
        emit OverrideSet(tokenId, pointer, ov.fieldMask);
    }

    function _validate(PersonaOverride calldata ov) internal pure {
        uint8 mask = ov.fieldMask;
        if (mask == 0 || mask & ~PersonaFields.ALL != 0) revert InvalidFieldMask(mask);
        _checkString(mask, PersonaFields.TAGLINE, ov.tagline, MAX_TAGLINE);
        _checkString(mask, PersonaFields.BACKSTORY, ov.backstory, MAX_BACKSTORY);
        _checkList(mask, PersonaFields.PERSONALITY, ov.personalityTraits);
        _checkString(mask, PersonaFields.STYLE, ov.communicationStyle, MAX_STYLE);
        _checkList(mask, PersonaFields.QUIRKS, ov.quirks);
        _checkString(mask, PersonaFields.GREETING, ov.greeting, MAX_GREETING);
        _checkString(mask, PersonaFields.ROLE, ov.roleTitle, MAX_ROLE_TITLE);
        _checkString(mask, PersonaFields.ROLE, ov.roleText, MAX_ROLE_TEXT);
    }

    /// @dev A field in the mask must be 1..max bytes; a field outside it must be empty.
    function _checkString(uint8 mask, uint8 field, string calldata s, uint256 max) internal pure {
        uint256 len = bytes(s).length;
        if (mask & field == 0) {
            if (len != 0) revert UnusedFieldNotEmpty(field);
            return;
        }
        if (len == 0) revert EmptyField(field);
        if (len > max) revert FieldTooLong(field, len, max);
    }

    function _checkList(uint8 mask, uint8 field, string[] calldata items) internal pure {
        uint256 count = items.length;
        if (mask & field == 0) {
            if (count != 0) revert UnusedFieldNotEmpty(field);
            return;
        }
        if (count == 0) revert EmptyField(field);
        if (count > MAX_ITEMS) revert TooManyItems(field, count, MAX_ITEMS);
        for (uint256 i; i < count; ++i) {
            uint256 len = bytes(items[i]).length;
            if (len == 0) revert EmptyField(field);
            if (len > MAX_ITEM) revert FieldTooLong(field, len, MAX_ITEM);
        }
    }
}
