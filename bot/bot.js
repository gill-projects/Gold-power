/**
 * Gold demo-trading bot — standalone script for GitHub Actions
 * A scheduled workflow runs this file once every 5 minutes. It fetches the
 * live XAU/USD price, applies the grid entry strategy, and reads/writes the
 * bot's state + trade log in Firestore — then exits (no server, no Cloud
 * Functions, no Blaze plan needed).
 *
 * Strategy (as specified):
 *  - 1 lot = 0.5 troy oz. Entry 1 = 2 lots (1 oz), Entry 2 = 4 lots (2 oz),
 *    Entry 3 = 8 lots (4 oz).
 *  - Entry 1: price falls $30 below the "cycle high" (the highest price
 *    seen since the bot went flat).
 *  - Entry 2: price falls $60 below Entry 1's price.
 *  - Entry 3: price falls $75 below Entry 2's price.
 *  - Grid always needs exactly 3 entries before TP/SL are evaluated
 *    (no partial exit with only 1 or 2 entries filled).
 *  - Take-profit: oz-weighted average entry price +0.5% → close all 3, realize profit.
 *  - Stop-loss: oz-weighted average entry price -2% → close all 3, realize loss.
 *  - Daily circuit breaker: if price has fallen $120+ from that day's
 *    opening price, no NEW entries are opened for the rest of that day
 *    (existing grid, if any, is still managed normally).
 *  - Margin check: a new entry only opens if its notional value (price × oz)
 *    doesn't exceed the current demo wallet balance.
 *  - Weekend pause: no new entries open on Saturday/Sunday (UTC).
 *  - Demo wallet starts at $25,000 and is adjusted by each trade's realized P&L.
 *  - Email alerts are queued (via the Firebase "Trigger Email" extension) on
 *    every entry, every TP/SL exit, and on price-fetch failures.
 *
 * Price source: https://api.gold-api.com/price/XAU (free, no API key).
 *
 * Required environment variables (set as GitHub Actions secrets):
 *  - FIREBASE_SERVICE_ACCOUNT: the full JSON of a Firebase service account key
 *    (Firebase Console -> Project settings -> Service accounts -> Generate new private key)
 *  - ALERT_EMAIL: the address that should receive alerts
 */

const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

const STATE_REF = db.collection("goldBot").doc("state");
const tradesCol = () => STATE_REF.collection("trades");

// ---- Strategy parameters (edit these to tune the bot) ----
const ENTRY1_DROP = 30; // $ drop from cycle-high that triggers entry 1
const ENTRY2_DROP = 60; // $ drop from entry 1 price that triggers entry 2
const ENTRY3_DROP = 75; // $ drop from entry 2 price that triggers entry 3
const LOT_SIZE_OZ = 0.5; // 1 lot = 0.5 troy oz
const ENTRY_LOTS = [2, 4, 8]; // lot count for entry 1, 2, 3 (→ 1 oz, 2 oz, 4 oz)
const MIN_ENTRIES = 3; // grid size — TP/SL only evaluated once this many are filled
const TP_PCT = 0.5; // take-profit %, measured on the average entry price
const SL_PCT = 2; // stop-loss %, measured on the average entry price
const DAILY_DROP_HALT = 120; // $ drop in a day that pauses new entries
const STARTING_BALANCE = 25000; // demo wallet balance to start from
const ALERT_EMAIL = process.env.ALERT_EMAIL || "YOUR_EMAIL@example.com";

// Volume-weighted average entry price (position size differs per entry, so this is not a plain mean)
function weightedAvg(entries) {
  const totalOz = entries.reduce((a, e) => a + e.oz, 0);
  const totalCost = entries.reduce((a, e) => a + e.price * e.oz, 0);
  return totalCost / totalOz;
}

// This writes to a "mail" collection, which the official "Trigger Email from Firestore"
// Firebase Extension picks up and sends via SMTP (see README for setup).
function queueEmail(tx, subject, text) {
  tx.set(db.collection("mail").doc(), { to: [ALERT_EMAIL], message: { subject, text } });
}

async function fetchGoldPrice() {
  const res = await fetch("https://api.gold-api.com/price/XAU");
  if (!res.ok) throw new Error("gold-api request failed: " + res.status);
  const data = await res.json();
  const price = Number(data.price);
  if (!price || Number.isNaN(price)) throw new Error("bad price payload: " + JSON.stringify(data));
  return price;
}

function todayKey(d) {
  return d.toISOString().slice(0, 10); // YYYY-MM-DD, UTC calendar day
}

function isWeekend(d) {
  const day = d.getUTCDay(); // 0 = Sunday, 6 = Saturday
  return day === 0 || day === 6;
}

function hasMargin(walletBalance, price, oz) {
  return walletBalance > 0 && price * oz <= walletBalance;
}

async function main() {
  let price;
  try {
    price = await fetchGoldPrice();
  } catch (err) {
    await db.collection("mail").add({
      to: [ALERT_EMAIL],
      message: { subject: "Gold bot: price fetch FAILED", text: String(err && err.message ? err.message : err) },
    });
    throw err; // non-zero exit so the Actions run shows as failed
  }

  const now = new Date();
  const dayKey = todayKey(now);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(STATE_REF);
    let s = snap.exists
      ? snap.data()
      : {
          cycleHigh: price,
          entries: [],
          dayKey,
          dayOpenPrice: price,
          blockedToday: false,
          realizedPnl: 0,
          walletBalance: STARTING_BALANCE,
        };

    if (s.dayKey !== dayKey) {
      s.dayKey = dayKey;
      s.dayOpenPrice = price;
      s.blockedToday = false;
    }

    const dayDrop = s.dayOpenPrice - price;
    if (dayDrop >= DAILY_DROP_HALT) s.blockedToday = true;

    let entries = s.entries || [];

    // --- Manage a full grid: check take-profit / stop-loss ---
    if (entries.length >= MIN_ENTRIES) {
      const avg = weightedAvg(entries);
      const totalOz = entries.reduce((a, e) => a + e.oz, 0);
      const changePct = ((price - avg) / avg) * 100;

      if (changePct >= TP_PCT || changePct <= -SL_PCT) {
        const pnl = (price - avg) * totalOz;
        s.realizedPnl = (s.realizedPnl || 0) + pnl;
        s.walletBalance = (s.walletBalance ?? STARTING_BALANCE) + pnl;
        const exitType = changePct >= TP_PCT ? "TP_EXIT" : "SL_EXIT";
        tx.set(tradesCol().doc(), {
          type: exitType, entries, avgEntry: avg, exitPrice: price, pnl,
          walletBalanceAfter: s.walletBalance, time: now.toISOString(),
        });
        queueEmail(
          tx,
          `Gold bot: ${exitType} at $${price.toFixed(2)} (${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)})`,
          `Grid closed on ${exitType}.\nExit price: $${price.toFixed(2)}\nAverage entry: $${avg.toFixed(2)}\nP&L: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}\nWallet balance: $${s.walletBalance.toFixed(2)}`
        );
        entries = [];
        s.cycleHigh = price;
      }
    }

    // --- Open new entries (only while the grid isn't full, market is "open", and margin allows it) ---
    const weekend = isWeekend(now);
    if (entries.length < MIN_ENTRIES && !s.blockedToday && !weekend) {
      if (entries.length === 0) {
        s.cycleHigh = Math.max(s.cycleHigh ?? price, price);
        if (price <= s.cycleHigh - ENTRY1_DROP) {
          const lots = ENTRY_LOTS[0], oz = lots * LOT_SIZE_OZ;
          if (hasMargin(s.walletBalance, price, oz)) {
            entries = [{ price, lots, oz, time: now.toISOString() }];
            tx.set(tradesCol().doc(), { type: "ENTRY_1", price, lots, oz, time: now.toISOString() });
            queueEmail(tx, `Gold bot: ENTRY_1 at $${price.toFixed(2)}`, `Entry 1 opened: ${lots} lots (${oz} oz) at $${price.toFixed(2)}.`);
          }
        }
      } else if (entries.length === 1) {
        if (price <= entries[0].price - ENTRY2_DROP) {
          const lots = ENTRY_LOTS[1], oz = lots * LOT_SIZE_OZ;
          if (hasMargin(s.walletBalance, price, oz)) {
            entries = [...entries, { price, lots, oz, time: now.toISOString() }];
            tx.set(tradesCol().doc(), { type: "ENTRY_2", price, lots, oz, time: now.toISOString() });
            queueEmail(tx, `Gold bot: ENTRY_2 at $${price.toFixed(2)}`, `Entry 2 opened: ${lots} lots (${oz} oz) at $${price.toFixed(2)}.`);
          }
        }
      } else if (entries.length === 2) {
        if (price <= entries[1].price - ENTRY3_DROP) {
          const lots = ENTRY_LOTS[2], oz = lots * LOT_SIZE_OZ;
          if (hasMargin(s.walletBalance, price, oz)) {
            entries = [...entries, { price, lots, oz, time: now.toISOString() }];
            tx.set(tradesCol().doc(), { type: "ENTRY_3", price, lots, oz, time: now.toISOString() });
            queueEmail(tx, `Gold bot: ENTRY_3 at $${price.toFixed(2)}`, `Entry 3 opened: ${lots} lots (${oz} oz) at $${price.toFixed(2)}.`);
          }
        }
      }
    }

    s.entries = entries;
    s.liveTradeOn = entries.length > 0;
    s.isWeekend = weekend;
    s.lastPrice = price;
    s.lastUpdated = now.toISOString();
    tx.set(STATE_REF, s, { merge: false });
  });

  console.log("tick ok, price =", price);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
