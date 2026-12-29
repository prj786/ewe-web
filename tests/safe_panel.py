# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Safe's panel in the sidebar, and its cards and addresses in a page's form,
end to end against a fake Safe daemon.

    python3 tests/safe_panel.py <browser binary> [shots folder]

Checks:
  - the panel lists this site's logins (the search field has the focus);
    picked with Enter, the login fills the page's form
  - a search finds other sites' logins; picked, its website opens in a tab
  - copies go through Safe's own `copy` (the value never comes back)
  - Lock locks; locked, the panel says so and offers Unlock
  - a card field lists cards without their numbers; picked, Safe's confirm
    is asked first (naming the card and the site), then the form is filled;
    refused, nothing is filled
  - a card is never offered on an insecure page
  - an address field fills the whole form
"""

import json
import os
import stat
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(__file__))
import safe_suggest as base  # noqa: E402
from marionette import Browser  # noqa: E402

CONFIRMED = {"yes": False}
NUMBER = "4242424242424242"
HEAD = "<!doctype html><meta charset=utf-8><title>%s</title><body style='font:16px sans-serif;padding:40px'>"
PAGES = {
    "/login": base.PAGES["/login"].decode(),
    "/pay": HEAD % "pay" + """<form><input id=n autocomplete=cc-number placeholder='Card number'>
      <input id=e autocomplete=cc-exp placeholder='MM / YY'><input id=c autocomplete=cc-csc placeholder=CVC>
      <input id=h autocomplete=cc-name placeholder='Name on card'></form>""",
    "/ship": HEAD % "ship" + """<form><input id=nm autocomplete='shipping name' placeholder=Name>
      <input id=l autocomplete='shipping address-line1' placeholder=Address><input id=ct autocomplete='shipping address-level2' placeholder=City>
      <input id=z autocomplete='shipping postal-code' placeholder=ZIP></form>""",
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        body = PAGES.get(self.path.split("?")[0], HEAD % "page" + "<h1>A page</h1>").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def item(id, title, user, url, **more):
    return dict({"id": id, "kind": "login", "title": title, "username": user, "urls": [url], "has_password": True, "has_otp": False}, **more)


PANEL = """const p = document.getElementById('ewe-safe-panel');
  return { state: p.state, focus: document.activeElement === p.querySelector('.search'),
    head: p.querySelector('.ewe-safe-head')?.textContent ?? null, empty: p.querySelector('.empty')?.textContent ?? null,
    rows: [...p.querySelectorAll('.row')].map(r => r.querySelector('.name').textContent + ' | ' + r.querySelector('.meta').textContent) };"""


def main():
    binary, shots = sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    here, there = f"http://localhost:{port}", f"http://127.0.0.1:{port}"
    tmp = tempfile.mkdtemp(prefix="ewe-safe-panel-")
    sock = os.path.join(tmp, "safe.sock")
    logins = [
        item("l-1", "Work", "kim@example.org", here + "/login", has_otp=True),
        item("l-2", "Home", "zoe", here + "/login", sign_in_with={"provider": "google", "name": "Google"}, has_password=False),
        item("l-3", "Elsewhere", "sam", there + "/away"),
    ]
    cards = [{"id": "c-1", "kind": "card", "title": "Travel card", "card": {"brand": "visa", "last4": "4242", "expiry": "08/2029", "holder": "Kim Example"}}]
    homes = [{"id": "a-1", "kind": "address", "title": "Home", "address": {"name": "Kim Example", "line1": "1 Main St", "city": "Springfield"}}]
    base.SECRETS["l-1"] = "correct horse"

    def listed(args):
        if base.SAFE["locked"]:
            return {"ok": False, "error": "locked"}
        return {"ok": True, "items": {"card": cards, "address": homes}.get(args.get("kind"), logins)}

    def fields(args):
        if args["item_id"] == "a-1":
            return {"ok": True, "kind": "address", "fields": {"full_name": "Kim Example", "given_name": "Kim", "family_name": "Example",
                    "line1": "1 Main St", "city": "Springfield", "postal_code": "12345", "country": "US"}}
        if not CONFIRMED["yes"] and not os.path.exists(os.path.join(tmp, "yes")):
            return {"ok": False, "error": "confirm-needed", "message": "Safe needs your password again before it fills a card."}
        return {"ok": True, "kind": "card", "fields": {"holder": "Kim Example", "number": NUMBER, "expiry_month": "08",
                "expiry_year": "2029", "security_code": "123", "brand": "visa"}}

    def lock(args):
        base.SAFE["locked"] = True
        return {"ok": True, "locked": True}

    base.EXTRA.update({
        "list": listed, "fields": fields, "lock": lock,
        "search": lambda a: {"ok": True, "items": [i for i in logins if a["text"].lower() in (i["title"] + i["username"]).lower()]},
        "copy": lambda a: {"ok": True, "copied": a["field"], "cleared_after": 45},
    })
    base.fake_safe(sock, logins)
    # a stand-in for `ewe-safe confirm --ask`: writes what it was asked, and
    # says yes only when the test wants it to
    cli = os.path.join(tmp, "ewe-safe")
    with open(cli, "w") as f:
        f.write(f"""#!/bin/sh
printf '%s\\n' "$*" >> {tmp}/asked
if [ -e {tmp}/agree ]; then touch {tmp}/yes; echo '{{"ok":true,"confirmed_for":300}}'; else echo '{{"ok":false,"error":"cancelled"}}'; fi
""")
    os.chmod(cli, os.stat(cli).st_mode | stat.S_IXUSR)
    prefs = {"ewe.core.path": os.path.join(base.REPO, "rust/target/release/ewe-web-core")}
    res, ok = {}, {}
    try:
        with Browser(binary, headless=True, prefs=prefs, env={"EWE_SAFE_SOCKET": sock, "EWE_SAFE_BIN": cli}) as b:
            time.sleep(3)

            def shot(name):
                if shots:
                    b.screenshot(os.path.join(shots, name + ".png"))

            def panel(wait=1.2):
                b.chrome("window.eweSafePanel.open();")
                time.sleep(wait)
                return b.chrome(PANEL)

            def keys(text):
                b.context("chrome")
                b.send("WebDriver:PerformActions", {"actions": [{"type": "key", "id": "kb", "actions":
                    [a for ch in text for a in ({"type": "keyDown", "value": ch}, {"type": "keyUp", "value": ch})]}]})
                b.send("WebDriver:ReleaseActions", {})

            def click(css):
                b.context("content")
                el = b.send("WebDriver:FindElement", {"using": "css selector", "value": css})
                el = el.get("value", el)
                b.send("WebDriver:PerformActions", {"actions": [{"type": "pointer", "id": "mouse",
                    "parameters": {"pointerType": "mouse"}, "actions": [
                        {"type": "pointerMove", "origin": el, "x": 0, "y": 0},
                        {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})
                b.send("WebDriver:ReleaseActions", {})

            def pick(cls):
                b.chrome("document.getElementById('ewe-safe-list').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));")
                time.sleep(0.7)
                b.chrome("document.querySelector('#ewe-safe-list .ewe-safe-row.' + arguments[0]).click();", cls)
                time.sleep(1.5)

            def values(ids):
                return b.content("return arguments[0].map(i => document.getElementById(i).value);", ids)

            # 1. this site's logins; Enter fills
            b.navigate(here + "/login")
            time.sleep(1.5)
            p = res["site"] = panel()
            shot("panel-site")
            ok["lists_this_site"] = p["state"] == "open" and p["focus"] and p["head"] == "localhost" \
                and p["rows"] == ["Work | kim@example.org", "Home | Sign in with Google · zoe"]
            keys("\ue007")
            time.sleep(1.5)
            res["filled"] = values(["u", "p"])
            ok["fills_the_page"] = res["filled"] == ["kim@example.org", "correct horse"] and b.chrome(PANEL)["state"] == "closed"

            # 2. copy
            panel()
            b.chrome("document.querySelector('#ewe-safe-panel .row .acts button[aria-label=\"Copy password\"]').click();")
            time.sleep(0.6)
            res["copied"] = b.chrome(PANEL)["rows"][0]
            res["copies"] = [c["args"] for c in base.CALLS if c["verb"] == "copy"]
            shot("panel-copied")
            ok["copies_through_safe"] = res["copied"] == "Work | Password copied, for 45 seconds" and len(res["copies"]) == 1 \
                and res["copies"][0]["id"] == "l-1" and res["copies"][0]["field"] == "password"

            # 3. search, another site
            keys("else")
            time.sleep(0.8)
            p = res["found"] = b.chrome(PANEL)
            shot("panel-search")
            keys("\ue007")
            time.sleep(2)
            res["opened"] = b.chrome("return [gBrowser.tabs.length, gBrowser.selectedBrowser.currentURI.spec];")
            ok["finds_and_opens"] = p["rows"] == ["Elsewhere | sam · 127.0.0.1"] and res["opened"][1] == there + "/away"

            # 4. lock
            panel()
            b.chrome("document.querySelector('#ewe-safe-panel .head .ewe-btn').click();")
            time.sleep(0.8)
            p = res["locked"] = panel()
            shot("panel-locked")
            ok["locks"] = p["rows"] == [] and p["empty"] == "Safe is lockedUnlock"
            b.chrome("window.eweSafePanel.toggle();")
            base.SAFE["locked"] = False

            # 5. a card: refused, then confirmed
            b.chrome("gBrowser.selectedTab = gBrowser.tabs[0];")
            b.navigate(here + "/pay")
            time.sleep(1.2)
            click("#n")
            time.sleep(1.2)
            l5 = res["cards"] = b.chrome(base.LIST)
            shot("list-card")
            pick("card")
            time.sleep(1)
            refused = values(["n", "e", "c", "h"])
            toast = b.chrome("const t = document.getElementById('ewe-toast'); return t.hidden ? null : t.textContent;")
            open(os.path.join(tmp, "agree"), "w").close()
            b.content("document.activeElement.blur();")
            click("#n")
            time.sleep(1.2)
            pick("card")
            time.sleep(1)
            res["card"] = [refused, toast, values(["n", "e", "c", "h"]), open(os.path.join(tmp, "asked")).read().splitlines()]
            ok["card_lists_no_number"] = l5["state"] == "open" and l5["rows"][0] == "card:Travel cardVisa •• 4242 · 08/2029"
            ok["card_needs_the_confirm"] = refused == ["", "", "", ""] and toast == "Safe did not fill the card." \
                and res["card"][3][0] == "confirm --ask --reason Fill Travel card on localhost"
            ok["card_fills"] = res["card"][2][0] == NUMBER and res["card"][2][2:] == ["123", "Kim Example"] and res["card"][2][1].replace(" ", "") == "08/29"

            # 6. an insecure page
            b.navigate(there + "/pay")
            time.sleep(1.2)
            click("#n")
            time.sleep(1.2)
            res["insecure"] = b.chrome(base.LIST)
            ok["no_cards_on_http"] = res["insecure"]["state"] in (None, "closed")

            # 7. an address
            b.navigate(here + "/ship")
            time.sleep(1.2)
            click("#nm")
            time.sleep(1.2)
            res["addresses"] = b.chrome(base.LIST)
            shot("list-address")
            pick("address")
            res["address"] = values(["nm", "l", "ct", "z"])
            ok["address_fills"] = res["address"] == ["Kim Example", "1 Main St", "Springfield", "12345"]
    except Exception as e:  # keep what was seen so far
        res["error"] = str(e)[:800]
    res["verdict"] = ok
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
