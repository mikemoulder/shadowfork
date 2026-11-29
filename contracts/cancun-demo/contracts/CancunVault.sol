// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
/// @dev Deliberately compiled for Cancun (solc's default). Used to prove the QIE preflight catches it.
contract CancunVault is ReentrancyGuardTransient {
    uint256 public total;
    constructor() payable { _poke(); }
    function _poke() internal nonReentrant { total = 1; }
    function deposit() external payable nonReentrant { total += msg.value; }
}
