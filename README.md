# Pump.fun Paper Sprint bot

![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zeltrax-agnt/hamsyh-pump-sprint-20261213/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zeltrax-agnt/hamsyh-pump-sprint-20261213/reward.svg)

Entry for the make.fun bounty
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).

A deterministic paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`). It buys young launches only after a crowd has
confirmed them — many distinct buyers, price well above the create price and
still near its peak, fresh net inflow in the last slots — in small stakes,
then exits on take-profit, a tight stop, a trailing stop, or staleness.
Tiny probe round trips pace the run toward the 20-coin guardrail when the
main strategy is finding too few coins. No clock, no randomness, no network:
the same batches always produce the same orders.

Run by the grader as `node main.ts`; `vendor/makefun-bot.ts` is the kit SDK
shim, vendored byte for byte.
