const { expect } = require("chai");
const { ethers, artifacts, network } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { parseEther } = require("ethers");
const { buildInitialParams, buildVestingConfig } = require("../helpers/tokenDeployment");
const { configureLaunchAttester, configureMintBudget, configureLineageGenesis } = require("../helpers/mintRequest");
const { runDrill, execute, sign, TEST_REWARD, NORMAL_MAX_REWARD } = require("../helpers/rewardDrillFlow");
const drill = require("../../scripts/lib/reward-drill");

describe("HOK-3810 mainnet reward drill", function () {
  async function stack() {
    const [safe, backend, attester, recipient, outsider] = await ethers.getSigners();
    const at = (c) => c.getAddress();
    const registry = await ethers.deployContract("ModelRegistry");
    const tokenManager = await ethers.deployContract("TokenManager", [await at(registry)]);
    const vault = await ethers.deployContract("RewardVestingVault", [await at(tokenManager)]);
    await tokenManager.setVestingVault(await at(vault));
    const contributions = await ethers.deployContract("DataContributionRegistry");
    const verifier = await ethers.deployContract("DeltaVerifier", [
      await at(registry), await at(tokenManager), await at(contributions), parseEther("1000"), 100, NORMAL_MAX_REWARD,
    ]);
    await tokenManager.deployTokenWithParams("28", "Drill", "DRILL", parseEther("1000000"), buildInitialParams(safe.address, {
      tokensPerDeltaOne: parseEther("250000"), vestingConfig: buildVestingConfig(),
    }));
    await registry.registerModel(28, await tokenManager.getTokenAddress("28"), "accuracy");
    await tokenManager.grantRole(await tokenManager.MINTER_ROLE(), await at(verifier));
    await tokenManager.setDeltaVerifier(await at(verifier));
    await contributions.grantRole(await contributions.RECORDER_ROLE(), await at(verifier));
    await verifier.grantRole(await verifier.SUBMITTER_ROLE(), backend.address);
    await configureLaunchAttester(verifier, safe, attester);
    await configureMintBudget(verifier, safe, 28);
    await configureLineageGenesis(registry, safe, 28);
    const cfg = {
      chainId: network.config.chainId,
      deltaVerifier: await at(verifier), tokenManager: await at(tokenManager),
      adminSafe: safe.address, backend: backend.address, attester: attester.address, recipient: recipient.address,
      modelId: "28", testReward: TEST_REWARD, normalMaxReward: NORMAL_MAX_REWARD,
      deltaVerifierAbi: (await artifacts.readArtifact("DeltaVerifier")).abi,
    };
    return { safe, backend, attester, outsider, verifier, cfg };
  }

  async function signed() {
    const s = await stack();
    const prepared = await drill.prepare(ethers.provider, s.cfg);
    await execute(s.safe, prepared.lower);
    const request = await drill.buildRequest(ethers.provider, s.cfg, prepared.state);
    return { ...s, ...prepared, request, signature: await sign(s.attester, request) };
  }
  const check = (s, over = {}) =>
    drill.checkSubmit(ethers.provider, over.cfg || s.cfg, s.state, over.request || s.request, over.signature || s.signature);

  it("runs the whole drill and restores the settings", async function () {
    await runDrill(await loadFixture(stack));
  });

  it("will not submit a signed request once the cap is back to normal", async function () {
    const s = await loadFixture(signed);
    await check(s);
    await execute(s.safe, s.restore);
    await expect(check(s)).to.be.rejectedWith(/STOP: the reward cap/);
  });

  it("stops if the cap is restored while the payout record is being written", async function () {
    const s = await loadFixture(signed);
    let sent = false;
    await expect(drill.submit(s.backend, s.cfg, s.state, s.request, s.signature, {
      writeIntent: () => execute(s.safe, s.restore),
      onSent: () => { sent = true; },
    })).to.be.rejectedWith(/STOP: the reward cap/);
    expect(sent).to.equal(false);
  });

  it("does not send if the payout record cannot be written", async function () {
    const s = await loadFixture(signed);
    const nonce = await s.backend.getNonce();
    await expect(drill.submit(s.backend, s.cfg, s.state, s.request, s.signature, {
      writeIntent: async () => { throw new Error("no table"); },
    })).to.be.rejectedWith("no table");
    expect(await s.backend.getNonce()).to.equal(nonce);
  });

  it("rejects a wrong attester, signer, chain, recipient, model or altered request", async function () {
    const s = await loadFixture(signed);
    const alter = (fn) => { const r = structuredClone(s.request); fn(r); return r; };
    await expect(check(s, { signature: await sign(s.outsider, s.request) })).to.be.rejectedWith(/expected the attester/);
    await expect(check(s, { signature: "0x12" })).to.be.rejectedWith(/65-byte/);
    await expect(check(s, { cfg: { ...s.cfg, chainId: 1 } })).to.be.rejectedWith(/different chain/);
    await expect(check(s, { request: alter((r) => { r.message.contributors[0].walletAddress = s.outsider.address; }) }))
      .to.be.rejectedWith(/must pay only/);
    await expect(check(s, { request: alter((r) => { r.message.modelId = "30"; }) })).to.be.rejectedWith(/model 30/);
    await expect(check(s, { request: alter((r) => { r.message.payload.candidateScoreBps = "5200"; }) }))
      .to.be.rejectedWith(/test improvement/);
    await expect(check(s, { request: alter((r) => { r.message.payload.totalSamples = "2"; }) }))
      .to.be.rejectedWith(/expected the attester/);
    await expect(drill.submit(s.outsider, s.cfg, s.state, s.request, s.signature, { writeIntent: async () => {} }))
      .to.be.rejectedWith(/expected the backend/);
  });

  it("stops on an expired request, a pause, a short budget or a changed model version", async function () {
    let s = await loadFixture(signed);
    await time.increase(6 * 60 * 60 + 60);
    await expect(check(s)).to.be.rejected;
    s = await loadFixture(signed);
    await s.verifier.setMintBudget(28, TEST_REWARD - 1n);
    await expect(check(s)).to.be.rejectedWith(/below the test reward/);
    s = await loadFixture(signed);
    await s.verifier.resetModelHead(28, ethers.id("other"));
    await expect(check(s)).to.be.rejectedWith(/model version changed/);
    s = await loadFixture(signed);
    await s.verifier.pause();
    await expect(check(s)).to.be.rejectedWith(/paused/);
  });
});
