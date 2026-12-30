const { ethers } = require("hardhat");

// proxyAdminOwner defaults to the factory's deploying signer (bootstrap owner,
// before a governance handoff).
//
// The factory requires a purchaser whitelist. Pass one to test gating; otherwise
// a whitelist holding every test signer is deployed so they can all buy.
async function deployFactoryWithPoolDeployer(
  modelRegistry,
  tokenManager,
  reserveToken,
  treasury,
  proxyAdminOwner,
  purchaserWhitelist
) {
  const HokusaiAMMFactory = await ethers.getContractFactory("HokusaiAMMFactory");
  const factory = await HokusaiAMMFactory.deploy(
    await modelRegistry.getAddress(),
    await tokenManager.getAddress(),
    await reserveToken.getAddress(),
    treasury.address || treasury
  );
  await factory.waitForDeployment();

  const HokusaiAMMPoolDeployer = await ethers.getContractFactory("HokusaiAMMPoolDeployer");
  const poolDeployer = await HokusaiAMMPoolDeployer.deploy(
    await factory.getAddress(),
    proxyAdminOwner || (await factory.runner.getAddress())
  );
  await poolDeployer.waitForDeployment();

  await factory.setPoolDeployer(await poolDeployer.getAddress());

  let whitelist = purchaserWhitelist;
  if (!whitelist) {
    const [admin, ...others] = await ethers.getSigners();
    whitelist = await ethers.deployContract("PurchaserWhitelist", [admin.address]);
    await whitelist.addBatch([admin, ...others].map((signer) => signer.address));
  }
  await factory.setPurchaserWhitelist(await whitelist.getAddress());

  return { factory, poolDeployer, whitelist };
}

module.exports = {
  deployFactoryWithPoolDeployer,
};
