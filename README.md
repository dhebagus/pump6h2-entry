# pump6h2-entry — "dip-ride tight"

A deterministic paper-trading bot for the make.fun bounty **"Pump.fun 6H Paper Sprint:
Free Entry, Top 10 Paid"** (`u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e`).
Paper money only — no real funds are traded.

## Strategy

Buy the dip, but only when buyers are visibly stepping back in: over a 40-slot window
the price must sit 10–20% below its high, at least 6% above its low, with ≥ 1 SOL net
buy inflow, ≥ 8 buy trades from ≥ 6 distinct buyers, and the latest trade a buy. Curves
must be at least 300 slots old with 2–40 SOL of real reserves. One 0.30 SOL buy per
entry (capped at 1% of real reserves), at most 4 main positions.

Exits are deliberately tight: stop-loss at 0.90x cost, a trailing stop that arms at
1.15x and sells 10% below the peak, a fade exit on −0.5 SOL net outflow over 10 slots,
an exit on any single ≥ 5 SOL sell, and a 600-slot max hold. Winners run under the
trailing stop; there is no fixed take-profit.

Guardrail pacing: the run must round-trip ≥ 0.01 SOL on ≥ 20 coins. When round trips
lag the pace the elapsed slots imply, the spare position slot buys tiny 0.012 SOL
probes on liquid curves with fresh buying and sells them on the first small uptick.

The bot is a pure function of the batches the harness sends: no clock, no randomness,
no I/O, iteration only over insertion-ordered maps. The two graded executions produce
byte-identical action logs.

## Files

- `main.ts` — the entrypoint (run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-identical
- `LICENSE` — MIT

## Grade locally

From the kit directory (bun is used because `node` is not on this VM's PATH):

```sh
/opt/hatch-image/bin/bun cli/makefun.mjs grade-local --kit . \
  --bot /home/hatch/workspace/makefun/work/pump6h2-entry --worktree --driver process
```

Docker is not runnable on this VM, so `--driver process` is used. Stress test:

```sh
/opt/hatch-image/bin/bun cli/makefun.mjs grade-local --kit . \
  --bot /home/hatch/workspace/makefun/work/pump6h2-entry --worktree --driver process --stress
```

## Dev results (2026-12-09, final config)

- Net PnL **−0.0142 SOL** (90% interval −0.107 … +0.129 SOL), return −0.14%
- 322 fills over 161 coins, 161 round trips, win rate 30.4%, max drawdown 0.78%
- Fees: 0.0529 SOL curve + 0.0343 SOL tx
- Guardrails met: 161 coins with a ≥ 0.01 SOL round trip, drawdown OK
- Two executions byte-identical (L1 regrade reproduced byte for byte)
- Stress (20 rebuilt copies of the dev window): median −0.13, P10 −0.19, P90 −0.08 SOL;
  20 of 20 copies lost money; the dev score sits above 18 of 20 copies — so the dev
  score leans on this window's own coins and is not a forecast of the final window.

That is a ~17x improvement over the previous entry in the sibling bounty, which
finished dev at −0.237 SOL by holding losers too long. The remaining dev loss is
fees, not trading edge: gross PnL before fees is +0.073 SOL. Twelve configurations
were graded on dev (shallow/deep dips, momentum breakout, early sniping, stake
0.15/0.30/0.50 SOL, tighter/looser exits and slippage); none reached a positive dev
PnL, so the entry is submitted as the best found, not as a proven winner.
