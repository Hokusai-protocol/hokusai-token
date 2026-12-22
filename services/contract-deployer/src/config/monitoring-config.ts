import { readFileSync } from 'fs';
import { join } from 'path';
import { ethers } from 'ethers';
import { logger } from '../utils/logger';

/**
 * Monitoring Configuration
 *
 * Central configuration for AMM pool monitoring including:
 * - Alert thresholds
 * - Contract addresses
 * - Network settings
 * - Polling intervals
 */

export interface ContractAddresses {
  modelRegistry: string;
  tokenManager: string;
  hokusaiParams?: string;
  ammFactory: string;
  usageFeeRouter: string;
  deltaVerifier?: string;
  usdc: string;
}

export interface PoolConfig {
  modelId: string;
  tokenAddress: string;
  ammAddress: string;
  crr: number;
  tradeFee: number;
  protocolFee: number;
  ibrDuration: number;
  ibrEndsAt?: string;
  // Two-phase pricing parameters
  flatCurveThreshold: string; // e.g., "25000000000" (25k USDC, 6 decimals)
  flatCurvePrice: string; // e.g., "10000" ($0.01 USDC, 6 decimals)
}

export interface AlertThresholds {
  // Reserve monitoring
  minReserveUSD: number; // Minimum reserve in USD (set to 0 to disable absolute minimum alerts)
  // Recommend: Use reserveDropPercentage instead for better anomaly detection
  reserveDropPercentage: number; // Alert if reserve drops >X% in time window (detects exploits, bank runs)
  reserveDropWindowMs: number; // Time window for reserve drop detection (ms)

  // Price volatility
  priceChange1hPercentage: number; // Alert if price changes >X% in 1 hour
  priceChange24hPercentage: number; // Alert if price changes >X% in 24 hours

  // Trade size monitoring
  largeTradeUSD: number; // Alert on trades >X USD

  // Supply anomalies
  supplyChange1hPercentage: number; // Alert if supply changes >X% in 1 hour

  // Gas monitoring
  highGasGwei: number; // Warning if gas >X Gwei
  extremeGasGwei: number; // Critical if gas >X Gwei

  // Fee accumulation
  treasuryFeesThresholdUSD: number; // Alert if treasury accumulates >X USD

  // IBR monitoring
  ibrEndingInHours: number; // Alert X hours before IBR ends

  // Pause monitoring
  pausedDurationHours: number; // Alert if paused >X hours

  // Ingestion health (HOK-1698): detect a blind monitor (RPC down / stale or stuck head).
  ingestionHeartbeatIntervalMs: number; // How often the heartbeat samples the chain head
  ingestionRpcTimeoutMs: number; // Max time to wait for a chain-head sample before treating it as RPC failure
  ingestionStaleBlockMs: number; // Head timestamp older than now - this => stale chain/RPC
  ingestionStuckMs: number; // Head block number not advancing for this long => stuck

  // Primary RPC recovery. The backup is temporary: after a minimum dwell, require several
  // consecutive current-chain probes before recreating listeners on the primary endpoint.
  primaryRpcFailbackMinBackupMs: number;
  primaryRpcFailbackSuccesses: number;
  primaryRpcFailbackMaxBlockLag: number;

  // Backup RPC failover. The backup has a small quota, so a primary blip is first answered by
  // reconnecting to the primary; the backup is used only after consecutive heartbeat failures,
  // only if it survives a burst probe, and not again until a cooldown after it was rejected.
  backupRpcFailoverConsecutiveErrors: number;
  backupRpcRejectCooldownMs: number;
  backupRpcPollingIntervalMs: number; // HTTP filter/block polling interval while on the backup
}

export interface MonitoringConfig {
  network: string;
  chainId: number;
  rpcUrl: string;
  backupRpcUrl?: string;

  contracts: ContractAddresses;
  initialPools: PoolConfig[];

  thresholds: AlertThresholds;

  // Polling configuration (OPTIMIZED)
  statePollingIntervalMs: number; // Fallback polling interval (default: 5 min, was 12s)
  // Note: State updates are now event-driven, polling is just fallback
  eventPollingFromBlock: number | 'latest';
  factoryDeploymentBlock?: number;
  factoryLogPageSize?: number;

  // Alert configuration
  alertEmail: string;
  awsSesRegion: string;

  // Monitoring toggles
  enabled: boolean;
  poolDiscoveryEnabled: boolean; // Auto-discover new pools
  eventListenersEnabled: boolean; // Listen for blockchain events
  statePollingEnabled: boolean; // Poll pool state
  alertsEnabled: boolean; // Send alerts
}

/**
 * Default alert thresholds (based on monitoring-requirements.md)
 *
 * NOTE: minReserveUSD is set to 0 (disabled) because:
 * - New pools naturally start below arbitrary minimums
 * - Reserve drop detection is more effective at catching anomalies
 * - Absolute minimums create false positives for healthy new pools
 * To enable, set ALERT_RESERVE_MIN_USD environment variable
 */
export const DEFAULT_THRESHOLDS: AlertThresholds = {
  minReserveUSD: 0, // DISABLED: Use reserveDropPercentage for anomaly detection
  reserveDropPercentage: 20, // Alert if reserve drops >20% in 1h (detects exploits/bank runs)
  reserveDropWindowMs: 60 * 60 * 1000, // 1 hour

  priceChange1hPercentage: 20,
  priceChange24hPercentage: 50,

  largeTradeUSD: 10000,

  supplyChange1hPercentage: 15,

  highGasGwei: 200,
  extremeGasGwei: 500,

  treasuryFeesThresholdUSD: 50000,

  ibrEndingInHours: 24,

  pausedDurationHours: 1,

  // HOK-1698: sample the head each minute; a head older than 5 min or not advancing for 5 min is
  // unhealthy (Sepolia/mainnet ~12s blocks, so 5 min is ~25 missed blocks — clearly degraded).
  ingestionHeartbeatIntervalMs: 60 * 1000,
  ingestionRpcTimeoutMs: 10 * 1000,
  ingestionStaleBlockMs: 5 * 60 * 1000,
  ingestionStuckMs: 5 * 60 * 1000,
  primaryRpcFailbackMinBackupMs: 5 * 60 * 1000,
  primaryRpcFailbackSuccesses: 3,
  primaryRpcFailbackMaxBlockLag: 3,
  // Two 60s heartbeats: a sub-minute primary blip heals via reconnect, while a real outage reaches
  // the backup before ECS exhausts the readiness health check (3 x 30s) and replaces the task.
  backupRpcFailoverConsecutiveErrors: 2,
  backupRpcRejectCooldownMs: 15 * 60 * 1000,
  // ~10 filter subscriptions per pool are polled once per interval; per-block (4s) polling is what
  // exhausted the backup quota within hours.
  backupRpcPollingIntervalMs: 60 * 1000,
};

/**
 * Load deployment configuration from file
 */
export function loadDeploymentConfig(network: string): {
  contracts: ContractAddresses;
  pools: PoolConfig[];
  factoryDeploymentBlock?: number;
} {
  try {
    // Try multiple possible deployment paths (for Docker vs local development)
    const possiblePaths = [
      join(process.cwd(), 'deployments', `${network}-latest.json`), // Docker: /app/deployments
      join(process.cwd(), '..', '..', 'deployments', `${network}-latest.json`), // Local dev
      join(__dirname, '..', '..', 'deployments', `${network}-latest.json`), // Relative to compiled code
    ];

    let deploymentPath: string | undefined;
    for (const path of possiblePaths) {
      try {
        if (readFileSync(path, 'utf8')) {
          deploymentPath = path;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!deploymentPath) {
      throw new Error(
        `Could not find deployment file for ${network} in any of the expected locations`,
      );
    }

    const deployment = JSON.parse(readFileSync(deploymentPath, 'utf8'));

    // Parse pools with phase parameters
    const pools = (deployment.pools || []).map((p: any) => ({
      modelId: p.modelId,
      tokenAddress: p.tokenAddress,
      ammAddress: p.ammAddress,
      crr: p.crr,
      tradeFee: p.tradeFee,
      protocolFee: p.protocolFee,
      ibrDuration: p.ibrDuration,
      ibrEndsAt: p.ibrEndsAt,
      // Phase parameters (with defaults for legacy deployments)
      flatCurveThreshold: p.flatCurveThreshold || '0',
      flatCurvePrice: p.flatCurvePrice || '0',
    }));

    return {
      contracts: {
        modelRegistry: deployment.contracts.ModelRegistry,
        tokenManager: deployment.contracts.TokenManager,
        hokusaiParams: deployment.contracts.HokusaiParams,
        ammFactory: deployment.contracts.HokusaiAMMFactory,
        usageFeeRouter: deployment.contracts.UsageFeeRouter,
        deltaVerifier: deployment.contracts.DeltaVerifier,
        usdc:
          deployment.config?.usdcAddress ||
          deployment.contracts.MockUSDC ||
          deployment.contracts.USDC,
      },
      pools,
      factoryDeploymentBlock: deployment.deploymentBlocks?.HokusaiAMMFactory,
    };
  } catch (error) {
    throw new Error(`Failed to load deployment config for ${network}: ${error}`);
  }
}

/**
 * Create monitoring configuration from environment
 */
export function createMonitoringConfig(): MonitoringConfig {
  const network = process.env.NETWORK || 'mainnet';
  const chainId = network === 'mainnet' ? 1 : 11155111; // Sepolia
  const hasContractEnvOverrides = Boolean(
    process.env.MODEL_REGISTRY_ADDRESS ||
      process.env.TOKEN_MANAGER_ADDRESS ||
      process.env.FACTORY_ADDRESS ||
      process.env.AMM_FACTORY_ADDRESS ||
      process.env.USAGE_FEE_ROUTER_ADDRESS ||
      process.env.USDC_ADDRESS,
  );

  let contracts: ContractAddresses;
  let pools: PoolConfig[];
  let artifactFactoryBlock: number | undefined;
  try {
    ({
      contracts,
      pools,
      factoryDeploymentBlock: artifactFactoryBlock,
    } = loadDeploymentConfig(network));
  } catch (error) {
    if (!hasContractEnvOverrides) {
      throw error;
    }
    contracts = {
      modelRegistry: process.env.MODEL_REGISTRY_ADDRESS || '',
      tokenManager: process.env.TOKEN_MANAGER_ADDRESS || '',
      hokusaiParams: process.env.HOKUSAI_PARAMS_ADDRESS,
      ammFactory: process.env.FACTORY_ADDRESS || process.env.AMM_FACTORY_ADDRESS || '',
      usageFeeRouter: process.env.USAGE_FEE_ROUTER_ADDRESS || '',
      deltaVerifier: process.env.DELTA_VERIFIER_ADDRESS,
      usdc: process.env.USDC_ADDRESS || '',
    };
    pools = [];
    logger.warn('Deployment artifact unavailable; using monitoring contract env overrides', {
      network,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const configuredContracts: ContractAddresses = {
    modelRegistry: process.env.MODEL_REGISTRY_ADDRESS || contracts.modelRegistry,
    tokenManager: process.env.TOKEN_MANAGER_ADDRESS || contracts.tokenManager,
    hokusaiParams: process.env.HOKUSAI_PARAMS_ADDRESS || contracts.hokusaiParams,
    ammFactory:
      process.env.FACTORY_ADDRESS || process.env.AMM_FACTORY_ADDRESS || contracts.ammFactory,
    usageFeeRouter: process.env.USAGE_FEE_ROUTER_ADDRESS || contracts.usageFeeRouter,
    deltaVerifier: process.env.DELTA_VERIFIER_ADDRESS || contracts.deltaVerifier,
    usdc: process.env.USDC_ADDRESS || contracts.usdc,
  };

  const factoryAddress = configuredContracts.ammFactory?.toLowerCase();
  const matchingArtifactBlock =
    factoryAddress === contracts.ammFactory?.toLowerCase() ? artifactFactoryBlock : undefined;
  // The deployed legacy Sepolia monitor uses the May 15 factory rather than the network's
  // latest deployment artifact. Its first block with bytecode is 10,858,446.
  const legacySepoliaFactoryBlock =
    chainId === 11155111 && factoryAddress === '0xab1960f529b55ee6351deb5f510f31b1b9738161'
      ? 10_858_446
      : undefined;
  const factoryBlockOverride = process.env.MONITORING_FACTORY_DEPLOYMENT_BLOCK;
  const pageSizeOverride = process.env.MONITORING_FACTORY_LOG_PAGE_SIZE;

  // Build configuration
  const config: MonitoringConfig = {
    network,
    chainId,
    rpcUrl: process.env.MAINNET_RPC_URL || process.env.SEPOLIA_RPC_URL || '',
    backupRpcUrl: process.env.BACKUP_RPC_URL,

    contracts: configuredContracts,
    initialPools: hasContractEnvOverrides ? [] : pools,

    thresholds: {
      minReserveUSD: parseFloat(
        process.env.ALERT_RESERVE_MIN_USD || String(DEFAULT_THRESHOLDS.minReserveUSD),
      ),
      reserveDropPercentage: parseFloat(
        process.env.ALERT_RESERVE_DROP_PCT || String(DEFAULT_THRESHOLDS.reserveDropPercentage),
      ),
      reserveDropWindowMs: DEFAULT_THRESHOLDS.reserveDropWindowMs,

      priceChange1hPercentage: parseFloat(
        process.env.ALERT_PRICE_CHANGE_1H_PCT || String(DEFAULT_THRESHOLDS.priceChange1hPercentage),
      ),
      priceChange24hPercentage: parseFloat(
        process.env.ALERT_PRICE_CHANGE_24H_PCT ||
          String(DEFAULT_THRESHOLDS.priceChange24hPercentage),
      ),

      largeTradeUSD: parseFloat(
        process.env.ALERT_LARGE_TRADE_USD || String(DEFAULT_THRESHOLDS.largeTradeUSD),
      ),

      supplyChange1hPercentage: parseFloat(
        process.env.ALERT_SUPPLY_CHANGE_1H_PCT ||
          String(DEFAULT_THRESHOLDS.supplyChange1hPercentage),
      ),

      highGasGwei: parseFloat(
        process.env.ALERT_HIGH_GAS_GWEI || String(DEFAULT_THRESHOLDS.highGasGwei),
      ),
      extremeGasGwei: parseFloat(
        process.env.ALERT_EXTREME_GAS_GWEI || String(DEFAULT_THRESHOLDS.extremeGasGwei),
      ),

      treasuryFeesThresholdUSD: parseFloat(
        process.env.ALERT_TREASURY_FEES_USD || String(DEFAULT_THRESHOLDS.treasuryFeesThresholdUSD),
      ),

      ibrEndingInHours: parseFloat(
        process.env.ALERT_IBR_ENDING_HOURS || String(DEFAULT_THRESHOLDS.ibrEndingInHours),
      ),

      pausedDurationHours: parseFloat(
        process.env.ALERT_PAUSED_DURATION_HOURS || String(DEFAULT_THRESHOLDS.pausedDurationHours),
      ),

      ingestionHeartbeatIntervalMs: parseInt(
        process.env.ALERT_INGESTION_HEARTBEAT_MS ||
          String(DEFAULT_THRESHOLDS.ingestionHeartbeatIntervalMs),
        10,
      ),
      ingestionRpcTimeoutMs: parseInt(
        process.env.ALERT_INGESTION_RPC_TIMEOUT_MS ||
          String(DEFAULT_THRESHOLDS.ingestionRpcTimeoutMs),
        10,
      ),
      ingestionStaleBlockMs: parseInt(
        process.env.ALERT_INGESTION_STALE_BLOCK_MS ||
          String(DEFAULT_THRESHOLDS.ingestionStaleBlockMs),
        10,
      ),
      ingestionStuckMs: parseInt(
        process.env.ALERT_INGESTION_STUCK_MS || String(DEFAULT_THRESHOLDS.ingestionStuckMs),
        10,
      ),
      primaryRpcFailbackMinBackupMs: parseInt(
        process.env.ALERT_PRIMARY_RPC_FAILBACK_MIN_BACKUP_MS ||
          String(DEFAULT_THRESHOLDS.primaryRpcFailbackMinBackupMs),
        10,
      ),
      primaryRpcFailbackSuccesses: parseInt(
        process.env.ALERT_PRIMARY_RPC_FAILBACK_SUCCESSES ||
          String(DEFAULT_THRESHOLDS.primaryRpcFailbackSuccesses),
        10,
      ),
      primaryRpcFailbackMaxBlockLag: parseInt(
        process.env.ALERT_PRIMARY_RPC_FAILBACK_MAX_BLOCK_LAG ||
          String(DEFAULT_THRESHOLDS.primaryRpcFailbackMaxBlockLag),
        10,
      ),
      backupRpcFailoverConsecutiveErrors: parseInt(
        process.env.ALERT_BACKUP_RPC_FAILOVER_ERRORS ||
          String(DEFAULT_THRESHOLDS.backupRpcFailoverConsecutiveErrors),
        10,
      ),
      backupRpcRejectCooldownMs: parseInt(
        process.env.ALERT_BACKUP_RPC_REJECT_COOLDOWN_MS ||
          String(DEFAULT_THRESHOLDS.backupRpcRejectCooldownMs),
        10,
      ),
      backupRpcPollingIntervalMs: parseInt(
        process.env.BACKUP_RPC_POLLING_INTERVAL_MS ||
          String(DEFAULT_THRESHOLDS.backupRpcPollingIntervalMs),
        10,
      ),
    },

    statePollingIntervalMs: parseInt(process.env.MONITORING_INTERVAL_MS || '300000'), // 5 minutes fallback (was 12s)
    eventPollingFromBlock:
      !process.env.MONITORING_START_BLOCK || process.env.MONITORING_START_BLOCK === 'latest'
        ? 'latest'
        : Number(process.env.MONITORING_START_BLOCK),
    factoryDeploymentBlock: factoryBlockOverride
      ? Number(factoryBlockOverride)
      : (matchingArtifactBlock ?? legacySepoliaFactoryBlock),
    factoryLogPageSize: pageSizeOverride ? Number(pageSizeOverride) : undefined,

    alertEmail: process.env.ALERT_EMAIL || '',
    awsSesRegion: process.env.AWS_SES_REGION || 'us-east-1',

    enabled: process.env.MONITORING_ENABLED !== 'false',
    poolDiscoveryEnabled: process.env.POOL_DISCOVERY_ENABLED !== 'false',
    eventListenersEnabled: process.env.EVENT_LISTENERS_ENABLED !== 'false',
    statePollingEnabled: process.env.STATE_POLLING_ENABLED !== 'false',
    alertsEnabled: process.env.ALERTS_ENABLED !== 'false',
  };

  // Validate configuration
  validateMonitoringConfig(config);

  return config;
}

/**
 * Validate monitoring configuration
 */
function validateMonitoringConfig(config: MonitoringConfig): void {
  const errors: string[] = [];

  if (!config.rpcUrl) {
    errors.push('RPC URL is required (MAINNET_RPC_URL or SEPOLIA_RPC_URL)');
  }

  if (!ethers.isAddress(config.contracts.modelRegistry)) {
    errors.push('Invalid ModelRegistry address');
  }

  if (!ethers.isAddress(config.contracts.tokenManager)) {
    errors.push('Invalid TokenManager address');
  }

  if (!ethers.isAddress(config.contracts.ammFactory)) {
    errors.push('Invalid AMMFactory address');
  }

  if (!ethers.isAddress(config.contracts.usdc)) {
    errors.push('Invalid USDC address');
  }

  if (config.alertsEnabled && !config.alertEmail) {
    errors.push('Alert email is required when alerts are enabled (ALERT_EMAIL)');
  }

  if (config.statePollingIntervalMs < 1000) {
    errors.push('State polling interval must be at least 1000ms');
  }

  if (
    config.eventPollingFromBlock !== 'latest' &&
    (!Number.isSafeInteger(config.eventPollingFromBlock) || config.eventPollingFromBlock < 0)
  ) {
    errors.push('MONITORING_START_BLOCK must be latest or a nonnegative block number');
  }

  if (
    config.factoryDeploymentBlock !== undefined &&
    (!Number.isSafeInteger(config.factoryDeploymentBlock) || config.factoryDeploymentBlock < 0)
  ) {
    errors.push('MONITORING_FACTORY_DEPLOYMENT_BLOCK must be a nonnegative block number');
  }

  if (config.thresholds.primaryRpcFailbackMinBackupMs < 0) {
    errors.push('Primary RPC failback minimum backup duration cannot be negative');
  }

  if (config.thresholds.primaryRpcFailbackSuccesses < 1) {
    errors.push('Primary RPC failback must require at least one successful probe');
  }

  if (config.thresholds.primaryRpcFailbackMaxBlockLag < 0) {
    errors.push('Primary RPC failback maximum block lag cannot be negative');
  }

  if (config.thresholds.backupRpcFailoverConsecutiveErrors < 1) {
    errors.push('Backup RPC failover must require at least one heartbeat failure');
  }

  if (config.thresholds.backupRpcPollingIntervalMs < 1000) {
    errors.push('Backup RPC polling interval must be at least 1000ms');
  }

  if (errors.length > 0) {
    throw new Error(`Monitoring configuration validation failed:\n${errors.join('\n')}`);
  }
}

/**
 * Get human-readable configuration summary
 */
export function getConfigSummary(config: MonitoringConfig): string {
  return `
Monitoring Configuration
========================
Network:        ${config.network} (Chain ID: ${config.chainId})
RPC:            ${config.rpcUrl.substring(0, 50)}...
Backup RPC:     ${config.backupRpcUrl ? 'Configured' : 'None'}
RPC Failback:   ${config.thresholds.primaryRpcFailbackSuccesses} healthy probes after ${
    config.thresholds.primaryRpcFailbackMinBackupMs
  }ms minimum backup dwell

Contracts:
  ModelRegistry:    ${config.contracts.modelRegistry}
  TokenManager:     ${config.contracts.tokenManager}
  AMMFactory:       ${config.contracts.ammFactory}
  UsageFeeRouter:   ${config.contracts.usageFeeRouter}
  USDC:             ${config.contracts.usdc}

Initial Pools:    ${config.initialPools.length} pools
  ${config.initialPools
    .map((p) => {
      const threshold =
        p.flatCurveThreshold !== '0'
          ? `$${(Number(p.flatCurveThreshold) / 1e6).toLocaleString()}`
          : 'N/A';
      const price =
        p.flatCurvePrice !== '0' ? `$${(Number(p.flatCurvePrice) / 1e6).toFixed(2)}` : 'N/A';
      return `- ${p.modelId}: ${p.ammAddress}\n    Threshold: ${threshold}, Flat Price: ${price}`;
    })
    .join('\n  ')}

Alert Thresholds:
  Reserve Drop:     >${config.thresholds.reserveDropPercentage}% in 1h
  Price Change:     >${config.thresholds.priceChange1hPercentage}% in 1h
  Large Trade:      >$${config.thresholds.largeTradeUSD.toLocaleString()}
  Min Reserve:      $${config.thresholds.minReserveUSD.toLocaleString()}

Polling:
  State Interval:   ${config.statePollingIntervalMs}ms (${config.statePollingIntervalMs / 1000}s)
  Event From Block: ${config.eventPollingFromBlock}

Alerts:
  Email:            ${config.alertEmail}
  AWS SES Region:   ${config.awsSesRegion}

Features:
  Monitoring:       ${config.enabled ? 'ENABLED' : 'DISABLED'}
  Pool Discovery:   ${config.poolDiscoveryEnabled ? 'ENABLED' : 'DISABLED'}
  Event Listeners:  ${config.eventListenersEnabled ? 'ENABLED' : 'DISABLED'}
  State Polling:    ${config.statePollingEnabled ? 'ENABLED' : 'DISABLED'}
  Alerts:           ${config.alertsEnabled ? 'ENABLED' : 'DISABLED'}
========================
`;
}
