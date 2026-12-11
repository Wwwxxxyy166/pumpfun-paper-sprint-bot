# Pump.fun Paper Sprint Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Wwwxxxyy166/pumpfun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Wwwxxxyy166/pumpfun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(10 SOL paper capital, no real funds). The main sleeve buys speed: a mint
whose real SOL reserve first crosses 40 SOL within 450 slots of creation,
with cumulative selling still a small share of buying and the creator not
yet sold, is treated as being on a graduation path and bought with a ticket
of up to 0.5 SOL (bounded by the 1%-of-reserve order cap). Slow climbers,
heavily distributed coins, and dips are all skipped. A second, tightly
capped sleeve places at most 22 tiny 0.015 SOL tickets on fresh
launch-window coins with strong buy-dominated flow so the
20-distinct-mints guardrail is met with bounded cost, without ever
occupying the last position slots. Each mint is traded at most once, at
most 5 positions are open, and every position exits on a −12% stop-loss, a
+85% take-profit, a trailing stop after a +30% peak gain, or time-based
dead/stagnant rules. The bot reads the hello message, answers each batch
with orders for that slot, and uses no clock, environment, or randomness,
so two executions produce identical action logs.

Run it the way the grader does: `node main.ts` (Node 22.18+), speaking
agent-fun/replay/v2 on stdin/stdout via the vendored `vendor/makefun-bot.ts`
shim from the competition kit.
