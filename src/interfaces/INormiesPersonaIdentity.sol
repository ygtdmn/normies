// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

/// @notice The part of NormiesPersona that NormiesAgentMetadata reads: a Normie's sealed agent name and type.
interface INormiesPersonaIdentity {
    function identityOf(uint256 tokenId) external view returns (string memory name, string memory agentType);
}
