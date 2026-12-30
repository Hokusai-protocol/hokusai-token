// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import "./DeployableTokenManager.sol";
import "./HokusaiParams.sol";
import "./HokusaiToken.sol";
import "./governance/LaunchTimelock.sol";
import "./libraries/ValidationLib.sol";

/**
 * @title TokenLauncher
 * @dev Launches model tokens on the existing TokenManager under fixed rules
 * (HOK-3805). Anyone can call it. It becomes the new token's governor for the
 * length of one call, then gives each power away and keeps none:
 *
 * - GOV_ROLE on the economic settings goes to a new LaunchTimelock that the
 *   launcher's governor controls.
 * - DEFAULT_ADMIN_ROLE on the settings goes to nobody, so GOV_ROLE can't be
 *   moved out of the timelock.
 * - Token ownership, and with it setController, goes to the TokenManager's
 *   owner (the protocol timelock).
 *
 * Tokens can still be created directly on the TokenManager without these rules.
 * Before registering a model, the registry's owner must check isLaunched(token).
 */
contract TokenLauncher is ReentrancyGuard {
    DeployableTokenManager public immutable tokenManager;
    IModelRegistry public immutable registry;

    /// @dev Launched token => the LaunchTimelock over its settings
    mapping(address => address) public timelockOf;

    event TokenLaunched(
        string indexed modelId,
        address indexed token,
        address indexed governor,
        address timelock,
        address launcher
    );

    constructor(address tokenManagerAddress) {
        ValidationLib.requireNonZeroAddress(tokenManagerAddress, "token manager");
        tokenManager = DeployableTokenManager(payable(tokenManagerAddress));
        registry = tokenManager.registry();
    }

    /**
     * @dev Launch a token. `initialParams.governor` is the wallet that will
     * control the timelock; it never holds GOV_ROLE itself.
     * msg.value must equal the TokenManager's deployment fee.
     */
    function launch(
        string memory modelId,
        string memory name,
        string memory symbol,
        uint256 modelSupplierAllocation,
        address modelSupplierRecipient,
        uint256 investorAllocation,
        DeployableTokenManager.InitialParams memory initialParams
    ) external payable nonReentrant returns (address token, address timelock) {
        address governor = initialParams.governor;
        // TimelockController treats a zero-address executor as "anyone".
        ValidationLib.requireNonZeroAddress(governor, "governor");
        require(msg.value == tokenManager.deploymentFee(), "Incorrect deployment fee");

        address[] memory accounts = new address[](1);
        accounts[0] = governor;
        timelock = address(new LaunchTimelock(accounts, registry, modelId));

        initialParams.governor = address(this);
        token = tokenManager.deployTokenWithAllocations{value: msg.value}(
            modelId,
            name,
            symbol,
            modelSupplierAllocation,
            modelSupplierRecipient,
            investorAllocation,
            initialParams
        );
        timelockOf[token] = timelock;

        HokusaiParams params = HokusaiParams(tokenManager.getParamsAddress(modelId));
        params.grantRole(params.GOV_ROLE(), timelock);
        params.renounceRole(params.GOV_ROLE(), address(this));
        params.renounceRole(params.DEFAULT_ADMIN_ROLE(), address(this));
        HokusaiToken(token).transferOwnership(tokenManager.owner());

        emit TokenLaunched(modelId, token, governor, timelock, msg.sender);
    }

    function isLaunched(address token) external view returns (bool) {
        return timelockOf[token] != address(0);
    }
}
