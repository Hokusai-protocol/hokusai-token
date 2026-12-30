# Smart Contract Integration Guide

This guide is for protocol developers building on top of Hokusai. It covers deployment sequences, role-based access control, parameter bounds, and integration patterns.

## Table of Contents

- [Deployment Sequence](#deployment-sequence)
- [Supplier Allocation Distribution](#supplier-allocation-distribution)
- [Role-Based Access Control](#role-based-access-control)
- [Parameter Bounds](#parameter-bounds)
- [Integration Patterns](#integration-patterns)
- [Code Examples](#code-examples)

## Deployment Sequence

### Full System Deployment

The recommended deployment order for the complete Hokusai system:

```
1. ModelRegistry
   ↓
2. TokenManager (with ModelRegistry address)
   ↓
3. DataContributionRegistry
   ↓
4. DeltaVerifier (with TokenManager and DataContributionRegistry)
   ↓
5. HokusaiAMMFactory (with ModelRegistry, TokenManager, USDC, Treasury)
   ↓
6. UsageFeeRouter (with Treasury address)
   ↓
7. Configure Roles
   ↓
8. Deploy Tokens and Create Pools
```

### Deploying a New Pool

Once the infrastructure contracts are deployed, creating a new token and AMM pool follows this sequence:

```
1. Deploy HokusaiToken via TokenManager
   ↓
2. Register model in ModelRegistry
   ↓
3. Create AMM pool via Factory (automatically grants MINTER_ROLE)
   ↓
4. Add initial liquidity to pool
```

#### Detailed Steps

**Step 1: Deploy Token**

```solidity
TokenManager.InitialParams memory params = TokenManager.InitialParams({
    tokensPerDeltaOne: 5000 * 10**18,                           // parseUnits("5000", 18)
    infrastructureAccrualBps: 7500,                             // 75% infrastructure accrual
    initialOraclePricePerThousandUsd: 0,                        // 6-decimal USD convention
    licenseHash: keccak256(abi.encodePacked("MIT")),            // License hash
    licenseURI: "https://example.com/license",                  // License URI
    governor: governorAddress,                                  // Governor address
    vestingConfig: IHokusaiParams.VestingConfig({
        enabled: false,
        immediateUnlockBps: 10000,
        vestingDurationSeconds: 0,
        cliffSeconds: 0
    })
});

address tokenAddress = tokenManager.deployTokenWithAllocations(
    "model-sentiment-v1",
    "Sentiment Model Token",
    "SENT",
    2_500_000 * 10**18,                                       // supplier allocation
    supplierRecipient,
    10_000_000 * 10**18,                                      // investor allocation cap
    params
);
```

Cap-based deployments separate minting paths at the token level:

- `TokenManager.mintTokens(...)` and AMM buys use `HokusaiToken.mintInvestor(...)` and are limited by `investorAllocation`.
- `TokenManager.mintReward(...)` and vested reward deposits use `HokusaiToken.mintReward(...)` and do not consume investor sale headroom.
- `HokusaiToken.maxSupply()` remains the design-time launch allocation cap for supplier + investor allocations for compatibility, but it is not a global reward mint ceiling on cap-based tokens.

**Step 2: Register Model**

```solidity
// Register with string model ID
modelRegistry.registerStringModel(
    "model-sentiment-v1",           // modelId
    tokenAddress,                    // token address
    "accuracy"                       // metricsType
);
```

**Step 3: Create AMM Pool**

The factory attaches its purchaser whitelist to every pool, and reverts with `PurchaserWhitelistNotSet` if none is set. Buyers must be on it. Sellers don't need to be.

The Factory automatically grants MINTER_ROLE to the newly created pool:

```solidity
address poolAddress = factory.createPoolWithParams(
    "model-sentiment-v1",           // modelId (must match registered model)
    tokenAddress,                    // token address
    100000,                          // crr (10% in ppm)
    25,                              // tradeFee (0.25% in bps)
    7 days,                          // ibrDuration
    25_000 * 10**6,                  // flatCurveThreshold (USDC, 6 decimals)
    10_000                           // flatCurvePrice (USDC, 6 decimals = $0.01)
);
```

**Step 4: Add Initial Liquidity**

```solidity
// Approve USDC transfer
IERC20(usdcAddress).approve(poolAddress, initialReserveAmount);

// Deposit to pool
HokusaiAMM pool = HokusaiAMM(poolAddress);
pool.depositFees(initialReserveAmount);
```

## Supplier Allocation Distribution

Launch tokens created through `deployTokenWithAllocations(...)` do not mint the supplier allocation immediately. The deploy script reads `distributionTiming` from [`scripts/configs/mainnet-launch-tokens.json`](../../scripts/configs/mainnet-launch-tokens.json).

- `pre-launch`: the deploy script calls `tokenManager.distributeModelSupplierAllocation(modelId)` before finishing and verifies that the supplier received the configured amount.
- `post-verification`: the deploy script writes a deferred action to `deployments/mainnet-pending-actions.json` and leaves the supplier allocation undistributed until off-chain model verification is complete.

For the three launch tokens, the default config is `post-verification`. The signing account for the distribution transaction is `TokenManager.owner()`. If ownership has been transferred to a multisig before launch, that multisig signs the transaction; otherwise the deployer EOA does. Record the signer and transaction hash for each token in the mainnet deployment checklist.

Distributed supplier tokens mint directly into the supplier wallet. They are not vesting-vault-locked, count as redeemable circulating supply, and therefore affect AMM spot price and bonding-curve behavior as soon as distribution executes. Treat `distributionTiming` as a pricing decision, not just an accounting or operational toggle.

## Role-Based Access Control

### Core Roles

The Hokusai system uses OpenZeppelin's AccessControl for granular permissions:

#### MINTER_ROLE

**Contract**: TokenManager
**Purpose**: Allows minting and burning of tokens
**Granted to**: AMM pools (automatically by Factory)

```solidity
bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
```

**Granting the role**:
```solidity
// Factory does this automatically, but manual grant:
tokenManager.grantRole(MINTER_ROLE, ammPoolAddress);
```

#### FEE_DEPOSITOR_ROLE

**Contract**: UsageFeeRouter
**Purpose**: Allows depositing API usage fees
**Granted to**: Backend services

```solidity
bytes32 public constant FEE_DEPOSITOR_ROLE = keccak256("FEE_DEPOSITOR_ROLE");
```

**Granting the role**:
```solidity
feeRouter.grantRole(FEE_DEPOSITOR_ROLE, backendServiceAddress);
```

#### RECORDER_ROLE

**Contract**: DataContributionRegistry
**Purpose**: Allows recording data contributions
**Granted to**: DeltaVerifier (for automatic recording)

```solidity
bytes32 public constant RECORDER_ROLE = keccak256("RECORDER_ROLE");
```

**Granting the role**:
```solidity
contributionRegistry.grantRole(RECORDER_ROLE, deltaVerifierAddress);
```

#### VERIFIER_ROLE

**Contract**: DataContributionRegistry
**Purpose**: Allows verifying contributions
**Granted to**: Backend services for verification workflow

```solidity
bytes32 public constant VERIFIER_ROLE = keccak256("VERIFIER_ROLE");
```

**Granting the role**:
```solidity
contributionRegistry.grantRole(VERIFIER_ROLE, backendServiceAddress);
```

#### GOV_ROLE

**Contract**: HokusaiParams
**Purpose**: Allows updating governance parameters
**Granted to**: the token's `LaunchTimelock`, created at launch (`tokenManager.modelTimelocks(modelId)`)

```solidity
bytes32 public constant GOV_ROLE = keccak256("GOV_ROLE");
```

The role can't be granted to another address. The launcher changes settings by scheduling a call on the timelock and executing it after at least 48 hours. Once the token has a pool, nothing can execute until 48 hours after the pool's opening period ends (`timelock.changesAllowedFrom()`).

### Role Verification

To check if an address has a role:

```solidity
bool hasMinterRole = tokenManager.hasRole(MINTER_ROLE, ammAddress);
bool canDepositFees = feeRouter.hasRole(FEE_DEPOSITOR_ROLE, backendAddress);
```

## Parameter Bounds

All parameters have enforced bounds to ensure system stability and prevent misconfiguration.

### Constant Reserve Ratio (CRR)

**Contract**: HokusaiAMM, HokusaiAMMFactory
**Units**: Parts per million (ppm)
**Range**: 50,000 - 1,000,000 (5% - 100%)

```solidity
uint256 public constant MIN_CRR = 50000;    // 5%
uint256 public constant MAX_CRR = 1000000;  // 100%
```

**Examples**:
- 5% CRR: `50000` (highly volatile, steep bonding curve)
- 10% CRR: `100000` (balanced)
- 50% CRR: `500000` (stable, shallow curve)

### Trade Fee

**Contract**: HokusaiAMM, HokusaiAMMFactory
**Units**: Basis points (bps)
**Range**: 0 - 1,000 (0% - 10%)

```solidity
uint256 public constant MAX_TRADE_FEE = 1000;  // 10%
```

**Examples**:
- 0.25% fee: `25`
- 0.5% fee: `50`
- 1% fee: `100`

### Protocol Fee

**Contract**: HokusaiAMM, HokusaiAMMFactory
**Units**: Basis points (bps)
**Range**: 0 - 5,000 (0% - 50%)

```solidity
uint256 public constant MAX_PROTOCOL_FEE = 5000;  // 50%
```

Protocol fee is taken from deposited fees before they enter the reserve.

**Examples**:
- 5% protocol fee: `500`
- 10% protocol fee: `1000`
- 20% protocol fee: `2000`

### Initial Bonding Round (IBR) Duration

**Contract**: HokusaiAMM, HokusaiAMMFactory
**Units**: Seconds
**Range**: 1 day - 30 days

```solidity
uint256 public constant MIN_IBR_DURATION = 1 days;
uint256 public constant MAX_IBR_DURATION = 30 days;
```

During IBR, only buying is allowed (sells are disabled).

**Examples**:
- 7 days: `7 days` or `604800`
- 14 days: `14 days` or `1209600`
- 30 days: `30 days` or `2592000`

### Max Trade Size

**Contract**: HokusaiAMM
**Units**: Basis points (bps) of reserve
**Range**: 0 - 5,000 (0% - 50%)
**Default**: 2,000 (20%)

```solidity
uint256 public constant MAX_TRADE_BPS_LIMIT = 5000;  // 50%
uint256 public maxTradeBps = 2000;  // Default 20%
```

Prevents single trades from moving the price too dramatically.

### HokusaiParams Bounds

**Contract**: HokusaiParams
**Units**: Various

```solidity
// Tokens per DeltaOne (1% improvement)
uint256 public constant MIN_TOKENS_PER_DELTA = 100;
uint256 public constant MAX_TOKENS_PER_DELTA = 100000;

// Infrastructure markup (on top of base API costs)
uint16 public constant MAX_INFRA_MARKUP_BPS = 1000;  // 10%
```

## Integration Patterns

### Pattern 1: Deploying a Pool for an Existing Token

If you have an existing HokusaiToken and want to create an AMM pool:

```solidity
// 1. Ensure token is registered
require(modelRegistry.isRegisteredString(modelId), "Model not registered");

// 2. Create pool via Factory
address poolAddress = factory.createPoolWithParams(
    modelId,
    existingTokenAddress,
    100000,     // 10% CRR
    25,         // 0.25% trade fee
    500,        // 5% protocol fee
    7 days      // IBR duration
);

// 3. Factory automatically grants MINTER_ROLE to pool
// No manual role grant needed!

// 4. Add initial liquidity
IERC20(usdcAddress).approve(poolAddress, 10000e6);  // 10,000 USDC
HokusaiAMM(poolAddress).depositFees(10000e6);
```

### Pattern 2: Integrating with External Contracts

External contracts can interact with HokusaiAMM for trading:

```solidity
contract MyTradingContract {
    HokusaiAMM public pool;
    IERC20 public usdc;

    function buyTokens(uint256 usdcAmount) external {
        // 1. User must approve this contract to spend USDC
        usdc.transferFrom(msg.sender, address(this), usdcAmount);

        // 2. Approve pool to spend USDC
        usdc.approve(address(pool), usdcAmount);

        // 3. Calculate minimum tokens with 1% slippage
        uint256 expectedTokens = pool.calculateBuyReturn(usdcAmount);
        uint256 minTokens = expectedTokens * 99 / 100;

        // 4. Execute buy
        uint256 tokensReceived = pool.buy(
            usdcAmount,
            minTokens,
            msg.sender,           // Send tokens to user
            block.timestamp + 300 // 5 minute deadline
        );
    }
}
```

### Pattern 3: Reading Pool State Efficiently

Use `getPoolState()` to fetch multiple values in a single call:

```solidity
(
    uint256 reserve,
    uint256 supply,
    uint256 spotPrice,
    uint256 crr,
    uint256 tradeFee,
    uint16 protocolFee
) = pool.getPoolState();

// Now you have all pool metrics without multiple RPC calls
```

### Pattern 4: Batch Minting Rewards

For distributing rewards to multiple contributors:

```solidity
address[] memory recipients = new address[](3);
recipients[0] = contributor1;
recipients[1] = contributor2;
recipients[2] = contributor3;

uint256[] memory amounts = new uint256[](3);
amounts[0] = 1000e18;
amounts[1] = 2000e18;
amounts[2] = 1500e18;

// Requires MINTER_ROLE
tokenManager.batchMint(modelId, recipients, amounts);
```

## Code Examples

### Example 1: Complete Pool Deployment

See [docs/examples/solidity/deploy-pool.sol](../examples/solidity/deploy-pool.sol) for a complete example.

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "./interfaces/ITokenManager.sol";
import "./interfaces/IModelRegistry.sol";
import "./interfaces/IHokusaiAMMFactory.sol";

contract PoolDeployer {
    ITokenManager public tokenManager;
    IModelRegistry public modelRegistry;
    IHokusaiAMMFactory public factory;
    address public usdc;

    constructor(
        address _tokenManager,
        address _modelRegistry,
        address _factory,
        address _usdc
    ) {
        tokenManager = ITokenManager(_tokenManager);
        modelRegistry = IModelRegistry(_modelRegistry);
        factory = IHokusaiAMMFactory(_factory);
        usdc = _usdc;
    }

    function deployCompletePool(
        string memory modelId,
        string memory tokenName,
        string memory tokenSymbol,
        uint256 supplierAllocation,
        address supplierRecipient,
        uint256 investorAllocation,
        TokenManager.InitialParams memory params,
        uint256 crr,
        uint256 tradeFee,
        uint256 ibrDuration,
        uint256 flatCurveThreshold,
        uint256 flatCurvePrice,
        uint256 initialLiquidity
    ) external returns (address tokenAddress, address poolAddress) {
        // 1. Deploy token
        tokenAddress = tokenManager.deployTokenWithAllocations(
            modelId,
            tokenName,
            tokenSymbol,
            supplierAllocation,
            supplierRecipient,
            investorAllocation,
            params
        );

        // 2. Register model
        modelRegistry.registerStringModel(modelId, tokenAddress, "accuracy");

        // 3. Create pool (Factory grants MINTER_ROLE automatically)
        poolAddress = factory.createPoolWithParams(
            modelId,
            tokenAddress,
            crr,
            tradeFee,
            ibrDuration,
            flatCurveThreshold,
            flatCurvePrice
        );

        // 4. Add initial liquidity
        IERC20(usdc).transferFrom(msg.sender, address(this), initialLiquidity);
        IERC20(usdc).approve(poolAddress, initialLiquidity);
        IHokusaiAMM(poolAddress).depositFees(initialLiquidity);

        // 5. Optional supplier mint if configured for pre-launch timing
        tokenManager.distributeModelSupplierAllocation(modelId);

        return (tokenAddress, poolAddress);
    }
}
```

### Example 2: Safe Trading with Slippage Protection

```solidity
function safeBuy(
    address poolAddress,
    uint256 usdcAmount,
    uint256 slippageBps  // e.g., 50 = 0.5%
) external returns (uint256 tokensReceived) {
    HokusaiAMM pool = HokusaiAMM(poolAddress);

    // Calculate expected tokens
    uint256 expectedTokens = pool.calculateBuyReturn(usdcAmount);

    // Apply slippage tolerance
    uint256 minTokens = expectedTokens * (10000 - slippageBps) / 10000;

    // Transfer USDC from user
    IERC20(pool.reserveToken()).transferFrom(msg.sender, address(this), usdcAmount);

    // Approve pool
    IERC20(pool.reserveToken()).approve(poolAddress, usdcAmount);

    // Execute trade
    tokensReceived = pool.buy(
        usdcAmount,
        minTokens,
        msg.sender,
        block.timestamp + 300
    );

    require(tokensReceived >= minTokens, "Slippage exceeded");
}
```

## Gas Estimates

Typical gas costs for common operations (on Ethereum mainnet):

| Operation | Gas Cost | Notes |
|-----------|----------|-------|
| Deploy Token | ~1,500,000 | Including HokusaiParams deployment |
| Register Model | ~50,000 | |
| Create Pool | ~3,500,000 | Most expensive operation |
| Buy Tokens | ~200,000 | Varies with token supply |
| Sell Tokens | ~250,000 | Slightly higher due to burn |
| Deposit Fees | ~100,000 | |
| Batch Mint (10 recipients) | ~300,000 | Scales linearly |

**Note**: Gas costs are estimates and vary based on network conditions and contract state.

## Common Errors

### "CRR out of bounds"

Your CRR must be between 50,000 (5%) and 500,000 (50%) ppm.

```solidity
// ❌ Wrong
factory.createPoolWithParams(modelId, token, 1000, ...);  // Too low

// ✅ Correct
factory.createPoolWithParams(modelId, token, 100000, ...);  // 10%
```

### "Trade fee too high"

Trade fee cannot exceed 1,000 bps (10%).

```solidity
// ❌ Wrong
factory.createPoolWithParams(modelId, token, 100000, 1500, ...);

// ✅ Correct
factory.createPoolWithParams(modelId, token, 100000, 25, ...);  // 0.25%
```

### "Not authorized"

You need the appropriate role. Check with `hasRole()`:

```solidity
bool canMint = tokenManager.hasRole(MINTER_ROLE, msg.sender);
require(canMint, "Not authorized");
```

### "Model already registered"

Each model ID can only be registered once:

```solidity
// Check before registering
if (!modelRegistry.isRegisteredString(modelId)) {
    modelRegistry.registerStringModel(modelId, token, metricsType);
}
```

## Contract Events Reference

All events that off-chain systems should subscribe to, grouped by contract.

### TokenManager / DeployableTokenManager

| Event | Indexed Fields | Data Fields |
|---|---|---|
| `TokenDeployed` | `modelId`, `tokenAddress`, `deployer` | `name`, `symbol` |
| `ParamsDeployed` | `modelId`, `paramsAddress`, `deployer` | `tokensPerDeltaOne`, `infrastructureAccrualBps` |
| `AllocationDistributed` | `modelId`, `modelSupplierRecipient`, `investorRecipient` | `modelSupplierAllocation`, `investorAllocation` |
| `TokensMinted` | — | `modelId`, `to`, `amount` |
| `TokensBurned` | — | `modelId`, `from`, `amount` |
| `BatchMinted` | — | `modelId`, `recipients[]`, `amounts[]` |
| `ModelSupplierAllocationDistributed` | `modelId` | `recipient`, `amount` |

### DeltaVerifier

| Event | Indexed Fields | Data Fields |
|---|---|---|
| `DeltaOneAccepted` | `modelId`, `idempotencyKey`, `benchmarkSpecHash` | `attestationHash`, `datasetHash` |
| `EvaluationSubmitted` | `pipelineRunId`, `modelId` | — |
| `BudgetConstraintViolated` | `pipelineRunId`, `modelId` | `maxCostUsd`, `actualCostUsd` |

### UsageFeeRouter

| Event | Indexed Fields | Data Fields |
|---|---|---|
| `FeeDeposited` | `modelId`, `poolAddress`, `depositor` | `totalAmount`, `infrastructureAmount`, `profitAmount` |
| `BatchDeposited` | — | `totalAmount`, `modelCount` |
| `FeeSplitCalculated` | `modelId` | `totalAmount`, `infrastructureAmount`, `profitAmount` |

---

## InitialParams Tuple Shape

The `InitialParams` struct is required when calling `deployTokenWithAllocations`. It contains all per-model configuration including oracle price and vesting policy.

### Solidity Definition

```solidity
struct InitialParams {
    uint256 tokensPerDeltaOne;                   // Wei-scaled tokens per 1% improvement
    uint16  infrastructureAccrualBps;            // 1000-10000 (10%-100%)
    uint256 initialOraclePricePerThousandUsd;    // USD per 1000 API calls, 6-decimal convention
    bytes32 licenseHash;                         // keccak256 of license reference
    string  licenseURI;                          // URI to license document
    address governor;                            // Controls the token's LaunchTimelock, which holds GOV_ROLE
    IHokusaiParams.VestingConfig vestingConfig;  // Contributor reward vesting policy
}

struct VestingConfig {
    bool   enabled;                // Whether vesting is active
    uint16 immediateUnlockBps;     // Immediately unlocked portion (10000 = 100%)
    uint64 vestingDurationSeconds; // Linear vesting duration after cliff
    uint64 cliffSeconds;           // Cliff before vesting starts
}
```

### TypeScript Type

```typescript
interface InitialParams {
  tokensPerDeltaOne: bigint;
  infrastructureAccrualBps: number;
  initialOraclePricePerThousandUsd: bigint;
  licenseHash: string;    // bytes32 hex
  licenseURI: string;
  governor: string;       // address
  vestingConfig: {
    enabled: boolean;
    immediateUnlockBps: number;
    vestingDurationSeconds: number;
    cliffSeconds: number;
  };
}
```

### Example (no vesting)

```typescript
const params: InitialParams = {
  tokensPerDeltaOne: ethers.parseUnits("5000", 18),
  infrastructureAccrualBps: 8000,
  initialOraclePricePerThousandUsd: 3000000n, // $3.00 per 1000 calls
  licenseHash: ethers.keccak256(ethers.toUtf8Bytes("MIT")),
  licenseURI: "https://example.com/license",
  governor: "0x...",
  vestingConfig: {
    enabled: false,
    immediateUnlockBps: 10000,
    vestingDurationSeconds: 0,
    cliffSeconds: 0,
  },
};
```

---

## UsageFeeRouter Deposit Flow

The `UsageFeeRouter` routes API usage fees to the appropriate AMM pool and infrastructure reserve.

### Prerequisites

1. Caller must have `FEE_DEPOSITOR_ROLE` on UsageFeeRouter
2. Caller must approve UsageFeeRouter to spend the reserve token (USDC)
3. The model must have a registered AMM pool

### `depositFee`

```solidity
function depositFee(
    string memory modelId,
    uint256 amount,       // USDC amount (6 decimals)
    uint256 callCount     // Number of API calls this fee covers
) external;
```

**TypeScript:**

```typescript
const usdc = new ethers.Contract(usdcAddress, erc20Abi, signer);
await usdc.approve(usageFeeRouterAddress, amount);

const router = new ethers.Contract(usageFeeRouterAddress, usageFeeRouterAbi, signer);
await router.depositFee(modelId, amount, callCount);
```

### `batchDepositFees`

```solidity
function batchDepositFees(
    string[] memory modelIds,
    uint256[] memory amounts,
    uint256[] memory callCounts
) external;
```

All arrays must have the same length.

### Error Cases

| Revert Reason | Cause |
|---|---|
| `AccessControl: account ... is missing role ...` | Caller lacks `FEE_DEPOSITOR_ROLE` |
| `Amount must be positive` | `amount` is 0 |
| `ERC20: insufficient allowance` | USDC not approved for router |
| `Model not active` | Model has no registered pool |

---

## Frontend Wallet Flow Specification

This section specifies the behavioral contract for frontend wallet integrations. The frontend is in a separate repository; this serves as the interface specification.

### Network Detection

- **Expected chains:** Sepolia (`11155111`) for testnet, Ethereum mainnet (`1`) for production
- **Detection:** Compare `wallet.chainId` against the target chain
- **On mismatch:** Show a persistent banner: "Wrong network — please switch to {expected network}" with a "Switch Network" action that calls `wallet_switchEthereumChain`

### Token Approval Flow

Before any buy/sell, check the user's USDC allowance on the AMM pool:

```typescript
const allowance = await usdc.allowance(userAddress, poolAddress);
if (allowance < amount) {
  // Show "Approve USDC" step in the UI
  const tx = await usdc.approve(poolAddress, ethers.MaxUint256);
  await tx.wait(1);
  // On success, switch to the Buy/Sell step
}
```

### Buy Flow

```typescript
const expectedTokens = await pool.calculateBuyReturn(usdcAmount);
const minTokensOut = expectedTokens * (10000n - slippageBps) / 10000n;
const deadline = Math.floor(Date.now() / 1000) + deadlineSeconds;

const tx = await pool.buy(usdcAmount, minTokensOut, userAddress, deadline);
```

### Sell Flow

```typescript
const expectedUsdc = await pool.calculateSellReturn(tokenAmount);
const minReserveOut = expectedUsdc * (10000n - slippageBps) / 10000n;
const deadline = Math.floor(Date.now() / 1000) + deadlineSeconds;

const tx = await pool.sell(tokenAmount, minReserveOut, userAddress, deadline);
```

### IBR Disabled-Sell State

During the Initial Bonding Round (IBR), sells are disabled:

```typescript
const sellEnabled = await pool.isSellEnabled();
if (!sellEnabled) {
  // Disable the Sell button
  // Show message: "Selling is disabled during the Initial Bonding Round"
  // Optionally show IBR end time from pool.getPoolInfo()
}
```

### Error Handling

| Revert Reason | User-Visible Message |
|---|---|
| `"Transaction expired"` | "Transaction expired. Please try again." |
| `"Slippage limit exceeded"` / `minTokensOut` / `minReserveOut` not met | "Price moved beyond your slippage tolerance. Increase slippage or try a smaller amount." |
| `"Sells not enabled during IBR"` | "Selling is disabled during the Initial Bonding Round." |
| `"Reserve amount must be > 0"` / `"Token amount must be > 0"` | "Please enter an amount greater than zero." |
| `ACTION_REJECTED` (EIP-1193) | "Transaction was rejected in your wallet." |

### Recommended UX Flow

```
1. User connects wallet
   ├─ Wrong network? → Show network switch banner
   └─ Correct network → Continue

2. User selects Buy or Sell
   ├─ Sell selected + IBR active? → Show disabled state
   └─ Continue

3. User enters amount
   ├─ Insufficient balance? → Disable submit
   └─ Show estimated output with slippage info

4. User submits
   ├─ Allowance insufficient? → Step 1: Approve → Step 2: Trade
   └─ Allowance sufficient? → Execute trade

5. Transaction pending → Show spinner with tx hash link
   ├─ Success → Show confirmation with amounts
   └─ Revert → Show mapped error message from table above
```

---

## Next Steps

- [Backend Service Integration Guide](./backend-services.md) - Learn about fee collection and ML verification
- [Frontend Integration Guide](./frontend-development.md) - Build UIs with view functions
- [API Reference: HokusaiAMM](../api-reference/contracts/HokusaiAMM.md) - Detailed contract documentation
- [API Reference: HokusaiAMMFactory](../api-reference/contracts/HokusaiAMMFactory.md) - Factory contract reference
