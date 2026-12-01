# Gold Demo-Trading Bot — GitHub Actions version (no Blaze plan, no Cloud Functions)

This version runs the exact same strategy, but the "every few minutes" part is
done by GitHub Actions instead of Firebase Cloud Functions — so **no billing
account / card is needed at all.** Firestore itself works on Firebase's free
Spark plan; Blaze was only ever required for Cloud Functions + Cloud Scheduler.

## What you need
- A free GitHub account
- Your Firebase project (already set up, Firestore rules already published)

## Step 1 — Get a Firebase service account key
1. Firebase Console → your project → gear icon → **Project settings**
2. **Service accounts** tab → **Generate new private key**
3. This downloads a `.json` file — keep it safe, don't share it publicly. You'll paste its *contents* into a GitHub secret in Step 3 (never commit this file itself to the repo).

## Step 2 — Create the GitHub repository
Already done — this repo.

## Step 3 — Add your secrets
1. In the repo, go to **Settings → Secrets and variables → Actions → New repository secret**
2. Add secret `FIREBASE_SERVICE_ACCOUNT` → paste the **entire contents** of the JSON file from Step 1
3. Add secret `ALERT_EMAIL` → your email address for alerts

## Step 4 — Test it once
1. Go to the **Actions** tab → you should see "Gold Bot Tick" listed
2. Click it → **Run workflow** (this is the `workflow_dispatch` trigger, for manual testing) → **Run workflow**
3. Wait ~30 seconds, refresh — it should show a green checkmark. If it's red (failed), open it and read the error — most likely the secret wasn't pasted correctly.

## Step 5 — Let it run
Once the manual test passes, the schedule (`*/5 * * * *`, every 5 minutes) takes over automatically — no further action needed. A quick note on reliability, since it's GitHub's free infrastructure:
- Scheduled runs are "best-effort" — occasionally a tick might fire a few minutes late under GitHub's load. This won't break the strategy, it just means a price check happens slightly later than planned.
- A second job in the same workflow (`keepalive`) makes an empty commit every ~45 days automatically, so the schedule never gets silently disabled by GitHub's 60-day-inactivity rule. You don't need to do anything for this.

## Step 6 — Email alerts (same as before)
Firebase Console → **Extensions** → install **"Trigger Email from Firestore"** → configure with your own SMTP (e.g. Gmail address + an app password). This is what actually sends the emails this bot queues.

## Watching it run
Firebase Console → **Firestore Database → Data** → open `goldBot/state` to see the live price, open grid, wallet balance, etc. The `goldBot/state/trades` subcollection has the full trade log (only real entries/exits, not every 5-minute check).

## Strategy recap
- 1 lot = 0.5 oz. Entry 1 = 2 lots ($30 drop), Entry 2 = 4 lots ($60 further drop), Entry 3 = 8 lots ($75 further drop)
- TP/SL only checked once all 3 entries are filled: +0.5% take-profit, -2% stop-loss, both on the oz-weighted average entry price
- No new entries on weekends, or on a day gold has already dropped $120+
- New entries also require enough wallet balance to cover their notional value
- Demo wallet starts at $25,000 and updates with each closed trade's P&L
