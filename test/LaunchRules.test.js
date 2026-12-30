const { expect } = require("chai");
const { ethers } = require("hardhat");
const { parseEther, parseUnits, MaxUint256, ZeroAddress, ZeroHash } = require("ethers");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { buildInitialParams, buildVestingConfig } = require("./helpers/tokenDeployment");
const { deployFactoryWithPoolDeployer } = require("./helpers/factoryDeployment");

// HOK-3805. The launcher is treated as hostile throughout.
describe("Launch rules", function () {
  const MODEL_ID = "4001";
  const MIN_DELAY = 2 * 24 * 60 * 60;

  let protocol, launcher, buyer, contributor, treasury, outsider;
  let registry, tokenManager, launcherContract, usdc, whitelist, factory;
  let token, params, timelock;

  beforeEach(async function () {
    [protocol, launcher, buyer, contributor, treasury, outsider] = await ethers.getSigners();

    registry = await ethers.deployContract("ModelRegistry");
    const tokenFactory = await ethers.deployContract("TokenDeploymentFactory");
    tokenManager = await ethers.deployContract("DeployableTokenManager", [
      await registry.getAddress(),
      await tokenFactory.getAddress(),
    ]);
    await registry.setStringModelTokenManager(await tokenManager.getAddress());
    launcherContract = await ethers.deployContract("TokenLauncher", [await tokenManager.getAddress()]);
    usdc = await ethers.deployContract("MockUSDC");
    whitelist = await ethers.deployContract("PurchaserWhitelist", [protocol.address]);
    ({ factory } = await deployFactoryWithPoolDeployer(
      registry, tokenManager, usdc, treasury, undefined, whitelist
    ));
    await registry.setPoolRegistrar(await factory.getAddress(), true);

    ({ token, params, timelock } = await launch(MODEL_ID));
    await registry.registerStringModel(MODEL_ID, await token.getAddress(), "accuracy");
  });

  const launchArgs = (modelId, overrides = {}) => [
    modelId, "Launched", "LNCH", parseEther("100"), launcher.address, parseEther("1000000"),
    buildInitialParams(launcher.address, overrides),
  ];

  async function launch(modelId) {
    await launcherContract.connect(launcher).launch(...launchArgs(modelId));
    const launched = await ethers.getContractAt("HokusaiToken", await tokenManager.getTokenAddress(modelId));
    return {
      token: launched,
      params: await ethers.getContractAt("HokusaiParams", await launched.params()),
      timelock: await ethers.getContractAt("LaunchTimelock", await launcherContract.timelockOf(await launched.getAddress())),
    };
  }

  async function schedule(target, data, delay) {
    return timelock.connect(launcher).schedule(await target.getAddress(), 0, data, ZeroHash, ZeroHash, delay);
  }

  async function execute(target, data) {
    return timelock.connect(launcher).execute(await target.getAddress(), 0, data, ZeroHash, ZeroHash);
  }

  async function runThroughTimelock(target, data, delay = MIN_DELAY) {
    await schedule(target, data, delay);
    await time.increase(delay);
    return execute(target, data);
  }

  describe("launcher timelock", function () {
    it("is created on every launch and is the only governor", async function () {
      const launched = await launch("4002");
      const govRole = await launched.params.GOV_ROLE();
      const adminRole = await launched.params.DEFAULT_ADMIN_ROLE();

      expect(await launched.params.hasRole(govRole, await launched.timelock.getAddress())).to.equal(true);
      for (const account of [
        launcher.address,
        protocol.address,
        await launcherContract.getAddress(),
        await tokenManager.getAddress(),
        await tokenManager.tokenDeploymentFactory(),
      ]) {
        expect(await launched.params.hasRole(govRole, account)).to.equal(false);
        expect(await launched.params.hasRole(adminRole, account)).to.equal(false);
      }
      expect(await launched.params.hasRole(adminRole, await launched.timelock.getAddress())).to.equal(false);
      expect(await launched.timelock.getMinDelay()).to.equal(MIN_DELAY);
      expect(await launched.timelock.hasRole(await launched.timelock.PROPOSER_ROLE(), launcher.address)).to.equal(true);
      // Separate tokens never share a timelock.
      expect(await launched.timelock.getAddress()).to.not.equal(await timelock.getAddress());
    });

    it("rejects a zero governor, which would let anyone execute", async function () {
      await expect(launcherContract.launch(...launchArgs("4002", { governor: ZeroAddress })))
        .to.be.revertedWithCustomError(launcherContract, "ZeroAddress");
    });

    it("blocks the launcher from changing any setting directly", async function () {
      const direct = params.connect(launcher);
      for (const call of [
        () => direct.setTokensPerDeltaOne(parseEther("600000")),
        () => direct.setInfrastructureAccrualBps(9000),
        () => direct.setOraclePricePerThousandUsd(1),
        () => direct.setLicenseRef(ethers.id("other"), "https://example.com"),
        () => direct.setVestingConfig(buildVestingConfig()),
      ]) {
        await expect(call()).to.be.revertedWith(/AccessControl: account .* is missing role/);
      }
    });

    it("lets the launcher change settings only after the delay", async function () {
      const data = params.interface.encodeFunctionData("setInfrastructureAccrualBps", [9000]);

      await expect(schedule(params, data, MIN_DELAY - 1)).to.be.revertedWith("TimelockController: insufficient delay");
      await schedule(params, data, MIN_DELAY);
      await expect(execute(params, data)).to.be.revertedWith("TimelockController: operation is not ready");

      await time.increase(MIN_DELAY);
      await execute(params, data);
      expect(await params.infrastructureAccrualBps()).to.equal(9000);
    });

    it("can't be shortened below the minimum, even by itself", async function () {
      await runThroughTimelock(timelock, timelock.interface.encodeFunctionData("updateDelay", [0]));

      expect(await timelock.getMinDelay()).to.equal(MIN_DELAY);
      const data = params.interface.encodeFunctionData("setInfrastructureAccrualBps", [9000]);
      await expect(schedule(params, data, 0)).to.be.revertedWith("TimelockController: insufficient delay");
      await expect(
        timelock.connect(launcher).scheduleBatch([await params.getAddress()], [0], [data], ZeroHash, ZeroHash, 0)
      ).to.be.revertedWith("TimelockController: insufficient delay");
    });

    it("can be lengthened", async function () {
      await runThroughTimelock(timelock, timelock.interface.encodeFunctionData("updateDelay", [MIN_DELAY * 2]));
      expect(await timelock.getMinDelay()).to.equal(MIN_DELAY * 2);
    });

    it("can't hand the governance role to the launcher's wallet", async function () {
      const data = params.interface.encodeFunctionData("grantRole", [await params.GOV_ROLE(), launcher.address]);
      await schedule(params, data, MIN_DELAY);
      await time.increase(MIN_DELAY);
      await expect(execute(params, data)).to.be.revertedWith("TimelockController: underlying transaction reverted");
      expect(await params.hasRole(await params.GOV_ROLE(), launcher.address)).to.equal(false);
    });

    it("holds every change until selling has been open for the minimum delay", async function () {
      const data = params.interface.encodeFunctionData("setInfrastructureAccrualBps", [9000]);
      const target = await params.getAddress();
      // Scheduled and past its own delay before the pool exists.
      await schedule(params, data, MIN_DELAY);
      await timelock.connect(launcher).scheduleBatch([target], [0], [data], ZeroHash, ZeroHash, MIN_DELAY);
      await time.increase(MIN_DELAY);
      expect(await timelock.changesAllowedFrom()).to.equal(0);

      await factory.createPool(MODEL_ID, await token.getAddress());
      const pool = await ethers.getContractAt("HokusaiAMM", await factory.getPool(MODEL_ID));
      const allowedFrom = (await pool.buyOnlyUntil()) + BigInt(MIN_DELAY);
      expect(await timelock.changesAllowedFrom()).to.equal(allowedFrom);

      const batch = () => timelock.connect(launcher).executeBatch([target], [0], [data], ZeroHash, ZeroHash);
      await expect(execute(params, data)).to.be.revertedWith("TimelockController: operation is not ready");

      // Selling is open here, but not yet for long enough.
      await time.setNextBlockTimestamp(allowedFrom - 1n);
      await expect(execute(params, data)).to.be.revertedWith("TimelockController: operation is not ready");
      expect(await pool.isSellEnabled()).to.equal(true);

      await time.setNextBlockTimestamp(allowedFrom + 10n);
      await execute(params, data);
      await batch();
      expect(await params.infrastructureAccrualBps()).to.equal(9000);
    });

    it("blocks batches during the opening period, and applies only the normal delay later", async function () {
      await factory.createPool(MODEL_ID, await token.getAddress());
      const data = params.interface.encodeFunctionData("setInfrastructureAccrualBps", [9000]);
      const args = [[await params.getAddress()], [0], [data], ZeroHash, ZeroHash];
      await timelock.connect(launcher).scheduleBatch(...args, MIN_DELAY);
      await time.increase(MIN_DELAY);
      await expect(timelock.connect(launcher).executeBatch(...args))
        .to.be.revertedWith("TimelockController: operation is not ready");

      await time.increaseTo(await timelock.changesAllowedFrom());
      await runThroughTimelock(params, data);
      expect(await params.infrastructureAccrualBps()).to.equal(9000);
    });

    it("ignores everyone except the launcher", async function () {
      const data = params.interface.encodeFunctionData("setInfrastructureAccrualBps", [9000]);
      for (const other of [protocol, outsider]) {
        await expect(
          timelock.connect(other).schedule(await params.getAddress(), 0, data, ZeroHash, ZeroHash, MIN_DELAY)
        ).to.be.revertedWith(/AccessControl: account .* is missing role/);
      }
    });

    it("lets the launcher rotate to a new wallet", async function () {
      const role = await timelock.PROPOSER_ROLE();
      await runThroughTimelock(timelock, timelock.interface.encodeFunctionData("grantRole", [role, outsider.address]));
      await runThroughTimelock(timelock, timelock.interface.encodeFunctionData("revokeRole", [role, launcher.address]));
      expect(await timelock.hasRole(role, outsider.address)).to.equal(true);
      expect(await timelock.hasRole(role, launcher.address)).to.equal(false);
    });
  });

  describe("minting control", function () {
    it("stays with the protocol", async function () {
      expect(await token.owner()).to.equal(protocol.address);
      expect(await token.controller()).to.equal(await tokenManager.getAddress());

      await expect(token.connect(launcher).setController(launcher.address))
        .to.be.revertedWith("Ownable: caller is not the owner");
      await expect(token.connect(launcher).mint(launcher.address, 1)).to.be.reverted;

      const data = token.interface.encodeFunctionData("setController", [launcher.address]);
      await schedule(token, data, MIN_DELAY);
      await time.increase(MIN_DELAY);
      await expect(execute(token, data)).to.be.revertedWith("TimelockController: underlying transaction reverted");
    });

    it("follows the TokenManager's owner for later launches", async function () {
      await tokenManager.transferOwnership(treasury.address);
      const launched = await launch("4003");
      expect(await launched.token.owner()).to.equal(treasury.address);
    });
  });

  describe("launch contract", function () {
    it("records only tokens launched through it", async function () {
      expect(await launcherContract.isLaunched(await token.getAddress())).to.equal(true);
      await tokenManager.connect(outsider).deployTokenWithAllocations(...launchArgs("4004"));
      expect(await launcherContract.isLaunched(await tokenManager.getTokenAddress("4004"))).to.equal(false);
    });

    it("can't reuse a claimed model ID", async function () {
      await expect(launcherContract.connect(outsider).launch(...launchArgs(MODEL_ID)))
        .to.be.revertedWith("Token already deployed for this model");
    });

    it("requires the exact deployment fee and never holds ETH", async function () {
      const fee = parseEther("0.01");
      await tokenManager.setDeploymentFee(fee);
      for (const value of [0n, fee - 1n, fee + 1n]) {
        await expect(launcherContract.launch(...launchArgs("4005"), { value }))
          .to.be.revertedWith("Incorrect deployment fee");
      }
      await launcherContract.launch(...launchArgs("4005"), { value: fee });
      expect(await ethers.provider.getBalance(await tokenManager.getAddress())).to.equal(fee);
      expect(await ethers.provider.getBalance(await launcherContract.getAddress())).to.equal(0);
    });

    it("gives the launcher no way to register a model or create a pool", async function () {
      const tokenAddress = await token.getAddress();
      await expect(registry.connect(launcher).registerStringModel("4002", tokenAddress, "accuracy"))
        .to.be.revertedWith("Ownable: caller is not the owner");
      await expect(factory.connect(launcher).createPool(MODEL_ID, tokenAddress))
        .to.be.revertedWith("Ownable: caller is not the owner");
    });
  });

  describe("pool whitelist", function () {
    const args = async () => [MODEL_ID, await token.getAddress()];
    const poolParams = [100000, 30, 7 * 24 * 60 * 60, parseUnits("25000", 6), parseUnits("0.01", 6)];

    async function createPool(method, ...extra) {
      await factory[method](...(await args()), ...extra);
      return ethers.getContractAt("HokusaiAMM", await factory.getPool(MODEL_ID));
    }

    it("is attached by every way of creating a pool", async function () {
      const address = await whitelist.getAddress();
      const snapshot = await ethers.provider.send("evm_snapshot", []);
      let current = snapshot;
      for (const [method, ...extra] of [
        ["createPool"],
        ["createPoolWithParams", ...poolParams],
        ["createPoolWithWhitelist", address],
        ["createPoolWithParamsAndWhitelist", ...poolParams, address],
      ]) {
        const pool = await createPool(method, ...extra);
        expect(await pool.purchaserWhitelist(), method).to.equal(address);
        await ethers.provider.send("evm_revert", [current]);
        current = await ethers.provider.send("evm_snapshot", []);
      }
    });

    it("can't be left off or swapped", async function () {
      const other = await ethers.deployContract("PurchaserWhitelist", [launcher.address]);
      for (const address of [ZeroAddress, await other.getAddress()]) {
        await expect(factory.createPoolWithWhitelist(...(await args()), address))
          .to.be.revertedWith("PurchaserWhitelistMismatch");
        await expect(factory.createPoolWithParamsAndWhitelist(...(await args()), ...poolParams, address))
          .to.be.revertedWith("PurchaserWhitelistMismatch");
      }
      await expect(factory.setPurchaserWhitelist(ZeroAddress)).to.be.revertedWith("PurchaserWhitelistNotContract");
      await expect(factory.setPurchaserWhitelist(launcher.address)).to.be.revertedWith("PurchaserWhitelistNotContract");
      await expect(factory.connect(launcher).setPurchaserWhitelist(await other.getAddress()))
        .to.be.revertedWith("Ownable: caller is not the owner");
    });

    it("blocks pool creation until one is set", async function () {
      const unset = await ethers.deployContract("HokusaiAMMFactory", [
        await registry.getAddress(), await tokenManager.getAddress(), await usdc.getAddress(), treasury.address,
      ]);
      const deployer = await ethers.deployContract("HokusaiAMMPoolDeployer", [await unset.getAddress(), protocol.address]);
      await unset.setPoolDeployer(await deployer.getAddress());
      await expect(unset.createPool(...(await args()))).to.be.revertedWith("PurchaserWhitelistNotSet");
      await expect(unset.createPoolWithWhitelist(...(await args()), ZeroAddress))
        .to.be.revertedWith("PurchaserWhitelistNotSet");
    });

    it("blocks buying only: anyone can sell once the opening period ends", async function () {
      const pool = await createPool("createPool");
      await whitelist.addToWhitelist(buyer.address);
      const amount = parseUnits("1000", 6);
      for (const signer of [buyer, contributor]) {
        await usdc.mint(signer.address, amount);
        await usdc.connect(signer).approve(await pool.getAddress(), MaxUint256);
      }
      const deadline = async () => (await time.latest()) + 3600;

      await expect(pool.connect(contributor).buy(amount, 0, contributor.address, await deadline()))
        .to.be.revertedWithCustomError(pool, "NotWhitelisted").withArgs(contributor.address);

      // Accepted behavior: an approved buyer may send tokens to anyone.
      await pool.connect(buyer).buy(amount, 0, contributor.address, await deadline());
      const held = await token.balanceOf(contributor.address);
      expect(held).to.be.gt(0);

      await time.increaseTo((await pool.buyOnlyUntil()) + 1n);
      expect(await whitelist.isWhitelisted(contributor.address)).to.equal(false);
      await token.connect(contributor).approve(await pool.getAddress(), held);
      await pool.connect(contributor).sell(held / 10n, 0, contributor.address, await deadline());
      expect(await usdc.balanceOf(contributor.address)).to.be.gt(amount);
    });
  });
});
