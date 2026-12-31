// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

/**
 * @title ERC721Multisend
 * @author Yigit Duman (https://x.com/yigitduman)
 * @notice Sends tokens from one ERC721 collection in a single transaction. Before sending, approve this contract
 *         on the collection with `setApprovalForAll`.
 * @dev Every transfer takes tokens from the wallet that sent the transaction. That wallet must call this contract
 *      directly and have no code. The direct-call check also rejects contracts under construction, whose code size
 *      is still zero. The code check rejects wallets with an EIP-7702 delegation.
 *
 *      The caller checks keep sale contracts and delegated wallets from delivering tokens through a whitelisted
 *      multisend. The batch sends no ETH and uses `transferFrom`, which skips the standard ERC721 receiver hook.
 *      The contract has no owner, storage, or upgrade path.
 *
 *      An ERC721C validator sees this contract as the operator. Whitelisting it can therefore let plain wallets
 *      send tokens even if the collection blocks direct wallet-to-wallet transfers. Receiver and frozen-account
 *      rules still apply.
 */
contract ERC721Multisend {
    /// @notice The caller is a contract, an EIP-7702 delegated wallet, or not the sender of the transaction.
    error OnlyPlainWallet();
    /// @notice There is no contract at the collection address.
    error NotAContract();
    /// @notice The recipient and token id lists have different lengths.
    error LengthMismatch();

    /// @dev `transferFrom(address,address,uint256)` selector in the first four bytes of a 32-byte word.
    uint256 private constant _TRANSFER_FROM = 0x23b872dd00000000000000000000000000000000000000000000000000000000;

    /// @notice Sends all listed token IDs from the caller to one recipient. If any transfer fails, the batch reverts.
    function sendToOne(address collection, address to, uint256[] calldata ids) external {
        _check(collection);
        // Build transferFrom calldata in temporary memory. The four-byte selector is followed by three 32-byte
        // arguments. Reuse the selector and both addresses, and replace the token ID on each call.
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, _TRANSFER_FROM)
            mstore(add(m, 0x04), caller())
            mstore(add(m, 0x24), to)
            // Walk the token IDs one 32-byte calldata word at a time.
            let end := add(ids.offset, shl(5, ids.length))
            for { let p := ids.offset } lt(p, end) { p := add(p, 0x20) } {
                mstore(add(m, 0x44), calldataload(p))
                // Ignore return data on success. If the call fails, forward the collection's revert data.
                if iszero(call(gas(), collection, 0, m, 0x64, 0x00, 0x00)) {
                    returndatacopy(m, 0x00, returndatasize())
                    revert(m, returndatasize())
                }
            }
        }
    }

    /// @notice Sends each of the caller's token IDs to the recipient at the same index. If any transfer fails, the
    ///         batch reverts.
    function sendToMany(address collection, address[] calldata recipients, uint256[] calldata ids) external {
        _check(collection);
        if (recipients.length != ids.length) revert LengthMismatch();
        // Reuse the transferFrom selector and sender in temporary memory. Read each recipient and its matching
        // token ID directly from calldata to fill the other two arguments.
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, _TRANSFER_FROM)
            mstore(add(m, 0x04), caller())
            // Add this offset to a recipient's calldata position to find the token ID at the same index.
            let toId := sub(ids.offset, recipients.offset)
            let end := add(recipients.offset, shl(5, recipients.length))
            for { let p := recipients.offset } lt(p, end) { p := add(p, 0x20) } {
                // Clear the upper 96 bits of the recipient word to encode a 160-bit address.
                mstore(add(m, 0x24), shr(96, shl(96, calldataload(p))))
                mstore(add(m, 0x44), calldataload(add(p, toId)))
                // Ignore return data on success. If the call fails, forward the collection's revert data.
                if iszero(call(gas(), collection, 0, m, 0x64, 0x00, 0x00)) {
                    returndatacopy(m, 0x00, returndatasize())
                    revert(m, returndatasize())
                }
            }
        }
    }

    /// @dev Require a direct wallet call and a collection with code. A low-level call to an address with no code can
    ///      otherwise report success.
    function _check(address collection) private view {
        if (msg.sender != tx.origin || msg.sender.code.length != 0) revert OnlyPlainWallet();
        if (collection.code.length == 0) revert NotAContract();
    }
}
