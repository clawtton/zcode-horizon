#!/usr/bin/env python3
"""Horizon bridge client for Rakazo bot computers (goal-v3 §14).

Self-contained: Python 3 stdlib only (hmac, hashlib, urllib). Signs requests
with the shared HMAC secret and talks to the zcode-horizon harness API.

Usage (from the bot's computer):
  python3 horizon-bridge.py "<chat message>"        # start a run (POST /runs)
  python3 horizon-bridge.py status [run_id]         # 3-6 status lines
  python3 horizon-bridge.py stop [run_id]
  python3 horizon-bridge.py amend <run_id> <text>

Environment:
  HORIZON_SECRET_FILE  path to the shared HMAC secret (default: alongside this script)
  HORIZON_SENDER       sender id (default: long-zcoder-bot)
  HORIZON_HOSTS        comma-separated candidate hosts to try (default below)
"""
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SECRET_FILE = os.environ.get("HORIZON_SECRET_FILE", os.path.join(HERE, "hmac.key"))
SENDER = os.environ.get("HORIZON_SENDER", "long-zcoder-bot")
DEFAULT_HOSTS = "zcode-horizon,172.20.0.1,172.17.0.1,host.docker.internal,127.0.0.1"
HOSTS = [h for h in os.environ.get("HORIZON_HOSTS", DEFAULT_HOSTS).split(",") if h]
PORT = int(os.environ.get("HORIZON_PORT", "8790"))
TIMEOUT = 10


def sign(method, path, sender, body, secret):
    ts = str(int(time.time() * 1000))
    body_hash = hashlib.sha256(body.encode()).hexdigest()
    payload = "\n".join([method.upper(), path, ts, sender, body_hash])
    sig = hmac.new(secret, payload.encode(), hashlib.sha256).hexdigest()
    return {
        "content-type": "application/json",
        "x-horizon-sender": sender,
        "x-horizon-ts": ts,
        "x-horizon-sig": sig,
    }


def request(host, method, path, body_obj):
    body = "" if body_obj is None else json.dumps(body_obj)
    secret = open(SECRET_FILE, "rb").read().strip()
    url = f"http://{host}:{PORT}{path}"
    req = urllib.request.Request(url, data=(body.encode() if body else None), method=method)
    for k, v in sign(method, path, SENDER, body, secret).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
            return res.status, res.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__, file=sys.stderr)
        return 2
    kind = args[0].lower()
    if kind == "status":
        run_id = args[1] if len(args) > 1 else ""
        path, method, body = f"/runs/{run_id}/status", "GET", None
    elif kind == "stop":
        run_id = args[1] if len(args) > 1 else ""
        path, method, body = f"/runs/{run_id}/stop", "POST", {}
    elif kind == "amend":
        run_id, text = args[1], " ".join(args[2:])
        path, method, body = f"/runs/{run_id}/amend", "POST", {"text": text}
    else:
        text = " ".join(args)
        path, method, body = "/runs", "POST", {"text": text, "chat_id": "long-zcoder", "sender_id": SENDER}

    last = None
    for host in HOSTS:
        try:
            status, res_body = request(host, method, path, body)
        except Exception as e:  # unreachable host — try the next one
            last = f"{host}: {e}"
            continue
        if status == 200:
            print(res_body[:4000])
            return 0
        if status in (401, 403):
            print(f"REJECTED ({status}): {res_body[:300]}", file=sys.stderr)
            return 1
        if status == 404:
            print(f"NOT FOUND on {host}: {res_body[:200]}", file=sys.stderr)
            return 1
        last = f"{host}: HTTP {status} {res_body[:200]}"
    print(f"harness unreachable — tried {', '.join(HOSTS)}; last: {last}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
