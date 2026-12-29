/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Safe in the sidebar: a key in the bottom row (Ctrl Shift X) and its panel
 * in ewe's floating grammar (the Downloads panel's). This page's logins
 * first; typing searches all of them. Picking a login signs in with it here,
 * or opens its website, where Safe's list offers it. Each row can copy its
 * username, password or one-time code, and the head locks Safe.
 *
 * Nothing secret comes here: rows are summaries, a copy is made by Safe
 * itself (kept out of the clipboard's history, cleared later), and a fill
 * goes the inline list's way — ewe-web-core reveals a login only for the
 * origin of the frame that gets it.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  EweCore: "resource://ewe/EweCore.sys.mjs",
  EweSafeSignIn: "resource://ewe/EweSafeSignIn.sys.mjs",
  EweSidebar: "resource://ewe/EweSidebar.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const XHTML = "http://www.w3.org/1999/xhtml";
const SVG = "http://www.w3.org/2000/svg";
const SEARCH_MS = 90;
const SAID_MS = 2500;

// Lucide's outline glyphs, as the sidebar draws them
const GLYPH = {
  key: "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z M16.5 7.5h.01",
  lock: "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z M7 11V7a5 5 0 0 1 10 0v4",
  user: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2 M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0",
  clock: "M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0 M12 6v6l4 2",
};

function el(doc, tag, attrs = {}, kids = []) {
  const e = doc.createElementNS(XHTML, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "on") {
      for (const [type, fn] of Object.entries(v)) {
        e.addEventListener(type, fn);
      }
    } else if (v !== null && v !== undefined && v !== false) {
      e.setAttribute(k, v === true ? "" : v);
    }
  }
  e.append(...kids);
  return e;
}

function glyph(doc, name) {
  const svg = doc.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "ewe-glyph");
  svg.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS(SVG, "path");
  path.setAttribute("d", GLYPH[name]);
  svg.append(path);
  return svg;
}

const iconButton = (doc, name, label, run) =>
  el(doc, "button", { class: "ewe-btn", title: label, "aria-label": label, on: { click: e => { e.stopPropagation(); run(); } } }, [glyph(doc, name)]);

/** The origin of the page in view; null for ewe's own and Firefox's pages. */
function pageOrigin(win) {
  try {
    const p = win.gBrowser.selectedBrowser.contentPrincipal;
    return p.schemeIs("https") || p.schemeIs("http") ? p.originNoSuffix : null;
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const SAYS = {
  locked: "Safe is locked",
  "not-set-up": "Safe is not set up yet",
  unavailable: "Safe is not running",
};

class SafePanel {
  constructor(win) {
    this.win = win;
    this.rows = [];
    this.selected = -1;
    this.asked = 0; // the newest question to Safe: an older answer is dropped
    this.timer = null;
    const doc = win.document;

    this.button = el(doc, "button", {
      id: "ewe-safe-btn",
      class: "ewe-btn",
      title: "Safe (Ctrl Shift X)",
      "aria-label": "Safe",
      "aria-haspopup": "dialog",
      on: { click: () => this.toggle() },
    }, [glyph(doc, "key")]);
    doc.querySelector("#ewe-bottom .ewe-ws-add")?.before(this.button);

    this.input = el(doc, "input", {
      type: "text",
      class: "search",
      placeholder: "Search Safe",
      "aria-label": "Search Safe",
      autocomplete: "off",
      spellcheck: "false",
      on: { input: () => this.#later(), keydown: e => this.#key(e) },
    });
    this.lockBtn = iconButton(doc, "lock", "Lock Safe", () => this.lock());
    this.list = el(doc, "div", { class: "list", role: "listbox", "aria-label": "Logins" });
    this.foot = el(doc, "button", { class: "foot", on: { click: () => this.#openApp() } }, ["Open Safe"]);
    this.box = el(doc, "div", { class: "ewe-dl ewe-safe-pop" }, [
      el(doc, "div", { class: "head" }, [this.input, this.lockBtn]),
      this.list,
      this.foot,
    ]);

    const panel = doc.createXULElement("panel");
    panel.id = "ewe-safe-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Safe");
    panel.setAttribute("level", "parent");
    panel.append(this.box);
    panel.addEventListener("popupshowing", e => {
      if (e.target === panel) {
        this.button.setAttribute("open", "true");
      }
    });
    panel.addEventListener("popupshown", () => this.input.focus());
    panel.addEventListener("popuphidden", e => {
      if (e.target !== panel) {
        return;
      }
      this.button.removeAttribute("open");
      lazy.clearTimeout(this.timer);
      this.asked++;
      this.input.value = "";
      this.rows = [];
      this.list.replaceChildren(); // no names left behind for the next opening
    });
    doc.getElementById("mainPopupSet").append(panel);
    this.panel = panel;

    const key = doc.createXULElement("key");
    key.id = "ewe-key-safe-panel";
    key.setAttribute("modifiers", "accel,shift");
    key.setAttribute("key", "X");
    key.addEventListener("command", () => this.toggle());
    doc.getElementById("mainKeyset").append(key);
  }

  isOpen() {
    return this.panel.state === "open" || this.panel.state === "showing";
  }

  toggle() {
    if (this.isOpen()) {
      this.panel.hidePopup();
    } else {
      this.open();
    }
  }

  async open() {
    this.win.eweRevealSidebar?.();
    await this.#load(); // filled before it shows: it doesn't jump
    if (!this.isOpen()) {
      const cs = this.win.getComputedStyle(this.win.document.documentElement);
      const gap = parseFloat(cs.getPropertyValue("--space-xs")) || 4;
      this.panel.openPopup(this.button, "before_start", 0, -gap, false, false);
    }
  }

  /* ---- what it shows --------------------------------------------------- */

  #later() {
    lazy.clearTimeout(this.timer);
    this.timer = lazy.setTimeout(() => this.#load(), SEARCH_MS);
  }

  async #load() {
    const ask = ++this.asked;
    const query = this.input.value.trim();
    const origin = pageOrigin(this.win);
    let r;
    try {
      r = await lazy.EweCore.request("safe.panel", { origin, query });
    } catch {
      r = { state: "unavailable", site: [], found: [] };
    }
    if (ask === this.asked) {
      this.#render(r, origin, query);
    }
  }

  #render(r, origin, query) {
    const doc = this.win.document;
    const ready = r.state === "ready";
    const host = origin ? hostOf(origin) : "";
    this.lockBtn.hidden = !ready;
    this.input.disabled = !ready;
    this.rows = ready ? (query ? r.found : r.site) : [];
    this.selected = this.rows.length ? 0 : -1;
    this.foot.textContent = r.state === "not-set-up" ? "Set up Safe" : "Open Safe";
    if (!ready) {
      const say = el(doc, "div", { class: "empty" }, [el(doc, "div", {}, [SAYS[r.state] ?? SAYS.unavailable])]);
      if (r.state === "locked") {
        say.append(el(doc, "button", { class: "primary", on: { click: () => this.unlock() } }, ["Unlock"]));
      }
      this.list.replaceChildren(say);
      return;
    }
    if (!this.rows.length) {
      const text = query ? `Nothing in Safe for “${query}”` : host ? `No login for ${host} yet` : "Type to find a login";
      this.list.replaceChildren(el(doc, "div", { class: "empty" }, [text]));
      return;
    }
    this.list.replaceChildren(
      ...(query ? [] : [el(doc, "div", { class: "ewe-safe-head", "aria-hidden": "true" }, [host])]),
      ...this.rows.map((login, i) => this.#row(login, i))
    );
    this.#select(this.selected);
  }

  #row(login, i) {
    const doc = this.win.document;
    const where = login.url ? hostOf(login.url) : "";
    const who = login.username || "";
    const meta = el(doc, "span", { class: "meta" }, [
      [login.signInWith ? `Sign in with ${login.signInWith.name}` : "", who, where].filter(Boolean).join(" · "),
    ]);
    const icon = el(doc, "img", { class: "ficon", alt: "", src: `page-icon:${login.url ?? this.win.gBrowser.selectedBrowser.currentURI.spec}` });
    const acts = [];
    const copy = (name, field, label, said) => acts.push(iconButton(doc, name, label, () => this.copy(login, field, said, meta)));
    if (who) {
      copy("user", "username", "Copy username", "Username copied");
    }
    if (login.hasPassword) {
      copy("key", "password", "Copy password", "Password copied");
    }
    if (login.hasOtp) {
      copy("clock", "otp", "Copy one-time code", "Code copied");
    }
    return el(doc, "div", {
      class: "row",
      role: "option",
      openable: true,
      "data-i": i,
      on: { click: () => this.use(login), mousemove: () => this.selected !== i && this.#select(i) },
    }, [
      icon,
      el(doc, "span", { class: "text" }, [el(doc, "span", { class: "name" }, [login.title || who || where || "Login"]), meta]),
      el(doc, "span", { class: "acts" }, acts),
    ]);
  }

  #select(i) {
    this.selected = i;
    for (const row of this.list.querySelectorAll(".row")) {
      const on = Number(row.dataset.i) === i;
      row.toggleAttribute("selected", on);
      row.setAttribute("aria-selected", on ? "true" : "false");
    }
  }

  #key(e) {
    const n = this.rows.length;
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
      e.preventDefault();
      this.#select((this.selected + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
      this.list.querySelector(".row[selected]")?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && this.rows[this.selected]) {
      e.preventDefault();
      this.use(this.rows[this.selected]);
    }
  }

  /* ---- what it does ---------------------------------------------------- */

  /** Sign in with this login: on the page in view when it is that site's,
   * else on its own website. */
  async use(login) {
    const win = this.win;
    const browser = win.gBrowser.selectedBrowser;
    const { EweSafe } = ChromeUtils.importESModule("resource://ewe/actors/EweSafeParent.sys.mjs");
    const origin = pageOrigin(win);
    this.panel.hidePopup();
    const here = origin && (!login.url || EweSafe.baseDomain(origin) === EweSafe.baseDomain(login.url));
    if (here && (await this.#signIn(browser, login))) {
      return;
    }
    if (!here && login.url) {
      win.openTrustedLinkIn(login.url, "tab");
      return;
    }
    lazy.EweSidebar.showToast(win, "No place to sign in on this page", null, null);
  }

  async #signIn(browser, login) {
    const actors = browser.browsingContext.getAllBrowsingContextsInSubtree().flatMap(bc => {
      try {
        return [bc.currentWindowGlobal.getActor("EweSafe")];
      } catch {
        return []; // not a web page
      }
    });
    if (login.signInWith) {
      for (const actor of actors) {
        if (await lazy.EweSafeSignIn.press(actor, login)) {
          return true;
        }
      }
    }
    for (const actor of login.hasPassword ? actors : []) {
      const origin = actor.origin();
      if (!origin || !(await actor.sendQuery("EweSafe:Arm").catch(() => false))) {
        continue;
      }
      // the core checks that the login is for this frame's origin
      const r = await lazy.EweCore.request("safe.reveal", { origin, id: login.id, field: "password" }).catch(() => null);
      if (r?.ok && actor.origin() === origin) {
        actor.sendAsyncMessage("ewe:safe-fill", { kind: "login", username: r.username ?? "", password: r.value });
        browser.focus();
        return true;
      }
    }
    return false;
  }

  async copy(login, field, said, meta) {
    const r = await lazy.EweCore.request("safe.copy", { id: login.id, field }).catch(() => null);
    const before = meta.eweText ?? meta.textContent;
    meta.eweText = before;
    meta.textContent = !r?.ok
      ? r?.message || "Safe could not copy it"
      : r.clearedAfter
        ? `${said}, for ${r.clearedAfter} seconds`
        : said;
    lazy.clearTimeout(meta.eweTimer);
    meta.eweTimer = lazy.setTimeout(() => {
      meta.textContent = before;
    }, SAID_MS);
  }

  async lock() {
    await lazy.EweCore.request("safe.lock").catch(() => null);
    this.panel.hidePopup();
  }

  async unlock() {
    this.panel.hidePopup();
    const r = await lazy.EweCore.request("safe.unlock").catch(() => null);
    if (r?.ok) {
      const { EweSafe } = ChromeUtils.importESModule("resource://ewe/actors/EweSafeParent.sys.mjs");
      EweSafe.syncHighValue().catch(() => {});
      await this.open();
    }
  }

  #openApp() {
    this.panel.hidePopup();
    lazy.EweCore.request("safe.open_app").catch(() => {});
  }
}

export const EweSafePanel = {
  decorate(win) {
    if (!win.eweSafePanel) {
      win.eweSafePanel = new SafePanel(win);
    }
  },
};
