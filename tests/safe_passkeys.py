# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Passkeys kept in Safe, end to end with Safe's real daemon in a sandbox of
its own (its own XDG folders and socket; never this computer's safe).

    python3 tests/safe_passkeys.py <browser binary> <folder with ewe-safe and ewe-safed>

The page is its own relying party: it checks the attestation's and the
signature's client data, RP hash and flags, and the signature itself with
WebCrypto. Checks:
  - a site hears that passkeys work here
  - making one: "Save a passkey in Safe?" → Save; it lands on the login Safe
    already has for that account; a second one for the same account is
    refused (InvalidStateError)
  - signing in with it, from the site's button and from the username field
    (a row of Safe's list): both signatures are good
  - Cancel is NotAllowedError; the page's own abort closes the question; a
    page in a tab out of view can't ask, nor close the one in view's question
  - Safe locked: "Unlock Safe", then the sign-in goes on
  - another device: Firefox's own WebAuthn takes over
  - a frame inside another site's page, and a domain that isn't the page's:
    Safe answers neither
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(__file__))
import safe_suggest as base  # noqa: E402
from marionette import Browser  # noqa: E402

MASTER = "sandbox master 4417"
PAGE = """<!doctype html><meta charset=utf-8><title>passkeys</title><body style='font:16px sans-serif;padding:40px'>
<h1>Passkeys</h1><p><input id=u autocomplete='username webauthn' placeholder=Username></p><button id=b>Go</button>
<script>
const enc = new TextEncoder(), dec = new TextDecoder();
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const sha = async b => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
let key = null, out = null, stop = null;
const challenge = () => crypto.getRandomValues(new Uint8Array(32));
const b64 = b => btoa(String.fromCharCode(...b)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
async function client(buf, type, ch) {
  const c = JSON.parse(dec.decode(buf));
  return c.type === type && c.challenge === b64(ch) && c.origin === location.origin && c.crossOrigin === false;
}
async function auth(buf) {
  const a = new Uint8Array(buf);
  return same(a.slice(0, 32), await sha(enc.encode(location.hostname))) && (a[32] & 5) === 5;
}
// DER → the r||s WebCrypto wants
function raw(der) {
  const d = new Uint8Array(der); let i = 2; const parts = [];
  for (let k = 0; k < 2; k++) { const n = d[i + 1]; let p = d.slice(i + 2, i + 2 + n); i += 2 + n;
    while (p.length > 32) p = p.slice(1); const q = new Uint8Array(32); q.set(p, 32 - p.length); parts.push(...q); }
  return new Uint8Array(parts);
}
async function make(exclude = []) {
  const ch = challenge();
  const c = await navigator.credentials.create({ publicKey: { challenge: ch, rp: { name: 'Test site' },
    user: { id: enc.encode('user-1'), name: 'kim@example.org', displayName: 'Kim' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], excludeCredentials: exclude, extensions: { credProps: true } } });
  key = { id: c.rawId, spki: c.response.getPublicKey() };
  return { type: c instanceof PublicKeyCredential && c.response instanceof AuthenticatorAttestationResponse,
    client: await client(c.response.clientDataJSON, 'webauthn.create', ch), auth: await auth(c.response.getAuthenticatorData()),
    alg: c.response.getPublicKeyAlgorithm(), rk: c.getClientExtensionResults().credProps?.rk, json: typeof c.toJSON().id };
}
async function use(more = {}, pk = {}) {
  const ch = challenge();
  const c = await navigator.credentials.get({ publicKey: { challenge: ch, ...pk }, ...more });
  const r = c.response, a = new Uint8Array(r.authenticatorData);
  const pub = await crypto.subtle.importKey('spki', key.spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const signed = new Uint8Array([...a, ...(await sha(r.clientDataJSON))]);
  return { type: c instanceof PublicKeyCredential && r instanceof AuthenticatorAssertionResponse,
    client: await client(r.clientDataJSON, 'webauthn.get', ch), auth: await auth(r.authenticatorData),
    user: dec.decode(r.userHandle), id: same(new Uint8Array(c.rawId), new Uint8Array(key.id)),
    signature: await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, raw(r.signature), signed) };
}
const run = p => { out = null; p.then(v => out = v, e => out = e.name); };
let next = null;
b.onclick = () => run(next());
</script>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        body = PAGE
        if self.path.startswith("/around"):
            port = self.server.server_address[1]
            body = f"<!doctype html><title>around</title><iframe id=f src='http://localhost:{port}/' allow='publickey-credentials-get *' width=600 height=300></iframe>"
        body = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


ASKS = """const p = document.getElementById('ewe-safe-passkey');
  return p && p.state === 'open' ? { title: p.querySelector('.title').textContent, who: p.querySelector('.who')?.textContent ?? null,
    buttons: [...p.querySelectorAll('button')].map(b => b.textContent) } : null;"""


def main():
    binary, safe_dir = sys.argv[1], os.path.abspath(sys.argv[2])
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    site, other = f"http://localhost:{port}", f"http://127.0.0.1:{port}"
    root = tempfile.mkdtemp(prefix="ewe-pk-", dir="/tmp")  # short: a socket's path has 108 bytes
    run = os.path.join(root, "run")
    for d in ("home", "run", "bin", "state", "config", "data"):
        os.makedirs(os.path.join(root, d), mode=0o700)
    env = {"HOME": root + "/home", "PATH": root + "/bin:/usr/bin:/bin", "XDG_RUNTIME_DIR": run,
           "XDG_STATE_HOME": root + "/state", "XDG_CONFIG_HOME": root + "/config", "XDG_DATA_HOME": root + "/data",
           "EWE_SAFE_NO_LOGIND": "1", "EWE_SAFE_KDF_ITERATIONS": "2", "EWE_SAFE_OP": root + "/bin/op"}
    for name, text in {
        "op": "#!/bin/sh\nexit 1\n",
        # the prompt's stand-in: the person types the master password
        "ewe-safe-ask": "#!/bin/sh\nexec env -i %s sh -c 'echo \"%s\" | %s/ewe-safe unlock'\n"
                        % (" ".join(f"{k}='{v}'" for k, v in env.items()), MASTER, safe_dir),
    }.items():
        with open(os.path.join(root, "bin", name), "w") as f:
            f.write(text)
        os.chmod(os.path.join(root, "bin", name), 0o700)

    def safe(*args, stdin=""):
        out = subprocess.run([safe_dir + "/ewe-safe", *args], env=env, input=stdin, capture_output=True, text=True, timeout=60)
        return json.loads(out.stdout.strip().splitlines()[-1])

    daemon = subprocess.Popen([safe_dir + "/ewe-safed"], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    res, ok = {}, {}
    try:
        for _ in range(100):
            if os.path.exists(run + "/ewe-safe.sock"):
                break
            time.sleep(0.05)
        res["init"] = safe("init", "--place", "local", stdin=f"{MASTER}\n{MASTER}\n").get("ok")
        res["added"] = safe("add", "--kind", "login", "--title", "Test site", "--username", "kim@example.org",
                            "--url", site + "/", "--password-stdin", stdin="a password\n").get("ok")
        prefs = {"ewe.core.path": os.path.join(base.REPO, "rust/target/release/ewe-web-core")}
        with Browser(binary, headless=True, prefs=prefs, env={"EWE_SAFE_SOCKET": run + "/ewe-safe.sock", "EWE_SAFE_BIN": root + "/bin/ewe-safe-ask"}) as b:
            time.sleep(3)

            def click(css):
                b.context("content")
                el = b.send("WebDriver:FindElement", {"using": "css selector", "value": css})
                el = el.get("value", el)
                b.send("WebDriver:PerformActions", {"actions": [{"type": "pointer", "id": "mouse",
                    "parameters": {"pointerType": "mouse"}, "actions": [
                        {"type": "pointerMove", "origin": el, "x": 0, "y": 0},
                        {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})
                b.send("WebDriver:ReleaseActions", {})

            def go(js, wait=1.2):
                """The page's button runs `js`; what the browser asks."""
                b.content("const s = document.createElement('script'); s.textContent = 'next = () => ' + arguments[0]; document.body.append(s);", js)
                click("#b")
                time.sleep(wait)
                return b.chrome(ASKS)

            def press(label, wait=1.5):
                b.chrome("document.getElementById('ewe-safe-passkey').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));")
                time.sleep(0.7)
                b.chrome("[...document.querySelectorAll('#ewe-safe-passkey button')].find(x => x.textContent === arguments[0]).click();", label)
                time.sleep(wait)
                return got()

            def got():
                b.content("const s = document.createElement('script'); s.textContent = 'document.body.dataset.out = JSON.stringify(out)'; document.body.append(s);")
                return json.loads(b.content("return document.body.dataset.out;"))

            b.navigate(site + "/")
            time.sleep(1)
            go("Promise.all([PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), PublicKeyCredential.isConditionalMediationAvailable()])")
            res["available"] = got()
            ok["the_site_hears_of_it"] = res["available"] == [True, True]

            # making one
            res["asks_to_save"] = go("make()")
            res["made"] = press("Save", 3)
            items = safe("list", "--kind", "login")["items"]
            res["items"] = [[i["title"], i["username"], (i.get("passkey") or {}).get("rp_id"), i["has_password"]] for i in items]
            ok["saved_on_the_login"] = res["asks_to_save"] == {"title": "Save a passkey in Safe?", "who": "kim@example.org · localhost", "buttons": ["Save", "Another device", "Cancel"]} \
                and res["made"] == {"type": True, "client": True, "auth": True, "alg": -7, "rk": True, "json": "string"} \
                and res["items"] == [["Test site", "kim@example.org", "localhost", True]]
            go("make([{ type: 'public-key', id: key.id }])")
            res["again"] = press("Save", 3)
            ok["not_twice"] = res["again"] == "InvalidStateError"

            # signing in, from the button
            good = {"type": True, "client": True, "auth": True, "user": "user-1", "id": True, "signature": True}
            res["asks_to_sign_in"] = go("use()")
            res["button"] = press("Sign in")
            ok["button_signs_in"] = res["button"] == good and res["asks_to_sign_in"]["title"] == "Sign in to localhost with a passkey"

            # cancel, abort
            go("use()")
            res["cancel"] = press("Cancel")
            go("(stop = new AbortController(), setTimeout(() => stop.abort(), 1500), use({ signal: stop.signal }))", 1)
            before = b.chrome(ASKS)
            time.sleep(1.5)
            res["abort"] = [before is not None, got(), b.chrome(ASKS)]
            ok["cancel_and_abort"] = res["cancel"] == "NotAllowedError" and res["abort"] == [True, "AbortError", None]

            # from the username field
            go("use({ mediation: 'conditional' })")
            click("#u")
            time.sleep(1.2)
            res["list"] = b.chrome(base.LIST)
            b.chrome("document.getElementById('ewe-safe-list').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));")
            time.sleep(0.7)
            b.chrome("document.querySelector('#ewe-safe-list .ewe-safe-row.passkey').click();")
            time.sleep(1.5)
            res["field"] = got()
            ok["field_signs_in"] = res["list"]["rows"][0] == "passkey:Sign in with a passkeykim@example.org" and res["field"] == good

            # locked
            safe("lock")
            res["locked"] = go("use()")
            press("Unlock Safe", 3)
            res["unlocked"] = b.chrome(ASKS)
            res["after_unlock"] = press("Sign in")
            ok["unlocks_and_goes_on"] = res["locked"]["buttons"] == ["Unlock Safe", "Another device", "Cancel"] and res["after_unlock"] == good

            # a page in a tab out of view asks nothing, and doesn't close this one's question
            b.chrome("window.eweBehind = gBrowser.selectedTab; window.eweFront = gBrowser.addTrustedTab(arguments[0]);", site + "/front")
            time.sleep(1.5)
            go("use()")
            b.chrome("window.eweFront.linkedBrowser.browsingContext.currentWindowGlobal.getActor('EweSafe');"
                     "ChromeUtils.importESModule('resource://ewe/EweSafePasskeys.sys.mjs').EweSafePasskeys"
                     ".handle(window.eweFront.linkedBrowser.browsingContext.currentWindowGlobal.getActor('EweSafe'), arguments[0], { op: 'get', id: 'behind', options: { challenge: 'AAAA' } })"
                     ".then(r => (window.eweSaid = r));", site)
            time.sleep(0.8)
            res["behind"] = [b.chrome("return window.eweSaid?.name ?? null;"), (b.chrome(ASKS) or {}).get("title")]
            b.chrome("gBrowser.removeTab(window.eweFront);")
            press("Cancel")
            ok["out_of_view_asks_nothing"] = res["behind"] == ["NotAllowedError", "Sign in to localhost with a passkey"]

            # another device: Firefox's own, until the page gives up
            go("(stop = new AbortController(), setTimeout(() => stop.abort(), 5000), use({ signal: stop.signal }))")
            res["elsewhere"] = [press("Another device", 1), b.chrome(ASKS)]
            time.sleep(5)
            res["elsewhere"].append(got())
            ok["another_device"] = res["elsewhere"] == [None, None, "AbortError"]

            # not the page's domain; a frame inside another site
            res["wrong_domain"] = [go("use({}, { rpId: 'example.com' })"), got()]
            b.navigate(other + "/around")
            time.sleep(1.5)
            b.context("content")
            f = b.send("WebDriver:FindElement", {"using": "css selector", "value": "#f"})
            b.send("WebDriver:SwitchToFrame", {"element": f.get("value", f)})
            asked = go("use()", 1.5)
            b.send("WebDriver:SwitchToFrame", {"id": None})
            res["framed"] = asked
            ok["not_for_others"] = res["wrong_domain"] == [None, "SecurityError"] and asked is None
    except Exception as e:  # keep what was seen so far
        res["error"] = str(e)[:800]
    finally:
        daemon.terminate()
        try:
            daemon.wait(timeout=10)
        except subprocess.TimeoutExpired:
            daemon.kill()
        shutil.rmtree(root, ignore_errors=True)
    res["verdict"] = ok
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
