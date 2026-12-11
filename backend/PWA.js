/* ============================================
   PWA ENTRY POINT
   Handles requests from the personal finance PWA.
   Kept separate from Telegram's logic on purpose.
============================================ */

// Only this Google account is allowed in.
const PWA_ALLOWED_EMAIL = "ronitnadar9@gmail.com";

// Must match the Client ID used in the PWA's webpage.
const PWA_CLIENT_ID = "921605499750-2oo6c0qnhr0ha617l4btu8vrlpqem0fv.apps.googleusercontent.com";

// The action handler's public door. It wraps the real handler below so that,
// after any action that CHANGES data, the finished screens are refreshed in
// Firestore (viewPublisher.js, added 2026-10-11). The refresh is best-effort:
// it can never change the response, delay a failure, or throw.
function handlePwaRequest(data){
  const response = handlePwaRequestCore_(data);
  try{ publishAfterAction_(data && data.action, response); }catch(ignore){}
  return response;
}

function handlePwaRequestCore_(data){

  // A friend's phone sending a bank SMS through the SMS reader (ingest.js). No sign-in here: the private key is the credential,
  // and it only ever adds a transaction to its own person's private space.
  if(data && data.action === "ingestSms"){
    return jsonResponse(typeof ingestSmsHandle_ === "function" ? ingestSmsHandle_(data) : { ok: false, error: "Not available." });
  }

  // A phone sending a raw bank SMS straight to the person's own private space (smsIn.js). Same rule: the key is the credential.
  if(data && data.action === "smsIn"){
    return jsonResponse(typeof smsInHandle_ === "function" ? smsInHandle_(data) : { ok: false, error: "Not available." });
  }

  // Ask Google directly: is this sign-in proof real, and whose is it?
  const verified = verifyGoogleIdToken(data.idToken);

  if(!verified){
    return jsonResponse({ ok:false, error:"Not signed in properly." });
  }

  if(verified.email.toLowerCase() !== PWA_ALLOWED_EMAIL.toLowerCase()){
    // Friends (added 2026-10-12): someone the owner has added as a friend may sign in
    // too, but ONLY for the split actions, working inside their own folder. Every other
    // action (anything touching the owner's Sheet, push tokens, ...) is refused here,
    // before it can run. See splits.js and docs/features/splits.md.
    // A friend switched on for the full app (v2route.js) may use the personal-tracker actions too, on their OWN private data;
    // everyone else stays Splits-only.
    const friendActionOk = v2EngineFor_(verified.email) === "v2db"
      ? V2_FRIEND_FULL_ACTIONS_.indexOf(data.action) !== -1
      : splitsFriendActionAllowed_(data.action);
    if(!friendActionOk || !splitsIsOwnersFriend_(verified.email)){
      return jsonResponse({ ok:false, error:"This account is not allowed." });
    }
  }

  // The Access panel (admin.js): "what may I use?" for everyone, the overview and the full-app switch for the owner only.
  const adminAnswer = (typeof adminHandle_ === "function") ? adminHandle_(data, verified) : null;
  if(adminAnswer) return jsonResponse(adminAnswer);

  // Run the action on the Google Sheet (default) or on this person's own Firestore-backed spreadsheet (v2route.js).
  return v2RouteAndDispatch_(data, verified);
}

// The action dispatch itself (everything that used to follow the checks above in handlePwaRequestCore_).
function pwaDispatch_(data, verified){

  // Every action below this point is wrapped in one shared safety net.
  // The "write" actions (saveNote, addDebt, etc.) already had their own
  // try/catch inside them, so this was mostly redundant for those — but
  // the "read" actions that load a screen (getPending, getTodaySummary,
  // getMonthlyAnalysis, getCCAdvisor, getDebts, getSavings, getInvestments,
  // getCash, getDashboard, getTransactionHistory) had NONE. If any of
  // those hit something unexpected, the error used to escape all the way
  // up past doPost, returning Apps Script's own raw error page instead of
  // this app's clean {ok:false, error} shape. Found during a full-app
  // review 2026-08-10 — wrapping the whole dispatch here (once, centrally)
  // instead of adding try/catch to ten separate functions means any
  // action added later gets this protection automatically too.
  try{

  // For today, just prove the check works.
  if(data.action === "ping"){
    return jsonResponse({ ok:true, message:"Hello " + verified.name + ", you're verified!" });
  }

  // Owner-only (added 2026-10-14): sends ONE test notification to the owner's own phone from whichever server answers, and says what
  // Google's push service replied. Used to prove push works from the new server before its timer is switched on.
  if(data.action === "pushTest"){
    if(String(verified.email).toLowerCase() !== String(PWA_ALLOWED_EMAIL).toLowerCase()) return jsonResponse({ ok:false, error:"Not allowed." });
    const onNew = (typeof V2_ON_NEW_SERVER_ !== "undefined") && !!V2_ON_NEW_SERVER_;
    const r = sendPushNotification("Test notification", "Sent by the " + (onNew ? "new" : "Apps Script") + " server. If you can read this, notifications work from there.");
    return jsonResponse({ ok:true, server: onNew ? "new" : "apps", sent: !!(r && r.sent), code: r ? r.code : 0, detail: r ? r.detail : "" });
  }

  if(data.action === "refreshViews"){
    return jsonResponse(refreshViewsFromApp_());
  }

  // Split a payment with a friend (added 2026-10-12, see splits.js and
  // docs/features/splits.md). Data lives in Firestore, not the Sheet.
  if(["getPeople","getPerson","addFriend","createSplit","recordSplitPayment","undoSplitEntry"].indexOf(data.action) >= 0){
    return jsonResponse(splitsHandle_(data.action, data, verified));
  }

  // Move an old Debts-list entry into a friend's running balance (owner only; see splits.js).
  if(data.action === "moveDebtToFriend"){
    return jsonResponse(splitsMoveDebtHandle_(data, verified));
  }

  if(data.action === "getPending"){
    // Read the sheet once and share it: the pending list AND the note-word
    // table (Need/Want auto-fill, see noteWordModel.js) come from the same data.
    const pendingTxnData = dbSs_().getSheetByName("Transactions").getDataRange().getValues();
    return jsonResponse({ ok:true, transactions: getPendingTransactions(pendingTxnData), knownDebtPeople: getKnownDebtPeople(), noteWordModel: buildNoteTypeModel_(pendingTxnData) });
  }

  if(data.action === "getExportExtras"){
    return jsonResponse(getExportExtras_());      // More > Export data: Pending, every Cash entry, Savings and Investments (exportData.js)
  }

  if(data.action === "saveNote"){
    // autoType (added 2026-10-11): a note typed straight into a notification has no
    // Need/Want choice with it, so the server fills one in ONLY when the words of the
    // note have a clear history (same rule as the Pending card); otherwise no tag.
    let noteType = data.type;
    if(data.autoType && !noteType){
      try{
        const allTxn = dbSs_().getSheetByName("Transactions").getDataRange().getValues();
        const guess = explainNoteWordPrediction_(buildNoteTypeModel_(allTxn), data.note);
        if(guess && guess.kind === "confident") noteType = guess.answer;
      }catch(autoTypeErr){ noteType = data.type; }
    }
    // A note typed into a notification: the category is the shop's usual one (or "Other")
    // and the tag came from the app's own history, so neither is YOUR confirmation - they
    // must not teach the shop's category memory or add a Need/Want vote. The typed note
    // itself is still remembered (you really did type it).
    const replyOpts = data.autoType ? { learnCategory: false, learnTypeVote: false } : {};
    // typeChosen (added 2026-10-17): the Pending card / History edit sends it, meaning a PERSON picked or confirmed this
    // tag. Notification buttons, notification replies and the app's own guesses never send it, so a guessed "Saving"
    // can not move money to the Savings screen by itself.
    if(data.typeChosen === true && !data.autoType) replyOpts.typeChosen = true;
    if(data.noCount === true) replyOpts.noCount = true;            // admin counters: a bulk save nobody inspected (Reconcile) is not a "checked" reading
    if(data.autoType) replyOpts.autoType = true;                   // admin counters: a notification reply is not a Pending-card decision
    // The guess the card showed (admin counters only: was it kept?). Just two short words, never anything about the payment.
    if(data.guess && typeof data.guess === "object") replyOpts.guess = { c: String(data.guess.c || "").slice(0, 40), t: String(data.guess.t || "").slice(0, 12) };
    if(data.direction) replyOpts.direction = data.direction;       // "debit" / "credit": the person's answer when the SMS did not say
    if(data.eventDeclined === true) replyOpts.eventDeclined = true; // the person tapped "No, regular spend" on a Rent/EMI/Investment suggestion
    return jsonResponse(saveTransactionNote(data.row, data.note, data.category, data.counterparty, noteType, data.amount, data.financialEvent, data.financialEventName, data.debtPerson, data.investmentInstrument, data.fp, replyOpts));
  }

  // Added 2026-09-18 — "self-learning spam filter." Lets the user mark
  // a Pending item that's obviously not a real transaction (a spam SMS
  // the SMS parser wrongly saved as UNCERTAIN) as junk themselves. See
  // markNotATransaction's own comment and docs/features/spam-learning.md.
  if(data.action === "markNotATransaction"){
    return jsonResponse(markNotATransaction(data.row, data.fp));
  }

  // Added 2026-10-15: undo for "Not a transaction" (a real payment was removed by mistake). See getIgnoredTransactions below.
  if(data.action === "getIgnoredTransactions"){
    return jsonResponse(getIgnoredTransactions());
  }
  if(data.action === "restoreIgnoredTransaction"){
    return jsonResponse(restoreIgnoredTransaction(data.archiveRow, data.fp));
  }

  if(data.action === "getTodaySummary"){
    return jsonResponse({ ok:true, summary: getTodaySummary() });
  }

  if(data.action === "getMonthlyAnalysis"){
    return jsonResponse({ ok:true, analysis: getMonthlyAnalysis(data.year, data.month) });
  }

  if(data.action === "getAnalysisExtras"){
    const extras = getAnalysisExtras(data.year, data.month);
    if(extras && extras.ok === false) return jsonResponse(extras);
    return jsonResponse({ ok:true, extras: extras });
  }

  if(data.action === "getCCAdvisor"){
    return jsonResponse({ ok:true, cc: getCCAdvisorData() });
  }

  if(data.action === "getDebts"){
    return jsonResponse({ ok:true, debts: getDebtsData() });
  }

  if(data.action === "addDebt"){
    const addOut = addDebtEntryFromApp(data.person, data.type, data.amount, data.note, data.dueDate);
    // Tell the person named on the debt if they are one of your friends who uses the app (splitNotify.js). Never changes the answer.
    try{ if(addOut && addOut.ok === true && typeof debtNotifyFriend_ === "function") debtNotifyFriend_(verified, data.person, "added", { type: data.type, amount: data.amount, note: data.note }); }catch(ignoreNotify){}
    return jsonResponse(addOut);
  }

  if(data.action === "settleDebt"){
    const settleWho = debtPersonOfRow_(data.row);                    // read BEFORE it is settled
    const settleOut = settleDebtRow(data.row);
    try{ if(settleOut && settleOut.ok === true && settleWho && typeof debtNotifyFriend_ === "function") debtNotifyFriend_(verified, settleWho, "settled", {}); }catch(ignoreNotify){}
    return jsonResponse(settleOut);
  }

  if(data.action === "recordDebtPayment"){
    const payWho = debtPersonOfRow_(data.row);
    const payOut = applyDebtPayment(data.row, data.amount);
    try{ if(payOut && payOut.ok === true && payWho && typeof debtNotifyFriend_ === "function") debtNotifyFriend_(verified, payWho, "payment", { amount: data.amount, settled: payOut.settled === true }); }catch(ignoreNotify){}
    return jsonResponse(payOut);
  }

  // ── Savings v2 (Goals-based engine, backend/savingsGoals.js) ──
  // The old 4-pot actions (getSavings/logSaving/logCCBuffer/
  // addWishlistItem/markWishlistPurchased) were removed 2026-08-12 —
  // index.html only ever called these new actions, confirmed by
  // checking every "action:" string the frontend sends. See CLAUDE.md's
  // backend cleanup entry and docs/features/savings-v2.md.
  // See docs/features/savings-v2.md.

  if(data.action === "getSavingsGoals"){
    return jsonResponse({ ok:true, savings: getSavingsBreakdown() });
  }

  if(data.action === "previewSavingsSplit"){
    return jsonResponse(previewAutoSplit(data.amount));
  }

  if(data.action === "saveSavingsAuto"){
    return jsonResponse(saveAutoSplit(data.amount, data.note));
  }

  if(data.action === "saveSavingsManual"){
    return jsonResponse(saveManualSplit(data.amount, data.rows, data.note));
  }

  if(data.action === "withdrawSavings"){
    return jsonResponse(withdrawSaving(data.bucket, data.amount, data.note));
  }

  if(data.action === "updateSavingsEntry"){
    return jsonResponse(updateSavingsEntry(data.row, data.amount, data.note, data.destination));
  }

  if(data.action === "deleteSavingsEntry"){
    return jsonResponse(deleteSavingsEntry(data.row));
  }

  if(data.action === "addSavingsGoal"){
    return jsonResponse(addGoal(data.name, data.type, data.target, data.targetDate));
  }

  if(data.action === "updateSavingsGoal"){
    return jsonResponse(updateGoal(data.row, data.target, data.targetDate));
  }

  if(data.action === "setPrioritySavingsGoal"){
    return jsonResponse(setPriorityGoal(data.row));
  }

  if(data.action === "markSavingsGoalDone"){
    return jsonResponse(markGoalDone(data.row));
  }

  if(data.action === "purchaseSavingsGoal"){
    return jsonResponse(purchaseGoal(data.row, data.name, data.amount));
  }

  if(data.action === "getInvestments"){
    return jsonResponse({ ok:true, investments: getInvestmentsData() });
  }

  // ── Investment Instruments (added 2026-08-11, backend/investmentInstruments.js) ──
  // A fixed, named list of the user's real investments — replaces the
  // old free-typed "Type" string, see that file's header comment.

  if(data.action === "getInvestmentInstruments"){
    return jsonResponse({ ok:true, ...getInvestmentInstrumentsList() });
  }

  if(data.action === "addInvestmentInstrument"){
    return jsonResponse(addInvestmentInstrument(data.name, data.category));
  }

  if(data.action === "logInvestment"){
    return jsonResponse(logInvestmentFromApp(data.amount, data.instrumentName, { date: data.date, note: data.note, force: data.force === true }));
  }

  // ── Investments tab makeover (2026-10-17, backend/investmentInstruments.js) ──
  if(data.action === "saveInvestmentHolding"){
    return jsonResponse(saveInvestmentHolding(data));
  }

  if(data.action === "recordInvestmentSale"){
    return jsonResponse(recordInvestmentSale(data.name, data.amount, data.date, data.note));
  }

  if(data.action === "deleteInvestmentEntry"){
    return jsonResponse(deleteInvestmentEntry(data.row, data.name, data.amount));
  }

  if(data.action === "removeInvestmentHolding"){
    return jsonResponse(removeInvestmentHolding(data.name));
  }

  if(data.action === "startInvestmentsFresh"){
    return jsonResponse(startInvestmentsFresh(data.confirm));
  }

  if(data.action === "updateInvestment"){
    return jsonResponse(updateInvestmentEntry(data.row, data.instrumentName, data.amount, data.expectName, data.expectAmount));
  }

  if(data.action === "getCash"){
    return jsonResponse({ ok:true, cash: getCashData() });
  }

  if(data.action === "addManualTransaction"){
    return jsonResponse(typeof addManualTransaction_ === "function" ? addManualTransaction_(data) : { ok: false, error: "Not available." });
  }

  if(data.action === "addCashEntry"){
    return jsonResponse(addCashEntryFromApp(data.type, data.amount, data.note, data.category, data.needWantSaving));
  }

  if(data.action === "deleteCashEntry"){
    return jsonResponse(deleteCashEntry(data.row, data.type, data.amount));
  }

  if(data.action === "updateCashEntry"){
    return jsonResponse(updateCashEntry(data.row, data.type, data.amount, data.note, data.category, data.needWantSaving));
  }

  if(data.action === "registerPushToken"){
    return jsonResponse(registerPushToken(data.token));
  }

  if(data.action === "getDashboard"){
    return jsonResponse({ ok:true, dashboard: getDashboardData() });
  }

  if(data.action === "reconcileStatement"){
    return jsonResponse(reconcileStatementPreview(data.fileBase64, data.fileName, data.rows));
  }

  // Added 2026-08-25 — same idea as reconcileStatement above, but for a
  // credit card statement instead of a bank statement. See Recon.js's
  // reconcileCreditCardStatementPreview comment for why this is a
  // separate action rather than a branch inside the bank one.
  if(data.action === "reconcileCreditCardStatement"){
    return jsonResponse(reconcileCreditCardStatementPreview(data.fileBase64, data.fileName, data.statementText, data.rows));
  }

  if(data.action === "insertReconciledTransactions"){
    return jsonResponse(insertReconciledTransactions(data.transactions, data.source));
  }

  // Added 2026-08-25 — fixes an existing transaction's Mode when a
  // credit card statement reconcile finds it was logged under the wrong
  // one (e.g. a UPI RuPay card purchase made over UPI rails, logged as
  // Mode "upi" instead of "card ..."). See previewReconciliation's
  // wrongMode comment in Recon.js.
  if(data.action === "fixCreditCardTransactionMode"){
    return jsonResponse(fixTransactionMode(data.row, data.mode, data.fp));
  }

  if(data.action === "getSettings"){
    return jsonResponse({ ok:true, settings: getSettings() });
  }

  if(data.action === "updateSettings"){
    return jsonResponse(updateSettings(data.settings));
  }

  // Added 2026-12-11: money that cleared a card bill without leaving the bank (CRED coins/cashback, a reward voucher).
  if(data.action === "addCardBillCredit"){
    return jsonResponse(addCardBillCredit(data.amount, data.note));
  }

  if(data.action === "saveRunwayBalance"){
    return jsonResponse(saveRunwayBalance(data.amount));
  }

  if(data.action === "getTransactionHistory"){
    return jsonResponse({ ok:true, ...getTransactionHistory(data.offset, data.limit, { filter: data.filter, query: data.query, month: data.month }), knownDebtPeople: getKnownDebtPeople() });
  }

  // ── Planner (Phase 1, added 2026-08-18, backend/planner.js) ──
  // Per-category monthly spend targets, with a suggested amount and
  // actual-spend tracking. See docs/features/planner.md.

  if(data.action === "getPlannerData"){
    return jsonResponse({ ok:true, planner: getPlannerData(data.month) });
  }

  if(data.action === "saveBudgets"){
    return jsonResponse(saveBudgets(data.month, data.budgets, data.income, data.fixedObligations));
  }

  return jsonResponse({ ok:false, error:"Unknown action." });

  }catch(err){
    logAI("PWA_REQUEST_ERROR", (data.action || "unknown") + ": " + err.toString());
    try{ if(typeof adminRecordServerError_ === "function") adminRecordServerError_(data.action, verified && verified.email, err); }catch(ignoreAdmin){}   // admin counters (adminStats.js); cleaned text only
    return jsonResponse({ ok:false, error: "Something went wrong loading this — try again in a moment. (" + err.toString() + ")" });
  }
}

// Pulls one number from each existing screen's data — reuses those
// functions directly rather than re-scanning the sheets from scratch.
function getDashboardData(){
  const now = new Date();
  const ss  = dbSs_();

  // Read Transactions and Cash ONCE here and pass them into everything
  // below, instead of each function reading its own copy fresh — this
  // single call used to read Transactions up to 4 times and Cash twice.
  // Fixed 2026-08-08, same reasoning as the SmartMemory/TypeVotes
  // batching fix in getPendingTransactions.
  const txnData  = ss.getSheetByName("Transactions").getDataRange().getValues();
  const cashData = ss.getSheetByName("Cash").getDataRange().getValues();

  const today   = getTodaySummary(txnData, cashData);
  const month   = getMonthlyAnalysis(now.getFullYear(), now.getMonth() + 1, txnData, cashData);
  const cash    = getCashData(cashData);

  // Debts/Investments each read their own sheet(s) only once already —
  // no duplication to fix there, just reusing their results. (The old
  // 4-pot getSavingsData() used to be read here too — removed
  // 2026-08-12, its result was never actually shown by index.html,
  // which only ever reads full.savingsGoals below. Savings computed
  // before CC Advisor now, since CC Advisor's affordability check needs
  // the CC Buffer pot's balance, see docs/features/cc-advisor.md.)
  const debts       = getDebtsData();
  const investments = getInvestmentsData();

  // CC Buffer now lives in the new Goals-based Savings engine (see
  // savingsGoals.js / docs/features/savings-v2.md) — read once here and
  // reused both for CC Advisor's affordability check and to seed the new
  // Savings tab's own cache below (full.savingsGoals), same "read each
  // sheet once" rule the rest of this function already follows.
  const savingsGoalsData = getSavingsBreakdown();
  const ccBufferGoal     = savingsGoalsData.ccBufferGoal;
  const cc      = getCCAdvisorData(txnData, cashData, month, ccBufferGoal ? ccBufferGoal.saved : 0);
  const pending = getPendingTransactions(txnData);

  const recent = pending.slice(0, 3).map(function(t){
    return { label: t.counterparty || t.bank, amount: t.amount };
  });

  return {
    todaySpend:   today.total,
    monthSpend:   month.totalDebit,
    pendingCount: pending.length,
    cashBalance:  cash.balance,
    ccUsagePct:   cc.usagePct,
    debtsNet:     debts.netPosition,
    recent:       recent,
    // Home's "money lasts until..." card (runway.js); null if it could not be worked out
    runway:       (typeof buildRunwayForDashboard_ === "function") ? buildRunwayForDashboard_(txnData, month, cc) : null,
    // The 5 newest real transactions for Home's "Latest" list (newest first)
    latest:       (typeof buildLatestForDashboard_ === "function") ? buildLatestForDashboard_(txnData) : [],
    // Home makeover extras (added 2026-10-18); null if it could not be worked out
    homeExtra:    buildHomeExtra_(now, today, month, txnData, cashData, ss),

    // Full data for every tab, so the PWA can seed each tab's own cache
    // from this one call — opening any of them afterward is then instant,
    // no extra network round-trip needed. See index.html's loadDashboard.
    full: {
      today:       today,
      month:       month,
      cash:        cash,
      cc:          cc,
      debts:       debts,
      savingsGoals: savingsGoalsData,
      investments: investments,
      pending:     pending,
      // Need/Want/Saving auto-fill table (noteWordModel.js); the app does the lookup live.
      noteWordModel: buildNoteTypeModel_(txnData)
    }
  };
}

// Home screen extras: todayCount, usualDay, last7, prevSamePoint, watch.
// Reuses the numbers getTodaySummary/getMonthlyAnalysis already worked out (so every
// exclusion rule is theirs, not copied). Any failure -> that piece is null/[] and, if
// everything fails, the whole thing is null. Never throws.
// "Today" = India date via Session.getScriptTimeZone() (Cloud Functions shim also says
// Asia/Kolkata). The per-day split inside getMonthlyAnalysis uses Date#getDate() of the
// server's own clock, same as the Analysis screen, so both always agree with each other.
function buildHomeExtra_(now, today, month, txnData, cashData, ss){
  try{
    const tz = Session.getScriptTimeZone();
    const ymd = Utilities.formatDate(now, tz, "yyyy-MM-dd").split("-").map(Number);
    const ty = ymd[0], tm = ymd[1], td = ymd[2];

    const monthCache = {};
    monthCache[ty + "-" + tm] = (month && month.detail && month.detail.daily) ? month.detail.daily : null;
    // Same days with Bills left out, for the "usual day" comparison only.
    const evCache = {};
    evCache[ty + "-" + tm] = (month && month.detail && month.detail.dailyEveryday) ? month.detail.dailyEveryday : null;
    const detailsOf = function(y, m){
      const k = y + "-" + m;
      if(!monthCache.hasOwnProperty(k) || monthCache[k] === null || !evCache[k]){
        let det = null;
        try{ det = getMonthlyAnalysis(y, m, txnData, cashData, { skipSaved: true }).detail; }catch(e){ det = null; }
        monthCache[k] = det ? det.daily : null;
        evCache[k] = det ? (det.dailyEveryday || null) : null;
      }
    };
    const dailyOf = function(y, m){ detailsOf(y, m); return monthCache[y + "-" + m]; };
    const dailyEverydayOf = function(y, m){ detailsOf(y, m); return evCache[y + "-" + m]; };
    // Spend on one calendar day, Bills left out (today = today's total minus today's Bills).
    const todayBills = (today.categories || []).reduce(function(s, c){ return s + (isLumpyBillCategory_(c.category) ? (Number(c.amount) || 0) : 0); }, 0);
    const everydaySpendOn = function(utcMs){
      const dt = new Date(utcMs);
      const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate();
      if(y === ty && m === tm && d === td) return Math.max(0, (Number(today.total) || 0) - todayBills);
      const arr = dailyEverydayOf(y, m);
      if(!arr) throw new Error("no daily data");
      return Number(arr[d - 1]) || 0;
    };
    // Spend on one calendar day (today uses getTodaySummary's own total).
    const spendOn = function(utcMs){
      const dt = new Date(utcMs);
      const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate();
      if(y === ty && m === tm && d === td) return Number(today.total) || 0;
      const arr = dailyOf(y, m);
      if(!arr) throw new Error("no daily data");
      return Number(arr[d - 1]) || 0;
    };
    const todayMs = Date.UTC(ty, tm - 1, td);
    const DAY = 86400000;

    const out = { todayCount: null, usualDay: null, todayEveryday: null, last7: null, prevSamePoint: null, watch: [] };
    // Today without Bills: this, not the full total, is what gets compared with the usual day.
    try{ out.todayEveryday = Math.round(Math.max(0, (Number(today.total) || 0) - todayBills) * 100) / 100; }catch(e){}

    try{ out.todayCount = (Number(today.transactionCount) || 0) + (Number(today.cashCount) || 0); }catch(e){}

    try{
      const names = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
      const arr = [];
      for(let k = 6; k >= 0; k--){
        const ms = todayMs - k * DAY;
        const dt = new Date(ms);
        arr.push({
          label: names[dt.getUTCDay()],
          date:  dt.getUTCFullYear() + "-" + String(dt.getUTCMonth() + 1).padStart(2, "0") + "-" + String(dt.getUTCDate()).padStart(2, "0"),
          amount: Math.round(spendOn(ms) * 100) / 100
        });
      }
      out.last7 = arr;
    }catch(e){ out.last7 = null; }

    try{
      // earliest dated row anywhere (bank or cash) = how much history there is
      let earliest = Infinity;
      for(let i = 1; i < txnData.length; i++){
        if(!txnData[i][0] || isEmptyTransactionRow_(txnData[i])) continue;
        const t = new Date(txnData[i][0]).getTime();
        if(!isNaN(t) && t < earliest) earliest = t;
      }
      for(let i = 1; i < cashData.length; i++){
        if(!cashData[i][1]) continue;
        const t = new Date(cashData[i][1]).getTime();
        if(!isNaN(t) && t < earliest) earliest = t;
      }
      if(earliest !== Infinity){
        const e = Utilities.formatDate(new Date(earliest), tz, "yyyy-MM-dd").split("-").map(Number);
        const historyDays = Math.round((todayMs - Date.UTC(e[0], e[1] - 1, e[2])) / DAY);
        if(historyDays >= 7){
          let sum = 0;
          for(let k = 1; k <= 28; k++) sum += everydaySpendOn(todayMs - k * DAY);
          out.usualDay = Math.round(sum / 28 * 100) / 100;
        }
      }
    }catch(e){ out.usualDay = null; }

    try{
      const py = tm === 1 ? ty - 1 : ty;
      const pm = tm === 1 ? 12 : tm - 1;
      const prev = dailyOf(py, pm);
      if(prev){
        let all = 0, upTo = 0;
        for(let d = 1; d <= prev.length; d++){
          all += Number(prev[d - 1]) || 0;
          if(d <= td) upTo += Number(prev[d - 1]) || 0;
        }
        out.prevSamePoint = all > 0 ? Math.round(upTo * 100) / 100 : null;
      }
    }catch(e){ out.prevSamePoint = null; }

    try{
      const bsheet = ss ? ss.getSheetByName("Budgets") : null;   // not getBudgetsSheet_: that would create the sheet
      if(bsheet){
        const saved = getSavedBudgetsForMonth_(formatPlannerMonth_(ty, tm), bsheet.getDataRange().getValues());
        const actualBy = {};
        ((month && month.categories) || []).forEach(function(c){ actualBy[c.category] = Number(c.amount) || 0; });
        const list = [];
        Object.keys(saved).forEach(function(cat){
          if(cat.charAt(0) === "_") return;   // pseudo-rows (income / fixed obligations)
          const m = saved[cat];
          const target = (m.hasOwnProperty("Need") || m.hasOwnProperty("Want"))
            ? (Number(m.Need) || 0) + (Number(m.Want) || 0)
            : (Number(m[""]) || 0);
          if(!(target > 0)) return;
          const actual = actualBy[cat] || 0;
          if(actual / target >= 0.85) list.push({ category: cat, target: target, actual: actual });
        });
        list.sort(function(a, b){ return (b.actual / b.target) - (a.actual / a.target); });
        out.watch = list.slice(0, 3);
      }
    }catch(e){ out.watch = []; }

    return out;
  }catch(err){
    return null;
  }
}

// Remembers your phone's push "address" so Apps Script knows where to
// send notifications later (Stage 8d). Single-user app, so one saved
// value is enough — same place BOT_TOKEN/CHAT_ID already live.
function registerPushToken(token){
  try{
    dbProps_().setProperty("PWA_PUSH_TOKEN", token);   // per person (v2db.js); global Script Properties until a person is flipped
    return { ok: true };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// Same balance/today-spend logic as sendCashBalance() and sendTodayCash()
// in cash.js, combined into one call, plus a short recent-entries list.
// cashData is optional — pass an already-read Cash sheet's values to skip
// re-reading it (see getDashboardData, which reads Cash once and reuses
// it here and in getTodaySummary/getMonthlyAnalysis instead of each of
// them reading it fresh).
function getCashData(cashData){
  const data = cashData || dbSs_().getSheetByName("Cash").getDataRange().getValues();

  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");

  let balance    = 0;
  let todaySpend = 0;
  let recent     = [];

  // Cash tab makeover (2026-10-19): month totals, the last 7 days, the top
  // category and a 30-day daily average, worked out over ALL rows (not just
  // the 60 shown), so the summary card is right even on a busy month.
  const tz        = Session.getScriptTimeZone();
  const nowMs     = Date.now();
  const monthKey  = today.slice(0, 7);
  const dayKey    = function(ms){ return Utilities.formatDate(new Date(ms), tz, "yyyy-MM-dd"); };
  const last7Keys = [];
  for(let k = 6; k >= 0; k--) last7Keys.push(dayKey(nowMs - k * 86400000));
  const last7     = [0, 0, 0, 0, 0, 0, 0];
  let monthSpent = 0, monthIn = 0, spend30 = 0;
  const monthByCat = {};
  const cutoff30  = dayKey(nowMs - 29 * 86400000);

  for(let i = 1; i < data.length; i++){
    const type     = (data[i][3] || "").toString().toLowerCase();
    const amount   = Number(data[i][4]) || 0;
    const note     = (data[i][5] || "").toString().trim();
    const category = (data[i][6] || "").toString().trim();
    const rawDate  = data[i][1];
    const needWantSaving = (data[i][10] || "").toString().trim() || null; // column K

    if(!type && !amount) continue; // an entry removed from the app (emptied row)

    if(type === "debit")  balance -= amount;
    if(type === "credit") balance += amount;

    if(rawDate){
      const d = Utilities.formatDate(new Date(rawDate), Session.getScriptTimeZone(), "yyyy-MM-dd");
      if(d === today && type === "debit") todaySpend += amount;

      if(d.slice(0, 7) === monthKey){
        if(type === "debit"){
          monthSpent += amount;
          const cn = category || "Other";
          monthByCat[cn] = (monthByCat[cn] || 0) + amount;
        }
        if(type === "credit") monthIn += amount;
      }
      if(type === "debit"){
        const at = last7Keys.indexOf(d);
        if(at !== -1) last7[at] += amount;
        if(d >= cutoff30) spend30 += amount;
      }
    }

    recent.push({
      row:            i + 1,
      iso:            rawDate ? Utilities.formatDate(new Date(rawDate), Session.getScriptTimeZone(), "yyyy-MM-dd") : "",
      date:           rawDate ? Utilities.formatDate(new Date(rawDate), Session.getScriptTimeZone(), "dd MMM") : "",
      type:           type,
      amount:         amount,
      note:           note,
      category:       category,
      needWantSaving: needWantSaving
    });
  }

  recent = recent.reverse().slice(0, 60); // newest first, last 60 (was 10 before the 2026-10-19 Cash makeover, which groups them by day)

  let topCategory = "", topCategoryAmt = 0;
  Object.keys(monthByCat).forEach(function(cn){
    if(monthByCat[cn] > topCategoryAmt){ topCategory = cn; topCategoryAmt = monthByCat[cn]; }
  });

  return {
    balance: balance, todaySpend: todaySpend, recent: recent,
    stats: {
      monthSpent: monthSpent, monthIn: monthIn, last7: last7,
      topCategory: topCategory, topCategoryAmt: topCategoryAmt,
      avgDaily: Math.round(spend30 / 30)
    }
  };
}

// Writes one cash entry directly (structured fields, not free-text parsing
// like Telegram's processCashEntry — same reasoning as the other forms).
// Source is "PWA" instead of "Telegram" so entries are still traceable.
//
// needWantSaving (added 2026-08-10): cash has no bank-parsed counterparty
// to key merchant learning on, unlike Transactions — so the cash NOTE
// itself stands in for "counterparty" wherever TypeVotes needs a key
// (e.g. writing "auto" every time for cash rickshaw rides behaves like a
// recurring merchant would). This reuses isLendingTransfer/recordTypeVote
// as-is, no parallel system needed. Column K (index 10) stores the
// actual chosen type for this specific entry, same role Transactions'
// column Q plays — never gated behind counterparty existing (see
// docs/features/need-want-saving.md for why that was a real bug there).
function addCashEntryFromApp(type, amount, note, category, needWantSaving){
  try{
    const sheet = dbSs_().getSheetByName("Cash");
    const now = new Date();
    const cleanNote = note || "";

    const typeToSave = (needWantSaving && !isLendingTransfer(cleanNote, cleanNote)) ? needWantSaving : "";

    sheet.appendRow([
      "",
      now,
      now,
      type,
      amount,
      cleanNote,
      category || "",
      "PWA",
      "",
      now,
      typeToSave
    ]);

    if(typeToSave && cleanNote){
      recordTypeVote(cleanNote, Number(amount) || 0, typeToSave);
    }

    return { ok: true };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// Fixes a past cash entry — added 2026-08-10. Cash previously had no way
// to correct a mistake (wrong amount, category, or type) short of
// editing the Sheet directly, unlike Transactions (which has History).
// Deliberately does NOT call handleCategoryCorrection — Cash has never
// fed SmartMemory (category is always picked manually there, same rule
// that already applies to first-time cash entries; see CLAUDE.md's
// SmartMemory pollution incident for why that boundary matters).
function updateCashEntry(row, type, amount, note, category, needWantSaving){
  try{
    const sheet = dbSs_().getSheetByName("Cash");

    if(!Number.isInteger(row) || row < 2 || row > sheet.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }
    if(!amount || Number(amount) <= 0){
      return { ok:false, error:"Enter a valid amount." };
    }

    const cleanNote = note || "";
    const typeToSave = (needWantSaving && !isLendingTransfer(cleanNote, cleanNote)) ? needWantSaving : "";

    sheet.getRange(row, 4).setValue(type);              // column D
    sheet.getRange(row, 5).setValue(Number(amount));    // column E
    sheet.getRange(row, 6).setValue(cleanNote);          // column F
    sheet.getRange(row, 7).setValue(category || "");     // column G
    sheet.getRange(row, 11).setValue(typeToSave);         // column K

    if(typeToSave && cleanNote){
      recordTypeVote(cleanNote, Number(amount) || 0, typeToSave);
    }

    return { ok: true, typeRequested: !!needWantSaving, typeSaved: !!typeToSave };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// Removes a cash entry (2026-10-19). The row is EMPTIED in place, never deleted:
// deleting a Sheet row would shift every row below it, and a card still open on
// another screen would then save onto the wrong entry (same reason spam-marking
// clears in place). Every Cash reader already ignores a row with no date/type/amount.
// The app also sends the entry's type and amount; if the row no longer holds that
// entry (it moved or was already removed) nothing is touched.
function deleteCashEntry(row, type, amount){
  try{
    const sheet = dbSs_().getSheetByName("Cash");
    if(!Number.isInteger(row) || row < 2 || row > sheet.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }
    const cur = sheet.getRange(row, 1, 1, 11).getValues()[0];
    const curType = (cur[3] || "").toString().toLowerCase();
    if(!curType || curType !== (type || "").toString().toLowerCase() || Number(cur[4]) !== Number(amount)){
      return { ok:false, stale:true, error:"That entry has changed. Pull to refresh and try again." };
    }
    for(let c = 1; c <= 11; c++) sheet.getRange(row, c).setValue("");
    return { ok:true };
  }catch(err){
    return { ok:false, error: err.toString() };
  }
}

// Same data as sendInvestmentDashboard() in SavingsAdvisor.js, returned
// as plain data instead of a Telegram message.
//
// Groups by exact string match on column B (Type) — this only stays
// correct now because EVERY write path (logInvestmentFromApp,
// updateInvestmentEntry, the note-match auto-log via autoLogInvestment)
// validates its instrument name against InvestmentInstruments first
// (see investmentInstruments.js), so the same fund can never end up
// split across two slightly-different spellings again.
function getInvestmentsData(){
  const investSheet = dbSs_().getSheetByName("Investments");
  const data = investSheet.getDataRange().getValues();

  // Name -> Category (SIP / One-time Fund / Stock / Gold), so the
  // frontend can group/label the breakdown into sections without a
  // second round trip. Small, natural addition now that every Type
  // string is guaranteed to be a real InvestmentInstruments name.
  const instrumentCategories = getInstrumentCategoryMap_();

  let typeTotals = {};
  let total = 0;

  for(let i = 1; i < data.length; i++){
    const type   = (data[i][1] || "Other").toString().trim();
    const amount = Number(data[i][2]) || 0;
    if(!amount) continue;
    typeTotals[type] = (typeTotals[type] || 0) + amount;
    total += amount;
  }

  const breakdown = Object.entries(typeTotals)
    .sort(function(a, b){ return b[1] - a[1]; })
    .map(function(e){ return { type: e[0], amount: e[1], category: instrumentCategories[e[0]] || null }; });

  // row is tracked from the ORIGINAL sheet position, before the sort
  // below reorders everything by date — without this, editing an entry
  // later would have no reliable way to know which sheet row it came
  // from. Found missing during a full-app review 2026-08-10.
  const recent = data
    .map(function(r, idx){ return { row: idx + 1, rawDate: r[0], type: r[1], amount: Number(r[2]) || 0 }; })
    .slice(1)
    .filter(function(r){ return r.rawDate && r.amount; })
    .sort(function(a, b){ return new Date(b.rawDate) - new Date(a.rawDate); })
    .slice(0, 5)
    .map(function(r){
      return {
        row:    r.row,
        date:   Utilities.formatDate(new Date(r.rawDate), Session.getScriptTimeZone(), "dd MMM"),
        type:   r.type,
        amount: r.amount
      };
    });

  // The redesigned tab's figures (investmentsOverview.js). If they ever fail, the old fields above still come back.
  let overview = null;
  try{ overview = getInvestmentsOverview_(); }
  catch(err){ logAI("INVESTMENTS_OVERVIEW_ERROR", err.toString()); }

  return { total: total, breakdown: breakdown, recent: recent, overview: overview };
}

// (logInvestmentFromApp now lives in investmentsOverview.js: it also takes a date, a note and a "same amount again?" check.)

// Fixes a past investment entry's instrument/amount — added 2026-08-10,
// updated 2026-08-11 to validate instrumentName against
// InvestmentInstruments the same way logInvestmentFromApp does, so an
// edit can never reintroduce a stray free-typed spelling.
function updateInvestmentEntry(row, instrumentName, amount, expectName, expectAmount){
  try{
    const investSheet = dbSs_().getSheetByName("Investments");

    if(!Number.isInteger(row) || row < 2 || row > investSheet.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }
    // New screen sends what it was looking at; a changed row (another device deleted or moved things) is refused.
    if(expectName !== undefined && expectName !== null){
      const cur = investSheet.getRange(row, 2, 1, 2).getValues()[0];
      if((cur[0] || "").toString().trim() !== (expectName || "").toString().trim() || Math.abs((Number(cur[1]) || 0) - Number(expectAmount)) > 0.005){
        return { ok:false, stale:true, error:"That entry changed. Reopen the holding and try again." };
      }
    }
    if(!amount || Number(amount) <= 0){
      return { ok:false, error:"Enter a valid amount." };
    }
    const validation = validateInvestmentInstrumentName_(instrumentName);
    if(!validation.ok) return validation;

    investSheet.getRange(row, 2).setValue(validation.name);  // column B
    investSheet.getRange(row, 3).setValue(Number(amount));   // column C

    return { ok: true };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// ONE-TIME MANUAL UTILITY (2026-08-11) — no longer needed for its
// original purpose (deciding how to migrate — that's done, see
// migrateInvestmentsToNamedInstruments() in investmentInstruments.js),
// but left in place since it's still a harmless, useful read-only
// snapshot of whatever is currently in the Investments sheet. Run by
// hand from the Apps Script editor (select this function, Run, then
// View > Logs).
function auditInvestmentsSheet(){
  const investSheet = dbSs_().getSheetByName("Investments");
  const data = investSheet.getDataRange().getValues();

  Logger.log("Investments sheet — " + (data.length - 1) + " row(s):");
  for(let i = 1; i < data.length; i++){
    const row = data[i];
    Logger.log(
      "Row " + (i + 1) + ": " +
      "date=" + row[0] + " | type=\"" + row[1] + "\" | amount=" + row[2] +
      " | note=\"" + (row[3] || "") + "\""
    );
  }
}

// The old 4-pot Savings functions that used to live here — getSavingsData(),
// logSavingFromApp(), logCCBufferSaving(), addWishlistItemFromApp(),
// markWishlistPurchasedFromApp() — were removed 2026-08-12. They were
// superseded by the Goals-based Savings engine (backend/savingsGoals.js)
// on 2026-08-11; confirmed (by checking every "action:" string index.html
// sends, and by checking getDashboardData() below, which also used to call
// getSavingsData() but never actually used its result) that nothing live
// called them anymore. Full detail: CLAUDE.md's backend cleanup entry and
// docs/features/savings-v2.md. The Telegram-era equivalents these reused
// (getSavingsTotals/getSplitRule/getStageLabel in SavingsAdvisor.js) were
// deliberately left alone — they're still used by the old Telegram bot
// code, which is currently switched off but kept working on purpose in
// case it's ever turned back on.

// Same logic as sendDebtDashboard() in DebtAdvisor.js, but returns plain
// data instead of a Telegram message.
function getDebtsData(){
  const debtSheet = dbSs_().getSheetByName("Debts");
  const data  = debtSheet.getDataRange().getValues();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  let debts = [];
  let totalYouOwe  = 0;
  let totalTheyOwe = 0;

  for(let i = 1; i < data.length; i++){
    const person  = (data[i][1] || "").toString().trim();
    const type    = (data[i][2] || "").toString().trim().toUpperCase();
    const amount  = Number(data[i][3]) || 0;
    const note    = (data[i][4] || "").toString().trim();
    const dueDate = data[i][5];
    const status  = (data[i][6] || "Pending").toString().trim();

    if(!person || !amount || status === "Settled") continue;

    let daysUntilDue = null;
    let isOverdue    = false;
    let dueSoon      = false;

    if(dueDate){
      const due = new Date(dueDate);
      due.setHours(0, 0, 0, 0);
      daysUntilDue = Math.ceil((due - today) / 86400000);
      isOverdue    = daysUntilDue < 0;
      dueSoon      = daysUntilDue >= 0 && daysUntilDue <= 7;
    }

    debts.push({
      row: i + 1,
      person: person,
      type: type,
      amount: amount,
      note: note,
      dueDate: dueDate ? Utilities.formatDate(new Date(dueDate), Session.getScriptTimeZone(), "dd MMM yyyy") : "",
      daysUntilDue: daysUntilDue,
      isOverdue: isOverdue,
      dueSoon: dueSoon
    });

    if(type === "BORROWED") totalYouOwe += amount;
    else if(type === "LENT" || type === "SPLIT") totalTheyOwe += amount;
  }

  return {
    debts: debts,
    totalYouOwe:  totalYouOwe,
    totalTheyOwe: totalTheyOwe,
    netPosition:  totalTheyOwe - totalYouOwe
  };
}

// Adds a new debt entry from the PWA's form (no AI parsing — plain fields)
// The person named on one Debts row (for the notification above), or "" if it cannot be read. Never throws.
function debtPersonOfRow_(row){
  try{
    const sh = dbSs_().getSheetByName("Debts");
    if(!Number.isInteger(row) || row < 2 || row > sh.getLastRow()) return "";
    return (sh.getRange(row, 2).getValue() || "").toString().trim();
  }catch(err){ return ""; }
}

function addDebtEntryFromApp(person, type, amount, note, dueDate){
  try{
    const debtSheet = dbSs_().getSheetByName("Debts");
    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");

    debtSheet.appendRow([
      today,
      person,
      type,
      amount,
      note || "",
      dueDate || "",
      "Pending",
      ""
    ]);

    return { ok: true };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// Marks one debt row as fully settled
//
// Added 2026-09-21 — also logs this as a real payment (DebtPayments,
// DebtAdvisor.js) and pushes an updated payoff/collection trajectory,
// same as a partial payment below. A full settlement means "whatever
// was still outstanding just got paid off in one go" — so the amount
// still sitting in column D right before it flips to Settled IS the
// real payment amount for trajectory purposes. See
// docs/features/debt-trajectory.md.
function settleDebtRow(row){
  try{
    const debtSheet = dbSs_().getSheetByName("Debts");

    if(!Number.isInteger(row) || row < 2 || row > debtSheet.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }

    const person       = (debtSheet.getRange(row, 2).getValue() || "").toString().trim();
    const debtType     = (debtSheet.getRange(row, 3).getValue() || "").toString().trim().toUpperCase();
    const amount       = Number(debtSheet.getRange(row, 4).getValue()) || 0;
    const alreadySettled = (debtSheet.getRange(row, 7).getValue() || "").toString().trim() === "Settled";

    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");

    debtSheet.getRange(row, 7).setValue("Settled");
    debtSheet.getRange(row, 8).setValue(today);

    // Logging the payment + pushing the trajectory update are both
    // "extra, on top of" the real settlement above — wrapped in their
    // own try/catch (found by change-reviewer 2026-09-21) so a hiccup
    // here (e.g. creating the DebtPayments sheet for the very first
    // time) can never make this function report failure after the real
    // settlement already succeeded, which would invite a retry that
    // re-settles/double-logs the same debt. Also skipped entirely if
    // this row was ALREADY Settled before this call (a double-tap or
    // retry), so calling this twice can't log a duplicate payment or
    // send a duplicate "repaid" push.
    if(!alreadySettled && (debtType === "BORROWED" || debtType === "LENT") && amount > 0){
      try{
        logDebtPayment_(row, person, debtType, amount);
        pushDebtPaymentUpdate(debtType, person || "them", amount);
      }catch(trajectoryErr){
        logAI("DEBT_TRAJECTORY_LOG_ERROR", trajectoryErr.toString());
      }
    }

    return { ok: true };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// Records a payment against a debt — added 2026-08-10, after the user
// pointed out "Mark as Settled" only ever closes a debt fully, with no
// way to record "I only paid part of it." Reduces the debt's stored
// Amount by whatever was paid; if that would take it to zero or below
// (a full payoff, or a slight overpay), settles it instead of leaving a
// zero/negative amount sitting there. Shared by both this manual action
// AND Debts auto-linking's repayment matching (handleDebtAutoLink in
// financialEvents.js) — one function, so a partial repayment behaves
// identically whether you typed it in here or it was recognized from a
// transaction note.
// Added 2026-09-21 — also logs this real payment (DebtPayments,
// DebtAdvisor.js) and pushes an updated payoff/collection trajectory
// right after it's saved, using the debt row's own Person/Type so a
// BORROWED payment only ever pushes the BORROWED trajectory (what you
// still owe overall) and a LENT payment only ever pushes the LENT one
// (what's still owed to you) — never both. See
// docs/features/debt-trajectory.md.
function applyDebtPayment(row, amount){
  try{
    const debtSheet = dbSs_().getSheetByName("Debts");

    if(!Number.isInteger(row) || row < 2 || row > debtSheet.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }
    const paid = Number(amount);
    if(!paid || paid <= 0){
      return { ok:false, error:"Enter a valid amount." };
    }

    const person   = (debtSheet.getRange(row, 2).getValue() || "").toString().trim();
    const debtType = (debtSheet.getRange(row, 3).getValue() || "").toString().trim().toUpperCase();

    const currentAmount = Number(debtSheet.getRange(row, 4).getValue()) || 0; // column D
    const remaining = currentAmount - paid;
    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");

    let settled = false;
    if(remaining <= 0){
      debtSheet.getRange(row, 7).setValue("Settled"); // column G
      debtSheet.getRange(row, 8).setValue(today);      // column H
      settled = true;
    } else {
      debtSheet.getRange(row, 4).setValue(remaining); // reduce in place, stays Pending
    }

    // Same reasoning as settleDebtRow above: wrapped in its own
    // try/catch (found by change-reviewer 2026-09-21) so a failure here
    // can never turn a real, already-saved payment into a reported
    // failure — which would invite a retry that reduces the real
    // remaining balance a second time for the same payment.
    if(debtType === "BORROWED" || debtType === "LENT"){
      try{
        logDebtPayment_(row, person, debtType, paid);
        pushDebtPaymentUpdate(debtType, person || "them", paid);
      }catch(trajectoryErr){
        logAI("DEBT_TRAJECTORY_LOG_ERROR", trajectoryErr.toString());
      }
    }

    return settled
      ? { ok: true, settled: true, remaining: 0 }
      : { ok: true, settled: false, remaining: remaining };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// Same billing-cycle math as sendCCAdvisorReport() in CCAdvisor.js, but
// returns plain data instead of sending a Telegram message, and reads
// the limit/warn/alert values from getSettings() (settings.js) instead
// of CCAdvisor.js's hardcoded constants, so the Settings screen actually
// affects this.
//
// Rebuilt 2026-08-10 — the old version only ever tracked ONE cycle,
// whichever one "today" happens to fall inside, and called that cycle's
// close-plus-3-weeks date "Payment due." That's wrong for most of the
// month: once a cycle closes (past the 18th), the bill that's ACTUALLY
// about to be due is the one that just closed — not the brand new cycle
// that just started, whose own due date is two months away. Found while
// tracing through the date math after the user asked to double-check it
// was sound. Now tracks the "outstanding" bill (most recently closed
// cycle, checked against isCreditCardBillPayment to see if it's already
// been paid) separately from the "current," still-accumulating cycle.
// See docs/features/cc-advisor.md.
//
// txnData/cashData/monthTotals are optional — same batching reasoning
// as getCashData's comment. monthTotals ({fixedObligations, invested},
// from getMonthlyAnalysis) is passed in by getDashboardData, which
// already computes both — recomputed here only when called standalone
// (the "getCCAdvisor" action). ccBufferAmount (added 2026-08-10, the
// user's own sinking-fund idea for this exact bill) is the CC Buffer
// Savings pot's balance — real money genuinely set aside for the card,
// so it counts as "available" money in the affordability check, closing
// the blind spot where the app couldn't see money you'd already
// reserved. Also optional, same fallback pattern.
function getCCAdvisorData(txnData, cashData, monthTotals, ccBufferAmount){

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dayOfMonth = today.getDate();

  // The most recent bill-close date (18th) that is <= today.
  const closeDay = (typeof getCCCloseDay_ === "function" ? getCCCloseDay_() : 18);
  const mostRecentClose = new Date(today.getFullYear(), today.getMonth() - (dayOfMonth < closeDay ? 1 : 0), closeDay);

  // The bill that closed on mostRecentClose — the one that's actually
  // due soon (or already overdue), not a hypothetical future one.
  // Pulled from the shared getOutstandingCCCycleWindow_() (added
  // 2026-08-25) rather than recomputed here, so this can never drift
  // from what isCreditCardBillPayment's amount-match uses.
  const outstandingWindow     = getOutstandingCCCycleWindow_();
  const outstandingCycleStart = outstandingWindow.start;
  const outstandingCycleEnd   = outstandingWindow.end;
  const outstandingDueDate    = new Date(mostRecentClose.getFullYear(), mostRecentClose.getMonth() + 1, 9);

  // The cycle that's currently running, right after the one above.
  const currentCycleStart = new Date(mostRecentClose.getFullYear(), mostRecentClose.getMonth(), closeDay + 1);
  const currentCycleEnd   = new Date(mostRecentClose.getFullYear(), mostRecentClose.getMonth() + 1, closeDay);

  const data = txnData || dbSs_().getSheetByName("Transactions").getDataRange().getValues();

  const settings   = getSettings();
  const ccLimit    = settings.ccLimit;
  const ccWarnAmt  = ccLimit * settings.ccWarnPct;
  const ccAlertAmt = ccLimit * settings.ccAlertPct;

  const fmtDate = function(d){
    return Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM yyyy");
  };

  // Sums card spend within [startDate, endDate] (inclusive), plus the
  // category/card breakdowns and per-category transaction lists needed
  // for the tap-to-expand view. Shared by both the outstanding bill and
  // the current cycle so the two can never compute this differently.
  function summarizeCardSpend(startDate, endDate){
    let total = 0, txnCount = 0;
    const categoryTotals = {};
    const categoryTxns   = {};
    const cardTotals     = {};
    const allTxns        = [];
    const countedRefunds = getCountedCardRefunds_(data, startDate, endDate);

    for(let i = 1; i < data.length; i++){
      const rawDate = data[i][0];
      if(!rawDate) continue;
      const d = new Date(rawDate);
      if(d < startDate || d > endDate) continue;

      const type   = (data[i][3] || "").toString().toLowerCase();
      const mode   = (data[i][4] || "").toString().toLowerCase();
      const amount = Number(data[i][5]) || 0;
      const cat    = (data[i][13] || "Other").toString().trim();

      // Refunds put back on the card (a "credit" with a card mode) reduce the bill, exactly like on the real statement.
      // They lower the totals only; the category list and recent list still show real purchases.
      if(type === "credit" && mode.trim().startsWith("card") && amount > 0){
        if(!countedRefunds[i]) continue;   // a refund of an older cycle's charge: the statement does not lower this bill with it
        total -= amount;
        cardTotals[mode.trim()] = (cardTotals[mode.trim()] || 0) - amount;
        continue;
      }
      if(type === "debit" && mode.startsWith("card") && amount > 0){
        total += amount;
        txnCount++;
        categoryTotals[cat] = (categoryTotals[cat] || 0) + amount;
        cardTotals[mode]    = (cardTotals[mode] || 0) + amount;

        const note = (data[i][12] || "").toString().trim();
        const counterparty = (data[i][7] || "").toString().trim();
        const txn = { date: d, counterparty: counterparty, note: note, amount: amount };

        if(!categoryTxns[cat]) categoryTxns[cat] = [];
        categoryTxns[cat].push({ note: note || counterparty || "", amount: amount, date: fmtDate(d) });

        allTxns.push(txn);
      }
    }

    const cardBreakdown = Object.entries(cardTotals)
      .sort(function(a, b){ return b[1] - a[1]; })
      .map(function(e){ return { card: e[0].toUpperCase(), amount: e[1] }; });

    const topCategories = Object.entries(categoryTotals)
      .sort(function(a, b){ return b[1] - a[1]; })
      .slice(0, 6)
      .map(function(e){
        const topTxns = (categoryTxns[e[0]] || []).sort(function(a, b){ return b.amount - a.amount; }).slice(0, 5);
        return { category: e[0], amount: e[1], topTransactions: topTxns };
      });

    const recentTxns = allTxns
      .sort(function(a, b){ return b.date - a.date; })
      .slice(0, 5)
      .map(function(t){ return { date: fmtDate(t.date), counterparty: t.counterparty, note: t.note, amount: t.amount }; });

    return { total: total, txnCount: txnCount, cardBreakdown: cardBreakdown, topCategories: topCategories, recentTxns: recentTxns };
  }

  const outstandingSummary = summarizeCardSpend(outstandingCycleStart, outstandingCycleEnd);
  const currentSummary     = summarizeCardSpend(currentCycleStart, today);

  // Has the outstanding bill already been paid IN FULL? Look for every
  // real credit-card-bill-payment transaction (same detector used to
  // keep Analysis from double-counting it) any time after the bill
  // closed, and ADD UP their amounts — rather than flipping "paid" the
  // moment we see just one matching payment.
  //
  // TWO-CARD BUG FIX (2026-09-05, found by change-reviewer before this
  // went live): isCreditCardBillPayment can now match a payment against
  // just ONE card's own outstanding total (see its own comment above),
  // which is correct for keeping that payment out of spend totals — but
  // using that same "did we find at least one match" signal here was
  // wrong. With two cards (say Card A owes ₹12,000 unpaid, Card B owes
  // ₹149 just paid separately), the ₹149 payment matches Card B's own
  // total and used to flip outstandingPaid to true for the WHOLE bill,
  // even though ₹12,000 was still genuinely owed on Card A — which
  // wrongly silenced isOverdue and skipped the affordability check
  // entirely. Fixed: sum every matching payment found, and only call
  // the outstanding bill paid once that sum actually covers the full
  // outstandingSummary.total (same ₹1 rounding tolerance used
  // everywhere else in this amount-matching logic).
  let outstandingPaidTotal = 0;
  if(outstandingSummary.total > 0){
    outstandingPaidTotal = getOutstandingCCPaidTotal_(data, outstandingCycleEnd);
  }
  const outstandingPaid = outstandingSummary.total > 0 && outstandingPaidTotal >= outstandingSummary.total - 1;

  const daysUntilDue = Math.ceil((outstandingDueDate - today) / 86400000);
  const isOverdue = !outstandingPaid && outstandingSummary.total > 0 && daysUntilDue < 0;

  // Shared numbers for every "can I afford this?" check below — your
  // Cash balance, recent Income-tagged credits (no new setting needed),
  // and this month's Rent+EMI (already tracked via Financial Events).
  // Computed once, unconditionally, since both the outstanding bill
  // AND the still-open current cycle need to be checked against them.
  const cash = getCashData(cashData);
  const cashBalance = cash.balance;

  const since = new Date(today);
  since.setDate(since.getDate() - 35); // a bit over one pay cycle, covers a salary date that shifts slightly
  let recentIncome = 0;
  for(let i = 1; i < data.length; i++){
    const rawDate = data[i][0];
    if(!rawDate) continue;
    const d = new Date(rawDate);
    if(d < since || d > today) continue;
    const type = (data[i][3] || "").toString().toLowerCase();
    const cat  = (data[i][13] || "").toString().trim();
    if(type === "credit" && cat === "Income"){
      recentIncome += Number(data[i][5]) || 0;
    }
  }

  let coachMonthSpend = (monthTotals && isFinite(monthTotals.totalDebit)) ? Number(monthTotals.totalDebit) : null;
  let fixedObl = monthTotals ? monthTotals.fixedObligations : null;
  let investedActual = monthTotals ? monthTotals.invested : null;
  if(fixedObl === undefined || fixedObl === null){
    const now = new Date();
    const m = getMonthlyAnalysis(now.getFullYear(), now.getMonth() + 1, data, cashData);
    fixedObl = m.fixedObligations;
    investedActual = m.invested;
    if(coachMonthSpend === null && isFinite(m.totalDebit)) coachMonthSpend = Number(m.totalDebit);
  }

  // CC Buffer now lives in the new Goals-based Savings engine — see
  // note at the getDashboardData() call site above.
  const ccBuffer = (ccBufferAmount === undefined || ccBufferAmount === null)
    ? (function(){ const g = getSavingsBreakdown().ccBufferGoal; return g ? g.saved : 0; })()
    : ccBufferAmount;

  // Added 2026-08-10 — user's real example: invested ₹3,000 so far this
  // month, but their fixed monthly commitment is ₹9,000 (the rest comes
  // later in the month). Using only the REAL amount-so-far understated
  // what's actually committed, making the affordability check look
  // rosier than reality early in the month. Fixed by treating whichever
  // is bigger — the fixed target, or the real amount if it ever runs
  // ahead of the target (a genuine extra top-up should never be
  // undercounted either) — as "committed" for the needed-money math.
  const investedTarget = settings.monthlyInvestmentGoal;
  const investedCommitted = Math.max(investedActual, investedTarget);

  // "Can you actually pay this without it eating into next month?" —
  // same question, asked against whichever amount is passed in. Used
  // three times below: the bill that's already closed (if unpaid), what
  // the CURRENT cycle has cost so far, and what it's on track to cost
  // by the time it closes — so the warning shows up while the cycle is
  // still open, not only after the bill has already landed.
  //
  // Savings goal and Invested this month are kept as two separate lines
  // (not combined) — user flagged 2026-08-10 that they're different
  // things to them, same distinction the Savings/Investments tabs
  // already keep.
  function computeAffordability(billAmount){
    const available = cashBalance + recentIncome + ccBuffer;
    const needed = billAmount + settings.monthlyExpenses + fixedObl + investedCommitted + settings.monthlySaveGoal;
    const net = available - needed;
    return {
      cashBalance: cashBalance,
      recentIncome: recentIncome,
      ccBuffer: ccBuffer,
      available: available,
      billAmount: billAmount,
      monthlyExpenses: settings.monthlyExpenses,
      fixedObligations: fixedObl,
      invested: investedCommitted,
      investedActual: investedActual,
      investedTarget: investedTarget,
      savingsGoal: settings.monthlySaveGoal,
      needed: needed,
      net: net,
      canAfford: net >= 0
    };
  }

  const affordability = (outstandingSummary.total > 0 && !outstandingPaid)
    ? computeAffordability(outstandingSummary.total)
    : null;

  // Current, still-accumulating cycle — projection math unchanged from
  // before, just now clearly scoped to "not due yet" instead of being
  // confused with the outstanding bill.
  const daysLeft    = Math.ceil((currentCycleEnd - today) / 86400000);
  const daysInCycle = Math.ceil((currentCycleEnd - currentCycleStart) / 86400000);
  const daysElapsed = daysInCycle - daysLeft;
  const dailyAvg     = daysElapsed > 0 ? currentSummary.total / daysElapsed : 0;
  const projected    = Math.round(dailyAvg * daysInCycle);
  const projectedPct = Math.round((projected / ccLimit) * 100);

  const usagePct  = Math.round((currentSummary.total / ccLimit) * 100);
  let status = "healthy";
  if(currentSummary.total >= ccAlertAmt) status = "alert";
  else if(currentSummary.total >= ccWarnAmt) status = "warning";

  // Card Coach (cardCoach.js, added 2026-10-18): the calm "safe to put on the card" block. Best-effort - any problem leaves it null and
  // the rest of this result is exactly as before.
  let coach = null;
  try{
    if(typeof getCardCoach_ === "function"){
      const coachOutstanding = { total: outstandingSummary.total, isPaid: outstandingPaid, isOverdue: isOverdue, daysUntilDue: daysUntilDue, dueDate: outstandingDueDate };
      const gathered = cardCoachGather_(data, today, settings, coachOutstanding, coachMonthSpend);
      coach = getCardCoach_({
        txnData: data, today: today, limit: ccLimit, wantsLimitSetting: settings.cardWantsLimit, settings: settings, cashData: cashData,
        outstanding: coachOutstanding, runway: gathered.runway, obligations: gathered.obligations,
        isBillWording: isCreditCardBillWording_
      });
    }
  }catch(coachErr){ coach = null; }

  return {
    limit: ccLimit,
    coach: coach,

    outstanding: {
      amount: outstandingSummary.total,
      cycleStart: fmtDate(outstandingCycleStart),
      cycleEnd:   fmtDate(outstandingCycleEnd),
      dueDate:    fmtDate(outstandingDueDate),
      daysUntilDue: daysUntilDue,
      isOverdue: isOverdue,
      isPaid: outstandingPaid,
      // Added 2026-12-11: part-payments used to be invisible (the screen kept showing the whole bill). Now the screen can say "paid X, Y left".
      paidSoFar: Math.round(outstandingPaidTotal * 100) / 100,
      remaining: Math.max(0, Math.round((outstandingSummary.total - outstandingPaidTotal) * 100) / 100),
      cardBreakdown: outstandingSummary.cardBreakdown,
      topCategories: outstandingSummary.topCategories
    },

    affordability: affordability,

    current: {
      cycleStart: fmtDate(currentCycleStart),
      cycleEnd:   fmtDate(currentCycleEnd),
      spend: currentSummary.total,
      projected: projected,
      projectedPct: projectedPct,
      daysLeft: daysLeft,
      usagePct: usagePct,
      status: status,
      // "If this cycle ended today" vs "at this pace, by close" — both
      // checked against the same cash/income/expenses math as the
      // outstanding bill, so a risky month shows up early instead of
      // only after the bill has already landed. See computeAffordability above.
      affordabilityNow: computeAffordability(currentSummary.total),
      affordabilityProjected: computeAffordability(projected)
    },

    // Kept at the top level, same shape as before, so the Home
    // dashboard widget (which only ever cared about "this cycle,"
    // never the due-bill distinction) keeps working unchanged.
    cycleStart: fmtDate(currentCycleStart),
    cycleEnd:   fmtDate(currentCycleEnd),
    cycleSpend: currentSummary.total,
    usagePct:   usagePct,
    status:     status,
    txnCount:   currentSummary.txnCount,
    cardBreakdown: currentSummary.cardBreakdown,
    topCategories: currentSummary.topCategories,
    recentCardTxns: currentSummary.recentTxns
  };
}

// ---------------------------------------------------------------------
// Analysis "detail" (added 2026-10-18, Analysis makeover): the raw material
// for the Day-by-day chart, Top places, Your week and Biggest payments.
// Accumulated inside getMonthlyAnalysis's own debit branch, so it follows
// EXACTLY the same exclusion rules as the spend total (CC bill payments,
// wallet top-ups, loans, Rent/EMI/SIP never get in). One accumulator for
// "All" and one per Bank/Card/Wallet bucket.
// ---------------------------------------------------------------------
function analysisDetailNew_(){
  return { daily: {}, dailyEveryday: {}, merchants: {}, smallCount: 0, smallTotal: 0, top: [] };
}
// Bills (electricity, mobile, internet...) land as one lump a month. They are real spending and stay in the
// totals, but they must not make a normal day look overspent, so "day-to-day" leaves them out.
// Added 2026-11-06 after an electricity bill made Home say "over your usual day".
function isLumpyBillCategory_(category){ return (category || "").toString().trim().toLowerCase() === "bills"; }
var ANALYSIS_SMALL_PAYMENT_LIMIT_ = 100;   // "small things add up": payments under this
function analysisDetailAdd_(acc, day, placeLabel, noteLabel, category, amount, dateStr){
  acc.daily[day] = (acc.daily[day] || 0) + amount;
  if(!isLumpyBillCategory_(category)) acc.dailyEveryday[day] = (acc.dailyEveryday[day] || 0) + amount;
  const place = (placeLabel || "").toString().trim();
  if(place){
    const key = place.toLowerCase();
    if(!acc.merchants[key]) acc.merchants[key] = { name: place, amount: 0, count: 0 };
    acc.merchants[key].amount += amount;
    acc.merchants[key].count += 1;
  }
  if(amount > 0 && amount < ANALYSIS_SMALL_PAYMENT_LIMIT_){ acc.smallCount += 1; acc.smallTotal += amount; }
  acc.top.push({ label: (noteLabel || place || category || "").toString(), category: category, amount: amount, date: dateStr });
  if(acc.top.length > 40){ // keep memory small: only the biggest few ever matter
    acc.top.sort(function(a, b){ return b.amount - a.amount; });
    acc.top.length = 10;
  }
}
function finalizeAnalysisDetail_(acc, year, month){
  const daysInMonth = new Date(year, month, 0).getDate();
  const daily = [];
  for(let day = 1; day <= daysInMonth; day++){ daily.push(Math.round((acc.daily[day] || 0) * 100) / 100); }
  const dailyEveryday = [];
  for(let day = 1; day <= daysInMonth; day++){ dailyEveryday.push(Math.round((acc.dailyEveryday[day] || 0) * 100) / 100); }
  const places = Object.keys(acc.merchants).map(function(k){ return acc.merchants[k]; })
    .sort(function(a, b){ return b.amount - a.amount; }).slice(0, 8)
    .map(function(m){ return { name: m.name, amount: Math.round(m.amount * 100) / 100, count: m.count }; });
  const biggest = acc.top.slice().sort(function(a, b){ return b.amount - a.amount; }).slice(0, 5);
  return {
    daysInMonth: daysInMonth,
    daily: daily,
    dailyEveryday: dailyEveryday,   // same days, Bills left out (used for the "usual day" comparison)
    places: places,
    smallCount: acc.smallCount,
    smallTotal: Math.round(acc.smallTotal * 100) / 100,
    smallLimit: ANALYSIS_SMALL_PAYMENT_LIMIT_,
    biggest: biggest
  };
}

// Works out which payment-mode bucket a Transactions row's Mode value
// falls into, for the Analysis screen's All/Bank/Card/Wallet toggle
// (added 2026-08-17). Same "card" test already used by
// isCreditCardBillPayment/CCAdvisor.js. "Bank" is everything left over
// (upi, neft, atm, other, or blank) — deliberately not its own explicit
// list, so a new Mode value the SMS parser starts sending later still
// lands somewhere sensible instead of vanishing from every bucket.
function bucketKeyForMode(mode){
  const m = (mode || "").toString().trim().toLowerCase();
  if(m.startsWith("card")) return "card";
  if(m === "wallet") return "wallet";
  return "bank";
}

// One of these per payment-mode bucket (bank/card/wallet) — same fields
// as the "all" totals above, kept as a plain object instead of separate
// variables so the accumulation code below can update whichever bucket
// a row belongs to without a second pass over the sheet.
function freshModeBucket(){
  return {
    totalDebit: 0,
    totalCredit: 0,
    categoryTotals: {},
    categoryTxns: {},
    dailyTotals: {},
    topAmount: 0,
    topNote: "",
    typeTotals: { Need: 0, Want: 0, Saving: 0, Investment: 0 },
    untaggedTotal: 0,
    untaggedCount: 0,
    fixedObligations: 0,
    invested: 0,
    incomeItems: [],  // every credit counted in totalCredit, for the Analysis "what is in my income" panel
    detail: analysisDetailNew_()   // day-by-day / places / biggest payments (added 2026-10-18)
  };
}

// How many days to divide the month's spend by for "average per day" (2026-10-19). It used to be the number of
// days that had any spending, which made the average too high (a quiet week was ignored). Now it is every day
// that has passed: today's date number for the current month, the whole month for a finished one, 1 for a future one.
function analysisDaysCounted_(year, month){
  const now = new Date();
  const nowYear = now.getFullYear(), nowMonth = now.getMonth() + 1;
  if(year === nowYear && month === nowMonth) return Math.max(1, now.getDate());
  if(year > nowYear || (year === nowYear && month > nowMonth)) return 1;
  return new Date(year, month, 0).getDate();
}

// Turns one bucket's raw accumulators into the same response shape
// getMonthlyAnalysis already returns at the top level (categories,
// needWantSaving, etc.) — used for bank/card/wallet in `byMode` below.
function finalizeModeBucket(bucket, year, month){
  const savings = bucket.totalCredit - bucket.totalDebit;
  const days = analysisDaysCounted_(year, month);
  const avgDaily = Math.round(bucket.totalDebit / days);
  const categories = Object.entries(bucket.categoryTotals)
    .sort(function(a, b){ return b[1] - a[1]; })
    .map(function(entry){
      const topTransactions = (bucket.categoryTxns[entry[0]] || [])
        .sort(function(a, b){ return b.amount - a.amount; })
        .slice(0, 5);
      return { category: entry[0], amount: entry[1], topTransactions: topTransactions };
    });
  const taggedTotal = bucket.typeTotals.Need + bucket.typeTotals.Want + bucket.typeTotals.Saving + bucket.typeTotals.Investment;
  return {
    totalDebit:  bucket.totalDebit,
    totalCredit: bucket.totalCredit,
    savings:     savings,
    avgDaily:    avgDaily,
    topAmount:   bucket.topAmount,
    topNote:     bucket.topNote,
    categories:  categories,
    fixedObligations: bucket.fixedObligations,
    invested:         bucket.invested,
    incomeItems:      bucket.incomeItems.slice().sort(function(a, b){ return b.amount - a.amount; }),
    detail:           finalizeAnalysisDetail_(bucket.detail, year, month),
    needWantSaving: {
      need:           bucket.typeTotals.Need,
      want:           bucket.typeTotals.Want,
      saving:         bucket.typeTotals.Saving,
      investment:     bucket.typeTotals.Investment,
      untagged:       bucket.untaggedTotal,
      untaggedCount:  bucket.untaggedCount,
      taggedTotal:    taggedTotal
    }
  };
}

// Full breakdown for one month: total spend, income, savings, top expense,
// and spending by category — combining bank/UPI and cash. Also returns
// `byMode` (added 2026-08-17): the exact same breakdown, computed three
// more times from ONLY the Transactions rows in the Bank/Card/Wallet
// payment-mode bucket — never Cash, which has no payment mode — for the
// Analysis screen's All/Bank/Card/Wallet toggle. Everything above this
// note (the "all" numbers) is completely unchanged.
// txnData/cashData are optional — see getCashData's comment, same reasoning.
function getMonthlyAnalysis(year, month, txnData, cashData, opts){
  const ss = dbSs_();

  txnData  = txnData  || ss.getSheetByName("Transactions").getDataRange().getValues();
  cashData = cashData || ss.getSheetByName("Cash").getDataRange().getValues();

  let totalDebit  = 0;
  let totalCredit = 0;
  let categoryTotals = {};
  let categoryTxns   = {}; // category -> list of {note, amount, date}, so tapping a category on Analysis can show its actual top transactions
  let dailyTotals    = {};
  let topAmount = 0;
  let topNote   = "";

  // Need/Want/Saving/Investment breakdown — combines Transactions' column Q
  // and Cash's column K, both written the same way (see
  // docs/features/need-want-saving.md). "Untagged" covers debit entries
  // with nothing saved there yet (credit, Other-category, an unrecognized
  // merchant, a loan/repayment, or simply not answered yet) — tracked
  // openly rather than silently dropped, so the chart never overstates
  // how much of the month is actually accounted for.
  let typeTotals = { Need: 0, Want: 0, Saving: 0, Investment: 0 };
  let untaggedTotal = 0;
  let untaggedCount = 0;

  // Rent + confirmed EMIs vs real Investments — see financialEvents.js /
  // docs/features/financial-events.md. Kept apart from your day-to-day
  // spend total entirely, not just re-labeled.
  let fixedObligations = 0;
  let invested = 0;
  const incomeItems = []; // see freshModeBucket: lets the app show what makes up the Income figure
  const detailAll = analysisDetailNew_(); // see analysisDetailNew_ (added 2026-10-18)

  // Bank/Card/Wallet buckets — Transactions rows only, Cash never
  // contributes (see function comment above).
  const modeBuckets = { bank: freshModeBucket(), card: freshModeBucket(), wallet: freshModeBucket() };

  for(let i = 1; i < txnData.length; i++){
    const rawDate = txnData[i][0];
    if(!rawDate) continue;
    const d = new Date(rawDate);
    if(d.getFullYear() === year && (d.getMonth() + 1) === month){
      const type     = (txnData[i][3] || "").toString().toLowerCase();
      const fullAmount = Number(txnData[i][5]) || 0;   // what actually left the bank/card
      const amount   = txnMyAmount_(txnData[i]);       // YOUR share of it (a split's friend part is not your spend)
      const category = txnData[i][13] || "Other";
      const note     = txnData[i][12] || "";
      const day      = d.getDate();
      const mode     = txnData[i][4] || "";
      const reference = txnData[i][6] || "";
      const counterparty = txnData[i][7] || "";
      const financialEvent = (txnData[i][17] || "").toString().trim(); // column R

      // Which Bank/Card/Wallet bucket this specific row belongs to —
      // computed once per row, used below for both debit and credit.
      const modeBucket = modeBuckets[bucketKeyForMode(mode)];

      // "Not income" (2026-10-31): a credit the person marked as a friend's payback, a refund or a transfer from their own account is
      // not earnings, so it stays out of Income and the figures built from it. (Only a credit can carry this category.)
      if(type === "credit" && category === "Not income") continue;

      if(type === "debit" && isCreditCardBillPayment(mode, counterparty, note, fullAmount, txnData)) continue; // settling spend already counted, not new spend
      if(type === "debit" && isWalletTopUp(counterparty, reference)) continue; // money moved into your own wallet, not spent yet — the real spend gets counted separately, below, as each wallet purchase happens
      // A loan/repayment isn't spending either — you expect the money back.
      // Skipped Need/Want/Saving already, but was never actually excluded
      // from the spend total itself until now (gap flagged during the
      // Financial Events design discussion, closed 2026-08-10).
      if(type === "debit" && isLendingTransfer(counterparty, note)) continue;

      if(type === "debit" && financialEvent){
        if(financialEvent === "Rent" || financialEvent === "EMI"){
          fixedObligations += amount;
          modeBucket.fixedObligations += amount;
        } else if(financialEvent === "Investment"){
          invested += amount;
          modeBucket.invested += amount;
          // Also counts toward the Need/Want/Saving/Investment snapshot's
          // "Investment" slice — fixed 2026-08-11. Before this, a confirmed
          // SIP/Investment Financial Event was `continue`d past entirely,
          // so it added to `invested` (the separate CC Advisor/Analysis
          // "Invested this month" figure) but never to `typeTotals`, which
          // is what the Home/Analysis Need/Want/Saving bar actually reads.
          // Real example that caught this: a ₹3,000 SIP confirmed this
          // month, "Invested" correctly showed ₹3,000 elsewhere, but the
          // snapshot bar still showed Saving+Invest 0%.
          typeTotals.Investment += amount;
          modeBucket.typeTotals.Investment += amount;
        } else if(financialEvent === "Saving"){
          // Money you moved into savings (Saving button or the word "saving" in the note): not spent,
          // but it still belongs in the Need/Want/Saving chart's Saving slice. The amount itself is
          // reported as `saved` below, from the Savings screen's own entries.
          typeTotals.Saving += amount;
          modeBucket.typeTotals.Saving += amount;
        }
        continue; // not day-to-day spend — tracked as its own line, not blended into spend/category totals
      }

      if(type === "debit"){
        totalDebit += amount;
        categoryTotals[category] = (categoryTotals[category] || 0) + amount;
        dailyTotals[day] = (dailyTotals[day] || 0) + amount;
        if(amount > topAmount){ topAmount = amount; topNote = note; }

        if(!categoryTxns[category]) categoryTxns[category] = [];
        categoryTxns[category].push({
          note:   note || counterparty || "",
          amount: amount,
          date:   Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM")
        });

        const detailDate = Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM");
        analysisDetailAdd_(detailAll, day, counterparty || note, note || counterparty, category, amount, detailDate);
        analysisDetailAdd_(modeBucket.detail, day, counterparty || note, note || counterparty, category, amount, detailDate);

        const savedType = (txnData[i][16] || "").toString().trim(); // column Q
        if(typeTotals.hasOwnProperty(savedType)){
          typeTotals[savedType] += amount;
        } else {
          untaggedTotal += amount;
          untaggedCount++;
        }

        // Mirror the same row into its Bank/Card/Wallet bucket.
        modeBucket.totalDebit += amount;
        modeBucket.categoryTotals[category] = (modeBucket.categoryTotals[category] || 0) + amount;
        modeBucket.dailyTotals[day] = (modeBucket.dailyTotals[day] || 0) + amount;
        if(amount > modeBucket.topAmount){ modeBucket.topAmount = amount; modeBucket.topNote = note; }

        if(!modeBucket.categoryTxns[category]) modeBucket.categoryTxns[category] = [];
        modeBucket.categoryTxns[category].push({
          note:   note || counterparty || "",
          amount: amount,
          date:   Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM")
        });

        if(modeBucket.typeTotals.hasOwnProperty(savedType)){
          modeBucket.typeTotals[savedType] += amount;
        } else {
          modeBucket.untaggedTotal += amount;
          modeBucket.untaggedCount++;
        }
      } else if(type === "credit"){
        totalCredit += amount;
        modeBucket.totalCredit += amount;
        const incomeItem = {
          label:  (counterparty || note || "Credit").toString(),
          amount: amount,
          date:   Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM"),
          source: "bank"
        };
        incomeItems.push(incomeItem);
        modeBucket.incomeItems.push(incomeItem);
      }
    }
  }

  for(let i = 1; i < cashData.length; i++){
    const rawDate = cashData[i][1];
    if(!rawDate) continue;
    const d = new Date(rawDate);
    if(d.getFullYear() === year && (d.getMonth() + 1) === month){
      const type     = (cashData[i][3] || "").toString().toLowerCase();
      const amount   = Number(cashData[i][4]) || 0;
      const category = cashData[i][6] || "Other";
      const day      = d.getDate();

      if(type === "debit"){
        totalDebit += amount;
        categoryTotals[category] = (categoryTotals[category] || 0) + amount;
        dailyTotals[day] = (dailyTotals[day] || 0) + amount;
        if(amount > topAmount){ topAmount = amount; topNote = category || "Cash Spend"; }

        const cashNote = (cashData[i][5] || "").toString().trim();
        if(!categoryTxns[category]) categoryTxns[category] = [];
        categoryTxns[category].push({
          note:   cashNote || "Cash Spend",
          amount: amount,
          date:   Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM")
        });

        analysisDetailAdd_(detailAll, day, cashNote || "Cash", cashNote || "Cash Spend", category, amount,
          Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM"));

        const savedType = (cashData[i][10] || "").toString().trim(); // column K
        if(typeTotals.hasOwnProperty(savedType)){
          typeTotals[savedType] += amount;
        } else {
          untaggedTotal += amount;
          untaggedCount++;
        }
      } else if(type === "credit"){
        totalCredit += amount;
        incomeItems.push({
          label:  (cashData[i][5] || "").toString().trim() || "Cash received",
          amount: amount,
          date:   Utilities.formatDate(d, Session.getScriptTimeZone(), "dd MMM"),
          source: "cash"
        });
      }
    }
  }

  const savings = totalCredit - totalDebit;
  const days    = analysisDaysCounted_(year, month);
  const avgDaily = Math.round(totalDebit / days);

  // What you actually set aside this month (added 2026-10-17): the net of the Savings screen's
  // own entries dated in this month (adds minus withdrawals), in cash or bank. A saving is
  // something you DO on purpose, not whatever is left over after spending.
  let saved = 0;
  try{
    const savSheet = (opts && opts.skipSaved) ? null : ss.getSheetByName("Savings"); // the 6-month trend skips this read
    if(savSheet){
      // One shared rule (savingsGoals.js) so the Savings tab's "this month" can never disagree with this.
      saved = savingsMonthNet_(savSheet.getDataRange().getValues().slice(1), year, month);
    }
  }catch(savedErr){ saved = 0; }
  // The monthly saving goal from Settings, shown next to it ("Saved X of Y").
  let savingGoal = 0;
  try{ if(!(opts && opts.skipSaved) && typeof getSettings === "function") savingGoal = Number(getSettings().monthlySaveGoal) || 0; }catch(goalErr){ savingGoal = 0; }

  const categories = Object.entries(categoryTotals)
    .sort(function(a, b){ return b[1] - a[1]; })
    .map(function(entry){
      const topTransactions = (categoryTxns[entry[0]] || [])
        .sort(function(a, b){ return b.amount - a.amount; })
        .slice(0, 5);
      return { category: entry[0], amount: entry[1], topTransactions: topTransactions };
    });

  const taggedTotal = typeTotals.Need + typeTotals.Want + typeTotals.Saving + typeTotals.Investment;

  return {
    totalDebit:  totalDebit,
    totalCredit: totalCredit,
    savings:     savings,
    avgDaily:    avgDaily,
    topAmount:   topAmount,
    topNote:     topNote,
    categories:  categories,
    fixedObligations: fixedObligations,
    invested:         invested,
    saved:            saved,
    savingGoal:       savingGoal,
    incomeItems:      incomeItems.sort(function(a, b){ return b.amount - a.amount; }),
    detail:           finalizeAnalysisDetail_(detailAll, year, month),
    needWantSaving: {
      need:           typeTotals.Need,
      want:           typeTotals.Want,
      saving:         typeTotals.Saving,
      investment:     typeTotals.Investment,
      untagged:       untaggedTotal,
      untaggedCount:  untaggedCount,
      taggedTotal:    taggedTotal
    },

    // All/Bank/Card/Wallet toggle (added 2026-08-17) — same shape as
    // everything above, computed separately per payment-mode bucket.
    // Cash never appears here (see bucketKeyForMode's comment).
    byMode: {
      bank:   finalizeModeBucket(modeBuckets.bank, year, month),
      card:   finalizeModeBucket(modeBuckets.card, year, month),
      wallet: finalizeModeBucket(modeBuckets.wallet, year, month)
    }
  };
}

// WORDING-ONLY half of the bill-payment check (split out 2026-10-10 for
// autoSettle.js): true only when the payment's own text says it is a credit
// card bill ("credit card", "cc bill", "cc billpay", ...). It never looks at
// amounts. The silent auto-settle path uses ONLY this half - an amount that
// merely equals the outstanding bill can be a coincidence (a Rs.149
// subscription vs a Rs.149 card total), which a silent action must not act
// on. isCreditCardBillPayment below = this wording check OR the amount match,
// exactly as before.
function isCreditCardBillWording_(mode, counterparty, note){
  const m = (mode || "").toString().toLowerCase();
  if(m.startsWith("card")) return false; // an actual swipe, not a bill payment - never exclude these
  const text = ((counterparty || "") + " " + (note || "")).toLowerCase();
  if(/\bcredit card\b/.test(text) || /\bcc bill\b/.test(text) || /\bcard bill\b/.test(text) || /\bcard payment\b/.test(text)) return true;
  // "cc billpay" / "card bill pay" - the glued-together wording some bank
  // narrations use, which the phrases above miss because "billpay" has no
  // word boundary after "bill". Added 2026-10-10.
  if(/\b(cc|card)\s*bill\s*pay/.test(text)) return true;
  return false;
}

// Recognizes a transaction that's actually a CREDIT CARD BILL PAYMENT —
// money settling card swipes already counted as spend when they
// happened, not new spending. Found during a full-app review 2026-08-10:
// nothing anywhere excluded these, so every card swipe was silently
// being counted twice in "Total Spend" — once at swipe time (mode
// starts with "card"), once again when the bill got paid off (a
// separate debit row, usually via UPI/NEFT to the card issuer).
// CC Advisor itself was never affected (it only ever counted
// mode-starts-with-"card" rows), just Today/Analysis's headline totals.
//
// Confirmed 2026-08-25: the keyword check below alone isn't durable — a
// real payment via the CRED app showed up as counterparty "CRED Club
// Online", which mentions none of the phrases below, so the app still
// asked Need/Want/Saving for a bill payment. Keyword-matching the PAYMENT
// APP's name (e.g. hardcoding "cred") was considered and rejected — the
// user pays from different apps, and the same app can also be used for
// things that genuinely are spending (CRED Store, etc.), so "which app"
// is not a reliable signal either way.
//
// Fixed with a second check that doesn't care which app/wording was used
// at all: does this transaction's AMOUNT exactly match the real
// outstanding credit card bill (computed the same way CC Advisor already
// does, from actual card swipes in the most recently closed cycle)? A
// bill payment always pays the exact bill total, regardless of which app
// sends the money — this is the same "match by amount, not by name"
// approach already used for Rent/EMI/SIP payments elsewhere in this app.
// amount/txnData are optional — every call site that doesn't pass them
// just falls back to the keyword check alone, same as before.
//
// TWO-CARD FIX (2026-09-05): the user has two separate physical credit
// cards. Mode already stores which one for every swipe — "card 1264" vs
// "card 8132" (see sms-parser-backend/Code.js) — but this function used
// to add both cards' swipes into ONE combined "outstanding bill" number.
// That's fine if you pay both cards off in a single combined payment
// (still supported below), but the user often pays each card's bill
// SEPARATELY — a small ₹149 payment for the card with only one small
// charge on it never matched the big COMBINED total, so it looked like a
// brand-new purchase instead of a bill payment (double-counting that
// ₹149 in spend). Fixed by also checking each card's own outstanding
// total individually, not just the combined one — see
// getOutstandingCCBillTotalsByCard below. This deliberately does NOT try
// to figure out WHICH card a payment is for (that would need parsing a
// card number out of the payment's own narration, which isn't always
// there) — matching "does this amount equal any one card's real
// outstanding total, or the combined total of all cards" is enough to
// recognize it as a genuine bill payment either way.
function isCreditCardBillPayment(mode, counterparty, note, amount, txnData){
  const m = (mode || "").toString().toLowerCase();
  if(m.startsWith("card")) return false; // an actual swipe, not a bill payment - never exclude these
  if(isCreditCardBillWording_(mode, counterparty, note)) return true;

  if(amount != null && amount > 0){
    const perCardTotals = getOutstandingCCBillTotalsByCard(txnData);
    const cardKeys = Object.keys(perCardTotals);
    const combinedTotal = cardKeys.reduce(function(sum, key){ return sum + perCardTotals[key]; }, 0);

    // Candidates to match against: each individual card's own outstanding
    // total (covers "paid card A and card B separately"), plus the
    // combined total of every card together (covers "paid both cards off
    // in one single payment"). Exact match only (a rupee or so of slack
    // for rounding) — a "close enough" fuzzy match risks hiding a real,
    // unrelated expense that happens to land near a bill amount, which is
    // worse than occasionally missing a genuine bill payment.
    const candidates = cardKeys.map(function(key){ return perCardTotals[key]; });
    candidates.push(combinedTotal);

    for(let i = 0; i < candidates.length; i++){
      if(candidates[i] > 0 && Math.abs(amount - candidates[i]) < 1) return true;
    }
  }
  return false;
}

// The most recently CLOSED billing cycle's date window (19th of the
// month-before-last through the 18th of last month/this month) — the
// bill that's actually due soon, not the brand-new cycle still
// accumulating. Shared by getCCAdvisorData and getOutstandingCCBillTotal
// below so the two can never disagree about which cycle "outstanding"
// means — this exact date math had a real bug once already (see the
// 2026-08-10 CC Advisor rebuild note in CLAUDE.md), so it now lives in
// exactly one place.
function getOutstandingCCCycleWindow_(){
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dayOfMonth = today.getDate();
  const closeDay = (typeof getCCCloseDay_ === "function" ? getCCCloseDay_() : 18);
  const mostRecentClose = new Date(today.getFullYear(), today.getMonth() - (dayOfMonth < closeDay ? 1 : 0), closeDay);
  return {
    start: new Date(mostRecentClose.getFullYear(), mostRecentClose.getMonth() - 1, closeDay + 1),
    end:   mostRecentClose
  };
}

// Which card refunds (credits) in a billing window really lower THAT window's bill. Added 2026-12-11 after comparing with the real
// statements: HDFC lists a refund of an OLDER cycle's charge (e.g. the Rs 2 card-check charges, charged one cycle and returned the next)
// as a credit against the previous balance, not as a reduction of this cycle's purchases. So a refund only counts when this same window
// holds a purchase on the same card for the same amount (e.g. the 212 Instamart order and its 212 refund the next day).
// Returns { <data row index>: true } for the refunds that count.
function getCountedCardRefunds_(data, start, end){
  const debitsLeft = {};
  const credits = [];
  for(let i = 1; i < data.length; i++){
    const rawDate = data[i][0];
    if(!rawDate) continue;
    const d = new Date(rawDate);
    if(isNaN(d.getTime()) || d < start || d > end) continue;
    const type   = (data[i][3] || "").toString().toLowerCase();
    const mode   = (data[i][4] || "").toString().toLowerCase().trim();
    const amount = Number(data[i][5]) || 0;
    if(!mode.startsWith("card") || !(amount > 0)) continue;
    const key = mode + "|" + Math.round(amount * 100);
    if(type === "debit") debitsLeft[key] = (debitsLeft[key] || 0) + 1;
    else if(type === "credit") credits.push({ i: i, key: key });
  }
  const counted = {};
  credits.forEach(function(c){
    if(debitsLeft[c.key] > 0){ debitsLeft[c.key]--; counted[c.i] = true; }
  });
  return counted;
}

// Outstanding (most recently closed cycle) card spend, grouped PER
// DISTINCT CARD — e.g. { "card 1264": 12345, "card 8132": 149 }. Added
// 2026-09-05 as part of the two-card fix (see isCreditCardBillPayment's
// comment above): a card with zero real spend in the window is never
// included, so it can't produce a spurious ₹0 bucket that would falsely
// "match" a genuine near-zero payment.
//
// .trim() added 2026-09-05 (change-reviewer catch): grouping by the raw
// Mode string with no trimming means a stray leading/trailing space in
// a Mode value (a manual Sheet edit, or some future code path) would
// silently create a SECOND bucket for what's really the same physical
// card (e.g. "card 8132" vs "card 8132 ") — splitting one card's real
// outstanding total into two smaller ones that then never amount-match
// a real bill payment. Trimming first makes that impossible.
function getOutstandingCCBillTotalsByCard(txnData){
  const data = txnData || dbSs_().getSheetByName("Transactions").getDataRange().getValues();
  const window = getOutstandingCCCycleWindow_();
  const totals = {};
  const countedRefunds = getCountedCardRefunds_(data, window.start, window.end);
  for(let i = 1; i < data.length; i++){
    const rawDate = data[i][0];
    if(!rawDate) continue;
    const d = new Date(rawDate);
    if(d < window.start || d > window.end) continue;
    const type   = (data[i][3] || "").toString().toLowerCase();
    const mode   = (data[i][4] || "").toString().toLowerCase().trim();
    const amount = Number(data[i][5]) || 0;
    if(type === "debit" && mode.startsWith("card") && amount > 0){
      totals[mode] = (totals[mode] || 0) + amount;
    } else if(type === "credit" && mode.startsWith("card") && amount > 0 && countedRefunds[i]){
      totals[mode] = (totals[mode] || 0) - amount;   // a refund on the card lowers that card's bill
    }
  }
  // A card whose refunds cancel everything out has nothing to pay, so it must not appear as a 0 (or negative) bucket.
  Object.keys(totals).forEach(function(k){ if(!(totals[k] > 0.005)) delete totals[k]; });
  return totals;
}

// Points / cashback / vouchers used to clear part of a card bill (e.g. CRED coins): the bank never sees a payment for that part, so the
// owner records it here (the card advisor's "Paid with points or cashback" link). Stored as a small JSON list in the person's settings.
function readCardBillCredits_(){
  try{
    const raw = dbProps_().getProperty("CC_BILL_CREDITS");
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  }catch(e){ return []; }
}
// Total of the recorded credits dated after the bill closed (cycleEnd), i.e. meant for that bill.
function getCardBillCreditsAfter_(cycleEnd){
  let sum = 0;
  readCardBillCredits_().forEach(function(c){
    const d = new Date(c.date);
    if(!isNaN(d.getTime()) && d > cycleEnd && Number(c.amount) > 0) sum += Number(c.amount);
  });
  return sum;
}
function addCardBillCredit(amount, note){
  try{
    const n = Math.round(Number(amount) * 100) / 100;
    if(!isFinite(n) || n <= 0 || n > 100000) return { ok: false, error: "Enter an amount between 1 and 1,00,000." };
    const list = readCardBillCredits_();
    list.push({ date: new Date().toISOString(), amount: n, note: String(note || "").slice(0, 60) });
    dbProps_().setProperty("CC_BILL_CREDITS", JSON.stringify(list.slice(-24)));
    return { ok: true };
  }catch(err){
    return { ok: false, error: err.toString() };
  }
}

// Adds up every real credit-card-bill-payment debit dated after the closed bill's close date (cycleEnd). Moved out of getCCAdvisorData
// (2026-10-18) so Card Coach (cardCoach.js) uses EXACTLY the same "was the bill paid" detection. The caller compares the sum with the bill.
function getOutstandingCCPaidTotal_(data, cycleEnd){
  let paidTotal = getCardBillCreditsAfter_(cycleEnd);
  for(let i = 1; i < data.length; i++){
    const rawDate = data[i][0];
    if(!rawDate) continue;
    const d = new Date(rawDate);
    if(d <= cycleEnd) continue;
    const type = (data[i][3] || "").toString().toLowerCase();
    if(type !== "debit") continue;
    const mode = (data[i][4] || "").toString();
    const counterparty = (data[i][7] || "").toString();
    const note = (data[i][12] || "").toString();
    const amount = Number(data[i][5]) || 0;
    if(isCreditCardBillPayment(mode, counterparty, note, amount, data)){
      paidTotal += amount;
    }
  }
  return paidTotal;
}

// Just the ₹ total of the outstanding (most recently closed) credit card
// bill — real card-mode spend in that cycle window, ACROSS ALL CARDS
// COMBINED, no breakdowns. Kept as a thin wrapper around the per-card
// totals above (2026-09-05) so anything that still just wants "one
// combined number" (e.g. a future display) doesn't need to re-sum it
// itself. See isCreditCardBillPayment's comment above for why this
// exists.
function getOutstandingCCBillTotal(txnData){
  const totals = getOutstandingCCBillTotalsByCard(txnData);
  return Object.keys(totals).reduce(function(sum, key){ return sum + totals[key]; }, 0);
}

// Recognizes a transaction that's actually TOPPING UP a digital wallet
// (e.g. PayZapp) — money moving from your bank account into a wallet
// you already own, not being spent yet. Found 2026-08-10: nothing
// excluded these, so every wallet top-up was counted as spend once when
// the money moved in, then counted AGAIN as each small purchase was
// later made from that same wallet balance.
//
// First version of this check used Mode ("wallet" vs "upi"), but real
// data proved that wrong: an actual top-up row (recovered via a bank
// statement import) had Mode "upi", not "wallet", and a genuine small
// real purchase had its Counterparty filled in as "PayZapp Wallet" too
// (by the AI clean-up step) — so neither Mode nor Counterparty alone
// can tell them apart.
//
// What's actually reliable across every real row checked: a top-up is
// a full bank-to-wallet transfer, so it always carries a real UPI
// Reference number. Every genuine small in-wallet purchase (₹49, ₹42,
// ₹40, ₹404, ₹120, and a ₹1 test) had a BLANK Reference — the wallet
// just deducts from its own balance, no separate transfer reference is
// generated. So: mentions the wallet by name AND has a reference number
// = a top-up. Mentions the wallet but has no reference = a real spend.
function isWalletTopUp(counterparty, reference){
  const cp = (counterparty || "").toString().trim().toLowerCase();
  if(!(cp.includes("wallet") || cp.includes("payzapp"))) return false; // not about a wallet at all
  return (reference || "").toString().trim().length > 0;
}

// Adds up everything spent today, from both bank/UPI and cash, by category.
// txnData/cashData are optional — see getCashData's comment, same reasoning.
function getTodaySummary(txnData, cashData){
  const ss = dbSs_();

  txnData  = txnData  || ss.getSheetByName("Transactions").getDataRange().getValues();
  cashData = cashData || ss.getSheetByName("Cash").getDataRange().getValues();

  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");

  let bankSpend = 0;
  let cashSpend = 0;
  let cashCount = 0;
  let totalTxn  = 0;
  let categoryTotals = {};

  for(let i = 1; i < txnData.length; i++){
    const rawDate = txnData[i][0];
    if(!rawDate) continue;
    const d = Utilities.formatDate(new Date(rawDate), Session.getScriptTimeZone(), "yyyy-MM-dd");
    if(d === today && (txnData[i][3] || "").toString().toLowerCase() === "debit"){
      const mode = txnData[i][4] || "";
      const reference = txnData[i][6] || "";
      const counterparty = txnData[i][7] || "";
      const note = txnData[i][12] || "";
      const financialEvent = (txnData[i][17] || "").toString().trim(); // column R
      const fullAmount = Number(txnData[i][5]) || 0;   // what actually left the bank/card
      const amount   = txnMyAmount_(txnData[i]);       // YOUR share of it (see splits.js)
      if(isCreditCardBillPayment(mode, counterparty, note, fullAmount, txnData)) continue; // settling spend already counted, not new spend
      if(isWalletTopUp(counterparty, reference)) continue; // money moved into your own wallet, not spent yet
      if(isLendingTransfer(counterparty, note)) continue; // a loan/repayment isn't spending — see the matching comment in getMonthlyAnalysis
      if(financialEvent) continue; // Rent/EMI/Investment — not day-to-day spend, see financialEvents.js

      const category = txnData[i][13] || "Other";
      bankSpend += amount;
      totalTxn++;
      categoryTotals[category] = (categoryTotals[category] || 0) + amount;
    }
  }

  for(let i = 1; i < cashData.length; i++){
    const rawDate = cashData[i][1];
    if(!rawDate) continue;
    const d    = Utilities.formatDate(new Date(rawDate), Session.getScriptTimeZone(), "yyyy-MM-dd");
    const type = (cashData[i][3] || "").toString().toLowerCase();
    if(d === today && type === "debit"){
      const amount   = Number(cashData[i][4]) || 0;
      const category = cashData[i][6] || "Other";
      cashSpend += amount;
      cashCount++;
      categoryTotals[category] = (categoryTotals[category] || 0) + amount;
    }
  }

  const categories = Object.entries(categoryTotals)
    .sort(function(a, b){ return b[1] - a[1]; })
    .map(function(entry){ return { category: entry[0], amount: entry[1] }; });

  return {
    bankSpend: bankSpend,
    cashSpend: cashSpend,
    total: bankSpend + cashSpend,
    transactionCount: totalTxn,
    cashCount: cashCount,
    categories: categories
  };
}

// Finds bank transactions that were already alerted but still have no note —
// same definition Telegram's /pending command already uses.
// txnData is optional — see getCashData's comment, same reasoning.
function getPendingTransactions(txnData){
  const ss    = dbSs_();
  const data  = txnData || ss.getSheetByName("Transactions").getDataRange().getValues();
  const pending = [];

  // Read these two lookup sheets ONCE, outside the loop below, and reuse
  // them for every pending transaction. Re-reading them fresh per
  // transaction (the old approach) is what made this take 60-90+ seconds
  // once there was a real backlog and real learned data — see
  // docs/features/need-want-saving.md.
  const smartMemorySheet = ss.getSheetByName("SmartMemory");
  const smartMemoryData  = smartMemorySheet ? smartMemorySheet.getDataRange().getValues() : [];

  const typeVotesSheet = ss.getSheetByName("TypeVotes");
  const typeVotesData  = typeVotesSheet ? typeVotesSheet.getDataRange().getValues() : [];

  const noteMemorySheet = ss.getSheetByName("NoteMemory");
  const noteMemoryData  = noteMemorySheet ? noteMemorySheet.getDataRange().getValues() : [];

  const financialEventsSheet = ss.getSheetByName("FinancialEvents");
  const financialEventsData  = financialEventsSheet ? financialEventsSheet.getDataRange().getValues() : [];

  // Same "read once, outside the loop" pattern as the sheets above — see
  // investmentInstruments.js for what this is used for.
  const investInstrumentsData = getInvestmentInstrumentsSheet_().getDataRange().getValues();

  let dupIndex = null;   // built lazily, see buildPendingDupIndex_

  for(let i = 1; i < data.length; i++){
    const processed = (data[i][15] || "").toString().trim(); // column P
    const note       = (data[i][12] || "").toString().trim(); // column M

    if(processed !== "YES") continue; // hasn't even been alerted yet
    if(note) continue;                // already has a note
    // A placeholder/empty row (no date, no amount) is never a pending
    // transaction, whatever its Processed marker says. Added 2026-10-11 after
    // 11 empty rows stamped YES showed up as Rs.0 phantoms in Pending.
    if(isEmptyTransactionRow_(data[i])) continue;

    const bank        = data[i][2] || "";
    const txnType     = data[i][3] || ""; // "debit" or "credit"
    const mode        = data[i][4] || "";
    const amount      = Number(data[i][5]) || 0;
    const reference   = data[i][6] || "";
    const counterparty = data[i][7] || "";

    const suggestedCategory = getSuggestedCategoryFast(counterparty, amount, mode, smartMemoryData);

    // Rent/Investment suggestion — see financialEvents.js. Only makes
    // sense for a debit; a credit is never a Rent/Investment payment.
    // note is always empty here (Pending = unnoted transactions) — passed
    // through anyway for correctness, same reasoning as suggestedType above.
    const feSuggestion = txnType === "debit"
      ? suggestFinancialEvent(counterparty, amount, financialEventsData, note)
      : null;

    // Investment-instrument note match — see investmentInstruments.js.
    // note is always empty here (Pending = unnoted transactions), so
    // this can never actually fire yet in Pending — same inherent limit
    // isLendingTransfer/isSavingsNote already have there. Passed through
    // anyway for correctness/consistency, and so History (which always
    // has a note) gets the exact same code path "for free."
    const investSuggestion = txnType === "debit"
      ? matchInvestmentInstrumentByNote(note, investInstrumentsData)
      : null;

    // A credit card bill payment or wallet top-up isn't spending — same
    // reasoning as Lending/Financial Events, but these two are already
    // trusted enough to silently skip the spend total (see
    // isCreditCardBillPayment/isWalletTopUp), so there's no real safety
    // benefit to still asking Need/Want/Saving about them: if the
    // detection is wrong, the row is ALREADY hidden from every total
    // regardless of what gets answered here. Decided with the user
    // 2026-08-10 after this exact reasoning was double-checked against
    // the actual code together.
    const isNonSpendTransfer = txnType === "debit" &&
      (isCreditCardBillPayment(mode, counterparty, note, amount, data) || isWalletTopUp(counterparty, reference));

    const noteInfo = getSuggestedNoteInfo(counterparty, amount, noteMemoryData);
    const suggestedTypeValue = isNonSpendTransfer ? null : getSuggestedType(txnType, suggestedCategory, counterparty, amount, typeVotesData, note);

    pending.push({
      row:               i + 1,
      fp:                rowFingerprint_(data[i]),   // stale-card safeguard, see rowFingerprint_
      date:              Utilities.formatDate(new Date(data[i][0]), Session.getScriptTimeZone(), "dd MMM yyyy"),
      time:              Utilities.formatDate(new Date(data[i][1]), Session.getScriptTimeZone(), "HH:mm"),
      bank:              bank,
      type:              txnType,
      mode:              mode,
      amount:            amount,
      counterparty:      counterparty,
      // The bank's own SMS text, so the person can check whether it really is a transaction (owner's ask 2026-12-08: "a preview of
      // each sms"). Sent for every row now, not only "NEEDS REVIEW" ones. Manual entries store "-" here, so they get "". Own data,
      // own phone; cut to 400 characters.
      rawSms:            (function (t) { t = String(t || "").trim(); return t === "-" ? "" : t.slice(0, 400); })(data[i][10]),
      suggestedCategory: suggestedCategory,
      // Need/Want/Saving guess — null means "don't show a default" (credit,
      // a debt-settlement category, or an unrecognized merchant). See
      // docs/features/need-want-saving.md.
      // note is always empty here (Pending = unnoted transactions), so
      // this can never catch a lending transfer before you've written a
      // note — that's an inherent limit of asking before you've said
      // anything, not a regression. Passed through anyway for correctness.
      suggestedType:     suggestedTypeValue,
      // See isNonSpendTransfer comment above — the frontend uses this to
      // skip rendering the Need/Want/Saving toggle entirely for a CC
      // bill payment or wallet top-up, same as it already does for a
      // credit-type row.
      isNonSpendTransfer: isNonSpendTransfer,
      // Remembered note for this merchant+amount — empty string means
      // "nothing confident enough yet," and the PWA falls back to showing
      // the merchant name instead. See docs/features/note-memory.md.
      suggestedNote:     noteInfo.note,
      // Rent/EMI/Investment suggestion — see docs/features/financial-events.md.
      // confident=true means "matched a remembered amount or note, safe
      // for a single-tap confirm"; confident=false means "just a soft
      // keyword hint, needs a full manual confirm." suggestedFinancialEventName
      // is only meaningful for EMI — null there means "looks like SOME
      // EMI, but not one recognized yet — needs to be named."
      financialEvent:              null, // never set yet — Pending is always unconfirmed by definition
      financialEventName:          null,
      suggestedFinancialEvent:     feSuggestion ? feSuggestion.type : null,
      suggestedFinancialEventName: feSuggestion ? (feSuggestion.name || null) : null,
      financialEventConfident:     feSuggestion ? feSuggestion.confident : false,
      // Investment-instrument note match — see investmentInstruments.js.
      // Three distinct states, since (unlike financialEventName) a null
      // name is genuinely ambiguous between "no signal at all" and "an
      // unnamed new stock/fund" — investmentInstrumentLooksNew tells
      // those two apart explicitly instead of overloading null:
      //   suggestedInvestmentInstrument = "<name>", confident = true   -> one-tap confirm
      //   suggestedInvestmentInstrument = null, looksNew = true        -> "which one?" name-it prompt
      //   suggestedInvestmentInstrument = null, looksNew = false       -> nothing to show
      suggestedInvestmentInstrument: investSuggestion ? investSuggestion.name : null,
      investmentInstrumentConfident: investSuggestion ? investSuggestion.confident : false,
      investmentInstrumentLooksNew:  !!(investSuggestion && investSuggestion.confident === false)
    });

    // One-tap-confirm readiness + possible double-text detection (added 2026-10-18,
    // Home/Pending makeover). Never allowed to break the list: any failure = not ready.
    const item = pending[pending.length - 1];
    item.duplicateOf = null;
    item.ready = false;
    item.readyWhy = "";
    try{
      if(!dupIndex) dupIndex = buildPendingDupIndex_(data);
      item.duplicateOf = findPendingDuplicate_(data, i, dupIndex);
      const r = computePendingReady_(item, noteInfo);
      item.ready = r.ready;
      item.readyWhy = r.why;
    }catch(readyErr){ item.duplicateOf = null; item.ready = false; item.readyWhy = ""; }
  }

  return pending.reverse(); // newest first
}

// ---- Pending: "ready" (safe one-tap confirm) and "possible duplicate" ----
// Minutes since 1970 (India clock as written in the sheet) for a Transactions row, or null.
function pendingRowMinutes_(r){
  const tz = Session.getScriptTimeZone();
  let ymd = "";
  if(r[0] && typeof r[0].getTime === "function" && !isNaN(r[0].getTime())) ymd = Utilities.formatDate(r[0], tz, "yyyy-MM-dd");
  else ymd = String(r[0] || "").trim().slice(0, 10);
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if(!dm) return null;
  let hm = "";
  if(r[1] && typeof r[1].getTime === "function" && !isNaN(r[1].getTime())) hm = Utilities.formatDate(r[1], tz, "HH:mm");
  else hm = String(r[1] || "").trim();
  const tm = /(\d{1,2}):(\d{2})/.exec(hm);
  if(!tm) return null;
  return Math.floor(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])) / 60000) + Number(tm[1]) * 60 + Number(tm[2]);
}

// Groups real rows by type + amount so a duplicate check only looks at same-amount rows.
function buildPendingDupIndex_(data){
  const index = {};
  for(let j = 1; j < data.length; j++){
    const r = data[j];
    if(String(r[15] || "").trim() === "IGNORED") continue;
    if(isEmptyTransactionRow_(r)) continue;
    const key = String(r[3] || "").trim().toLowerCase() + "|" + (Math.round((Number(r[5]) || 0) * 100));
    (index[key] || (index[key] = [])).push(j);
  }
  return index;
}

// Another row with same type + amount + payee (or same mode+bank when there is no payee)
// within 10 minutes? Returns { row, minutesApart } for the closest one, else null.
function findPendingDuplicate_(data, i, index){
  const r = data[i];
  const key = String(r[3] || "").trim().toLowerCase() + "|" + (Math.round((Number(r[5]) || 0) * 100));
  const list = index[key];
  if(!list || list.length < 2) return null;
  const norm = function(v){ return String(v === null || v === undefined ? "" : v).trim().toLowerCase().replace(/\s+/g, " "); };
  const cp = norm(r[7]);
  const t0 = pendingRowMinutes_(r);
  if(t0 === null) return null;
  let best = null;
  for(let k = 0; k < list.length; k++){
    const j = list[k];
    if(j === i) continue;
    const o = data[j];
    const ocp = norm(o[7]);
    if(cp || ocp){
      if(cp !== ocp) continue;
    }else if(norm(o[4]) !== norm(r[4]) || norm(o[2]) !== norm(r[2])){
      continue;
    }
    const t1 = pendingRowMinutes_(o);
    if(t1 === null) continue;
    const apart = Math.abs(t1 - t0);
    if(apart > 10) continue;
    if(!best || apart < best.minutesApart) best = { row: j + 1, minutesApart: Math.round(apart) };
  }
  return best;
}

// Conservative: true only when a one-tap confirm is safe. See docs/features/home-pending-makeover.md.
function computePendingReady_(t, noteInfo){
  const no = { ready: false, why: "" };
  if(t.duplicateOf) return no;
  const cat = String(t.suggestedCategory || "").trim();
  if(!t.suggestedNote || !cat || cat.toLowerCase() === "other") return no;
  if(t.type === "debit"){
    if(!(t.suggestedType || t.isNonSpendTransfer)) return no;
    if(t.investmentInstrumentLooksNew) return no;
    if(t.suggestedFinancialEvent){
      if(!t.financialEventConfident) return no;
      if((t.suggestedFinancialEvent === "EMI" || t.suggestedFinancialEvent === "Investment") && !t.suggestedFinancialEventName) return no;
    }
  }else if(t.type !== "credit"){
    return no;
  }
  const n = noteInfo && Number(noteInfo.timesUsed);
  const why = (n && n >= 2) ? ("Same as the last " + n + " times")
    : (t.type === "debit" ? "Same note and type as last time" : "Same note as last time");
  return { ready: true, why: why };
}

// Decides whether a brand-new transaction is safe to offer a one-tap
// "Confirm" button on its push notification (added 2026-09-19) — see
// docs/features/quick-confirm-notification.md. Deliberately conservative:
// only offered for a plain debit with a CONFIDENT remembered note AND
// category, and only when none of the special cases that need a real
// follow-up question apply (a Rent/EMI/Investment match, or a wallet
// top-up) — those still need the real Pending screen, since a single
// button tap can't ask "which EMI is this?" the way the app normally
// would. Returns null when no button should be shown; otherwise
// { note, category, type } (type may be "" — no confident guess yet,
// same as Pending leaving that toggle unset).
//
// A credit-card-bill-payment check is deliberately NOT included here
// (unlike getPendingTransactions' isNonSpendTransfer) — it needs the
// whole Transactions sheet to compute the outstanding bill total, too
// expensive to read on every single trigger run just for this. Leaving
// it out is harmless: saveTransactionNote() re-checks that from the
// real saved row (mode/counterparty/note/amount) before touching any
// spend total or the Need/Want/Saving column, completely independent of
// whatever note/category this button happened to save.
function getQuickConfirmSuggestion(type, counterparty, amount, mode, reference, smartMemoryData, noteMemoryData, financialEventsData, typeVotesData, noteTypeModel){
  const options = getQuickConfirmOptions(type, counterparty, amount, mode, reference, smartMemoryData, noteMemoryData, financialEventsData, typeVotesData, noteTypeModel);
  return (options && options.guesses.length) ? options.guesses[0] : null;
}

// The notification's action buttons (added 2026-10-11, "top two guesses"):
// returns null when no button is safe (a credit, a Rent/EMI/SIP look-alike or a
// wallet top-up all need the real Pending screen), otherwise
//   { guesses: [ {note, category, type}, ... up to 2 ], replyCategory }
// - guesses: the two best remembered notes for this merchant (getSuggestedNotes),
//   each with this merchant's category and a Need/Want/Saving that comes from the
//   note's own words first (your tagging history), then the older per-merchant
//   guess, else "" (no tag). A guess with no category is dropped.
// - replyCategory: the category a typed reply ("inline reply" in the native app)
//   will be saved under - the merchant's guess, or "Other".
// Every guess is only a suggestion until you tap it; nothing is saved here.
function getQuickConfirmOptions(type, counterparty, amount, mode, reference, smartMemoryData, noteMemoryData, financialEventsData, typeVotesData, noteTypeModel){
  if(type !== "debit") return null;

  const financialEvent = suggestFinancialEvent(counterparty, amount, financialEventsData, "");
  if(financialEvent) return null;
  if(isWalletTopUp(counterparty, reference)) return null;

  const category = getSuggestedCategoryFast(counterparty, amount, mode, smartMemoryData);
  const guesses = [];
  if(category){
    getSuggestedNotes(counterparty, amount, noteMemoryData, 2).forEach(function(note){
      // The words of the remembered note get the first say on Need/Want/Saving
      // (the same rule the Pending card uses); otherwise the older per-merchant guess.
      const noteWordType = noteTypeModel ? explainNoteWordPrediction_(noteTypeModel, note) : null;
      const confidentWordType = (noteWordType && noteWordType.kind === "confident") ? noteWordType.answer : "";
      guesses.push({
        note: note,
        category: category,
        type: confidentWordType || getSuggestedType(type, category, counterparty, amount, typeVotesData, "") || ""
      });
    });
  }
  return { guesses: guesses, replyCategory: category || "Other" };
}

// Transactions column V ("EventDeclined", index 21) = "YES" once the person said "No, regular spend" to a
// Rent/EMI/Investment suggestion on that payment. Header is added the first time it is needed.
// Transactions column W ("DebtLinked", index 22) = "YES" once this payment has created or settled a debt.
var DEBT_LINKED_COL_ = 23;
var DEBT_LINKED_HEADER_ = "DebtLinked";
function isDebtLinkedMarker_(sheet, row){
  return String(sheet.getRange(row, DEBT_LINKED_COL_).getValue() || "").trim().toUpperCase() === "YES";
}
function setDebtLinkedMarker_(sheet, row){
  if(!String(sheet.getRange(1, DEBT_LINKED_COL_).getValue() || "").trim()){
    sheet.getRange(1, DEBT_LINKED_COL_).setValue(DEBT_LINKED_HEADER_);
  }
  sheet.getRange(row, DEBT_LINKED_COL_).setValue("YES");
}

var EVENT_DECLINED_COL_ = 22;
var EVENT_DECLINED_HEADER_ = "EventDeclined";
function isEventDeclinedRow_(rowValues){
  return String(rowValues[EVENT_DECLINED_COL_ - 1] || "").trim().toUpperCase() === "YES";
}
function setEventDeclinedMarker_(sheet, row, declined){
  const cell = sheet.getRange(row, EVENT_DECLINED_COL_);
  if(declined){
    if(!String(sheet.getRange(1, EVENT_DECLINED_COL_).getValue() || "").trim()){
      sheet.getRange(1, EVENT_DECLINED_COL_).setValue(EVENT_DECLINED_HEADER_);
    }
    cell.setValue("YES");
  }else if(String(cell.getValue() || "").trim() !== ""){
    cell.setValue("");
  }
}

// Already-noted transactions (the opposite filter from
// getPendingTransactions) for the History screen's browse-and-edit flow.
// offset/limit paginate, newest first — defaults to the first 20.
// See docs/features/history.md.
//
// opts (all optional, added 2026-10-14 so History is searchable):
//   filter: "all" (default) | "attn" (looks like Rent/EMI/Investment but not
//           confirmed yet; ALSO lists payments with no note yet, flagged
//           unnoted:true, which are finished in Pending) | "Rent" | "EMI" |
//           "Investment" (confirmed) | "credit" | "split"
//   query:  text, matched against note, payee, category, event name, amount
//   month:  "yyyy-MM"
// The filter runs BEFORE the offset/limit cut, so pages and totals are right.
// Also returns counts (for the filter chips), the months that have rows (for
// the month picker) and, for Rent/EMI/Investment, a per-name summary.
function getTransactionHistory(offset, limit, opts){
  offset = Number(offset) || 0;
  limit  = Number(limit) || 20;
  opts   = opts || {};
  const filter = (opts.filter || "all").toString();
  const query  = (opts.query || "").toString().trim().toLowerCase().slice(0, 80);
  const monthWanted = /^\d{4}-\d{2}$/.test((opts.month || "").toString()) ? opts.month.toString() : "";

  const ss    = dbSs_();
  const sheet = ss.getSheetByName("Transactions");
  const data  = sheet.getDataRange().getValues();

  const financialEventsSheet = ss.getSheetByName("FinancialEvents");
  const financialEventsData  = financialEventsSheet ? financialEventsSheet.getDataRange().getValues() : [];

  // Same "read once, outside the loop" pattern as above — see
  // investmentInstruments.js for what this is used for.
  const investInstrumentsData = getInvestmentInstrumentsSheet_().getDataRange().getValues();

  const tz = Session.getScriptTimeZone();
  const monthCache = {};   // many rows share a day, so format each distinct date once
  function monthKeyOf_(d){
    const t = new Date(d).getTime();
    if(isNaN(t)) return "";
    if(!monthCache.hasOwnProperty(t)) monthCache[t] = Utilities.formatDate(new Date(t), tz, "yyyy-MM");
    return monthCache[t];
  }

  const noted = [];
  const unnotedRows = [];

  for(let i = 1; i < data.length; i++){
    const processed = (data[i][15] || "").toString().trim();
    const note       = (data[i][12] || "").toString().trim();

    if(processed !== "YES") continue;
    if(!note){
      // No note yet = still a Pending payment. Remembered only so "Needs attention" can point at the ones
      // that look like Rent/EMI/Investment (History itself never lists unnoted payments).
      if(!isEmptyTransactionRow_(data[i])) unnotedRows.push(i);
      continue;
    }

    noted.push({
      row:          i + 1,
      fp:           rowFingerprint_(data[i]),   // stale-card safeguard, see rowFingerprint_
      date:         Utilities.formatDate(new Date(data[i][0]), tz, "dd MMM yyyy"),
      time:         Utilities.formatDate(new Date(data[i][1]), tz, "HH:mm"),
      bank:         data[i][2] || "",
      type:         data[i][3] || "",
      mode:         data[i][4] || "",
      amount:       Number(data[i][5]) || 0,
      friendShare:  txnFriendShare_(data[i]),   // how much of this a friend owes you (splits.js); 0 if none
      reference:    data[i][6] || "",
      counterparty: data[i][7] || "",
      note:         note,
      category:     data[i][13] || "Other",
      savedType:    (data[i][16] || "").toString().trim() || null, // column Q — what was actually chosen, if anything
      financialEvent:     (data[i][17] || "").toString().trim() || null, // column R — already-confirmed Rent/EMI/Investment, if any
      financialEventName: (data[i][18] || "").toString().trim() || null, // column S — only meaningful when financialEvent is "EMI"
      eventDeclined: isEventDeclinedRow_(data[i]),                       // column V — said "No, regular spend" to the suggestion
      _month:       monthKeyOf_(data[i][0])
    });
  }

  noted.reverse(); // newest first

  // ---- "Needs attention": looks like Rent/EMI/Investment, not confirmed ----
  // Same suggestion the card itself shows (suggestFinancialEvent), computed
  // for every unconfirmed debit so the chip can show an honest count. A CC
  // bill payment / wallet top-up is never a Rent/EMI/Investment question.
  noted.forEach(function(t){
    t._attn = false;
    if(t.financialEvent || t.type !== "debit" || t.eventDeclined) return;
    if(!suggestFinancialEvent(t.counterparty, t.amount, financialEventsData, t.note)) return;
    const nonSpend = isCreditCardBillPayment(t.mode, t.counterparty, t.note, t.amount, data) || isWalletTopUp(t.counterparty, t.reference);
    t._attn = !nonSpend;
  });

  // Payments with no note yet that look like Rent/EMI/Investment: listed under "Needs attention" only
  // (never in All), tagged unnoted:true so the screen sends the person to Pending to finish them.
  const unnoted = [];
  unnotedRows.forEach(function(i){
    const type = (data[i][3] || "").toString();
    if(type !== "debit") return;
    const cp = data[i][7] || "";
    const amt = Number(data[i][5]) || 0;
    const mode = data[i][4] || "";
    const ref = data[i][6] || "";
    if(!suggestFinancialEvent(cp, amt, financialEventsData, "")) return;
    if(isCreditCardBillPayment(mode, cp, "", amt, data) || isWalletTopUp(cp, ref)) return;
    unnoted.push({
      row: i + 1, fp: rowFingerprint_(data[i]),
      date: Utilities.formatDate(new Date(data[i][0]), tz, "dd MMM yyyy"),
      time: Utilities.formatDate(new Date(data[i][1]), tz, "HH:mm"),
      bank: data[i][2] || "", type: type, mode: mode, amount: amt, friendShare: txnFriendShare_(data[i]),
      reference: ref, counterparty: cp, note: "", category: "", savedType: null,
      financialEvent: null, financialEventName: null, eventDeclined: false,
      unnoted: true, _month: monthKeyOf_(data[i][0]), _attn: true
    });
  });
  unnoted.reverse(); // newest first, like the rest

  const counts = { all: noted.length, attn: unnoted.length, Rent: 0, EMI: 0, Investment: 0, credit: 0, split: 0 };
  const monthsSeen = {};
  noted.forEach(function(t){
    if(t._attn) counts.attn++;
    if(t.financialEvent === "Rent" || t.financialEvent === "EMI" || t.financialEvent === "Investment") counts[t.financialEvent]++;
    if(t.type === "credit") counts.credit++;
    if(t.friendShare > 0) counts.split++;
    if(t._month) monthsSeen[t._month] = (monthsSeen[t._month] || 0) + 1;
  });
  const months = Object.keys(monthsSeen).sort().reverse().map(function(m){ return { month: m, count: monthsSeen[m] }; });

  function matchesQuery_(t){
    if(!query) return true;
    const hay = [t.note, t.counterparty, t.category, t.financialEventName, t.financialEvent, t.mode].join(" ").toLowerCase();
    if(hay.indexOf(query) !== -1) return true;
    // Amount: "4000", "4,000" and "₹4000" all find a Rs 4,000 payment.
    const q = query.replace(/[₹,\s]/g, "");
    return q !== "" && /^[0-9.]+$/.test(q) && String(t.amount).indexOf(q) === 0;
  }
  function matchesFilter_(t){
    switch(filter){
      case "attn":       return t._attn;
      case "Rent":
      case "EMI":
      case "Investment": return t.financialEvent === filter;
      case "credit":     return t.type === "credit";
      case "split":      return t.friendShare > 0;
      default:           return true;
    }
  }

  // "Needs attention" also shows the not-yet-noted ones, merged newest first; every other view is noted rows only.
  const source = filter === "attn" ? noted.concat(unnoted).sort(function(a, b){ return b.row - a.row; }) : noted;
  const matched = source.filter(function(t){
    return matchesFilter_(t) && matchesQuery_(t) && (!monthWanted || t._month === monthWanted);
  });

  // Rent/EMI/Investment: one line per event name (payments, total, last paid)
  // so "how much have I paid on the laptop EMI" is answered at a glance.
  let summaries = [];
  if(filter === "Rent" || filter === "EMI" || filter === "Investment"){
    const byName = {};
    matched.forEach(function(t){   // newest first, so the first row seen per name is the last payment
      const name = t.financialEventName || t.financialEvent;
      const g = byName[name] || (byName[name] = { name: name, count: 0, total: 0, lastDate: t.date });
      g.count++;
      g.total += t.amount - (t.friendShare > 0 ? t.friendShare : 0);
    });
    summaries = Object.keys(byName).map(function(k){
      byName[k].total = Math.round(byName[k].total * 100) / 100;
      return byName[k];
    });
    summaries.sort(function(a, b){ return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
  }

  const page = matched.slice(offset, offset + limit);

  page.forEach(function(t){
    // Show what was ACTUALLY chosen for this specific transaction, not a
    // fresh re-guess — a guess here would silently drift as you answer
    // more transactions for the same merchant later (found 2026-08-09:
    // an old "Want" answer was showing as "Need" once later answers for
    // that merchant tipped the vote). Transactions saved before this
    // column existed have nothing stored (null) — deliberately left
    // blank rather than guessed, since a wrong-looking guess here would
    // be worse than no suggestion at all.
    t.suggestedType = t.savedType;
    delete t.savedType;
    delete t._month;
    delete t._attn;

    // Rent/Investment suggestion — only relevant if this row hasn't
    // already been confirmed one way or the other. Lets an older
    // transaction (noted before this feature existed) still get caught
    // and offered a one-time confirm when you browse History. Passing
    // t.note matters a lot more here than in Pending — a real bank
    // Counterparty rarely says "rent," but the user's own note often
    // does (fixed 2026-08-10, see docs/features/financial-events.md).
    // A payment the person already said "No, regular spend" to is not suggested again (column V).
    const feSuggestion = (!t.financialEvent && t.type === "debit" && !t.eventDeclined)
      ? suggestFinancialEvent(t.counterparty, t.amount, financialEventsData, t.note)
      : null;
    t.suggestedFinancialEvent = feSuggestion ? feSuggestion.type : null;
    t.suggestedFinancialEventName = feSuggestion ? (feSuggestion.name || null) : null;
    t.financialEventConfident = feSuggestion ? feSuggestion.confident : false;

    // Investment-instrument note match — see investmentInstruments.js and
    // the matching comment in getPendingTransactions for the 3-state
    // shape. t.note always has real content in History (unlike Pending),
    // so this is where a stock/fund note ("Tata Steel shares") actually
    // gets caught in practice.
    const investSuggestion = t.type === "debit"
      ? matchInvestmentInstrumentByNote(t.note, investInstrumentsData)
      : null;
    t.suggestedInvestmentInstrument = investSuggestion ? investSuggestion.name : null;
    t.investmentInstrumentConfident = investSuggestion ? investSuggestion.confident : false;
    t.investmentInstrumentLooksNew  = !!(investSuggestion && investSuggestion.confident === false);

    // See the matching comment in getPendingTransactions — a CC bill
    // payment or wallet top-up never needs asking, so hide the toggle
    // here too, even for an older row that has an old saved answer
    // sitting in column Q from before this decision (harmless either
    // way, since Analysis already ignores these rows entirely).
    t.isNonSpendTransfer = t.type === "debit" &&
      (isCreditCardBillPayment(t.mode, t.counterparty, t.note, t.amount, data) || isWalletTopUp(t.counterparty, t.reference));
    if(t.isNonSpendTransfer) t.suggestedType = null;
  });

  return {
    total:        matched.length,
    transactions: page,
    counts:       counts,
    months:       months,
    summaries:    summaries
  };
}

// A fast, no-AI-call category guess — reuses the same merchant memory and
// keyword patterns as the full smart category engine in category.js, but
// skips the Gemini fallback layer so guessing 50+ pending items at once
// stays instant instead of making dozens of slow network calls.
// smartMemoryData is optional — see getSuggestedType's comment in
// needWantSaving.js for why (same pattern, same reason).
function getSuggestedCategoryFast(counterparty, amount, mode, smartMemoryData){
  try{
    if(!counterparty) return "Other";

    let memData = smartMemoryData;
    if(!memData){
      const smartMemory = dbSs_().getSheetByName("SmartMemory");
      if(!smartMemory) return "Other";
      memData = smartMemory.getDataRange().getValues();
    }

    const cleanCounterparty = normalizeText(counterparty);

    const exactMatch = findMerchantMatch(cleanCounterparty, memData, true);
    // (a memory that says "Not income", learned before this guard existed, is never offered as a category)
    if(exactMatch && exactMatch.confidence >= CONFIDENCE_THRESHOLD && exactMatch.category !== "Not income") return exactMatch.category;

    const fuzzyMatch = findMerchantMatch(cleanCounterparty, memData, false);
    if(fuzzyMatch && fuzzyMatch.confidence >= CONFIDENCE_THRESHOLD && fuzzyMatch.category !== "Not income") return fuzzyMatch.category;

    const patternMatch = matchByPattern("", cleanCounterparty, amount, mode);
    if(patternMatch && patternMatch.confidence >= CONFIDENCE_THRESHOLD) return patternMatch.category;

    return "Other";
  }catch(err){
    return "Other";
  }
}

// Everything that happens when a Financial Event (Rent / EMI / Investment /
// Saving) is confirmed for a row, EXCEPT writing the Note and Category
// cells (the caller does those). Shared by saveTransactionNote (a human
// confirmed it) and autoSettle.js (the app was already sure) so the two
// stay identical:
//   1. writes the event type into column R (and the name into column S
//      for EMI/Investment — more than one of each can exist, so each
//      needs its own name, e.g. "Laptop EMI");
//   2. for Rent/EMI/Investment, remembers the amount/payee in the
//      FinancialEvents sheet so the next one is recognized (Saving is
//      re-detected from the note each time, no memory needed);
//   3. logs it into the real Investments / Savings tab, unless a
//      likely-duplicate manual entry already sits nearby in time (see
//      hasLikelyDuplicateInvestment / hasLikelyDuplicateSaving).
function applyFinancialEventToRow_(sheet, row, financialEvent, financialEventName, counterparty, note){
  writeFinancialEventCells_(sheet, row, financialEvent, financialEventName);
  return runFinancialEventSideEffects_(sheet, row, financialEvent, financialEventName, counterparty, note, true);
}

// Step 1 of the above: just the two cells (column R, and column S for a
// named EMI/Investment). Split out 2026-10-10 so the silent auto-settle path
// can write ALL cells first and run the side effects last.
function writeFinancialEventCells_(sheet, row, financialEvent, financialEventName){
  sheet.getRange(row, 18).setValue(financialEvent); // column R
  if((financialEvent === "EMI" || financialEvent === "Investment") && financialEventName){
    sheet.getRange(row, 19).setValue(financialEventName); // column S
  }
}

// Step 2: everything that lives OUTSIDE the row - the FinancialEvents
// memory (only when recordMemory is true: a human confirmation teaches the
// app; the silent auto-settle path passes false so a wrongly-settled payee
// can never be remembered) and the Investments/Savings auto-log.
function runFinancialEventSideEffects_(sheet, row, financialEvent, financialEventName, counterparty, note, recordMemory){
  const feAmount = Number(sheet.getRange(row, 6).getValue()) || 0; // column F, reflects any edit made just before

  if(recordMemory && (financialEvent === "Rent" || financialEvent === "EMI" || financialEvent === "Investment")){
    recordFinancialEvent(financialEvent, feAmount, counterparty, financialEventName);
  }

  const txnDateRaw = sheet.getRange(row, 1).getValue(); // column A
  const txnDateStr = Utilities.formatDate(new Date(txnDateRaw), Session.getScriptTimeZone(), "yyyy-MM-dd");

  if(financialEvent === "Investment"){
    return { investment: autoLogInvestment(txnDateStr, financialEventName, feAmount, note) };   // { logged, reason }: the caller can tell whether it really landed
  } else if(financialEvent === "Saving"){
    return { saving: autoLogSaving(txnDateStr, feAmount, note) };   // { logged, reason }: the caller can tell whether it really landed
  }
  return null;
}

// True when ANOTHER payment (not this row) is also marked Saving with the same day and amount: then the
// automatic Savings entry could belong to either of them, so it must never be deleted on one's behalf.
function savingEntryShared_(sheet, row, dateStr, amount){
  const data = sheet.getDataRange().getValues();
  const want = Number(amount) || 0;
  for(let i = 1; i < data.length; i++){
    if(i + 1 === row) continue;
    if((data[i][17] || "").toString().trim() !== "Saving") continue;
    if(Math.abs((Number(data[i][5]) || 0) - want) > 0.009) continue;
    if(!data[i][0]) continue;
    let day = "";
    try{ day = Utilities.formatDate(new Date(data[i][0]), Session.getScriptTimeZone(), "yyyy-MM-dd"); }catch(e){ continue; }
    if(day === dateStr) return true;
  }
  return false;
}

// Writes the note + category you typed back into the right row.
// Writes the note + category you typed back into the right row, and
// teaches the smart category engine this merchant -> category mapping
// (same as confirming a category correction on Telegram).
// amount is optional — only the History screen's edit flow sends it
// (Pending never does, since the parsed amount is trusted there). This
// same function backs both "add a note to a pending transaction" and
// "edit a past transaction," since editing a category/type later should
// teach SmartMemory/TypeVotes exactly like a first-time correction does
// (confirmed with the user 2026-08-08) — reusing this function is what
// gets that for free instead of writing a second, parallel code path.
// ---------------------------------------------------------------------
// STALE-CARD SAFEGUARD (added 2026-10-11)
//
// PLAIN-ENGLISH: the app saves a note by ROW NUMBER ("write this to row 412").
// But row numbers move: a bank-statement reconcile re-sorts the whole sheet,
// and a card left open on a backgrounded app, a second device, or an old
// notification still holds the OLD number - so its save could land on a
// DIFFERENT transaction. To stop that, every card the backend sends now
// carries a "fingerprint" (fp): a short code made ONLY from details that are
// never edited after a transaction arrives (date, time, direction, bank,
// reference, merchant). When the app saves, it sends the fingerprint back; the
// backend recomputes it for the target row and refuses the save if they differ,
// with a message that the list is out of date.
//
// Deliberately NOT part of the fingerprint: amount, note, category, type and
// mode, because the app itself lets you edit those - including them would
// cause false alarms after your own edits.
// A request WITHOUT a fingerprint (an old cached copy of the app, a demo
// card) is allowed through exactly as before.
// ---------------------------------------------------------------------
function rowFingerprint_(r){
  const tz = Session.getScriptTimeZone();
  const part = function(v, fmt){
    if(v instanceof Date && !isNaN(v.getTime())) return Utilities.formatDate(v, tz, fmt);
    return (v === null || v === undefined) ? "" : String(v).trim();
  };
  const ref = (r[6] === null || r[6] === undefined ? "" : String(r[6])).trim().replace(/^0+(?=\d)/, "");
  const cp  = (r[7] === null || r[7] === undefined ? "" : String(r[7])).toLowerCase().replace(/\s+/g, " ").trim();
  const text = [
    part(r[0], "yyyy-MM-dd"), part(r[1], "HH:mm"),
    String(r[3] || "").trim().toLowerCase(), String(r[2] || "").trim().toLowerCase(), ref, cp
  ].join("|");
  let h = 0x811c9dc5;                       // FNV-1a, 32-bit
  for(let i = 0; i < text.length; i++){
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

// ---- Friend share of a split payment (added 2026-10-12; see splits.js, "My spend counts
// only my share") ----
function txnFriendShare_(row){
  var amt = Number(row[5]) || 0;
  var v = Number(row[20]);
  return (isFinite(v) && v > 0 && v <= amt) ? v : 0;   // a share bigger than the payment is ignored, never trusted
}

function txnMyAmount_(row){
  var amt = Number(row[5]) || 0;
  var share = txnFriendShare_(row);
  if(!share) return amt;                              // no split: exactly the amount, untouched
  return Math.round((amt - share) * 100) / 100;
}

// The refusal sent back when a card no longer matches its row.
function staleRowResponse_(){
  return {
    ok: false, stale: true,
    error: "This list was out of date (the sheet changed since it loaded), so nothing was saved. It has been refreshed - please try again."
  };
}

// true = the row at this number is still the transaction the card showed
// (or no fingerprint was sent, i.e. an older app version).
function rowStillMatches_(sheet, row, expectFp){
  if(expectFp === undefined || expectFp === null || expectFp === "") return true;
  const live = sheet.getRange(row, 1, 1, 8).getValues()[0];
  return rowFingerprint_(live) === String(expectFp);
}

// opts (added 2026-10-11, all optional): { learnCategory: false } skips teaching the
// merchant's category memory; { learnTypeVote: false } skips adding a Need/Want vote.
// Used by a note typed into a notification, where the category and tag are the
// app's guesses rather than your own choices (see the saveNote route).
function saveTransactionNote(row, note, category, counterparty, type, amount, financialEvent, financialEventName, debtPerson, investmentInstrument, expectFp, opts){
  opts = opts || {};
  try{
    const sheet = dbSs_().getSheetByName("Transactions");

    // The app sends which row to write to — make sure it's a real data
    // row (not the header, not something out of range) before touching
    // the sheet. Row 1 is headers, so the smallest valid row is 2.
    if(!Number.isInteger(row) || row < 2 || row > sheet.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }

    // Stale-card safeguard (see rowFingerprint_): refuse BEFORE touching anything.
    if(!rowStillMatches_(sheet, row, expectFp)) return staleRowResponse_();

    // Saving the SAME note, category and tag again (a double tap, or a notification
    // button retried after a lost reply) must not count as a second confirmation:
    // each save adds +1 to the note memory and a vote for the tag, and a note used
    // twice becomes "confident". Detected from what the row already holds.
    const prevNote = (sheet.getRange(row, 13).getValue() || "").toString().trim().toLowerCase();
    const prevCategory = (sheet.getRange(row, 14).getValue() || "").toString().trim();
    const prevType = (sheet.getRange(row, 17).getValue() || "").toString().trim();
    const prevFinancialEvent = (sheet.getRange(row, 18).getValue() || "").toString().trim(); // column R, before this save (for "un-saving" below)
    const prevNoteRaw = (sheet.getRange(row, 13).getValue() || "").toString();               // exact old note and amount: what the automatic Savings entry was logged with
    const prevAmountRaw = Number(sheet.getRange(row, 6).getValue()) || 0;
    const isRepeatSave = prevNote !== "" &&
      prevNote === (note || "").toString().trim().toLowerCase() &&
      prevCategory === (category || "").toString().trim() &&
      prevType === (type || "").toString().trim();

    // What the row held BEFORE this save, for the admin counters only (adminStats.js: was the reading checked and right, was the guess
    // kept). Read now because the amount is overwritten below. Never affects the save.
    let adminMeta = null;
    try{ const mr = sheet.getRange(row, 1, 1, 12).getValues()[0]; adminMeta = { bank: mr[2], channel: mr[8], source: mr[9], dateValue: mr[0], sender: mr[11], prevAmount: mr[5] }; }catch(ignoreMeta){}

    sheet.getRange(row, 13).setValue(note);     // column M
    sheet.getRange(row, 14).setValue(category); // column N

    // Direction (added 2026-10-14): when the app could not tell from the SMS whether money was SPENT or RECEIVED (a bank wording it has
    // not met yet), the person says so on the card. Only ever fills a BLANK Type (column D); a row that already has one is never flipped.
    const wantedDirection = String(opts.direction || "").toLowerCase();
    if((wantedDirection === "debit" || wantedDirection === "credit") && !String(sheet.getRange(row, 4).getValue() || "").trim()){
      sheet.getRange(row, 4).setValue(wantedDirection);           // column D
    }

    if(amount !== undefined && amount !== null && amount !== ""){
      sheet.getRange(row, 6).setValue(Number(amount)); // column F
    }

    // "Not income" is a one-off label for a credit (a payback or refund): never remembered for the person, or a later payment TO them would be
    // suggested as "Not income" (2026-10-31).
    if(counterparty && !isRepeatSave && opts.learnCategory !== false && category !== "Not income"){
      handleCategoryCorrection(counterparty, category, "Other");
    }

    // Rent/EMI/Investment/Saving — see financialEvents.js. Written on
    // the row itself (so it's remembered exactly, never re-guessed
    // later, same reasoning as column Q below).
    //
    // Saving (added 2026-08-10) is different from the other three: it's
    // detected purely from the note ("saving"/"savings" — isSavingsNote)
    // rather than a confirm-chip, same trust-what-you-typed reasoning as
    // Lending — so it can apply even though the frontend never sent a
    // financialEvent for it. An explicit chip selection always wins if
    // one was actually sent.
    //
    // The Saving BUTTON counts the same way (added 2026-10-17): tapping Saving on a payment you
    // SENT means "this money went into savings", so it is left out of Spent and logged on the
    // Savings screen exactly like the word "saving" in the note. A lending transfer never counts.
    const savedDirection = (sheet.getRange(row, 4).getValue() || "").toString().toLowerCase(); // column D
    // Only a person's own choice (opts.typeChosen), only on money sent, never over a Rent/EMI/Investment marker.
    const savingButtonTapped = opts.typeChosen === true && opts.autoType !== true && type === "Saving" && savedDirection === "debit" &&
      !isLendingTransfer(counterparty, note) && (prevFinancialEvent === "" || prevFinancialEvent === "Saving");
    const effectiveFinancialEvent = financialEvent || (isSavingsNote(note) ? "Saving" : "") || (savingButtonTapped ? "Saving" : "");
    const effectiveFinancialEventName = financialEvent ? financialEventName : null;

    // This payment WAS a saving before this save (column R). Whatever the new save is, the automatic
    // Savings-screen entry the app wrote for it has to be dealt with first, using the OLD date/amount/note it
    // was logged with:
    //   - changed away from Saving: take the entry back out and clear the marker;
    //   - still a Saving but the amount or note changed: take the old entry out, then log the new one
    //     (otherwise an edit would log a second entry and double-count the saving).
    // Only an exact, single match that belongs to no other Saving payment is removed (undoAutoLogSaving,
    // savingEntryShared_). If it can not be removed safely it is left alone, nothing new is logged on top of it,
    // and the answer says so.
    const wasSaving = prevFinancialEvent === "Saving";
    const isSaving = effectiveFinancialEvent === "Saving";
    let savingUndo = null;
    let savingRelogSkipped = false;
    let savingLogResult = null;
    let investmentEventResult = null;      // what logging an "Investment" event on the Investments screen did, when it was tried
    let investmentUndo = null;
    if(wasSaving){
      try{
        const undoDateRaw = sheet.getRange(row, 1).getValue();
        const undoDateStr = Utilities.formatDate(new Date(undoDateRaw), Session.getScriptTimeZone(), "yyyy-MM-dd");
        if(savingEntryShared_(sheet, row, undoDateStr, prevAmountRaw)){
          savingUndo = { removed: false, reason: "shared" };
        }else{
          savingUndo = undoAutoLogSaving(undoDateStr, prevAmountRaw, prevNoteRaw);   // the amount and note it was logged with
        }
      }catch(undoErr){
        logAI("SAVING_UNDO_ERROR", undoErr.toString());
        savingUndo = { removed: false, reason: "error" };
      }
      if(!isSaving && !effectiveFinancialEvent) sheet.getRange(row, 18).setValue(""); // column R
    }

    if(effectiveFinancialEvent){
      if(isSaving && wasSaving && !(savingUndo && savingUndo.removed)){
        // Still a saving and the old entry could not be taken out safely: keep the marker, do not log a second entry.
        writeFinancialEventCells_(sheet, row, "Saving", null);
        savingRelogSkipped = true;
      }else{
        // An Investment that was ALREADY logged for this payment (it is marked Investment on the row): saving it again must
        // not log a second entry. Unchanged holding and amount = nothing to do. A different holding or amount = take the old
        // entry out first, then log the new one; if the old one cannot be taken out safely it is left alone, nothing new is
        // logged on top of it (that would count the money twice) and the answer says so.
        let investmentAlreadyLogged = false;
        if(prevFinancialEvent === "Investment" && effectiveFinancialEvent === "Investment"){
          const oldInvName = (sheet.getRange(row, 19).getValue() || "").toString().trim();   // column S, still the old value
          const newInvAmount = Number(sheet.getRange(row, 6).getValue()) || 0;
          if(oldInvName === (effectiveFinancialEventName || "").toString().trim() && Math.abs(newInvAmount - prevAmountRaw) <= 0.005){
            investmentAlreadyLogged = true;
          }else{
            try{
              const oldRaw = sheet.getRange(row, 1).getValue();
              const oldStr = Utilities.formatDate(new Date(oldRaw), Session.getScriptTimeZone(), "yyyy-MM-dd");
              investmentUndo = undoAutoLogInvestment(sheet, row, oldStr, oldInvName, prevAmountRaw);
              if(!investmentUndo.removed && investmentUndo.reason !== "none") investmentAlreadyLogged = true;   // left alone: do not add another on top
            }catch(undoErr){
              logAI("INVESTMENT_UNDO_ERROR", undoErr.toString());
              investmentUndo = { removed: false, reason: "error" };
              investmentAlreadyLogged = true;
            }
          }
        }
        if(investmentAlreadyLogged){
          writeFinancialEventCells_(sheet, row, "Investment", effectiveFinancialEventName);
        }else{
          // Moved into a shared helper 2026-10-10 so the automatic "settle
          // known transactions" path (autoSettle.js) runs exactly the same
          // steps as a human tapping "Yes" on the chip — the two can never
          // drift apart. Behavior here is unchanged.
          const feResult = applyFinancialEventToRow_(sheet, row, effectiveFinancialEvent, effectiveFinancialEventName, counterparty, note);
          if(feResult && feResult.saving) savingLogResult = feResult.saving;
          if(feResult && feResult.investment) investmentEventResult = feResult.investment;
        }
      }
    }

    // "No, regular spend" (added 2026-10-14): remember that the person looked at the Rent/EMI/Investment
    // suggestion for THIS payment and said no, so History stops listing it under "Needs attention" and
    // stops re-asking. Own column (V, "EventDeclined") so column R keeps meaning only Rent/EMI/Investment.
    // Confirming an event later clears it.
    // "No, regular spend" on a payment that WAS an Investment: take its automatic Investments entry back out (only an exact,
    // single match that belongs to no other payment, see undoAutoLogInvestment) and clear the marker, like un-saving a Saving.
    if(opts.eventDeclined === true && !effectiveFinancialEvent && prevFinancialEvent === "Investment"){
      try{
        const prevName = (sheet.getRange(row, 19).getValue() || "").toString().trim();   // column S, still the old value
        const undoRaw = sheet.getRange(row, 1).getValue();
        const undoStr = Utilities.formatDate(new Date(undoRaw), Session.getScriptTimeZone(), "yyyy-MM-dd");
        investmentUndo = undoAutoLogInvestment(sheet, row, undoStr, prevName, prevAmountRaw);
        sheet.getRange(row, 18).setValue("");   // column R: the payment is regular spend again, as the person said
        sheet.getRange(row, 19).setValue("");   // column S
      }catch(undoErr){
        logAI("INVESTMENT_UNDO_ERROR", undoErr.toString());
        investmentUndo = { removed: false, reason: "error" };
      }
    }
    if(opts.eventDeclined === true && !effectiveFinancialEvent){
      setEventDeclinedMarker_(sheet, row, true);
    }else if(effectiveFinancialEvent){
      setEventDeclinedMarker_(sheet, row, false);
    }

    // Debts auto-linking (added 2026-08-10) — a lending-flavored note
    // ("lent to Raj", "Raj paid back") with a confirmed person creates
    // or settles a real entry in the Debts tab. Separate from the
    // Financial Event block above — Lending isn't a Financial Event in
    // that schema sense (see docs/features/financial-events.md's
    // "Lending" section), it's handled entirely through
    // isLendingTransfer/classifyDebtDirection instead. debtPerson only
    // arrives when the frontend recognized (or the user confirmed) a
    // specific person live as the note was typed — direction itself is
    // always recomputed here server-side from the row's own Type and
    // note, never trusted from the frontend.
    //
    // Once per payment (added 2026-10-14): Transactions column W ("DebtLinked") is set to
    // "YES" the first time this payment really creates / settles a debt. Saving the same
    // payment again (a second Save tap, or an edit to its note) must NOT add another debt or
    // apply the repayment twice. Found when four Save taps on one Rs.94 payment made four
    // identical debts.
    let debtResult = null;
    if(debtPerson){
      if(isDebtLinkedMarker_(sheet, row)){
        debtResult = { logged: false, reason: "already linked" };
      }else{
        const savedTxnType = (sheet.getRange(row, 4).getValue() || "").toString().toLowerCase(); // column D
        const debtAmount = Number(sheet.getRange(row, 6).getValue()) || 0; // column F
        debtResult = handleDebtAutoLink(savedTxnType, note, debtPerson, debtAmount);
        if(debtResult && (debtResult.logged === true || debtResult.ok === true)){
          // Its own try/catch: the debt already exists, so a hiccup writing the marker must not turn this
          // save into a reported failure (a retry would then add a duplicate debt).
          try{ setDebtLinkedMarker_(sheet, row); }
          catch(markerErr){ logAI("DEBT_LINK_MARKER_ERROR", markerErr.toString()); }
        }
      }
    }

    // Investment-instrument note match (added 2026-08-11) — see
    // investmentInstruments.js's file header for why this is deliberately
    // SEPARATE from the Financial Event block above (it doesn't touch
    // columns R/S, doesn't use the FinancialEvents amount-matching
    // memory, and doesn't exclude anything from spend totals — a
    // note-recognized stock/fund purchase, e.g. "Tata Steel shares", is
    // still real, ordinary day-to-day spend from the bank's point of
    // view, unlike a Rent/EMI/SIP obligation). This ONLY adds a matching
    // row to the Investments portfolio tracker (via autoLogInvestment).
    //
    // skipDuplicateCheck=true (added 2026-08-11, same day, after
    // change-reviewer + ui-ux-expert both flagged this as worth
    // reconsidering) — this path does NOT use autoLogInvestment's
    // "likely duplicate" guard, unlike the Financial Event/SIP call
    // above. Reasoning: a note-matched confirm is already an explicit,
    // one-tap HUMAN decision — the same trust level as the manual
    // "+ Log an Investment" form, which has no duplicate check at all.
    // Silently dropping a real, just-confirmed purchase because it
    // happens to land near a similar amount within 3 days (e.g. two
    // separate top-ups of the same stock) would do more harm than good.
    // See autoLogInvestment's own comment (financialEvents.js) for the
    // full reasoning — the Financial Event/SIP call site keeps the
    // duplicate check exactly as it was, unaffected by this.
    //
    // Need/Want/Saving IS still skipped for it, though — decided with
    // the user 2026-08-11: buying a stock/fund isn't a spending decision
    // in the Need/Want/Saving sense either, same reasoning already
    // applied to Rent/EMI/Investment Financial Events and to Lending.
    // See `investmentInstrumentValid` below, used in the column-Q gate.
    // instrumentInstrument is validated against InvestmentInstruments
    // here too — never trust a name from the frontend without checking
    // it server-side, same defense-in-depth pattern as everything else
    // in this function.
    let investmentLogged = false;
    let investmentInstrumentValid = false;
    if(investmentInstrument){
      const instrumentCheck = validateInvestmentInstrumentName_(investmentInstrument);
      if(instrumentCheck.ok){
        investmentInstrumentValid = true;
        const invTxnDateRaw = sheet.getRange(row, 1).getValue(); // column A
        const invTxnDateStr = Utilities.formatDate(new Date(invTxnDateRaw), Session.getScriptTimeZone(), "yyyy-MM-dd");
        const invAmount = Number(sheet.getRange(row, 6).getValue()) || 0; // column F, reflects the edit above if any
        const logResult = autoLogInvestment(invTxnDateStr, instrumentCheck.name, invAmount, note, true); // skipDuplicateCheck
        investmentLogged = !!logResult.logged;
      }
    }

    // Save the actual chosen type ON this transaction (column Q) whenever
    // one was sent and it isn't a recognized loan/repayment. This is
    // separate from the vote below (which only feeds FUTURE suggestions
    // for a merchant) — column Q is per-TRANSACTION, so it never needs a
    // counterparty to exist. Found and fixed 2026-08-10: this used to be
    // wrongly gated behind `counterparty` being present, which meant
    // "wallet"-mode transactions (no merchant identity — common for
    // wallet-balance debits, unlike UPI-to-merchant payments) could never
    // save a type at all, and the error message wrongly blamed "looks
    // like a loan/repayment" when the real reason was completely
    // unrelated. Column Q's write no longer depends on counterparty;
    // only the per-merchant vote below still does, since a vote without
    // a merchant to attribute it to wouldn't mean anything.
    //
    // typeSaved is reported back below — a silent skip here once looked
    // identical to success from the caller's side (found 2026-08-10: a
    // false-positive bug in isLendingTransfer meant real Need/Want/Saving
    // choices were being silently dropped on ordinary transactions, while
    // note/category still saved fine and the response still said "ok").
    // Never trust a save as fully complete without checking this again.
    //
    // Also skipped when financialEvent is set — a confirmed Rent/
    // Investment payment isn't spending at all, so Need/Want/Saving
    // isn't a meaningful question for it (confirmed with the user
    // 2026-08-10, as part of the wider Category/Financial Event design).
    //
    // Also skipped when investmentInstrumentValid is true (added
    // 2026-08-11) — a note-matched stock/one-time-fund purchase (see
    // the block above) isn't a Need/Want/Saving decision either, same
    // reasoning as Rent/EMI/Investment Financial Events, confirmed with
    // the user. Uses investmentInstrumentValid (whether the NAME
    // validated), not investmentLogged (whether the row actually got
    // written) — a likely-duplicate skip inside autoLogInvestment still
    // means this transaction IS a confirmed investment purchase, so the
    // question should stay skipped either way.
    //
    // Also skipped for a credit card bill payment or wallet top-up
    // (checked here, server-side, from the row's own stored Mode/
    // Reference rather than anything the frontend sends — same defense-
    // in-depth reasoning as everything else in this function). Decided
    // with the user 2026-08-10: unlike Rent/EMI/Investment, these two
    // are already trusted enough to silently skip the spend total, so
    // there's no real safety benefit to still asking about them — a
    // wrong detection already hides the row from every total either way.
    const savedMode = (sheet.getRange(row, 5).getValue() || "").toString(); // column E
    const savedAmount = Number(sheet.getRange(row, 6).getValue()) || 0; // column F
    const savedReference = (sheet.getRange(row, 7).getValue() || "").toString(); // column G
    const isNonSpendTransfer = isCreditCardBillPayment(savedMode, counterparty, note, savedAmount) || isWalletTopUp(counterparty, savedReference);

    let typeSaved = false;
    // (A Saving event is the one exception: the tag stays on the row when it IS "Saving", so the
    // Need/Want/Saving chart and the learning still see it.)
    const eventBlocksType = !!effectiveFinancialEvent && !(effectiveFinancialEvent === "Saving" && type === "Saving");
    if(type && !isLendingTransfer(counterparty, note) && !eventBlocksType && !isNonSpendTransfer && !investmentInstrumentValid){
      sheet.getRange(row, 17).setValue(type); // column Q
      typeSaved = true;

      // The per-merchant learning pool genuinely needs a merchant name to
      // attribute the vote to — skip it (but still keep the column Q
      // save above) when there isn't one.
      if(counterparty && !isRepeatSave && opts.learnTypeVote !== false){
        const voteAmount = Number(sheet.getRange(row, 6).getValue()) || 0; // column F, reflects the edit above if any
        recordTypeVote(counterparty, voteAmount, type);
      }
    }

    // Remember this note against the merchant (+ amount band) so it can be
    // suggested again later — see noteMemory.js / docs/features/note-memory.md.
    if(counterparty && note && !isRepeatSave){
      const noteAmount = Number(sheet.getRange(row, 6).getValue()) || 0; // column F, reflects the edit above if any
      recordNoteUsage(counterparty, noteAmount, note);
    }

    // Admin counters (adminStats.js). Counts only, after everything above succeeded; a problem here can never change the answer.
    if(adminMeta && typeof adminRecordNoteSaved_ === "function"){
      try{
        adminRecordNoteSaved_({ channel: adminMeta.channel, source: adminMeta.source, dateValue: adminMeta.dateValue, bank: adminMeta.bank, sender: adminMeta.sender, prevAmount: adminMeta.prevAmount, noCount: opts.noCount === true,
          prevNote: prevNote, prevCategory: prevCategory, prevType: prevType, category: category, type: type, amount: amount,
          isRepeatSave: isRepeatSave, autoType: opts.autoType === true, guess: opts.guess || null });
      }catch(ignoreAdmin){}
    }

    return { ok:true, typeRequested: !!type, typeSaved: typeSaved, savedType: typeSaved ? type : "", investmentLogged: investmentLogged,
             savingEvent: effectiveFinancialEvent === "Saving",
             // false = counted as a saving but NOT added to the Savings screen (an entry for the same amount was already there)
             savingLogged: savingLogResult ? savingLogResult.logged === true : null,
             savingUndone: !!(savingUndo && savingUndo.removed), savingUndoKept: !!(savingUndo && !savingUndo.removed) || savingRelogSkipped,
             // false = marked as an Investment but NOT added to the Investments screen (the same holding already had that amount within 3 days)
             eventInvestmentLogged: investmentEventResult ? investmentEventResult.logged === true : null,
             investmentUndone: !!(investmentUndo && investmentUndo.removed), investmentUndoKept: !!(investmentUndo && !investmentUndo.removed && investmentUndo.reason !== "none"),
             debtLinked: !!(debtResult && (debtResult.logged === true || debtResult.ok === true)),
             debtAlreadyLinked: !!(debtResult && debtResult.reason === "already linked") };
  }catch(err){
    return { ok:false, error: err.toString() };
  }
}

// "Self-learning spam filter" — added 2026-09-18. Sometimes a
// promotional/spam SMS wrongly slips past the SMS parser (a separate
// Apps Script project, sms-parser-backend/Code.js) and gets saved as an
// "UNCERTAIN" transaction — shown in Pending with its Counterparty
// prefixed "NEEDS REVIEW: " (see that project's own comments for why
// UNCERTAIN exists: it's the safety net that means a real transaction
// in an unrecognized format never gets silently dropped, at the cost of
// occasionally saving something that isn't a transaction at all).
//
// This lets the user mark one of those "not a real transaction"
// themselves, right from the Pending screen, in one tap. Two things
// happen: (1) the row is ARCHIVED — copied in full to a new
// Transactions_Ignored sheet, never deleted-and-forgotten, so nothing
// about the original message is unrecoverable if the learning is ever
// wrong later — and (2) if the message text is specific enough to
// safely generalize from, a "fingerprint" of it is saved to a new
// LearnedSpamPatterns sheet.
//
// CAUGHT BY change-reviewer BEFORE THIS SHIPPED (2026-09-18): the first
// version of this used sheet.deleteRow(row) to remove the original —
// but EVERY row number this whole app hands out (Pending, History) is
// just "this transaction's current position in the sheet." Deleting a
// row shifts every row below it up by one, so any other Pending card or
// History entry already on screen, whose row number was below the one
// just removed, would silently start pointing at the WRONG transaction
// — a later Save on one of those could attach a note/category/tag to a
// completely unrelated real transaction with no error shown. This is
// the first action in the whole app that would have removed a row at
// all (every other action only ever edits a row's own columns in
// place), so this exact danger never existed before it.
//
// Fixed at the root instead of patched around: this clears the row's
// own cells in place (same row number, same position, nothing below it
// moves) rather than deleting it. A cleared row is harmless everywhere
// else that reads Transactions — getPendingTransactions/
// getTransactionHistory both require column P ("Processed") to equal
// "YES" before showing anything, and getTodaySummary/getMonthlyAnalysis
// both skip any row with a blank date (`if(!rawDate) continue`) — so a
// cleared row simply becomes invisible everywhere, permanently, with no
// risk of ever being silently counted as real spend. The one accepted
// trade-off: the now-empty row stays physically present in Transactions
// forever (a small cosmetic cost), instead of the sheet shrinking —
// worth it, since re-numbering every row below it is exactly the
// mechanism that caused the bug in the first place.
//
// SECOND ROUND — change-reviewer caught a further, more severe gap in
// the fix above (2026-09-18): Google Sheets' getLastRow() reports "the
// last row that has ANY content" — so if the row being cleared happens
// to be the sheet's actual trailing row (nothing after it), a plain
// clearContent() genuinely makes getLastRow() drop by one, even though
// the row still physically exists. The separate sms-parser-backend
// project's saveTransaction() uses appendRow(), which always targets
// "current last row + 1" — so a brand-new REAL transaction arriving
// right after could land on that exact same, just-recycled row number.
// Since the cleared row already had Processed="YES" (required by the
// guard above), processNewTransactions()'s own row bookmark
// (lastCheckedRow, in backend/transactions.js) had already moved past
// that row number — so the new transaction landing there would never
// be scanned again: never marked Processed, never pushed, never shown
// anywhere. Silent, total loss of a real transaction — worse than the
// original bug, and specifically the one failure mode this whole
// SMS-ingestion subsystem exists to prevent.
//
// Fixed by never letting the row go fully blank: column P (Processed)
// is explicitly set to "IGNORED" — never "YES", never blank — instead
// of being cleared along with everything else. This alone guarantees
// the row always has content, so getLastRow() can never shrink past it,
// no matter which row it is. "IGNORED" still fails every existing
// `!== "YES"` / `=== "YES"` check exactly like blank did (see
// getPendingTransactions/getTransactionHistory), so nothing about
// visibility changes — and it doubles as a self-documenting trace for
// anyone looking at the raw Sheet later, instead of an unexplained
// empty row.
//
// IMPORTANT — this function only RECORDS the removal + the learned
// pattern. The actual "does a new incoming SMS match a learned
// pattern, so should it be silently ignored" check lives entirely in
// the OTHER project, sms-parser-backend/Code.js (a separate Apps
// Script project that reads/writes this same spreadsheet) — this file
// never checks LearnedSpamPatterns itself. The safety guarantee the
// whole feature depends on: that other project's check may only ever
// affect a message it already classified UNCERTAIN — it can never
// override a confidently-detected real transaction. See
// docs/features/spam-learning.md for the full design, including why
// that guarantee matters.
function markNotATransaction(row, expectFp){
  try{
    const sheet = dbSs_().getSheetByName("Transactions");

    if(!Number.isInteger(row) || row < 2 || row > sheet.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }

    const data = sheet.getDataRange().getValues();
    const rowValues = data[row - 1];

    // Stale-card safeguard (see rowFingerprint_): the card must still be this row.
    if(expectFp !== undefined && expectFp !== null && expectFp !== "" && rowFingerprint_(rowValues) !== String(expectFp)){
      return staleRowResponse_();
    }

    // Same guard getPendingTransactions() uses to decide what still
    // counts as "pending" — defends against a stale row number sent
    // from the frontend (e.g. the Pending list changed underneath the
    // user, or this row was already noted, before the tap landed).
    // Never archive/delete a row that isn't genuinely still untouched.
    const processed = (rowValues[15] || "").toString().trim(); // column P
    const note       = (rowValues[12] || "").toString().trim(); // column M
    if(processed !== "YES" || note){
      return { ok:false, error:"This one isn't pending anymore (it looks like it was already noted, or isn't a real row) — nothing was changed." };
    }

    // Read RawSMS/Sender fresh from the row itself — never trust the
    // frontend to send these, same "always re-read from the sheet"
    // rule the rest of this file already follows for anything that
    // matters (e.g. saveTransactionNote re-reads Mode/Reference itself).
    const rawSms = (rowValues[10] || "").toString(); // column K
    const sender = (rowValues[11] || "").toString(); // column L

    // Only teach the spam filter from a message the reader itself was unsure about (its counterparty starts with "NEEDS REVIEW").
    // A normal, readable payment that someone removed (maybe by mistake) must never become a "learned junk" pattern. (2026-10-15)
    const looksLikeJunk = /^NEEDS REVIEW/i.test((rowValues[7] || "").toString().trim());

    // 1. Archive the FULL row, exactly as it is, before touching
    // anything else — this is a move, not a delete-and-forget.
    const ignoredSheet = getTransactionsIgnoredSheet_();
    ignoredSheet.appendRow(rowValues);

    // 2. Try to learn a reusable spam pattern from it — only when
    // there's real text to learn from, AND the normalized template is
    // specific enough to safely generalize from (a minimum-specificity
    // guard: a very short/generic template — e.g. just "<NUM>" left
    // over after stripping numbers/links/whitespace — could
    // coincidentally match a completely unrelated future message, so
    // it's deliberately skipped rather than trusted). The row is still
    // archived and removed either way — the user's immediate "get this
    // out of Pending" result never depends on whether a learning rule
    // could safely be created from it.
    let patternLearned = false;
    // A friend's own message is never copied into the OWNER's learned-spam list (that list lives in the owner's Sheet and would
    // hold the friend's message text). The row is still archived and cleared in the friend's own space.
    const isFriendData = (typeof V2DB_REQ_ !== "undefined") && !!V2DB_REQ_ && String(V2DB_REQ_.user).toLowerCase() !== String(PWA_ALLOWED_EMAIL).toLowerCase();
    if(isFriendData && rawSms && sender && looksLikeJunk){
      // A friend's own junk list lives in HER private space (her new SMS path, smsIn.js, reads it there); never in the owner's Sheet.
      const friendTemplate = normalizeForFingerprint(rawSms);
      if(friendTemplate.length >= 20){
        const hers = dbSs_().getSheetByName("LearnedSpamPatterns") || dbSs_().insertSheet("LearnedSpamPatterns");
        hers.appendRow([new Date(), sender, friendTemplate, rawSms]);
        patternLearned = true;
      }
    }
    if(!isFriendData && rawSms && sender && looksLikeJunk){
      const template = normalizeForFingerprint(rawSms);
      if(template.length >= 20){
        // The owner's Google Sheet list is what the OLD SMS reader reads. The new server (Cloud Functions) has no Google Sheet at all, so
        // there only the private list is taught (the new SMS door reads that one). On Apps Script nothing changes.
        const onNewServer = (typeof V2_ON_NEW_SERVER_ !== "undefined") && !!V2_ON_NEW_SERVER_;
        let sheetTaught = false;
        if(!onNewServer){
          const patternsSheet = getLearnedSpamPatternsSheet_();
          patternsSheet.appendRow([new Date(), sender, template, rawSms]);
          sheetTaught = true;
        }
        // The owner on his private copy: the new SMS path (smsIn.js) reads learned junk from his private tab, so teach that too.
        let privateTaught = false;
        try{
          if((typeof V2DB_REQ_ !== "undefined") && V2DB_REQ_ && String(V2DB_REQ_.user).toLowerCase() === String(PWA_ALLOWED_EMAIL).toLowerCase()){
            const privateTab = dbSs_().getSheetByName("LearnedSpamPatterns") || dbSs_().insertSheet("LearnedSpamPatterns");
            privateTab.appendRow([new Date(), sender, template, rawSms]);
            privateTaught = true;
          }
        }catch(ignorePrivate){}
        patternLearned = sheetTaught || privateTaught;
      }
    }

    // 3. Clear the original row's cells — see the comment above this
    // function for why this clears in place rather than deleting the
    // row outright. The data now lives in Transactions_Ignored; this
    // row becomes permanently invisible to every screen that reads
    // Transactions, without shifting anything below it.
    //
    // Column P (Processed, 1-based column 16) is deliberately NOT left
    // blank like every other column — it's set to "IGNORED" instead, so
    // the row can never look fully empty to Google Sheets. See the
    // "SECOND ROUND" comment above this function for exactly why that
    // matters (getLastRow() shrinking on a cleared trailing row, and a
    // brand-new real transaction silently landing on the recycled row
    // number). "IGNORED" still fails every existing Processed==="YES"
    // check in this codebase exactly like blank did — visibility is
    // completely unaffected, only the emptiness-detection risk is.
    const tombstoneRow = new Array(rowValues.length).fill("");
    tombstoneRow[15] = "IGNORED"; // column P — see comment above
    sheet.getRange(row, 1, 1, rowValues.length).setValues([tombstoneRow]);

    // Tells the frontend whether a reusable pattern was actually
    // learned (the message might have been too short/generic to safely
    // generalize from, per the guard above) — so it can be honest about
    // whether a similar message is guaranteed to be caught automatically
    // next time, rather than always claiming so. Same "don't let two
    // different outcomes look identical" rule this app already applies
    // elsewhere (e.g. saveTransactionNote's typeSaved/investmentLogged).
    // Admin counters (adminStats.js): a message the reader had flagged itself ("NEEDS REVIEW") that turned out to be junk is the system
    // working; a confidently-read payment that was removed counts against the Reading score (unless it is put back with Undo).
    try{ if(typeof adminRecordRemoval_ === "function") adminRecordRemoval_({ channel: rowValues[8], source: rowValues[9], dateValue: rowValues[0], bank: rowValues[2], sender: sender, needsReview: looksLikeJunk, restored: false }); }catch(ignoreAdmin){}
    // archiveRow + fp let the app offer "Undo" right away (restoreIgnoredTransaction below).
    return { ok:true, patternLearned: patternLearned, archiveRow: ignoredSheet.getLastRow(), fp: rowFingerprint_(rowValues) };
  }catch(err){
    return { ok:false, error: err.toString() };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// UNDO FOR "NOT A TRANSACTION" (added 2026-10-15). Found live: a friend tapped it on a REAL payment by mistake and there was
// no way back (the archive in Transactions_Ignored was never read by anything). Now:
//   getIgnoredTransactions()  - the recently removed items (newest first, last 60 days, at most 30) for a "Removed items" list;
//   restoreIgnoredTransaction(archiveRow, fp) - puts one back into Transactions as a normal Pending item (Processed "YES", no note),
//     unless a live row with the same real reference and amount already exists (a resync may have saved it again), forgets the
//     learned-junk pattern that tap created (if any), and marks the archive row "RESTORED" so it can't be restored twice.
// The archive row's own column P stays "YES" until restored, so the list only shows items still removed.
// ---------------------------------------------------------------------------------------------------------------------------
function getIgnoredTransactions(){
  try{
    const sh = dbSs_().getSheetByName("Transactions_Ignored");
    if(!sh || sh.getLastRow() < 2) return { ok:true, items:[] };
    const data = sh.getDataRange().getValues();
    const tz = Session.getScriptTimeZone();
    const cutoff = Date.now() - 60 * 86400000;
    const fmt = function(v, f){ try{ const d = new Date(v); return isNaN(d.getTime()) ? "" : Utilities.formatDate(d, tz, f); }catch(e){ return ""; } };
    const items = [];
    for(let i = data.length - 1; i >= 1 && items.length < 30; i--){
      const r = data[i];
      if(String(r[15] || "").trim() !== "YES") continue;
      const t = new Date(r[0]).getTime();
      if(isNaN(t) || t < cutoff) continue;
      items.push({
        archiveRow: i + 1, fp: rowFingerprint_(r),
        date: fmt(r[0], "dd MMM yyyy"), time: fmt(r[1], "HH:mm"),
        amount: Number(r[5]) || 0, type: String(r[3] || ""), mode: String(r[4] || ""),
        counterparty: String(r[7] || ""), sms: String(r[10] || "").slice(0, 220)
      });
    }
    return { ok:true, items: items };
  }catch(err){
    return { ok:false, error: err.toString() };
  }
}

// Blanks every learned-junk pattern that came from this exact message (same sender + same fingerprint). Blank rows are harmless:
// the readers ignore a pattern shorter than 20 characters. Returns how many were forgotten.
function forgetLearnedSpam_(sender, rawSms){
  const template = normalizeForFingerprint(String(rawSms || ""));
  if(template.length < 20 || !sender) return 0;
  const blank = function(sh){
    if(!sh || sh.getLastRow() < 2) return 0;
    const vals = sh.getDataRange().getValues();
    let n = 0;
    for(let i = 0; i < vals.length; i++){
      if(String(vals[i][1]) === String(sender) && String(vals[i][2]) === template){
        sh.getRange(i + 1, 1, 1, vals[i].length).setValues([new Array(vals[i].length).fill("")]);
        n++;
      }
    }
    return n;
  };
  let forgotten = 0;
  const isFriendData = (typeof V2DB_REQ_ !== "undefined") && !!V2DB_REQ_ && String(V2DB_REQ_.user).toLowerCase() !== String(PWA_ALLOWED_EMAIL).toLowerCase();
  const onNewServer = (typeof V2_ON_NEW_SERVER_ !== "undefined") && !!V2_ON_NEW_SERVER_;
  if(!isFriendData && !onNewServer){ forgotten += blank(getLearnedSpamPatternsSheet_()); }
  try{
    if((typeof V2DB_REQ_ !== "undefined") && V2DB_REQ_){ forgotten += blank(dbSs_().getSheetByName("LearnedSpamPatterns")); }
  }catch(ignorePrivate){}
  return forgotten;
}

function restoreIgnoredTransaction(archiveRow, expectFp){
  try{
    const ss = dbSs_();
    const arch = ss.getSheetByName("Transactions_Ignored");
    if(!arch || !Number.isInteger(archiveRow) || archiveRow < 2 || archiveRow > arch.getLastRow()){
      return { ok:false, error:"Invalid row." };
    }
    const r = arch.getDataRange().getValues()[archiveRow - 1];
    if(String(r[15] || "").trim() !== "YES"){
      return { ok:false, error:"This one was already restored (or isn't a removed transaction) — nothing was changed." };
    }
    if(expectFp !== undefined && expectFp !== null && expectFp !== "" && rowFingerprint_(r) !== String(expectFp)){
      return staleRowResponse_();
    }
    const txn = ss.getSheetByName("Transactions");
    const live = txn.getDataRange().getValues();
    // Already back? Same REAL reference and same amount in a live row (a resync can save the message again after it was removed).
    const ref = String(r[6] === null || r[6] === undefined ? "" : r[6]).trim();
    let alreadyBack = false;
    if(ref && ref.indexOf("NOREF_") !== 0){
      for(let i = 1; i < live.length; i++){
        if(String(live[i][6] === null || live[i][6] === undefined ? "" : live[i][6]).trim() === ref
           && Math.abs(Number(live[i][5]) - Number(r[5])) < 0.01
           && String(live[i][15] || "").trim() !== "IGNORED"){ alreadyBack = true; break; }
      }
    }
    if(!alreadyBack){
      const copy = r.slice();
      copy[15] = "YES";                  // Processed: it shows in Pending (needs YES and no note) without a second alert
      txn.appendRow(copy);
    }
    const forgotten = forgetLearnedSpam_(String(r[11] || ""), String(r[10] || ""));
    arch.getRange(archiveRow, 16).setValue("RESTORED");
    try{ if(typeof adminRecordRemoval_ === "function") adminRecordRemoval_({ channel: r[8], source: r[9], dateValue: r[0], bank: r[2], sender: String(r[11] || ""), needsReview: /^NEEDS REVIEW/i.test(String(r[7] || "")), restored: true }); }catch(ignoreAdmin){}
    return { ok:true, restored: !alreadyBack, alreadyBack: alreadyBack, patternsForgotten: forgotten };
  }catch(err){
    return { ok:false, error: err.toString() };
  }
}

// Auto-creates Transactions_Ignored the first time it's needed, with
// the exact same header row Transactions currently has — same
// "auto-create on first use" pattern already used elsewhere in this
// codebase (e.g. investmentInstruments.js's getInvestmentInstrumentsSheet_()).
function getTransactionsIgnoredSheet_(){
  const ss = dbSs_();
  let sheet = ss.getSheetByName("Transactions_Ignored");
  if(!sheet){
    sheet = ss.insertSheet("Transactions_Ignored");
    const txnSheet = ss.getSheetByName("Transactions");
    const header = txnSheet.getDataRange().getValues()[0];
    sheet.appendRow(header);
  }
  return sheet;
}

// Auto-creates LearnedSpamPatterns the first time it's needed.
function getLearnedSpamPatternsSheet_(){
  // Always the REAL Sheet, even for a person on the private copy: the SMS reader (a separate project) reads it from there.
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName("LearnedSpamPatterns");
  if(!sheet){
    sheet = ss.insertSheet("LearnedSpamPatterns");
    sheet.appendRow(["DateLearned", "Sender", "NormalizedTemplate", "ExampleRawSMS"]);
  }
  return sheet;
}

// Turns a raw SMS into a generalized "template" for matching similar
// future messages — strips out the parts that differ between two
// otherwise-identical messages (a link, a changing number like an
// amount or a promo code) so e.g. two copies of the same promotional
// SMS sent with two different phone numbers/amounts still normalize to
// the exact same template.
//
// MUST STAY BYTE-IDENTICAL to the separate copy of this same function
// in sms-parser-backend/Code.js (a different Apps Script project) — the
// two scripts can't share code directly, but both read/write the same
// LearnedSpamPatterns sheet on the same shared spreadsheet, so if the
// two implementations ever drift apart, a pattern learned here could
// fail to match the exact same message when the other project checks
// it later (or vice versa). Keep any future edit to this function in
// sync with that copy. See docs/features/spam-learning.md.
function normalizeForFingerprint(text) {
  return (text || "")
    .toString()
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "<URL>")
    .replace(/\d+/g, "<NUM>")
    .replace(/\s+/g, " ")
    .trim();
}

function verifyGoogleIdToken(idToken){
  try{
    if(!idToken) return null;

    // Every action (every tap in the app) used to call Google's own
    // servers here, EVERY single time, just to re-confirm "yes, this is
    // really Ronit" — that round trip over the internet was a big chunk
    // of the delay felt when switching tabs/months. Fixed 2026-08-12:
    // remember a verified token's result for a few minutes using Apps
    // Script's own fast built-in memory (CacheService), keyed by a hash
    // of the token itself (never the raw token — same reasoning as not
    // logging secrets). Same token string = same person, so re-asking
    // Google within that window is pure wasted time, not a real check.
    // Google's own token still expires on its own (about an hour), so
    // this only ever shortcuts repeat checks of a token that's already
    // been freshly verified.
    const cache = CacheService.getScriptCache();
    const cacheKey = "idtok_" + Utilities.base64EncodeWebSafe(
      Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)
    );
    const cached = cache.get(cacheKey);
    if(cached) return JSON.parse(cached);

    const response = UrlFetchApp.fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken),
      { muteHttpExceptions: true }
    );

    if(response.getResponseCode() !== 200) return null;

    const info = JSON.parse(response.getContentText());

    // Make sure the proof was issued for OUR app specifically
    if(info.aud !== PWA_CLIENT_ID) return null;

    // The email must be one Google itself has verified (added 2026-10-12, when friends
    // were allowed to sign in: never trust an email address nobody has proven they own).
    if(String(info.email_verified) !== "true") return null;

    const verified = { email: info.email, name: info.name || info.email };
    cache.put(cacheKey, JSON.stringify(verified), 300); // remember for 5 minutes
    return verified;

  }catch(err){
    return null;
  }
}

function jsonResponse(obj){
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}