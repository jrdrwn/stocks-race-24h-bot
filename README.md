# stocks-race-24h-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/jrdrwn/stocks-race-24h-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/jrdrwn/stocks-race-24h-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A selective two-tier trend follower that trades the four tokenized US stocks
(NVDAX, QQQX, SPYX, TSLAX) on one-minute bars, long only. It enters only on an
EMA(8) cross above EMA(30): a confirmed tier bets 30% of equity when the
60-minute return, the EMA(30) slope and volatility all agree, and rides the
move with a 1% trailing stop; a looser tier bets 5% to keep the trade count
above the race guardrail on quiet days. Every position exits on the cross back
down, a 0.8% stop, a 1% give-back from its peak, or a time exit, and no new
entries are opened in the last 30 bars. Deterministic: the same bars always
give the same orders.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver docker
```

<sub>Entered on [make.fun](https://make.fun/?ref=jrdrwn&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
