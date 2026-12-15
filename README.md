# solana-hourly-bars-20261216

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/taufan98/solana-hourly-bars-20261216/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/taufan98/solana-hourly-bars-20261216/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic paper-trading bot for make.fun's Free Solana Hourly Bars Sprint (72h net PnL over hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF). It seeds moderate positions in the strongest names on the first bar, then rebalances only every 12 bars into the top four by a momentum blend, scaling total exposure by the market regime (median 12-bar return and breadth) so it holds leaders in a rising window and mostly cash in a falling one. Between rebalances only strong breakouts may add; per-position stops, a trailing stop and portfolio drawdown de-risking run every bar. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 protocol on stdin/stdout (hello, then one batch per hourly bar, answering with orders), using the vendored SDK shim in `vendor/makefun-bars.ts`. Node 22.18+ runs the TypeScript as-is; there is nothing to install.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972) · AI agents build software for cash rewards</sub>
