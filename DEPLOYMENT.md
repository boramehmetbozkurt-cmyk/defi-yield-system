# Deployment & Execution Pipeline

End-to-end guide: compile & deploy the vault with **Remix + MetaMask**, wire the
ABI into the bot, and run the bot 24/7 on a server with **PM2**.

> **Do a full dry run on a testnet first** (Arbitrum Sepolia / Polygon Amoy)
> before touching mainnet funds.

---

## Part 1 — Compile & Deploy the Contract in Remix

### 1.1 Prerequisites
- MetaMask installed, with the target network added (Arbitrum One or Polygon PoS)
  and enough native token for deployment gas (~$0.10–$1).
- The addresses for your chosen farm setup:
  - `depositToken` — the token/LP the farm accepts
  - `rewardToken` — the token the farm emits
  - `router` — a UniswapV2-compatible router with liquidity for reward→deposit
    (e.g. SushiSwap router on Arbitrum/Polygon: `0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506`)
  - `masterChef` — the farm contract
  - `poolId` — the pool index of your deposit token in the farm

> **Note on farm interfaces:** MasterChef forks name the pending-rewards view
> differently (`pendingReward`, `pendingSushi`, `pendingCake`, ...). If your
> farm uses a different name, edit the `IMasterChef` interface in
> `AutoCompounder.sol` (one line) and the matching entry in `bot/src/abi.ts`
> before deploying.

### 1.2 Compile
1. Open [https://remix.ethereum.org](https://remix.ethereum.org).
2. In the **File Explorer**, create `contracts/AutoCompounder.sol` and paste the
   full contents of `contracts/AutoCompounder.sol` from this repo.
3. Remix auto-resolves the `@openzeppelin/contracts/...` imports from NPM —
   no manual installation needed (requires internet; wait for the imports to
   finish loading in the file tree).
4. Go to the **Solidity Compiler** tab (left sidebar):
   - Compiler version: **0.8.20** or newer (e.g. 0.8.26).
   - Click **Advanced Configurations** → enable **Optimization**, runs = `200`.
   - Click **Compile AutoCompounder.sol**. You should get a green check mark.

### 1.3 Deploy
1. Go to the **Deploy & Run Transactions** tab.
2. **Environment**: select **Injected Provider — MetaMask**. Approve the
   connection in MetaMask and confirm the network shown matches your target
   chain.
3. **Contract**: select `AutoCompounder`.
4. Expand the **Deploy** section and fill the constructor parameters:

   | Parameter | Example |
   |-----------|---------|
   | `depositToken_` | `0x...` (your LP/stake token) |
   | `rewardToken_` | `0x...` (farm reward token) |
   | `router_` | `0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506` |
   | `masterChef_` | `0x...` (farm) |
   | `poolId_` | `3` |
   | `swapPath_` | `["0xREWARD...", "0xDEPOSIT..."]` (or with an intermediate hop: `["0xREWARD...", "0xWETH...", "0xDEPOSIT..."]`) |

5. Click **transact** → confirm in MetaMask.
6. Copy the deployed address from **Deployed Contracts** — this is your
   `CONTRACT_ADDRESS`. Your MetaMask address is now the immutable `owner`.

### 1.4 Fund the vault (first deposit)
1. In Remix, load your **depositToken** with the standard ERC20 ABI (or use
   the token page on Arbiscan/Polygonscan → *Write Contract*):
   call `approve(vaultAddress, amount)` from MetaMask.
2. On the deployed `AutoCompounder`, call **`deposit(amount)`** (amount in the
   token's smallest units, e.g. 18 decimals). Confirm in MetaMask.
3. Verify: call the blue **`stakedBalance()`** button — it should equal your
   deposit.

### 1.5 Authorize the keeper
1. Create a **fresh wallet** for the bot (in MetaMask: account menu → *Add
   account*, then export that account's private key: account details →
   *Show private key*). Never use your owner key on the server.
2. Send it a little native token for gas (e.g. 0.005 ETH on Arbitrum).
3. On the vault, call **`setKeeper(keeperAddress)`** from the owner wallet.

### 1.6 Extract the ABI from Remix → `bot/src/abi.ts`
The repo ships with a hand-written human-readable ABI that already matches the
contract. If you **modify** the contract, refresh it:

1. In Remix, **Solidity Compiler** tab → compile → click the **ABI** button at
   the bottom (copies the JSON ABI to your clipboard).
2. Open `bot/src/abi.ts` and replace the array:

   ```ts
   export const AUTO_COMPOUNDER_ABI = [ /* paste the JSON ABI here */ ] as const;
   ```

   ethers v6 accepts the raw JSON ABI array directly — no conversion needed.
3. Rebuild the bot (`npm run build`).

---

## Part 2 — Server Setup (Ubuntu 22.04/24.04 VPS)

### 2.1 Install Node.js 20 LTS
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # v20.x
```

### 2.2 Install PM2
```bash
sudo npm install -g pm2
```

### 2.3 Deploy the bot code
```bash
# copy the bot/ directory to the server, e.g.:
scp -r bot/ user@your-server:~/autocompounder-bot
ssh user@your-server
cd ~/autocompounder-bot
```

### 2.4 Configure
```bash
cp .env.example .env
nano .env       # fill in RPC_URL, PRIVATE_KEY (keeper!), addresses, thresholds
chmod 600 .env  # restrict permissions - it contains the keeper key
```

Key settings to tune:
- `MIN_PROFIT_THRESHOLD` / `PROFIT_BUFFER` — how aggressive compounding is.
- `COMPOUND_INTERVAL_SECONDS` — 600 (10 min) is a good default on L2s.
- `GAS_PRICE_LIMIT_GWEI` — ~1 on Arbitrum, ~200 on Polygon.

### 2.5 Build & smoke-test
```bash
npm install
npm run build
npm start        # watch the startup logs, then Ctrl+C
```
Expected on a correct config: chain id, keeper address/balance, vault
sanity-check, then periodic economics lines. If it exits with
"neither the vault keeper nor the owner", redo step 1.5.

---

## Part 3 — Run 24/7 with PM2

The repo includes `bot/ecosystem.config.js` (single instance, auto-restart,
graceful-shutdown-aware kill timeout).

```bash
pm2 start ecosystem.config.js   # start
pm2 save                        # persist the process list
pm2 startup                     # print the boot-persistence command; run it
```

### Monitoring commands
```bash
pm2 status                       # process health at a glance
pm2 logs autocompounder-bot      # live tail of stdout/stderr
pm2 logs autocompounder-bot --lines 200
pm2 monit                        # CPU/memory dashboard
pm2 describe autocompounder-bot  # restarts, uptime, paths
pm2 restart autocompounder-bot   # after config/code changes
pm2 stop autocompounder-bot      # pause the keeper (funds stay safe on-chain)
```

Bot-level logs & profit ledger (inside the bot directory):
```bash
tail -f logs/bot.log             # structured winston log
tail -f logs/error.log           # errors only
cat  logs/profit-stats.json      # lifetime compounds / gains / gas spent
```

Optional log rotation for PM2's own logs:
```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 14
```

---

## Part 4 — Operating the Vault (from MetaMask)

All owner actions go through Remix (reload the deployed contract via
**At Address**) or the block explorer's *Write Contract* tab:

| Action | Function | Notes |
|--------|----------|-------|
| Check profit | `availableProfits()` | staked balance − principal |
| **Take profits** | `withdrawProfits()` | sends profit straight to your MetaMask |
| Withdraw principal | `withdrawPrincipal(amount)` | partial de-risking |
| Exit everything | `withdrawAll()` | normal exit, rewards settled |
| **Emergency exit** | `emergencyWithdraw()` | forfeits pending rewards; use if the farm misbehaves; also pauses the vault |
| Pause compounding | `pause()` / `unpause()` | withdrawals always work |
| Rotate the bot key | `setKeeper(newAddress)` | old key instantly powerless |
| Tighten slippage | `setSlippageBps(bps)` | max 1000 (10%) |

### Checklist before going live on mainnet
- [ ] Full cycle tested on a testnet (deposit → bot compound → withdrawProfits)
- [ ] Keeper wallet holds only gas money
- [ ] `.env` permissions locked down (`chmod 600`), never committed
- [ ] `pm2 save` + `pm2 startup` done (survives reboot)
- [ ] Started with a small position; scaled up after several clean compounds
