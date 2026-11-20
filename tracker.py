"""
Application tracker: writes the jobs you applied to into your private Google Sheet,
through the Apps Script web app in tracker_apps_script.gs.

Secrets: TRACKER_URL (the web app URL), TRACKER_TOKEN (printed by the script's `setup`).
Writes that fail are queued in state["tracker_pending"] and retried on the next run.
"""

import os
import re
import json
import hashlib
from datetime import datetime
from urllib.parse import urlparse

import requests
from bs4 import BeautifulSoup

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SEEN_FILE = os.path.join(BASE_DIR, "seen_jobs.json")
EVAL_LOG_FILE = os.path.join(BASE_DIR, "evaluations_log.jsonl")
DESCRIPTION_MAX = 45000  # a Sheets cell holds 50k characters
UA = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"}


def _env(name):
    return os.getenv(name, "").strip().strip('"').strip("'")


def enabled():
    return bool(_env("TRACKER_URL") and _env("TRACKER_TOKEN"))


def _post(payload):
    try:
        r = requests.post(_env("TRACKER_URL"), json={**payload, "token": _env("TRACKER_TOKEN")},
                          timeout=60, allow_redirects=True)
        data = r.json()
        if data.get("ok"):
            return True
        print(f"[!] Tracker {payload.get('action')} failed: {data.get('error')}")
        # "not found" on update: the append is probably still queued; retry later
        return False
    except (requests.RequestException, ValueError) as exc:
        print(f"[!] Tracker network error: {exc}")
        return False


def _send(state, payload):
    """Send now, or queue for the next run if the sheet is unreachable."""
    state.setdefault("tracker_pending", []).append(payload)
    flush(state)
    return payload not in state["tracker_pending"]


def flush(state):
    pending = state.get("tracker_pending") or []
    still = []
    for p in pending:
        if still or not _post(p):  # keep order: an update must not run before its append
            still.append(p)
    state["tracker_pending"] = still[-100:]
    if pending:
        print(f"[*] Tracker queue: {len(pending) - len(still)} sent, {len(still)} still pending")


# --- job lookup ---

def lookup_job(job_id):
    """Job info for a job_id from the jobs the bot sent (seen_jobs.json, then the evaluations log)."""
    try:
        with open(SEEN_FILE, encoding="utf-8") as f:
            for j in json.load(f):
                if j.get("job_id") == job_id:
                    return j
    except (OSError, ValueError):
        pass
    try:
        with open(EVAL_LOG_FILE, encoding="utf-8") as f:
            for line in f:
                r = json.loads(line)
                if r.get("job_id") == job_id:
                    return {"company": r.get("company"), "title": r.get("title"), "url": r.get("url"),
                            "source": r.get("source"), "match_score": r.get("score"),
                            "match_reason": r.get("reason"), "job_id": job_id}
    except (OSError, ValueError):
        pass
    return None


def _description(job, fetch_details):
    if not fetch_details or not job.get("url"):
        return ""
    try:
        d = fetch_details({"company": job.get("company", ""), "title": job.get("title", ""), "url": job["url"]})
        return (d.get("requirements_text") or "")[:DESCRIPTION_MAX]
    except Exception as exc:
        print(f"[!] Tracker: could not fetch description: {exc}")
        return ""


def _source_label(src):
    return {"linkedin": "לינקדאין", "career_page": "אתר החברה", "manual": "ידני"}.get(src or "", src or "")


def record_application(state, job_id, fetch_details=None):
    """Called when you press 'הגשתי'. Returns the job dict (for the follow-up questions) or None."""
    job = lookup_job(job_id)
    if not job:
        print(f"[!] Tracker: job {job_id} not found locally")
        return None
    row = {
        "job_id": job_id,
        "applied_at": datetime.now().strftime("%Y-%m-%d"),
        "company": job.get("company", ""),
        "title": job.get("title", ""),
        "url": job.get("url", ""),
        "source": _source_label(job.get("source")),
        "score": job.get("match_score", ""),
        "location": job.get("location", ""),
        "status": "הוגש",
        "reason": job.get("match_reason", ""),
        "description": _description(job, fetch_details),
    }
    _send(state, {"action": "append", "row": row})
    return job


# --- jobs you send to the bot as a link ---

URL_RE = re.compile(r"https?://\S+")


def manual_job_id(url):
    return "m" + hashlib.sha256(url.strip().lower().encode("utf-8")).hexdigest()[:15]


def _page_info(url):
    """Title and company for a link you sent. LinkedIn job links go through the guest API."""
    m = re.search(r"linkedin\.com/jobs/view/(?:[^/?]*-)?(\d{6,})", url) or \
        re.search(r"currentJobId=(\d{6,})", url)
    if m:
        try:
            import linkedin_source
            d = linkedin_source.fetch_job_detail(m.group(1))
            if d:
                return d.get("title", ""), d.get("company", ""), d.get("location", ""), d.get("description", "")
        except Exception as exc:
            print(f"[!] Tracker: LinkedIn lookup failed: {exc}")
    title, company = "", urlparse(url).netloc.replace("www.", "")
    try:
        r = requests.get(url, headers=UA, timeout=15)
        soup = BeautifulSoup(r.content, "html.parser")
        og_t = soup.find("meta", property="og:title")
        og_s = soup.find("meta", property="og:site_name")
        title = (og_t.get("content") if og_t else "") or (soup.title.get_text(strip=True) if soup.title else "")
        if og_s and og_s.get("content"):
            company = og_s["content"]
    except requests.RequestException:
        pass
    return title[:200], company[:100], "", ""


def record_manual(state, url, fetch_details=None):
    job_id = manual_job_id(url)
    title, company, location, desc = _page_info(url)
    job = {"job_id": job_id, "company": company, "title": title or url, "url": url, "source": "manual",
           "location": location}
    row = {
        "job_id": job_id,
        "applied_at": datetime.now().strftime("%Y-%m-%d"),
        "company": company, "title": title or url, "url": url, "source": "ידני", "location": location,
        "status": "הוגש",
        "description": (desc or _description(job, fetch_details))[:DESCRIPTION_MAX],
    }
    _send(state, {"action": "append", "row": row})
    return job


def update_field(state, job_id, field, value):
    if field not in ("via", "cv", "notes", "status"):
        return False
    return _send(state, {"action": "update", "job_id": job_id, "fields": {field: value[:500]}})
