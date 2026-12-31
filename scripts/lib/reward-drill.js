// HOK-3810: checks and steps for one small test reward on mainnet.
//
// The smallest reward the live settings allow is 250,000 tokens. The drill has
// the admin Safe lower `maxReward` to the test amount first, and restore it
// afterwards. Every step re-reads the chain and refuses to go on if the cap is
// not exactly the test amount, because that cap is the only thing standing
// between a 100-token test and a 250,000-token mint.

const { ethers } = require("ethers");
const { safeBundle } = require("./timelock-ops");

const IMPROVEMENT_BPS = 100n;
const DEADLINE_SECONDS = 6 * 60 * 60;
const INTENT_TTL_SECONDS = 30 * 24 * 60 * 60; // matches payout-intent-store.ts

const DV_ABI = [
  "function setMaxReward(uint256)",
  "function resetModelHead(uint256 modelId, bytes32 newHead)",
  "function maxReward() view returns (uint256)",
  "function paused() view returns (bool)",
  "function isAttester(address) view returns (bool)",
  "function attesterThreshold() view returns (uint256)",
  "function currentModelHead(uint256) view returns (bytes32)",
  "function mintBudgetRemaining(uint256) view returns (uint256)",
  "function processedIdempotencyKeys(bytes32) view returns (bool)",
  "function SUBMITTER_ROLE() view returns (bytes32)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function calculateRewardDynamic(string,uint256,uint256,uint256) view returns (uint256)",
];
const TM_ABI = [
  "function getTokenAddress(string) view returns (address)",
  "function vestingVault() view returns (address)",
];
const TOKEN_ABI = [
  "function params() view returns (address)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
];
const PARAMS_ABI = [
  "function vestingConfig() view returns (bool enabled, uint16 immediateUnlockBps, uint64 duration, uint64 cliff)",
];

// Must match DeltaVerifier.hashMintRequest; buildRequest checks it against the contract.
const TYPES = {
  MintRequest: [
    { name: "modelId", type: "uint256" },
    { name: "payload", type: "MintRequestPayload" },
    { name: "contributors", type: "Contributor[]" },
  ],
  MintRequestPayload: [
    { name: "pipelineRunId", type: "string" },
    { name: "baselineScoreBps", type: "uint256" },
    { name: "candidateScoreBps", type: "uint256" },
    { name: "maxCostUsdMicro", type: "uint256" },
    { name: "actualCostUsdMicro", type: "uint256" },
    { name: "totalSamples", type: "uint256" },
    { name: "anchors", type: "BenchmarkAnchors" },
    { name: "baselineCommitment", type: "bytes32" },
    { name: "candidateCommitment", type: "bytes32" },
    { name: "deadline", type: "uint256" },
  ],
  BenchmarkAnchors: [
    { name: "benchmarkSpecHash", type: "bytes32" },
    { name: "datasetHash", type: "bytes32" },
    { name: "attestationHash", type: "bytes32" },
    { name: "idempotencyKey", type: "bytes32" },
    { name: "metricName", type: "string" },
    { name: "metricFamily", type: "string" },
  ],
  Contributor: [
    { name: "walletAddress", type: "address" },
    { name: "weight", type: "uint256" },
  ],
};

const fmt = (x) => ethers.formatEther(x);
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const plain = (o) => JSON.parse(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

async function assertChain(provider, cfg) {
  const { chainId } = await provider.getNetwork();
  requireThat(Number(chainId) === cfg.chainId, `connected to chain ${chainId}, expected ${cfg.chainId}`);
}

async function readLive(provider, cfg) {
  await assertChain(provider, cfg);
  const dv = new ethers.Contract(cfg.deltaVerifier, DV_ABI, provider);
  const tm = new ethers.Contract(cfg.tokenManager, TM_ABI, provider);
  const token = await tm.getTokenAddress(cfg.modelId);
  const params = await new ethers.Contract(token, TOKEN_ABI, provider).params();
  const [maxReward, head, budget, paused, attester, threshold, submitter, admin, reward, vault, vesting] =
    await Promise.all([
      dv.maxReward(),
      dv.currentModelHead(cfg.modelId),
      dv.mintBudgetRemaining(cfg.modelId),
      dv.paused(),
      dv.isAttester(cfg.attester),
      dv.attesterThreshold(),
      dv.SUBMITTER_ROLE().then((r) => dv.hasRole(r, cfg.backend)),
      dv.DEFAULT_ADMIN_ROLE().then((r) => dv.hasRole(r, cfg.adminSafe)),
      dv.calculateRewardDynamic(cfg.modelId, IMPROVEMENT_BPS, 10000, 0),
      tm.vestingVault(),
      new ethers.Contract(params, PARAMS_ABI, provider).vestingConfig(),
    ]);
  const immediateBps = vesting.enabled ? vesting.immediateUnlockBps : 10000n;
  return { maxReward, head, budget, paused, attester, threshold, submitter, admin, reward, vault, token, immediateBps };
}

function assertReady(live, cfg) {
  requireThat(!live.paused, "DeltaVerifier is paused");
  requireThat(live.attester, `${cfg.attester} is not a registered attester`);
  requireThat(live.threshold === 1n, `attester threshold is ${live.threshold}, expected 1`);
  requireThat(live.submitter, `backend ${cfg.backend} does not hold SUBMITTER_ROLE`);
  requireThat(live.budget >= cfg.testReward, `mint budget ${fmt(live.budget)} is below the test reward`);
}

function assertCapped(live, cfg) {
  requireThat(
    live.maxReward === cfg.testReward && live.reward === cfg.testReward,
    `STOP: the reward cap is ${fmt(live.maxReward)} and this request would mint ${fmt(live.reward)} tokens, ` +
      `not ${fmt(cfg.testReward)}. Execute the "lower" Safe bundle first.`
  );
}

/** Record the live settings and produce the two Safe bundles. Changes nothing. */
async function prepare(provider, cfg) {
  const live = await readLive(provider, cfg);
  assertReady(live, cfg);
  requireThat(live.admin, `Safe ${cfg.adminSafe} cannot change DeltaVerifier settings directly`);
  // If the cap is already lowered, recording it would make "restore" keep the test value.
  requireThat(
    live.maxReward === cfg.normalMaxReward,
    `reward cap is ${fmt(live.maxReward)}, expected ${fmt(cfg.normalMaxReward)}; restore it before starting a new drill`
  );
  const iface = new ethers.Interface(DV_ABI);
  const bundle = (name, description, calls) =>
    safeBundle({
      chainId: cfg.chainId,
      safe: cfg.adminSafe,
      name,
      description,
      calls: calls.map(([fn, args]) => ({ to: cfg.deltaVerifier, data: iface.encodeFunctionData(fn, args) })),
    });
  return {
    state: plain({ config: cfg, original: { maxReward: live.maxReward, head: live.head } }),
    lower: bundle("HOK-3810 1 of 2: lower the reward cap", `setMaxReward(${fmt(cfg.testReward)} tokens)`, [
      ["setMaxReward", [cfg.testReward]],
    ]),
    restore: bundle(
      "HOK-3810 2 of 2: restore the reward cap and model version",
      `setMaxReward(${fmt(live.maxReward)} tokens); resetModelHead(${cfg.modelId}, ${live.head})`,
      [
        ["setMaxReward", [live.maxReward]],
        ["resetModelHead", [cfg.modelId, live.head]],
      ]
    ),
  };
}

/** Build the request the attester signs. Refuses unless the cap is already lowered. */
async function buildRequest(provider, cfg, state) {
  const live = await readLive(provider, cfg);
  assertReady(live, cfg);
  assertCapped(live, cfg);
  requireThat(eq(live.head, state.original.head), "the model version changed since `prepare`; stop and find out why");

  const now = (await provider.getBlock("latest")).timestamp;
  const run = `hok3810-mainnet-test-${now}-${ethers.hexlify(ethers.randomBytes(4)).slice(2)}`;
  const id = (part) => ethers.id(`${run}:${part}`);
  const message = {
    modelId: cfg.modelId,
    payload: {
      pipelineRunId: run,
      baselineScoreBps: "5000",
      candidateScoreBps: String(5000n + IMPROVEMENT_BPS),
      maxCostUsdMicro: "0",
      actualCostUsdMicro: "0",
      totalSamples: "1",
      anchors: {
        benchmarkSpecHash: id("benchmark"),
        datasetHash: id("dataset"),
        attestationHash: id("attestation"),
        idempotencyKey: id("idempotency"),
        metricName: "hok3810_test_not_a_real_improvement",
        metricFamily: "proportion",
      },
      baselineCommitment: live.head,
      candidateCommitment: id("candidate"),
      deadline: String(now + DEADLINE_SECONDS),
    },
    contributors: [{ walletAddress: cfg.recipient, weight: "10000" }],
  };
  const domain = {
    name: "HokusaiDeltaVerifier",
    version: "1",
    chainId: cfg.chainId,
    verifyingContract: cfg.deltaVerifier,
  };
  const digest = ethers.TypedDataEncoder.hash(domain, TYPES, message);
  const dv = new ethers.Contract(cfg.deltaVerifier, cfg.deltaVerifierAbi, provider);
  const onChain = await dv.hashMintRequest(message.modelId, message.payload, message.contributors);
  requireThat(eq(onChain, digest), "digest differs between this script and the contract");
  return { domain, types: TYPES, message, digest };
}

/** Everything checked again right before sending, ending with a simulated submit from the backend. */
async function checkSubmit(provider, cfg, state, request, signature) {
  requireThat(/^0x[0-9a-fA-F]{130}$/.test(signature || ""), "provide the 65-byte 0x signature");
  const { domain, message } = request;
  // The request file sits on disk between build and submit, so check it still says what was built.
  requireThat(
    Number(domain.chainId) === cfg.chainId && eq(domain.verifyingContract, cfg.deltaVerifier),
    "request is for a different chain or contract"
  );
  requireThat(String(message.modelId) === cfg.modelId, `request is for model ${message.modelId}, expected ${cfg.modelId}`);
  requireThat(
    message.contributors.length === 1 && eq(message.contributors[0].walletAddress, cfg.recipient),
    `request must pay only ${cfg.recipient}`
  );
  requireThat(
    BigInt(message.payload.candidateScoreBps) - BigInt(message.payload.baselineScoreBps) === IMPROVEMENT_BPS,
    "request does not claim exactly the test improvement"
  );
  const signer = ethers.verifyTypedData(domain, TYPES, message, signature);
  requireThat(eq(signer, cfg.attester), `signature is from ${signer}, expected the attester ${cfg.attester}`);

  const dv = new ethers.Contract(cfg.deltaVerifier, cfg.deltaVerifierAbi, provider);
  requireThat(
    !(await dv.processedIdempotencyKeys(message.payload.anchors.idempotencyKey)),
    "this request was already submitted; run `verify`"
  );
  const live = await readLive(provider, cfg);
  assertReady(live, cfg);
  assertCapped(live, cfg);
  requireThat(eq(live.head, state.original.head), "the model version changed since `prepare`; stop and find out why");
  const args = [message.modelId, message.payload, message.contributors, [signature]];
  const minted = await dv.submitMintRequest.staticCall(...args, { from: cfg.backend });
  requireThat(minted === cfg.testReward, `simulation would mint ${fmt(minted)} tokens, not ${fmt(cfg.testReward)}`);
  return { args, minted };
}

/** The record the live detector looks up; without it the mint raises an unauthorized-mint alert. */
function intentItem(request, nowSeconds = Math.floor(Date.now() / 1000)) {
  const { message } = request;
  return {
    idempotency_key: { S: message.payload.anchors.idempotencyKey },
    recipients: { SS: [...new Set(message.contributors.map((c) => c.walletAddress.toLowerCase()))] },
    model_id: { S: String(message.modelId) },
    written_at: { N: String(nowSeconds) },
    expires_at: { N: String(nowSeconds + INTENT_TTL_SECONDS) },
  };
}

/**
 * @param signer    the backend signer
 * @param writeIntent  async (item) => void, called before the transaction is sent
 * @param onSent    called with the hash as soon as it exists, before waiting
 */
async function submit(signer, cfg, state, request, signature, { writeIntent, onSent = () => {}, confirmations = 1 }) {
  const address = await signer.getAddress();
  requireThat(eq(address, cfg.backend), `signer is ${address}, expected the backend ${cfg.backend}`);
  await checkSubmit(signer.provider, cfg, state, request, signature);
  await writeIntent(intentItem(request));
  // Checked again: the Safe could have restored the cap while the record was being written.
  const { args } = await checkSubmit(signer.provider, cfg, state, request, signature);
  const dv = new ethers.Contract(cfg.deltaVerifier, cfg.deltaVerifierAbi, signer);
  const tx = await dv.submitMintRequest(...args);
  onSent(tx.hash);
  return tx.wait(confirmations);
}

/** Read-only results: [{ name, ok, detail }]. `restored` checks fail until the second Safe bundle runs. */
async function verify(provider, cfg, state, request, txHash) {
  const live = await readLive(provider, cfg);
  const results = [];
  const add = (name, ok, detail) => results.push({ name, ok, detail });

  if (request) {
    const dv = new ethers.Contract(cfg.deltaVerifier, DV_ABI, provider);
    const used = await dv.processedIdempotencyKeys(request.message.payload.anchors.idempotencyKey);
    // The connection can drop after sending but before the hash is saved.
    requireThat(!used || txHash, "the request WAS submitted, but its hash wasn't saved; run `verify 0x<transaction hash>`");
    if (txHash) add("request cannot be used again", used, used ? "marked as used" : "NOT marked as used");
  }
  if (txHash) {
    const receipt = await provider.getTransactionReceipt(txHash);
    requireThat(receipt, `no receipt yet for ${txHash}`);
    add("transaction succeeded", receipt.status === 1, `block ${receipt.blockNumber}`);
    const token = new ethers.Interface(TOKEN_ABI);
    const minted = (to) =>
      receipt.logs
        .filter((l) => eq(l.address, live.token))
        .map((l) => token.parseLog(l))
        .filter((l) => l?.name === "Transfer" && l.args.from === ethers.ZeroAddress && (!to || eq(l.args.to, to)))
        .reduce((sum, l) => sum + l.args.value, 0n);
    const liquid = (cfg.testReward * live.immediateBps) / 10000n;
    const checkAmount = (name, got, want) => add(name, got === want, `${fmt(got)} of ${fmt(want)} expected`);
    checkAmount("total minted", minted(), cfg.testReward);
    checkAmount("paid to the wallet now", minted(cfg.recipient), liquid);
    checkAmount("paid into vesting", minted(live.vault), cfg.testReward - liquid);
  }
  add("restored: reward cap", live.maxReward === BigInt(state.original.maxReward), `${fmt(live.maxReward)} tokens`);
  add("restored: model version", eq(live.head, state.original.head), live.head);
  return results;
}

module.exports = { TYPES, prepare, buildRequest, checkSubmit, submit, verify, intentItem, fmt };
