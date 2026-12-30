// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/governance/TimelockController.sol";
import "../interfaces/IModelRegistry.sol";

interface IOpeningPeriod {
    function buyOnlyUntil() external view returns (uint256);
}

/**
 * @title LaunchTimelock
 * @dev Holds GOV_ROLE on one launched token's HokusaiParams. The launcher
 * controls it, but every change is public for at least MIN_DELAY first.
 *
 * A TimelockController can change its own delay and roles through a delayed
 * call. The launcher may use that to rotate keys or lengthen the delay, but
 * getMinDelay never reports less than MIN_DELAY, so it can't be shortened
 * below the protocol minimum.
 *
 * Selling is off during a pool's opening period, so no operation can execute
 * until selling has been open for MIN_DELAY. That gives buyers time to sell
 * first, unless the pool is paused. Operations can still be scheduled and cancelled, and
 * nothing extra applies before the pool exists.
 */
contract LaunchTimelock is TimelockController {
    uint256 public constant MIN_DELAY = 2 days;

    IModelRegistry public immutable registry;
    string public modelId;

    constructor(address[] memory launcher, IModelRegistry modelRegistry, string memory launchedModelId)
        TimelockController(MIN_DELAY, launcher, launcher, address(0))
    {
        registry = modelRegistry;
        modelId = launchedModelId;
    }

    /// @dev Earliest time any operation can execute, or 0 while the model has no pool.
    function changesAllowedFrom() public view returns (uint256) {
        address pool = registry.getPool(modelId);
        return pool == address(0) ? 0 : IOpeningPeriod(pool).buyOnlyUntil() + MIN_DELAY;
    }

    /// @dev Checked by execute and executeBatch.
    function isOperationReady(bytes32 id) public view override returns (bool) {
        return super.isOperationReady(id) && block.timestamp >= changesAllowedFrom();
    }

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
    function deploy(address launcher, IModelRegistry registry, string calldata modelId)
        external
        returns (address timelock)
    {
        address[] memory accounts = new address[](1);
        accounts[0] = launcher;
        timelock = address(new LaunchTimelock(accounts, registry, modelId));
    }
}
