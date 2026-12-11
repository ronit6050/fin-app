// Test for the 2026-12-11 "paid with points or cashback" feature. Run: node backend/tests/cardBillCredit.test.js
const fs = require("fs"), path = require("path"), vm = require("vm");
function assert(c, m){ if(!c){ console.error("FAIL: " + m); process.exitCode = 1; } else console.log("PASS: " + m); }
const store = {};
const sb = {
  PropertiesService: { getScriptProperties: function(){ return { getProperty: function(k){ return k in store ? store[k] : null; }, setProperty: function(k, v){ store[k] = v; } }; } },
  Utilities: { formatDate: function(d){ return new Date(d).toISOString().slice(0, 10); } },
  Session: { getScriptTimeZone: function(){ return "UTC"; } }, Logger: { log: function(){} }, console: console
};
sb.dbSs_ = function(){ return { getSheetByName: function(){ return null; } }; };
sb.dbProps_ = function(){ return sb.PropertiesService.getScriptProperties(); };
vm.createContext(sb);
["settings.js", "PWA.js"].forEach(function(f){ vm.runInContext(fs.readFileSync(path.join(__dirname, "..", f), "utf8"), sb, { filename: f }); });

const H = ["Date","Time","Bank","Type","Mode","Amount","Reference","Counterparty","Channel","Source","RawSMS","Sender","Note"];
const close = new Date(); close.setDate(close.getDate() - 10);
const before = new Date(close); before.setDate(before.getDate() - 3);
const after = new Date(close); after.setDate(after.getDate() + 3);
const mk = function(d, amt, note){ return [d, "10:00", "HDFC", "debit", "upi", amt, "", "cred club", "", "", "", "", note]; };
const data = [H, mk(after, 6444, "Credit card bill payment")];

assert(sb.getOutstandingCCPaidTotal_(data, close) === 6444, "no credit recorded -> only the real payment counts");
assert(sb.addCardBillCredit(57, "points").ok === true, "recording 57 works");
assert(sb.getOutstandingCCPaidTotal_(data, close) === 6501, "payment + 57 credit = 6501");
assert(sb.addCardBillCredit(0).ok === false && sb.addCardBillCredit("abc").ok === false && sb.addCardBillCredit(-5).ok === false, "zero, junk and negative amounts are refused");
// a credit recorded before the bill closed belongs to an older bill
assert(sb.getOutstandingCCPaidTotal_([H], new Date(Date.now() + 86400000)) === 0, "a credit dated before this bill's close is not counted for it");
