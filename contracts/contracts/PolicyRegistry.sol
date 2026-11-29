// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title PolicyRegistry
/// @notice Append-only log of security policy versions. Shadowfork hashes each YAML policy
///         canonically (keccak256 of sorted-key JSON) and publishes the hash here. Every
///         alert carries (policyId, version, contentHash), so anyone can check that the
///         rule that fired was published, unchanged, before the alert was raised.
/// @dev    Who verifies: an auditor or protocol user reading an incident report. When:
///         when they want proof the monitoring rules were not edited after the fact.
contract PolicyRegistry {
    struct Version {
        bytes32 contentHash;
        uint64 publishedAt;
        uint64 blockNumber;
        string uri;
    }

    /// @notice First publisher of a policyId owns it and is the only account that can add versions.
    mapping(bytes32 => address) public publisherOf;
    mapping(bytes32 => Version[]) private _versions;

    event PolicyPublished(bytes32 indexed policyId, uint64 indexed version, bytes32 contentHash, string uri, address publisher);
    event PublisherTransferred(bytes32 indexed policyId, address indexed from, address indexed to);

    error NotPublisher(bytes32 policyId, address caller);
    error EmptyHash();
    error UnchangedHash(bytes32 policyId, uint64 version);
    error ZeroAddress();

    /// @param policyId keccak256(policy name)
    /// @param contentHash keccak256(canonical JSON of the policy)
    /// @param uri where the full policy text can be fetched (repo URL, IPFS, API)
    /// @return version the new 1-based version number
    function publish(bytes32 policyId, bytes32 contentHash, string calldata uri) external returns (uint64 version) {
        if (contentHash == bytes32(0)) revert EmptyHash();
        address owner = publisherOf[policyId];
        if (owner == address(0)) {
            publisherOf[policyId] = msg.sender;
        } else if (owner != msg.sender) {
            revert NotPublisher(policyId, msg.sender);
        }
        Version[] storage vs = _versions[policyId];
        if (vs.length > 0 && vs[vs.length - 1].contentHash == contentHash) revert UnchangedHash(policyId, uint64(vs.length));
        vs.push(Version(contentHash, uint64(block.timestamp), uint64(block.number), uri));
        version = uint64(vs.length);
        emit PolicyPublished(policyId, version, contentHash, uri, msg.sender);
    }

    function transferPublisher(bytes32 policyId, address to) external {
        if (publisherOf[policyId] != msg.sender) revert NotPublisher(policyId, msg.sender);
        if (to == address(0)) revert ZeroAddress();
        publisherOf[policyId] = to;
        emit PublisherTransferred(policyId, msg.sender, to);
    }

    function versionCount(bytes32 policyId) external view returns (uint256) {
        return _versions[policyId].length;
    }

    function getVersion(bytes32 policyId, uint64 version) external view returns (Version memory) {
        return _versions[policyId][version - 1];
    }

    function latest(bytes32 policyId) external view returns (uint64 version, Version memory v) {
        Version[] storage vs = _versions[policyId];
        if (vs.length == 0) return (0, v);
        return (uint64(vs.length), vs[vs.length - 1]);
    }

    /// @notice The check an auditor runs: was this exact hash published as this version?
    function verify(bytes32 policyId, uint64 version, bytes32 contentHash) external view returns (bool) {
        Version[] storage vs = _versions[policyId];
        return version > 0 && version <= vs.length && vs[version - 1].contentHash == contentHash;
    }
}
