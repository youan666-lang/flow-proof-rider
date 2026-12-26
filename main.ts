// Flow Proof Rider: a pump.fun paper bot that refuses to be first.
//
// Fresh curves are mostly noise and rugs, so this bot waits for proof:
// a curve must already hold real SOL from other buyers, show more buy
// flow than sell flow across the recent window, and still be young.
// Only then does it ride, with a fixed small stake, a hard take-profit,
// a hard stop, and a clock that forces an exit either way. It never
// rebuys a mint it has already traded, and it keeps a cash reserve so
// one bad hour cannot end the run.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 50n; // 0.02 SOL per ride
const MIN_REAL_RESERVE = 8n * LAMPORTS_PER_SOL; // proof: 8 SOL already in
const MIN_TRADES = 25; // proof: the curve has a pulse and a crowd
const MAX_AGE_SLOTS = 3000; // young curves only, roughly twenty minutes
const TAKE_PROFIT_BPS = 5000n; // sell at +50% over cost
const STOP_LOSS_BPS = 2500n; // sell at -25% under cost
const MAX_HOLD_SLOTS = 2500; // time stop, roughly seventeen minutes
const MAX_RIDES = 40; // a sprint, not a marathon: cap total entries
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;
const FLOW_DECAY = 0.92; // per-batch decay of remembered flow

interface Watch {
  buyFlow: number; // decayed SOL bought by others
  sellFlow: number; // decayed SOL sold by others
  firstSlot: number;
}

const watched = new Map<string, Watch>();
const traded = new Set<string>();
const boughtAtSlot = new Map<string, number>();

function markValueLamports(tokens: bigint, virtualQuote: bigint, virtualTokens: bigint): bigint {
  if (virtualTokens === 0n) return 0n;
  return (tokens * virtualQuote) / virtualTokens;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const tx = state.txFeeLamports();

    // Remember who is pushing each curve, and in which direction.
    for (const watch of watched.values()) {
      watch.buyFlow *= FLOW_DECAY;
      watch.sellFlow *= FLOW_DECAY;
    }
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!watched.has(event.mint)) {
          watched.set(event.mint, { buyFlow: 0, sellFlow: 0, firstSlot: state.slot });
        }
      } else if (event.event === 'TradeEvent') {
        let watch = watched.get(event.mint);
        if (!watch) {
          watch = { buyFlow: 0, sellFlow: 0, firstSlot: state.slot };
          watched.set(event.mint, watch);
        }
        const sol = Number(BigInt(event.sol_amount)) / 1e9;
        if (event.is_buy) watch.buyFlow += sol;
        else watch.sellFlow += sol;
      }
    }

    // Exits first: profit, stop, or clock, whichever speaks first.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = markValueLamports(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      const cost = holding.cost_lamports;
      const heldSlots = state.slot - (boughtAtSlot.get(mint) ?? state.slot);
      const takeProfit = value * 10000n >= cost * (10000n + TAKE_PROFIT_BPS);
      const stopLoss = value * 10000n <= cost * (10000n - STOP_LOSS_BPS);
      if (takeProfit || stopLoss || heldSlots >= MAX_HOLD_SLOTS) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // Entries: proof first, enthusiasm second.
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const reserve = LAMPORTS_PER_SOL / 10n; // keep 0.1 SOL untouched
    for (const [mint, watch] of watched) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (traded.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
      if (curve.trades < MIN_TRADES) continue;
      if (state.slot - watch.firstSlot > MAX_AGE_SLOTS) continue;
      if (traded.size >= MAX_RIDES) break;
      if (watch.buyFlow <= watch.sellFlow * 3) continue;
      if (watch.buyFlow < 2) continue;
      if (curve.virtual_token_reserves === 0n) continue; // no price, no ride
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < LAMPORTS_PER_SOL / 200n) continue;
      if (free - reserve < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      traded.add(mint);
      boughtAtSlot.set(mint, state.slot);
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
