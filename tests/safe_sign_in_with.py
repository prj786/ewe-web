# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Safe's "Sign in with Google", end to end: a fake Safe daemon, a site and a
provider with an account chooser (its origin added to the provider's for the
test; nothing in the browser can add one).

    python3 tests/safe_sign_in_with.py <browser binary>

127.0.0.1 has a saved login that goes through Google, localhost has none.
Popups are blocked unless a person asked for them, as in a real profile.
Checks:
  - a known site whose sign-in is a button alone: the list opens by itself
    with "Sign in with Google" and the account, no password row
  - picked: the site's button is pressed, its popup opens, and the account
    picked in the list (the second of two) is picked in the chooser; Safe has
    it already, so nothing is asked
  - the same where the button is a link and the provider comes in the tab
  - a chooser in a tab of its own is somebody else's: nothing is picked there
  - an unknown site: quiet; the person signs in by hand; "Remember that you
    sign in with Google?" → `add` with the account and no password
  - a popup closed without choosing, and "access denied": nothing is asked
  - a click made by the page's own script is no sign-in
  - a one-time code is offered by itself on a known site, and fills
"""

import json
import os
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(__file__))
import safe_suggest as base  # noqa: E402  the fake daemon and the panel readers
from marionette import Browser  # noqa: E402

PICKED = []
STATE = {"port": 0}
HEAD = "<!doctype html><meta charset=utf-8><title>%s</title><body style='font:16px sans-serif;padding:40px'>"


def page(path, query):
    provider = f"http://provider.localhost:{STATE['port']}"
    if path == "/popup-login":
        return HEAD % "sign in" + f"""<h1>Welcome</h1><button id=g>Continue with Google</button>
<script>g.onclick = () => {{ window.w = window.open('{provider}/choose', 'p', 'width=480,height=560'); }};
addEventListener('message', e => {{ if (e.data === 'in') location = '/app'; }});</script>"""
    if path == "/link-login":
        back = query.get("site", [""])[0]
        return HEAD % "sign in" + f"<h1>Welcome</h1><a id=g href='{provider}/choose?back={back}'>Sign in with Google</a>"
    if path == "/choose":
        back = query.get("back", [""])[0]
        rows = "".join(f"<div role=link tabindex=0 data-identifier='{a}' style='padding:12px'>{a}</div>" for a in ("kim@example.org", "sam@example.org"))
        return HEAD % "choose an account" + f"""<h1>Choose an account</h1>{rows}<a id=no href='{back}/link-login?error=access_denied&site={back}'>Cancel</a>
<script>for (const d of document.querySelectorAll('[data-identifier]')) d.onclick = async () => {{
  await fetch('/picked?who=' + encodeURIComponent(d.dataset.identifier));
  if (window.opener) {{ opener.postMessage('in', '*'); close(); }} else location = '{back}/app';
}};</script>"""
    if path == "/code":
        return HEAD % "code" + "<h1>Two-step</h1><form action=/app><input id=c name=c autocomplete=one-time-code inputmode=numeric maxlength=6><button>Verify</button></form>"
    return HEAD % "app" + "<h1>Signed in</h1>"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/picked":
            PICKED.append(parse_qs(u.query)["who"][0])
        body = page(u.path, parse_qs(u.query)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    binary = sys.argv[1]
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = STATE["port"] = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    known, unknown = f"http://127.0.0.1:{port}", f"http://localhost:{port}"
    tmp = tempfile.mkdtemp(prefix="ewe-sso-")
    sock = os.path.join(tmp, "safe.sock")
    base.SECRETS["g-1"] = "492817"
    base.fake_safe(sock, [{
        "id": "g-1", "kind": "login", "title": "Test site", "username": "sam@example.org", "urls": [known + "/"],
        "has_password": False, "has_otp": True, "sign_in_with": {"provider": "google", "name": "Google"},
    }])
    prefs = {"ewe.core.path": os.path.join(base.REPO, "rust/target/release/ewe-web-core")}
    res, ok = {}, {}
    try:
        with Browser(binary, headless=True, prefs=prefs, env={"EWE_SAFE_SOCKET": sock}) as b:
            time.sleep(3)
            b.chrome("""Services.prefs.setBoolPref('dom.disable_open_during_load', true);
              ChromeUtils.importESModule('resource://ewe/EweSafeSignIn.sys.mjs').EweSafeSignIn.PROVIDERS.google.origins.push(arguments[0]);""",
                     f"http://provider.localhost:{port}")
            home = b.send("WebDriver:GetWindowHandle")
            home = home.get("value", home) if isinstance(home, dict) else home

            def handles():
                b.context("content")
                h = b.send("WebDriver:GetWindowHandles")
                return h.get("value", h) if isinstance(h, dict) else h

            def switch(h):
                b.context("content")
                b.send("WebDriver:SwitchToWindow", {"handle": h})

            def click(css):
                b.context("content")
                el = b.send("WebDriver:FindElement", {"using": "css selector", "value": css})
                el = el.get("value", el)
                b.send("WebDriver:PerformActions", {"actions": [{"type": "pointer", "id": "mouse",
                    "parameters": {"pointerType": "mouse"}, "actions": [
                        {"type": "pointerMove", "origin": el, "x": 0, "y": 0},
                        {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})
                b.send("WebDriver:ReleaseActions", {})

            def to_popup():
                """Into the provider's window; whether there is one."""
                for h in handles():
                    if h != home:
                        switch(h)
                        if b.content("return location.pathname;") == "/choose":
                            return True
                switch(home)
                return False

            def visit(url, wait=2.5):
                switch(home)
                b.chrome("""ChromeUtils.importESModule('resource://ewe/actors/EweSafeParent.sys.mjs').EweSafe.lastPrompt = null;
                  document.getElementById('ewe-safe-list')?.hidePopup(); document.getElementById('ewe-safe-prompt')?.hidePopup();""")
                b.navigate(url)
                time.sleep(wait)

            def pick(cls):
                b.chrome("document.getElementById('ewe-safe-list').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));")
                time.sleep(0.7)
                b.chrome("document.querySelector('#ewe-safe-list .ewe-safe-row.' + arguments[0]).click();", cls)

            def url():
                switch(home)
                return b.content("return location.pathname + location.search;")

            # 1. the button alone, on a site Safe knows
            visit(known + "/popup-login")
            l1 = res["list"] = b.chrome(base.LIST)
            ok["offered_by_itself"] = l1["state"] == "open" and l1["head"] == "Sign in to 127.0.0.1 with Safe" \
                and l1["rows"] == ["sso:Sign in with Googlesam@example.org"]

            # 2. picked: popup, the right account, back in; nothing to save
            if l1["state"] == "open":
                pick("sso")
            time.sleep(5)
            res["popup"] = {"picked": list(PICKED), "at": url(), "windows": len(handles())}
            ok["popup_picks_the_account"] = res["popup"] == {"picked": ["sam@example.org"], "at": "/app", "windows": 1}
            time.sleep(4)
            res["popup_prompt"] = b.chrome(base.PROMPT)
            ok["nothing_to_save"] = (res["popup_prompt"].get("last") or {}).get("mode") == "none"

            # 3. a link, in the tab
            PICKED.clear()
            visit(known + "/link-login?site=" + known)
            res["link_list"] = b.chrome(base.LIST)
            if res["link_list"]["state"] == "open":
                pick("sso")
            time.sleep(4)
            res["link"] = {"picked": list(PICKED), "at": url()}
            ok["link_picks_the_account"] = res["link"] == {"picked": ["sam@example.org"], "at": "/app"}

            # 4. somebody else's chooser, while a sign-in of ours is on its way
            visit(known + "/code")
            PICKED.clear()
            b.chrome("""const { EweSafeSignIn } = ChromeUtils.importESModule('resource://ewe/EweSafeSignIn.sys.mjs');
              const actor = gBrowser.selectedBrowser.browsingContext.currentWindowGlobal.getActor('EweSafe');
              EweSafeSignIn.began(actor, 'google');
              const p = EweSafeSignIn.pendingFor(gBrowser.selectedBrowser);
              p.asked = true; p.username = 'sam@example.org';
              gBrowser.selectedTab = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });""",
                     f"http://provider.localhost:{port}/choose")
            time.sleep(4)
            res["stranger"] = list(PICKED)
            ok["leaves_other_tabs_alone"] = PICKED == []
            b.chrome("gBrowser.removeCurrentTab();")

            # 5. an unknown site: quiet, then remembered
            visit(unknown + "/popup-login", 7)
            res["unknown_list"] = b.chrome(base.LIST)
            base.CALLS.clear()
            click("#g")
            time.sleep(2.5)
            if to_popup():
                click("[data-identifier='kim@example.org']")
            time.sleep(6)
            switch(home)
            p5 = res["prompt"] = b.chrome(base.PROMPT)
            last = p5.get("last") or {}
            ok["quiet_then_asks"] = res["unknown_list"]["state"] in (None, "closed") and last.get("mode") == "save" \
                and last.get("signInWith") == "Google" and last.get("username") == "kim@example.org" \
                and p5.get("state") == "open" and "Remember that you sign in with Google?" in (p5.get("text") or "")
            if last.get("promptId"):
                b.chrome("document.getElementById('ewe-safe-prompt').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));")
                time.sleep(0.7)
                b.chrome("document.querySelector('#ewe-safe-prompt button[data-action=save]').click();")
                time.sleep(1.5)
            res["add"] = [c["args"] for c in base.CALLS if c["verb"] == "add"]
            ok["saved_without_a_password"] = res["add"] == [{"kind": "login", "title": "localhost", "url": [unknown],
                                                             "username": "kim@example.org", "sign_in_with": "Google"}]

            # 6. closed without choosing; refused
            visit(unknown + "/popup-login", 1.5)
            click("#g")
            time.sleep(2)
            opened = to_popup()
            if opened:
                b.send("WebDriver:CloseWindow")
            time.sleep(6)
            switch(home)
            closed = b.chrome(base.PROMPT)
            visit(unknown + "/link-login?site=" + unknown, 1.5)
            click("#g")
            time.sleep(2)
            click("#no")
            time.sleep(6)
            denied = b.chrome(base.PROMPT)
            res["cancelled"] = [closed.get("last"), denied.get("last")]
            ok["cancelled_asks_nothing"] = res["cancelled"] == [None, None] and opened

            # 7. the page's own script pressing its button
            visit(unknown + "/link-login?site=" + unknown, 1.5)
            b.content("document.addEventListener('click', e => e.preventDefault(), true); document.getElementById('g').click();")
            time.sleep(1)
            res["scripted"] = b.chrome("""return ChromeUtils.importESModule('resource://ewe/EweSafeSignIn.sys.mjs')
              .EweSafeSignIn.pendingFor(gBrowser.selectedBrowser) !== null;""")
            ok["scripted_click_is_nothing"] = res["scripted"] is False

            # 8. the one-time code
            visit(known + "/code")
            l8 = res["code_list"] = b.chrome(base.LIST)
            if l8["state"] == "open":
                pick("login")
                time.sleep(1.5)
            switch(home)
            res["code"] = b.content("return document.getElementById('c').value;")
            ok["code_offered_and_filled"] = l8["head"] == "One-time code for 127.0.0.1" and len(l8["rows"]) == 1 and res["code"] == "492817"
    except Exception as e:  # keep what was seen so far
        res["error"] = str(e)[:800]
    res["verdict"] = ok
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
