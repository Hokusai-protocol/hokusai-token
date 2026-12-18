import { confirmEvent } from './chain-event';
import { ethers } from 'ethers';
import { logger } from '../utils/logger';
import { PoolConfig } from '../config/monitoring-config';
import { IncidentStore } from './incident-store';

/**
 * Pool Discovery Service
 *
 * Automatically discovers AMM pools by:
 * 1. Loading initial pools from deployment artifact
 * 2. Listening for PoolCreated events from HokusaiAMMFactory
 * 3. Querying factory for all existing pools
 *
 * New pools are automatically added to monitoring.
 */

export type PoolDiscoveryOrigin = 'bootstrap' | 'historical' | 'live';

export interface PoolDiscoveredCallback {
  (pool: PoolConfig, origin: PoolDiscoveryOrigin): Promise<void>;
}

const POOL_CREATED_EVENTS = [
  'PoolCreated(string,address,address,uint256,uint256,uint16,uint256)',
  'PoolCreated(string,address,address,uint256,uint256,uint256)',
];
const MAX_FACTORY_LOG_PAGE_SIZE = 10_000;
const FACTORY_FEE_CACHE_TTL_MS = 365 * 86_400_000;

export class PoolDiscovery {
  private provider: ethers.Provider;
  private factoryAddress: string;
  private factoryContract: ethers.Contract;
  private discoveredPools: Map<string, PoolConfig> = new Map(); // poolAddress -> PoolConfig
  private callbacks: PoolDiscoveredCallback[] = [];
  private isListening: boolean = false;
  private readonly deploymentBlock: number;
  private readonly logPageSize: number;
  private readonly store: IncidentStore;

  // Factory ABI (just the events and functions we need)
  private static readonly FACTORY_ABI = [
    'event PoolCreated(string indexed modelId, address indexed poolAddress, address indexed tokenAddress, uint256 crr, uint256 tradeFee, uint16 protocolFeeBps, uint256 ibrDuration)',
    'event PoolCreated(string indexed modelId, address indexed poolAddress, address indexed tokenAddress, uint256 crr, uint256 tradeFee, uint256 ibrDuration)',
    'function getPoolByModelId(string modelId) view returns (address)',
    'function getAllPools() view returns (address[])',
  ];

  constructor(
    provider: ethers.Provider,
    factoryAddress: string,
    private readonly modernEvents = false,
    options: { deploymentBlock?: number; logPageSize?: number; store?: IncidentStore } = {},
  ) {
    this.deploymentBlock = options.deploymentBlock ?? 0;
    this.logPageSize = options.logPageSize ?? MAX_FACTORY_LOG_PAGE_SIZE;
    if (!Number.isSafeInteger(this.deploymentBlock) || this.deploymentBlock < 0) {
      throw new Error('Factory deployment block must be a nonnegative integer');
    }
    if (
      !Number.isSafeInteger(this.logPageSize) ||
      this.logPageSize < 1 ||
      this.logPageSize > MAX_FACTORY_LOG_PAGE_SIZE
    ) {
      throw new Error('MONITORING_FACTORY_LOG_PAGE_SIZE must be an integer from 1 to 10000');
    }
    this.provider = provider;
    this.factoryAddress = factoryAddress;
    this.factoryContract = new ethers.Contract(factoryAddress, PoolDiscovery.FACTORY_ABI, provider);
    this.store = options.store ?? new IncidentStore(factoryAddress.toLowerCase());
  }

  /**
   * Rebind discovery to a replacement provider while preserving the pool inventory.
   * Callers are responsible for restarting the live listener after rebinding.
   */
  setProvider(provider: ethers.Provider): void {
    this.stopListening();
    this.provider = provider;
    this.factoryContract = new ethers.Contract(
      this.factoryAddress,
      PoolDiscovery.FACTORY_ABI,
      provider,
    );
  }

  /**
   * Register a callback to be notified when new pools are discovered
   */
  onPoolDiscovered(callback: PoolDiscoveredCallback): void {
    this.callbacks.push(callback);
  }

  /**
   * Add initial pools from deployment artifact
   */
  async addInitialPools(pools: PoolConfig[]): Promise<void> {
    logger.info(`Adding ${pools.length} initial pools to monitoring`);

    for (const pool of pools) {
      if (this.discoveredPools.has(pool.ammAddress)) {
        logger.warn(`Pool ${pool.ammAddress} already discovered, skipping`);
        continue;
      }

      this.discoveredPools.set(pool.ammAddress, pool);
      logger.info(`Initial pool added: ${pool.modelId} at ${pool.ammAddress}`);

      // Notify callbacks
      await this.notifyCallbacks(pool, 'bootstrap');
    }

    logger.info(`Initial pool discovery complete: ${this.discoveredPools.size} pools`);
  }

  /**
   * Query factory for all existing pools
   * Useful for discovering pools created before monitoring started
   */
  async discoverExistingPools(strict = false): Promise<void> {
    try {
      logger.info('Querying factory for existing pools...');

      // Check if factory has getAllPools function
      const code = await this.provider.getCode(this.factoryAddress);
      if (code === '0x') {
        throw new Error('Factory contract not found at address');
      }

      // Try to get all pools from factory
      try {
        const getAllPools = this.factoryContract.getAllPools;
        if (!getAllPools) {
          throw new Error('getAllPools method not found on factory contract');
        }
        const poolAddresses: string[] = await getAllPools();
        logger.info(`Factory reports ${poolAddresses.length} existing pools`);
        const newAddresses = poolAddresses.filter((address) => !this.discoveredPools.has(address));
        const fees = this.modernEvents ? undefined : await this.loadCreationFees(newAddresses);

        for (const poolAddress of newAddresses) {
          if (this.discoveredPools.has(poolAddress)) {
            continue; // Already discovered
          }

          // Get pool details
          const poolConfig = await this.getPoolConfig(poolAddress, fees?.get(poolAddress) ?? 0);
          if (!poolConfig && strict) {
            throw new Error(`Cannot initialize discovered pool ${poolAddress}`);
          }
          if (poolConfig && !this.discoveredPools.has(poolAddress)) {
            this.discoveredPools.set(poolAddress, poolConfig);
            logger.info(`Existing pool discovered: ${poolConfig.modelId} at ${poolAddress}`);
            await this.notifyCallbacks(poolConfig, 'bootstrap');
          }
        }
      } catch (error) {
        if (strict) {
          throw error;
        }
        logger.warn('Factory.getAllPools() not available, will rely on events only');
      }
    } catch (error) {
      logger.error('Failed to discover existing pools:', error);
      if (strict) {
        throw error;
      }
    }
  }

  /**
   * Start listening for PoolCreated events
   */
  async startListening(fromBlock: number | 'latest' = 'latest'): Promise<void> {
    if (this.isListening) {
      logger.warn('Pool discovery already listening');
      return;
    }

    logger.info(`Starting pool discovery listener from block: ${fromBlock}`);

    try {
      for (const signature of POOL_CREATED_EVENTS) {
        await this.factoryContract.on(signature, (...args: any[]) => {
          const payload = args.pop();
          void (async () => {
            const event = await confirmEvent(
              this.provider,
              payload,
              Number(process.env.MONITORING_CONFIRMATIONS || '2'),
            );
            if (!event) {
              return;
            }
            const poolAddress = String(args[1]);
            if (this.discoveredPools.has(poolAddress)) {
              return;
            }
            const protocolFeeBps = signature === POOL_CREATED_EVENTS[0] ? Number(args[5]) : 0;
            const pool = await this.getPoolConfig(poolAddress, protocolFeeBps);
            if (!pool || this.discoveredPools.has(pool.ammAddress)) {
              return;
            }
            this.discoveredPools.set(pool.ammAddress, pool);
            await this.notifyCallbacks(pool, 'live');
          })().catch((error) => logger.error('Failed to handle PoolCreated event', { error }));
        });
      }

      this.isListening = true;
      logger.info('Pool discovery listener started');

      // Also query for historical events if not starting from latest
      if (fromBlock !== 'latest') {
        await this.queryHistoricalPoolCreatedEvents(fromBlock);
      }
    } catch (error) {
      logger.error('Failed to start pool discovery listener:', error);
      throw error;
    }
  }

  /**
   * Stop listening for PoolCreated events
   */
  stopListening(): void {
    if (!this.isListening) {
      return;
    }

    logger.info('Stopping pool discovery listener');
    void this.factoryContract.removeAllListeners();
    this.isListening = false;
    logger.info('Pool discovery listener stopped');
  }

  /**
   * Query historical PoolCreated events
   */
  private async queryHistoricalPoolCreatedEvents(fromBlock: number): Promise<void> {
    try {
      const currentBlock = await this.provider.getBlockNumber();
      logger.info(
        `Querying historical PoolCreated events from block ${fromBlock} to ${currentBlock}`,
      );

      for await (const events of this.queryCreationEvents(fromBlock, currentBlock)) {
        for (const event of events) {
          const { modelId, poolAddress, tokenAddress, crr, tradeFee, protocolFeeBps, ibrDuration } =
            event.args;
          await this.handlePoolCreated(
            {
              modelId,
              poolAddress,
              tokenAddress,
              crr: Number(crr),
              tradeFee: Number(tradeFee),
              protocolFeeBps: Number(protocolFeeBps || 0),
              ibrDuration: Number(ibrDuration),
              event,
            },
            'historical',
          );
        }
      }
    } catch (error) {
      logger.error('Failed to query historical PoolCreated events:', error);
    }
  }

  private async *queryCreationEvents(fromBlock: number, toBlock: number) {
    const factory = this.factoryContract;
    for (let start = Math.max(fromBlock, this.deploymentBlock); start <= toBlock; ) {
      const end = Math.min(start + this.logPageSize - 1, toBlock);
      const logs = await factory.queryFilter([POOL_CREATED_EVENTS], start, end);
      yield logs
        .filter((log): log is ethers.EventLog => log instanceof ethers.EventLog)
        .sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
      start = end + 1;
    }
  }

  private async loadCreationFees(poolAddresses: string[]): Promise<Map<string, number>> {
    const fees = new Map<string, number>();
    const missing = new Set<string>();
    for (const address of poolAddresses) {
      const fee = await this.store.get<number>(`pool-creation-fee:${address}`);
      if (fee === null) {
        missing.add(address);
      } else {
        fees.set(address, fee);
      }
    }
    if (missing.size === 0) {
      return fees;
    }

    const [head, finalized] = await Promise.all([
      this.provider.getBlockNumber(),
      this.provider.getBlock('finalized'),
    ]);
    for await (const events of this.queryCreationEvents(this.deploymentBlock, head)) {
      for (const event of events) {
        const address = String(event.args.poolAddress);
        if (missing.delete(address)) {
          const fee = Number(event.args.protocolFeeBps ?? 0);
          fees.set(address, fee);
          if (finalized && event.blockNumber <= finalized.number) {
            await this.store.put(`pool-creation-fee:${address}`, fee, FACTORY_FEE_CACHE_TTL_MS);
          }
        }
      }
      if (missing.size === 0) {
        break;
      }
    }
    if (missing.size > 0) {
      logger.warn('No PoolCreated event found for existing pools, defaulting protocol fee to 0', {
        pools: [...missing],
      });
    }
    return fees;
  }

  /**
   * Handle PoolCreated event
   */
  private async handlePoolCreated(
    data: {
      modelId: string;
      poolAddress: string;
      tokenAddress: string;
      crr: number;
      tradeFee: number;
      protocolFeeBps: number;
      ibrDuration: number;
      event: ethers.EventLog;
    },
    origin: PoolDiscoveryOrigin,
  ): Promise<void> {
    const {
      modelId: indexedModelId,
      poolAddress,
      tokenAddress,
      crr,
      tradeFee,
      protocolFeeBps,
      ibrDuration,
      event,
    } = data;

    const modelId =
      typeof indexedModelId === 'string'
        ? indexedModelId
        : String(
            await new ethers.Contract(
              poolAddress,
              ['function modelId() view returns(string)'],
              this.provider,
            ).getFunction('modelId')(),
          );
    // Check if already discovered
    if (this.discoveredPools.has(poolAddress)) {
      logger.debug(`Pool ${poolAddress} already discovered, ignoring duplicate event`);
      return;
    }

    logger.info(`🏊 New pool discovered: ${modelId} at ${poolAddress}`);
    logger.info(`   Token: ${tokenAddress}`);
    logger.info(`   CRR: ${crr / 10000}%`);
    logger.info(`   Trade Fee: ${tradeFee / 100}%`);
    logger.info(`   Protocol Fee: ${protocolFeeBps / 100}%`);
    logger.info(`   IBR Duration: ${ibrDuration / 86400} days`);
    logger.info(`   Block: ${event.blockNumber}, Tx: ${event.transactionHash}`);

    // Calculate IBR end time
    const block = await event.getBlock();
    const ibrEndsAt = new Date((block.timestamp + ibrDuration) * 1000).toISOString();

    // Fetch phase parameters from pool contract
    const pool = new ethers.Contract(
      poolAddress,
      [
        'function FLAT_CURVE_THRESHOLD() view returns (uint256)',
        'function FLAT_CURVE_PRICE() view returns (uint256)',
      ],
      this.provider,
    );

    const thresholdFn = pool.FLAT_CURVE_THRESHOLD;
    const priceFn = pool.FLAT_CURVE_PRICE;

    if (!thresholdFn || !priceFn) {
      throw new Error('Phase parameter methods not found on pool contract');
    }

    const flatCurveThreshold = await thresholdFn();
    const flatCurvePrice = await priceFn();

    logger.info(`   Flat Curve Threshold: ${ethers.formatUnits(flatCurveThreshold, 6)} USDC`);
    logger.info(`   Flat Curve Price: $${ethers.formatUnits(flatCurvePrice, 6)}`);

    // Create pool config
    const poolConfig: PoolConfig = {
      modelId,
      tokenAddress,
      ammAddress: poolAddress,
      crr,
      tradeFee,
      protocolFee: protocolFeeBps,
      ibrDuration,
      ibrEndsAt,
      flatCurveThreshold: flatCurveThreshold.toString(),
      flatCurvePrice: flatCurvePrice.toString(),
    };

    // Store pool
    this.discoveredPools.set(poolAddress, poolConfig);

    // Notify callbacks
    await this.notifyCallbacks(poolConfig, origin);

    logger.info(
      `✅ Pool ${modelId} added to monitoring (${this.discoveredPools.size} total pools)`,
    );
  }

  /**
   * Get pool configuration by querying the pool contract.
   *
   * `protocolFeeBps` comes from the factory's creation event. The pool view calls
   * are made independently so one missing getter on an older pool version cannot
   * fail the whole config (a single `Promise.all` rejection would drop the pool).
   */
  private async getPoolConfig(
    poolAddress: string,
    protocolFeeBps: number,
  ): Promise<PoolConfig | null> {
    try {
      const poolAbi = [
        'function modelId() view returns (string)',
        'function hokusaiToken() view returns (address)',
        'function crr() view returns (uint256)',
        'function tradeFee() view returns (uint256)',
        'function buyOnlyUntil() view returns (uint256)',
        'function FLAT_CURVE_THRESHOLD() view returns (uint256)',
        'function FLAT_CURVE_PRICE() view returns (uint256)',
      ];

      const pool = new ethers.Contract(poolAddress, poolAbi, this.provider);

      const callView = async (name: string): Promise<unknown> => {
        const fn = pool[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
        if (!fn) {
          throw new Error(`method ${name}() not present on pool`);
        }
        return fn();
      };

      const [modelIdR, tokenR, crrR, tradeFeeR, buyOnlyUntilR, thresholdR, priceR] =
        await Promise.allSettled([
          callView('modelId'),
          callView('hokusaiToken'),
          callView('crr'),
          callView('tradeFee'),
          callView('buyOnlyUntil'),
          callView('FLAT_CURVE_THRESHOLD'),
          callView('FLAT_CURVE_PRICE'),
        ]);

      // Identity fields are required; everything else degrades to a logged default
      // so a single missing/renamed getter doesn't drop the pool from monitoring.
      if (modelIdR.status !== 'fulfilled' || tokenR.status !== 'fulfilled') {
        logger.error(
          `Failed to get pool config for ${poolAddress}: missing required modelId()/hokusaiToken() getters`,
        );
        return null;
      }

      const orDefault = <T>(
        result: PromiseSettledResult<unknown>,
        name: string,
        fallback: T,
      ): T => {
        if (result.status === 'fulfilled') {
          return result.value as T;
        }
        logger.warn(
          `Pool ${poolAddress}: ${name}() unavailable, defaulting (${String(result.reason)})`,
        );
        return fallback;
      };

      const crr = orDefault<bigint>(crrR, 'crr', 0n);
      const tradeFee = orDefault<bigint>(tradeFeeR, 'tradeFee', 0n);
      const buyOnlyUntil = orDefault<bigint>(buyOnlyUntilR, 'buyOnlyUntil', 0n);
      const flatCurveThreshold = orDefault<bigint>(thresholdR, 'FLAT_CURVE_THRESHOLD', 0n);
      const flatCurvePrice = orDefault<bigint>(priceR, 'FLAT_CURVE_PRICE', 0n);

      const currentTime = Math.floor(Date.now() / 1000);
      const ibrDuration =
        Number(buyOnlyUntil) > currentTime ? Number(buyOnlyUntil) - currentTime : 0;
      const ibrEndsAt = new Date(Number(buyOnlyUntil) * 1000).toISOString();

      return {
        modelId: modelIdR.value as string,
        tokenAddress: tokenR.value as string,
        ammAddress: poolAddress,
        crr: Number(crr),
        tradeFee: Number(tradeFee),
        protocolFee: protocolFeeBps,
        ibrDuration,
        ibrEndsAt,
        flatCurveThreshold: flatCurveThreshold.toString(),
        flatCurvePrice: flatCurvePrice.toString(),
      };
    } catch (error) {
      logger.error(`Failed to get pool config for ${poolAddress}:`, error);
      return null;
    }
  }

  /**
   * Notify all registered callbacks about a new pool
   */
  private async notifyCallbacks(pool: PoolConfig, origin: PoolDiscoveryOrigin): Promise<void> {
    for (const callback of this.callbacks) {
      try {
        await callback(pool, origin);
      } catch (error) {
        logger.error(`Pool discovery callback failed for ${pool.modelId}:`, error);
      }
    }
  }

  /**
   * Get all discovered pools
   */
  getDiscoveredPools(): PoolConfig[] {
    return Array.from(this.discoveredPools.values());
  }

  /**
   * Get pool by address
   */
  getPool(poolAddress: string): PoolConfig | undefined {
    return this.discoveredPools.get(poolAddress);
  }

  /**
   * Get pool count
   */
  getPoolCount(): number {
    return this.discoveredPools.size;
  }

  /**
   * Check if pool is discovered
   */
  hasPool(poolAddress: string): boolean {
    return this.discoveredPools.has(poolAddress);
  }
}
