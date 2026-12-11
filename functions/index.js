// functions/index.js
//
// PLAIN-ENGLISH WHAT THIS IS: the front door of the NEW server (Firebase Cloud Functions). The app sends the same requests it sends to
// Apps Script; this runs the SAME backend code (backend/*.js, copied in at deploy time) next to the database. For now it only answers
// the READ-ONLY screens, plus (since 2026-10-14, only while the owner switches it on) the everyday SAVE actions. Anything else, or a
// problem with a read, gets a "fallback" answer and the app asks Apps Script instead, so nothing can break. See docs/features/cloud-functions.md.

// India time for every Date in the backend code (added 2026-10-31). The backend was written for Apps Script, whose clock is set to India time, so
// getDate()/getMonth()/getDay() on a date mean the INDIA day. Cloud Functions runs in UTC, where a payment made after midnight India time (before
// 5:30 am) lands on the previous day/month in those calls, e.g. on the 1st of a month. Setting TZ before any Date is used fixes this everywhere.
process.env.TZ = "Asia/Kolkata";

const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const path = require("node:path");
const fs = require("node:fs");
const { createRuntime } = require("./runtime/shim");

const ALLOWED_ORIGINS = ["https://ronit6050.github.io"];
// The only actions this server answers (all read-only). Everything else is refused with fallback:true.
const READ_ACTIONS = ["ping", "getMyAccess", "getPending", "getDashboard", "getTodaySummary", "getMonthlyAnalysis", "getAnalysisExtras", "getCCAdvisor",
  "getDebts", "getCash", "getInvestments", "getInvestmentInstruments", "getSavingsGoals", "getTransactionHistory", "getPlannerData",
  "getSettings", "getPeople", "getPerson", "getIgnoredTransactions"];
// SAVING actions (added 2026-10-14). Accepted ONLY while the owner has switched saving on (Apps Script: v2dbEnableFunctionWrites()),
// and only for people on the Firestore copy. Deliberately NOT here: Reconcile/statement actions (they use the owner's Google Drive),
// Access/admin actions, the SMS doors and the timers - those stay on Apps Script.
const WRITE_ACTIONS = ["saveNote", "markNotATransaction", "restoreIgnoredTransaction", "addDebt", "settleDebt", "recordDebtPayment",
  "saveSavingsAuto", "saveSavingsManual", "withdrawSavings", "updateSavingsEntry", "deleteSavingsEntry", "addSavingsGoal", "updateSavingsGoal",
  "setPrioritySavingsGoal", "markSavingsGoalDone", "purchaseSavingsGoal", "addInvestmentInstrument", "logInvestment", "updateInvestment", "saveInvestmentHolding", "recordInvestmentSale", "deleteInvestmentEntry", "startInvestmentsFresh", "removeInvestmentHolding",
  "addCashEntry", "addManualTransaction", "updateCashEntry", "deleteCashEntry", "updateSettings", "saveBudgets", "saveRunwayBalance", "addCardBillCredit", "registerPushToken",
  "addFriend", "createSplit", "recordSplitPayment", "undoSplitEntry", "moveDebtToFriend", "refreshViews",
  "insertReconciledTransactions", "fixCreditCardTransactionMode",                  // Reconcile's saves (owner only, enforced by the backend)
  "setFriendFullApp", "setFriendScreen", "teachBank", "forgetBank", "getMyIngestKey",   // the Access screen's changes (owner only; the switches live in the shared database)
  "adminLog", "resolveAdminProblem"];   // admin counters (2026-10-16): the app's own usage/error report (counts only) and the owner's "resolved" tap; never repeated if unanswered
// Answers that never change anything but were not on the read list at first.
const EXTRA_READ_ACTIONS = ["previewSavingsSplit", "pushTest", "getExportExtras",   // getExportExtras: More > Export data (read-only)
      // pushTest: owner-only, sends ONE test notification to his own phone
  "reconcileStatement", "reconcileCreditCardStatement",          // Reconcile previews: only when the phone sent the statement's rows/text (no Google Drive here); saves nothing
  "getAdminOverview", "getSmsFormats", "getAdminDashboard"];     // the Access screen's reads + the admin page's one answer (owner only, enforced by the backend; the usage numbers are the shared counter)
const MAX_BODY_BYTES = 1000000;            // a year of statement rows is the biggest legitimate request

let runtime = null;     // built once per server instance (the backend code is loaded then, not on every request)

function getRuntime(){
  if(!runtime){
    const copied = path.join(__dirname, "backend");                       // put here by scripts/copy-backend.js at deploy time
    runtime = createRuntime({ backendDir: fs.existsSync(copied) ? copied : path.join(__dirname, "..", "backend") });
  }
  return runtime;
}

function setCors(req, res){
  const origin = req.get("origin");
  if(origin && ALLOWED_ORIGINS.indexOf(origin) !== -1){
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Vary", "Origin");
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.set("Access-Control-Max-Age", "3600");
}

exports.api = onRequest({
  region: "asia-south1",          // next to the Firestore database (Mumbai)
  memory: "512MiB",
  timeoutSeconds: 60,
  concurrency: 1,                 // the backend code waits for each network call, so one request at a time per instance
  maxInstances: 10,               // the app sends several requests at once when it opens; 3 left some turned away (HTTP 429)
  minInstances: 0,                // 0 = free when idle; the first request after a quiet spell is a little slower
  cors: false                     // handled by hand above (only the app's own web address)
}, function(req, res){
  setCors(req, res);
  if(req.method === "OPTIONS"){ res.status(204).send(""); return; }
  if(req.method !== "POST"){ res.status(405).json({ ok: false, error: "POST only." }); return; }

  let data;
  try{
    const raw = req.rawBody ? req.rawBody.toString("utf8") : (typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));
    if(raw.length > MAX_BODY_BYTES){ res.status(413).json({ ok: false, fallback: true, error: "Too large." }); return; }
    data = JSON.parse(raw);
  }catch(e){
    res.status(200).json({ ok: false, fallback: true, error: "Unreadable request." });
    return;
  }

  const action = data ? String(data.action) : "";
  // THE SMS DOOR (added 2026-10-14): a phone sends a raw bank SMS + its private key (no Google sign-in: the key is the credential, exactly as on
  // Apps Script). Only while the owner has switched it on. Any answer except {"ok":true} makes the phone carry on with its old chain, and the
  // same message arriving twice is caught by the duplicate rules, so a failure or a timeout here can never lose or double a message.
  if(action === "smsIn"){
    try{
      const rt = getRuntime();
      if(!rt.smsEnabled() || !rt.writesEnabled()){ res.status(200).json({ ok: false, fallback: true, error: "Use the old path." }); return; }
      const smsOut = rt.call(data);
      rt.flushUsage();                       // count this server's database use in the shared daily total (before replying: the server may pause after)
      res.status(200).json(smsOut);
    }catch(err){
      console.error(JSON.stringify({ severity: "ERROR", type: "FUNCTION_ERROR", action: action, message: String(err && err.message).slice(0, 300) }));
      res.status(200).json({ ok: false, error: "Try again." });
    }
    return;
  }
  const isWrite = WRITE_ACTIONS.indexOf(action) !== -1;
  if(!data || (!isWrite && READ_ACTIONS.indexOf(action) === -1 && EXTRA_READ_ACTIONS.indexOf(action) === -1)){
    res.status(200).json({ ok: false, fallback: true, error: "Not available on the new server yet." });
    return;
  }

  // A statement preview needs the rows (or, for a card PDF, the text) that the phone read itself: with only the raw file this server cannot read
  // it (no Google Drive), so it says "nothing done, ask Apps Script" (which still can, until Apps Script is retired).
  if((action === "reconcileStatement" || action === "reconcileCreditCardStatement") && !(Array.isArray(data.rows) || (typeof data.statementText === "string" && data.statementText))){
    res.status(200).json({ ok: false, fallback: true, error: "This server needs the statement already read on the phone." });
    return;
  }

  try{
    const rt = getRuntime();
    // fallback:true means "NOTHING was done here, ask Apps Script": safe to repeat there. Saving is off unless the owner turned it on.
    if(isWrite && !rt.writesEnabled()){
      res.status(200).json({ ok: false, fallback: true, error: "Saving is not switched on for the new server." });
      return;
    }
    const out = rt.call(data);
    rt.flushUsage();                         // count this server's database use in the shared daily total (before replying)
    res.status(200).json(out);
  }catch(err){
    console.error(JSON.stringify({ severity: "ERROR", type: "FUNCTION_ERROR", action: action, message: String(err && err.message).slice(0, 300) }));
    // For a SAVE we cannot be sure nothing was written, so never tell the app to repeat it elsewhere (that could save it twice).
    if(isWrite) res.status(200).json({ ok: false, error: "Couldn't complete that. Check it before trying again." });
    else res.status(200).json({ ok: false, fallback: true, error: "The new server hit a problem." });
  }
});

// THE ALERT TIMER (added 2026-10-14). Cloud Scheduler calls this every 5 minutes. It does NOTHING unless the owner switched the new-server
// timer on (Apps Script: v2dbEnableFunctionTimer) - then a quiet tick costs one tiny Firestore read and the real work (alerts, auto-settle,
// Home copy) only runs when something changed or every 30 minutes. See backend/fnTimer.js. One instance at a time (two overlapping ticks could
// announce a transaction twice; the shared save lock would also serialise them, this just avoids the wait).
exports.tick = onSchedule({
  schedule: "every 5 minutes",
  timeZone: "Asia/Kolkata",
  region: "asia-south1",
  memory: "512MiB",
  timeoutSeconds: 300,                  // a run that is killed before it saves would announce the same transactions again next tick: give it room
  maxInstances: 1,
  retryCount: 0
}, function(){
  try{
    const rtTick = getRuntime();
    const result = rtTick.runTimer();
    rtTick.flushUsage(true);                 // every tick adds its database use to the shared daily total
    console.log(JSON.stringify({ type: "TICK", ran: !!result.ran, reason: result.reason || result.why || "" }));
  }catch(err){
    console.error(JSON.stringify({ severity: "ERROR", type: "TICK_ERROR", message: String(err && err.message).slice(0, 300) }));
  }
});
