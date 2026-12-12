const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

const STATE_REF = db.collection("goldBot").doc("state");
const tradesCol = () => STATE_REF.collection("trades");

// ---- Strategy parameters ----
const ENTRY1_DROP = 30; // $ drop from cycle-high that triggers slot 1
const ENTRY2_DROP = 60; // $ drop from slot 1 entry price that triggers slot 2
const ENTRY3_DROP = 75; // $ drop from slot 2 entry price that triggers slot 3
const LOT_SIZE_OZ = 0.5; // 1 lot = 0.5 troy oz
const ENTRY_LOTS = [2, 4, 8]; // slot 1 = 2 lots (1 oz), slot 2 = 4 lots (2 oz), slot 3 = 8 lots (4 oz)
const MAX_SLOTS = 3; // maximum 3 independent entries at any time
const TP_PCT = 0.5; // each entry's own take-profit % above its entry price
const SL_PCT = 2; // each entry's own stop-loss % below its entry price
const DAILY_DROP_HALT = 120; // $ drop in a day that pauses new entries
const STARTING_BALANCE = 50000;
const ALERT_EMAIL = process.env.ALERT_EMAIL || "YOUR_EMAIL@example.com";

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
  return d.toISOString().slice(0, 10);
}

function isWeekend(d) {
  const day = d.getUTCDay(); // 0 = Sunday, 6 = Saturday
  return day === 0 || day === 6;
}

function hasMargin(walletBalance, price, oz) {
  return walletBalance > 0 && price * oz <= walletBalance;
}

function evalTradeChangePct(trade, currentPrice) {
  return ((currentPrice - trade.price) / trade.price) * 100;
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
    throw err;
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

    let entries = Array.isArray(s.entries)
      ? s.entries.map((e, idx) => ({ ...e, slot: e.slot || idx + 1 }))
      : [];

    // Did this strategy have any open entries coming INTO this tick, before
    // the TP/SL closures below run? Used to detect the exact tick it just
    // became flat, so cycleHigh can restart from right here instead of
    // carrying forward a stale, possibly far-away high (see below).
    const hadEntriesBeforeClose = entries.length > 0;

    const remainingEntries = [];
    for (const trade of entries) {
      const changePct = evalTradeChangePct(trade, price);
      if (changePct >= TP_PCT || changePct <= -SL_PCT) {
        const pnl = (price - trade.price) * trade.oz;
        s.realizedPnl = (s.realizedPnl || 0) + pnl;
        s.walletBalance = (s.walletBalance ?? STARTING_BALANCE) + pnl;
        const exitType = changePct >= TP_PCT ? "TP_EXIT" : "SL_EXIT";
        const slotNum = trade.slot || 1;

        tx.set(tradesCol().doc(), {
          type: `${exitType}_SLOT_${slotNum}`,
          slot: slotNum,
          entryPrice: trade.price,
          exitPrice: price,
          lots: trade.lots,
          oz: trade.oz,
          pnl,
          walletBalanceAfter: s.walletBalance,
          time: now.toISOString(),
        });

        queueEmail(
          tx,
          `Gold bot: Slot ${slotNum} ${exitType} at $${price.toFixed(2)} (${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)})`,
          `Slot ${slotNum} closed on ${exitType}.\nEntry price: $${trade.price.toFixed(2)}\nExit price: $${price.toFixed(2)}\nP&L: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}\nWallet balance: $${s.walletBalance.toFixed(2)}`
        );
      } else {
        remainingEntries.push(trade);
      }
    }
    entries = remainingEntries;

    const weekend = isWeekend(now);
    if (!s.blockedToday && !weekend && entries.length < MAX_SLOTS) {
      const hasSlot1 = entries.some((e) => e.slot === 1);
      const hasSlot2 = entries.some((e) => e.slot === 2);
      const hasSlot3 = entries.some((e) => e.slot === 3);

      const slot1Trade = entries.find((e) => e.slot === 1);
      const slot2Trade = entries.find((e) => e.slot === 2);

      if (entries.length === 0) {
        // Just went flat this tick (had entries before the closures above,
        // none now) -> restart the high from right here, rather than
        // keeping an old high that might be far above where price has
        // since settled. That old behavior made the very next entry fire
        // almost immediately (since price was already "$30 below" a long-
        // stale high) instead of waiting for a genuine new pullback.
        // Still flat as of the last tick too (not a fresh transition) ->
        // keep ratcheting the high upward as before.
        s.cycleHigh = hadEntriesBeforeClose ? price : Math.max(s.cycleHigh ?? price, price);
      }

      if (!hasSlot1 && entries.length < MAX_SLOTS && price <= s.cycleHigh - ENTRY1_DROP) {
        const lots = ENTRY_LOTS[0];
        const oz = lots * LOT_SIZE_OZ;
        if (hasMargin(s.walletBalance, price, oz)) {
          entries.push({ slot: 1, price, lots, oz, time: now.toISOString() });
          tx.set(tradesCol().doc(), { type: "ENTRY_1", slot: 1, price, lots, oz, time: now.toISOString() });
          queueEmail(tx, `Gold bot: ENTRY_1 at $${price.toFixed(2)}`, `Entry 1 (Slot 1) opened: ${lots} lots (${oz} oz) at $${price.toFixed(2)}.`);
        }
      }

      if (!hasSlot2 && entries.length < MAX_SLOTS && slot1Trade && price <= slot1Trade.price - ENTRY2_DROP) {
        const lots = ENTRY_LOTS[1];
        const oz = lots * LOT_SIZE_OZ;
        if (hasMargin(s.walletBalance, price, oz)) {
          entries.push({ slot: 2, price, lots, oz, time: now.toISOString() });
          tx.set(tradesCol().doc(), { type: "ENTRY_2", slot: 2, price, lots, oz, time: now.toISOString() });
          queueEmail(tx, `Gold bot: ENTRY_2 at $${price.toFixed(2)}`, `Entry 2 (Slot 2) opened: ${lots} lots (${oz} oz) at $${price.toFixed(2)}.`);
        }
      }

      if (!hasSlot3 && entries.length < MAX_SLOTS && slot2Trade && price <= slot2Trade.price - ENTRY3_DROP) {
        const lots = ENTRY_LOTS[2];
        const oz = lots * LOT_SIZE_OZ;
        if (hasMargin(s.walletBalance, price, oz)) {
          entries.push({ slot: 3, price, lots, oz, time: now.toISOString() });
          tx.set(tradesCol().doc(), { type: "ENTRY_3", slot: 3, price, lots, oz, time: now.toISOString() });
          queueEmail(tx, `Gold bot: ENTRY_3 at $${price.toFixed(2)}`, `Entry 3 (Slot 3) opened: ${lots} lots (${oz} oz) at $${price.toFixed(2)}.`);
        }
      }
    }

    if (entries.length === 0) {
      s.cycleHigh = hadEntriesBeforeClose ? price : Math.max(s.cycleHigh ?? price, price);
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
