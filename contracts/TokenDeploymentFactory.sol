// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "./HokusaiParams.sol";
import "./HokusaiToken.sol";
import "./interfaces/ITokenDeploymentFactory.sol";
import "./libraries/ValidationLib.sol";

contract TokenDeploymentFactory is ITokenDeploymentFactory {
    event TokenAndParamsDeployed(
        address indexed tokenAddress,
        address indexed paramsAddress,
        address indexed controller
    );

    /**
     * @dev Splits control of a new token. `initialParams.governor` gets GOV_ROLE
     * on its economic settings. `tokenOwner` gets the token itself, and with it
     * setController, which decides who can mint and burn. Nobody keeps
     * DEFAULT_ADMIN_ROLE on the settings, so GOV_ROLE can't be moved elsewhere.
     */
    function deployTokenAndParams(
        string memory name,
        string memory symbol,
        address controller,
        address tokenOwner,
        uint256 initialSupply,
        uint256 maxSupply,
        uint256 modelSupplierAllocation,
        uint256 investorAllocation,
        address modelSupplierRecipient,
        InitialParams memory initialParams
    ) external returns (address tokenAddress, address paramsAddress) {
        ValidationLib.requireNonZeroAddress(controller, "controller");

        HokusaiParams newParams = new HokusaiParams(
            initialParams.tokensPerDeltaOne,
            initialParams.infrastructureAccrualBps,
            initialParams.initialOraclePricePerThousandUsd,
            initialParams.licenseHash,
            initialParams.licenseURI,
            initialParams.governor,
            initialParams.vestingConfig
        );
        paramsAddress = address(newParams);

        HokusaiToken newToken = new HokusaiToken(
            name,
            symbol,
            controller,
            paramsAddress,
            initialSupply,
            maxSupply,
            modelSupplierAllocation,
            investorAllocation,
            modelSupplierRecipient
        );
        tokenAddress = address(newToken);

        newParams.renounceRole(newParams.DEFAULT_ADMIN_ROLE(), address(this));
        newToken.transferOwnership(tokenOwner);

        emit TokenAndParamsDeployed(tokenAddress, paramsAddress, controller);
    }
}
