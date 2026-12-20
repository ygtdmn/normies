// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

/// @notice ERC-8048 onchain metadata: a string-keyed bytes store per token. Interface id 0xdf670be1.
interface IERC8048Metadata {
    /// @notice Emitted whenever the value metadata(tokenId, key) returns changes.
    event MetadataSet(uint256 indexed tokenId, string indexed indexedKey, string key, bytes value);

    /// @notice The value of `key` for `tokenId`; empty bytes when the key is unset.
    function metadata(uint256 tokenId, string calldata key) external view returns (bytes memory);
}
