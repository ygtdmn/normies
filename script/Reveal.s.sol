// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Script } from "forge-std/src/Script.sol";
import { NormiesStorage } from "../src/NormiesStorage.sol";

contract Reveal is Script {
    function run() public {
        address storageAddr = vm.envAddress("STORAGE_ADDRESS");

        NormiesStorage normiesStorage = NormiesStorage(storageAddr);

        string memory revealSecret = vm.envString("REVEAL_SECRET");
        bytes32 revealHash = keccak256(abi.encodePacked(revealSecret));

        vm.startBroadcast();

        normiesStorage.setRevealHash(revealHash);

        vm.stopBroadcast();
    }
}
