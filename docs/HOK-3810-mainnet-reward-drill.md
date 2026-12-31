# HOK-3810: one small test reward on mainnet

This mints **100 HMESS** (model 28) to a wallet Hokusai controls. It proves the
real attester key, the backend key, the vesting split and the mint detector.

The smallest reward the live settings allow is **250,000 tokens**. So the admin
Safe lowers the reward cap to 100 tokens first and restores it afterwards. The
script refuses to continue whenever the cap isn't exactly 100.

While the cap is lowered, it applies to **every model**. Don't run this while
real rewards are being minted.

## Before you start

- Two Safe owners are available for the whole test
- The attester Ledger is connected to MetaMask
- The backend wallet `0xc18D0B6eE049B2B113eE4671cB9C8109192e29E2` has ETH for gas
- AWS credentials can sign with the backend key and write to the payout record table

```bash
npm ci
(cd services/contract-deployer && npm ci && npm run build)
export HARDHAT_NETWORK=mainnet
export MAINNET_RPC_URL=...        # a mainnet RPC endpoint
export DRILL_RECIPIENT=0x...      # a wallet Hokusai controls
export KMS_BACKEND_KEY_ID=...     # needed only for `submit --send`
```

## Steps

| Step | Who | What |
| --- | --- | --- |
| 1 | Operator | `node scripts/mainnet-reward-drill.js prepare` |
| 2 | Safe owners | Execute `deployments/mainnet-reward-drill-safe-1-lower.json` in the Safe Transaction Builder |
| 3 | Operator | `node scripts/mainnet-reward-drill.js build` |
| 4 | Attester | `npm run drill:reward:sign`, then sign on the Ledger within 6 hours |
| 5 | Operator | `node scripts/mainnet-reward-drill.js submit 0x<signature>` checks and simulates. **It sends nothing** |
| 6 | Operator | The same command with `--send` sends the real transaction |
| 7 | Safe owners | Execute `deployments/mainnet-reward-drill-safe-2-restore.json` **right away** |
| 8 | Operator | `node scripts/mainnet-reward-drill.js verify` |

Before signing, check that the page and the Ledger show model `28`, the right
recipient and the same digest that `build` printed.

## Expected result

- 10 HMESS in the wallet and 90 HMESS in a new vesting schedule
- The HMESS reward budget drops by 100
- Every line of `verify` says `PASS`
- The mint detector raises no alert. It runs about once a minute

## If something goes wrong

- **Stopping early:** once step 2 has run, always do step 7. It's safe even if
  nothing was minted. Then `verify` checks only that the settings are restored.
- **The request expired:** run `build` again and sign the new request.
- **`submit --send` failed or lost its connection:** don't send again until you
  have run `verify`. If the hash wasn't saved, look it up on Etherscan under the
  backend wallet and run `verify 0x<hash>`. The contract refuses to use the same
  request twice.
- **The mint amount is wrong, or the detector raises an alert:** pause
  `DeltaVerifier` from the Safe, then investigate.

The minted tokens and the contribution record are permanent. The metric name on
the request is `hok3810_test_not_a_real_improvement`, so it's easy to recognise.

When you're done, delete `deployments/mainnet-reward-drill-*.json`. Git ignores them.

## Rehearse it

```bash
npx hardhat test test/scripts/mainnetRewardDrill.test.js
FORK_MAINNET=1 MAINNET_RPC_URL=... npx hardhat test test/e2e/reward-drill-mainnet-fork.test.js
```

The second command runs the whole drill against the live contracts on a local
copy of mainnet. It uses stand-ins for the Safe, the backend key and the Ledger.
