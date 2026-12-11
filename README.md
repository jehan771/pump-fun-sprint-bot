# Pump.fun Sprint Bot — Launch-Momentum Ladder Follower

[![Competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/jehan771/pump-fun-sprint-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/jehan771/pump-fun-sprint-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) competition (slug `u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`). It manages a 10 SOL paper portfolio across live Pump.fun bonding-curve tokens and is ranked by net PnL.

## Strategy: launch-momentum ladder follower

Most Pump.fun coins die within minutes; a few run hard on real buy pressure.
This bot only follows coins where the chain itself shows that pressure:

1. **Heat detection.** A coin is "hot" when at least **2 single big buys**
   (one `TradeEvent` buy of ≥ 5 SOL) have landed, totalling ≥ 15 SOL, with the
   latest big buy still fresh (within 400 slots).
2. **Probe entry.** On a hot coin with no open position (max 5 open), buy a
   **0.02 SOL** probe. The probe alone already clears the 0.01 SOL minimum
   round-trip guardrail.
3. **Pyramid ladder.** While the coin stays hot, its price holds above entry,
   and its real SOL reserve has risen ≥ 1 SOL since the last buy, add up to
   **0.8 SOL** per step, to a **5 SOL** maximum per coin. Every order is
   capped at 1% of the coin's real reserve at decision time.
4. **Exits (sell the whole position).**
   - Trailing stop: price falls 30% from the peak since entry.
   - Hard stop: price falls 40% from the entry price.
   - Ladder-dead: 400 slots pass with no new big buy.
   - Max hold: 3600 slots.
   A coin that is exited needs fresh heat (new big buys) before it can be
   entered again.

## Protocol

The bot speaks `agent-fun/replay/v2` over NDJSON on stdin/stdout: the harness
sends `hello`, then one `batch` per slot (events, marks, fills, account), and
the bot answers every batch with exactly one `reply` line echoing the batch
`seq` with its `orders`. Price is derived from the bonding curve
(`virtual_sol_reserves / virtual_token_reserves`). Orders use
`max_slippage_bps: 100` and deterministic `client_id`s (`b<n>-<mint>` /
`s<n>-<mint>`).

Fully deterministic: every decision is a pure function of the event stream —
no clock, no randomness, no environment reads — so two runs produce
byte-identical action logs.

## Files

- `main.ts` — the whole bot, single file, no dependencies.
- `LICENSE` — MIT.
- `.makefun/owner.json` — payout wallet claim file.

## Local grading

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Local results (dev window, `grade-local --driver process`)

| Version | Change vs previous | DEV net PnL | Coins | Round trips | Win rate | Max DD | 2x-fees PnL |
|---|---|---|---|---|---|---|---|
| v1 | design defaults | +2.152 SOL | 25 | 28 | 7.1% | 0.465 | +1.697 SOL |
| v2 | sell slippage 100→500 bps | +2.127 SOL | 25 | 28 | 7.1% | 0.467 | +1.673 SOL |
| v3 | pyramid only when price ≥ +25% vs entry | +5.761 SOL | 25 | 28 | 10.7% | 0.244 | +5.228 SOL |
| v4 | pyramid size 0.8→1.5 SOL (no-op: 1% reserve cap binds) | +5.761 SOL | 25 | 28 | 10.7% | 0.244 | +5.228 SOL |
| v5 | trailing stop 30%→40% | +5.996 SOL | 25 | 28 | 14.3% | 0.320 | +5.367 SOL |
| v6 | max hold 3600→7200 slots (no-op: never binds) | +5.996 SOL | 25 | 28 | 14.3% | 0.320 | +5.367 SOL |
| v7 | hot threshold total 15→10 SOL | +5.860 SOL | 42 | 46 | 13.0% | 0.384 | +3.903 SOL |
| v8 | trailing stop 40%→50% | **+9.171 SOL** | 25 | 28 | 14.3% | 0.254 | +8.414 SOL |
| v9 | trailing stop 50%→60% | +9.061 SOL | 25 | 28 | 14.3% | 0.255 | +8.307 SOL |
| v10 | hard stop 40%→60% (trailing back to 50%) | +9.160 SOL | 25 | 28 | 14.3% | 0.254 | +8.404 SOL |

**Final = v8 configuration.** Key lessons: pyramids into flat/falling coins
were the main bleed (v3 cut ex-top-coins PnL from −6.64 to −1.97 SOL);
letting winners run with a loose 50% trailing stop is where the gains come
from (v5→v8). The dev window is one small sample and PnL concentrates in
3 coins — the final window will differ, so treat the dev score as a
directional signal, not a forecast.

Final parameters: hot = ≥2 big buys (≥5 SOL each) totalling ≥15 SOL;
probe 0.02 SOL; pyramid +25% filter, ≤1.5 SOL per add, ≤5 SOL per coin;
trailing stop 50% from peak; hard stop −40% from entry; ladder-dead 400
slots; max hold 3600 slots; buy slippage 100 bps, sell slippage 500 bps.
