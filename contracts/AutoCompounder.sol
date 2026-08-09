// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/*
 * ─────────────────────────────────────────────────────────────────────────────
 *  AutoCompounder — single-strategy auto-compounding yield vault
 *
 *  Strategy:
 *    1. Owner deposits `depositToken` (e.g. an LP token) into this vault.
 *    2. Vault stakes it in a MasterChef-style farm (poolId).
 *    3. compound(): harvest reward token → swap to depositToken via a
 *       UniswapV2-compatible router → re-stake, growing the principal.
 *    4. Owner withdraws accumulated profit (position - principal) at any time.
 *
 *  Security:
 *    - OpenZeppelin Ownable / ReentrancyGuard / Pausable / SafeERC20
 *    - Keeper role can ONLY compound; funds can only ever exit to `owner()`
 *    - On-chain slippage bound on every swap, plus caller-supplied minOut
 *    - emergencyWithdraw() uses the farm's emergency exit and sends
 *      everything straight to the owner, bypassing all accounting.
 *
 *  Compiles standalone in Remix — OpenZeppelin imports resolve via GitHub/NPM.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Minimal interface for a UniswapV2-compatible router (SushiSwap,
///         QuickSwap, Camelot v2, PancakeSwap, ...).
interface IUniswapV2Router02 {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);

    function getAmountsOut(
        uint256 amountIn,
        address[] calldata path
    ) external view returns (uint256[] memory amounts);
}

/// @notice Minimal interface for a MasterChef-style farm.
/// @dev    `deposit(pid, 0)` acts as a harvest on virtually all MasterChef
///         forks: it settles and transfers pending rewards without moving
///         principal.
interface IMasterChef {
    function deposit(uint256 pid, uint256 amount) external;

    function withdraw(uint256 pid, uint256 amount) external;

    function emergencyWithdraw(uint256 pid) external;

    function pendingReward(
        uint256 pid,
        address user
    ) external view returns (uint256);

    function userInfo(
        uint256 pid,
        address user
    ) external view returns (uint256 amount, uint256 rewardDebt);
}

/**
 * @title  AutoCompounder
 * @author defi_yield_system
 * @notice Auto-compounding vault for a single MasterChef pool. Harvests the
 *         reward token, swaps it to the deposit token through a UniswapV2
 *         router, and re-stakes to compound yield. Profits (growth above the
 *         owner's tracked principal) are withdrawable by the owner at any time.
 * @dev    Single-owner vault: this contract is NOT designed for third-party
 *         depositors and issues no shares. All funds belong to `owner()`.
 */
contract AutoCompounder is Ownable, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    // ─────────────────────────────── Constants ──────────────────────────────

    /// @notice Denominator for basis-point math (100% == 10_000 bps).
    uint256 public constant BPS_DENOMINATOR = 10_000;

    /// @notice Hard cap on configurable slippage: 10%.
    uint256 public constant MAX_SLIPPAGE_BPS = 1_000;

    // ─────────────────────────────── Immutables ─────────────────────────────

    /// @notice Token that is staked in the farm (e.g. an LP token).
    IERC20 public immutable depositToken;

    /// @notice Token the farm pays as rewards.
    IERC20 public immutable rewardToken;

    /// @notice UniswapV2-compatible router used to swap reward → deposit token.
    IUniswapV2Router02 public immutable router;

    /// @notice MasterChef-style farm being compounded.
    IMasterChef public immutable masterChef;

    /// @notice Pool id of `depositToken` inside the farm.
    uint256 public immutable poolId;

    // ─────────────────────────────── Storage ────────────────────────────────

    /// @notice Address allowed to call {compound} besides the owner
    ///         (the off-chain bot's low-value hot wallet).
    address public keeper;

    /// @notice Max tolerated slippage (bps) vs. the router's spot quote,
    ///         enforced on-chain as a second line of defense.
    uint256 public slippageBps = 300; // 3%

    /// @notice Swap path from rewardToken to depositToken.
    address[] public swapPath;

    /// @notice Owner's tracked principal in depositToken units.
    ///         staked balance - principal == withdrawable profit.
    uint256 public principal;

    /// @notice Lifetime amount of depositToken added by compounding.
    uint256 public totalCompounded;

    /// @notice Lifetime profit withdrawn by the owner.
    uint256 public totalProfitsWithdrawn;

    /// @notice Timestamp of the last successful compound.
    uint256 public lastCompoundTime;

    // ─────────────────────────────── Events ─────────────────────────────────

    event Deposited(address indexed owner, uint256 amount, uint256 newPrincipal);
    event Harvested(uint256 rewardAmount);
    event Compounded(
        uint256 rewardsSwapped,
        uint256 depositTokenGained,
        uint256 newStakedBalance
    );
    event ProfitsWithdrawn(address indexed to, uint256 amount);
    event PrincipalWithdrawn(address indexed to, uint256 amount);
    event EmergencyWithdrawn(address indexed to, uint256 depositTokenAmount, uint256 rewardTokenAmount);
    event KeeperUpdated(address indexed oldKeeper, address indexed newKeeper);
    event SlippageUpdated(uint256 oldBps, uint256 newBps);
    event SwapPathUpdated(address[] path);
    event TokenRescued(address indexed token, address indexed to, uint256 amount);

    // ─────────────────────────────── Errors ─────────────────────────────────

    error NotKeeperOrOwner();
    error ZeroAmount();
    error ZeroAddress();
    error InvalidPath();
    error SlippageTooHigh();
    error NothingToCompound();
    error NoProfits();
    error InsufficientStake();
    error CannotRescueCoreToken();

    // ─────────────────────────────── Modifiers ──────────────────────────────

    /// @dev Restricts a function to the keeper bot or the owner.
    modifier onlyKeeperOrOwner() {
        if (msg.sender != keeper && msg.sender != owner()) {
            revert NotKeeperOrOwner();
        }
        _;
    }

    // ─────────────────────────────── Constructor ────────────────────────────

    /**
     * @param depositToken_ Token staked in the farm (LP or single asset).
     * @param rewardToken_  Token emitted by the farm.
     * @param router_       UniswapV2-compatible router for reward swaps.
     * @param masterChef_   MasterChef-style farm address.
     * @param poolId_       Farm pool id for `depositToken_`.
     * @param swapPath_     Router path rewardToken → ... → depositToken.
     */
    constructor(
        address depositToken_,
        address rewardToken_,
        address router_,
        address masterChef_,
        uint256 poolId_,
        address[] memory swapPath_
    ) Ownable(msg.sender) {
        if (
            depositToken_ == address(0) ||
            rewardToken_ == address(0) ||
            router_ == address(0) ||
            masterChef_ == address(0)
        ) revert ZeroAddress();

        depositToken = IERC20(depositToken_);
        rewardToken = IERC20(rewardToken_);
        router = IUniswapV2Router02(router_);
        masterChef = IMasterChef(masterChef_);
        poolId = poolId_;

        _setSwapPath(swapPath_, rewardToken_, depositToken_);
    }

    // ─────────────────────────────── Views ──────────────────────────────────

    /// @notice Amount of depositToken currently staked in the farm.
    function stakedBalance() public view returns (uint256 amount) {
        (amount, ) = masterChef.userInfo(poolId, address(this));
    }

    /// @notice Pending (unharvested) reward tokens in the farm.
    function pendingReward() external view returns (uint256) {
        return masterChef.pendingReward(poolId, address(this));
    }

    /// @notice Withdrawable profit: staked balance above tracked principal.
    function availableProfits() public view returns (uint256) {
        uint256 staked = stakedBalance();
        return staked > principal ? staked - principal : 0;
    }

    /// @notice Length of the reward → deposit swap path.
    function swapPathLength() external view returns (uint256) {
        return swapPath.length;
    }

    // ─────────────────────────────── Owner: funds ───────────────────────────

    /**
     * @notice Deposit `amount` of depositToken and stake it in the farm.
     * @dev    Requires prior ERC20 approval of this contract by the owner.
     * @param  amount Amount of depositToken to deposit.
     */
    function deposit(uint256 amount) external onlyOwner nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();

        depositToken.safeTransferFrom(msg.sender, address(this), amount);
        _stake(depositToken.balanceOf(address(this)));

        principal += amount;
        emit Deposited(msg.sender, amount, principal);
    }

    /**
     * @notice Withdraw accumulated profits (staked balance above principal)
     *         to the owner's wallet. Gas-optimized: single farm withdrawal,
     *         single transfer, no swaps.
     */
    function withdrawProfits() external onlyOwner nonReentrant {
        uint256 profit = availableProfits();
        if (profit == 0) revert NoProfits();

        masterChef.withdraw(poolId, profit);
        uint256 balance = depositToken.balanceOf(address(this));
        // Farm may deliver slightly less on fee-on-transfer edge cases.
        uint256 payout = balance < profit ? balance : profit;

        depositToken.safeTransfer(owner(), payout);

        unchecked {
            // payout <= profit <= staked - principal, no overflow possible.
            totalProfitsWithdrawn += payout;
        }
        emit ProfitsWithdrawn(owner(), payout);
    }

    /**
     * @notice Withdraw part of the principal to the owner's wallet.
     * @param  amount Amount of principal to withdraw (depositToken units).
     */
    function withdrawPrincipal(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (amount > principal || amount > stakedBalance()) revert InsufficientStake();

        masterChef.withdraw(poolId, amount);
        uint256 balance = depositToken.balanceOf(address(this));
        uint256 payout = balance < amount ? balance : amount;

        principal -= amount;
        depositToken.safeTransfer(owner(), payout);
        emit PrincipalWithdrawn(owner(), payout);
    }

    /**
     * @notice Withdraw the ENTIRE staked position (principal + profits) plus
     *         any loose reward tokens to the owner, using the normal farm
     *         withdrawal (rewards are settled).
     */
    function withdrawAll() external onlyOwner nonReentrant {
        uint256 staked = stakedBalance();
        if (staked > 0) {
            masterChef.withdraw(poolId, staked);
        }

        principal = 0;

        uint256 depositBal = depositToken.balanceOf(address(this));
        if (depositBal > 0) {
            depositToken.safeTransfer(owner(), depositBal);
        }
        uint256 rewardBal = rewardToken.balanceOf(address(this));
        if (rewardBal > 0) {
            rewardToken.safeTransfer(owner(), rewardBal);
        }
        emit EmergencyWithdrawn(owner(), depositBal, rewardBal);
    }

    /**
     * @notice LAST RESORT: exit the farm via `emergencyWithdraw` (forfeits
     *         pending rewards, works even if the farm's reward accounting is
     *         broken) and send everything to the owner.
     */
    function emergencyWithdraw() external onlyOwner nonReentrant {
        masterChef.emergencyWithdraw(poolId);
        principal = 0;
        _pause();

        uint256 depositBal = depositToken.balanceOf(address(this));
        if (depositBal > 0) {
            depositToken.safeTransfer(owner(), depositBal);
        }
        uint256 rewardBal = rewardToken.balanceOf(address(this));
        if (rewardBal > 0) {
            rewardToken.safeTransfer(owner(), rewardBal);
        }
        emit EmergencyWithdrawn(owner(), depositBal, rewardBal);
    }

    /**
     * @notice Rescue a token accidentally sent to the vault.
     * @dev    Core tokens (deposit/reward) cannot be rescued — use the
     *         withdrawal functions so accounting stays correct.
     */
    function rescueToken(address token, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(depositToken) || token == address(rewardToken)) {
            revert CannotRescueCoreToken();
        }
        IERC20(token).safeTransfer(owner(), amount);
        emit TokenRescued(token, owner(), amount);
    }

    // ─────────────────────────────── Compounding ────────────────────────────

    /**
     * @notice Harvest pending rewards from the farm into this vault
     *         (no swap, no re-deposit).
     * @return harvested Amount of reward tokens received.
     */
    function harvest() public onlyKeeperOrOwner nonReentrant whenNotPaused returns (uint256 harvested) {
        harvested = _harvest();
        emit Harvested(harvested);
    }

    /**
     * @notice Full compound cycle: harvest → swap rewards to depositToken →
     *         re-stake into the farm.
     * @dev    `minAmountOut` is computed off-chain by the bot from a fresh
     *         quote. On-chain, the vault additionally enforces `slippageBps`
     *         against the router's spot quote, so a malicious/buggy keeper
     *         cannot pass minAmountOut = 0 and get sandwiched for the full
     *         amount.
     * @param  minAmountOut Minimum depositToken to receive from the swap.
     * @return gained Amount of depositToken added to the position.
     */
    function compound(
        uint256 minAmountOut
    ) external onlyKeeperOrOwner nonReentrant whenNotPaused returns (uint256 gained) {
        _harvest();

        uint256 rewardBal = rewardToken.balanceOf(address(this));
        if (rewardBal == 0) revert NothingToCompound();

        // On-chain slippage floor from the router's own quote.
        uint256[] memory quoted = router.getAmountsOut(rewardBal, swapPath);
        uint256 quoteOut = quoted[quoted.length - 1];
        uint256 onChainMin;
        unchecked {
            // slippageBps <= MAX_SLIPPAGE_BPS < BPS_DENOMINATOR, safe.
            onChainMin = (quoteOut * (BPS_DENOMINATOR - slippageBps)) / BPS_DENOMINATOR;
        }
        uint256 effectiveMin = minAmountOut > onChainMin ? minAmountOut : onChainMin;

        rewardToken.forceApprove(address(router), rewardBal);
        uint256[] memory amounts = router.swapExactTokensForTokens(
            rewardBal,
            effectiveMin,
            swapPath,
            address(this),
            block.timestamp
        );
        gained = amounts[amounts.length - 1];

        _stake(depositToken.balanceOf(address(this)));

        totalCompounded += gained;
        lastCompoundTime = block.timestamp;
        emit Compounded(rewardBal, gained, stakedBalance());
    }

    // ─────────────────────────────── Owner: admin ───────────────────────────

    /// @notice Set the keeper bot address (zero address disables the keeper).
    function setKeeper(address newKeeper) external onlyOwner {
        emit KeeperUpdated(keeper, newKeeper);
        keeper = newKeeper;
    }

    /// @notice Update the on-chain max slippage (bps), capped at 10%.
    function setSlippageBps(uint256 newSlippageBps) external onlyOwner {
        if (newSlippageBps > MAX_SLIPPAGE_BPS) revert SlippageTooHigh();
        emit SlippageUpdated(slippageBps, newSlippageBps);
        slippageBps = newSlippageBps;
    }

    /// @notice Update the reward → deposit swap path (e.g. to route through
    ///         a deeper intermediate pool).
    function setSwapPath(address[] calldata newPath) external onlyOwner {
        _setSwapPath(newPath, address(rewardToken), address(depositToken));
    }

    /// @notice Pause deposits and compounding (withdrawals stay available).
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resume normal operation.
    function unpause() external onlyOwner {
        _unpause();
    }

    // ─────────────────────────────── Internal ───────────────────────────────

    /// @dev Harvest by depositing 0 — the canonical MasterChef harvest trick.
    ///      Returns the reward amount actually received by the vault.
    function _harvest() private returns (uint256 harvested) {
        uint256 before = rewardToken.balanceOf(address(this));
        masterChef.deposit(poolId, 0);
        harvested = rewardToken.balanceOf(address(this)) - before;
    }

    /// @dev Approve and stake `amount` of depositToken into the farm.
    function _stake(uint256 amount) private {
        if (amount == 0) return;
        depositToken.forceApprove(address(masterChef), amount);
        masterChef.deposit(poolId, amount);
    }

    /// @dev Validate and store the swap path.
    function _setSwapPath(
        address[] memory path,
        address expectedIn,
        address expectedOut
    ) private {
        uint256 len = path.length;
        if (len < 2 || path[0] != expectedIn || path[len - 1] != expectedOut) {
            revert InvalidPath();
        }
        for (uint256 i = 0; i < len; ) {
            if (path[i] == address(0)) revert InvalidPath();
            unchecked {
                ++i;
            }
        }
        swapPath = path;
        emit SwapPathUpdated(path);
    }
}
