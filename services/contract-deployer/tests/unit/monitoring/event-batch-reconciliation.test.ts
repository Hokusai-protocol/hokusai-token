import { ethers } from 'ethers';
import { EventListener } from '../../../src/monitoring/event-listener';
import { IncidentStore } from '../../../src/monitoring/incident-store';
import { DEFAULT_THRESHOLDS, PoolConfig } from '../../../src/config/monitoring-config';

const makePool = (byte: string): PoolConfig =>
  ({ ammAddress: ethers.getAddress('0x' + byte.repeat(20)), modelId: byte }) as PoolConfig;
const poolA = makePool('aa');
const poolB = makePool('bb');
const poolC = makePool('cc');
const hash = (n: number): string => ethers.zeroPadValue(ethers.toBeHex(n), 32);
const checkpoint = (pool: PoolConfig): string => `event-checkpoint:${pool.ammAddress}`;

function fixture() {
  const abi = new ethers.Interface((EventListener as any).POOL_ABI);
  const getLogs = jest.fn().mockResolvedValue([]);
  const head = jest.fn().mockResolvedValue(1001); // two confirmations: head is 1000
  const provider = {
    getBlockNumber: head,
    getLogs,
    waitForTransaction: jest.fn().mockResolvedValue({ blockHash: hash(1) }),
    getBlock: jest.fn().mockResolvedValue({ hash: hash(1), timestamp: 123 }),
  } as unknown as ethers.Provider;
  const store = new IncidentStore('batch');
  const listener = new EventListener(provider, DEFAULT_THRESHOLDS, {}, store, 2);
  const handlers = new Map<PoolConfig, jest.Mock>();
  const pageQueries = new Map<PoolConfig, jest.Mock>();
  for (const pool of [poolA, poolB, poolC]) {
    const handler = jest.fn().mockResolvedValue(undefined);
    const queryFilter = jest.fn().mockResolvedValue([]);
    handlers.set(pool, handler);
    pageQueries.set(pool, queryFilter);
    (listener as any).poolContracts.set(pool.ammAddress, { interface: abi, queryFilter });
    (listener as any).handlers.set(pool.ammAddress, new Map([['Paused(address)', handler]]));
  }
  const pausedLog = (pool: PoolConfig, blockNumber: number, index = 0): ethers.Log => {
    const { data, topics } = abi.encodeEventLog('Paused', [poolC.ammAddress]);
    return new ethers.Log(
      {
        address: pool.ammAddress,
        blockHash: hash(1),
        blockNumber,
        data,
        index,
        removed: false,
        topics,
        transactionHash: hash(blockNumber * 100 + index),
        transactionIndex: 0,
      },
      provider,
    );
  };
  return { listener, provider, store, head, getLogs, handlers, pageQueries, pausedLog };
}

describe('batched pool reconciliation', () => {
  it('covers every current pool with one block number and one log request', async () => {
    const f = fixture();
    await f.listener.reconcilePools([poolA, poolB, poolC]);

    expect(f.head).toHaveBeenCalledTimes(1);
    expect(f.getLogs).toHaveBeenCalledTimes(1);
    expect(f.getLogs).toHaveBeenCalledWith({
      address: [poolA.ammAddress, poolB.ammAddress, poolC.ammAddress],
      fromBlock: 988,
      toBlock: 1000,
    });
    for (const pool of [poolA, poolB, poolC]) {
      expect(f.pageQueries.get(pool)).not.toHaveBeenCalled();
      expect(f.listener.isCaughtUp(pool.ammAddress)).toBe(true);
      expect(await f.store.get(checkpoint(pool))).toBe(1000);
    }
  });

  it('sends each decoded event only to its own pool, in chain order', async () => {
    const f = fixture();
    const unknown = f.pausedLog(poolA, 993);
    f.getLogs.mockResolvedValue([
      f.pausedLog(poolA, 995, 2),
      f.pausedLog(poolB, 994),
      new ethers.Log({ ...unknown, topics: [ethers.id('Unknown()')] } as any, f.provider),
      f.pausedLog(poolA, 995, 1),
    ]);
    await f.listener.reconcilePools([poolA, poolB, poolC]);

    const calls = f.handlers.get(poolA)!.mock.calls;
    expect(calls.map(([args]) => args)).toEqual([[poolC.ammAddress], [poolC.ammAddress]]);
    expect(calls.map(([, event]) => event.index)).toEqual([1, 2]);
    expect(f.handlers.get(poolB)).toHaveBeenCalledTimes(1);
    expect(f.handlers.get(poolC)).not.toHaveBeenCalled();
  });

  it('starts at the oldest checkpoint without replaying older blocks for other pools', async () => {
    const f = fixture();
    await f.store.put(checkpoint(poolA), 900);
    await f.store.put(checkpoint(poolB), 1000);
    f.getLogs.mockResolvedValue([f.pausedLog(poolA, 950), f.pausedLog(poolB, 950)]);
    await f.listener.reconcilePools([poolA, poolB]);

    expect(f.getLogs.mock.calls[0][0]).toMatchObject({ fromBlock: 888, toBlock: 1000 });
    expect(f.handlers.get(poolA)).toHaveBeenCalledTimes(1);
    expect(f.handlers.get(poolB)).not.toHaveBeenCalled();
  });

  it('reports one pool failing while the others advance, then retries the failed pool', async () => {
    const f = fixture();
    f.getLogs.mockResolvedValue([f.pausedLog(poolA, 995, 0), f.pausedLog(poolB, 995, 1)]);
    f.handlers.get(poolA)!.mockRejectedValueOnce(new Error('delivery failed'));

    await expect(f.listener.reconcilePools([poolA, poolB])).rejects.toThrow('delivery failed');
    expect(f.listener.isCaughtUp(poolA.ammAddress)).toBe(false);
    expect(await f.store.get(checkpoint(poolA))).toBe(988);
    expect(f.listener.isCaughtUp(poolB.ammAddress)).toBe(true);
    expect(await f.store.get(checkpoint(poolB))).toBe(1000);

    await f.listener.reconcilePools([poolA, poolB]);
    expect(f.handlers.get(poolA)).toHaveBeenCalledTimes(2);
    expect(f.handlers.get(poolB)).toHaveBeenCalledTimes(1);
    expect(f.listener.isCaughtUp(poolA.ammAddress)).toBe(true);
  });

  it('revokes all coverage and keeps checkpoints when the shared request fails', async () => {
    const f = fixture();
    await f.listener.reconcilePools([poolA, poolB]);
    f.head.mockResolvedValue(1011);
    f.getLogs.mockRejectedValueOnce(new Error('quota exceeded'));

    await expect(f.listener.reconcilePools([poolA, poolB])).rejects.toThrow('quota exceeded');
    for (const pool of [poolA, poolB]) {
      expect(f.listener.isCaughtUp(pool.ammAddress)).toBe(false);
      expect(await f.store.get(checkpoint(pool))).toBe(1000);
    }
  });

  it('replays a lagging pool in its own bounded pages without widening the shared request', async () => {
    const f = fixture();
    f.head.mockResolvedValue(5001);
    await f.store.put(checkpoint(poolA), 100);
    await f.store.put(checkpoint(poolB), 4990);
    await f.listener.reconcilePools([poolA, poolB]);

    expect(f.getLogs).toHaveBeenCalledTimes(1);
    expect(f.getLogs).toHaveBeenCalledWith({
      address: [poolB.ammAddress],
      fromBlock: 4978,
      toBlock: 5000,
    });
    const pages = f.pageQueries.get(poolA)!.mock.calls;
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every(([, from, to]) => to - from < 500)).toBe(true);
    expect(f.listener.isCaughtUp(poolA.ammAddress)).toBe(false);
    expect(f.listener.isCaughtUp(poolB.ammAddress)).toBe(true);
  });

  it('does not advance checkpoints when the provider changes during the request', async () => {
    const f = fixture();
    f.getLogs.mockImplementation(() => {
      f.listener.setProvider(f.provider);
      return Promise.resolve([]);
    });
    await expect(f.listener.reconcilePools([poolA, poolB])).rejects.toThrow();
    expect(await f.store.get(checkpoint(poolA))).toBe(988);
    expect(f.listener.isCaughtUp(poolA.ammAddress)).toBe(false);
  });

  it('makes no request without pools', async () => {
    const f = fixture();
    await f.listener.reconcilePools([]);
    expect(f.head).not.toHaveBeenCalled();
  });
});
