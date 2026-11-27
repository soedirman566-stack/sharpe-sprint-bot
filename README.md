[![make.fun bounty](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/soedirman566-stack/sharpe-sprint-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/soedirman566-stack/sharpe-sprint-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Steady Scalper

A paper-trading bot for the pump.fun Sharpe sprint, ranked by hourly Sharpe
ratio. It buys dips on deep curves only: a coin must hold at least 15 SOL of
real reserves, have at least doubled from its first price, pulled back
15–35% from its peak, stopped falling, and show buyers returning, before a
fixed 0.05 SOL stake goes in (at most 5 open). Exits: +16% take-profit, −7%
stop-loss, a trailing stop once +12% is banked, a +4% scalp exit for slow
winners, a near-break-even exit for positions going nowhere, or a
12,000-slot maximum hold. Fresh coins are preferred until 20 distinct mints
have round-tripped, and no coin is traded more than twice, so gains are
spread thin and steady instead of riding on one lucky coin.

Run: `node main.ts` speaks agent-fun/replay/v2 on stdin/stdout (Node 22).
The wire shim lives in `vendor/makefun-bot.ts` (the kit's SDK, unmodified).
