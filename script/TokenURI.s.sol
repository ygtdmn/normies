// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Script } from "forge-std/src/Script.sol";
import { Normies } from "../src/Normies.sol";
import { console2 } from "forge-std/src/console2.sol";

contract TokenURI is Script {
    function run() public view {
        address normiesAddr = vm.envAddress("NORMIES_ADDRESS");

        Normies normies = Normies(normiesAddr);

        string memory tokenURI = normies.tokenURI(464);

        console2.log(tokenURI);
    }
}
