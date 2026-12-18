import { ethers } from 'ethers';
import { PoolDiscovery, PoolDiscoveryOrigin } from '../../../src/monitoring/pool-discovery';
import { PoolConfig } from '../../../src/config/monitoring-config';
import { IncidentStore } from '../../../src/monitoring/incident-store';

const pool: PoolConfig = {
  modelId: 'model-1',
  tokenAddress: '0x0000000000000000000000000000000000000001',
  ammAddress: '0x0000000000000000000000000000000000000002',
  crr: 200_000,
  tradeFee: 30,
  protocolFee: 10,
  ibrDuration: 0,
  flatCurveThreshold: '0',
  flatCurvePrice: '0',
};

const factoryAddress = '0x0000000000000000000000000000000000000003';
const legacyEvent = 'PoolCreated(string,address,address,uint256,uint256,uint16,uint256)';
const modernEvent = 'PoolCreated(string,address,address,uint256,uint256,uint256)';

function historyFixture(store: IncidentStore, finalizedBlock = 15_000) {
  const abi = new ethers.Interface([
    `event PoolCreated(string indexed modelId, address indexed poolAddress, address indexed tokenAddress, uint256 crr, uint256 tradeFee, uint16 protocolFeeBps, uint256 ibrDuration)`,
    'function getAllPools() view returns (address[])',
  ]);
  const latest = 15_001;
  const blockNumber = 15_000;
  const encoded = abi.encodeEventLog(abi.getEvent(legacyEvent)!, [
    pool.modelId,
    pool.ammAddress,
    pool.tokenAddress,
    pool.crr,
    pool.tradeFee,
    pool.protocolFee,
    1,
  ]);
  const query = jest.fn(({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) =>
    Promise.resolve(fromBlock <= blockNumber && blockNumber <= toBlock ? [log] : []),
  );
  const rpc = {
    get provider() {
      return rpc;
    },
    getBlockNumber: () => Promise.resolve(latest),
    getBlock: () => Promise.resolve({ number: finalizedBlock }),
    getCode: () => Promise.resolve('0x01'),
    getLogs: query,
    call: () => Promise.resolve(abi.encodeFunctionResult('getAllPools', [[pool.ammAddress]])),
    on: jest.fn().mockResolvedValue(undefined),
  };
  const provider = rpc as unknown as ethers.Provider;
  const log = new ethers.Log(
    {
      ...encoded,
      address: factoryAddress,
      blockNumber,
      blockHash: ethers.ZeroHash,
      transactionHash: ethers.ZeroHash,
      removed: false,
      index: 0,
      transactionIndex: 0,
    },
    provider,
  );
  const discovery = new PoolDiscovery(provider, factoryAddress, false, {
    deploymentBlock: 5_000,
    store,
  });
  const internal = discovery as unknown as {
    getPoolConfig(address: string, fee: number): Promise<PoolConfig>;
  };
  jest
    .spyOn(internal, 'getPoolConfig')
    .mockImplementation((_, protocolFee) => Promise.resolve({ ...pool, protocolFee }));
  return { discovery, provider, query };
}

describe('PoolDiscovery origins', () => {
  it('marks configured startup inventory as bootstrap discovery', async () => {
    const discovery = new PoolDiscovery({} as ethers.Provider, factoryAddress);
    const callback = jest.fn<Promise<void>, [PoolConfig, PoolDiscoveryOrigin]>(() =>
      Promise.resolve(),
    );
    discovery.onPoolDiscovered(callback);

    await discovery.addInitialPools([pool]);

    expect(callback).toHaveBeenCalledWith(pool, 'bootstrap');
  });

  it('pages legacy metadata from the deployment block and reuses finalized fees after restart', async () => {
    const entries = new Map<string, string>();
    const redis = {
      get: (key: string) => Promise.resolve(entries.get(key) ?? null),
      set: (key: string, value: string) => Promise.resolve(entries.set(key, value)),
      del: (key: string) => Promise.resolve(entries.delete(key)),
    };
    const { discovery, query } = historyFixture(new IncidentStore('factory-history', redis));
    await discovery.discoverExistingPools(true);
    expect(query.mock.calls.map(([{ fromBlock, toBlock }]) => [fromBlock, toBlock])).toEqual([
      [5_000, 14_999],
      [15_000, 15_001],
    ]);
    expect(discovery.getDiscoveredPools()[0].protocolFee).toBe(pool.protocolFee);

    const restarted = historyFixture(new IncidentStore('factory-history', redis));
    await restarted.discovery.discoverExistingPools(true);
    expect(restarted.query).not.toHaveBeenCalled();
    expect(restarted.discovery.getDiscoveredPools()[0].protocolFee).toBe(pool.protocolFee);
  });

  it('can recover a recent fee without caching it before finality', async () => {
    const store = new IncidentStore('recent-factory-history');
    const { discovery } = historyFixture(store, 14_999);
    await discovery.discoverExistingPools(true);
    expect(discovery.getDiscoveredPools()[0].protocolFee).toBe(pool.protocolFee);
    expect(await store.get(`pool-creation-fee:${pool.ammAddress}`)).toBeNull();
  });

  it('uses both factory topics and configurable pages for a historical listener start', async () => {
    const { provider, query } = historyFixture(new IncidentStore('historical-listener'));
    const discovery = new PoolDiscovery(provider, factoryAddress, true, {
      deploymentBlock: 5_000,
      logPageSize: 4_000,
    });
    await discovery.addInitialPools([pool]);
    await discovery.startListening(1);
    expect(query.mock.calls.map(([{ fromBlock, toBlock }]) => [fromBlock, toBlock])).toEqual([
      [5_000, 8_999],
      [9_000, 12_999],
      [13_000, 15_001],
    ]);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        address: factoryAddress,
        topics: [[ethers.id(legacyEvent), ethers.id(modernEvent)].sort()],
      }),
    );
  });
});
