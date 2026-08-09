/**
 * Configuration loader for the AutoCompounder keeper bot.
 *
 * Loads and validates every setting from the `.env` file, failing fast with a
 * descriptive error when something is missing or malformed. All numeric env
 * values are parsed and range-checked here so the rest of the bot can trust
 * the config object.
 */
import * as dotenv from "dotenv";
import { isAddress, parseUnits } from "ethers";

dotenv.config();

export interface BotConfig {
  /** JSON-RPC endpoint URL. */
  rpcUrl: string;
  /** Keeper wallet private key (0x-prefixed). */
  privateKey: string;
  /** Deployed AutoCompounder vault address. */
  contractAddress: string;
  /** UniswapV2-compatible router address (for off-chain quotes). */
  routerAddress: string;
  /** MasterChef-style farm address. */
  masterChefAddress: string;
  /** Reward token address. */
  rewardToken: string;
  /** Deposit token address. */
  depositToken: string;
  /** Farm pool id. */
  poolId: bigint;
  /** Minimum net profit (in native token, wei) required to compound. */
  minProfitThresholdWei: bigint;
  /** Multiplicative buffer on gas cost (0.5 => reward must exceed gas by 50%). */
  profitBuffer: number;
  /** Seconds between profitability checks. */
  compoundIntervalSeconds: number;
  /** Max gas price in wei; skip the cycle above this. */
  gasPriceLimitWei: bigint;
  /** Off-chain slippage tolerance in basis points. */
  slippageBps: bigint;
  /** Swap path rewardToken -> ... -> depositToken. */
  swapPath: string[];
  /** Winston log level. */
  logLevel: string;
}

/** Read a required environment variable or throw. */
function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

/** Read an optional environment variable with a default. */
function optionalEnv(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
}

/** Validate an EVM address env var. */
function requireAddress(name: string): string {
  const value = requireEnv(name);
  if (!isAddress(value)) {
    throw new Error(`Environment variable ${name} is not a valid address: ${value}`);
  }
  return value;
}

/** Parse a strictly positive float env var. */
function requirePositiveFloat(name: string, fallback?: string): number {
  const raw = fallback !== undefined ? optionalEnv(name, fallback) : requireEnv(name);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative number, got: ${raw}`);
  }
  return parsed;
}

/** Load, validate, and freeze the bot configuration. */
export function loadConfig(): BotConfig {
  let privateKey = requireEnv("PRIVATE_KEY");
  if (!privateKey.startsWith("0x")) {
    privateKey = `0x${privateKey}`;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("PRIVATE_KEY must be a 64-character hex string (optionally 0x-prefixed)");
  }
  if (/^0x0{64}$/.test(privateKey)) {
    throw new Error("PRIVATE_KEY is the zero placeholder from .env.example - set a real keeper key");
  }

  const rewardToken = requireAddress("REWARD_TOKEN");
  const depositToken = requireAddress("DEPOSIT_TOKEN");

  // Swap path: default to the direct [reward, deposit] pair.
  const rawPath = optionalEnv("SWAP_PATH", "");
  let swapPath: string[];
  if (rawPath === "") {
    swapPath = [rewardToken, depositToken];
  } else {
    swapPath = rawPath.split(",").map((a) => a.trim());
    for (const addr of swapPath) {
      if (!isAddress(addr)) {
        throw new Error(`SWAP_PATH contains an invalid address: ${addr}`);
      }
    }
    if (
      swapPath.length < 2 ||
      swapPath[0].toLowerCase() !== rewardToken.toLowerCase() ||
      swapPath[swapPath.length - 1].toLowerCase() !== depositToken.toLowerCase()
    ) {
      throw new Error("SWAP_PATH must start with REWARD_TOKEN and end with DEPOSIT_TOKEN");
    }
  }

  const poolIdRaw = optionalEnv("POOL_ID", "0");
  if (!/^\d+$/.test(poolIdRaw)) {
    throw new Error(`POOL_ID must be a non-negative integer, got: ${poolIdRaw}`);
  }

  const slippageBpsRaw = optionalEnv("SLIPPAGE_BPS", "100");
  if (!/^\d+$/.test(slippageBpsRaw) || BigInt(slippageBpsRaw) >= 10_000n) {
    throw new Error(`SLIPPAGE_BPS must be an integer in [0, 10000), got: ${slippageBpsRaw}`);
  }

  const intervalSeconds = requirePositiveFloat("COMPOUND_INTERVAL_SECONDS", "600");
  if (intervalSeconds < 5) {
    throw new Error("COMPOUND_INTERVAL_SECONDS must be at least 5 seconds");
  }

  const config: BotConfig = {
    rpcUrl: requireEnv("RPC_URL"),
    privateKey,
    contractAddress: requireAddress("CONTRACT_ADDRESS"),
    routerAddress: requireAddress("ROUTER_ADDRESS"),
    masterChefAddress: requireAddress("MASTERCHEF_ADDRESS"),
    rewardToken,
    depositToken,
    poolId: BigInt(poolIdRaw),
    minProfitThresholdWei: parseUnits(
      optionalEnv("MIN_PROFIT_THRESHOLD", "0.0001"),
      18
    ),
    profitBuffer: requirePositiveFloat("PROFIT_BUFFER", "0.5"),
    compoundIntervalSeconds: intervalSeconds,
    gasPriceLimitWei: parseUnits(optionalEnv("GAS_PRICE_LIMIT_GWEI", "1.0"), "gwei"),
    slippageBps: BigInt(slippageBpsRaw),
    swapPath,
    logLevel: optionalEnv("LOG_LEVEL", "info"),
  };

  return Object.freeze(config);
}
