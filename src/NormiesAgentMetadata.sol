// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { IERC8048Metadata } from "./interfaces/IERC8048Metadata.sol";
import { INormiesPersonaIdentity } from "./interfaces/INormiesPersonaIdentity.sol";
import { LibString } from "solady/utils/LibString.sol";

/**
 * @title NormiesAgentMetadata
 * @author Normies by Serc (https://x.com/serc1n)
 * @author Smart Contract by Yigit Duman (https://x.com/yigitduman)
 * @notice The ERC-8048 metadata contract for Normies. Normies is already deployed, so clients reach this contract
 *         through the "metadata_contract" field NormiesRenderer8048 adds to tokenURI (ERC-8048's Onchain Metadata
 *         Contract Reference extension). It serves the Agent Metadata Profile (ERC-721T) for every Normie:
 *         `context`, `endpoint[web]` and `endpoint[a2a]`.
 * @dev Every value is computed from the token id, this contract's constructor settings and the persona's sealed name
 *      and type. Nothing is stored and nothing can be written, so no value changes after deployment. The one exception
 *      would be a NormiesPersona generator that renames Normies; refresh() re-emits MetadataSet with the current
 *      values for that case, and lets event-based indexers pick the values up. A new key or URL means a new
 *      deployment and a new renderer wrapper pointing at it.
 */
contract NormiesAgentMetadata is IERC8048Metadata {
    using LibString for uint256;
    using LibString for address;
    using LibString for string;

    uint256 public constant MAX_TOKEN_ID = 9999;

    string public constant KEY_CONTEXT = "context";
    string public constant KEY_WEB = "endpoint[web]";
    string public constant KEY_A2A = "endpoint[a2a]";

    bytes4 private constant ERC165_INTERFACE_ID = 0x01ffc9a7;
    bytes4 private constant ERC8048_INTERFACE_ID = 0xdf670be1;

    /// @notice The Normies token these records describe; named in each `context`.
    address public immutable token;
    /// @notice NormiesPersona, for name and type. Zero when deployed before it: `context` then names no persona.
    INormiesPersonaIdentity public immutable persona;
    /// @notice API origin for the endpoints, without a trailing slash. Set once; there is no setter.
    string public apiBase;

    error ZeroAddress();
    error InvalidApiBase();
    error InvalidPersona(address persona);
    error InvalidTokenId(uint256 tokenId);

    constructor(address token_, INormiesPersonaIdentity persona_, string memory apiBase_) {
        if (token_ == address(0)) revert ZeroAddress();
        bytes memory base = bytes(apiBase_);
        if (base.length == 0 || base[base.length - 1] == "/") revert InvalidApiBase();
        // There is no setter: a persona that cannot name Normie #0 is a wrong address, so the deploy fails here.
        if (address(persona_) != address(0) && !_namesNormies(persona_)) revert InvalidPersona(address(persona_));
        token = token_;
        persona = persona_;
        apiBase = apiBase_;
    }

    // ──────────────────────────────────────────────
    //  ERC-8048
    // ──────────────────────────────────────────────

    /// @notice Keys are compared as exact bytes, so `endpoint[WEB]` is unset. Ids past 9999 have no records.
    function metadata(uint256 tokenId, string calldata key) external view returns (bytes memory) {
        if (tokenId > MAX_TOKEN_ID) return "";
        bytes32 k = keccak256(bytes(key));
        if (k == keccak256(bytes(KEY_CONTEXT))) return _context(tokenId);
        if (k == keccak256(bytes(KEY_WEB))) return _endpoint(tokenId, "/agents/persona-preview/");
        if (k == keccak256(bytes(KEY_A2A))) return _endpoint(tokenId, "/agents/agent-card/");
        return "";
    }

    /// @notice The keys this contract serves for every Normie.
    function keys() external pure returns (string[] memory list) {
        list = new string[](3);
        list[0] = KEY_CONTEXT;
        list[1] = KEY_WEB;
        list[2] = KEY_A2A;
    }

    /// @notice Re-emits MetadataSet for every key of each token with its current value. Anyone can call it.
    function refresh(uint256[] calldata tokenIds) external {
        for (uint256 i; i < tokenIds.length; ++i) {
            uint256 tokenId = tokenIds[i];
            if (tokenId > MAX_TOKEN_ID) revert InvalidTokenId(tokenId);
            emit MetadataSet(tokenId, KEY_CONTEXT, KEY_CONTEXT, _context(tokenId));
            emit MetadataSet(tokenId, KEY_WEB, KEY_WEB, _endpoint(tokenId, "/agents/persona-preview/"));
            emit MetadataSet(tokenId, KEY_A2A, KEY_A2A, _endpoint(tokenId, "/agents/agent-card/"));
        }
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == ERC8048_INTERFACE_ID || interfaceId == ERC165_INTERFACE_ID;
    }

    // ──────────────────────────────────────────────
    //  Values
    // ──────────────────────────────────────────────

    /// @dev Both routes answer for every Normie, whether or not it is registered as an ERC-8004 agent. Web is the
    ///      persona, not the ERC-8004 service /agents/info, which exists only for registered agents. A2A is the agent
    ///      card.
    function _endpoint(uint256 tokenId, string memory path) internal view returns (bytes memory) {
        return abi.encodePacked(apiBase, path, tokenId.toString());
    }

    /// @dev Markdown with a fenced JSON block, as the profile recommends. The live persona changes with every canvas
    ///      action, so `context` points at it rather than copying it: a copy would change without MetadataSet.
    function _context(uint256 tokenId) internal view returns (bytes memory) {
        string memory id = tokenId.toString();
        string memory tokenHex = token.toHexStringChecksummed();
        (bool named, string memory name, string memory agentType) = _identity(tokenId);
        if (!named) {
            return abi.encodePacked(
                "# Normie #",
                id,
                "\n\nA Normie agent.\n\n```json\n{\"tokenId\":",
                id,
                ",\"token\":\"",
                tokenHex,
                "\"}\n```\n"
            );
        }
        string memory personaHex = address(persona).toHexStringChecksummed();
        return abi.encodePacked(
            abi.encodePacked(
                "# ",
                name,
                "\n\nNormie #",
                id,
                ", a ",
                agentType,
                " agent. Its persona is generated onchain from its traits and canvas: call personaJSON(",
                id,
                ") on ",
                personaHex,
                ".\n\n"
            ),
            abi.encodePacked(
                "```json\n{\"tokenId\":",
                id,
                ",\"name\":\"",
                name.escapeJSON(),
                "\",\"type\":\"",
                agentType.escapeJSON(),
                "\",\"token\":\"",
                tokenHex,
                "\",\"persona\":\"",
                personaHex,
                "\"}\n```\n"
            )
        );
    }

    function _namesNormies(INormiesPersonaIdentity persona_) internal view returns (bool) {
        if (address(persona_).code.length == 0) return false;
        try persona_.identityOf(0) returns (string memory name, string memory) {
            return bytes(name).length != 0;
        } catch {
            return false;
        }
    }

    function _identity(uint256 tokenId) internal view returns (bool, string memory, string memory) {
        if (address(persona) == address(0)) return (false, "", "");
        try persona.identityOf(tokenId) returns (string memory name, string memory agentType) {
            return (bytes(name).length != 0, name, agentType);
        } catch {
            return (false, "", "");
        }
    }
}
