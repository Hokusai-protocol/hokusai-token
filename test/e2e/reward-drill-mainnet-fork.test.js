const { artifacts, ethers } = require("hardhat");
const { impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { runDrill, TEST_REWARD, NORMAL_MAX_REWARD } = require("../helpers/rewardDrillFlow");
const deployment = require("../../deployments/mainnet-latest.json");

// HOK-3810: the drill against the live contracts on a local fork. Sends nothing.
// The Safe and backend are impersonated; a throwaway attester stands in for the Ledger.
//   FORK_MAINNET=1 MAINNET_RPC_URL=... npx hardhat test test/e2e/reward-drill-mainnet-fork.test.js
(process.env.FORK_MAINNET === "1" ? describe : describe.skip)("reward drill on a mainnet fork", function () {
  this.timeout(600000);

  it("mints exactly 100 HMESS and restores the live settings", async function () {
    const as = async (address) => {
      await impersonateAccount(address);
      await setBalance(address, ethers.parseEther("10"));
      return ethers.getSigner(address);
    };
    const safe = await as(deployment.governance.adminSafe);
    const backend = await as("0xc18D0B6eE049B2B113eE4671cB9C8109192e29E2");
    const [attester, recipient] = await ethers.getSigners();
    const verifier = await ethers.getContractAt("DeltaVerifier", deployment.contracts.DeltaVerifier);
    await verifier.connect(safe).addAttester(attester.address);
    await runDrill({
      safe, backend, attester,
      cfg: {
        chainId: 1,
        deltaVerifier: deployment.contracts.DeltaVerifier, tokenManager: deployment.contracts.TokenManager,
        adminSafe: safe.address, backend: backend.address, attester: attester.address, recipient: recipient.address,
        modelId: "28", testReward: TEST_REWARD, normalMaxReward: NORMAL_MAX_REWARD,
        deltaVerifierAbi: (await artifacts.readArtifact("DeltaVerifier")).abi,
      },
    });
  });
});
