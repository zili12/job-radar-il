/**
 * Job radar - Google Apps Script bound to your private "מעקב הגשות" Google Sheet.
 *
 * What it does:
 *   - poll() runs every minute: reads the Telegram bot's button presses and messages.
 *       "הגשתי"        -> a row in the "הגשות" tab, then two questions: through whom, which CV.
 *       a CV file      -> saved to the Drive folder "קורות חיים שנשלחו", linked in the row.
 *       a job link     -> a row for a job you found yourself.
 *       👍 / 👎         -> the "משוב" tab.
 *       "פניתי למישהו"  -> asks who, a row in the "פניות" tab, and a reminder after a few days.
 *   - doPost() receives the jobs the crawler sent ("register") into the "משרות שנשלחו" tab,
 *     so the sheet knows every job's details and full description.
 *   - dispatchScan() runs every 15 minutes, 07:00-23:00 Israel time, and starts the crawler on
 *     GitHub (GitHub's own schedule fires only a few times a day).
 *   - checkOnline() runs daily and marks applications whose job posting was taken down,
 *     and jobs not applied to yet that have closed.
 *   - readInbox_() runs with poll() and records what was pressed on the private jobs page.
 *
 * Setup (once): paste this file, save, run setup() and authorize. Then, in Project Settings >
 * Script properties, add TG_TOKEN (the bot token), TG_CHAT (your chat id) and, for the 15-minute
 * scans, GH_TOKEN (a GitHub fine-grained token for this repo only, permission Actions: write).
 * Deploy > Manage deployments > edit > Version: New version, so the web app runs this code.
 *
 * The crawler must not read Telegram itself while this script does: with TRACKER_URL set it skips that.
 */

const GH_REPO = 'zili12/job-radar-il';
const GH_WORKFLOW = 'job_crawler.yml';
const TZ = 'Asia/Jerusalem';
const SCAN_HOURS = [7, 23];          // first and last hour (inclusive) for the 15-minute scans
const FULL_SCAN_HOURS = [9, 14, 19]; // the first dispatch in these hours is a full scan
const CV_FOLDER_NAME = 'קורות חיים שנשלחו';
const INBOX_NAME = 'פעולות מהעמוד';  // inside the CV folder: the jobs page leaves its actions here
const DESCRIPTION_MAX = 45000;       // a cell holds 50k characters

const APPS = {
  name: 'הגשות',
  cols: [
    ['job_id', 'מזהה'], ['applied_at', 'תאריך הגשה'], ['company', 'חברה'], ['title', 'משרה'],
    ['url', 'קישור'], ['source', 'מקור'], ['score', 'ציון'], ['location', 'מיקום'],
    ['via', 'דרך מי'], ['cv', 'קורות חיים'], ['cv_file', 'קובץ קורות חיים'], ['status', 'סטטוס'],
    ['online', 'המשרה באוויר'], ['notes', 'הערות'], ['reason', 'למה מתאים'], ['description', 'תיאור המשרה'],
  ],
};
const SENT = {
  name: 'משרות שנשלחו',
  cols: [
    ['job_id', 'מזהה'], ['sent_at', 'נשלחה'], ['kind', 'סוג'], ['company', 'חברה'], ['title', 'משרה'],
    ['url', 'קישור'], ['source', 'מקור'], ['score', 'ציון'], ['location', 'מיקום'], ['posted', 'פורסמה'],
    ['applied', 'הגשתי'], ['feedback', 'משוב'], ['reason', 'למה מתאים'], ['breakdown', 'פירוט ציון'],
    ['description', 'תיאור המשרה'], ['poster', 'מפרסם'],
  ],
};
const FEEDBACK = {
  name: 'משוב',
  cols: [['ts', 'זמן'], ['job_id', 'מזהה'], ['company', 'חברה'], ['title', 'משרה'], ['verdict', 'משוב'], ['comment', 'הערה']],
};
const OUTREACH = {
  name: 'פניות',
  cols: [['id', 'מזהה'], ['sent_at', 'תאריך פנייה'], ['person', 'למי'], ['company', 'חברה'], ['title', 'משרה'],
    ['status', 'סטטוס'], ['reminded', 'תזכורת'], ['url', 'קישור'], ['job_id', 'מזהה משרה']],
};
const OUT_STATUS = {sent: 'נשלחה', yes: 'ענו', no: 'לא ענו'};
const REMIND_AFTER_DAYS = 4;
const STATUSES = ['הוגש', 'בבדיקה', 'ראיון טלפוני', 'ראיון', 'מטלת בית', 'הצעה', 'נדחיתי', 'ויתרתי', 'המשרה ירדה'];
const CLOSED_STATUSES = ['הצעה', 'נדחיתי', 'ויתרתי', 'המשרה ירדה'];
const VIA = {direct: 'ישירות באתר החברה', linkedin: 'דרך לינקדאין', friend: 'חבר או מכיר', agency: 'חברת השמה', other: 'אחר'};
const VIA_NEEDS_NAME = ['friend', 'agency', 'other'];
const VERDICTS = {good: '👍 מתאים', bad: '👎 לא מתאים', applied: '✅ הגשתי', closed: '🚫 נסגרה'};
const CLOSED_WORDS = ['נסגרה', 'סגורה', 'נסגר', 'סגור'];
const TAG = /\b(via|cv|note|out)-([0-9a-zA-Z]{6,24})\b/;
const RLM = '‏';

// ---------------------------------------------------------------- setup

function setup() {
  [APPS, SENT, FEEDBACK, OUTREACH].forEach(sheet_);
  const p = props_();
  if (!p.getProperty('TOKEN')) {
    p.setProperty('TOKEN', Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
    Logger.log('New TRACKER_TOKEN = ' + p.getProperty('TOKEN'));
  }
  cvFolder_();
  ScriptApp.getProjectTriggers().forEach(t => {
    if (['poll', 'dispatchScan', 'checkOnline'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('poll').timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger('dispatchScan').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('checkOnline').timeBased().everyDays(1).atHour(8).inTimezone(TZ).create();
  Logger.log('Ready. Missing script properties: ' +
    (['TG_TOKEN', 'TG_CHAT', 'GH_TOKEN'].filter(k => !p.getProperty(k)).join(', ') || 'none'));
}

/** Run by hand after adding TG_TOKEN and TG_CHAT: sends a test message to the bot chat. */
function testTelegram() {
  const r = send_(RLM + '✅ הגיליון מחובר לבוט. מעכשיו לחיצה על "הגשתי" נרשמת תוך דקה.');
  Logger.log(r ? 'Sent.' : 'Failed: check TG_TOKEN and TG_CHAT.');
}

/** Run by hand after adding GH_TOKEN: starts one fast scan now. */
function testDispatch() {
  Logger.log(dispatch_('fast'));
}

// ---------------------------------------------------------------- sheets

function props_() { return PropertiesService.getScriptProperties(); }

function sheet_(def) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(def.name);
  const fresh = !sh;
  if (!sh) sh = ss.insertSheet(def.name);
  const labels = def.cols.map(c => c[1]);
  if (sh.getMaxColumns() < labels.length) sh.insertColumnsAfter(sh.getMaxColumns(), labels.length - sh.getMaxColumns());
  const head = sh.getRange(1, 1, 1, labels.length);
  if (head.getValues()[0].join('|') !== labels.join('|')) head.setValues([labels]).setFontWeight('bold');
  const fmtKey = 'FORMATTED_V2_' + def.name;
  if (fresh || !props_().getProperty(fmtKey)) {
    props_().setProperty(fmtKey, '1');
    sh.setFrozenRows(1);
    sh.setRightToLeft(true);
    sh.hideColumns(1);
    const keys = def.cols.map(c => c[0]);
    ['description', 'reason', 'breakdown'].forEach(k => {
      if (keys.indexOf(k) >= 0) sh.setColumnWidth(keys.indexOf(k) + 1, k === 'description' ? 400 : 280);
    });
    if (def === APPS) {
      const rule = SpreadsheetApp.newDataValidation().requireValueInList(STATUSES, true).setAllowInvalid(true).build();
      sh.getRange(2, keys.indexOf('status') + 1, sh.getMaxRows() - 1, 1).setDataValidation(rule);
    }
  }
  return sh;
}

function keys_(def) { return def.cols.map(c => c[0]); }

function findRow_(sh, jobId) {
  if (!jobId) return 0;
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]) === String(jobId)) return i + 2;
  return 0;
}

function readRow_(def, jobId) {
  const sh = sheet_(def);
  const r = findRow_(sh, jobId);
  if (!r) return null;
  const vals = sh.getRange(r, 1, 1, def.cols.length).getValues()[0];
  const o = {_row: r};
  keys_(def).forEach((k, i) => { o[k] = vals[i]; });
  return o;
}

function setFields_(def, jobId, fields) {
  const sh = sheet_(def);
  const r = findRow_(sh, jobId);
  if (!r) return false;
  const keys = keys_(def);
  Object.keys(fields).forEach(k => {
    const c = keys.indexOf(k);
    if (c >= 0) sh.getRange(r, c + 1).setValue(safe_(fields[k]));
  });
  return true;
}

function appendRow_(def, obj) {
  sheet_(def).appendRow(keys_(def).map(k => safe_(obj[k])));
}

function safe_(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') {
    v = v.slice(0, DESCRIPTION_MAX);
    if (/^[=+\-@]/.test(v)) return "'" + v;  // never let text become a formula
  }
  return v;
}

function today_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'); }

// ---------------------------------------------------------------- web app (the crawler)

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() { return out_({ok: true, service: 'job-tracker'}); }

function doPost(e) {
  const k = (e && e.parameter || {}).k;
  if (k) return onWebhook_(e, k);
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return out_({ok: false, error: 'bad json'}); }
  if (!body.token || body.token !== props_().getProperty('TOKEN')) return out_({ok: false, error: 'auth'});
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  let added = [], count = 0;
  try {
    if (body.action === 'register') {
      const sh = sheet_(SENT);
      const last = sh.getLastRow();
      const have = new Set(last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues().map(r => String(r[0])) : []);
      const keys = keys_(SENT);
      const rows = (body.jobs || []).filter(j => j.job_id && !have.has(String(j.job_id)))
        .map(j => keys.map(k => safe_(j[k])));
      if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, keys.length).setValues(rows);
      count = rows.length;
      added = rows.slice(0, 15).map(r => ({job_id: r[0], url: r[keys.indexOf('url')]}));
    } else {
      return out_({ok: false, error: 'unknown action'});
    }
  } finally {
    lock.releaseLock();
  }
  added.forEach(savePoster_);
  return out_({ok: true, added: count});
}

// ---------------------------------------------------------------- Telegram

function tg_(method, payload) {
  const tok = props_().getProperty('TG_TOKEN');
  if (!tok) return null;
  try {
    const r = UrlFetchApp.fetch('https://api.telegram.org/bot' + tok + '/' + method, {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(payload || {}), muteHttpExceptions: true,
    });
    const d = JSON.parse(r.getContentText() || '{}');
    if (!d.ok) { console.warn('Telegram ' + method + ': ' + (d.description || r.getResponseCode())); return null; }
    return d.result;
  } catch (err) {
    console.warn('Telegram ' + method + ' network error');
    return null;
  }
}

function send_(text, extra) {
  return tg_('sendMessage', Object.assign({chat_id: props_().getProperty('TG_CHAT'), text: text,
    disable_web_page_preview: true}, extra || {}));
}

// Telegram pushes each update to the web app (doPost with ?k=TOKEN), so a press is
// handled within seconds. Apps Script answers POSTs with a redirect, which Telegram
// counts as a failure and may resend, so every update_id is handled only once.
function onWebhook_(e, k) {
  const p = props_();
  if (!p.getProperty('TOKEN') || k !== p.getProperty('TOKEN')) return out_({ok: false});
  let u;
  try { u = JSON.parse(e.postData.contents); } catch (err) { return out_({ok: true}); }
  if (!u || u.update_id == null) return out_({ok: true});
  const cache = CacheService.getScriptCache();
  const key = 'tg' + u.update_id;
  if (cache.get(key)) return out_({ok: true});
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return out_({ok: true});
  try {
    if (cache.get(key)) return out_({ok: true});
    cache.put(key, '1', 21600);
    try { handle_(u, String(p.getProperty('TG_CHAT'))); } catch (err) { console.error('update ' + u.update_id + ': ' + err); }
  } finally {
    lock.releaseLock();
  }
  return out_({ok: true});
}

// Run once from the editor, after deploying a new web-app version.
function startWebhook() {
  const p = props_();
  // In the editor getUrl() gives the /dev address, so the live /exec address is kept
  // in the WEBAPP_URL script property (Deploy > Manage deployments > Web app URL).
  const url = p.getProperty('WEBAPP_URL') || ScriptApp.getService().getUrl();
  if (!url || !/\/exec$/.test(url)) { Logger.log('Set the WEBAPP_URL script property to the web-app URL ending in /exec.'); return; }
  const ok = tg_('setWebhook', {url: url + '?k=' + p.getProperty('TOKEN'),
    allowed_updates: ['callback_query', 'message'], max_connections: 5});
  if (!ok) { Logger.log('setWebhook failed; still checking every minute.'); return; }
  p.setProperty('TG_WEBHOOK', '1');
  Logger.log('Instant mode on. Presses now reach the sheet within seconds.');
}

// Back to checking Telegram every minute.
function stopWebhook() {
  tg_('deleteWebhook', {drop_pending_updates: false});
  props_().deleteProperty('TG_WEBHOOK');
  Logger.log('Instant mode off. Checking Telegram every minute again.');
}

function webhookInfo() {
  const r = tg_('getWebhookInfo', {}) || {};
  Logger.log('on=' + Boolean(r.url) + ' pending=' + r.pending_update_count + ' last_error=' + (r.last_error_message || '-'));
}

function poll() {
  const p = props_();
  if (!p.getProperty('TG_TOKEN') || !p.getProperty('TG_CHAT')) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) return;
  try { readInbox_(); } catch (err) { console.error('inbox: ' + err); }
  if (p.getProperty('TG_WEBHOOK')) return lock.releaseLock();
  try {
    const offset = Number(p.getProperty('TG_OFFSET') || 0);
    const payload = {timeout: 0, allowed_updates: ['callback_query', 'message']};
    if (offset) payload.offset = offset;
    const updates = tg_('getUpdates', payload) || [];
    updates.forEach(u => {
      try { handle_(u, String(p.getProperty('TG_CHAT'))); } catch (err) { console.error('update ' + u.update_id + ': ' + err); }
      p.setProperty('TG_OFFSET', String(u.update_id + 1));
    });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- actions from the jobs page

// The page cannot write to this sheet, so it saves each action as a small JSON file in a
// private Drive folder. poll() reads the folder every minute and moves handled files to the trash.
function readInbox_() {
  const p = props_();
  let box = null;
  const known = p.getProperty('INBOX_ID');
  if (known) { try { box = DriveApp.getFolderById(known); } catch (err) { box = null; } }
  if (!box) {
    const parent = cvFolder_();
    const found = parent.getFoldersByName(INBOX_NAME);
    box = found.hasNext() ? found.next() : parent.createFolder(INBOX_NAME);
    p.setProperty('INBOX_ID', box.getId());
  }
  const files = box.getFiles();
  const list = [];
  while (files.hasNext() && list.length < 40) list.push(files.next());
  list.filter(f => /^action-\d+-[a-z0-9]+\.json$/.test(f.getName()))
    .sort((a, b) => (a.getName() < b.getName() ? -1 : 1))
    .forEach(f => {
      try {
        if (f.getSize() < 20000) JSON.parse(f.getBlob().getDataAsString('UTF-8')).actions.slice(0, 50).forEach(onAction_);
      } catch (err) { console.error('inbox ' + f.getName() + ': ' + err); }
      f.setTrashed(true);
    });
}

function onAction_(a) {
  const id = String(a.id || '');
  if (!/^[0-9a-zA-Z]{6,24}$/.test(id)) return;
  const str = (v, n) => String(v || '').slice(0, n);
  if (a.do === 'applied') {
    const res = recordApplication_(id, {});
    const f = {};
    if (a.via) f.via = str(a.via, 300);
    if (a.cv) f.cv = str(a.cv, 300);
    if (/^https:\/\/(drive|docs)\.google\.com\//.test(a.cv_file || '')) f.cv_file = a.copy ? cvCopy_(a.cv_file, res.row) : str(a.cv_file, 300);
    if (a.notes) f.notes = str(a.notes, 1000);
    setFields_(APPS, id, f);
    if (!res.existed) logFeedback_(id, 'applied', 'מהעמוד', res.row);
  } else if (a.do === 'status') {
    if (STATUSES.indexOf(a.status) >= 0) setFields_(APPS, id, {status: a.status});
  } else if (a.do === 'notes') {
    setFields_(APPS, id, {notes: str(a.notes, 1000)});
  } else if (a.do === 'bad') {
    logFeedback_(id, 'bad', str(a.notes, 500));
    setFields_(SENT, id, {feedback: VERDICTS.bad});
  } else if (a.do === 'closed') {
    markClosed_(id);
  } else if (a.do === 'back') {
    setFields_(SENT, id, {feedback: ''});
  } else if (a.do === 'out' && a.person) {
    recordOutreach_(id, str(a.person, 200), true);
  } else if (a.do === 'outstatus' && OUT_STATUS[a.status]) {
    setFields_(OUTREACH, id, {status: OUT_STATUS[a.status]});
  }
}

/** A general CV may be edited later, so the application keeps a copy of the version that was sent. */
function cvCopy_(url, row) {
  try {
    const src = DriveApp.getFileById(/\/d\/([\w-]+)/.exec(url)[1]);
    const name = [today_(), row.company, row.title].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|]/g, ' ').slice(0, 150);
    return src.makeCopy(name + '.pdf', cvFolder_()).getUrl();
  } catch (err) {
    console.warn('cv copy: ' + err);
    return url;
  }
}

function handle_(u, chat) {
  const cq = u.callback_query;
  if (cq) {
    const msg = cq.message || {};
    if (String((msg.chat || {}).id) !== chat) return;
    tg_('answerCallbackQuery', {callback_query_id: cq.id, text: 'נרשם'});
    onButton_(String(cq.data || '').split(':'), msg);
    return;
  }
  const m = u.message;
  if (!m || String((m.chat || {}).id) !== chat) return;
  const replied = m.reply_to_message || {};
  if (m.document || (m.photo && m.photo.length)) return onFile_(m, replied);
  const text = String(m.text || '').trim();
  if (!text) return;
  // The jobs page links to t.me/<bot>?start=applied-<id> or out-<id>, which arrives as "/start ...".
  const start = /^\/start (applied|out)-([0-9a-zA-Z]{6,24})$/.exec(text);
  if (start) return onStart_(start[1], start[2]);
  if (text === '/start' || text === '/help') return send_(help_());
  const tag = TAG.exec(replied.text || '');
  if (tag) return onAnswer_(tag[1], tag[2], text);
  const link = /https?:\/\/\S+/.exec(text);
  if (link && !replied.message_id) return onManualLink_(link[0]);
  const repliedId = jobIdFromMarkup_(replied);
  if (repliedId && CLOSED_WORDS.indexOf(text.replace(/[.!]/g, '')) >= 0) {
    markClosed_(repliedId);
    if (deleteMessage_(replied)) { deleteMessage_(m); return; }
    editButtons_(Object.assign({chat: m.chat}, replied), [[{text: 'נרשם: ' + VERDICTS.closed, callback_data: 'fb:noop:0'}]]);
    return send_(RLM + '🚫 סומנה כסגורה בגיליון. ההודעה ישנה מדי למחיקה.');
  }
  logFeedback_(repliedId, 'comment', text);
  send_(RLM + '📝 נרשם כהערה.');
}

function help_() {
  return [
    RLM + 'מה אפשר לעשות כאן:',
    RLM + '✅ ללחוץ "הגשתי" על משרה, והיא נרשמת בגיליון.',
    RLM + '🔗 לשלוח קישור למשרה שמצאת לבד, והיא נרשמת כהגשה.',
    RLM + '🚫 ללחוץ "נסגרה" על משרה שכבר אי אפשר להגיש אליה. ההודעה נמחקת. בהודעות בלי הכפתור: להשיב עליהן במילה נסגרה.',
    RLM + '👋 ללחוץ "פניתי למישהו" אחרי ששלחת הודעה בלינקדאין. אזכיר לך אחרי ' + REMIND_AFTER_DAYS + ' ימים.',
    RLM + '📎 לשלוח קובץ קורות חיים בתשובה לשאלה, והוא נשמר בדרייב.',
    RLM + '📊 הגיליון: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl(),
  ].join('\n');
}

function jobIdFromMarkup_(msg) {
  const rows = ((msg.reply_markup || {}).inline_keyboard) || [];
  for (const row of rows) for (const b of row) {
    const parts = String(b.callback_data || '').split(':');
    if (parts[0] === 'fb' && parts[2] && parts[2] !== '0') return parts[2];
  }
  return '';
}

function onButton_(parts, msg) {
  const kind = parts[0], a = parts[1], id = parts[2];
  if (!id || id === '0') return;
  if (kind === 'out' && a === 'ask') return askPerson_(id);
  if (kind === 'out' && (a === 'yes' || a === 'no')) {
    setFields_(OUTREACH, id, {status: OUT_STATUS[a]});
    return editButtons_(msg, [[{text: 'נרשם: ' + OUT_STATUS[a], callback_data: 'fb:noop:0'}]]);
  }
  if (kind === 'fb' && (a === 'good' || a === 'bad')) {
    logFeedback_(id, a, '');
    setFields_(SENT, id, {feedback: VERDICTS[a]});
    editButtons_(msg, [[{text: 'נרשם: ' + VERDICTS[a], callback_data: 'fb:noop:0'},
                        {text: VERDICTS.applied, callback_data: 'fb:applied:' + id}]]);
    return;
  }
  if (kind === 'fb' && a === 'closed') {
    markClosed_(id);
    // Telegram lets a bot delete its own messages only for 48 hours; older ones keep a marker.
    if (!deleteMessage_(msg)) editButtons_(msg, [[{text: 'נרשם: ' + VERDICTS.closed, callback_data: 'fb:noop:0'}]]);
    return;
  }
  if (kind === 'fb' && a === 'applied') {
    const res = recordApplication_(id, msg);
    editButtons_(msg, [[{text: '✅ נרשמה הגשה', callback_data: 'fb:noop:0'},
                        {text: '👋 פניתי למישהו', callback_data: 'out:ask:' + id}]]);
    if (res.existed) return send_(RLM + 'ההגשה ל' + res.row.company + ' כבר רשומה בגיליון.');
    logFeedback_(id, 'applied', '', res.row);
    return askVia_(id, res.row);
  }
  if (kind === 'via' && VIA[a]) {
    setFields_(APPS, id, {via: VIA[a]});
    editButtons_(msg, [[{text: 'נבחר: ' + VIA[a], callback_data: 'fb:noop:0'}]]);
    if (VIA_NEEDS_NAME.indexOf(a) >= 0) {
      return send_(RLM + 'מה השם? (' + VIA[a] + ')\nvia-' + id,
        {reply_markup: {force_reply: true, input_field_placeholder: 'שם'}});
    }
    return askCv_(id);
  }
  if (kind === 'cv' && a === 'gen') {
    setFields_(APPS, id, {cv: 'כללי'});
    editButtons_(msg, [[{text: 'נבחר: כלליים', callback_data: 'fb:noop:0'}]]);
    return done_(id);
  }
  if (kind === 'cv' && a === 'tai') {
    setFields_(APPS, id, {cv: 'מותאם למשרה'});
    editButtons_(msg, [[{text: 'נבחר: מותאמים למשרה', callback_data: 'fb:noop:0'}]]);
    props_().setProperty('PENDING_CV', JSON.stringify({id: id, ts: Date.now()}));
    return send_(RLM + 'שלח לי עכשיו את הקובץ ששלחת, ואשמור אותו בדרייב ליד ההגשה.\ncv-' + id,
      {reply_markup: {inline_keyboard: [[{text: 'דלג, בלי קובץ', callback_data: 'cv:skip:' + id}]]}});
  }
  if (kind === 'cv' && a === 'skip') {
    props_().deleteProperty('PENDING_CV');
    editButtons_(msg, [[{text: 'דילגת', callback_data: 'fb:noop:0'}]]);
    return done_(id);
  }
}

function deleteMessage_(msg) {
  if (!msg || !msg.message_id) return false;
  return Boolean(tg_('deleteMessage', {chat_id: props_().getProperty('TG_CHAT'), message_id: msg.message_id}));
}

function editButtons_(msg, keyboard) {
  if (!msg || !msg.message_id) return;
  tg_('editMessageReplyMarkup', {chat_id: msg.chat.id, message_id: msg.message_id,
    reply_markup: {inline_keyboard: keyboard}});
}

function askVia_(id, row) {
  const b = k => ({text: VIA[k], callback_data: 'via:' + k + ':' + id});
  send_(RLM + '📋 נרשם בגיליון: ' + (row.title || '') + ' ב' + (row.company || '') + '\n' + RLM + 'דרך מי הגשת?',
    {reply_markup: {inline_keyboard: [[b('direct'), b('linkedin')], [b('friend'), b('agency')], [b('other')]]}});
}

function askCv_(id) {
  send_(RLM + 'איזה קורות חיים שלחת?', {reply_markup: {inline_keyboard: [[
    {text: 'כלליים', callback_data: 'cv:gen:' + id},
    {text: 'מותאמים למשרה', callback_data: 'cv:tai:' + id},
  ]]}});
}

function done_(id) {
  const row = readRow_(APPS, id) || {};
  send_(RLM + '✅ ההגשה נשמרה: ' + (row.company || '') + ', ' + (row.via || '') + ', קורות חיים ' + (row.cv || '') +
    '.\n\n' + RLM + '📝 רוצה להוסיף הערה? לחץ על "השב" בהודעה הזו וכתוב אותה כאן בטלגרם. לא חובה.\n' + RLM + 'קוד: note-' + id);
}

// ---------------------------------------------------------------- messages to people at the company

/** A press on the jobs page: the job is known only by its row in the sent tab. */
function onStart_(what, id) {
  const job = readRow_(SENT, id);
  if (!job) return send_(RLM + 'לא מצאתי את המשרה הזו בגיליון.');
  if (what === 'out') return askPerson_(id);
  const res = recordApplication_(id, {});
  if (res.existed) return send_(RLM + 'ההגשה ל' + res.row.company + ' כבר רשומה בגיליון.');
  logFeedback_(id, 'applied', '', res.row);
  askVia_(id, res.row);
}

function askPerson_(id) {
  const job = readRow_(SENT, id) || readRow_(APPS, id) || {};
  const poster = String(job.poster || '').split(' | ')[0];
  send_(RLM + '👋 למי פנית' + (job.company ? ' ב' + job.company : '') + '? כתוב את השם.' +
    (poster ? '\n' + RLM + 'המשרה פורסמה על ידי ' + poster : '') + '\nout-' + id,
    {reply_markup: {force_reply: true, input_field_placeholder: 'שם'}});
}

function recordOutreach_(jobId, person, quiet) {
  const job = readRow_(SENT, jobId) || readRow_(APPS, jobId) || {};
  appendRow_(OUTREACH, {id: 'o' + Date.now().toString(36), sent_at: today_(), person: person.slice(0, 200),
    company: job.company, title: job.title, status: OUT_STATUS.sent, url: job.url, job_id: jobId});
  if (quiet) return;
  send_(RLM + '✅ נרשם: פנית ל' + person.slice(0, 200) + (job.company ? ' ב' + job.company : '') +
    '. אם לא תהיה תשובה, אזכיר לך בעוד ' + REMIND_AFTER_DAYS + ' ימים.');
}

/** One reminder for each message that got no answer within REMIND_AFTER_DAYS. */
function remindOutreach_() {
  const sh = sheet_(OUTREACH);
  const last = sh.getLastRow();
  if (last < 2) return;
  const keys = keys_(OUTREACH);
  sh.getRange(2, 1, last - 1, keys.length).getValues().forEach(v => {
    const o = {};
    keys.forEach((k, i) => { o[k] = v[i]; });
    if (o.status !== OUT_STATUS.sent || o.reminded || !o.sent_at) return;
    const sent = o.sent_at instanceof Date ? o.sent_at : new Date(o.sent_at + 'T00:00:00');
    if (Date.now() - sent.getTime() < REMIND_AFTER_DAYS * 86400000) return;
    const ok = send_(RLM + '⏰ פנית ל' + o.person + (o.company ? ' ב' + o.company : '') + ' לפני כמה ימים. הייתה תשובה?\n' + o.url,
      {reply_markup: {inline_keyboard: [[{text: 'ענו לי', callback_data: 'out:yes:' + o.id},
                                         {text: 'לא ענו', callback_data: 'out:no:' + o.id}]]}});
    if (ok) setFields_(OUTREACH, o.id, {reminded: today_()});
  });
}

/** The name and profile of whoever posted the job, when LinkedIn shows them. Kept only in this private sheet. */
function savePoster_(job) {
  const li = linkedinId_(job.url);
  if (!li) return;
  const d = linkedinPosting_(li);
  if (d && d.poster) setFields_(SENT, job.job_id, {poster: d.poster});
}

/** Run by hand once: fills in who posted the LinkedIn jobs that are already in the sheet. */
function fillPosters() {
  const sh = sheet_(SENT);
  const keys = keys_(SENT);
  const col = k => keys.indexOf(k);
  const until = Date.now() + 5 * 60 * 1000;  // a run may take 6 minutes
  let n = 0;
  sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), keys.length).getValues().forEach(v => {
    if (Date.now() > until || !v[0] || v[col('poster')] || v[col('applied')] || v[col('feedback')]) return;
    if (!linkedinId_(v[col('url')])) return;
    savePoster_({job_id: v[0], url: v[col('url')]});
    n++;
  });
  Logger.log('Checked ' + n + ' LinkedIn jobs.');
}

function onAnswer_(field, id, text) {
  if (field === 'out') return recordOutreach_(id, text);
  if (field === 'via') {
    const row = readRow_(APPS, id) || {};
    const base = String(row.via || '').split(':')[0];
    setFields_(APPS, id, {via: (base ? base + ': ' : '') + text.slice(0, 300)});
    return askCv_(id);
  }
  if (field === 'cv') {
    setFields_(APPS, id, {cv: text.slice(0, 300)});
    props_().deleteProperty('PENDING_CV');
    return done_(id);
  }
  if (field === 'note') {
    const row = readRow_(APPS, id) || {};
    setFields_(APPS, id, {notes: (row.notes ? row.notes + '\n' : '') + text.slice(0, 1000)});
    return send_(RLM + '📝 ההערה נוספה לגיליון.');
  }
}

function onFile_(m, replied) {
  const tag = TAG.exec(replied.text || '');
  let id = tag ? tag[2] : '';
  if (!id) id = jobIdFromMarkup_(replied);
  if (!id) {
    const pend = JSON.parse(props_().getProperty('PENDING_CV') || 'null');
    if (pend && Date.now() - pend.ts < 24 * 3600 * 1000) id = pend.id;
  }
  const row = id ? readRow_(APPS, id) : null;
  if (!row) return send_(RLM + 'לא ידעתי לאיזו הגשה הקובץ שייך. תענה עם הקובץ על ההודעה של המשרה.');
  const fileId = m.document ? m.document.file_id : m.photo[m.photo.length - 1].file_id;
  const f = tg_('getFile', {file_id: fileId});
  if (!f || !f.file_path) return send_(RLM + 'לא הצלחתי להוריד את הקובץ מטלגרם. נסה שוב.');
  const blob = UrlFetchApp.fetch('https://api.telegram.org/file/bot' + props_().getProperty('TG_TOKEN') + '/' + f.file_path).getBlob();
  const ext = m.document ? ((/\.[A-Za-z0-9]{2,5}$/.exec(m.document.file_name || '') || [''])[0]) : '.jpg';
  const name = [today_(), row.company, row.title].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|]/g, ' ').slice(0, 150) + ext;
  const file = cvFolder_().createFile(blob).setName(name);
  setFields_(APPS, id, {cv_file: file.getUrl(), cv: row.cv || 'מותאם למשרה'});
  props_().deleteProperty('PENDING_CV');
  send_(RLM + '📎 הקובץ נשמר בדרייב ומקושר להגשה.');
  done_(id);
}

function cvFolder_() {
  const p = props_();
  const id = p.getProperty('CV_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (err) { /* deleted: make a new one */ } }
  const folder = DriveApp.createFolder(CV_FOLDER_NAME);
  p.setProperty('CV_FOLDER_ID', folder.getId());
  return folder;
}

/** The job can no longer be applied to: noted in the sent tab and the feedback log, not as a bad fit. */
function markClosed_(id) {
  logFeedback_(id, 'closed', '');
  setFields_(SENT, id, {feedback: VERDICTS.closed});
}

function logFeedback_(jobId, verdict, comment, job) {
  job = job || (jobId ? readRow_(SENT, jobId) : null) || {};
  appendRow_(FEEDBACK, {ts: now_(), job_id: jobId || '', company: job.company || '', title: job.title || '',
    verdict: VERDICTS[verdict] || verdict, comment: comment || ''});
}

// ---------------------------------------------------------------- applications

function sourceLabel_(s) {
  return {linkedin: 'לינקדאין', career_page: 'אתר החברה', manual: 'ידני'}[s] || s || '';
}

/** The job's details read back from the Telegram message, for jobs sent before the sheet knew them. */
function jobFromMessage_(msg) {
  const lines = String(msg.text || '').split('\n').map(l => l.replace(/[‎‏]/g, '').trim());
  const pick = re => { for (const l of lines) { const x = re.exec(l); if (x) return x[1].trim(); } return ''; };
  const link = (msg.entities || []).filter(e => e.type === 'text_link').map(e => e.url)[0] || '';
  return {
    title: lines[0] || '', company: pick(/^חברה:\s*(.*?)\s*(?:\||$)/), url: link,
    source: pick(/מקור:\s*(.*)$/), score: pick(/^ציון:\s*(\d+)/), location: pick(/מיקום:\s*(.*)$/),
    reason: pick(/^למה:\s*(.*)$/),
  };
}

function recordApplication_(jobId, msg) {
  const existing = readRow_(APPS, jobId);
  if (existing) return {existed: true, row: existing};
  const sent = readRow_(SENT, jobId);
  const job = sent ? Object.assign({}, sent, {source: sourceLabel_(sent.source)}) : jobFromMessage_(msg);
  const row = {
    job_id: jobId, applied_at: today_(), company: job.company, title: job.title, url: job.url,
    source: job.source, score: job.score, location: job.location, status: 'הוגש', online: 'באוויר',
    reason: job.reason, description: job.description || fetchDescription_(job.url),
  };
  appendRow_(APPS, row);
  if (sent) setFields_(SENT, jobId, {applied: 'כן ' + today_()});
  return {existed: false, row: row};
}

function onManualLink_(url) {
  const id = 'm' + Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, url.trim().toLowerCase())
    .map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('').slice(0, 15);
  if (readRow_(APPS, id)) return send_(RLM + 'הקישור הזה כבר רשום בגיליון.');
  const info = pageInfo_(url);
  const row = {job_id: id, applied_at: today_(), company: info.company, title: info.title || url, url: url,
    source: 'ידני', location: info.location, status: 'הוגש', online: 'באוויר', description: info.description};
  appendRow_(APPS, row);
  logFeedback_(id, 'applied', 'קישור ידני', row);
  askVia_(id, row);
}

// ---------------------------------------------------------------- job pages

const UA = {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'};

function linkedinId_(url) {
  const x = /linkedin\.com\/jobs\/view\/(?:[^\/?]*-)?(\d{6,})/.exec(url || '') || /currentJobId=(\d{6,})/.exec(url || '');
  return x ? x[1] : '';
}

function fetchHtml_(url) {
  try {
    const r = UrlFetchApp.fetch(url, {headers: UA, muteHttpExceptions: true, followRedirects: true});
    return {code: r.getResponseCode(), html: r.getContentText()};
  } catch (err) {
    return {code: 0, html: ''};
  }
}

function text_(html) {
  return String(html || '')
    .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|li|div|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

function meta_(html, prop) {
  const x = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']*)', 'i').exec(html) ||
            new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + prop + '["\']', 'i').exec(html);
  return x ? text_(x[1]) : '';
}

function linkedinPosting_(id) {
  const r = fetchHtml_('https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/' + id);
  if (r.code !== 200) return null;
  const h = r.html;
  const grab = re => { const x = re.exec(h); return x ? text_(x[1]) : ''; };
  return {
    title: grab(/<h2[^>]*top-card-layout__title[^>]*>([\s\S]*?)<\/h2>/),
    company: grab(/topcard__org-name-link[^>]*>([\s\S]*?)<\/a>/),
    location: grab(/topcard__flavor--bullet[^>]*>([\s\S]*?)<\/span>/),
    description: grab(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/),
    poster: poster_(h),
    closed: /no longer accepting applications/i.test(h) || /closed-job/.test(h),
  };
}

function poster_(html) {
  const at = html.indexOf('class="message-the-recruiter"');
  if (at < 0) return '';
  const x = /href="(https:\/\/[a-z.]*linkedin\.com\/in\/[^"?]+)[^>]*>([\s\S]*?)<\/a>/.exec(html.slice(at, at + 4000));
  return x && text_(x[2]) ? text_(x[2]) + ' | ' + x[1] : '';
}

function fetchDescription_(url) {
  if (!url) return '';
  const li = linkedinId_(url);
  if (li) { const d = linkedinPosting_(li); return d ? d.description.slice(0, DESCRIPTION_MAX) : ''; }
  const r = fetchHtml_(url);
  return r.code === 200 ? text_(r.html).slice(0, DESCRIPTION_MAX) : '';
}

function pageInfo_(url) {
  const li = linkedinId_(url);
  if (li) {
    const d = linkedinPosting_(li);
    if (d) return d;
  }
  const r = fetchHtml_(url);
  const host = (/^https?:\/\/([^\/]+)/.exec(url) || ['', ''])[1].replace(/^www\./, '');
  if (r.code !== 200) return {title: '', company: host, location: '', description: ''};
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(r.html);
  return {
    title: (meta_(r.html, 'og:title') || (t ? text_(t[1]) : '')).slice(0, 200),
    company: (meta_(r.html, 'og:site_name') || host).slice(0, 100),
    location: '',
    description: text_(r.html).slice(0, DESCRIPTION_MAX),
  };
}

// ---------------------------------------------------------------- is the posting still up?

/** Jobs not applied to yet: marks the ones that closed, and fills in a missing description or poster. */
function checkOpenJobs_() {
  const sh = sheet_(SENT);
  const last = sh.getLastRow();
  if (last < 2) return;
  const keys = keys_(SENT);
  const until = Date.now() + 3 * 60 * 1000;  // the whole daily run may take 6 minutes
  const put = (row, k, v) => sh.getRange(row, keys.indexOf(k) + 1).setValue(safe_(v));
  const data = sh.getRange(2, 1, last - 1, keys.length).getValues();
  for (let i = data.length - 1; i >= 0 && Date.now() < until; i--) {
    const j = {};
    keys.forEach((k, n) => { j[k] = data[i][n]; });
    if (!j.job_id || !j.url || j.applied || (j.feedback && j.feedback !== VERDICTS.good)) continue;
    let down = false;
    if (linkedinId_(j.url)) {
      const d = linkedinPosting_(linkedinId_(j.url));
      if (!d) continue;
      down = d.closed;
      if (!j.description && d.description) put(i + 2, 'description', d.description);
      if (!j.poster && d.poster) put(i + 2, 'poster', d.poster);
    } else {
      const r = fetchHtml_(j.url);
      down = r.code === 404 || r.code === 410;
    }
    if (down) put(i + 2, 'feedback', VERDICTS.closed + ' (בדיקה יומית ' + today_() + ')');
  }
}

function checkOnline() {
  remindOutreach_();
  checkOpenJobs_();
  const sh = sheet_(APPS);
  const last = sh.getLastRow();
  if (last < 2) return;
  const keys = keys_(APPS);
  const col = k => keys.indexOf(k);
  const data = sh.getRange(2, 1, last - 1, keys.length).getValues();
  const gone = [];
  let checked = 0;
  for (let i = 0; i < data.length && checked < 80; i++) {
    const row = data[i];
    const url = String(row[col('url')] || '');
    if (!url || String(row[col('online')]).indexOf('ירדה') === 0 ||
        CLOSED_STATUSES.indexOf(String(row[col('status')])) >= 0) continue;
    checked++;
    let down = null;
    const li = linkedinId_(url);
    if (li) {
      const d = linkedinPosting_(li);
      down = d ? d.closed : null;
    } else {
      const r = fetchHtml_(url);
      down = r.code === 404 || r.code === 410 ? true : r.code === 200 ? false : null;
    }
    if (down === true) {
      sh.getRange(i + 2, col('online') + 1).setValue('ירדה ' + today_());
      gone.push(row[col('company')] + ' - ' + row[col('title')]);
    } else if (down === false) {
      sh.getRange(i + 2, col('online') + 1).setValue('באוויר');
    }
  }
  if (gone.length) send_(RLM + '📉 משרות שהגשת להן ירדו מהאוויר:\n' + gone.map(g => RLM + '• ' + g).join('\n'));
}

// ---------------------------------------------------------------- start scans on GitHub

function dispatchScan() {
  const hour = Number(Utilities.formatDate(new Date(), TZ, 'H'));
  const minute = Number(Utilities.formatDate(new Date(), TZ, 'm'));
  if (hour < SCAN_HOURS[0] || hour > SCAN_HOURS[1]) return;
  const mode = FULL_SCAN_HOURS.indexOf(hour) >= 0 && minute < 15 ? 'full' : 'fast';
  props_().setProperty('LAST_DISPATCH', now_() + ' ' + mode + ' ' + dispatch_(mode));
}

function dispatch_(mode) {
  const tok = props_().getProperty('GH_TOKEN');
  if (!tok) return 'no GH_TOKEN';
  try {
    const r = UrlFetchApp.fetch('https://api.github.com/repos/' + GH_REPO + '/actions/workflows/' + GH_WORKFLOW + '/dispatches', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: {Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'},
      payload: JSON.stringify({ref: 'main', inputs: {scan_mode: mode}}),
    });
    return r.getResponseCode() === 204 ? 'ok' : 'HTTP ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200);
  } catch (err) {
    return 'network error';
  }
}
