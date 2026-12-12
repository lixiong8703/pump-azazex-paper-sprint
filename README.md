# Pump.fun Paper Sprint bot — selective rider + guardrail probes

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/lixiong8703/pump-azazex-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/lixiong8703/pump-azazex-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the make.fun pump.fun replay arena
(10 SOL paper portfolio, five position slots, no real funds). Entry point is
`main.ts` at the repository root; the only import is the vendored make.fun
SDK shim in `vendor/makefun-bot.ts`.

## Strategy in one paragraph

The rider waits for a curve that has already proved itself — at least 50 SOL
of real reserve, price at least 1.5x its creation price, 8+ distinct buyers
and 2+ SOL net inflow inside 30 slots, price within 5% of the 30-slot high,
and no taint (creator sell or a single sell of 3 SOL or more taints a coin
forever) — then stakes 0.15 SOL once per coin, banks +25%, cuts at -15%
(liquidation value against actual filled cost), exits at once on taint, and
never holds past 1500 slots. Separately, small 0.012 SOL probes run on a
schedule derived from the final's six-hour clock (one due every 900 slots
after a 2000-slot warmup, 26 filled target) purely to clear the 20-coin
round-trip guardrail; they exit at +10% / -20% / 1800 slots and never take
the last position slot. See `STRATEGY.md` for the full reasoning.

## Dev-window result (grade-local, process driver)

- Net PnL **+0.142567069 SOL** (return +1.43%, 90% interval
  -0.0817 .. +0.3915 SOL)
- 66 fills over 31 coins, 31 round trips, win rate 35.5%, max drawdown
  0.00852 (ratio; guardrail cap 0.50), 1 rejected, 3 failed
- Guardrails met (31 coins with a >=0.01 SOL round trip)
- At 2x fees net PnL is still +0.090576039 SOL
- Top 3 coins made 91% of the gains; without them net PnL is -0.08 SOL.
  The dev score leans on a few coins and the final is unseen data, so a
  positive final score is not guaranteed — see STRATEGY.md limitations.
- action_log_sha256
  `2c9027c17bdec4e4a84897c3a26c7d3c2fa142bc4c2ae8d2171ddaab6290c730`,
  L1 regrade reproduced byte for byte.

## Determinism

No clock, no randomness, no environment or network reads. All price
comparisons are bigint cross-multiplications. Two executions produce
byte-identical action logs.
