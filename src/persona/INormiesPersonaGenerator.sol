// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Persona, PersonaInputs, PersonaOverride } from "./PersonaTypes.sol";

/// @notice A persona generator version. NormiesPersona points at one and can be moved to a newer one.
interface INormiesPersonaGenerator {
    /// @notice Pass as `transformationCount` to use `customized ? 1 : 0`, the API's fallback when no history is known.
    function COUNT_FALLBACK() external view returns (uint256);

    /// @notice keccak256 of the word-table blob this generator reads.
    function tablesHash() external view returns (bytes32);

    /// @notice The persona for given inputs. Reads only the word tables, so any past state can be replayed.
    function generate(
        uint256 tokenId,
        PersonaInputs calldata inputs,
        PersonaOverride calldata personaOverride
    ) external view returns (Persona memory);

    /// @notice `generate` as the API's JSON: the exact bytes of JSON.stringify(persona).
    function generateJSON(
        uint256 tokenId,
        PersonaInputs calldata inputs,
        PersonaOverride calldata personaOverride
    ) external view returns (string memory);

    /// @notice The inputs as they stand on chain now. `transformationCount` is passed through (it has no on-chain
    ///         state: it is the number of transform events), or derived when it is COUNT_FALLBACK.
    function inputsOf(uint256 tokenId, uint256 transformationCount) external view returns (PersonaInputs memory);

    function personaOf(
        uint256 tokenId,
        uint256 transformationCount,
        PersonaOverride calldata personaOverride
    ) external view returns (Persona memory);

    function personaJSON(
        uint256 tokenId,
        uint256 transformationCount,
        PersonaOverride calldata personaOverride
    ) external view returns (string memory);

    /// @notice Name and type only: sealed, trait-derived, no canvas reads.
    function identityOf(uint256 tokenId) external view returns (string memory name, string memory agentType);
}
