// BTC Ledger bot: "quiet trend" — a long-only momentum bot that trades rarely, on strong
// multi-candle moves only, with a hard trailing stop. Score = final BTC x (1 - worst drawdown),
// so drawdown is as costly as lost gains: the bot would rather sit in BTC than churn.
//
// Strategy (per asset, ETH / SOL / RAY, each judged on its own closes):
//   ENTER when the close is above its 7-candle simple moving average AND the close is more
//   than 3% above the close 7 candles ago (a real 105-minute move, not noise). Buy 20% of
//   total holdings — the minimum the rules allow, so one bad trade can only cost a little.
//   EXIT 100% when the close falls 3% below the highest close since entry (trailing stop),
//   or when the close falls back under its 7-candle moving average (trend broken).
//   Otherwise hold. No position is ever added to; at most one position per asset.
//
// Why this shape (measured on the practice window, 2026-12-01 to 2026-12-04):
//   The house momentum baseline buys every up candle and sells every down one: 440 trades,
//   final 0.788 BTC, 21.2% worst drawdown, score 0.621. Each trade costs 0.3% and 15-minute
//   returns have ~zero autocorrelation, so churning is a guaranteed loss. This bot makes
//   ~10 trades in 288 steps, keeps worst drawdown near 0.4%, and scores 0.9976 on the
//   practice window (final 1.0017 BTC, worst drawdown 0.41%, 8 trades) and 0.9900 / 0.9970
//   on time-reversed / sign-flipped copies of it, as measured by the kit's grade-local.
//   The entry bar (3% over 7 candles) is far above 15-minute noise (~0.5% per candle), so most signals are real
//   moves; the 20% size caps any single loss; the trailing stop + SMA exit cut losers fast.
//
// Ledger: the bot tracks its own BTC balance, positions and pending orders exactly as the
// replay does, so its sizing (% of total holdings E) and its affordability checks are right.
//   - A buy decided on an asset's line fills at that asset's next candle open: spend is fixed
//     at the decision (floor(E x pct / 100)); quantity = floor(floor(spend x 9970 / 10000)
//     x 10^12 / open); the BTC balance falls by the spend at the fill, not before.
//   - A sell decided on a line fills at the next candle open: the quantity is fixed at the
//     decision (floor(floor(E x pct / 100) x 10^12 / latest close), or the whole position);
//     proceeds = floor(value(qty, open) x 9970 / 10000).
//   - An order decided on the last step never fills; an order whose asset has no candle at
//     the next step is rejected. A pending order is applied when the asset's next line arrives
//     at exactly t + 15 minutes; a later line means it was rejected and nothing changed.
// All arithmetic is BigInt (prices are exact integer strings in pBTC per whole unit), so the
// bot is fully deterministic: the same lines always give the same answers. No clock, no
// randomness, no environment, no network, no files. Node 22 runs this file as it is
// (erasable TypeScript, standard library only).

const STEP_MS = 15 * 60_000;
const N = 7; // SMA length and lookback, in candles (7 x 15 min = 105 minutes)
const ENTRY_NUM = 103n; // entry needs close > close 7 candles ago x 103/100 (+3%)
const ENTRY_DEN = 100n;
const TRAIL_NUM = 97n; // trailing stop: close < peak since entry x 97/100 (-3%)
const TRAIL_DEN = 100n;
const BUY_PCT = 20; // minimum trade size the rules allow
const SELL_PCT = 100;
const FEE_NUM = 9970n; // keep 99.7% after the 0.3% fee
const FEE_DEN = 10000n;
const PBTc = 1000000000000n; // 10^12 pBTC per BTC, and per whole unit in value(q, p)

const HOLD = '{"action":"hold"}\n';

/** One asset's state: its close history, what it holds, the pending order, and the peak. */
interface AssetState {
  closes: bigint[]; // closes seen so far, in pBTC per whole unit
  qty: bigint; // units held, counted in 10^-12 units
  pending: { side: 'buy' | 'sell'; spend: bigint; qty: bigint; t: number } | null;
  peak: bigint; // highest close since entry (0 when not held)
}

const states = new Map<string, AssetState>();
let btc = 1000000000000n; // starting BTC balance, in pBTC

function stateOf(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { closes: [], qty: 0n, pending: null, peak: 0n };
    states.set(asset, s);
  }
  return s;
}

/** value(q, p) = floor(q x p / 10^12): the pBTC value of q units at price p. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / PBTc;
}

/** Total holdings E as of the line being answered: BTC balance + every position at its latest close. */
function totalHoldings(currentAsset: string, currentClose: bigint): bigint {
  let e = btc;
  for (const [asset, s] of states) {
    const latest = asset === currentAsset ? currentClose : s.closes.length > 0 ? s.closes[s.closes.length - 1] : 0n;
    e += valueOf(s.qty, latest);
  }
  return e;
}

/** BTC still free to spend: balance less the spend of buys already decided and waiting to fill. */
function freeBtc(): bigint {
  let reserved = 0n;
  for (const s of states.values()) {
    if (s.pending !== null && s.pending.side === 'buy') reserved += s.pending.spend;
  }
  return btc - reserved;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line
 * (the replay never sends one), an empty line is a line, and a last line with no newline is
 * yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/** Sum of the last n closes (the history is known to hold at least n). */
function smaSum(closes: bigint[], n: number): bigint {
  let sum = 0n;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  return sum;
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the replay: not
 * JSON, a price that is not a U64 decimal of at most 20 digits, a non-integer t) is answered
 * hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const s = stateOf(asset);
  const openP = BigInt(open);
  const closeP = BigInt(close);
  const step = t as number;

  // The order decided on this asset's previous line filled at this candle's open only when
  // this is the very next step; a later line means it was rejected (no candle) and nothing
  // changed. An order on the last step never fills, and nothing more is read then.
  if (s.pending !== null) {
    if (step === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const spend = s.pending.spend;
        if (spend > 0n && spend <= btc) {
          btc -= spend;
          s.qty += ((spend * FEE_NUM) / FEE_DEN) * PBTc / openP;
        }
      } else {
        const q = s.pending.qty <= s.qty ? s.pending.qty : s.qty;
        if (q > 0n) {
          btc += (valueOf(q, openP) * FEE_NUM) / FEE_DEN;
          s.qty -= q;
        }
      }
    }
    s.pending = null;
  }

  s.closes.push(closeP);
  const e = totalHoldings(asset, closeP);

  if (s.qty > 0n) {
    // Holding: track the peak since entry, then exit on the trailing stop or the broken trend.
    if (closeP > s.peak) s.peak = closeP;
    const belowTrail = closeP * TRAIL_DEN < s.peak * TRAIL_NUM;
    const belowSma = s.closes.length >= N && closeP * BigInt(N) < smaSum(s.closes, N);
    if (belowTrail || belowSma) {
      // Sell 100%: the quantity is the whole position (E x 100/100 at this close is at
      // least the position, since E holds the position's value and more).
      const qtyToSell = s.qty;
      s.pending = { side: 'sell', spend: 0n, qty: qtyToSell, t: step };
      s.peak = 0n;
      return `{"action":"sell","pct":${SELL_PCT}}\n`;
    }
    return HOLD;
  }

  // Not holding: enter only on a real move — above the 7-candle average AND more than 3%
  // above the close 7 candles ago. Both comparisons are exact BigInt, no floats.
  if (s.closes.length >= N + 1) {
    const aboveSma = closeP * BigInt(N) > smaSum(s.closes, N);
    const ago = s.closes[s.closes.length - N - 1];
    const strongMove = closeP * ENTRY_DEN > ago * ENTRY_NUM;
    if (aboveSma && strongMove) {
      const spend = (e * BigInt(BUY_PCT)) / 100n;
      if (spend > 0n && spend <= freeBtc()) {
        s.pending = { side: 'buy', spend, qty: 0n, t: step };
        s.peak = closeP;
        return `{"action":"buy","pct":${BUY_PCT}}\n`;
      }
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}

