const { expect } = require("chai");
const hre = require("hardhat");

describe("Contract size regression guard", function () {
  for (const name of [
    "HokusaiAMMFactory",
    "TokenDeploymentFactory",
    "DeployableTokenManager",
    "LaunchTimelockDeployer",
  ]) {
    it(`keeps ${name} runtime bytecode below the EVM limit`, async function () {
      const artifact = await hre.artifacts.readArtifact(name);
      const deployedBytecodeBytes = (artifact.deployedBytecode.length - 2) / 2;

      expect(deployedBytecodeBytes).to.be.at.most(24576);
    });
  }
});
