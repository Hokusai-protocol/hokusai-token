const { expect } = require("chai");
const { ethers } = require("hardhat");
const { parseEther } = require("ethers");
const drill = require("../../scripts/lib/reward-drill");

const execute = async (safe, bundle) => {
  for (const { to, data } of bundle.transactions) await (await safe.sendTransaction({ to, data })).wait();
};
const sign = (attester, request) => attester.signTypedData(request.domain, drill.TYPES, request.message);

/** The whole drill, shared by the local test and the mainnet-fork test. */
async function runDrill({ cfg, safe, backend, attester }) {
  const provider = ethers.provider;
  const { state, lower, restore } = await drill.prepare(provider, cfg);

  // Out of order: the uncapped request would mint 250,000 tokens.
  await expect(drill.buildRequest(provider, cfg, state)).to.be.rejectedWith(/would mint 250000\.0 tokens/);

  await execute(safe, lower);
  await expect(drill.prepare(provider, cfg)).to.be.rejectedWith(/reward cap is 100\.0/);
  const request = await drill.buildRequest(provider, cfg, state);
  const signature = await sign(attester, request);

  const order = [];
  let txHash;
  await drill.submit(backend, cfg, state, request, signature, {
    writeIntent: async (item) => {
      expect(item.idempotency_key.S).to.equal(request.message.payload.anchors.idempotencyKey);
      expect(item.recipients.SS).to.deep.equal([cfg.recipient.toLowerCase()]);
      order.push("record");
    },
    onSent: (hash) => { txHash = hash; order.push("sent"); },
  });
  expect(order).to.deep.equal(["record", "sent"]);
  await expect(drill.checkSubmit(provider, cfg, state, request, signature)).to.be.rejectedWith(/already submitted/);

  await expect(drill.verify(provider, cfg, state, request)).to.be.rejectedWith(/WAS submitted/);

  const failing = (results) => results.filter((r) => !r.ok).map((r) => r.name);
  expect(failing(await drill.verify(provider, cfg, state, request, txHash))).to.deep.equal([
    "restored: reward cap", "restored: model version",
  ]);
  await execute(safe, restore);
  const results = await drill.verify(provider, cfg, state, request, txHash);
  expect(failing(results)).to.deep.equal([]);
  expect(results.find((r) => r.name === "paid to the wallet now").detail).to.equal("10.0 of 10.0 expected");
  expect(results.find((r) => r.name === "paid into vesting").detail).to.equal("90.0 of 90.0 expected");
  return { state, request, signature };
}

module.exports = { runDrill, execute, sign, TEST_REWARD: parseEther("100"), NORMAL_MAX_REWARD: parseEther("2500000") };
