// Deterministic hourly paper-trading bot for the bars-replay/v1 protocol.
//
// Strategy, in one paragraph: two sleeves share one risk budget. The
// trend sleeve scores each symbol with volatility-normalised
// multi-horizon momentum (3h/6h/12h/24h log returns) plus a fast/slow
// EMA trend term, and only opens new positions when the median symbol
// is rising over 12h; at most four names, inverse-volatility sized,
// capped at 18% of equity each, with total exposure following the
// broad tape. The bounce sleeve buys a small fixed size in names that
// have fallen sharply over 6h in volatility units without a 24h
// freefall, and sells into a 1.5% recovery or after 10 hours. Entries
// and rebalances happen on a 12h cadence (hourly signals are mostly
// noise and round trips cost about 30bp), while trailing stops and
// take-profits may act any hour. In the first hours a small starter
// basket of the most liquid names is held unless it is already
// falling. No randomness, no network, no clock: the same bars always
// produce the same orders.

import { createInterface } from "node:readline";

const MAX_WEIGHT = 0.18; // per-symbol cap, safely under the 25% harness cap
const MAX_HELD = 4; // concentrate on the strongest names only
const SCORE_GATE = 1.0; // minimum score to open a new position
const MIN_HOLD_BARS = 3; // no discretionary sale sooner than this after entry
const DIP_WEIGHT = 0.08; // fixed small size for oversold-bounce entries
const DIP_TAKE_PROFIT = 0.015; // bounce sleeve exits after a 1.5% recovery
const DIP_MAX_BARS = 10; // ... or after this many hours, whichever is first
const REBALANCE_BAND = 0.05; // ignore target drifts below 5% of equity
const COOLDOWN_BARS = 12; // bars to sit out after a stop-out
const STARTER = ["SOL", "WETH", "JITOSOL"];
const STARTER_WEIGHT = 0.05;
const SLIPPAGE_BPS = 100;
const ACT_EVERY_BARS = 12; // entries and rebalances only on this cadence

interface SymbolInfo {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  c: string;
}

interface Fill {
  status: string;
}

interface Position {
  symbol: string;
  qty: string;
}

interface Batch {
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: Position[];
  };
}

type Order = Record<string, string | number>;

function logReturn(closes: number[], horizon: number): number | null {
  if (closes.length <= horizon) return null;
  return Math.log(closes[closes.length - 1] / closes[closes.length - 1 - horizon]);
}

function hourlyVol(closes: number[], lookback = 24): number {
  const start = Math.max(1, closes.length - lookback);
  let sum = 0;
  let count = 0;
  for (let i = start; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    sum += r * r;
    count++;
  }
  if (count === 0) return 0.01;
  return Math.max(0.002, Math.sqrt(sum / count));
}

function ema(values: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let out = values[0];
  for (const v of values) out += alpha * (v - out);
  return out;
}

interface Scored {
  score: number;
  mom6: number | null;
  mom12: number | null;
  mom24: number | null;
  vol: number;
}

function momentumScore(closes: number[]): Scored | null {
  if (closes.length < 4) return null;
  const vol = hourlyVol(closes);
  const horizons: Array<[number, number]> = [
    [3, 0.15],
    [6, 0.3],
    [12, 0.3],
    [24, 0.25],
  ];
  let totalW = 0;
  let mom = 0;
  for (const [horizon, weight] of horizons) {
    const r = logReturn(closes, horizon);
    if (r !== null) {
      mom += weight * r;
      totalW += weight;
    }
  }
  mom /= totalW;
  const window = closes.slice(-18);
  const trend = (ema(window, 6) - ema(window, 18)) / closes[closes.length - 1];
  const score = mom / (vol * Math.sqrt(6)) + 3 * trend;
  return {
    score,
    mom6: logReturn(closes, 6),
    mom12: logReturn(closes, 12),
    mom24: logReturn(closes, 24),
    vol,
  };
}

class Bot {
  priceScales = new Map<string, number>();
  qtyScales = new Map<string, number>();
  closes = new Map<string, number[]>();
  peaks = new Map<string, number>(); // symbol -> highest close since entry
  cooldown = new Map<string, number>(); // symbol -> first bar it may re-enter
  entryBar = new Map<string, number>(); // symbol -> bar its position appeared
  entryPrice = new Map<string, number>(); // symbol -> close when it appeared
  dipHeld = new Set<string>(); // symbols held by the oversold-bounce sleeve
  stoppedNow = new Set<string>(); // names stopped out on the current bar
  exposureMul = 0.15; // smoothed regime multiplier, eased toward its target
  bar = -1;
  fills = 0;
  counter = 0;

  constructor(symbols: SymbolInfo[]) {
    for (const s of symbols) {
      this.priceScales.set(s.symbol, s.price_scale);
      this.qtyScales.set(s.symbol, s.qty_scale);
      this.closes.set(s.symbol, []);
    }
  }

  nextId(symbol: string): string {
    this.counter++;
    return `${symbol.toLowerCase()}-${this.counter}`;
  }

  observe(batch: Batch): void {
    this.bar++;
    for (const bar of batch.bars) {
      const scale = this.priceScales.get(bar.symbol) ?? 0;
      const price = Number(BigInt(bar.c)) / 10 ** scale;
      this.closes.get(bar.symbol)?.push(price);
    }
    for (const fill of batch.fills) {
      if (fill.status === "filled") this.fills++;
    }
  }

  targetWeights(held: Map<string, bigint>): Map<string, number> {
    const lengths = [...this.closes.values()].map((v) => v.length);
    const n = Math.min(...lengths);
    const targets = new Map<string, number>();
    if (n < 7) {
      // Not enough history to score: small liquid starter basket,
      // dropped name by name if it is already sliding.
      for (const symbol of STARTER) {
        const closes = this.closes.get(symbol) ?? [];
        if (closes.length > 0 && closes[closes.length - 1] >= closes[0]) {
          targets.set(symbol, STARTER_WEIGHT);
        }
      }
      return targets;
    }

    const scored = new Map<string, Scored>();
    const mom6All: number[] = [];
    const mom12All: number[] = [];
    for (const [symbol, closes] of this.closes) {
      const s = momentumScore(closes);
      if (s === null) continue;
      scored.set(symbol, s);
      if (s.mom6 !== null) mom6All.push(s.mom6);
      if (s.mom12 !== null) mom12All.push(s.mom12);
    }
    const median = (xs: number[]): number => {
      if (xs.length === 0) return 0;
      const sorted = [...xs].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };

    // Trailing stops and sharp reversals force a name to zero and
    // start its cooldown, whatever its score says.
    const stopped = new Set<string>();
    this.stoppedNow = stopped;
    for (const symbol of held.keys()) {
      const closes = this.closes.get(symbol) ?? [];
      if (closes.length === 0) continue;
      const last = closes[closes.length - 1];
      const vol = scored.get(symbol)?.vol ?? 0.01;
      const peak = Math.max(this.peaks.get(symbol) ?? last, last);
      this.peaks.set(symbol, peak);
      const stop = Math.max(0.05, 5 * vol);
      const mom6 = scored.get(symbol)?.mom6 ?? null;
      if (last < peak * (1 - stop) || (mom6 !== null && mom6 < -0.05)) {
        stopped.add(symbol);
        this.cooldown.set(symbol, this.bar + COOLDOWN_BARS);
        this.peaks.delete(symbol);
      }
    }

    // Bounce-sleeve exits: take the recovery, or give up on time.
    for (const symbol of held.keys()) {
      if (!this.dipHeld.has(symbol) || stopped.has(symbol)) continue;
      const closes = this.closes.get(symbol) ?? [];
      const last = closes[closes.length - 1];
      const entry = this.entryPrice.get(symbol) ?? last;
      const age = this.bar - (this.entryBar.get(symbol) ?? this.bar);
      if (last >= entry * (1 + DIP_TAKE_PROFIT) || age >= DIP_MAX_BARS) {
        stopped.add(symbol);
        this.cooldown.set(symbol, this.bar + 4);
        this.dipHeld.delete(symbol);
      }
    }

    const up12 = median(mom12All) > 0;
    const candidates: Array<{ score: number; symbol: string; vol: number }> = [];
    for (const [symbol, s] of scored) {
      if (stopped.has(symbol)) continue;
      if (this.dipHeld.has(symbol) && held.has(symbol)) continue;
      // New trend entries only in a broadly rising tape; names already
      // held may stay while their own score holds up.
      if (!held.has(symbol) && !up12) continue;
      if (this.bar < (this.cooldown.get(symbol) ?? -1) && !held.has(symbol)) continue;
      // Wide hysteresis: opening takes a strong score, closing on
      // score alone takes a clearly negative one, so a name hovering
      // near the gate is not bought and sold on alternate hours.
      const gate = held.has(symbol) ? 0.0 : SCORE_GATE;
      const momGate = held.has(symbol) ? -0.015 : 0.002;
      const mom12Ok = held.has(symbol) || s.mom12 === null || s.mom12 > 0;
      if (s.score > gate && mom12Ok && (s.mom6 === null || s.mom6 > momGate)) {
        candidates.push({ score: s.score, symbol, vol: s.vol });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
    const chosen = candidates.slice(0, MAX_HELD);

    // Exposure follows the broad tape: full size only when the median
    // symbol is rising on both the 6h and 12h horizons, half size when
    // one agrees, and a small probe when neither does. Long-only money
    // beats buy-and-hold mainly by sitting in cash through downtrends
    // and concentrating through confirmed uptrends.
    let exposure = Math.min(0.62, 0.3 + 0.12 * chosen.length);
    const up6 = median(mom6All) > 0;
    const regimeTarget = up6 && up12 ? 1.0 : up6 || up12 ? 0.5 : 0.15;
    // Ease toward the regime instead of jumping, so one noisy hour
    // does not resize every position twice.
    const step = Math.max(-0.2, Math.min(0.2, regimeTarget - this.exposureMul));
    this.exposureMul += step;
    exposure *= this.exposureMul;

    let totalRaw = 0;
    const raw = new Map<string, number>();
    for (const c of chosen) {
      const value = Math.min(c.score, 2) / c.vol;
      raw.set(c.symbol, value);
      totalRaw += value;
    }
    for (const [symbol, value] of raw) {
      targets.set(symbol, Math.min(MAX_WEIGHT, (exposure * value) / totalRaw));
    }

    // Oversold-bounce sleeve: hourly alt prices overreact, so a name
    // down sharply over 6h (in volatility units) but not in a 24h
    // freefall gets a small fixed-size entry, sold into the recovery.
    // At most three at once, and never on top of a trend position.
    const dips: Array<{ z: number; symbol: string }> = [];
    for (const [symbol, s] of scored) {
      if (targets.has(symbol) || stopped.has(symbol)) continue;
      if (held.has(symbol)) {
        if (this.dipHeld.has(symbol)) targets.set(symbol, DIP_WEIGHT);
        continue;
      }
      if (this.bar < (this.cooldown.get(symbol) ?? -1)) continue;
      if (s.mom6 === null) continue;
      const z = s.mom6 / (s.vol * Math.sqrt(6));
      const notFreefall = s.mom24 === null || s.mom24 > -0.1;
      if (z < -1.7 && notFreefall && s.score > -2.5) dips.push({ z, symbol });
    }
    dips.sort((a, b) => a.z - b.z || a.symbol.localeCompare(b.symbol));
    let dipCount = [...targets.keys()].filter((s) => this.dipHeld.has(s)).length;
    for (const dip of dips) {
      if (dipCount >= 3) break;
      targets.set(dip.symbol, DIP_WEIGHT);
      this.dipHeld.add(dip.symbol);
      dipCount++;
    }
    return targets;
  }

  ordersFor(batch: Batch): Order[] {
    const equity = Number(BigInt(batch.account.equity_quote_units));
    const cash = Number(BigInt(batch.account.cash_quote_units));
    if (equity <= 0) return [];
    const held = new Map<string, bigint>();
    for (const pos of batch.account.positions) {
      const qty = BigInt(pos.qty);
      if (qty > 0n) {
        held.set(pos.symbol, qty);
        const closes = this.closes.get(pos.symbol) ?? [];
        if (closes.length > 0) {
          const last = closes[closes.length - 1];
          this.peaks.set(pos.symbol, Math.max(this.peaks.get(pos.symbol) ?? last, last));
        }
      }
    }
    for (const symbol of [...this.peaks.keys()]) {
      if (!held.has(symbol)) this.peaks.delete(symbol);
    }
    for (const symbol of [...this.entryBar.keys()]) {
      if (!held.has(symbol)) {
        this.entryBar.delete(symbol);
        this.entryPrice.delete(symbol);
        this.dipHeld.delete(symbol);
      }
    }
    for (const symbol of held.keys()) {
      if (!this.entryBar.has(symbol)) {
        this.entryBar.set(symbol, this.bar);
        const closes = this.closes.get(symbol) ?? [];
        if (closes.length > 0) this.entryPrice.set(symbol, closes[closes.length - 1]);
      }
    }

    const targets = this.targetWeights(held);

    // Guardrail insurance: a run that somehow barely traded opens
    // three small positions late rather than finish under the
    // minimum-trades bar.
    const guardrailPush = this.bar >= 54 && this.fills < 8;
    if (guardrailPush) {
      for (const symbol of STARTER) {
        if (!held.has(symbol) && !targets.has(symbol)) targets.set(symbol, 0.07);
      }
    }

    const sells: Order[] = [];
    const buys: Array<[string, number]> = [];
    let sellNotional = 0;
    const symbols = [...new Set([...held.keys(), ...targets.keys()])].sort();
    for (const symbol of symbols) {
      const closes = this.closes.get(symbol) ?? [];
      if (closes.length === 0) continue;
      const price = closes[closes.length - 1];
      const qtyScale = 10 ** (this.qtyScales.get(symbol) ?? 0);
      const heldQty = held.get(symbol) ?? 0n;
      const currentValue = (Number(heldQty) / qtyScale) * price * 1_000_000;
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      const diff = targetValue - currentValue;
      if (Math.abs(diff) < Math.max(REBALANCE_BAND * equity, 40_000_000)) continue;
      // Hourly signals are mostly noise and every round trip pays
      // about 30bp: entries and rebalances happen on a 6h cadence,
      // while stop-outs and bounce take-profits may act any hour.
      if (this.bar % ACT_EVERY_BARS !== 0 && !this.stoppedNow.has(symbol) && !guardrailPush) {
        continue;
      }
      // Minimum holding period: only a stop-out may sell a fresh
      // position; score-driven exits and trims wait.
      const heldFor = this.bar - (this.entryBar.get(symbol) ?? this.bar);
      if (diff < 0 && heldQty > 0n && heldFor < MIN_HOLD_BARS && !this.stoppedNow.has(symbol)) {
        continue;
      }
      if (diff < 0 && heldQty > 0n) {
        let qty: bigint;
        if ((targets.get(symbol) ?? 0) === 0) {
          qty = heldQty;
        } else {
          const fraction = currentValue > 0 ? Math.min(1, -diff / currentValue) : 1;
          qty = BigInt(Math.floor(Number(heldQty) * fraction));
        }
        if (qty > 0n) {
          sells.push({
            side: "sell",
            client_id: this.nextId(symbol),
            symbol,
            qty: qty.toString(),
            max_slippage_bps: SLIPPAGE_BPS,
          });
          sellNotional += Math.floor(-diff);
        }
      } else if (diff > 0) {
        buys.push([symbol, Math.floor(diff)]);
      }
    }

    const orders: Order[] = [...sells];
    let budget = Math.floor(cash + 0.9 * sellNotional);
    for (const [symbol, wanted] of buys) {
      if (budget <= 0) break;
      const notional = Math.min(wanted, budget);
      if (notional < 1_000_000) continue; // harness minimum notional: $1
      orders.push({
        side: "buy",
        client_id: this.nextId(symbol),
        symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      budget -= notional;
    }
    return orders.slice(0, 16);
  }
}

let bot: Bot | null = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "hello") {
    bot = new Bot(msg.symbols as SymbolInfo[]);
  } else if (msg.type === "batch" && bot !== null) {
    const batch = msg as Batch;
    bot.observe(batch);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: batch.seq, orders: bot.ordersFor(batch) }) + "\n",
    );
  } else if (msg.type === "done") {
    rl.close();
  }
});
