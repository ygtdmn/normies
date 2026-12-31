// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

/// @notice A Normie's agent persona. `agentType` is the persona's `type` field (a reserved word in Solidity).
struct Persona {
    string name;
    string agentType;
    string tagline;
    string backstory;
    string[] personalityTraits;
    string communicationStyle;
    string[] quirks;
    string greeting;
    string systemPrompt;
}

/// @notice Everything the generator reads about a Normie. Live reads fill it from chain; replays and tests pass it in.
/// @dev `traits` is the 8-byte trait index record from NormiesStorage. `added` and `removed` are the pixel diff
///      between the active base art and the overlay, used only when `hasDiff`.
struct PersonaInputs {
    bytes8 traits;
    bool customized;
    uint256 level;
    uint256 actionPoints;
    uint256 transformationCount;
    bool hasDiff;
    uint256 added;
    uint256 removed;
}

/// @notice Team-written replacements for generated fields. Only the fields in `fieldMask` are used, the others must
///         be empty. Name and type are sealed and have no field here. The system prompt is always rebuilt from the
///         (overridden) fields; the role block, when set, is appended after the constitution.
struct PersonaOverride {
    uint8 fieldMask;
    string tagline;
    string backstory;
    string[] personalityTraits;
    string communicationStyle;
    string[] quirks;
    string greeting;
    string roleTitle;
    string roleText;
}

/// @notice Bits of `PersonaOverride.fieldMask`.
library PersonaFields {
    uint8 internal constant TAGLINE = 1 << 0;
    uint8 internal constant BACKSTORY = 1 << 1;
    uint8 internal constant PERSONALITY = 1 << 2;
    uint8 internal constant STYLE = 1 << 3;
    uint8 internal constant QUIRKS = 1 << 4;
    uint8 internal constant GREETING = 1 << 5;
    uint8 internal constant ROLE = 1 << 6;
    uint8 internal constant ALL = (1 << 7) - 1;
}
