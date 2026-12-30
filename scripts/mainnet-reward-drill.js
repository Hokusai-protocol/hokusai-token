/*
 * HOK-3810: mint one 100-token test reward on mainnet, on HMESS (model 28).
 * Guide: docs/HOK-3810-mainnet-reward-drill.md
 *
 *   prepare              write the two Safe bundles (lower the cap; restore it)
 *   build                after the "lower" bundle runs: write the request to sign
 *   submit 0x<sig>       check everything and simulate; sends NOTHING
 *   submit 0x<sig> --send   the same checks, then send the real transaction
 *   verify [0x<hash>]    check the result, and that the Safe restored the settings
 *
 * Run with HARDHAT_NETWORK=mainnet and MAINNET_RPC_URL set. Only `submit --send`
 * writes anything outside this folder. It also needs KMS_BACKEND_KEY_ID, AWS
 * credentials, and a built services/contract-deployer.
 */
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const drill = require("./lib/reward-drill");
const { getKmsSigner } = require("./lib/get-deploy-signer");
const deployment = require("../deployments/mainnet-latest.json");

const { ethers } = hre;
const BACKEND = "0xc18D0B6eE049B2B113eE4671cB9C8109192e29E2";
// The live detector watches mainnet but reads its payout records from this table.
const INTENT_TABLE = "hokusai-deltaone-payout-intent-development";

const file = (name) => path.resolve(__dirname, "..", "deployments", `mainnet-reward-drill-${name}.json`);
const read = (name, hint) => {
  if (!fs.existsSync(file(name))) throw new Error(`missing ${path.basename(file(name))}; run \`${hint}\` first`);
  return JSON.parse(fs.readFileSync(file(name), "utf8"));
};
const write = (name, data) => {
  fs.writeFileSync(file(name), JSON.stringify(data, null, 2) + "\n");
  console.log("wrote", path.relative(process.cwd(), file(name)));
};

function config() {
  const recipient = process.env.DRILL_RECIPIENT;
  if (!ethers.isAddress(recipient || "")) throw new Error("set DRILL_RECIPIENT to a wallet Hokusai controls");
  return {
    chainId: 1,
    deltaVerifier: deployment.contracts.DeltaVerifier,
    tokenManager: deployment.contracts.TokenManager,
    adminSafe: deployment.governance.adminSafe,
    backend: BACKEND,
    attester: "0x07bf9b22f516d2D464511219488F019c5dFF5335",
    recipient: ethers.getAddress(recipient),
    modelId: "28",
    testReward: ethers.parseEther("100"),
    normalMaxReward: ethers.parseEther("2500000"),
    deltaVerifierAbi: hre.artifacts.readArtifactSync("DeltaVerifier").abi,
  };
}

// The recipient is fixed at `prepare`, so later steps don't depend on the shell's settings.
function savedConfig(state) {
  return { ...config(), recipient: state.config.recipient };
}

async function writeIntent(item) {
  const { DynamoDBClient, PutItemCommand } = require("@aws-sdk/client-dynamodb");
  const client = new DynamoDBClient({ region: "us-east-1" });
  await client.send(new PutItemCommand({ TableName: INTENT_TABLE, Item: item }));
  console.log("payout record written for the detector:", item.idempotency_key.S);
}

async function main() {
  const [mode, signature, flag] = process.argv.slice(2);
  if (hre.network.name !== "mainnet") throw new Error("run with HARDHAT_NETWORK=mainnet");
  const provider = ethers.provider;

  if (mode === "prepare") {
    if (fs.existsSync(file("state"))) {
      throw new Error(`${path.basename(file("state"))} exists: a drill is in progress. Finish \`verify\`, then delete it.`);
    }
    const { state, lower, restore } = await drill.prepare(provider, config());
    delete state.config.deltaVerifierAbi;
    write("state", state);
    write("safe-1-lower", lower);
    write("safe-2-restore", restore);
    console.log("\nNext: execute the `lower` bundle from the Safe, then run `build`.");
    console.log("From then until the `restore` bundle runs, every model's reward is capped at 100 tokens.");
    return;
  }

  if (!["build", "submit", "verify"].includes(mode)) {
    throw new Error("usage: prepare | build | submit 0x<signature> [--send] | verify [0x<hash>]");
  }
  const state = read("state", "prepare");
  process.env.DRILL_RECIPIENT = state.config.recipient;
  const cfg = savedConfig(state);

  if (mode === "build") {
    if (state.txHash) throw new Error(`already sent in ${state.txHash}; run \`verify\``);
    const request = await drill.buildRequest(provider, cfg, state);
    write("request", request);
    console.log("recipient:", cfg.recipient, "\ndigest:   ", request.digest);
    console.log("\nNext: `npm run drill:reward:sign` within 6 hours, then `submit 0x<signature>`.");
    return;
  }

  if (mode === "submit") {
    if (state.txHash) throw new Error(`already sent in ${state.txHash}; run \`verify\``);
    if (flag !== undefined && flag !== "--send") throw new Error(`unknown option ${flag}`);
    const request = read("request", "build");
    const { minted } = await drill.checkSubmit(provider, cfg, state, request, signature);
    console.log(`all checks passed; this mints exactly ${drill.fmt(minted)} tokens for ${cfg.recipient}`);
    if (flag !== "--send") {
      console.log("NOTHING WAS SENT. Add --send to send the real transaction.");
      return;
    }
    // getKmsSigner prefers RPC_URL, which may point at Sepolia in a shared .env.
    process.env.RPC_URL = hre.network.config.url;
    process.env.KMS_BACKEND_EXPECTED_ADDRESS = BACKEND;
    const signer = await getKmsSigner(hre, "BACKEND");
    const receipt = await drill.submit(signer, cfg, state, request, signature, {
      writeIntent,
      confirmations: 2,
      onSent: (txHash) => {
        console.log("sent:", txHash);
        write("state", { ...state, txHash });
      },
    });
    console.log("confirmed in block", receipt.blockNumber);
    console.log("\nNext: execute the `restore` bundle from the Safe NOW, then run `verify`.");
    return;
  }

  // `verify 0x<hash>` covers a connection lost before the hash was saved.
  const txHash = state.txHash || signature;
  if (txHash && !/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error("not a transaction hash");
  const request = txHash || fs.existsSync(file("request")) ? read("request", "build") : undefined;
  const results = await drill.verify(provider, cfg, state, request, txHash);
  if (!txHash) console.log("no reward was minted; checking only that the settings are restored");
  results.forEach((r) => console.log(r.ok ? "PASS" : "FAIL", r.name, "-", r.detail));
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

main().catch((error) => {
  console.error("ERROR:", error.shortMessage || error.message || error);
  process.exitCode = 1;
});
