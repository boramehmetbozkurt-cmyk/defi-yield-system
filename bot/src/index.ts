/**
 * AutoCompounder keeper bot — main entry point.
 *
 * Loop:
 *   1. Read pending rewards from the vault.
 *   2. Price the rewards in deposit-token AND native-token terms via the
 *      UniswapV2 router.
 *   3. Estimate gas for `compound()` and read the current gas price.
 *   4. Execute `compound(minAmountOut)` only when:
 *        - gas price <= GAS_PRICE_LIMIT_GWEI
 *        - rewardValueNative > gasCost * (1 + PROFIT_BUFFER)
 *        - rewardValueNative - gasCost >= MIN_PROFIT_THRESHOLD
 *   5. Sleep COMPOUND_INTERVAL_SECONDS and repeat.
 *
 * Includes: winston logging with profit tracking, exponential backoff on
 * errors, and graceful shutdown on SIGINT/SIGTERM.
 */
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  formatEther,
  formatUnits,
} from "ethers";
import * as fs from "fs";
import * as path from "path";
import * as winston from "winston";
import { AUTO_COMPOUNDER_ABI, ERC20_ABI, UNISWAP_V2_ROUTER_ABI } from "./abi";
import { BotConfig, loadConfig } from "./config";

// ─────────────────────────────── Logging ────────────────────────────────────

const LOG_DIR = path.join(__dirname, "..", "logs");
fs.mkdirSync(LOG_DIR, { recursive: true });

function createLogger(level: string): winston.Logger {
  return winston.createLogger({
    level,
    format: winston.format.combine(
      winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
      winston.format.errors({ stack: true }),
      winston.format.printf(({ timestamp, level: lvl, message, stack }) =>
        stack
          ? `${timestamp} [${lvl.toUpperCase()}] ${message}\n${stack}`
          : `${timestamp} [${lvl.toUpperCase()}] ${message}`
      )
    ),
    transports: [
      new winston.transports.Console(),
      new winston.transports.File({
        filename: path.join(LOG_DIR, "bot.log"),
        maxsize: 10 * 1024 * 1024,
        maxFiles: 5,
      }),
      new winston.transports.File({
        filename: path.join(LOG_DIR, "error.log"),
        level: "error",
        maxsize: 10 * 1024 * 1024,
        maxFiles: 5,
      }),
    ],
  });
}

// ─────────────────────────── Profit tracking ────────────────────────────────

interface ProfitStats {
  compoundCount: number;
  totalGainedDepositToken: string; // raw units as decimal string
  totalGasSpentWei: string;
  lastCompoundAt: string | null;
}

const STATS_FILE = path.join(LOG_DIR, "profit-stats.json");

function loadStats(): ProfitStats {
  try {
    const raw = fs.readFileSync(STATS_FILE, "utf8");
    const parsed = JSON.parse(raw) as ProfitStats;
    if (
      typeof parsed.compoundCount === "number" &&
      typeof parsed.totalGainedDepositToken === "string" &&
      typeof parsed.totalGasSpentWei === "string"
    ) {
      return parsed;
    }
  } catch {
    // First run or corrupted file — start fresh.
  }
  return {
    compoundCount: 0,
    totalGainedDepositToken: "0",
    totalGasSpentWei: "0",
    lastCompoundAt: null,
  };
}

function saveStats(stats: ProfitStats): void {
  fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
}

// ─────────────────────────────── Utilities ──────────────────────────────────

function sleep(ms: number, signal?: { aborted: boolean }): Promise<void> {
  return new Promise((resolve) => {
    const step = 500;
    let elapsed = 0;
    const timer = setInterval(() => {
      elapsed += step;
      if (elapsed >= ms || signal?.aborted) {
        clearInterval(timer);
        resolve();
      }
    }, step);
  });
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// ─────────────────────────────── Bot class ──────────────────────────────────

class KeeperBot {
  private readonly config: BotConfig;
  private readonly logger: winston.Logger;
  private readonly provider: JsonRpcProvider;
  private readonly wallet: Wallet;
  private readonly vault: Contract;
  private readonly router: Contract;
  private readonly stats: ProfitStats;
  private readonly shutdownSignal = { aborted: false };

  private consecutiveErrors = 0;
  private depositSymbol = "DEPOSIT";
  private depositDecimals = 18;
  private rewardSymbol = "REWARD";
  private rewardDecimals = 18;

  constructor(config: BotConfig, logger: winston.Logger) {
    this.config = config;
    this.logger = logger;
    this.provider = new JsonRpcProvider(config.rpcUrl);
    this.wallet = new Wallet(config.privateKey, this.provider);
    this.vault = new Contract(config.contractAddress, AUTO_COMPOUNDER_ABI, this.wallet);
    this.router = new Contract(config.routerAddress, UNISWAP_V2_ROUTER_ABI, this.provider);
    this.stats = loadStats();
  }

  /** Verify connectivity and configuration before entering the main loop. */
  async initialize(): Promise<void> {
    const network = await this.provider.getNetwork();
    this.logger.info(`Connected to chain id ${network.chainId} via ${this.config.rpcUrl.split("/v2/")[0]}`);
    this.logger.info(`Keeper wallet: ${this.wallet.address}`);

    const balance = await this.provider.getBalance(this.wallet.address);
    this.logger.info(`Keeper gas balance: ${formatEther(balance)} native`);
    if (balance === 0n) {
      this.logger.warn("Keeper wallet has ZERO native balance - fund it with gas money before compounds can execute.");
    }

    // Sanity-check the vault: confirm this wallet is authorized.
    const [keeper, owner, paused] = await Promise.all([
      this.vault.keeper() as Promise<string>,
      this.vault.owner() as Promise<string>,
      this.vault.paused() as Promise<boolean>,
    ]);
    const me = this.wallet.address.toLowerCase();
    if (keeper.toLowerCase() !== me && owner.toLowerCase() !== me) {
      throw new Error(
        `Wallet ${this.wallet.address} is neither the vault keeper (${keeper}) nor the owner (${owner}). ` +
          `Call setKeeper(${this.wallet.address}) from the owner wallet first.`
      );
    }
    if (paused) {
      this.logger.warn("Vault is currently PAUSED - compounds will revert until the owner unpauses.");
    }

    // Token metadata for readable logs (best effort).
    try {
      const depositToken = new Contract(this.config.depositToken, ERC20_ABI, this.provider);
      const rewardToken = new Contract(this.config.rewardToken, ERC20_ABI, this.provider);
      const [dSym, dDec, rSym, rDec] = await Promise.all([
        depositToken.symbol() as Promise<string>,
        depositToken.decimals() as Promise<bigint>,
        rewardToken.symbol() as Promise<string>,
        rewardToken.decimals() as Promise<bigint>,
      ]);
      this.depositSymbol = dSym;
      this.depositDecimals = Number(dDec);
      this.rewardSymbol = rSym;
      this.rewardDecimals = Number(rDec);
    } catch (err) {
      this.logger.warn(`Could not read token metadata (non-fatal): ${errorMessage(err)}`);
    }

    this.logger.info(
      `Vault ${this.config.contractAddress} | pool ${this.config.poolId} | ` +
        `${this.rewardSymbol} -> ${this.depositSymbol} | ` +
        `interval ${this.config.compoundIntervalSeconds}s | ` +
        `gas cap ${formatUnits(this.config.gasPriceLimitWei, "gwei")} gwei`
    );
    this.logger.info(
      `Lifetime stats: ${this.stats.compoundCount} compounds, ` +
        `${formatUnits(BigInt(this.stats.totalGainedDepositToken), this.depositDecimals)} ${this.depositSymbol} gained, ` +
        `${formatEther(BigInt(this.stats.totalGasSpentWei))} native spent on gas`
    );
  }

  /**
   * Convert an amount of reward tokens into native-token (gas) terms using
   * the router. Uses the WETH/wrapped-native hop if present in the swap path;
   * otherwise falls back to valuing via the deposit token leg only and
   * treating that as the comparable value (conservative, since we then also
   * require the configured buffer).
   */
  private async quoteRewardValue(rewardAmount: bigint): Promise<{
    outDepositToken: bigint;
    valueNativeWei: bigint;
  }> {
    const amounts: bigint[] = await this.router.getAmountsOut(rewardAmount, this.config.swapPath);
    const outDepositToken = amounts[amounts.length - 1];

    // Value the reward in native terms by quoting reward -> wrapped native.
    // We try the direct pair; if no pair exists the call reverts and we fall
    // back to a conservative estimate based on the deposit-token quote.
    const wrappedNative = await this.detectWrappedNative();
    let valueNativeWei: bigint;
    if (wrappedNative !== null) {
      try {
        const nativeQuote: bigint[] = await this.router.getAmountsOut(rewardAmount, [
          this.config.rewardToken,
          wrappedNative,
        ]);
        valueNativeWei = nativeQuote[nativeQuote.length - 1];
        return { outDepositToken, valueNativeWei };
      } catch {
        // No direct reward/wnative pair — fall through.
      }
      // Try routing through the deposit token: reward -> ... -> deposit -> wnative
      try {
        const pathViaDeposit = [...this.config.swapPath, wrappedNative];
        const nativeQuote: bigint[] = await this.router.getAmountsOut(rewardAmount, pathViaDeposit);
        valueNativeWei = nativeQuote[nativeQuote.length - 1];
        return { outDepositToken, valueNativeWei };
      } catch {
        // Fall through to conservative default below.
      }
    }
    // Conservative fallback: if we cannot price in native terms, treat the
    // value as zero so the bot never compounds on unknown economics.
    this.logger.warn(
      "Unable to price rewards in native token terms via the router - skipping profitability approval this cycle."
    );
    return { outDepositToken, valueNativeWei: 0n };
  }

  private wrappedNativeCache: string | null | undefined = undefined;

  /** Detect the router's wrapped-native token (WETH() / WETH9-style getter). */
  private async detectWrappedNative(): Promise<string | null> {
    if (this.wrappedNativeCache !== undefined) return this.wrappedNativeCache;
    const candidates = ["function WETH() view returns (address)"];
    for (const fragment of candidates) {
      try {
        const probe = new Contract(this.config.routerAddress, [fragment], this.provider);
        const addr: string = await probe.WETH();
        this.wrappedNativeCache = addr;
        return addr;
      } catch {
        // try next
      }
    }
    this.wrappedNativeCache = null;
    return null;
  }

  /** One full check-and-maybe-compound cycle. Returns true if it compounded. */
  private async runCycle(): Promise<boolean> {
    // 1. Pending rewards ------------------------------------------------------
    const pending: bigint = await this.vault.pendingReward();
    if (pending === 0n) {
      this.logger.debug("No pending rewards - nothing to do.");
      return false;
    }
    this.logger.info(
      `Pending rewards: ${formatUnits(pending, this.rewardDecimals)} ${this.rewardSymbol}`
    );

    // 2. Gas price gate -------------------------------------------------------
    const feeData = await this.provider.getFeeData();
    const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas ?? 0n;
    if (gasPrice === 0n) {
      this.logger.warn("Provider returned no gas price - skipping cycle.");
      return false;
    }
    if (gasPrice > this.config.gasPriceLimitWei) {
      this.logger.info(
        `Gas price ${formatUnits(gasPrice, "gwei")} gwei exceeds cap ` +
          `${formatUnits(this.config.gasPriceLimitWei, "gwei")} gwei - waiting.`
      );
      return false;
    }

    // 3. Price the rewards ----------------------------------------------------
    const { outDepositToken, valueNativeWei } = await this.quoteRewardValue(pending);
    const minAmountOut =
      (outDepositToken * (10_000n - this.config.slippageBps)) / 10_000n;

    // 4. Estimate gas ----------------------------------------------------------
    let gasEstimate: bigint;
    try {
      gasEstimate = await this.vault.compound.estimateGas(minAmountOut);
    } catch (err) {
      this.logger.warn(`compound() gas estimation reverted - skipping cycle: ${errorMessage(err)}`);
      return false;
    }
    const gasCostWei = gasEstimate * gasPrice;

    // 5. Profitability check ----------------------------------------------------
    const requiredValue =
      (gasCostWei * BigInt(Math.round((1 + this.config.profitBuffer) * 1_000))) / 1_000n;
    const netProfitWei = valueNativeWei - gasCostWei;

    this.logger.info(
      `Economics: reward value ${formatEther(valueNativeWei)} native | ` +
        `gas cost ${formatEther(gasCostWei)} native (${gasEstimate} gas @ ${formatUnits(gasPrice, "gwei")} gwei) | ` +
        `net ${formatEther(netProfitWei)} native`
    );

    if (valueNativeWei <= requiredValue || netProfitWei < this.config.minProfitThresholdWei) {
      this.logger.info("Not profitable enough yet - letting rewards accrue.");
      return false;
    }

    // 6. Execute ----------------------------------------------------------------
    this.logger.info(
      `Compounding: expecting >= ${formatUnits(minAmountOut, this.depositDecimals)} ${this.depositSymbol}...`
    );
    const tx = await this.vault.compound(minAmountOut, {
      gasLimit: (gasEstimate * 120n) / 100n, // 20% headroom
    });
    this.logger.info(`Compound tx sent: ${tx.hash}`);
    const receipt = await tx.wait();
    if (receipt === null || receipt.status !== 1) {
      throw new Error(`Compound tx ${tx.hash} failed (status ${receipt?.status ?? "unknown"})`);
    }

    // 7. Record profit ------------------------------------------------------------
    const gasSpent: bigint = BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? gasPrice);
    let gained = 0n;
    for (const log of receipt.logs) {
      try {
        const parsed = this.vault.interface.parseLog(log);
        if (parsed?.name === "Compounded") {
          gained = parsed.args.depositTokenGained as bigint;
        }
      } catch {
        // Non-vault log (router/farm events) - ignore.
      }
    }

    this.stats.compoundCount += 1;
    this.stats.totalGainedDepositToken = (
      BigInt(this.stats.totalGainedDepositToken) + gained
    ).toString();
    this.stats.totalGasSpentWei = (BigInt(this.stats.totalGasSpentWei) + gasSpent).toString();
    this.stats.lastCompoundAt = new Date().toISOString();
    saveStats(this.stats);

    this.logger.info(
      `COMPOUNDED #${this.stats.compoundCount}: +${formatUnits(gained, this.depositDecimals)} ` +
        `${this.depositSymbol} | gas ${formatEther(gasSpent)} native | ` +
        `lifetime +${formatUnits(BigInt(this.stats.totalGainedDepositToken), this.depositDecimals)} ${this.depositSymbol}`
    );
    return true;
  }

  /** Main loop with exponential backoff on consecutive errors. */
  async run(): Promise<void> {
    this.logger.info("Keeper bot started. Press Ctrl+C to stop.");
    while (!this.shutdownSignal.aborted) {
      try {
        await this.runCycle();
        this.consecutiveErrors = 0;
        await sleep(this.config.compoundIntervalSeconds * 1000, this.shutdownSignal);
      } catch (err) {
        this.consecutiveErrors += 1;
        // Exponential backoff: 30s, 60s, 120s, ... capped at 15 minutes.
        const backoffMs = Math.min(30_000 * 2 ** (this.consecutiveErrors - 1), 900_000);
        this.logger.error(
          `Cycle failed (${this.consecutiveErrors} consecutive): ${errorMessage(err)} - ` +
            `retrying in ${Math.round(backoffMs / 1000)}s`
        );
        if (err instanceof Error && err.stack) {
          this.logger.debug(err.stack);
        }
        await sleep(backoffMs, this.shutdownSignal);
      }
    }
    this.logger.info("Shutdown signal honored - keeper bot stopped cleanly.");
  }

  /** Request a graceful stop; the loop exits after the current cycle. */
  requestShutdown(): void {
    this.shutdownSignal.aborted = true;
  }
}

// ─────────────────────────────── Bootstrap ──────────────────────────────────

async function main(): Promise<void> {
  let config: BotConfig;
  try {
    config = loadConfig();
  } catch (err) {
    // Logger not available yet - print directly.
    console.error(`Configuration error: ${errorMessage(err)}`);
    process.exit(1);
  }

  const logger = createLogger(config.logLevel);
  const bot = new KeeperBot(config, logger);

  const shutdown = (signal: string) => {
    logger.info(`Received ${signal} - finishing current cycle then exiting...`);
    bot.requestShutdown();
    // Hard-exit safety net if something hangs.
    setTimeout(() => {
      logger.warn("Forced exit after 30s grace period.");
      process.exit(0);
    }, 30_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    logger.error(`Unhandled rejection: ${errorMessage(reason)}`);
  });

  try {
    await bot.initialize();
  } catch (err) {
    logger.error(`Initialization failed: ${errorMessage(err)}`);
    process.exit(1);
  }

  await bot.run();
  process.exit(0);
}

void main();
