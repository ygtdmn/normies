// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { console } from "forge-std/src/console.sol";
import { IERC721 } from "@openzeppelin/contracts/token/ERC721/IERC721.sol";

interface ITransferValidatorLists {
    struct Policy {
        uint8 rulesetId;
        uint48 listId;
        address customRuleset;
        uint8 globalOptions;
        uint16 rulesetOptions;
        uint16 tokenType;
    }

    function listOwners(uint48 id) external view returns (address);
    function isAccountInList(uint48 id, uint8 listType, address account) external view returns (bool);
    function getCollectionSecurityPolicy(address collection) external view returns (Policy memory);
    function validateTransfer(address caller, address from, address to, uint256 tokenId) external view;
}

interface ITacitShop {
    struct Listing {
        address collection;
        uint256 tokenId;
        address seller;
        uint256 priceTac;
        uint256 priceEth;
        bytes32 tacCommit;
        bytes32 ethCommit;
        address payTo;
        uint64 expiry;
        uint256 nonce;
    }

    function allowed(address collection) external view returns (bool);
    function listingId(Listing calldata l) external view returns (bytes32);
    function feeOn(uint256 price) external view returns (uint256);
    function buy(Listing calldata l, bytes calldata sig, address recipient) external payable;
}

/// A contract wallet on the buying side. transferFrom does not call it back, so it holds nothing special.
contract TacitBuyerContract { }

/// @notice Runs the Admin Safe batch in test/fixtures/tacit-shop-whitelist-safe-batch.json against the live Normies
///         collection and its transfer validator on a mainnet fork, then has the Tacit shop deliver Normies the way a
///         purchase does: transferFrom(seller, buyer, id) with the shop as caller, and runs a signed `buy` end to end. Skipped unless FORK_RPC_URL or
///         API_KEY_ALCHEMY is set.
///
///         FORK_RPC_URL=<mainnet rpc> forge test --match-path test/TacitShopWhitelistForkTest.t.sol -vv
contract TacitShopWhitelistForkTest is Test {
    address constant NORMIES = 0x9Eb6E2025B64f340691e424b7fe7022fFDE12438;
    address constant VALIDATOR = 0x721C008fdff27BF06E7E123956E2Fe03B63342e3;
    address constant ADMIN_SAFE = 0xAF8e9BDcF6463EA1f50f8f70ECF13d85a092a1Aa;
    address constant TACIT_SHOP = 0x0000000000013C24454E1172517f8aEa9856711f;
    uint48 constant NORMIES_LIST = 181;
    uint8 constant LIST_TYPE_WHITELIST = 1;
    string constant BATCH = "test/fixtures/tacit-shop-whitelist-safe-batch.json";

    IERC721 normies = IERC721(NORMIES);
    ITransferValidatorLists validator = ITransferValidatorLists(VALIDATOR);
    // Common test labels like "alice" are real wallets on mainnet, some with an EIP-7702 delegation, so use unique ones.
    address seller;
    uint256 sellerKey;
    address buyer = makeAddr("normies tacit fork test buyer");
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
        (seller, sellerKey) = makeAddrAndKey("normies tacit fork test seller");
        assertEq(seller.code.length, 0, "test seller has code on mainnet");

        // Collect three live Normies into a plain wallet, each with a direct transfer from its current holder.
        for (uint256 id = 100; ids.length < 3 && id < 400; id++) {
            (bool ok, bytes memory data) = NORMIES.staticcall(abi.encodeCall(IERC721.ownerOf, (id)));
            if (!ok) continue;
            address holder = abi.decode(data, (address));
            vm.prank(holder);
            (ok,) = NORMIES.call(abi.encodeCall(IERC721.transferFrom, (holder, seller, id)));
            if (ok) ids.push(id);
        }
        assertEq(ids.length, 3, "could not collect three Normies");

        // Listing on Tacit: the seller approves the shop.
        vm.prank(seller);
        normies.setApprovalForAll(TACIT_SHOP, true);
    }

    /// The facts the batch relies on: Normies uses this validator and list 181, the Admin Safe owns that list, and
    /// the shop is not on it yet. If this fails on a later block, the batch is out of date.
    function testBatchTargetsTheListNormiesUses() public view {
        (, bytes memory ret) = NORMIES.staticcall(abi.encodeWithSignature("getTransferValidator()"));
        assertEq(abi.decode(ret, (address)), VALIDATOR, "validator");
        assertEq(validator.getCollectionSecurityPolicy(NORMIES).listId, NORMIES_LIST, "list id");
        assertEq(validator.listOwners(NORMIES_LIST), ADMIN_SAFE, "list owner");
        assertFalse(validator.isAccountInList(NORMIES_LIST, LIST_TYPE_WHITELIST, TACIT_SHOP), "already listed");
        assertGt(TACIT_SHOP.code.length, 0, "shop has no code");
    }

    /// Today the shop can be approved, but its delivery reverts: a Tacit buy cannot complete.
    function testShopDeliveryRevertsBeforeTheBatch() public {
        vm.prank(TACIT_SHOP);
        vm.expectRevert();
        normies.transferFrom(seller, buyer, ids[0]);
        assertEq(normies.ownerOf(ids[0]), seller);
    }

    /// After the Safe executes the batch file, the shop delivers to a plain wallet, a fresh address and a contract.
    function testBatchLetsTheShopDeliver() public {
        _executeBatch();
        assertTrue(validator.isAccountInList(NORMIES_LIST, LIST_TYPE_WHITELIST, TACIT_SHOP), "shop not listed");
        assertEq(validator.getCollectionSecurityPolicy(NORMIES).listId, NORMIES_LIST, "list changed");

        address contractBuyer = address(new TacitBuyerContract());
        address fresh = address(uint160(uint256(keccak256("normies tacit fork test fresh"))));

        vm.startPrank(TACIT_SHOP);
        normies.transferFrom(seller, buyer, ids[0]);
        normies.transferFrom(seller, fresh, ids[1]);
        normies.transferFrom(seller, contractBuyer, ids[2]);
        vm.stopPrank();

        assertEq(normies.ownerOf(ids[0]), buyer);
        assertEq(normies.ownerOf(ids[1]), fresh);
        assertEq(normies.ownerOf(ids[2]), contractBuyer);
    }

    /// The batch only adds the shop: an operator that was refused before is still refused after.
    function testBatchOpensNothingElse() public {
        address other = address(new TacitBuyerContract());
        vm.prank(seller);
        normies.setApprovalForAll(other, true);

        vm.prank(NORMIES);
        vm.expectRevert();
        validator.validateTransfer(other, seller, buyer, ids[0]);

        _executeBatch();

        vm.prank(NORMIES);
        vm.expectRevert();
        validator.validateTransfer(other, seller, buyer, ids[0]);
        vm.prank(NORMIES);
        validator.validateTransfer(TACIT_SHOP, seller, buyer, ids[0]);
    }

    /// A real Tacit purchase in public ETH: the seller signs a listing, the buyer calls `buy`, the shop delivers the
    /// Normie and pays the seller the price less Tacit's fee. Before the batch the same purchase reverts.
    function testFullPurchaseWithEth() public {
        ITacitShop shop = ITacitShop(TACIT_SHOP);
        assertTrue(shop.allowed(NORMIES), "Normies not allowed on the shop");
        uint256 price = 0.5 ether;
        (ITacitShop.Listing memory l, bytes memory sig) = _signedListing(ids[0], price);
        vm.deal(buyer, price);

        vm.prank(buyer);
        vm.expectRevert();
        shop.buy{ value: price }(l, sig, buyer);

        _executeBatch();

        (, bytes memory ret) =
            NORMIES.staticcall(abi.encodeWithSignature("royaltyInfo(uint256,uint256)", ids[0], price));
        (address royaltyReceiver, uint256 royalty) = abi.decode(ret, (address, uint256));
        uint256 sellerBefore = seller.balance;
        uint256 royaltyBefore = royaltyReceiver.balance;
        uint256 fee = shop.feeOn(price);

        vm.prank(buyer);
        shop.buy{ value: price }(l, sig, buyer);

        assertEq(normies.ownerOf(ids[0]), buyer, "not delivered");
        assertEq(seller.balance - sellerBefore, price - fee, "seller proceeds");
        // The shop pays no ERC-2981 royalty: the Normies royalty receiver gets nothing from the sale.
        console.log("royalty Normies asks for", royalty);
        console.log("royalty receiver got", royaltyReceiver.balance - royaltyBefore);
        assertEq(royaltyReceiver.balance, royaltyBefore, "royalty paid");
    }

    /// A listing paid out in public to the seller (no pool commitments), good for a day, signed with the seller's key.
    function _signedListing(
        uint256 id,
        uint256 priceEth
    ) internal view returns (ITacitShop.Listing memory l, bytes memory sig) {
        l = ITacitShop.Listing({
            collection: NORMIES,
            tokenId: id,
            seller: seller,
            priceTac: 0,
            priceEth: priceEth,
            tacCommit: 0,
            ethCommit: 0,
            payTo: seller,
            expiry: uint64(block.timestamp + 1 days),
            nonce: 0
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sellerKey, ITacitShop(TACIT_SHOP).listingId(l));
        sig = abi.encodePacked(r, s, v);
    }

    /// Sends every transaction in the Safe Transaction Builder file as the Admin Safe.
    function _executeBatch() internal {
        string memory json = vm.readFile(BATCH);
        assertEq(vm.parseJsonString(json, ".chainId"), "1", "chain");
        assertEq(vm.parseJsonAddress(json, ".meta.createdFromSafeAddress"), ADMIN_SAFE, "safe");
        for (uint256 i;; i++) {
            string memory key = string.concat(".transactions[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, key)) break;
            address to = vm.parseJsonAddress(json, string.concat(key, ".to"));
            uint256 value = vm.parseJsonUint(json, string.concat(key, ".value"));
            bytes memory data = vm.parseJsonBytes(json, string.concat(key, ".data"));
            vm.prank(ADMIN_SAFE);
            (bool ok, bytes memory ret) = to.call{ value: value }(data);
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
    }
}
