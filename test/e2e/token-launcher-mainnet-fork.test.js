const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { ZeroHash, parseEther, parseUnits } = require("ethers");
const { time, impersonateAccount, setBalance, setStorageAt } = require("@nomicfoundation/hardhat-network-helpers");
const { buildInitialParams } = require("../helpers/tokenDeployment");
const deployment = require("../../deployments/mainnet-latest.json");

// HOK-3805: the launcher and a second pool factory added next to the live
// contracts, with nothing else replaced. Simulated on a fork; sends nothing.
//   FORK_MAINNET=1 MAINNET_RPC_URL=... npx hardhat test test/e2e/token-launcher-mainnet-fork.test.js
(process.env.FORK_MAINNET === "1" ? describe : describe.skip)("TokenLauncher on a mainnet fork", function () {
  this.timeout(600000);

  it("launches, trades, pays fees and mints rewards on the live stack", async function () {
    const [deployer, launcher, buyer, contributor] = await ethers.getSigners();
    const live = deployment.contracts;
    const as = async (address) => {
      await impersonateAccount(address);
      await setBalance(address, parseEther("10"));
      return ethers.getSigner(address);
    };
    const timelock = await as(deployment.governance.timelock);
    const safe = await as(deployment.governance.adminSafe);

    const tokenManager = await ethers.getContractAt("DeployableTokenManager", live.TokenManager);
    const registry = await ethers.getContractAt("ModelRegistry", live.ModelRegistry);
    const whitelist = await ethers.getContractAt("PurchaserWhitelist", live.PurchaserWhitelist);
    const liveFactory = await ethers.getContractAt("HokusaiAMMFactory", live.HokusaiAMMFactory);
    const usdcAddress = await liveFactory.reserveToken();
    const usdc = await ethers.getContractAt("IERC20", usdcAddress);

    // New contracts: the launcher, one pool factory and its deployer.
    const launcherContract = await ethers.deployContract("TokenLauncher", [live.TokenManager]);
    const factory = await ethers.deployContract("HokusaiAMMFactory", [
      live.ModelRegistry, live.TokenManager, usdcAddress, await liveFactory.treasury(),
    ]);
    const poolDeployer = await ethers.deployContract("HokusaiAMMPoolDeployer", [
      await factory.getAddress(), timelock.address,
    ]);
    await factory.setPoolDeployer(await poolDeployer.getAddress());
    await factory.setPurchaserWhitelist(live.PurchaserWhitelist);
    await factory.transferOwnership(timelock.address);

    // The one change to a live contract.
    await registry.connect(timelock).setPoolRegistrar(await factory.getAddress(), true);

    const modelId = "990001";
    await launcherContract.connect(launcher).launch(
      modelId, "Fork Token", "FORK", parseEther("1000"), contributor.address, parseEther("1000000"),
      buildInitialParams(launcher.address),
      { value: await tokenManager.deploymentFee() }
    );
    const token = await ethers.getContractAt("HokusaiToken", await tokenManager.getTokenAddress(modelId));
    const tokenAddress = await token.getAddress();
    const params = await ethers.getContractAt("HokusaiParams", await token.params());
    const launchTimelock = await ethers.getContractAt("LaunchTimelock", await launcherContract.timelockOf(tokenAddress));
    const govRole = await params.GOV_ROLE();

    expect(await token.owner()).to.equal(timelock.address);
    expect(await params.hasRole(govRole, await launchTimelock.getAddress())).to.equal(true);
    for (const account of [launcher.address, await launcherContract.getAddress(), live.TokenManager, live.TokenDeploymentFactory]) {
      expect(await params.hasRole(govRole, account)).to.equal(false);
      expect(await params.hasRole(ZeroHash, account)).to.equal(false);
    }

    await registry.connect(timelock).registerStringModel(modelId, tokenAddress, "accuracy");
    await factory.connect(timelock).createPool(modelId, tokenAddress);
    const pool = await ethers.getContractAt("HokusaiAMM", await registry.getPool(modelId));
    const poolAddress = await pool.getAddress();
    expect(await pool.purchaserWhitelist()).to.equal(live.PurchaserWhitelist);

    // Give the buyer USDC by writing its balance (FiatToken: balances at slot 9).
    const amount = parseUnits("1000", 6);
    for (const signer of [buyer, contributor]) {
      const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [signer.address, 9]));
      await setStorageAt(usdcAddress, slot, amount);
      expect(await usdc.balanceOf(signer.address)).to.equal(amount);
      await usdc.connect(signer).approve(poolAddress, amount);
    }
    const deadline = async () => (await time.latest()) + 3600;
    await whitelist.connect(safe).addToWhitelist(buyer.address);
    await expect(pool.connect(contributor).buy(amount, 0, contributor.address, await deadline()))
      .to.be.revertedWithCustomError(pool, "NotWhitelisted");
    await pool.connect(buyer).buy(amount, 0, buyer.address, await deadline());
    expect(await token.balanceOf(buyer.address)).to.be.gt(0);

    // A launcher change waits until selling has been open for 48 hours.
    const data = params.interface.encodeFunctionData("setInfrastructureAccrualBps", [9000]);
    const call = [await params.getAddress(), 0, data, ZeroHash, ZeroHash];
    await launchTimelock.connect(launcher).schedule(...call, await launchTimelock.getMinDelay());
    await time.increaseTo((await pool.buyOnlyUntil()) + 1n);
    await expect(launchTimelock.connect(launcher).execute(...call))
      .to.be.revertedWith("TimelockController: operation is not ready");

    // The live TokenManager accepts the new factory's pool for selling.
    await token.connect(buyer).transfer(contributor.address, parseEther("100"));
    await token.connect(contributor).approve(poolAddress, parseEther("100"));
    await pool.connect(contributor).sell(parseEther("100"), 0, contributor.address, await deadline());
    expect(await usdc.balanceOf(contributor.address)).to.be.gt(amount);

    await time.increaseTo(await launchTimelock.changesAllowedFrom());
    await launchTimelock.connect(launcher).execute(...call);
    expect(await params.infrastructureAccrualBps()).to.equal(9000);

    // The live fee router pays the new pool, at the launcher's updated 90/10 split.
    const router = await ethers.getContractAt("UsageFeeRouter", live.UsageFeeRouter);
    const backend = await as(deployment.backendService);
    const fee = parseUnits("100", 6);
    const backendSlot = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [backend.address, 9])
    );
    await setStorageAt(usdcAddress, backendSlot, fee);
    await usdc.connect(backend).approve(live.UsageFeeRouter, fee);
    const reserveBefore = await pool.reserveBalance();
    await router.connect(backend).depositFee(modelId, fee, 1);
    expect((await pool.reserveBalance()) - reserveBefore).to.equal(fee / 10n);

    // The live reward verifier can mint rewards for the new token.
    const verifier = await as(live.DeltaVerifier);
    const supplyBefore = await token.totalSupply();
    await tokenManager.connect(verifier).mintReward(modelId, contributor.address, parseEther("5"));
    expect((await token.totalSupply()) - supplyBefore).to.equal(parseEther("5"));

    // Existing pools are untouched.
    for (const existing of deployment.pools) {
      expect(await registry.getPool(existing.modelId)).to.equal(existing.ammAddress);
    }
  });
});
