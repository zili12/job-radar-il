"""
Bridge to your private Google Sheet (the Apps Script web app in tracker_apps_script.gs).

The crawler registers every job it approved, including the ones that scored too low for a
Telegram alert, with their full description, in the sheet's "משרות שנשלחו" tab. Everything else - the Telegram buttons, the questions after "הגשתי",
CV files, job links you send - is handled by the sheet's script, every minute.

Secrets: TRACKER_URL (the web app URL), TRACKER_TOKEN (printed by the script's `setup`).
A register that fails is queued in state["tracker_pending"] and retried on the next run.
"""

import os
import json
from datetime import datetime

import requests

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SEEN_FILE = os.path.join(BASE_DIR, "seen_jobs.json")
DESCRIPTION_MAX = 45000  # a Sheets cell holds 50k characters
BATCH = 25


def _env(name):
    return os.getenv(name, "").strip().strip('"').strip("'")


def enabled():
    return bool(_env("TRACKER_URL") and _env("TRACKER_TOKEN"))


def _post(payload):
    try:
        r = requests.post(_env("TRACKER_URL"), json={**payload, "token": _env("TRACKER_TOKEN")},
                          timeout=90, allow_redirects=True)
        data = r.json()
        if data.get("ok"):
            return True
        print(f"[!] Tracker {payload.get('action')} failed: {data.get('error')}")
        return False
    except (requests.RequestException, ValueError) as exc:
        print(f"[!] Tracker network error: {type(exc).__name__}")
        return False


def flush(state):
    pending = state.get("tracker_pending") or []
    still = [p for p in pending if not _post(p)]
    state["tracker_pending"] = still[-50:]
    if pending:
        print(f"[*] Tracker: {len(pending) - len(still)} batch(es) sent, {len(still)} still pending")


def _row(job, kind, description=""):
    return {
        "job_id": job.get("job_id", ""),
        "sent_at": (job.get("discovered_at") or datetime.now().isoformat())[:16].replace("T", " "),
        "kind": kind,
        "company": job.get("company", ""),
        "title": job.get("title", ""),
        "url": job.get("url", ""),
        "source": job.get("source", ""),
        "score": job.get("match_score", ""),
        "location": job.get("location", ""),
        "posted": job.get("posted", ""),
        "reason": job.get("match_reason", ""),
        "breakdown": " | ".join(job.get("score_breakdown") or []),
        "description": (description or "")[:DESCRIPTION_MAX],
    }


def register_sent(state, jobs, borderline, descriptions):
    """Adds the jobs sent to Telegram this run to the sheet. Also, once, every job sent before."""
    if not enabled():
        return
    rows = [_row(j, "מתאים", descriptions.get(j.get("job_id"))) for j in jobs]
    rows += [_row(j, "על הגבול", descriptions.get(j.get("job_id"))) for j in borderline]
    if not state.get("tracker_backfilled"):
        try:
            with open(SEEN_FILE, encoding="utf-8") as f:
                old = [j for j in json.load(f) if j.get("job_id")]
            rows = [_row(j, "מתאים") for j in old] + rows
        except (OSError, ValueError):
            pass
        state["tracker_backfilled"] = True
    rows = [r for r in rows if r["job_id"]]
    queue = state.setdefault("tracker_pending", [])
    for i in range(0, len(rows), BATCH):
        queue.append({"action": "register", "jobs": rows[i:i + BATCH]})
    flush(state)
