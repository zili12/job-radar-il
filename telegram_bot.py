"""
Telegram alerts + feedback.

Secrets: TELEGRAM_BOT_TOKEN (from @BotFather), TELEGRAM_CHAT_ID (your numeric id, from @userinfobot).

Each job is sent as its own message with buttons:
  👍 מתאים   👎 לא מתאים   ✅ הגשתי
Button presses and text replies are collected at the start of the next run
(Telegram keeps updates for 24h) and appended to feedback.jsonl, which is used
to tune the scoring weights.
"""

import os
import re
import json
import time
from datetime import datetime
from html import escape

import requests

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
FEEDBACK_FILE = os.path.join(BASE_DIR, "feedback.jsonl")
RLM = "‏"

VERDICT_LABELS = {"good": "👍 מתאים", "bad": "👎 לא מתאים", "applied": "✅ הגשתי"}


def _env(name):
    return os.getenv(name, "").strip().strip('"').strip("'")


def enabled():
    return bool(_env("TELEGRAM_BOT_TOKEN") and _env("TELEGRAM_CHAT_ID"))


def _api(method, payload=None, timeout=30):
    url = f"https://api.telegram.org/bot{_env('TELEGRAM_BOT_TOKEN')}/{method}"
    for attempt in range(3):
        try:
            r = requests.post(url, json=payload or {}, timeout=timeout)
            data = r.json()
            if data.get("ok"):
                return data.get("result")
            if r.status_code == 429:
                time.sleep(int(data.get("parameters", {}).get("retry_after", 3)) + 1)
                continue
            print(f"[!] Telegram {method} failed: {str(data.get('description'))[:200]}")
            return None
        except (requests.RequestException, ValueError) as exc:
            print(f"[!] Telegram network error ({method}): {exc}")
            time.sleep(2)
    return None


def _days_ago(iso_date):
    from datetime import date
    try:
        d = (date.today() - date.fromisoformat(str(iso_date)[:10])).days
    except ValueError:
        return ""
    return "היום" if d <= 0 else "אתמול" if d == 1 else f"לפני {d} ימים"


def format_job(job):
    src = "לינקדאין" if job.get("source") == "linkedin" else "אתר החברה"
    lines = [
        f"{RLM}<b>{escape(job['title'])}</b>",
        f"{RLM}חברה: {escape(job['company'])} | מקור: {src}",
        f"{RLM}ציון: <b>{job.get('match_score', '?')}</b> | מיקום: {escape(str(job.get('location', '')))}",
    ]
    if job.get("posted"):
        lines.append(f"{RLM}פורסם: {_days_ago(job['posted'])}")
    if job.get("match_reason"):
        lines.append(f"{RLM}למה: {escape(job['match_reason'])}")
    if job.get("score_breakdown"):
        lines.append(f"{RLM}<i>פירוט: {escape(' | '.join(job['score_breakdown']))}</i>")
    lines.append(f"<a href=\"{escape(job['url'], quote=True)}\">{RLM}לפתיחת המשרה</a>")
    return "\n".join(lines)


def _buttons(job_id):
    return {"inline_keyboard": [[
        {"text": VERDICT_LABELS["good"], "callback_data": f"fb:good:{job_id}"},
        {"text": VERDICT_LABELS["bad"], "callback_data": f"fb:bad:{job_id}"},
        {"text": VERDICT_LABELS["applied"], "callback_data": f"fb:applied:{job_id}"},
    ]]}


def build_payloads(jobs, borderline):
    chat = _env("TELEGRAM_CHAT_ID")
    out = []

    def add_text(text):
        out.append({"chat_id": chat, "text": text, "parse_mode": "HTML", "disable_web_page_preview": True})

    def add_job(job):
        p = {"chat_id": chat, "text": format_job(job), "parse_mode": "HTML", "disable_web_page_preview": True}
        if job.get("job_id"):
            p["reply_markup"] = _buttons(job["job_id"])
        out.append(p)

    if jobs:
        add_text(f"{RLM}🔔 <b>{len(jobs)} משרות חדשות שמתאימות לך</b>")
        for j in jobs:
            add_job(j)
    if borderline:
        add_text(
            f"{RLM}🟡 <b>על הגבול ({len(borderline)})</b>\n"
            f"{RLM}לא עברו את הסף, נשלחות לבדיקה שלך. סמן 👍 על מה שכן היה מתאים, ונכוון את המשקלות."
        )
        for j in borderline:
            add_job(j)
    return out


def send_payloads(payloads):
    """Returns the payloads that failed to send."""
    failed = []
    for p in payloads:
        if _api("sendMessage", p) is None:
            failed.append(p)
        time.sleep(1.1)  # stay under Telegram's per-chat rate limit
    print(f"[✓] Telegram: {len(payloads) - len(failed)}/{len(payloads)} message(s) sent")
    return failed


QUESTION_TAG = re.compile(r"\b(via|cv)-([0-9a-zA-Z]{8,20})\b")
QUESTIONS = {
    "via": "דרך מי הגשת? אפשר לכתוב שם של מכיר, חברת השמה, או ישירות",
    "cv": "איזו גרסה של קורות החיים שלחת?",
}


def _ask_followups(chat, job):
    """Two force-reply questions; your answers are written to the sheet on the next run."""
    for field, q in QUESTIONS.items():
        _api("sendMessage", {
            "chat_id": chat, "parse_mode": "HTML",
            "text": f"{RLM}<b>{escape(job.get('title') or '')}</b> | {escape(job.get('company') or '')}\n"
                    f"{RLM}{q}\n{RLM}<i>לענות בתגובה להודעה הזו</i>\n{field}-{job['job_id']}",
            "reply_markup": {"force_reply": True, "input_field_placeholder": "תשובה"},
        })


def _catch_up_applied(state, chat, fetch_details):
    """'הגשתי' presses logged before the tracker was set up: add them to the sheet once."""
    import tracker
    done = state.setdefault("tracked_ids", [])
    added = 0
    try:
        with open(FEEDBACK_FILE, encoding="utf-8") as f:
            ids = [r.get("job_id") for r in map(json.loads, f) if r.get("verdict") == "applied"]
    except (OSError, ValueError):
        return 0
    for job_id in dict.fromkeys(i for i in ids if i and i not in done):
        job = tracker.record_application(state, job_id, fetch_details)
        done.append(job_id)
        if job:
            added += 1
            _ask_followups(chat, {**job, "job_id": job_id})
    return added


def collect_feedback(state, fetch_details=None):
    """Reads button presses / replies since the last run and appends them to feedback.jsonl.
    Also feeds the application tracker: the 'הגשתי' button, answers to its questions, and job links you send."""
    if not enabled():
        return 0
    import tracker
    tracking = tracker.enabled()
    if tracking:
        tracker.flush(state)
    my_chat = str(_env("TELEGRAM_CHAT_ID"))
    offset = state.get("telegram_offset")
    payload = {"timeout": 0, "allowed_updates": ["callback_query", "message"]}
    if offset:
        payload["offset"] = offset
    updates = _api("getUpdates", payload) or []
    records, tracked = [], 0
    now = lambda: datetime.now().isoformat(timespec="minutes")
    for u in updates:
        state["telegram_offset"] = u["update_id"] + 1
        cq = u.get("callback_query")
        if cq:
            msg = cq.get("message") or {}
            if str(msg.get("chat", {}).get("id")) != my_chat:
                continue
            parts = str(cq.get("data", "")).split(":")
            if len(parts) == 3 and parts[0] == "fb" and parts[1] != "noop":
                verdict, job_id = parts[1], parts[2]
                records.append({"ts": now(), "job_id": job_id, "verdict": verdict,
                                "message": (msg.get("text") or "")[:300]})
                _api("answerCallbackQuery", {"callback_query_id": cq["id"], "text": "נרשם"})
                _api("editMessageReplyMarkup", {
                    "chat_id": msg["chat"]["id"], "message_id": msg["message_id"],
                    "reply_markup": {"inline_keyboard": [[{"text": f"נרשם: {VERDICT_LABELS.get(verdict, verdict)}",
                                                           "callback_data": "fb:noop:0"}]]},
                })
                if verdict == "applied" and tracking and job_id not in state.setdefault("tracked_ids", []):
                    job = tracker.record_application(state, job_id, fetch_details)
                    if job:
                        tracked += 1
                        state["tracked_ids"].append(job_id)
                        _ask_followups(my_chat, {**job, "job_id": job_id})
            continue
        m = u.get("message")
        if not (m and str(m.get("chat", {}).get("id")) == my_chat and m.get("text")) or m["text"].startswith("/"):
            continue
        text = m["text"].strip()
        replied = (m.get("reply_to_message") or {}).get("text", "")
        tag = QUESTION_TAG.search(replied)
        if tag and tracking:
            tracker.update_field(state, tag.group(2), tag.group(1), text)
            records.append({"ts": now(), "job_id": tag.group(2), "verdict": f"answer_{tag.group(1)}", "comment": text[:500]})
            continue
        link = tracker.URL_RE.search(text)
        if link and not replied and tracking:
            job = tracker.record_manual(state, link.group(0), fetch_details)
            tracked += 1
            records.append({"ts": now(), "job_id": job["job_id"], "verdict": "applied_manual", "comment": text[:500]})
            _ask_followups(my_chat, job)
            continue
        records.append({"ts": now(), "verdict": "comment", "comment": text[:500], "message": replied[:300]})
    if tracking:
        tracked += _catch_up_applied(state, my_chat, fetch_details)
    if records:
        with open(FEEDBACK_FILE, "a", encoding="utf-8") as f:
            for r in records:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        note = f"{RLM}📝 נרשמו {len(records)} משובים."
        if tracked:
            note += f"\n{RLM}📋 נוספו {tracked} הגשות לגיליון."
        _api("sendMessage", {"chat_id": my_chat, "text": note})
    print(f"[*] Telegram feedback collected: {len(records)} (applications tracked: {tracked})")
    return len(records)
