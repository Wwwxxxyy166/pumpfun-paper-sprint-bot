// Pump.fun 6h paper sprint bot (agent-fun/replay/v2, paper money only).
//
// Strategy in one paragraph: two sleeves. The main sleeve buys speed: a mint
// whose real SOL reserve first crosses 40 SOL within 450 slots of creation,
// with cumulative selling still a small share of buying and the creator not
// yet sold, is on a graduation path — and at that reserve the
// 1%-of-reserve order cap finally allows a meaningful ticket (up to
// 0.5 SOL of the 10 SOL paper capital). Slow climbers and heavily
// distributed coins are skipped, as are dips: on pump.fun a coin well below
// its peak is usually being exited, not discounted. The second sleeve
// exists only for the 20-distinct-mints guardrail: at most 22 tiny
// 0.015 SOL tickets on fresh launch-window coins with strong buy-dominated
// flow, never occupying the last position slots, so the quota is met with
// bounded cost even if few coins reach the main sleeve's bar. Every mint is
// traded at most once, at most 5 positions are open, and every position has
// a hard stop-loss, a wide take-profit, a trailing exit once it has run,
// and time-based exits for dead or stagnant coins. (Earlier versions bought
// early/mid-stage momentum and lost about 2.1 SOL on the dev window by
// buying tops hundreds of times; a loose-exit variant lost 3.1 SOL and a
// winner add-on variant also hurt, which is why entries are this selective
// and exits this strict.)
//
// Determinism: no clock, no environment, no Math.random. Every decision is a
// pure function of the hello message and the batches of orders/fills/events
// seen so far, keyed by slot.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main sleeve: proven late-stage momentum --------------------------------
const MAIN_MIN_REAL_SOL = 40; // demonstrated demand, still room to graduation
const MAIN_MAX_REAL_SOL = 72; // past this, completion/dump risk dominates
const MAIN_TICKET_SOL = 0.5;
const MAIN_MAX_AGE_SLOTS = 450; // must get there fast: speed is the signal
const MAIN_MAX_SELL_SHARE = 0.3; // cumulative sell SOL / buy SOL since launch
// Entry is the first crossing of MAIN_MIN_REAL_SOL itself, provided it
// happens within MAIN_MAX_AGE_SLOTS of creation and cumulative selling has
// stayed a small share of buying. A coin that reaches a large reserve
// quickly on clean, one-sided demand is on a graduation path; a coin that
// grinds there slowly, or with heavy distribution along the way, is not.
// Conditioning on a hot recent tape instead would select local climaxes.

// ---- early sleeve: capped quota tickets --------------------------------------
const EARLY_MAX_ORDERS = 22; // hard cap: this sleeve must never dominate PnL
const EARLY_TICKET_SOL = 0.015;
const EARLY_MIN_TICKET_SOL = 0.012; // still above the 0.01 SOL round-trip bar
const EARLY_MAX_AGE_SLOTS = 300; // launch window only (~2 minutes)
const EARLY_MIN_REAL_SOL = 1.5;
const EARLY_MAX_REAL_SOL = 14;
const EARLY_MIN_TRADES = 8;
const EARLY_MIN_MOMENTUM = 0.2;
const EARLY_MIN_DOMINANCE = 3;
const EARLY_MIN_FLOW_BUY_SOL = 0.8;
const EARLY_MAX_EXTENSION = 2.4; // price vs launch price: no chasing verticals
const EARLY_MIN_PEAK_RATIO = 0.94;

const MOMENTUM_LOOKBACK_SLOTS = 150; // ~60 seconds of tape
const ENTRY_SLIPPAGE_BPS = 800;

// ---- exit parameters ---------------------------------------------------------
const TAKE_PROFIT = 0.85; // proven coins can run to graduation; let them pay
const STOP_LOSS = -0.12; // -12% over cost (fees included), no hoping
const TRAIL_ARM = 0.3; // trailing exit arms after a +30% peak gain
const TRAIL_DROP = 0.85; // ...and fires on a 15% fall from the peak price
const MAX_HOLD_SLOTS = 1500; // ~10 minutes, then out regardless
const STAGNANT_SLOTS = 600; // held this long with <5% gain: recycle the slot
const DEAD_NO_TRADE_SLOTS = 250; // no trades at all for this long: dead coin
const EXIT_SLIPPAGE_BPS = 3000; // exits must fill; price protection is secondary

// ---- portfolio guards ---------------------------------------------------------
const MAX_ENTRIES_PER_BATCH = 3;
const DRAWDOWN_HALVE_SOL = 8.5; // equity below this: half-size main tickets
const DRAWDOWN_STOP_SOL = 7.0; // equity below this: no new main-sleeve risk
const MIN_DISTINCT_MINTS = 20;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
}

interface MintStats {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean; // creator has sold into the curve: distribution signal
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  lastTradeSlot: number;
  cumBuySol: number; // lifetime buy/sell volume since first seen
  cumSellSol: number;
  samples: { slot: number; price: number }[];
  flow: FlowTick[];
}

interface HoldingMeta {
  entrySlot: number;
  peakPrice: number;
}

const stats = new Map<string, MintStats>();
const holdings = new Map<string, HoldingMeta>();
const filledBuys = new Set<string>(); // mints we have ever bought: never rebuy
const attempts = new Map<string, { count: number; lastSlot: number }>();
let firstSlot = -1;
let batchesSeen = 0;
let earlyOrders = 0;
const crossedMain = new Set<string>(); // mints already past the main bar

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function statsFor(mint: string, slot: number, price: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: null,
      creator: null,
      creatorSold: false,
      firstPrice: price,
      peakPrice: price,
      lastPrice: price,
      trades: 0,
      lastTradeSlot: slot,
      cumBuySol: 0,
      cumSellSol: 0,
      samples: [],
      flow: [],
    };
    stats.set(mint, s);
  }
  return s;
}

/** Price roughly `lookback` slots ago, or the first price for a young coin. */
function referencePrice(s: MintStats, slot: number): number {
  const target = slot - MOMENTUM_LOOKBACK_SLOTS;
  let ref = s.firstPrice;
  for (const sample of s.samples) {
    if (sample.slot > target) break;
    ref = sample.price;
  }
  return ref;
}

/** Buy/sell SOL volume over the recent flow window. */
function recentFlow(s: MintStats, slot: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const tick of s.flow) {
    if (tick.slot < slot - MOMENTUM_LOOKBACK_SLOTS) continue;
    buy += tick.buySol;
    sell += tick.sellSol;
  }
  return { buy, sell };
}

await runBot({
  onHello(state) {
    // Nothing to precompute: capital and caps are read from hello per batch.
    void state;
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    batchesSeen += 1;
    const orders: OrderInput[] = [];

    // -- fold this batch's events into per-mint tape statistics -------------
    const tradedThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const s = statsFor(e.mint, e.slot, price);
        s.createdSlot = e.slot;
        s.creator = e.user; // the wallet that created the coin
        if (s.firstPrice === 0) s.firstPrice = price;
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const s = statsFor(e.mint, e.slot, price);
        if (s.firstPrice === 0) s.firstPrice = price;
        s.lastPrice = price;
        if (price > s.peakPrice) s.peakPrice = price;
        s.trades += 1;
        s.lastTradeSlot = e.slot;
        const volSol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) s.cumBuySol += volSol;
        else {
          s.cumSellSol += volSol;
          if (s.creator !== null && e.user === s.creator) s.creatorSold = true;
        }
        s.flow.push({
          slot: e.slot,
          buySol: e.is_buy ? volSol : 0,
          sellSol: e.is_buy ? 0 : volSol,
        });
        const lastSample = s.samples[s.samples.length - 1];
        if (lastSample === undefined || e.slot - lastSample.slot >= 5) {
          s.samples.push({ slot: e.slot, price });
        }
        tradedThisBatch.add(e.mint);
      }
    }
    // Prune old tape so memory stays bounded over a 6-hour window.
    for (const mint of tradedThisBatch) {
      const s = stats.get(mint);
      if (s === undefined) continue;
      while (s.flow.length > 0 && s.flow[0].slot < slot - MOMENTUM_LOOKBACK_SLOTS - 50) s.flow.shift();
      while (s.samples.length > 1 && s.samples[0].slot < slot - MOMENTUM_LOOKBACK_SLOTS - 100) {
        s.samples.shift();
      }
    }
    if (batchesSeen % 1000 === 0) {
      for (const [mint, s] of stats) {
        if (!state.positions.has(mint) && slot - s.lastTradeSlot > 3000) stats.delete(mint);
      }
    }

    // -- record fills: which mints are done, when positions opened ----------
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        filledBuys.add(fill.mint);
        if (!holdings.has(fill.mint)) {
          const s = stats.get(fill.mint);
          holdings.set(fill.mint, { entrySlot: slot, peakPrice: s?.lastPrice ?? 0 });
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        holdings.delete(fill.mint);
      }
    }

    const pendingSells = new Set<string>();
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      else pendingBuys.add(p.order.mint);
    }

    // -- exits first: protect capital before looking for new risk -----------
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingSells.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || holding.token_amount === 0n) continue;
      let meta = holdings.get(mint);
      if (meta === undefined) {
        meta = { entrySlot: slot, peakPrice: price };
        holdings.set(mint, meta);
      }
      if (price > meta.peakPrice) meta.peakPrice = price;
      const costPerToken = Number(holding.cost_lamports) / Number(holding.token_amount);
      const gain = costPerToken > 0 ? price / costPerToken - 1 : 0;
      const peakGain = costPerToken > 0 ? meta.peakPrice / costPerToken - 1 : 0;
      const age = slot - meta.entrySlot;
      const s = stats.get(mint);
      const quietFor = s === undefined ? age : slot - s.lastTradeSlot;

      const shouldExit =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (peakGain >= TRAIL_ARM && price <= meta.peakPrice * TRAIL_DROP) ||
        age >= MAX_HOLD_SLOTS ||
        (age >= STAGNANT_SLOTS && gain < 0.05) ||
        (age >= 120 && quietFor >= DEAD_NO_TRADE_SLOTS && gain < 0.1);
      if (shouldExit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: EXIT_SLIPPAGE_BPS,
        });
      }
    }

    // -- entries -------------------------------------------------------------
    const elapsed = slot - firstSlot;
    const distinctSoFar = filledBuys.size + pendingBuys.size;
    // Quota pressure: late in the window with the 20-mint bar still unmet,
    // the early sleeve may spend a few more tiny tickets with looser filters.
    const quotaMode = elapsed > 20000 && distinctSoFar < MIN_DISTINCT_MINTS;
    const earlyCap = quotaMode ? EARLY_MAX_ORDERS + 16 : EARLY_MAX_ORDERS;
    const earlyWanted = distinctSoFar < MIN_DISTINCT_MINTS + 6 || quotaMode;

    // Rough equity: cash plus positions marked at curve price (before the
    // sell-side fee, so slightly optimistic; the guard thresholds are loose).
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equitySol += (price * Number(holding.token_amount)) / SOL;
    }
    const mainRiskStopped = equitySol < DRAWDOWN_STOP_SOL;
    const mainTicketSol = equitySol < DRAWDOWN_HALVE_SOL ? MAIN_TICKET_SOL / 2 : MAIN_TICKET_SOL;

    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0) {
      interface Candidate {
        mint: string;
        sleeve: number; // 0 = main, 1 = early; main candidates go first
        score: number;
        sizeLamports: bigint;
      }
      const candidates: Candidate[] = [];
      for (const mint of tradedThisBatch) {
        if (filledBuys.has(mint) || pendingBuys.has(mint) || state.positions.has(mint)) continue;
        const attempt = attempts.get(mint);
        if (attempt !== undefined && (attempt.count >= 2 || slot - attempt.lastSlot < 30)) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (curve === undefined || s === undefined || curve.complete) continue;
        if (s.firstPrice <= 0 || s.lastPrice <= 0 || s.peakPrice <= 0) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const ref = referencePrice(s, slot);
        if (ref <= 0) continue;
        const momentum = s.lastPrice / ref - 1;
        const flow = recentFlow(s, slot);
        const dominance = flow.buy / Math.max(flow.sell, 0.05);
        const peakRatio = s.lastPrice / s.peakPrice;
        const capShare = (state.maxBuyLamports(mint) * 95n) / 100n;

        const sellShare = s.cumBuySol > 0 ? s.cumSellSol / s.cumBuySol : 1;
        const isMain =
          !mainRiskStopped &&
          !crossedMain.has(mint) &&
          s.createdSlot !== null &&
          slot - s.createdSlot <= MAIN_MAX_AGE_SLOTS &&
          !s.creatorSold &&
          sellShare <= MAIN_MAX_SELL_SHARE &&
          realSol >= MAIN_MIN_REAL_SOL &&
          realSol <= MAIN_MAX_REAL_SOL;
        if (realSol >= MAIN_MIN_REAL_SOL) crossedMain.add(mint);
        if (isMain) {
          const wanted = BigInt(Math.floor(mainTicketSol * SOL));
          const sizeLamports = wanted < capShare ? wanted : capShare;
          if (sizeLamports >= BigInt(Math.floor(0.05 * SOL))) {
            const score = Math.min(momentum, 1) * Math.min(dominance, 5) * Math.min(realSol, 60);
            candidates.push({ mint, sleeve: 0, score, sizeLamports });
            continue;
          }
        }

        const isEarly =
          earlyWanted &&
          // Never let quota tickets block the main sleeve: keep at least
          // two position slots free for a fast-crossing coin.
          state.committedPositionCount() <= 2 &&
          earlyOrders < earlyCap &&
          s.createdSlot !== null &&
          slot - s.createdSlot <= EARLY_MAX_AGE_SLOTS &&
          realSol >= (quotaMode ? 0.8 : EARLY_MIN_REAL_SOL) &&
          realSol <= EARLY_MAX_REAL_SOL &&
          s.trades >= (quotaMode ? 4 : EARLY_MIN_TRADES) &&
          momentum >= (quotaMode ? 0.05 : EARLY_MIN_MOMENTUM) &&
          dominance >= (quotaMode ? 1.4 : EARLY_MIN_DOMINANCE) &&
          flow.buy >= (quotaMode ? 0.3 : EARLY_MIN_FLOW_BUY_SOL) &&
          s.lastPrice / s.firstPrice <= EARLY_MAX_EXTENSION &&
          peakRatio >= EARLY_MIN_PEAK_RATIO;
        if (isEarly) {
          const wanted = BigInt(Math.floor(EARLY_TICKET_SOL * SOL));
          const sizeLamports = wanted < capShare ? wanted : capShare;
          if (sizeLamports >= BigInt(Math.floor(EARLY_MIN_TICKET_SOL * SOL))) {
            const score = Math.min(momentum, 1.5) * Math.min(dominance, 6);
            candidates.push({ mint, sleeve: 1, score, sizeLamports });
          }
        }
      }
      // Main sleeve first, best tape first within a sleeve; the mint string
      // breaks ties so the order of orders is deterministic.
      candidates.sort(
        (a, b) => a.sleeve - b.sleeve || b.score - a.score || (a.mint < b.mint ? -1 : 1),
      );

      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      let entries = 0;
      for (const c of candidates) {
        if (entries >= Math.min(MAX_ENTRIES_PER_BATCH, freeSlots)) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (c.sleeve === 1 && earlyOrders >= earlyCap) continue;
        if (freeCash < c.sizeLamports + txFee) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.sizeLamports,
          max_slippage_bps: ENTRY_SLIPPAGE_BPS,
        });
        const prev = attempts.get(c.mint);
        attempts.set(c.mint, { count: (prev?.count ?? 0) + 1, lastSlot: slot });
        if (c.sleeve === 1) earlyOrders += 1;
        freeCash -= c.sizeLamports + txFee;
        entries += 1;
      }
    }

    return orders;
  },
});
