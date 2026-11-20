/**
 * Job application tracker - Google Apps Script bound to your Google Sheet.
 *
 * Setup (once):
 *   1. In the Sheet: Extensions > Apps Script. Paste this file, save.
 *   2. Run the function `setup` (authorize when asked). It creates the "הגשות" tab and a
 *      secret token, and shows the token in the execution log.
 *   3. Deploy > New deployment > type "Web app", Execute as: Me, Who has access: Anyone.
 *      Copy the web app URL.
 *   4. In the terminal: gh secret set TRACKER_URL / TRACKER_TOKEN --repo zili12/job-radar-il
 *
 * The bot POSTs JSON: {token, action: "append", row: {...}} or {token, action: "update", job_id, fields: {...}}.
 * Rows are matched by job_id, so a repeated append is ignored.
 */

const SHEET_NAME = 'הגשות';
const COLUMNS = [
  ['job_id', 'מזהה'],
  ['applied_at', 'תאריך הגשה'],
  ['company', 'חברה'],
  ['title', 'משרה'],
  ['url', 'קישור'],
  ['source', 'מקור'],
  ['score', 'ציון'],
  ['location', 'מיקום'],
  ['via', 'דרך מי'],
  ['cv', 'קורות חיים'],
  ['status', 'סטטוס'],
  ['notes', 'הערות'],
  ['reason', 'למה מתאים'],
  ['description', 'תיאור המשרה'],
];
const KEYS = COLUMNS.map(c => c[0]);

function setup() {
  const sh = getSheet_();
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('TOKEN');
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
    props.setProperty('TOKEN', token);
  }
  Logger.log('Sheet ready: ' + sh.getName());
  Logger.log('TRACKER_TOKEN = ' + token);
}

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(COLUMNS.map(c => c[1]));
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, COLUMNS.length).setFontWeight('bold');
    sh.setRightToLeft(true);
    sh.hideColumns(1);                                  // job_id: internal
    sh.setColumnWidth(KEYS.indexOf('description') + 1, 400);
  }
  return sh;
}

function findRow_(sh, jobId) {
  if (!jobId) return 0;
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(jobId)) return i + 2;
  return 0;
}

function safe_(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;  // no formula injection
  return v;
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return out_({ok: true, service: 'job-tracker'});
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return out_({ok: false, error: 'bad json'}); }
  if (!body.token || body.token !== PropertiesService.getScriptProperties().getProperty('TOKEN')) {
    return out_({ok: false, error: 'auth'});
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = getSheet_();
    if (body.action === 'append') {
      const row = body.row || {};
      if (findRow_(sh, row.job_id)) return out_({ok: true, duplicate: true});
      sh.appendRow(KEYS.map(k => safe_(row[k])));
      return out_({ok: true});
    }
    if (body.action === 'update') {
      const r = findRow_(sh, body.job_id);
      if (!r) return out_({ok: false, error: 'not found'});
      Object.keys(body.fields || {}).forEach(k => {
        const col = KEYS.indexOf(k);
        if (col >= 0) sh.getRange(r, col + 1).setValue(safe_(body.fields[k]));
      });
      return out_({ok: true});
    }
    return out_({ok: false, error: 'unknown action'});
  } finally {
    lock.releaseLock();
  }
}
