# Spindle root cosigner

SpindleClaims accepts an epoch root only with two keys. The keeper (on the Spindle server) builds the root and sends
`postRoot`. The cosigner checks the root from public data and signs it with an EIP-712 `RootApproval`. It runs on a
different host with its own key. Without that signature the contract reverts with `BadCosignature()`. So a stolen
keeper key alone can't post a root that pays someone money they haven't earned.

This folder is the cosigner. It runs as a Cloudflare Worker on a cron trigger (every 2 minutes) or as a CLI. It keeps
no state, sends no transactions and needs no gas.

## What it checks

Each run reads `GET {API_URL}/v1/epochs/pending-approval`. Nothing pending (404) means nothing to do. Otherwise it
reads the chain through `RPC_URL`, pinned to one block, and never trusts the API for chain facts. It signs only if
every check below passes:
1. **Chain and contract**: the API's `chainId` and the RPC's `eth_chainId` both equal `CHAIN_ID`. The API's `claims`
   equals `CLAIMS_ADDRESS`.
2. **Own role**: `SpindleClaims.cosigner()` is this key's address.
3. **Epoch**: `epoch > lastEpoch()` and `epoch > maxPostedEpoch()`. The epoch has started:
   `epoch <= block.timestamp / epochSeconds()`.
4. **Leaves**: there is at least one leaf, and no owner appears twice. `sum(cumulative) == totalEarned`. The Merkle
   root recomputed from the leaves equals `root`. The recomputation uses the contract's leaf
   `keccak256(bytes.concat(keccak256(abi.encode(owner, cumulative))))` and OpenZeppelin `StandardMerkleTree`
   construction (sorted leaf hashes, sorted-pair nodes), the same tree the backend builds.
5. **History**: the cosigner takes `lastEpoch()` from the chain and fetches that epoch's leaves from
   `GET /v1/epochs/{lastEpoch}/tree`. Their recomputed root must equal `roots(lastEpoch).root` on chain, and their sum
   must equal its on-chain `totalEarned`, so the API can't rewrite history. Then every previous owner must still be
   present, with a cumulative at least as large as before.
6. **Cap**: `totalEarned >= roots(lastEpoch).totalEarned` and the increase is at most `maxEpochIncrease()`.
7. **Solvency**: `totalEarned <= USDC.balanceOf(Claims) + totalClaimed()`, with the USDC address read from
   `usdc()`. When this fails the cosigner waits without alerting: the backend holds the root back until a settlement
   funds the pool.
8. **Digest**: the local EIP-712 hash equals the contract's `rootApprovalDigest(epoch, root, totalEarned)`. This
   proves the contract will accept the signature: domain `SpindleClaims`, version `2`, chain id, Claims address.

If everything passes, it signs `RootApproval(uint64 epoch,bytes32 root,uint256 totalEarned)` and POSTs
`{ "signature": "0x…" }` to `/v1/epochs/{epoch}/cosignature`. The backend stores the signature only if it recovers to
`COSIGNER_ADDRESS`, then posts the root with it. If a check fails, it signs nothing and logs `ROOT REFUSED` with the
reason. When `ALERT_WEBHOOK_URL` is set (Slack or Discord), it also posts the reason there on every refused run. The
backend raises its own critical alert when a root has waited more than 30 minutes for a cosignature.

**What it can't catch**: a server that books fake earnings to an account it controls can still move up to
`maxEpochIncrease` per epoch into that account, because those leaves are consistent. The guardian's veto during the
claim delay remains the backstop for that. What the cosigner rules out is a root that pays more than the reported
total, rewrites or lowers earlier balances, or exceeds the contract's bounds.

## Owner setup

Do these steps on your own machine, not on the Spindle server. The key must never exist on the server.
1. **Make the key**:

   ```sh
   cast wallet new          # prints an address and a private key
   ```

   Store the private key in your password manager. It's a hot key with one power: approving roots. It holds no funds
   and needs no gas, so don't fund the address.

2. **Give the address to the contract deploy**. The next SpindleClaims takes it as `cosigner` in its constructor.
   Set the same address, lowercase, as `COSIGNER_ADDRESS` in the backend env.

3. **Configure the Worker**. Install wrangler and log in to your Cloudflare account:

   ```sh
   cd cosigner
   bun install --frozen-lockfile --ignore-scripts
   bunx wrangler login
   ```

   Edit `[vars]` in `wrangler.toml`:

   | Var                 | Value                                                                          |
   | ------------------- | ------------------------------------------------------------------------------ |
   | `API_URL`           | the public Spindle API, e.g. `https://api.spindleneobank.com`                  |
   | `RPC_URL`           | an Elysium JSON-RPC URL. Prefer a different provider from the backend's        |
   | `CLAIMS_ADDRESS`    | the new SpindleClaims address                                                  |
   | `CHAIN_ID`          | `99901` (Elysium)                                                              |
   | `ALERT_WEBHOOK_URL` | optional webhook for refusals. If it holds a token, set it as a secret instead |

4. **Set the secret and deploy**:

   ```sh
   bunx wrangler secret put COSIGNER_PRIVATE_KEY    # paste the key from step 1
   bunx wrangler deploy
   ```

   The Worker has no public URL (`workers_dev = false`) and runs only on the cron trigger. To follow its logs, run
   `bunx wrangler tail`.

5. **Check it**: once a root is pending, the logs show `root approved and cosignature uploaded`, and the backend
   posts the root within a minute.

## Running locally

Settings come from the environment, with the same names as above:

```sh
COSIGNER_PRIVATE_KEY=0x… API_URL=http://localhost:7200 RPC_URL=http://localhost:7245 \
CLAIMS_ADDRESS=0x… CHAIN_ID=31337 bun src/cli.ts --once
```

`--once` runs one pass. It exits 0 when it signed, found nothing or is waiting, 2 when it refused a root, and 1 on an
error. Without `--once` it runs a pass every 2 minutes.

## Development

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test test           # verification checks, against mocked RPC and API
bun run build:check     # bundles the Worker entry for a browser-like runtime (no Node built-ins)
```

Root `bun run lint` (Biome) covers this folder. CI runs its typecheck and tests.
