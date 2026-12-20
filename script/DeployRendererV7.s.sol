// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Script, console } from "forge-std/src/Script.sol";
import { NormiesRendererV7 } from "../src/NormiesRendererV7.sol";
import { INormiesRendererV6 } from "../src/interfaces/INormiesRendererV6.sol";

interface INormiesRendererSource {
    function owner() external view returns (address);
    function rendererContract() external view returns (address);
}

/// @notice Deploys NormiesRendererV7 with the live renderer's sources and hands it to the Normies owner Safe.
///         Going live is one Safe call afterwards: Normies.setRendererContract(v7), which also emits
///         BatchMetadataUpdate so marketplaces refresh.
contract DeployRendererV7 is Script {
    function run() public returns (NormiesRendererV7 v7) {
        INormiesRendererSource normies =
            INormiesRendererSource(vm.envOr("NORMIES_ADDRESS", 0x9Eb6E2025B64f340691e424b7fe7022fFDE12438));
        INormiesRendererV6 live = INormiesRendererV6(normies.rendererContract());
        address safe = normies.owner();

        vm.startBroadcast();
        v7 = new NormiesRendererV7(live.storageContract(), live.transformStorageContract());
        if (address(live.zombieContract()) != address(0)) v7.setZombieContract(live.zombieContract());
        if (address(live.legendaryCanvasContract()) != address(0)) {
            v7.setLegendaryCanvasContract(live.legendaryCanvasContract());
        }
        v7.transferOwnership(safe);
        vm.stopBroadcast();

        console.log("NormiesRendererV7", address(v7));
        console.log("owner (Safe)", safe);
    }
}
