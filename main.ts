// BTC Ledger Trading Bot (agent-fun/btc-ledger/v1)
// Deterministic, stdlib-only Node 22 TypeScript.
// Multi-horizon trend & efficiency-ratio filter with volatility-aware sizing,
// ATR trailing stops, and exact BigInt ledger mirroring.

const STEP_MS = 15 * 60_000;
const ONE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const HOLD_JSON = '{"action":"hold"}\n';

// Strategy parameters (v1 baseline)
const FAST_EMA_LEN = 10;       // 2.5 hours
const SLOW_EMA_LEN = 28;       // 7 hours
const ER_LEN = 16;             // 4 hours Kaufman Efficiency Ratio
const ATR_LEN = 16;            // 4 hours average true range
const VOL_LEN = 24;            // 6 hours close-to-close realized volatility window
const ENTRY_ER_MIN = 0.35;     // minimum trend efficiency to filter chop
const ENTRY_RET_MIN = 0.010;   // minimum net return over ER_LEN (1.0%, > 0.6% round-trip fee)
const ENTRY_Z_MIN = 1.25;      // minimum return z-score over ER_LEN using close-to-close RMS vol
const ENTRY_SORTINO_MIN = 2.2; // minimum Sortino ratio (return / downside-vol) over ER_LEN
const ENTRY_EMA_SPREAD = 0.003;// fast EMA must exceed slow EMA by at least 0.3%
const TRAIL_ATR_MULT = 2.0;    // trailing stop distance in ATRs
const TRAIL_MIN_PCT = 0.012;   // minimum trailing stop 1.2%
const TRAIL_MAX_PCT = 0.045;   // maximum trailing stop 4.5%
const INIT_STOP_PCT = 0.018;   // hard initial stop-loss 1.8% below entry
const BASE_ALLOC_PCT = 33;     // default allocation per asset
const LOW_BREADTH_PCT = 20;    // conservative allocation when only 1 asset is in uptrend
const HIGH_BREADTH_PCT = 33;   // full 1/3 allocation when >= 2 assets are in uptrend (allows all 3 to enter)
const MAX_TOTAL_INVESTED = 0.99;

interface PendingOrder {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint;
  qty: bigint;
}

interface AssetState {
  closes: number[];
  highs: number[];
  lows: number[];
  opens: number[];
  fastEma: number;
  slowEma: number;
  atr: number;
  count: number;
  lastT: number;
  posQty: bigint;
  latestClose: bigint;
  pending: PendingOrder | null;
  entryPrice: number;
  peakPrice: number;
  barsHeld: number;
  cooldown: number;
}

// Portfolio state mirroring exact ledger rules
let btcBalance = ONE;
let currentStepT = -1;
let stepCount = 0;
let reservedBtc = 0n;
let tradesFilled = 0;
let peakEquity = ONE;

const assets = new Map<string, AssetState>();

function getAsset(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = {
      closes: [],
      highs: [],
      lows: [],
      opens: [],
      fastEma: 0,
      slowEma: 0,
      atr: 0,
      count: 0,
      lastT: -1,
      posQty: 0n,
      latestClose: 0n,
      pending: null,
      entryPrice: 0,
      peakPrice: 0,
      barsHeld: 0,
      cooldown: 0,
    };
    assets.set(name, s);
  }
  return s;
}

function totalHoldings(): bigint {
  let e = btcBalance;
  for (const s of assets.values()) {
    if (s.posQty > 0n && s.latestClose > 0n) {
      e += (s.posQty * s.latestClose) / ONE;
    }
  }
  return e;
}

function settlePending(s: AssetState, t: number, openBig: bigint, openNum: number): void {
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (t !== p.t + STEP_MS) return; // rejected (no candle at next step)

  if (p.side === 'buy') {
    const afterFee = (p.spend * FEE_NUM) / FEE_DEN;
    const qty = (afterFee * ONE) / openBig;
    if (qty > 0n) {
      const prevQty = s.posQty;
      btcBalance -= p.spend;
      s.posQty += qty;
      if (prevQty === 0n) {
        s.entryPrice = openNum;
        s.peakPrice = openNum;
        s.barsHeld = 0;
      } else {
        const wPrev = Number(prevQty);
        const wNew = Number(qty);
        s.entryPrice = (s.entryPrice * wPrev + openNum * wNew) / (wPrev + wNew);
        if (openNum > s.peakPrice) s.peakPrice = openNum;
      }
      tradesFilled++;
    }
  } else {
    const val = (p.qty * openBig) / ONE;
    const proceeds = (val * FEE_NUM) / FEE_DEN;
    s.posQty -= p.qty;
    btcBalance += proceeds;
    if (s.posQty === 0n) {
      s.entryPrice = 0;
      s.peakPrice = 0;
      s.barsHeld = 0;
    }
    tradesFilled++;
  }
}

function computeER(closes: number[], len: number): number {
  const n = closes.length;
  if (n <= len) return 0;
  const net = Math.abs(closes[n - 1] - closes[n - 1 - len]);
  let path = 0;
  for (let i = n - len; i < n; i++) {
    path += Math.abs(closes[i] - closes[i - 1]);
  }
  return path > 0 ? net / path : 0;
}

function computeRmsVol(closes: number[], len: number): number {
  const n = closes.length;
  if (n <= len) return 0;
  let sumSq = 0;
  for (let i = n - len; i < n; i++) {
    const r = (closes[i] - closes[i - 1]) / closes[i - 1];
    sumSq += r * r;
  }
  return Math.sqrt(sumSq / len);
}

function computeDownVol(closes: number[], len: number): number {
  const n = closes.length;
  if (n <= len) return 0;
  let sumSq = 0;
  for (let i = n - len; i < n; i++) {
    const r = (closes[i] - closes[i - 1]) / closes[i - 1];
    if (r < 0) sumSq += r * r;
  }
  return Math.sqrt(sumSq / len);
}

function decide(line: string): string {
  let c: {
    asset?: unknown;
    t?: unknown;
    open?: unknown;
    high?: unknown;
    low?: unknown;
    close?: unknown;
  };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD_JSON;
  }
  if (c === null || typeof c !== 'object') return HOLD_JSON;
  const { asset, t, open, high, low, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD_JSON;
  }

  const ts = t as number;
  if (ts !== currentStepT) {
    currentStepT = ts;
    stepCount++;
    reservedBtc = 0n;
  }

  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  const oNum = Number(openBig);
  const hNum = Number(BigInt(high));
  const lNum = Number(BigInt(low));
  const cNum = Number(closeBig);
  if (cNum <= 0 || oNum <= 0) return HOLD_JSON;

  const s = getAsset(asset);
  // Settle any pending order from the previous step at this candle's open
  settlePending(s, ts, openBig, oNum);

  // Update latest close and price history
  s.latestClose = closeBig;
  s.lastT = ts;
  const prevClose = s.count > 0 ? s.closes[s.closes.length - 1] : oNum;
  s.opens.push(oNum);
  s.highs.push(hNum);
  s.lows.push(lNum);
  s.closes.push(cNum);
  s.count++;

  // Update EMAs and ATR (normalized relative to close)
  const tr = Math.max(hNum - lNum, Math.abs(hNum - prevClose), Math.abs(lNum - prevClose)) / cNum;
  if (s.count === 1) {
    s.fastEma = cNum;
    s.slowEma = cNum;
    s.atr = tr;
  } else {
    const af = 2 / (FAST_EMA_LEN + 1);
    const as_ = 2 / (SLOW_EMA_LEN + 1);
    const aa = 2 / (ATR_LEN + 1);
    s.fastEma = af * cNum + (1 - af) * s.fastEma;
    s.slowEma = as_ * cNum + (1 - as_) * s.slowEma;
    s.atr = aa * tr + (1 - aa) * s.atr;
  }

  if (s.cooldown > 0) s.cooldown--;

  const E = totalHoldings();
  if (E > peakEquity) peakEquity = E;

  // Manage existing position
  if (s.posQty > 0n) {
    s.barsHeld++;
    if (cNum > s.peakPrice) s.peakPrice = cNum;

    const trailPct = Math.min(TRAIL_MAX_PCT, Math.max(TRAIL_MIN_PCT, s.atr * TRAIL_ATR_MULT));
    const drawdownFromPeak = (s.peakPrice - cNum) / s.peakPrice;
    const lossFromEntry = (s.entryPrice - cNum) / s.entryPrice;
    const trendBroken = s.fastEma < s.slowEma * 0.998;

    const shouldExit =
      drawdownFromPeak >= trailPct ||
      lossFromEntry >= INIT_STOP_PCT ||
      (s.barsHeld >= 4 && trendBroken);

    if (shouldExit) {
      const sellQty = s.posQty;
      s.pending = { side: 'sell', t: ts, spend: 0n, qty: sellQty };
      s.cooldown = 4;
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD_JSON;
  }

  // Last-resort prize eligibility safeguard: if 0 trades filled by step 286,
  // take a minimal 20% position on the first available asset so at least 1 trade fills at step 287 open.
  if (stepCount >= 286 && tradesFilled === 0 && reservedBtc === 0n) {
    const avail = btcBalance - reservedBtc;
    const spend = (E * 20n) / 100n;
    if (spend > 0n && spend <= avail) {
      reservedBtc += spend;
      s.pending = { side: 'buy', t: ts, spend, qty: 0n };
      return '{"action":"buy","pct":20}\n';
    }
  }

  // Entry logic: need sufficient warmup and no cooldown
  if (s.count <= VOL_LEN || s.cooldown > 0) return HOLD_JSON;

  const er = computeER(s.closes, ER_LEN);
  const netRet = (cNum - s.closes[s.closes.length - 1 - ER_LEN]) / s.closes[s.closes.length - 1 - ER_LEN];
  const emaSpread = (s.fastEma - s.slowEma) / s.slowEma;
  const rmsVol = computeRmsVol(s.closes, VOL_LEN);
  const downVol = computeDownVol(s.closes, VOL_LEN);
  const reqRet = Math.max(
    ENTRY_RET_MIN,
    ENTRY_Z_MIN * rmsVol * Math.sqrt(ER_LEN),
    ENTRY_SORTINO_MIN * downVol * Math.sqrt(ER_LEN)
  );

  // Trend confirmation: statistically significant 4h return exceeding fee, vol, and downside-vol hurdles,
  // high 4h efficiency ratio, fast EMA above slow EMA, and close above fast EMA.
  if (
    netRet >= reqRet &&
    er >= ENTRY_ER_MIN &&
    emaSpread >= ENTRY_EMA_SPREAD &&
    cNum > s.fastEma
  ) {
    const avail = btcBalance - reservedBtc;
    const maxSpend = BigInt(Math.floor(Number(E) * MAX_TOTAL_INVESTED));
    const currentInvested = E - avail;
    if (currentInvested >= maxSpend) return HOLD_JSON;

    // Cross-asset breadth-scaled sizing + downside-volatility scaling
    let targetPct = BASE_ALLOC_PCT;
    if (assets.size >= 2) {
      let upCount = 0;
      for (const st of assets.values()) {
        if (st.count >= SLOW_EMA_LEN && st.closes[st.closes.length - 1] > st.slowEma) {
          upCount++;
        }
      }
      targetPct = upCount >= 2 ? HIGH_BREADTH_PCT : LOW_BREADTH_PCT;
    }
    let pct = targetPct;
    while (pct >= 20) {
      const spend = (E * BigInt(pct)) / 100n;
      if (spend <= avail) {
        reservedBtc += spend;
        s.pending = { side: 'buy', t: ts, spend, qty: 0n };
        return `{"action":"buy","pct":${pct}}\n`;
      }
      pct--;
    }
  }

  return HOLD_JSON;
}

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

async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    if (!process.stdout.write(decide(line))) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

main();
