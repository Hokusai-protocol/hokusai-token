// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/governance/TimelockController.sol";

/**
 * @title LaunchTimelock
 * @dev Holds GOV_ROLE on one launched token's HokusaiParams. The launcher
 * controls it, but every change is public for at least MIN_DELAY first.
 *
 * A TimelockController can change its own delay and roles through a delayed
 * call. The launcher may use that to rotate keys or lengthen the delay, but
 * getMinDelay never reports less than MIN_DELAY, so it can't be shortened
 * below the protocol minimum.
 */
contract LaunchTimelock is TimelockController {
    uint256 public constant MIN_DELAY = 2 days;

    constructor(address[] memory launcher)
        TimelockController(MIN_DELAY, launcher, launcher, address(0))
    {}

    /// @dev Read by schedule and scheduleBatch, so this floor applies to every operation.
    function getMinDelay() public view override returns (uint256) {
        uint256 configured = super.getMinDelay();
        return configured > MIN_DELAY ? configured : MIN_DELAY;
    }
}

/**
 * @title LaunchTimelockDeployer
 * @dev Keeps the LaunchTimelock creation code out of the token contracts, which
 * are close to the EIP-170 size limit. Anyone may call it: a timelock has no
 * power until TokenManager makes it a new token's governor.
 */
contract LaunchTimelockDeployer {
    function deploy(address launcher) external returns (address timelock) {
        address[] memory accounts = new address[](1);
        accounts[0] = launcher;
        timelock = address(new LaunchTimelock(accounts));
    }
}
