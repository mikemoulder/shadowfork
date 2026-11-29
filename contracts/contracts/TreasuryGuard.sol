// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title TreasuryGuard
/// @notice Opt-in, on-chain spending rules for a protected contract (a treasury, a vault).
///         The protected contract asks `check()` before moving funds. Off-chain alerts can
///         never stop a finalized transaction; this can, because it runs inside it.
///
///         Separation of powers:
///           owner     (a multisig)  sets limits, allowlists, guardians, and is the only one who can unpause
///           guardian  (Shadowfork)    can pause a protected account. Nothing else. It cannot move funds,
///                                   raise limits or unpause, so a leaked guardian key can only freeze.
///           account   (the vault)   calls check(); limits are tracked per account and per token
contract TreasuryGuard is Ownable2Step {
    struct Limits {
        uint128 maxPerTx; // 0 = no per-tx cap
        uint128 dailyLimit; // 0 = no daily cap
        bool allowlistOnly; // if true, recipients must be allowlisted
        bool configured;
    }

    struct Window {
        uint64 day; // block.timestamp / 1 days
        uint128 spent;
    }

    bytes32 public constant REASON_PAUSED = "PAUSED";
    bytes32 public constant REASON_NOT_CONFIGURED = "NOT_CONFIGURED";
    bytes32 public constant REASON_PER_TX = "PER_TX_LIMIT";
    bytes32 public constant REASON_DAILY = "DAILY_LIMIT";
    bytes32 public constant REASON_RECIPIENT = "RECIPIENT_NOT_ALLOWED";

    mapping(address => bool) public isGuardian;
    mapping(address account => bool) public paused;
    mapping(address account => mapping(address token => Limits)) public limits;
    mapping(address account => mapping(address token => Window)) public windows;
    mapping(address account => mapping(address to => bool)) public allowedRecipient;
    /// @notice Hash of the Shadowfork policy these limits implement (see PolicyRegistry).
    mapping(address account => bytes32) public policyHash;

    event LimitsSet(address indexed account, address indexed token, uint128 maxPerTx, uint128 dailyLimit, bool allowlistOnly, bytes32 policyHash);
    event RecipientSet(address indexed account, address indexed to, bool allowed);
    event GuardianSet(address indexed guardian, bool enabled);
    event GuardPaused(address indexed account, address indexed by, bytes32 alertId);
    event GuardUnpaused(address indexed account, address indexed by);
    event Spent(address indexed account, address indexed token, address indexed to, uint256 amount, uint128 spentToday);

    error NotGuardian(address caller);
    error AmountTooLarge();

    constructor(address initialOwner) Ownable(initialOwner) {}

    modifier onlyGuardianOrOwner() {
        if (!isGuardian[msg.sender] && msg.sender != owner()) revert NotGuardian(msg.sender);
        _;
    }

    // ── owner configuration ──

    function setGuardian(address guardian, bool enabled) external onlyOwner {
        isGuardian[guardian] = enabled;
        emit GuardianSet(guardian, enabled);
    }

    /// @param token address(0) for the native coin
    function setLimits(address account, address token, uint128 maxPerTx, uint128 dailyLimit, bool allowlistOnly, bytes32 policy) external onlyOwner {
        limits[account][token] = Limits(maxPerTx, dailyLimit, allowlistOnly, true);
        policyHash[account] = policy;
        emit LimitsSet(account, token, maxPerTx, dailyLimit, allowlistOnly, policy);
    }

    function setRecipient(address account, address to, bool allowed) external onlyOwner {
        allowedRecipient[account][to] = allowed;
        emit RecipientSet(account, to, allowed);
    }

    function unpause(address account) external onlyOwner {
        paused[account] = false;
        emit GuardUnpaused(account, msg.sender);
    }

    // ── guardian: the circuit breaker ──

    /// @param alertId the Shadowfork alert that justified the pause, for the incident record
    function pause(address account, bytes32 alertId) external onlyGuardianOrOwner {
        paused[account] = true;
        emit GuardPaused(account, msg.sender, alertId);
    }

    // ── protected account ──

    /// @notice Called by the protected account before it sends `amount` of `token` to `to`.
    ///         Records the spend when allowed. Never reverts on a policy violation; it returns
    ///         the reason so the caller can emit it on-chain before refusing (see GuardedVault).
    function check(address token, address to, uint256 amount) external returns (bool ok, bytes32 reason) {
        address account = msg.sender;
        (ok, reason) = _evaluate(account, token, to, amount);
        if (!ok) return (ok, reason);
        Limits memory l = limits[account][token];
        if (l.dailyLimit != 0) {
            Window storage w = windows[account][token];
            uint64 today = uint64(block.timestamp / 1 days);
            if (w.day != today) {
                w.day = today;
                w.spent = 0;
            }
            w.spent += uint128(amount);
            emit Spent(account, token, to, amount, w.spent);
        } else {
            emit Spent(account, token, to, amount, 0);
        }
    }

    /// @notice Dry run of check() for UIs and simulations. Does not record anything.
    function preview(address account, address token, address to, uint256 amount) external view returns (bool ok, bytes32 reason) {
        return _evaluate(account, token, to, amount);
    }

    function remainingToday(address account, address token) external view returns (uint256) {
        Limits memory l = limits[account][token];
        if (l.dailyLimit == 0) return type(uint256).max;
        Window memory w = windows[account][token];
        uint128 spent = w.day == uint64(block.timestamp / 1 days) ? w.spent : 0;
        return spent >= l.dailyLimit ? 0 : l.dailyLimit - spent;
    }

    function _evaluate(address account, address token, address to, uint256 amount) internal view returns (bool, bytes32) {
        if (paused[account]) return (false, REASON_PAUSED);
        Limits memory l = limits[account][token];
        if (!l.configured) return (false, REASON_NOT_CONFIGURED); // fail closed
        if (amount > type(uint128).max) return (false, REASON_PER_TX);
        if (l.maxPerTx != 0 && amount > l.maxPerTx) return (false, REASON_PER_TX);
        if (l.allowlistOnly && !allowedRecipient[account][to]) return (false, REASON_RECIPIENT);
        if (l.dailyLimit != 0) {
            Window memory w = windows[account][token];
            uint256 spent = w.day == uint64(block.timestamp / 1 days) ? w.spent : 0;
            if (spent + amount > l.dailyLimit) return (false, REASON_DAILY);
        }
        return (true, bytes32(0));
    }
}
