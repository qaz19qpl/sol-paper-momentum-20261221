# sol-paper-momentum-20261221

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/qaz19qpl/sol-paper-momentum-20261221/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/qaz19qpl/sol-paper-momentum-20261221/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic hourly paper-trading bot: volatility-normalised multi-horizon momentum with an EMA trend term, inverse-volatility sizing capped per symbol, exposure that scales with breadth, and volatility-scaled trailing stops with a re-entry cooldown. It speaks the bars-replay/v1 line protocol on stdin/stdout, uses no network and no randomness, and only rebalances when a target weight has drifted enough to be worth the fees.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=mq95vk6b&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
