# BTC Ledger — strategy: "quiet trend"

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on
15-minute candles. The score is final BTC × (1 − worst drawdown), so a 10% drawdown costs
10% of the score: preserving capital matters as much as gaining. The bot therefore trades
rarely, only on strong moves, and cuts losers fast.

## Entry (per asset, judged on its own closes)

Buy 20% of total holdings — the minimum the rules allow — when BOTH hold:

1. the close is above its 7-candle simple moving average (the short trend is up), and
2. the close is more than 3% above the close 7 candles ago (a real 105-minute move).

A 3% move over 7 candles is far above 15-minute noise (~0.5% per candle), so most signals
are real moves rather than chop. The 20% size caps what any single bad trade can cost.
At most one position per asset; no position is ever added to.

## Exit (per asset, 100% of the position)

Sell everything when EITHER holds:

1. the close falls 3% below the highest close since entry (trailing stop), or
2. the close falls back under its 7-candle moving average (the trend broke).

Otherwise hold. There is no time-based exit and no profit target: a real trend is left
to run until the stop or the average ends it.

## What it does not do

- It never shorts (the rules only allow long), never uses leverage, and never trades on
  high/low or volume (volume is always 0; high/low are information only).
- It never chases a single up candle: the house momentum baseline buys every up candle
  and sells every down one — 440 trades on the practice window, final 0.788 BTC, 21.2%
  worst drawdown, score 0.621. Each trade costs 0.3%, and 15-minute returns have ~zero
  autocorrelation, so churning is a guaranteed loss. This bot makes ~10–12 trades in
  288 steps.
- It never reads the clock, the environment, or any file: every decision is a pure
  function of the candle lines seen so far, so two runs give byte-identical answers.

## Ledger

The bot tracks its own BTC balance, positions and pending orders exactly as the replay
does. A buy decided on a line fills at that asset's next candle open (spend fixed at the
decision, quantity after the 0.3% fee); a sell fills the same way (quantity fixed at the
decision). A buy is only placed when its spend fits the free BTC balance (balance less
pending buy spends), so no order is rejected for insufficient funds.

## Measured (practice window, 2026-12-01 to 2026-12-04, 288 steps, kit's grade-local)

- This bot: score 0.9976, final BTC 1.0017, worst drawdown 0.41%, 8 trades
  (0 ETH, 4 SOL, 4 RAY), 0 rejected orders, deterministic (two runs reproduce).
  On time-reversed and sign-flipped copies of the window it scores 0.9900 and 0.9970.
- House momentum baseline on the same window: score 0.621, final 0.788 BTC, worst
  drawdown 21.2%, 440 trades.
- Holding (never trading) keeps exactly 1.000 BTC with no drawdown, but takes no prize:
  an entry needs at least one filled trade. This bot trades, so it is eligible, and its
  drawdown stays near 0.4% — the score it loses to drawdown is small. It gains only a
  little on the practice window because the entry bar is deliberately strict; the prize
  goes to the highest score among entries that traded, and most entries churn like the
  momentum baseline and lose far more.
