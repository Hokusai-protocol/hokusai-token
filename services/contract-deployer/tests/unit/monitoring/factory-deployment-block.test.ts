import { createMonitoringConfig } from '../../../src/config/monitoring-config';

describe('legacy Sepolia factory deployment block', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NETWORK: 'sepolia',
      RPC_URL: 'https://rpc.invalid',
      SEPOLIA_RPC_URL: 'https://rpc.invalid',
      ALERT_EMAIL: 'alerts@example.com',
      // Recorded in deployments/sepolia-2026-05-15T17-17-49-467Z.json.
      FACTORY_ADDRESS: '0xab1960F529B55eE6351DEb5F510f31b1B9738161',
    };
    delete process.env.MONITORING_FACTORY_DEPLOYMENT_BLOCK;
    delete process.env.MONITORING_FACTORY_LOG_PAGE_SIZE;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('starts at the factory deployment instead of block zero', () => {
    expect(createMonitoringConfig().factoryDeploymentBlock).toBe(10_858_446);
  });
});
