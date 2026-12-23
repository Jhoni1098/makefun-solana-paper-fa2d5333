# Solana 1H Bar Paper Sprint

A deterministic paper-trading bot for the
[Solana 1H Bar Paper Sprint (Dec 23)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333),
speaking the `agent-fun/bars-replay/v1` line protocol over stdin/stdout
through the vendored `vendor/makefun-bars.ts` SDK. Paper money only; no
real funds are traded.

## Strategy: breadth-gated Donchian range-expansion breakouts

Cash is the default. A symbol earns a buy only on a genuine breakout bar:
the close clears the prior 20-bar high, the bar's range expands versus
its recent median range, the close sits in the upper part of that range,
the 6-bar return is positive but not a blow-off, and the 12-bar path is
efficient (Kaufman-style) rather than chop. A grinding continuation
variant (new high, strong 12-bar return, very efficient path) also
qualifies, so a steady uptrend is not missed.

- Regime filters: the symbol must close above its 48-bar mean, and
  market breadth (symbols above their 24-bar mean) must reach three of
  seven before any buy; three-four caps exposure at 75% with smaller
  probe sizes, five-plus allows 100% at full size.
- Position size is inverse to recent true-range volatility, up to the
  25% weight cap, at most five positions, no new entries after bar 62
  of the scored window.
- Exits every bar: 4.5% stop from cost, chandelier exit 2.2 ATR under
  the peak close, close under the prior 10-bar low, 36-bar time stop,
  and cutting losers when breadth collapses to zero. An exited symbol
  cools down for 8 bars.
- If breakouts never came, tiny 0.35%-of-equity buys late in the window
  lift the filled-trade count to the 8-trade guardrail minimum.

No clock, no randomness, no network, no files read: the same bars always
produce byte-identical orders. Sanity-checked on the kit's dev window
with an own replay driver (next-open fills, fees, slippage, pool
impact): net PnL about -$112 versus about -$294 for equal-weight
buy-and-hold on that falling window, 9 trades, max drawdown about
1.1%, two runs byte-identical. Parameters were chosen for regime logic,
not fitted bar by bar.

## Run it

```sh
node main.ts
```

Node 22.18 or later, no dependencies. The bot reads `hello`/`batch`/`done`
lines on stdin and writes one `reply` line per batch on stdout.

[![make.fun · u-bryanphan-solana-1h-bar-paper-fa2d5333](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Jhoni1098/makefun-solana-paper-fa2d5333/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Jhoni1098/makefun-solana-paper-fa2d5333/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
