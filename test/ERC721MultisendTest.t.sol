// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { console } from "forge-std/src/console.sol";
import { ERC721 } from "solady/tokens/ERC721.sol";
import { ERC721Multisend } from "../src/ERC721Multisend.sol";

contract MultisendMockNFT is ERC721 {
    function name() public pure override returns (string memory) {
        return "Mock";
    }

    function symbol() public pure override returns (string memory) {
        return "MOCK";
    }

    function tokenURI(uint256) public pure override returns (string memory) {
        return "";
    }

    function mint(address to, uint256 id) external {
        _mint(to, id);
    }
}

/// A sale contract holding a token that tries to deliver it through the multisend once it is paid.
contract MultisendEscrow {
    function approve(ERC721 nft, address operator) external {
        nft.setApprovalForAll(operator, true);
    }

    function deliver(ERC721Multisend multisend, address nft, address buyer, uint256 id) external payable {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        multisend.sendToOne(nft, buyer, ids);
    }
}

/// The same, from inside a constructor, where the contract's own code size still reads as zero.
contract MultisendConstructorEscrow {
    constructor(ERC721Multisend multisend, ERC721 nft, address buyer, uint256 id) {
        nft.setApprovalForAll(address(multisend), true);
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        multisend.sendToOne(address(nft), buyer, ids);
    }
}

/// Code a wallet could delegate to under EIP-7702: takes payment and sends in the same transaction.
contract MultisendDelegateCode {
    function sell(ERC721Multisend multisend, address nft, address buyer, uint256 id) external payable {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        multisend.sendToOne(nft, buyer, ids);
    }
}

/// A fake "collection" that, when the multisend calls it, calls the multisend again to move a real token.
contract MultisendReentrantCollection {
    ERC721Multisend immutable multisend;
    address immutable nft;
    address immutable buyer;

    constructor(ERC721Multisend multisend_, address nft_, address buyer_) {
        multisend = multisend_;
        nft = nft_;
        buyer = buyer_;
    }

    function transferFrom(address, address, uint256 id) external {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        multisend.sendToOne(nft, buyer, ids);
    }
}

contract ERC721MultisendTest is Test {
    ERC721Multisend multisend;
    MultisendMockNFT nft;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");

    function setUp() public {
        multisend = new ERC721Multisend();
        nft = new MultisendMockNFT();
        for (uint256 id = 1; id <= 10; id++) {
            nft.mint(alice, id);
        }
        vm.prank(alice);
        nft.setApprovalForAll(address(multisend), true);
    }

    function _ids(uint256 from, uint256 count) internal pure returns (uint256[] memory ids) {
        ids = new uint256[](count);
        for (uint256 i; i < count; i++) {
            ids[i] = from + i;
        }
    }

    // ----------------------------------------------------------------------------------------------------------------
    // Sending
    // ----------------------------------------------------------------------------------------------------------------

    function testSendToOne() public {
        vm.prank(alice, alice);
        multisend.sendToOne(address(nft), bob, _ids(1, 10));
        for (uint256 id = 1; id <= 10; id++) {
            assertEq(nft.ownerOf(id), bob);
        }
        assertEq(nft.balanceOf(alice), 0);
    }

    function testSendToMany() public {
        address[] memory recipients = new address[](3);
        recipients[0] = bob;
        recipients[1] = carol;
        recipients[2] = bob;
        vm.prank(alice, alice);
        multisend.sendToMany(address(nft), recipients, _ids(4, 3));
        assertEq(nft.ownerOf(4), bob);
        assertEq(nft.ownerOf(5), carol);
        assertEq(nft.ownerOf(6), bob);
        assertEq(nft.balanceOf(alice), 7);
    }

    function testEmptyListsDoNothing() public {
        vm.startPrank(alice, alice);
        multisend.sendToOne(address(nft), bob, new uint256[](0));
        multisend.sendToMany(address(nft), new address[](0), new uint256[](0));
        vm.stopPrank();
        assertEq(nft.balanceOf(alice), 10);
    }

    function testFuzzSendToMany(uint8 count, uint256 seed) public {
        uint256 n = bound(count, 0, 10);
        address[] memory recipients = new address[](n);
        for (uint256 i; i < n; i++) {
            recipients[i] = address(uint160(uint256(keccak256(abi.encode(seed, i))) | 1));
        }
        vm.prank(alice, alice);
        multisend.sendToMany(address(nft), recipients, _ids(1, n));
        for (uint256 i; i < n; i++) {
            assertEq(nft.ownerOf(1 + i), recipients[i]);
        }
        for (uint256 id = n + 1; id <= 10; id++) {
            assertEq(nft.ownerOf(id), alice);
        }
    }

    /// Junk in the unused high bits of a recipient is ignored, not passed on to the collection.
    function testSendToManyIgnoresHighBitsOfRecipient() public {
        bytes memory data =
            abi.encodeWithSelector(ERC721Multisend.sendToMany.selector, address(nft), new address[](1), _ids(1, 1));
        // The recipient is the word right after the recipients array length.
        uint256 dirty = (uint256(0xdead) << 160) | uint160(bob);
        assembly {
            mstore(add(data, add(0x20, add(0x04, 0x80))), dirty)
        }
        vm.prank(alice, alice);
        (bool ok,) = address(multisend).call(data);
        assertTrue(ok);
        assertEq(nft.ownerOf(1), bob);
    }

    // ----------------------------------------------------------------------------------------------------------------
    // Input checks
    // ----------------------------------------------------------------------------------------------------------------

    function testLengthMismatchReverts() public {
        vm.prank(alice, alice);
        vm.expectRevert(ERC721Multisend.LengthMismatch.selector);
        multisend.sendToMany(address(nft), new address[](2), _ids(1, 3));
    }

    function testCollectionWithoutCodeReverts() public {
        vm.startPrank(alice, alice);
        vm.expectRevert(ERC721Multisend.NotAContract.selector);
        multisend.sendToOne(makeAddr("nothing here"), bob, _ids(1, 1));
        vm.expectRevert(ERC721Multisend.NotAContract.selector);
        multisend.sendToMany(makeAddr("nothing here"), new address[](1), _ids(1, 1));
        vm.stopPrank();
    }

    /// One bad token undoes the whole batch, and the collection's own error is passed through.
    function testOneFailingTransferRevertsTheWholeBatch() public {
        nft.mint(bob, 99);
        uint256[] memory ids = _ids(1, 3);
        ids[2] = 99;
        vm.prank(alice, alice);
        vm.expectRevert(ERC721.TransferFromIncorrectOwner.selector);
        multisend.sendToOne(address(nft), carol, ids);
        assertEq(nft.ownerOf(1), alice);
        assertEq(nft.ownerOf(2), alice);
    }

    function testWithoutApprovalReverts() public {
        nft.mint(bob, 99);
        vm.prank(bob, bob);
        vm.expectRevert(ERC721.NotOwnerNorApproved.selector);
        multisend.sendToOne(address(nft), carol, _ids(99, 1));
    }

    // ----------------------------------------------------------------------------------------------------------------
    // Nobody can use it to settle a sale
    // ----------------------------------------------------------------------------------------------------------------

    /// Alice's approval of the multisend is useless to everyone else: tokens only move from the caller.
    function testApprovalCannotBeUsedByAnotherWallet() public {
        vm.prank(bob, bob);
        vm.expectRevert(ERC721.TransferFromIncorrectOwner.selector);
        multisend.sendToOne(address(nft), bob, _ids(1, 1));

        address[] memory recipients = new address[](1);
        recipients[0] = bob;
        vm.prank(bob, bob);
        vm.expectRevert(ERC721.TransferFromIncorrectOwner.selector);
        multisend.sendToMany(address(nft), recipients, _ids(1, 1));
    }

    /// A contract that holds a token cannot send it through the multisend, whoever started the transaction.
    function testContractCallerReverts() public {
        MultisendEscrow escrow = new MultisendEscrow();
        nft.mint(address(escrow), 50);
        escrow.approve(nft, address(multisend));

        vm.deal(bob, 1 ether);
        vm.prank(bob, bob);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        escrow.deliver{ value: 1 ether }(multisend, address(nft), bob, 50);
    }

    /// A token parked at an address that a contract is later deployed to cannot be sent from that contract's
    /// constructor, where its code size is still zero.
    function testConstructorCallerReverts() public {
        address future = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        nft.mint(future, 60);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        new MultisendConstructorEscrow(multisend, nft, bob, 60);
    }

    /// A wallet that sends the transaction but passes through another contract first is not the direct caller.
    function testCallerThatIsNotTxOriginReverts() public {
        vm.prank(alice, bob);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        multisend.sendToOne(address(nft), bob, _ids(1, 1));
    }

    /// An EIP-7702 delegated wallet is refused both ways: when a buyer calls into its code, and when it sends the
    /// transaction to itself (caller == tx.origin, but it has code).
    function testDelegatedWalletReverts() public {
        (address seller, uint256 sellerKey) = makeAddrAndKey("seller");
        nft.mint(seller, 70);
        vm.prank(seller);
        nft.setApprovalForAll(address(multisend), true);
        MultisendDelegateCode code = new MultisendDelegateCode();

        // The buyer sends the transaction and pays; the seller's delegated code tries to deliver.
        vm.signAndAttachDelegation(address(code), sellerKey);
        assertEq(seller.code.length, 23);
        vm.deal(bob, 1 ether);
        vm.prank(bob, bob);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        MultisendDelegateCode(seller).sell{ value: 1 ether }(multisend, address(nft), bob, 70);

        // The seller sends the transaction to its own delegated code.
        vm.prank(seller, seller);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        MultisendDelegateCode(seller).sell(multisend, address(nft), bob, 70);

        // And calls the multisend directly while delegated.
        vm.prank(seller, seller);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        multisend.sendToOne(address(nft), bob, _ids(70, 1));
        assertEq(nft.ownerOf(70), seller);
    }

    /// A fake collection cannot use its turn inside a batch to move a real token.
    function testFakeCollectionCannotReenter() public {
        MultisendReentrantCollection fake = new MultisendReentrantCollection(multisend, address(nft), bob);
        vm.prank(alice, alice);
        vm.expectRevert(ERC721Multisend.OnlyPlainWallet.selector);
        multisend.sendToOne(address(fake), bob, _ids(1, 1));
    }

    /// The contract takes no ether and has no other entry point.
    function testTakesNoEtherAndHasNoFallback() public {
        vm.deal(alice, 1 ether);
        vm.startPrank(alice, alice);
        (bool ok,) = address(multisend).call{ value: 1 }("");
        assertFalse(ok);
        (ok,) = address(multisend).call(abi.encodeWithSignature("anything()"));
        assertFalse(ok);
        (ok,) = address(multisend).call{ value: 1 }(
            abi.encodeCall(ERC721Multisend.sendToOne, (address(nft), bob, _ids(1, 1)))
        );
        assertFalse(ok);
        vm.stopPrank();
    }

    // ----------------------------------------------------------------------------------------------------------------
    // Gas
    // ----------------------------------------------------------------------------------------------------------------

    /// Prints what the multisend adds on top of the collection's own transfer cost, per token.
    function testGasOverheadPerToken() public {
        for (uint256 id = 100; id < 300; id++) {
            nft.mint(alice, id);
        }
        vm.startPrank(alice, alice);
        uint256 g = gasleft();
        multisend.sendToOne(address(nft), bob, _ids(100, 1));
        uint256 one = g - gasleft();
        g = gasleft();
        multisend.sendToOne(address(nft), bob, _ids(101, 101));
        uint256 many = g - gasleft();
        g = gasleft();
        nft.transferFrom(alice, bob, 250);
        uint256 direct = g - gasleft();
        vm.stopPrank();
        console.log("direct transferFrom (execution)", direct);
        console.log("multisend, per extra token", (many - one) / 100);
    }
}
