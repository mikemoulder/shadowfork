// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ISentinelGuard {
    function check(address token, address to, uint256 amount) external returns (bool ok, bytes32 reason);
}

/// @title GuardedVault
/// @notice Minimal treasury showing how a protocol integrates SentinelGuard: every outflow
///         asks the guard first. A refused outflow is recorded on-chain with a `Blocked`
///         event (so monitors and auditors see the attempt) and then refused with no funds moved.
contract GuardedVault is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    ISentinelGuard public immutable guard;

    event Deposited(address indexed from, address indexed token, uint256 amount);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event Blocked(address indexed account, address indexed token, address indexed to, uint256 amount, bytes32 reason);

    error NativeTransferFailed();

    constructor(address initialOwner, ISentinelGuard guard_) Ownable(initialOwner) {
        guard = guard_;
    }

    receive() external payable {
        emit Deposited(msg.sender, address(0), msg.value);
    }

    /// @return sent false when the guard refused (see the Blocked event for why)
    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant returns (bool sent) {
        (bool ok, bytes32 reason) = guard.check(token, to, amount);
        if (!ok) {
            emit Blocked(address(this), token, to, amount, reason);
            return false;
        }
        if (token == address(0)) {
            (bool s, ) = to.call{value: amount}("");
            if (!s) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
        emit Withdrawn(token, to, amount);
        return true;
    }
}
