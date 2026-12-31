// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { SSTORE2 } from "solady/utils/SSTORE2.sol";
import { LibString } from "solady/utils/LibString.sol";
import { LibBit } from "solady/utils/LibBit.sol";
import { DynamicBufferLib } from "solady/utils/DynamicBufferLib.sol";
import { INormiesStorage } from "../interfaces/INormiesStorage.sol";
import { INormiesCanvasStorageV2 } from "../interfaces/INormiesCanvasStorageV2.sol";
import { INormiesZombie } from "../interfaces/INormiesZombie.sol";
import { NormiesBitmap } from "../NormiesBitmap.sol";
import { INormiesPersonaGenerator } from "./INormiesPersonaGenerator.sol";
import { Persona, PersonaInputs, PersonaOverride, PersonaFields } from "./PersonaTypes.sol";

/**
 * @title NormiesPersonaGeneratorV1
 * @author Normies by Serc (https://x.com/serc1n)
 * @author Smart Contract by Yigit Duman (https://x.com/yigitduman)
 * @notice Builds a Normie's agent persona from its on-chain traits and canvas state. A direct port of the API's
 *         `generatePersona` (api-server/src/lib/persona.ts): same word tables, same LCG seeded by token id, same order
 *         of picks, same bytes out. Holds no per-token state; personas follow the canvas as it changes.
 * @dev The word tables are one blob in two SSTORE2 chunks, built by api-server/scripts/persona/build-tables.ts.
 *      Its list order (L_*) and placeholder bytes (P_*) are mirrored here. Every table read is bounds-checked
 *      against the blob's own directory, so a bad trait index reverts instead of reading a neighbouring list.
 */
contract NormiesPersonaGeneratorV1 is INormiesPersonaGenerator {
    using LibString for uint256;
    using DynamicBufferLib for DynamicBufferLib.DynamicBuffer;

    error ZeroAddress();
    error InvalidTokenId(uint256 tokenId);
    error TokenDataNotSet(uint256 tokenId);
    error TablesHashMismatch(bytes32 expected, bytes32 actual);
    error TablesLayoutMismatch(uint256 lists, uint256 expectedLists);
    error TableIndexOutOfRange(uint256 list, uint256 index);
    error UnknownPlaceholder(uint256 code);

    uint256 public constant COUNT_FALLBACK = type(uint256).max;

    /// @dev Normies ids run 0..9999. The generator's picks are verified over exactly that range.
    uint256 internal constant MAX_TOKEN_ID = 9999;

    INormiesStorage public immutable normiesStorage;
    INormiesCanvasStorageV2 public immutable canvasStorage;
    /// @notice Zero when zombies are not wired; then every base is the original art.
    INormiesZombie public immutable zombie;
    address public immutable tables0;
    address public immutable tables1;
    bytes32 public immutable tablesHash;

    // ── Table lists (ids from api-server/scripts/persona/blob.ts) ──────
    uint256 internal constant L_PREFIXES = 0;
    uint256 internal constant L_SUFFIXES = 1; // + type
    uint256 internal constant L_BASES = 5; // + type
    uint256 internal constant L_STYLES = 9; // by type
    uint256 internal constant L_ARCHETYPE_QUIRKS = 10; // + type
    uint256 internal constant L_EXPRESSION_MOD = 14;
    uint256 internal constant L_EYES_MOD = 15;
    uint256 internal constant L_ACCESSORY_MOD = 16;
    uint256 internal constant L_GENDER_MOD = 17;
    uint256 internal constant L_AGE_MOD = 18;
    uint256 internal constant L_HAIR_MOD = 19;
    uint256 internal constant L_FACE_MOD = 20;
    uint256 internal constant L_TONE_BY_EXPRESSION = 21;
    uint256 internal constant L_PACE_BY_AGE = 22;
    uint256 internal constant L_FOCUS_BY_EYES = 23;
    uint256 internal constant L_HAIR_QUIRKS = 24;
    uint256 internal constant L_FACE_QUIRKS = 25;
    uint256 internal constant L_ACCESSORY_QUIRKS = 26;
    uint256 internal constant L_BAND_PERSONALITY = 27; // + band
    uint256 internal constant L_BAND_VOICE = 31; // + band
    uint256 internal constant L_BAND_QUIRKS = 35; // + band
    uint256 internal constant L_OPENERS = 39; // + type
    uint256 internal constant L_EXPRESSION_FLAVORS = 43; // + expression
    uint256 internal constant L_GREETING_FLAVORS = 50; // + band - 1 (customized bands only)
    uint256 internal constant L_UNTOUCHED_FLAVORS = 53;
    uint256 internal constant L_ORIGINS = 54; // + type
    uint256 internal constant L_CUSTOMIZED_VARIANTS = 58;
    uint256 internal constant L_LEVEL_VARIANTS = 59;
    uint256 internal constant L_UNTOUCHED_VARIANTS = 60;
    uint256 internal constant L_TAGLINES = 61; // + type
    uint256 internal constant L_TAGLINE_EXTRAS = 65; // + band
    uint256 internal constant L_PROMPT = 69;
    uint256 internal constant L_TRAIT_NAMES = 70; // + trait position
    uint256 internal constant LIST_COUNT = 78;

    // Pieces of L_PROMPT, in assembly order.
    uint256 internal constant PR_HEAD = 0;
    uint256 internal constant PR_LIST_ITEM = 1;
    uint256 internal constant PR_STYLE = 2;
    uint256 internal constant PR_HISTORY_CUSTOMIZED = 3;
    uint256 internal constant PR_HISTORY_DIFF = 4;
    uint256 internal constant PR_HISTORY_UNTOUCHED = 5;
    uint256 internal constant PR_RULES = 6;
    uint256 internal constant PR_CONSTITUTION = 7;
    uint256 internal constant PR_ROLE = 8;

    // Placeholder bytes. 0x0a is a real newline and never a placeholder.
    uint256 internal constant P_ID = 0x01;
    uint256 internal constant P_NAME = 0x02;
    uint256 internal constant P_LEVEL = 0x03;
    uint256 internal constant P_AP = 0x04;
    uint256 internal constant P_N = 0x05;
    uint256 internal constant P_S = 0x06;
    uint256 internal constant P_ES = 0x07;
    uint256 internal constant P_TYPE = 0x08;
    uint256 internal constant P_GENDER = 0x0b;
    uint256 internal constant P_AGE = 0x0c;
    uint256 internal constant P_HAIR = 0x0e;
    uint256 internal constant P_FACE = 0x0f;
    uint256 internal constant P_EYES = 0x10;
    uint256 internal constant P_EXPRESSION = 0x11;
    uint256 internal constant P_ACCESSORY = 0x12;
    uint256 internal constant P_BACKSTORY = 0x13;
    uint256 internal constant P_STYLE = 0x14;
    uint256 internal constant P_ADDED = 0x15;
    uint256 internal constant P_REMOVED = 0x16;
    uint256 internal constant P_NET = 0x17;
    uint256 internal constant P_ROLE_TITLE = 0x18;
    uint256 internal constant P_ROLE_TEXT = 0x19;

    // Positions in the 8-byte trait record (NormiesStorage / NormiesTraits order).
    uint256 internal constant T_TYPE = 0;
    uint256 internal constant T_GENDER = 1;
    uint256 internal constant T_AGE = 2;
    uint256 internal constant T_HAIR = 3;
    uint256 internal constant T_FACE = 4;
    uint256 internal constant T_EYES = 5;
    uint256 internal constant T_EXPRESSION = 6;
    uint256 internal constant T_ACCESSORY = 7;

    /// @dev The table blob, loaded once per call, and the LCG state.
    struct Ctx {
        bytes t;
        uint256 entries;
        uint256 text;
        uint256 seed;
    }

    /// @dev Values for placeholders, filled as they become known.
    struct Vars {
        bytes id;
        bytes name;
        bytes level;
        bytes ap;
        bytes n;
        bytes s;
        bytes es;
        bytes typeName;
        bytes gender;
        bytes age;
        bytes hair;
        bytes face;
        bytes eyes;
        bytes expression;
        bytes accessory;
        bytes backstory;
        bytes style;
        bytes added;
        bytes removed;
        bytes net;
        bytes roleTitle;
        bytes roleText;
    }

    /**
     * @param _storage NormiesStorage: traits and original art.
     * @param _canvasStorage NormiesCanvasStorageV2: overlays, grid sizes and attached pixels (action points).
     * @param _zombie NormiesZombie, or zero.
     * @param _tables0 First SSTORE2 chunk of the table blob.
     * @param _tables1 Second SSTORE2 chunk of the table blob.
     * @param expectedTablesHash keccak256 of the whole blob, as build-tables.ts printed it.
     */
    constructor(
        INormiesStorage _storage,
        INormiesCanvasStorageV2 _canvasStorage,
        INormiesZombie _zombie,
        address _tables0,
        address _tables1,
        bytes32 expectedTablesHash
    ) {
        if (
            address(_storage) == address(0) || address(_canvasStorage) == address(0) || _tables0 == address(0)
                || _tables1 == address(0)
        ) revert ZeroAddress();
        bytes memory blob = bytes.concat(SSTORE2.read(_tables0), SSTORE2.read(_tables1));
        bytes32 actual = keccak256(blob);
        if (actual != expectedTablesHash) revert TablesHashMismatch(expectedTablesHash, actual);
        if (_u16(blob, 0) != LIST_COUNT) revert TablesLayoutMismatch(_u16(blob, 0), LIST_COUNT);
        normiesStorage = _storage;
        canvasStorage = _canvasStorage;
        zombie = _zombie;
        tables0 = _tables0;
        tables1 = _tables1;
        tablesHash = actual;
    }

    // ──────────────────────────────────────────────
    //  External views
    // ──────────────────────────────────────────────

    function generate(
        uint256 tokenId,
        PersonaInputs calldata inputs,
        PersonaOverride calldata personaOverride
    ) external view returns (Persona memory) {
        return _generate(tokenId, inputs, personaOverride);
    }

    function generateJSON(
        uint256 tokenId,
        PersonaInputs calldata inputs,
        PersonaOverride calldata personaOverride
    ) external view returns (string memory) {
        return _json(_generate(tokenId, inputs, personaOverride));
    }

    function inputsOf(uint256 tokenId, uint256 transformationCount) external view returns (PersonaInputs memory) {
        return _inputsOf(tokenId, transformationCount);
    }

    function personaOf(
        uint256 tokenId,
        uint256 transformationCount,
        PersonaOverride calldata personaOverride
    ) external view returns (Persona memory) {
        return _generate(tokenId, _inputsOf(tokenId, transformationCount), personaOverride);
    }

    function personaJSON(
        uint256 tokenId,
        uint256 transformationCount,
        PersonaOverride calldata personaOverride
    ) external view returns (string memory) {
        return _json(_generate(tokenId, _inputsOf(tokenId, transformationCount), personaOverride));
    }

    function identityOf(uint256 tokenId) external view returns (string memory name, string memory agentType) {
        _checkToken(tokenId);
        bytes8 traits = normiesStorage.getTokenTraits(tokenId);
        Ctx memory c = _ctx(tokenId);
        uint256 typeIdx = uint8(traits[T_TYPE]);
        agentType = string(_str(c, L_TRAIT_NAMES + T_TYPE, typeIdx));
        name = string(_name(c, tokenId, typeIdx));
    }

    // ──────────────────────────────────────────────
    //  On-chain inputs
    // ──────────────────────────────────────────────

    function _checkToken(uint256 tokenId) internal view {
        if (tokenId > MAX_TOKEN_ID) revert InvalidTokenId(tokenId);
        if (!normiesStorage.isTokenDataSet(tokenId)) revert TokenDataNotSet(tokenId);
    }

    function _inputsOf(uint256 tokenId, uint256 count) internal view returns (PersonaInputs memory inputs) {
        _checkToken(tokenId);
        inputs.traits = normiesStorage.getTokenTraits(tokenId);
        inputs.customized = canvasStorage.isTransformed(tokenId);
        // Same derivation as the renderer and the API: action points are the attached pixels, level = ap / 10 + 1.
        inputs.actionPoints = canvasStorage.attachedOf(tokenId);
        inputs.level = inputs.actionPoints / 10 + 1;
        inputs.transformationCount = count == COUNT_FALLBACK ? (inputs.customized ? 1 : 0) : count;
        if (inputs.customized) (inputs.hasDiff, inputs.added, inputs.removed) = _diff(tokenId);
    }

    /**
     * @dev Pixel diff between the active base (zombie or original, 40x40) and the overlay, both brought to the
     *      token's grid: added = overlay on where the base is off, removed = overlay on where the base is on. Mirrors
     *      the API's computePixelDiff, including giving up (no diff line) when a bitmap is larger than the grid. A
     *      blank canvas has no base art, so every overlay pixel on it is added.
     */
    function _diff(uint256 tokenId) internal view returns (bool ok, uint256 added, uint256 removed) {
        uint256 grid = canvasStorage.gridSize(tokenId);
        bytes memory overlay = _fit(canvasStorage.getTransformedImageData(tokenId), grid);
        if (overlay.length == 0) return (false, 0, 0);
        bytes memory base;
        if (canvasStorage.baseCleared(tokenId)) {
            base = new bytes(overlay.length);
        } else {
            bool isZombie = address(zombie) != address(0) && zombie.isZombie(tokenId);
            base = _fit(isZombie ? zombie.getZombieBitmap(tokenId) : normiesStorage.getTokenRawImageData(tokenId), grid);
            if (base.length == 0) return (false, 0, 0);
        }
        (added, removed) = _countDiff(overlay, base, grid);
        ok = true;
    }

    /// @dev A bitmap of a known grid size brought to `grid` (embedded centred), or empty when it cannot be.
    function _fit(bytes memory data, uint256 grid) internal pure returns (bytes memory) {
        uint256 from = _gridOf(data.length);
        if (from == 0 || from > grid) return "";
        return NormiesBitmap.embedCentered(data, from, grid);
    }

    function _gridOf(uint256 len) internal pure returns (uint256) {
        if (len == 200) return 40;
        if (len == 313) return 50;
        if (len == 450) return 60;
        if (len == 613) return 70;
        if (len == 800) return 80;
        return 0;
    }

    function _countDiff(
        bytes memory overlay,
        bytes memory base,
        uint256 grid
    ) internal pure returns (uint256 added, uint256 removed) {
        uint256 len = overlay.length;
        uint256 full = len >> 5;
        for (uint256 i; i < full; ++i) {
            uint256 o;
            uint256 b;
            assembly ("memory-safe") {
                o := mload(add(add(overlay, 0x20), shl(5, i)))
                b := mload(add(add(base, 0x20), shl(5, i)))
            }
            added += LibBit.popCount(o & ~b);
            removed += LibBit.popCount(o & b);
        }
        uint256 rem = len & 31;
        if (rem != 0) {
            uint256 o;
            uint256 b;
            uint256 shift = (32 - rem) << 3;
            assembly ("memory-safe") {
                o := shr(shift, mload(add(add(overlay, 0x20), shl(5, full))))
                b := shr(shift, mload(add(add(base, 0x20), shl(5, full))))
            }
            added += LibBit.popCount(o & ~b);
            removed += LibBit.popCount(o & b);
        }
        // Drop the unused low bits of the last byte (50x50 and 70x70 grids).
        uint256 pad = NormiesBitmap.paddingBits(grid);
        if (pad != 0) {
            uint256 mask = (1 << pad) - 1;
            uint256 lo = uint8(overlay[len - 1]) & mask;
            uint256 lb = uint8(base[len - 1]) & mask;
            added -= LibBit.popCount(lo & ~lb);
            removed -= LibBit.popCount(lo & lb);
        }
    }

    // ──────────────────────────────────────────────
    //  Generation (order of picks = persona.ts)
    // ──────────────────────────────────────────────

    function _generate(
        uint256 tokenId,
        PersonaInputs memory inputs,
        PersonaOverride memory ov
    ) internal view returns (Persona memory p) {
        if (tokenId > MAX_TOKEN_ID) revert InvalidTokenId(tokenId);
        Ctx memory c = _ctx(tokenId);
        uint256[8] memory tr = _traitIndices(inputs.traits);
        uint256 band = !inputs.customized ? 0 : inputs.level <= 2 ? 1 : inputs.level <= 5 ? 2 : 3;

        Vars memory v;
        v.id = bytes(tokenId.toString());
        v.level = bytes(inputs.level.toString());
        v.ap = bytes(inputs.actionPoints.toString());
        v.n = bytes(inputs.transformationCount.toString());
        bool plural = inputs.transformationCount != 1;
        v.s = plural ? bytes("s") : bytes("");
        v.es = plural ? bytes("es") : bytes("");

        p.agentType = string(_str(c, L_TRAIT_NAMES + T_TYPE, tr[T_TYPE]));
        p.name = string(_name(c, tokenId, tr[T_TYPE]));
        v.name = bytes(p.name);

        p.personalityTraits = _personality(c, tr, band);
        p.backstory = string(_backstory(c, tr[T_TYPE], inputs, v));
        p.tagline = string(_tagline(c, tr[T_TYPE], band, v));
        p.communicationStyle = string(_style(c, tr, band));
        p.quirks = _quirks(c, tr, band);
        p.greeting = string(_greeting(c, tr, band, inputs.customized, v));

        _applyOverride(p, ov);
        p.systemPrompt = string(_systemPrompt(c, tr, inputs, p, ov, v));
    }

    function _traitIndices(bytes8 traits) internal pure returns (uint256[8] memory tr) {
        for (uint256 i; i < 8; ++i) {
            tr[i] = uint8(traits[i]);
        }
    }

    /// @dev Prefix × suffix bijection over 0..9999: slot = (7919 * id + 3571) % 10000. Prefixes are capitalised.
    function _name(Ctx memory c, uint256 tokenId, uint256 typeIdx) internal pure returns (bytes memory) {
        uint256 slot = (7919 * tokenId + 3571) % 10_000;
        return bytes.concat(_str(c, L_PREFIXES, slot % 100), _str(c, L_SUFFIXES + typeIdx, slot / 100));
    }

    /// @dev Hair, face, accessory, eyes, expression, age and gender layers, the type base (pick), the band (pick).
    function _personality(Ctx memory c, uint256[8] memory tr, uint256 band) internal pure returns (string[] memory) {
        bytes memory archetypeBase = _pickStr(c, L_BASES + tr[T_TYPE]);
        bytes[] memory parts = new bytes[](9);
        parts[0] = _str(c, L_HAIR_MOD, tr[T_HAIR]);
        parts[1] = _str(c, L_FACE_MOD, tr[T_FACE]);
        parts[2] = _str(c, L_ACCESSORY_MOD, tr[T_ACCESSORY]);
        parts[3] = _str(c, L_EYES_MOD, tr[T_EYES]);
        parts[4] = _str(c, L_EXPRESSION_MOD, tr[T_EXPRESSION]);
        parts[5] = _str(c, L_AGE_MOD, tr[T_AGE]);
        parts[6] = _str(c, L_GENDER_MOD, tr[T_GENDER]);
        parts[7] = archetypeBase;
        parts[8] = _pickStr(c, L_BAND_PERSONALITY + band);
        return _nonEmpty(parts);
    }

    function _backstory(
        Ctx memory c,
        uint256 typeIdx,
        PersonaInputs memory inputs,
        Vars memory v
    ) internal pure returns (bytes memory story) {
        story = _pickFill(c, L_ORIGINS + typeIdx, v);
        if (inputs.customized) {
            story = bytes.concat(story, _pickFill(c, L_CUSTOMIZED_VARIANTS, v));
            if (inputs.level > 1) story = bytes.concat(story, _pickFill(c, L_LEVEL_VARIANTS, v));
        } else {
            story = bytes.concat(story, _pickStr(c, L_UNTOUCHED_VARIANTS));
        }
    }

    /// @dev One pick over the type's taglines followed by the band's extras.
    function _tagline(Ctx memory c, uint256 typeIdx, uint256 band, Vars memory v) internal pure returns (bytes memory) {
        uint256 baseCount = _count(c, L_TAGLINES + typeIdx);
        uint256 idx = _pick(c, baseCount + _count(c, L_TAGLINE_EXTRAS + band));
        if (idx < baseCount) return _str(c, L_TAGLINES + typeIdx, idx);
        return _fill(c, L_TAGLINE_EXTRAS + band, idx - baseCount, v);
    }

    /// @dev Eyes focus, expression tone, age pace, the type style, the band voice (pick), joined by ", ".
    function _style(Ctx memory c, uint256[8] memory tr, uint256 band) internal pure returns (bytes memory out) {
        bytes[] memory parts = new bytes[](5);
        parts[0] = _str(c, L_FOCUS_BY_EYES, tr[T_EYES]);
        parts[1] = _str(c, L_TONE_BY_EXPRESSION, tr[T_EXPRESSION]);
        parts[2] = _str(c, L_PACE_BY_AGE, tr[T_AGE]);
        parts[3] = _str(c, L_STYLES, tr[T_TYPE]);
        parts[4] = _pickStr(c, L_BAND_VOICE + band);
        DynamicBufferLib.DynamicBuffer memory buf;
        bool first = true;
        for (uint256 i; i < 5; ++i) {
            if (parts[i].length == 0) continue;
            if (!first) buf.p(", ");
            buf.p(parts[i]);
            first = false;
        }
        out = buf.data;
    }

    /// @dev Hair, face and accessory quirks, three archetype quirks drawn without replacement, the band quirk (pick).
    function _quirks(Ctx memory c, uint256[8] memory tr, uint256 band) internal pure returns (string[] memory) {
        uint256 list = L_ARCHETYPE_QUIRKS + tr[T_TYPE];
        uint256 poolLen = _count(c, list);
        uint256[] memory pool = new uint256[](poolLen);
        for (uint256 i; i < poolLen; ++i) {
            pool[i] = i;
        }
        uint256 want = poolLen < 3 ? poolLen : 3;
        bytes[] memory parts = new bytes[](4 + want);
        parts[0] = _str(c, L_HAIR_QUIRKS, tr[T_HAIR]);
        parts[1] = _str(c, L_FACE_QUIRKS, tr[T_FACE]);
        parts[2] = _str(c, L_ACCESSORY_QUIRKS, tr[T_ACCESSORY]);
        for (uint256 k; k < want; ++k) {
            uint256 j = _pick(c, poolLen);
            parts[3 + k] = _str(c, list, pool[j]);
            for (uint256 m = j; m + 1 < poolLen; ++m) {
                pool[m] = pool[m + 1];
            }
            --poolLen;
        }
        parts[3 + want] = _pickStr(c, L_BAND_QUIRKS + band);
        return _nonEmpty(parts);
    }

    /// @dev Opener (pick), expression flavor (pick), canvas flavor (pick), joined by spaces.
    function _greeting(
        Ctx memory c,
        uint256[8] memory tr,
        uint256 band,
        bool customized,
        Vars memory v
    ) internal pure returns (bytes memory) {
        bytes memory opener = _pickFill(c, L_OPENERS + tr[T_TYPE], v);
        bytes memory flavor = _pickStr(c, L_EXPRESSION_FLAVORS + tr[T_EXPRESSION]);
        bytes memory canvas =
            customized ? _pickFill(c, L_GREETING_FLAVORS + band - 1, v) : _pickStr(c, L_UNTOUCHED_FLAVORS);
        return bytes.concat(opener, " ", flavor, " ", canvas);
    }

    function _applyOverride(Persona memory p, PersonaOverride memory ov) internal pure {
        uint8 mask = ov.fieldMask;
        if (mask & PersonaFields.TAGLINE != 0) p.tagline = ov.tagline;
        if (mask & PersonaFields.BACKSTORY != 0) p.backstory = ov.backstory;
        if (mask & PersonaFields.PERSONALITY != 0) p.personalityTraits = ov.personalityTraits;
        if (mask & PersonaFields.STYLE != 0) p.communicationStyle = ov.communicationStyle;
        if (mask & PersonaFields.QUIRKS != 0) p.quirks = ov.quirks;
        if (mask & PersonaFields.GREETING != 0) p.greeting = ov.greeting;
    }

    function _systemPrompt(
        Ctx memory c,
        uint256[8] memory tr,
        PersonaInputs memory inputs,
        Persona memory p,
        PersonaOverride memory ov,
        Vars memory v
    ) internal pure returns (bytes memory) {
        v.typeName = bytes(p.agentType);
        v.gender = _str(c, L_TRAIT_NAMES + T_GENDER, tr[T_GENDER]);
        v.age = _str(c, L_TRAIT_NAMES + T_AGE, tr[T_AGE]);
        v.hair = _str(c, L_TRAIT_NAMES + T_HAIR, tr[T_HAIR]);
        v.face = _str(c, L_TRAIT_NAMES + T_FACE, tr[T_FACE]);
        v.eyes = _str(c, L_TRAIT_NAMES + T_EYES, tr[T_EYES]);
        v.expression = _str(c, L_TRAIT_NAMES + T_EXPRESSION, tr[T_EXPRESSION]);
        v.accessory = _str(c, L_TRAIT_NAMES + T_ACCESSORY, tr[T_ACCESSORY]);
        v.backstory = bytes(p.backstory);
        v.style = bytes(p.communicationStyle);

        DynamicBufferLib.DynamicBuffer memory buf;
        buf.p(_fill(c, L_PROMPT, PR_HEAD, v));
        _appendLines(c, buf, p.personalityTraits);
        buf.p(_fill(c, L_PROMPT, PR_STYLE, v));
        _appendLines(c, buf, p.quirks);
        if (inputs.customized) {
            buf.p(_fill(c, L_PROMPT, PR_HISTORY_CUSTOMIZED, v));
            if (inputs.hasDiff) {
                v.added = bytes(inputs.added.toString());
                v.removed = bytes(inputs.removed.toString());
                v.net = bytes(LibString.toString(int256(inputs.added) - int256(inputs.removed)));
                buf.p(_fill(c, L_PROMPT, PR_HISTORY_DIFF, v));
            }
        } else {
            buf.p(_str(c, L_PROMPT, PR_HISTORY_UNTOUCHED));
        }
        buf.p(_str(c, L_PROMPT, PR_RULES));
        buf.p(_str(c, L_PROMPT, PR_CONSTITUTION));
        if (ov.fieldMask & PersonaFields.ROLE != 0) {
            v.roleTitle = bytes(ov.roleTitle);
            v.roleText = bytes(ov.roleText);
            buf.p(_fill(c, L_PROMPT, PR_ROLE, v));
        }
        return buf.data;
    }

    /// @dev "- item" lines joined by "\n".
    function _appendLines(
        Ctx memory c,
        DynamicBufferLib.DynamicBuffer memory buf,
        string[] memory items
    ) internal pure {
        bytes memory bullet = _str(c, L_PROMPT, PR_LIST_ITEM);
        for (uint256 i; i < items.length; ++i) {
            if (i != 0) buf.p("\n");
            buf.p(bullet, bytes(items[i]));
        }
    }

    function _nonEmpty(bytes[] memory parts) internal pure returns (string[] memory out) {
        uint256 n;
        for (uint256 i; i < parts.length; ++i) {
            if (parts[i].length != 0) ++n;
        }
        out = new string[](n);
        uint256 j;
        for (uint256 i; i < parts.length; ++i) {
            if (parts[i].length != 0) out[j++] = string(parts[i]);
        }
    }

    // ──────────────────────────────────────────────
    //  JSON (the bytes of JSON.stringify(persona))
    // ──────────────────────────────────────────────

    function _json(Persona memory p) internal pure returns (string memory) {
        DynamicBufferLib.DynamicBuffer memory buf;
        buf.p('{"name":', _q(p.name), ',"type":', _q(p.agentType));
        buf.p(',"tagline":', _q(p.tagline), ',"backstory":', _q(p.backstory));
        buf.p(',"personalityTraits":', _qArray(p.personalityTraits));
        buf.p(',"communicationStyle":', _q(p.communicationStyle), ',"quirks":', _qArray(p.quirks));
        buf.p(',"greeting":', _q(p.greeting), ',"systemPrompt":', _q(p.systemPrompt));
        buf.p("}");
        return string(buf.data);
    }

    function _q(string memory s) internal pure returns (bytes memory) {
        return bytes(LibString.escapeJSON(s, true));
    }

    function _qArray(string[] memory items) internal pure returns (bytes memory) {
        DynamicBufferLib.DynamicBuffer memory buf;
        buf.p("[");
        for (uint256 i; i < items.length; ++i) {
            if (i != 0) buf.p(",");
            buf.p(_q(items[i]));
        }
        buf.p("]");
        return buf.data;
    }

    // ──────────────────────────────────────────────
    //  Tables
    // ──────────────────────────────────────────────

    /// @dev Loads the blob (about 32 KB) into memory and reads its header.
    function _ctx(uint256 seed) internal view returns (Ctx memory c) {
        c.t = bytes.concat(SSTORE2.read(tables0), SSTORE2.read(tables1));
        uint256 listCount = _u16(c.t, 0);
        uint256 entryCountAt = 2 + listCount * 4;
        c.entries = entryCountAt + 2;
        c.text = c.entries + _u16(c.t, entryCountAt) * 4;
        c.seed = seed;
    }

    function _u16(bytes memory b, uint256 offset) internal pure returns (uint256 value) {
        assembly ("memory-safe") {
            value := shr(240, mload(add(add(b, 0x20), offset)))
        }
    }

    function _count(Ctx memory c, uint256 list) internal pure returns (uint256) {
        return _u16(c.t, 4 + list * 4);
    }

    /// @dev Where item `index` of `list` sits in the blob. Reverts outside the list.
    function _loc(Ctx memory c, uint256 list, uint256 index) internal pure returns (uint256 offset, uint256 len) {
        if (list >= LIST_COUNT || index >= _count(c, list)) revert TableIndexOutOfRange(list, index);
        uint256 entry = c.entries + (_u16(c.t, 2 + list * 4) + index) * 4;
        offset = c.text + _u16(c.t, entry);
        len = _u16(c.t, entry + 2);
    }

    function _str(Ctx memory c, uint256 list, uint256 index) internal pure returns (bytes memory out) {
        (uint256 offset, uint256 len) = _loc(c, list, index);
        out = _slice(c.t, offset, len);
    }

    function _slice(bytes memory b, uint256 offset, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        assembly ("memory-safe") {
            mcopy(add(out, 0x20), add(add(b, 0x20), offset), len)
        }
    }

    /**
     * @dev The LCG of persona.ts: s = (s * 1664525 + 1013904223) mod 2^32, index = floor(s / (2^32 - 1) * len).
     *      The integer form floor(s * len / (2^32 - 1)) gives the same index as the JS float form for every draw a
     *      Normie id makes; build-tables and the byte-for-byte checks confirm it.
     */
    function _pick(Ctx memory c, uint256 len) internal pure returns (uint256) {
        unchecked {
            uint256 s = (c.seed * 1_664_525 + 1_013_904_223) & 0xffffffff;
            c.seed = s;
            return (s * len) / 0xffffffff;
        }
    }

    function _pickStr(Ctx memory c, uint256 list) internal pure returns (bytes memory) {
        return _str(c, list, _pick(c, _count(c, list)));
    }

    function _pickFill(Ctx memory c, uint256 list, Vars memory v) internal pure returns (bytes memory) {
        return _fill(c, list, _pick(c, _count(c, list)), v);
    }

    /// @dev Copies a template, swapping each placeholder byte for its value.
    function _fill(Ctx memory c, uint256 list, uint256 index, Vars memory v) internal pure returns (bytes memory) {
        (uint256 offset, uint256 len) = _loc(c, list, index);
        bytes memory t = c.t;
        DynamicBufferLib.DynamicBuffer memory buf;
        uint256 run = offset;
        uint256 end = offset + len;
        for (uint256 i = offset; i < end; ++i) {
            uint256 ch;
            assembly ("memory-safe") {
                ch := byte(0, mload(add(add(t, 0x20), i)))
            }
            if (ch < 0x20 && ch != 0x0a) {
                if (i > run) buf.p(_slice(t, run, i - run));
                buf.p(_var(v, ch));
                run = i + 1;
            }
        }
        if (end > run) buf.p(_slice(t, run, end - run));
        return buf.data;
    }

    function _var(Vars memory v, uint256 code) internal pure returns (bytes memory) {
        if (code == P_ID) return v.id;
        if (code == P_NAME) return v.name;
        if (code == P_LEVEL) return v.level;
        if (code == P_AP) return v.ap;
        if (code == P_N) return v.n;
        if (code == P_S) return v.s;
        if (code == P_ES) return v.es;
        if (code == P_TYPE) return v.typeName;
        if (code == P_GENDER) return v.gender;
        if (code == P_AGE) return v.age;
        if (code == P_HAIR) return v.hair;
        if (code == P_FACE) return v.face;
        if (code == P_EYES) return v.eyes;
        if (code == P_EXPRESSION) return v.expression;
        if (code == P_ACCESSORY) return v.accessory;
        if (code == P_BACKSTORY) return v.backstory;
        if (code == P_STYLE) return v.style;
        if (code == P_ADDED) return v.added;
        if (code == P_REMOVED) return v.removed;
        if (code == P_NET) return v.net;
        if (code == P_ROLE_TITLE) return v.roleTitle;
        if (code == P_ROLE_TEXT) return v.roleText;
        revert UnknownPlaceholder(code);
    }
}
