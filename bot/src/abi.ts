/**
 * Contract ABIs for the keeper bot, in ethers v6 human-readable format.
 *
 * AUTO_COMPOUNDER_ABI mirrors `contracts/AutoCompounder.sol` exactly
 * (functions, events, and custom errors). If you modify the contract, update
 * this file — or replace it with the JSON ABI copied from Remix
 * (Solidity Compiler tab → "ABI" button); ethers v6 accepts both formats.
 */

export const AUTO_COMPOUNDER_ABI = [
  // ── Constructor ───────────────────────────────────────────────────────────
  "constructor(address depositToken_, address rewardToken_, address router_, address masterChef_, uint256 poolId_, address[] swapPath_)",

  // ── Views ─────────────────────────────────────────────────────────────────
  "function BPS_DENOMINATOR() view returns (uint256)",
  "function MAX_SLIPPAGE_BPS() view returns (uint256)",
  "function depositToken() view returns (address)",
  "function rewardToken() view returns (address)",
  "function router() view returns (address)",
  "function masterChef() view returns (address)",
  "function poolId() view returns (uint256)",
  "function keeper() view returns (address)",
  "function slippageBps() view returns (uint256)",
  "function swapPath(uint256) view returns (address)",
  "function swapPathLength() view returns (uint256)",
  "function principal() view returns (uint256)",
  "function totalCompounded() view returns (uint256)",
  "function totalProfitsWithdrawn() view returns (uint256)",
  "function lastCompoundTime() view returns (uint256)",
  "function stakedBalance() view returns (uint256)",
  "function pendingReward() view returns (uint256)",
  "function availableProfits() view returns (uint256)",
  "function owner() view returns (address)",
  "function paused() view returns (bool)",

  // ── Owner: funds ──────────────────────────────────────────────────────────
  "function deposit(uint256 amount)",
  "function withdrawProfits()",
  "function withdrawPrincipal(uint256 amount)",
  "function withdrawAll()",
  "function emergencyWithdraw()",
  "function rescueToken(address token, uint256 amount)",

  // ── Compounding ───────────────────────────────────────────────────────────
  "function harvest() returns (uint256 harvested)",
  "function compound(uint256 minAmountOut) returns (uint256 gained)",

  // ── Owner: admin ──────────────────────────────────────────────────────────
  "function setKeeper(address newKeeper)",
  "function setSlippageBps(uint256 newSlippageBps)",
  "function setSwapPath(address[] newPath)",
  "function pause()",
  "function unpause()",
  "function transferOwnership(address newOwner)",
  "function renounceOwnership()",

  // ── Events ────────────────────────────────────────────────────────────────
  "event Deposited(address indexed owner, uint256 amount, uint256 newPrincipal)",
  "event Harvested(uint256 rewardAmount)",
  "event Compounded(uint256 rewardsSwapped, uint256 depositTokenGained, uint256 newStakedBalance)",
  "event ProfitsWithdrawn(address indexed to, uint256 amount)",
  "event PrincipalWithdrawn(address indexed to, uint256 amount)",
  "event EmergencyWithdrawn(address indexed to, uint256 depositTokenAmount, uint256 rewardTokenAmount)",
  "event KeeperUpdated(address indexed oldKeeper, address indexed newKeeper)",
  "event SlippageUpdated(uint256 oldBps, uint256 newBps)",
  "event SwapPathUpdated(address[] path)",
  "event TokenRescued(address indexed token, address indexed to, uint256 amount)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "event Paused(address account)",
  "event Unpaused(address account)",

  // ── Custom errors (lets ethers decode reverts into readable names) ───────
  "error NotKeeperOrOwner()",
  "error ZeroAmount()",
  "error ZeroAddress()",
  "error InvalidPath()",
  "error SlippageTooHigh()",
  "error NothingToCompound()",
  "error NoProfits()",
  "error InsufficientStake()",
  "error CannotRescueCoreToken()",
  "error OwnableUnauthorizedAccount(address account)",
  "error OwnableInvalidOwner(address owner)",
  "error ReentrancyGuardReentrantCall()",
  "error EnforcedPause()",
  "error ExpectedPause()",
  "error SafeERC20FailedOperation(address token)",
] as const;

/** Minimal UniswapV2 router ABI — only what the bot needs for pricing. */
export const UNISWAP_V2_ROUTER_ABI = [
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
] as const;

/** Minimal ERC20 ABI for symbol/decimals lookups in logs. */
export const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address account) view returns (uint256)",
] as const;
