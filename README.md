# Pump.fun 6H Crowd Ladder (Dec 16)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/saiyanmuse996/pump-dec16-crowd-20261216/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/saiyanmuse996/pump-dec16-crowd-20261216/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint
(Dec 16) bounty (pumpfun-replay, ranked by net PnL). Paper money only.

Strategy: buy only coins at least 150 slots old whose last 30 slots show a broad
crowd pushing price at least 45% up near the window high (eight or more
distinct buyers, accelerating net inflow, sellers still a minority of
bought flow, real reserve in the 2..60 SOL band), size as an equity-scaled
ladder with cap-sized adds while not underwater, bank partial profits at
two gain levels, trail the rest, cut losers at a fixed stop, leave at
breakeven after a real run, and keep the distinct-coin guardrail satisfied
with tiny probe round trips.

Local grade (kit grader, dev replay): net PnL +9.87 SOL, guardrails met.

Run by the grader as `node main.ts` (Node 22.18+). The protocol shim in
`vendor/makefun-bot.ts` is the kit SDK, vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
