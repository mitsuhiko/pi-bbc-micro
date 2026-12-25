# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Stands in for toolkit/board.py: a board that is plugged in and answers by the folder it is asked to run."""

import json
import sys
import time


def send(message):
    print(json.dumps(message), flush=True)


send({"event": "link", "link": "connected", "problem": "", "port": "/dev/fake", "runtime": "micropython"})
send({"event": "leds", "leds": "0" * 25})
for line in sys.stdin:
    request = json.loads(line)
    answer = {"id": request["id"], "ok": True}
    if request["cmd"] == "run":
        if request["folder"] == "slow":
            time.sleep(1)
        crash = {
            "message": "ZeroDivisionError: divide by zero",
            "file": "main.py",
            "line": 4,
            "frames": [
                {"function": "score", "file": "main.py", "line": 4, "address": "", "mine": True},
                {"function": "<module>", "file": "main.py", "line": 9, "address": "", "mine": True},
            ],
            "registers": {},
        }
        answer["leds"] = "0909099999999990999000900" if request["folder"] != "crash" else "9000909090003000909090009"
        send({"event": "leds", "leds": answer["leds"]})
        send({"event": "output", "text": "start\r\n"})
        if request["folder"] == "missing":
            answer = {"id": request["id"], "ok": False, "error": "no folder missing"}
        elif request["folder"] == "crash":
            send({"event": "phase", "phase": "crashed", "detail": "crash", "crash": crash})
            answer |= {"outcome": "crashed", "output": "start\n", "crash": crash, "pushed": ["main.py"], "prepared": 0.5}
        else:
            send({"event": "phase", "phase": "running", "detail": request["folder"], "crash": None})
            answer |= {"outcome": "matched", "output": "start\n", "pushed": [], "prepared": 0.1}
    send(answer)
