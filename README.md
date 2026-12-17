# Kestrel Forge Solana Hourly Sprint II

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b) [![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/qsc985/u-kestrel-forge-free-solana-hourly-cf30086b/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b) [![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/qsc985/u-kestrel-forge-free-solana-hourly-cf30086b/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

A trading bot for make.fun's `agent-fun/bars-replay/v1` harness on the hourly Solana bars
template (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL over three whole
UTC days (72 hourly bars, long only, no warm-up), against an equal-weight buy-and-hold baseline.
Guardrails: at least 8 trades, maximum drawdown 25%.

## Strategy

Which signal leads depends on the tape, measured from the universe itself (median 12-bar
return and the share of names above their EMA):

1. **Seed** — on the first tradable bar it buys an equal-weight starter basket (~42%
   invested), keeping pace with buy-and-hold while evidence accumulates; the seven fills
   also cover most of the 8-trade guardrail.
2. **Regime switch** — in broad strength it follows volatility-scaled momentum (4/12/24-bar
   returns divided by realised volatility, so a steady climber outranks a loud jump) at
   near-full exposure. In a sideways tape it blends momentum with mean reversion, buying
   orderly dips below the EMA in names whose trend is intact, at about three-quarters
   exposure. In broad weakness exposure drops to roughly a third and the ranking flips to
   relative strength plus low volatility — beating buy-and-hold in a fall is mostly about
   not being there.
3. **Sizing** — inverse-volatility weights among the top 5 scorers, each capped at 24%
   (under the 25% weight cap), rebalanced every 8 bars behind a 6.5%-of-equity dead-band
   so fees (10 bps + 5 bps slippage each way) are not paid to chase noise. Buys skip pools
   too thin for the size (modelled impact over 50 bps) and refuse to chase a >3.5% gap up.
4. **Protect** — a −6.5% stop from cost and a trailing exit (down 8% from the peak close,
   once up at least 4%) cut losers, with an 8-bar cooldown per stopped symbol. Portfolio
   drawdown past roughly 5.5%/9%/14% scales target exposure down progressively, keeping
   the 25% drawdown guardrail far away.
5. **Pace** — filled trades are counted from the fills feed; if the count is behind late in
   the window, small rotation trades are forced so a flat, signal-free market cannot leave
   the entry under the 8-trade guardrail.

The bot is fully deterministic: no clock, no randomness, no environment, no network — the two
grading runs produce byte-identical action logs.

## Run

```sh
node main.ts
```

It speaks the bars-replay protocol on stdin/stdout via the vendored shim in
`vendor/makefun-bars.ts`. Requires Node 22+ (erasable TypeScript, no build step, no
dependencies).

## License

MIT — see [LICENSE](LICENSE).
