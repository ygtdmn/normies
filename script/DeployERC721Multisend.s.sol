// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Script } from "forge-std/src/Script.sol";
import { console } from "forge-std/src/console.sol";
import { ERC721Multisend } from "../src/ERC721Multisend.sol";

/**
 * @notice Deploys the ERC721 multisend through the CREATE2 deployer, so it lands at the same address on every chain
 *         and from any deployer wallet. The contract has no owner and no constructor arguments.
 *
 *         forge script script/DeployERC721Multisend.s.sol --rpc-url mainnet --broadcast --verify --ledger
 *
 *         Then, for a collection to use it: the owner of the collection's transfer whitelist adds the deployed
 *         address with `addAccountsToList(<list id>, 1, [<deployed address>])` on the transfer validator. Rehearse it
 *         on a fork with test/ERC721MultisendForkTest.t.sol.
 */
contract DeployERC721Multisend is Script {
    bytes32 internal constant SALT = bytes32(0);

    function run() public returns (ERC721Multisend multisend) {
        vm.startBroadcast();
        multisend = new ERC721Multisend{ salt: SALT }();
        vm.stopBroadcast();

        console.log("ERC721Multisend", address(multisend));
    }
}
