// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/Address.sol";
import "./libraries/ValidationLib.sol";
import "./libraries/FeeLib.sol";
import "./HokusaiAMM.sol";
import "./interfaces/IModelRegistry.sol";
import "./TokenManager.sol";
import "./interfaces/IHokusaiAMMPoolDeployer.sol";

/**
 * @title HokusaiAMMFactory
 * @dev Factory contract for deploying and managing HokusaiAMM pools
 *
 * Responsibilities:
 * - Deploy new AMM pools for Hokusai tokens
 * - Initialize pools with correct parameters
 * - Register pools with ModelRegistry (registration is also the pool's
 *   TokenManager mint/burn authorization, scoped to its own model)
 * - Track all deployed pools
 * - Forward governance (owner) calls to pool owner functions
 *
 * The owner is expected to be the governance timelock, so changing the
 * implementation used for new pools is a timelocked operation.
 */
contract HokusaiAMMFactory is Ownable {
    // ============================================================
    // STATE VARIABLES
    // ============================================================

    IModelRegistry public immutable modelRegistry;
    TokenManager public immutable tokenManager;
    address public immutable reserveToken; // USDC

    address public treasury; // Fee recipient
    uint256 public defaultCrr; // Default reserve ratio in ppm
    uint256 public defaultTradeFee; // Default trade fee in bps
    uint256 public defaultIbrDuration; // Default IBR duration in seconds
    uint256 public defaultFlatCurveThreshold; // Default flat curve threshold (6 decimals)
    uint256 public defaultFlatCurvePrice; // Default flat curve price (6 decimals)
    address public poolDeployer;
    address public poolImplementation; // HokusaiAMM implementation for NEW pools only
    address public purchaserWhitelist; // Buyer whitelist attached to every new pool

    // Pool tracking
    mapping(string => address) public pools; // modelId => pool address
    mapping(address => string) public poolToModel; // pool => modelId
    mapping(address => bool) public isPool; // Quick lookup
    address[] public allPools; // Array of all pools
    address public pauser; // Emergency pauser for pool pause operations

    // ============================================================
    // CONSTANTS
    // ============================================================

    uint256 public constant MIN_CRR = 50000; // 5%
    uint256 public constant MAX_CRR = 1000000; // 100%
    uint256 public constant MAX_TRADE_FEE = 1000; // 10%
    uint256 public constant MIN_IBR_DURATION = 1 days;
    uint256 public constant MAX_IBR_DURATION = 30 days;
    uint256 public constant MAX_PAUSE_BATCH = 50;

    // ============================================================
    // EVENTS
    // ============================================================

    event PoolCreated(
        string indexed modelId,
        address indexed poolAddress,
        address indexed tokenAddress,
        uint256 crr,
        uint256 tradeFee,
        uint256 ibrDuration
    );
    event PoolCreatedWithWhitelist(
        string indexed modelId,
        address indexed poolAddress,
        address indexed whitelistAddress
    );

    event DefaultsUpdated(
        uint256 newCrr,
        uint256 newTradeFee,
        uint256 newIbrDuration
    );

    event TreasuryUpdated(address indexed newTreasury);
    event PurchaserWhitelistUpdated(address indexed previousWhitelist, address indexed newWhitelist);
    event PoolDeployerUpdated(address indexed poolDeployer);
    event PoolImplementationUpdated(address indexed previousImplementation, address indexed newImplementation);
    event PoolCallExecuted(string modelId, address indexed pool, bytes4 indexed selector);
    event PoolPaused(string modelId, address indexed pool, address indexed caller);
    event PoolUnpaused(string modelId, address indexed pool, address indexed caller);
    event PauserUpdated(address indexed previousPauser, address indexed newPauser);

    // ============================================================
    // CONSTRUCTOR
    // ============================================================

    /**
     * @dev Initialize factory with core dependencies
     * @param _modelRegistry ModelRegistry contract address
     * @param _tokenManager TokenManager contract address
     * @param _reserveToken Reserve token address (USDC)
     * @param _treasury Treasury address for fees
     */
    constructor(
        address _modelRegistry,
        address payable _tokenManager,
        address _reserveToken,
        address _treasury
    ) Ownable() {
        ValidationLib.requireNonZeroAddress(_modelRegistry, "registry");
        ValidationLib.requireNonZeroAddress(_tokenManager, "token manager");
        ValidationLib.requireNonZeroAddress(_reserveToken, "reserve token");
        ValidationLib.requireNonZeroAddress(_treasury, "treasury");

        modelRegistry = IModelRegistry(_modelRegistry);
        tokenManager = TokenManager(_tokenManager);
        reserveToken = _reserveToken;
        treasury = _treasury;

        // Set defaults (can be changed by owner)
        defaultCrr = 200000; // 20%
        defaultTradeFee = 30; // 0.30%
        defaultIbrDuration = 7 days;
        defaultFlatCurveThreshold = 25000 * 1e6; // $25,000 USDC
        defaultFlatCurvePrice = 1e4; // $0.01 (6 decimals: 0.01 * 1e6 = 10000)
    }

    // ============================================================
    // MODIFIERS
    // ============================================================

    modifier onlyOwnerOrPauser() {
        require(msg.sender == owner() || msg.sender == pauser, "Not owner or pauser");
        _;
    }

    // ============================================================
    // POOL CREATION
    // ============================================================

    /**
     * @dev Create a new AMM pool with default parameters
     * @param modelId String model identifier
     * @param tokenAddress Token address for this model
     * @return poolAddress Deployed pool address
     */
    function createPool(
        string memory modelId,
        address tokenAddress
    ) external onlyOwner returns (address poolAddress) {
        return createPoolWithParams(
            modelId,
            tokenAddress,
            defaultCrr,
            defaultTradeFee,
            defaultIbrDuration,
            defaultFlatCurveThreshold,
            defaultFlatCurvePrice
        );
    }

    /**
     * @dev Create a new AMM pool with custom parameters
     * Every new pool gets the factory's purchaserWhitelist, and creation reverts
     * if none is set. The whitelist gates buys only; anyone can sell.
     * Also registers the deployed pool in ModelRegistry so registry and factory
     * discovery remain canonical within the same transaction. The factory must
     * be an authorized ModelRegistry pool registrar for this call to succeed.
     * @param modelId String model identifier
     * @param tokenAddress Token address for this model
     * @param crr Reserve ratio in ppm
     * @param tradeFee Trade fee in bps
     * @param ibrDuration IBR duration in seconds
     * @param flatCurveThreshold Reserve amount where bonding curve activates (6 decimals)
     * @param flatCurvePrice Fixed price per token during flat period (6 decimals)
     * @return poolAddress Deployed pool address
     */
    function createPoolWithParams(
        string memory modelId,
        address tokenAddress,
        uint256 crr,
        uint256 tradeFee,
        uint256 ibrDuration,
        uint256 flatCurveThreshold,
        uint256 flatCurvePrice
    ) public onlyOwner returns (address poolAddress) {
        // Validate inputs
        ValidationLib.requireNonEmptyString(modelId, "model ID");
        ValidationLib.requireNonZeroAddress(tokenAddress, "token address");
        require(pools[modelId] == address(0), "Pool already exists");
        ValidationLib.requireInBounds(crr, MIN_CRR, MAX_CRR);
        FeeLib.requireValidFee(tradeFee, MAX_TRADE_FEE);
        ValidationLib.requireInBounds(ibrDuration, MIN_IBR_DURATION, MAX_IBR_DURATION);
        ValidationLib.requirePositiveAmount(flatCurveThreshold, "flat curve threshold");
        ValidationLib.requirePositiveAmount(flatCurvePrice, "flat curve price");
        require(poolDeployer != address(0), "PoolDeployerNotSet");
        require(purchaserWhitelist != address(0), "PurchaserWhitelistNotSet");

        // Verify model is registered in ModelRegistry
        require(
            modelRegistry.isStringRegistered(modelId),
            "Model not registered in ModelRegistry"
        );
        require(
            modelRegistry.isStringActive(modelId),
            "Model is deactivated"
        );

        // Verify token is registered with TokenManager
        require(
            tokenManager.hasToken(modelId),
            "Token not registered with TokenManager"
        );
        require(
            tokenManager.getTokenAddress(modelId) == tokenAddress,
            "Token address mismatch"
        );

        // Delegate initcode-heavy AMM deployment to the satellite deployer to
        // keep the factory runtime below the EVM contract size limit.
        poolAddress = IHokusaiAMMPoolDeployer(poolDeployer).deployPool(
            poolImplementation,
            reserveToken,
            tokenAddress,
            payable(address(tokenManager)),
            modelId,
            treasury,
            crr,
            tradeFee,
            ibrDuration,
            flatCurveThreshold,
            flatCurvePrice
        );

        // Track pool
        pools[modelId] = poolAddress;
        poolToModel[poolAddress] = modelId;
        isPool[poolAddress] = true;
        allPools.push(poolAddress);

        // Keep the canonical ModelRegistry mapping in sync atomically with
        // factory creation. Any registry failure reverts the full transaction.
        modelRegistry.registerPool(modelId, poolAddress);

        emit PoolCreated(
            modelId,
            poolAddress,
            tokenAddress,
            crr,
            tradeFee,
            ibrDuration
        );

        HokusaiAMM(poolAddress).setPurchaserWhitelist(purchaserWhitelist);
        emit PoolCreatedWithWhitelist(modelId, poolAddress, purchaserWhitelist);

        return poolAddress;
    }

    /// @dev Same as createPool, but reverts unless the caller expects the current whitelist.
    function createPoolWithWhitelist(
        string memory modelId,
        address tokenAddress,
        address expectedWhitelist
    ) external onlyOwner returns (address poolAddress) {
        require(expectedWhitelist == purchaserWhitelist, "PurchaserWhitelistMismatch");
        return createPoolWithParams(
            modelId,
            tokenAddress,
            defaultCrr,
            defaultTradeFee,
            defaultIbrDuration,
            defaultFlatCurveThreshold,
            defaultFlatCurvePrice
        );
    }

    /// @dev Same as createPoolWithParams, but reverts unless the caller expects the current whitelist.
    function createPoolWithParamsAndWhitelist(
        string memory modelId,
        address tokenAddress,
        uint256 crr,
        uint256 tradeFee,
        uint256 ibrDuration,
        uint256 flatCurveThreshold,
        uint256 flatCurvePrice,
        address expectedWhitelist
    ) external onlyOwner returns (address poolAddress) {
        require(expectedWhitelist == purchaserWhitelist, "PurchaserWhitelistMismatch");
        return createPoolWithParams(
            modelId,
            tokenAddress,
            crr,
            tradeFee,
            ibrDuration,
            flatCurveThreshold,
            flatCurvePrice
        );
    }

    // ============================================================
    // POOL LOOKUP
    // ============================================================

    /**
     * @dev Get pool address for a model
     * @param modelId String model identifier
     * @return Pool address (or zero address if not found)
     */
    function getPool(string memory modelId) external view returns (address) {
        return pools[modelId];
    }

    /**
     * @dev Get model ID for a pool
     * @param poolAddress Pool address
     * @return Model identifier
     */
    function getModelId(address poolAddress) external view returns (string memory) {
        require(isPool[poolAddress], "Not a valid pool");
        return poolToModel[poolAddress];
    }

    /**
     * @dev Check if a pool exists for a model
     * @param modelId String model identifier
     * @return True if pool exists
     */
    function hasPool(string memory modelId) external view returns (bool) {
        return pools[modelId] != address(0);
    }

    /**
     * @dev Get total number of pools
     * @return Number of pools
     */
    function poolCount() external view returns (uint256) {
        return allPools.length;
    }

    /**
     * @dev Get pool at specific index
     * @param index Array index
     * @return Pool address
     */
    function poolAt(uint256 index) external view returns (address) {
        require(index < allPools.length, "Index out of bounds");
        return allPools[index];
    }

    /**
     * @dev Get all pool addresses
     * @return Array of all pool addresses
     */
    function getAllPools() external view returns (address[] memory) {
        return allPools;
    }

    // ============================================================
    // CONFIGURATION
    // ============================================================

    /**
     * @dev Update default parameters for new pools
     * @param newCrr New default reserve ratio
     * @param newTradeFee New default trade fee
     * @param newIbrDuration New default IBR duration
     */
    function setDefaults(
        uint256 newCrr,
        uint256 newTradeFee,
        uint256 newIbrDuration
    ) external onlyOwner {
        ValidationLib.requireInBounds(newCrr, MIN_CRR, MAX_CRR);
        FeeLib.requireValidFee(newTradeFee, MAX_TRADE_FEE);
        ValidationLib.requireInBounds(newIbrDuration, MIN_IBR_DURATION, MAX_IBR_DURATION);

        defaultCrr = newCrr;
        defaultTradeFee = newTradeFee;
        defaultIbrDuration = newIbrDuration;

        emit DefaultsUpdated(newCrr, newTradeFee, newIbrDuration);
    }

    /**
     * @dev Update treasury address
     * @param newTreasury New treasury address
     */
    function setTreasury(address newTreasury) external onlyOwner {
        ValidationLib.requireNonZeroAddress(newTreasury, "treasury");
        treasury = newTreasury;
        emit TreasuryUpdated(newTreasury);
    }

    function setPurchaserWhitelist(address newWhitelist) external onlyOwner {
        require(Address.isContract(newWhitelist), "PurchaserWhitelistNotContract");
        emit PurchaserWhitelistUpdated(purchaserWhitelist, newWhitelist);
        purchaserWhitelist = newWhitelist;
    }

    function setPoolDeployer(address _poolDeployer) external onlyOwner {
        require(poolDeployer == address(0), "PoolDeployerAlreadySet");
        ValidationLib.requireNonZeroAddress(_poolDeployer, "pool deployer");
        // Set-once: a deployer bound to another factory would brick createPool.
        require(IHokusaiAMMPoolDeployer(_poolDeployer).factory() == address(this), "Pool deployer not bound here");
        poolDeployer = _poolDeployer;
        emit PoolDeployerUpdated(_poolDeployer);
        _setPoolImplementation(IHokusaiAMMPoolDeployer(_poolDeployer).defaultImplementation());
    }

    /**
     * @dev Set the HokusaiAMM implementation used for pools created from now on.
     * Existing pool proxies keep their implementation; upgrading them is a
     * separate ProxyAdmin operation. Owner is the timelock, so this is delayed.
     * @param newImplementation Deployed HokusaiAMM implementation contract
     */
    function setPoolImplementation(address newImplementation) external onlyOwner {
        _setPoolImplementation(newImplementation);
    }

    function _setPoolImplementation(address newImplementation) internal {
        require(newImplementation.code.length > 0, "Implementation has no code");
        emit PoolImplementationUpdated(poolImplementation, newImplementation);
        poolImplementation = newImplementation;
    }

    // ============================================================
    // POOL GOVERNANCE
    // ============================================================

    /**
     * @dev Forward an owner-only call to a pool (params, whitelist, treasury
     * withdrawal, pause/unpause, ...). This is the timelock's path to pool
     * owner functions. Ownership transfer/renounce is blocked so the factory
     * always remains able to pause its pools.
     * @param modelId String model identifier
     * @param data ABI-encoded HokusaiAMM call
     * @return result Raw return data from the pool
     */
    function callPool(string calldata modelId, bytes calldata data)
        external
        onlyOwner
        returns (bytes memory result)
    {
        address pool = _requirePool(modelId);
        require(data.length >= 4, "Missing selector");
        bytes4 selector = bytes4(data[:4]);
        require(
            selector != OwnableUpgradeable.transferOwnership.selector &&
                selector != OwnableUpgradeable.renounceOwnership.selector,
            "Pool ownership is fixed"
        );
        // Emitted first; a reverting pool call reverts the event with it.
        emit PoolCallExecuted(modelId, pool, selector);
        result = Address.functionCall(pool, data);
    }

    // ============================================================
    // EMERGENCY PAUSE
    // ============================================================

    /**
     * @dev Resolve a pool address for a model ID
     * @param modelId String model identifier
     * @return pool Pool address
     */
    function _requirePool(string calldata modelId) internal view returns (address pool) {
        pool = pools[modelId];
        require(pool != address(0), "Pool not found");
    }

    /**
     * @dev Update the emergency pauser address
     * @param newPauser New pauser address, or zero to revoke the role
     */
    function setPauser(address newPauser) external onlyOwner {
        emit PauserUpdated(pauser, newPauser);
        pauser = newPauser;
    }

    /**
     * @dev Pause a specific pool
     * @param modelId String model identifier
     */
    function pausePool(string calldata modelId) external onlyOwnerOrPauser {
        address pool = _requirePool(modelId);
        HokusaiAMM(pool).pause();
        emit PoolPaused(modelId, pool, msg.sender);
    }

    /**
     * @dev Unpause a specific pool
     * @param modelId String model identifier
     */
    function unpausePool(string calldata modelId) external onlyOwner {
        address pool = _requirePool(modelId);
        HokusaiAMM(pool).unpause();
        emit PoolUnpaused(modelId, pool, msg.sender);
    }

    /**
     * @dev Pause a bounded list of pools
     * @param modelIds Model identifiers to pause
     */
    function pausePools(string[] calldata modelIds) external onlyOwnerOrPauser {
        ValidationLib.requireNonEmptyArray(modelIds.length);
        ValidationLib.requireMaxArrayLength(modelIds.length, MAX_PAUSE_BATCH);

        for (uint256 i = 0; i < modelIds.length; i++) {
            address pool = _requirePool(modelIds[i]);
            HokusaiAMM amm = HokusaiAMM(pool);

            if (!amm.paused()) {
                amm.pause();
                emit PoolPaused(modelIds[i], pool, msg.sender);
            }
        }
    }

    /**
     * @dev Unpause a bounded list of pools
     * @param modelIds Model identifiers to unpause
     */
    function unpausePools(string[] calldata modelIds) external onlyOwner {
        ValidationLib.requireNonEmptyArray(modelIds.length);
        ValidationLib.requireMaxArrayLength(modelIds.length, MAX_PAUSE_BATCH);

        for (uint256 i = 0; i < modelIds.length; i++) {
            address pool = _requirePool(modelIds[i]);
            HokusaiAMM amm = HokusaiAMM(pool);

            if (amm.paused()) {
                amm.unpause();
                emit PoolUnpaused(modelIds[i], pool, msg.sender);
            }
        }
    }

    /**
     * @dev Pause a paginated range of pools
     * @param start Start index in the pool array
     * @param limit Maximum number of pools to process
     */
    function pauseAllPools(uint256 start, uint256 limit) external onlyOwnerOrPauser {
        require(limit <= MAX_PAUSE_BATCH, "Limit exceeds max batch");

        uint256 total = allPools.length;
        if (start >= total) {
            return;
        }

        uint256 end = start + limit;
        if (end > total) {
            end = total;
        }

        for (uint256 i = start; i < end; i++) {
            address pool = allPools[i];
            HokusaiAMM amm = HokusaiAMM(pool);

            if (!amm.paused()) {
                amm.pause();
                emit PoolPaused(poolToModel[pool], pool, msg.sender);
            }
        }
    }

    // ============================================================
    // VIEW FUNCTIONS
    // ============================================================

    /**
     * @dev Get pool information
     * @param modelId String model identifier
     * @return poolAddress Pool address
     * @return tokenAddress Token address
     * @return crr Reserve ratio
     * @return tradeFee Trade fee
     * @return reserveBalance Current reserve balance
     * @return spotPrice Current spot price
     */
    function getPoolInfo(string memory modelId)
        external
        view
        returns (
            address poolAddress,
            address tokenAddress,
            uint256 crr,
            uint256 tradeFee,
            uint256 reserveBalance,
            uint256 spotPrice
        )
    {
        poolAddress = pools[modelId];
        require(poolAddress != address(0), "Pool not found");

        HokusaiAMM pool = HokusaiAMM(poolAddress);
        tokenAddress = pool.hokusaiToken();
        crr = pool.crr();
        tradeFee = pool.tradeFee();
        reserveBalance = pool.reserveBalance();
        spotPrice = pool.spotPrice();
    }
}
