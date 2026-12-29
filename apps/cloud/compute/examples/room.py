"""A private turn-based HTTP game. Use the app gateway to share a round.

POST /move with the current turn number and a step of 1, 2 or 3.
The player who lands on 21 wins. State belongs to this process.
"""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import sys

total = turn = 0


class Room(BaseHTTPRequestHandler):
    def send(self, code, data, kind="application/json"):
        payload = (json.dumps(data) if kind == "application/json" else data).encode()
        self.send_response(code)
        self.send_header("Content-Type", kind + "; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def state(self):
        return {"turn": turn, "total": total, "player": turn % 2 + 1, "winner": 2 - turn % 2 if total == 21 else None}

    def do_GET(self):
        if self.path == "/round":
            return self.send(200, self.state())
        if self.path != "/":
            return self.send(404, {})
        chinese = self.headers.get("Accept-Language", "").startswith("zh")
        title, how, player, win, refresh = (
            ("抵达 21", "两人轮流前进 1 到 3 格，先到 21 获胜。", "轮到玩家", "胜者", "刷新回合")
            if chinese else ("Reach 21", "Take turns adding 1 to 3. Land on 21 to win.", "Player", "Winner", "Refresh")
        )
        moves = "".join(f'<button name="step" value="{n}">+{n}</button>' for n in (1, 2, 3) if total + n <= 21)
        status = f"{win} {self.state()['winner']}" if total == 21 else f"{player} {turn % 2 + 1}"
        self.send(200, f"""<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
<title>{title}</title><style>body{{background:#13192b;color:white;max-width:30rem;margin:12vh auto;
font:17px/1.6 system-ui;padding:1.4rem}}progress{{width:100%;accent-color:#acfead}}a{{color:#8fe3ff}}
button{{font:inherit;padding:.6rem 1.2rem;background:#d6fcce;border:0;border-radius:10px;margin-right:8px}}</style>
<h1>{title}</h1><p>{how}</p><progress max=21 value={total}></progress><h2>{total} / 21</h2>
<p>{status}</p><form action=/turn method=post><input type=hidden name=turn value={turn}>{moves}</form>
<p><a href=/>{refresh}</a></p>""", "text/html")

    def do_POST(self):
        global turn, total
        if self.path not in ("/move", "/turn"):
            return self.send(404, {})
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 128:
                return self.send(400, {})
            raw = self.rfile.read(size).decode()
            if self.path == "/turn":
                from urllib.parse import parse_qs
                form = parse_qs(raw)
                data = {"turn": int(form["turn"][0]), "step": int(form["step"][0])}
            else:
                data = json.loads(raw)
            number, step = data["turn"], data["step"]
            if type(step) is not int or type(number) is not int or step not in (1, 2, 3):
                return self.send(400, {})
        except (KeyError, TypeError, ValueError, IndexError):
            return self.send(400, {})
        if number != turn or total + step > 21:
            return self.send(409, self.state())
        total, turn = total + step, turn + 1
        if self.path == "/turn":
            self.path = "/"
            return self.do_GET()
        self.send(200, self.state())

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    if "--check" in sys.argv:
        print("NINOID_ROOM_OK")
    else:
        HTTPServer(("127.0.0.1", int(os.environ.get("PORT", "8080"))), Room).serve_forever()
