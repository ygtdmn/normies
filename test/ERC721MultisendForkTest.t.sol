// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { console } from "forge-std/src/console.sol";
import { IERC721 } from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import { ERC721 } from "solady/tokens/ERC721.sol";
import { ERC721Multisend } from "../src/ERC721Multisend.sol";
import { MultisendEscrow, MultisendDelegateCode } from "./ERC721MultisendTest.t.sol";

interface ITransferValidatorV5 {
    struct Policy {
        uint8 rulesetId;
        uint48 listId;
        address customRuleset;
        uint8 globalOptions;
        uint16 rulesetOptions;
        uint16 tokenType;
    }

    function createList(string calldata name) external returns (uint48);
    function addAccountsToList(uint48 id, uint8 listType, address[] calldata accounts) external;
    function applyListToCollection(address collection, uint48 id) external;
    function setRulesetOfCollection(
        address collection,
        uint8 rulesetId,
        address customRuleset,
        uint8 globalOptions,
        uint16 rulesetOptions
    ) external;
    function removeAccountsFromList(uint48 id, uint8 listType, address[] calldata accounts) external;
    function listOwners(uint48 id) external view returns (address);
    function isAccountInList(uint48 id, uint8 listType, address account) external view returns (bool);
    function getCollectionSecurityPolicy(address collection) external view returns (Policy memory);
    function validateTransfer(address caller, address from, address to, uint256 tokenId) external view;
}

/// @notice Runs the multisend against the live Normies collection and its real transfer validator on a mainnet fork.
///         The Admin Safe puts Normies on a fresh list that whitelists only the multisend, keeping the collection's
///         ruleset and options as they are on chain. Skipped unless FORK_RPC_URL or API_KEY_ALCHEMY is set.
///
///         FORK_RPC_URL=<mainnet rpc> forge test --match-path test/ERC721MultisendForkTest.t.sol -vv
contract ERC721MultisendForkTest is Test {
    address constant NORMIES = 0x9Eb6E2025B64f340691e424b7fe7022fFDE12438;
    address constant ADMIN_SAFE = 0xAF8e9BDcF6463EA1f50f8f70ECF13d85a092a1Aa;
    address constant OPENSEA_CONDUIT = 0x1E0049783F008A0085193E00003D00cd54003c71;
    address constant PAYMENT_PROCESSOR = 0x9a1D00000000fC540e2000560054812452eB5366;
    uint48 constant TEAM_LIST = 42;
    uint8 constant LIST_TYPE_WHITELIST = 1;
    uint8 constant FLAG_GLOBAL_CUSTOM_LIST_SUPPLEMENTS_DEFAULT_LIST = 1 << 3;
    bytes4 constant CALLER_OR_FROM_MUST_BE_WHITELISTED = 0xe1f1d02e;

    IERC721 normies = IERC721(NORMIES);
    ITransferValidatorV5 validator;
    ERC721Multisend multisend;
    uint48 listId;
    // Common test labels like "alice" are real wallets on mainnet, some with an EIP-7702 delegation, so use unique ones.
    address alice = makeAddr("normies multisend fork test holder");
    address bob = makeAddr("normies multisend fork test receiver");
    uint256[] ids;

    function setUp() public {
        string memory rpc = vm.envOr("FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            if (bytes(vm.envOr("API_KEY_ALCHEMY", string(""))).length == 0) {
                vm.skip(true);
                return;
            }
            rpc = "mainnet";
        }
        vm.createSelectFork(rpc);
        console.log("fork block", block.number);

        (, bytes memory ret) = NORMIES.staticcall(abi.encodeWithSignature("getTransferValidator()"));
        validator = ITransferValidatorV5(abi.decode(ret, (address)));
        multisend = new ERC721Multisend();
        assertEq(alice.code.length, 0, "test holder has code on mainnet");

        // A fresh list holding only the multisend, applied by the collection owner. Ruleset and options untouched.
        address[] memory accounts = new address[](1);
        accounts[0] = address(multisend);
        vm.startPrank(ADMIN_SAFE);
        listId = validator.createList("multisend only");
        validator.addAccountsToList(listId, LIST_TYPE_WHITELIST, accounts);
        validator.applyListToCollection(NORMIES, listId);
        vm.stopPrank();

        // Collect six live Normies into a plain wallet, each with a direct transfer from its current holder.
        for (uint256 id = 100; ids.length < 6 && id < 400; id++) {
            (bool ok, bytes memory data) = NORMIES.staticcall(abi.encodeCall(IERC721.ownerOf, (id)));
            if (!ok) continue;
            address holder = abi.decode(data, (address));
            vm.prank(holder);
            (ok,) = NORMIES.call(abi.encodeCall(IERC721.transferFrom, (holder, alice, id)));
            if (ok) ids.push(id);
        }
        assertEq(ids.length, 6, "could not collect six Normies");
        vm.prank(alice);
        normies.setApprovalForAll(address(multisend), true);
    }

    function _first(uint256 count) internal view returns (uint256[] memory out) {
        out = new uint256[](count);
        for (uint256 i; i < count; i++) {
            out[i] = ids[i];
        }
    }

    function _one(uint256 id) internal pure returns (uint256[] memory out) {
        out = new uint256[](1);
        out[0] = id;
    }

    /// A plain wallet sends several Normies in one call once the multisend is whitelisted.
    function testWhitelistedMultisendSendsNormies() public {
        vm.startPrank(alice, alice);
        uint256 g = gasleft();
        normies.transferFrom(alice, bob, ids[5]);
        uint256 direct = g - gasleft();
        g = gasleft();
        multisend.sendToOne(NORMIES, bob, _first(5));
        uint256 batch = g - gasleft();
        vm.stopPrank();

        for (uint256 i; i < 6; i++) {
            assertEq(normies.ownerOf(ids[i]), bob);
        }
        console.log("one direct transferFrom (execution, cold)", direct);
        console.log("multisend of 5 (execution)", batch);
        console.log("multisend per token", batch / 5);
    }

    function testSendToManyOnNormies() public {
        address[] memory recipients = new address[](3);
        recipients[0] = bob;
        recipients[1] = makeAddr("normies multisend fork test receiver 2");
        recipients[2] = bob;
        vm.prank(alice, alice);
        multisend.sendToMany(NORMIES, recipients, _first(3));
        assertEq(normies.ownerOf(ids[0]), bob);
        assertEq(normies.ownerOf(ids[1]), recipients[1]);
        assertEq(normies.ownerOf(ids[2]), bob);
    }

    /// Without the whitelist entry the validator refuses the multisend, so a collection has to opt in.
    function testNotWhitelistedIsRefusedByTheValidator() public {
        vm.startPrank(ADMIN_SAFE);
        uint48 empty = validator.createList("empty");
        validator.applyListToCollection(NORMIES, empty);
        vm.stopPrank();

        vm.prank(alice, alice);
        vm.expectRevert(CALLER_OR_FROM_MUST_BE_WHITELISTED);
        multisend.sendToOne(NORMIES, bob, _first(2));
    }

    /// A sale contract holding a Normie cannot deliver it through the whitelisted multisend.
    function testEscrowContractCannotDeliverThroughMultisend() public {
        MultisendEscrow escrow = new MultisendEscrow();
        vm.prank(alice, alice);
        multisend.sendToOne(NORMIES, address(escrow), _one(ids[0]));
        assertEq(normies.ownerOf(ids[0]), address(escrow));
        escrow.approve(ERC721(NORMIES), address(multisend));

        vm.deal(bob, 1 ether);
        vm.prank(bob, bob);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        escrow.deliver{ value: 1 ether }(multisend, NORMIES, bob, ids[0]);
    }

    /// An EIP-7702 delegated wallet cannot sell through the whitelisted multisend.
    function testDelegatedWalletCannotSellThroughMultisend() public {
        (address seller, uint256 sellerKey) = makeAddrAndKey("normies multisend fork test seller");
        vm.prank(alice, alice);
        multisend.sendToOne(NORMIES, seller, _one(ids[0]));
        vm.prank(seller);
        normies.setApprovalForAll(address(multisend), true);

        MultisendDelegateCode code = new MultisendDelegateCode();
        vm.signAndAttachDelegation(address(code), sellerKey);
        vm.deal(bob, 1 ether);
        vm.prank(bob, bob);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        MultisendDelegateCode(seller).sell{ value: 1 ether }(multisend, NORMIES, bob, ids[0]);

        vm.prank(seller, seller);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        MultisendDelegateCode(seller).sell(multisend, NORMIES, bob, ids[0]);
    }

    /// The setup that needs no list upkeep: a list holding only the multisend, plus the option that adds the
    /// validator's default list on top. Default-list marketplaces pass, the OpenSea conduit does not, and the
    /// multisend works.
    function testOwnListSupplementingTheDefaultList() public {
        ITransferValidatorV5.Policy memory p = validator.getCollectionSecurityPolicy(NORMIES);
        vm.prank(ADMIN_SAFE);
        validator.setRulesetOfCollection(
            NORMIES,
            p.rulesetId,
            p.customRuleset,
            p.globalOptions | FLAG_GLOBAL_CUSTOM_LIST_SUPPLEMENTS_DEFAULT_LIST,
            p.rulesetOptions
        );
        assertEq(validator.getCollectionSecurityPolicy(NORMIES).listId, listId, "list changed");

        vm.startPrank(NORMIES);
        validator.validateTransfer(PAYMENT_PROCESSOR, alice, bob, ids[0]);
        validator.validateTransfer(address(multisend), alice, bob, ids[0]);
        vm.expectRevert(CALLER_OR_FROM_MUST_BE_WHITELISTED);
        validator.validateTransfer(OPENSEA_CONDUIT, alice, bob, ids[0]);
        vm.stopPrank();

        vm.prank(alice, alice);
        multisend.sendToOne(NORMIES, bob, _first(6));
        assertEq(normies.balanceOf(bob), 6);
    }

    /// Rehearses the real change on the team's own list (42): its owner takes the OpenSea conduit off the whitelist
    /// and adds the multisend. Nothing is asked of the Admin Safe while Normies stays on that list.
    function testRehearseTeamListCleanup() public {
        vm.prank(ADMIN_SAFE);
        validator.applyListToCollection(NORMIES, TEAM_LIST);

        address listOwner = validator.listOwners(TEAM_LIST);
        address[] memory accounts = new address[](1);
        vm.startPrank(listOwner);
        if (validator.isAccountInList(TEAM_LIST, LIST_TYPE_WHITELIST, OPENSEA_CONDUIT)) {
            accounts[0] = OPENSEA_CONDUIT;
            validator.removeAccountsFromList(TEAM_LIST, LIST_TYPE_WHITELIST, accounts);
        }
        accounts[0] = address(multisend);
        validator.addAccountsToList(TEAM_LIST, LIST_TYPE_WHITELIST, accounts);
        vm.stopPrank();

        vm.startPrank(NORMIES);
        validator.validateTransfer(PAYMENT_PROCESSOR, alice, bob, ids[0]);
        vm.expectRevert(CALLER_OR_FROM_MUST_BE_WHITELISTED);
        validator.validateTransfer(OPENSEA_CONDUIT, alice, bob, ids[0]);
        vm.stopPrank();

        vm.prank(alice, alice);
        multisend.sendToOne(NORMIES, bob, _first(6));
        assertEq(normies.balanceOf(bob), 6);
    }
}
