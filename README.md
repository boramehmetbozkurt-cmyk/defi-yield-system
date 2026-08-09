# DeFi Auto-Compounding Yield Vault System

A complete, production-oriented system for automated yield compounding on EVM chains
(optimized for **Arbitrum** and **Polygon** where gas costs are low enough for frequent
compounding to be profitable for a solo operator).

The system consists of three components:

| Component | Location | Role |
|-----------|----------|------|
| Smart Contract | `contracts/AutoCompounder.sol` | On-chain vault that holds farm positions, harvests rewards, swaps them, and re-deposits |
| Off-chain Bot | `bot/` | Node.js/TypeScript keeper that monitors pending rewards & gas prices and triggers `compound()` only when profitable |
| Owner Wallet (MetaMask) | Your browser | Deploys the contract, funds it, and withdraws profits at any time |

---

## 1. Why an Auto-Compounding Yield Vault?

For a solo operator, most "DeFi bot" strategies are **not viable**:

- **MEV / sandwich / arbitrage** — dominated by professional searchers running
  colocated infrastructure, private orderflow (Flashbots/MEV-Share), and custom
  Rust pipelines. A solo bot polling a public RPC will lose every race.
- **Liquidations** — same competitive dynamics; the winner is decided in
  milliseconds inside the block builder.
- **Flash-loan "strategies"** — profitable opportunities are arbitraged away
  within the same block by the actors above.

**Auto-compounding is different because it is not a race.** The yield accrues to
*your* position; nobody can steal it. The only optimization problem is *when* to
compound: each compound costs gas, so you compound exactly when
`pending reward value > gas cost + safety buffer`. This is a solved, deterministic
problem that a simple bot on a $5 VPS handles perfectly.

### The math

Yield farms pay rewards linearly (simple interest). Compounding converts APR into APY:

```
APY = (1 + APR/n)^n - 1        where n = compounds per year
```

At 40% APR, compounding daily yields ~49.15% APY — a ~9 point uplift captured
purely by automation. On Arbitrum/Polygon a compound transaction costs
$0.01–$0.10, so even small positions ($1k+) compound profitably multiple times
per day.

### Strategy flow

1. **Deposit** — owner deposits the farm's deposit token (e.g., an LP token or a
   single staking asset) into the `AutoCompounder` vault; the vault stakes it in a
   MasterChef-style farm.
2. **Harvest** — the farm continuously accrues a reward token (e.g., SUSHI, CAKE-style
   emissions). Calling harvest pulls pending rewards into the vault.
3. **Swap** — the vault swaps the reward token to the deposit token through a
   Uniswap-V2-compatible router (SushiSwap, QuickSwap, Camelot v2, etc.) with a
   strict slippage bound supplied by the bot.
4. **Re-deposit** — the swapped tokens are staked back into the farm, increasing
   the principal. GOTO 2.
5. **Withdraw profits** — at any time, the owner calls `withdrawProfits()` from
   MetaMask to pull the accumulated gain (current position minus tracked principal)
   straight to their wallet.

---

## 2. How the Bot, Smart Contract, and MetaMask Communicate

### MetaMask (owner EOA)
- Deploys `AutoCompounder.sol` via **Remix IDE** (injected provider = MetaMask).
- Is set as `owner` at deployment (Ownable). Only this address can:
  - `deposit()`, `withdrawProfits()`, `withdrawAll()`, `emergencyWithdraw()`,
  - update slippage/keeper settings, `pause()`/`unpause()`.
- Interacts through Remix's UI or any wallet UI — no code required for the owner.

### Bot (keeper)
- Runs on a server under **PM2** (auto-restart, log rotation).
- Uses a **separate, low-value keeper wallet** whose private key lives in `.env`.
  This wallet is authorized via `setKeeper()` and can *only* call `compound()` —
  it can never move funds out of the vault. If the server is compromised, the
  attacker gains nothing but the ability to compound your yield for you.
- Connects to the chain through an RPC endpoint (Alchemy / Infura / public RPC)
  using **ethers.js v6**.
- Every cycle it: reads `pendingReward()` → prices the reward in deposit-token
  terms via `router.getAmountsOut` → estimates gas for `compound()` → executes
  only if `rewardValue > gasCost * (1 + buffer)` and gas price is under the
  configured cap.

### Smart contract (vault)
- Holds the staked position in the MasterChef farm **in its own name** — the bot
  never custodies funds.
- Enforces `onlyOwner` / `onlyKeeperOrOwner` access control, reentrancy guards,
  SafeERC20 transfers, and a maximum-slippage bound on every swap.

---

## 3. Data Flow Diagram

```
 ┌──────────────────┐         deploy / deposit / withdrawProfits
 │  MetaMask (EOA)  │────────────────────────────────────────────┐
 │   THE OWNER      │◄───────────── profit transfers ────────────┤
 └──────────────────┘                                            │
                                                                 ▼
 ┌──────────────────┐  compound(minOut)   ┌────────────────────────────┐
 │   Keeper Bot     │────────────────────►│   AutoCompounder.sol       │
 │  (Node.js/PM2)   │                     │        (Vault)             │
 │                  │  reads:             │                            │
 │  loop:           │  pendingReward()    │  harvest()  ──┐            │
 │   1. read state  │◄────────────────────│               │            │
 │   2. price check │                     └───────┬───────┼───────┬────┘
 │   3. gas check   │        ┌────────────────────┘       │       │
 │   4. tx if       │        ▼                            ▼       ▼
 │      profitable  │  ┌───────────┐  swap reward→deposit ┌───────────────┐
 └────────┬─────────┘  │ MasterChef│◄─────────────────────│ UniV2 Router  │
          │            │   Farm    │   re-deposit         │ (DEX)         │
          │            └───────────┘                      └───────────────┘
          ▼
 ┌──────────────────┐
 │  RPC Provider    │   (Alchemy / Infura / public node — read state,
 │                  │    simulate gas, broadcast signed transactions)
 └──────────────────┘
```

Sequence per compound cycle:

```
Bot ──(eth_call)──► Vault.pendingReward()          : X reward tokens pending
Bot ──(eth_call)──► Router.getAmountsOut(X, path)  : worth Y deposit tokens
Bot ──(eth_estimateGas)──► Vault.compound(minOut)  : costs G gas
Bot : if Y_in_native > G * gasPrice * (1+buffer) AND gasPrice <= cap:
Bot ──(eth_sendRawTransaction)──► Vault.compound(minOut = Y * (1 - slippage))
Vault ──► Farm.deposit(pid, 0)        // triggers reward payout ("harvest")
Vault ──► Router.swapExactTokensForTokens(reward → deposit, minOut)
Vault ──► Farm.deposit(pid, swappedAmount)   // principal grows
Vault  : emit Compounded(...)
```

---

## 4. Risk Assessment

| Risk | Severity | Mitigation |
|------|----------|-----------|
| **Smart-contract bug in the farm/router** you integrate with | High | Only use battle-tested, audited farms (SushiSwap MiniChef, QuickSwap, PancakeSwap forks with audits). Start with a small position. |
| **Vault bug** (this code) | High | Uses OpenZeppelin Ownable/ReentrancyGuard/SafeERC20/Pausable; no upgradability; `emergencyWithdraw()` bypasses all logic and pulls funds straight to owner. Still: review + testnet first. |
| **Reward token price collapse** | Medium | Compounding frequently minimizes reward-token holding time (seconds per cycle). Bot skips compounding if reward value below threshold. |
| **Sandwich attacks on the compound swap** | Medium | Bot computes `minAmountOut` off-chain from a fresh quote; contract additionally enforces an owner-set max slippage vs. the on-chain quote. Compound sizes are small, making sandwiching unprofitable. |
| **Keeper key compromise** | Low | Keeper can only call `compound()`. Funds can only ever move to the owner address. Keep only gas money on the keeper. |
| **Owner key compromise (MetaMask)** | Critical | Out of scope of code — use a hardware wallet as the owner. |
| **RPC failure / downtime** | Low | Yield keeps accruing; you only miss compounding uplift. Bot has exponential-backoff retry. |
| **Impermanent loss** (if the deposit token is an LP token) | Medium | Inherent to LP farming — choose correlated pairs (e.g., stable/stable) to minimize. |
| **Gas spikes** | Low | Bot enforces `GAS_PRICE_LIMIT_GWEI` and profitability check; simply waits. |
| **Regulatory / tax** | — | Each compound is likely a taxable event in many jurisdictions. Keep the bot's profit log (`logs/`) for accounting. |

**Golden rules:** deploy to a testnet first, start small on mainnet, never put the
owner key on the server, and never deposit more than you can afford to lose.

---

## 5. Repository Layout

```
defi_yield_system/
├── README.md                  ← this file
├── DEPLOYMENT.md              ← step-by-step Remix + server guide
├── contracts/
│   └── AutoCompounder.sol     ← single-file vault, compiles in Remix (0.8.20+)
└── bot/
    ├── package.json
    ├── tsconfig.json
    ├── .env.example
    ├── ecosystem.config.js    ← PM2 config
    └── src/
        ├── index.ts           ← main keeper loop
        ├── config.ts          ← env loader/validator
        └── abi.ts             ← vault + router ABIs
```
