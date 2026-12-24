// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title VibeShare URL Tracker
/// @notice A minimal public registry of comma-separated URL lists, keyed by the
///         Ethereum address that publishes them.
/// @dev The record belongs only to `msg.sender`: there is no owner, admin or
///      operator who can edit another account's entry. Addresses are derived
///      from secp256k1 public keys (as MetaMask and other wallets do); the
///      record is tied to that address. To move to a new key, use a new
///      address and call `lockEdits()` on the old one.
///
///      Privacy and trust:
///      - Everything stored here is public and permanent. Do not put secrets or
///        private URLs in the list.
///      - This contract proves only that a key holder published the URLs at a
///        time. It does not prove who controls the URL's content; clients still
///        verify the node's signed identity/info and content hashes.
///
///      ETH: no function is payable, there is no receive/fallback, and the
///      contract never holds or transfers ETH. Only the transaction gas is
///      spent when calling `setUrls` or `lockEdits`.
///
///      Locking: `lockEdits()` is irreversible. It stops every future update
///      for the caller's address, which is how an operator eliminates that
///      address's edit power if its key is exposed or compromised.
contract UrlTracker {
    struct Entry {
        /// The last comma-separated URL list this address stored (may be empty).
        string urls;
        /// Block timestamp (Unix seconds) of the last `setUrls`; 0 if never set.
        uint64 updatedAt;
        /// True after `lockEdits()`; no further changes are possible for this address.
        bool locked;
    }

    mapping(address => Entry) private entries;

    /// @notice Emitted whenever an address replaces its URL list.
    /// @param account The address whose entry changed.
    /// @param urls The comma-separated URL string now stored.
    /// @param updatedAt The block timestamp (Unix seconds) of this update.
    event UrlsUpdated(address indexed account, string urls, uint64 updatedAt);

    /// @notice Emitted when an address permanently locks its entry.
    /// @param account The address whose entry was locked.
    event EditLocked(address indexed account);

    /// @notice Replace the caller's own comma-separated URL list.
    /// @dev Only writes `msg.sender`'s record. The contract does not validate or
    ///      fetch the URLs; it stores the string verbatim. Reverts once locked.
    ///      Pays no ETH and accepts no ETH.
    /// @param commaSeparatedUrls URLs (normally http(s) origin URLs) separated by commas.
    function setUrls(string calldata commaSeparatedUrls) external {
        Entry storage entry = entries[msg.sender];
        require(!entry.locked, "UrlTracker: edits are locked");
        entry.urls = commaSeparatedUrls;
        entry.updatedAt = uint64(block.timestamp);
        emit UrlsUpdated(msg.sender, commaSeparatedUrls, entry.updatedAt);
    }

    /// @notice Permanently disable future `setUrls` calls for the caller's address.
    /// @dev Irreversible: once locked, the record can never be changed. There is
    ///      no unlock function and no admin override. Reverts if already locked.
    function lockEdits() external {
        Entry storage entry = entries[msg.sender];
        require(!entry.locked, "UrlTracker: edits are locked");
        entry.locked = true;
        emit EditLocked(msg.sender);
    }

    /// @notice Read one address's current record.
    /// @param account The address that owns the record (the address that wrote it).
    /// @return urls The comma-separated URL string (empty if never set).
    /// @return updatedAt Block timestamp (Unix seconds) of the last update, or 0.
    /// @return locked True if the address has called `lockEdits()`.
    function getEntry(address account) external view returns (string memory urls, uint64 updatedAt, bool locked) {
        Entry storage entry = entries[account];
        return (entry.urls, entry.updatedAt, entry.locked);
    }
}
