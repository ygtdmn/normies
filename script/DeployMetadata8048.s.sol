// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Script, console } from "forge-std/src/Script.sol";
import { NormiesAgentMetadata } from "../src/NormiesAgentMetadata.sol";
import { NormiesRenderer8048 } from "../src/NormiesRenderer8048.sol";
import { INormiesRenderer } from "../src/interfaces/INormiesRenderer.sol";
import { INormiesPersonaIdentity } from "../src/interfaces/INormiesPersonaIdentity.sol";

interface INormiesRendererSource {
    function rendererContract() external view returns (address);
}

/// @notice Deploys the ERC-8048 metadata contract and a renderer wrapper around the live renderer. Neither has an
///         owner. Going live is one Safe call afterwards: Normies.setRendererContract(wrapper), which also emits
///         BatchMetadataUpdate so marketplaces refresh.
///
///         NORMIES_PERSONA  NormiesPersona, for names in `context` (default none: deploy after it when it exists)
///         API_BASE         origin for endpoint[web] / endpoint[a2a] (default https://api.normies.art)
///         INNER_RENDERER   renderer to wrap (default Normies.rendererContract()). Set it to V7 when V7 replaces the
///                          art renderer while a wrapper is live: wrapping a wrapper is refused.
///         AGENT_METADATA   reuse a deployed NormiesAgentMetadata instead of deploying one
contract DeployMetadata8048 is Script {
    address internal constant MAINNET_NORMIES = 0x9Eb6E2025B64f340691e424b7fe7022fFDE12438;

    struct Config {
        address normies;
        address persona;
        string apiBase;
        address renderer;
        address metadata;
    }

    function config() public view returns (Config memory cfg) {
        cfg.normies = vm.envOr("NORMIES_ADDRESS", MAINNET_NORMIES);
        cfg.persona = vm.envOr("NORMIES_PERSONA", address(0));
        cfg.apiBase = vm.envOr("API_BASE", string("https://api.normies.art"));
        cfg.renderer = vm.envOr("INNER_RENDERER", INormiesRendererSource(cfg.normies).rendererContract());
        cfg.metadata = vm.envOr("AGENT_METADATA", address(0));
    }

    function deploy(Config memory cfg) public returns (NormiesAgentMetadata metadata, NormiesRenderer8048 wrapper) {
        metadata = cfg.metadata != address(0)
            ? NormiesAgentMetadata(cfg.metadata)
            : new NormiesAgentMetadata(cfg.normies, INormiesPersonaIdentity(cfg.persona), cfg.apiBase);
        wrapper = new NormiesRenderer8048(INormiesRenderer(cfg.renderer), address(metadata));
    }

    function run() public returns (NormiesAgentMetadata metadata, NormiesRenderer8048 wrapper) {
        Config memory cfg = config();
        vm.startBroadcast();
        (metadata, wrapper) = deploy(cfg);
        vm.stopBroadcast();

        console.log("NormiesAgentMetadata", address(metadata));
        console.log("NormiesRenderer8048", address(wrapper));
        console.log("wraps renderer", cfg.renderer);
        console.log("Safe call: Normies.setRendererContract(wrapper) on", cfg.normies);
    }
}
