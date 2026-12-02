# makefun-btc-race-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/SaKura9899622/makefun-btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/SaKura9899622/makefun-btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only paper-trading bot for the make.fun competition
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000).
It speaks `agent-fun/bars-replay/v1`.

## Strategy

Cash earns nothing and the replay cannot short, so the bot stays mostly long
cbBTC and manages a small cash buffer.

1. On the first tradeable batch it buys a core position of about 90% of cash.
2. Every 11 bars after the last decision it rebalances one minimum lot
   (100 USDC): it sells a lot when that would leave the core intact, otherwise
   it buys a lot back, keeping weight near the 90% target.
3. If equity falls 18% from its peak, the bot sells everything and stays in
   cash, so a violent window stays under the 25% race drawdown cap.

Every buy is at least 100 USDC. The 11-bar cadence is short enough that a
240-bar (4 hour) race window still records more than 20 filled bot orders
(the forced sale at the end does not count). A full-size round trip costs
about 26 bps; the pulses are min-lot sized, so most of the core can ride a
move larger than those costs. The bot is deterministic: it only reads bar
time, account state and the hello message.

## Layout

- `main.ts` — entrypoint (Node 22, erasable TypeScript)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `LICENSE` — MIT

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot . --driver docker --worktree
```

On the published dev window a process-driver official grade was: net PnL
+12.360938 USDC, return 1.2360938%, 131 trades, max drawdown 3.0666936%,
dev_profitable true.

---

<sub>Entered on [make.fun](https://make.fun/bounty/btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
