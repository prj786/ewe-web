/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Safe's inline list (RFC-013 §6.7; ewe-browser's SafeSuggest): one popup
 * panel per window, anchored under the field the page script reported. It
 * never takes focus (`noautofocus`): typing stays in the page, and the page
 * script sends the arrow keys, Enter and Escape here while the list is open.
 *
 * Rows: the logins that fit the frame's origin (from ewe-web-core:
 * summaries only), then Unlock Safe / Open Safe. Picking a login asks the
 * core for the secret (the core checks again that the login fits the
 * origin) and sends it to that frame only, after checking the frame still
 * has the origin the list was built for.
 *
 * On a new-password field (a sign-up, a password change) the list offers
 * "Use a strong password": Safe makes one, it fills every new-password field
 * of the form, and ewe-web-core keeps it as the page's draft until the form
 * is sent (then the save prompt asks) or the page is left without sending
 * it (EweSafePrompt asks then, so a password Safe made is never lost).
 *
 * A sign-in form on a page (trigger "page", EweSafeChild) opens the list by
 * itself, under its username field, when Safe has a login for the site —
 * or, Safe being locked, when it had one the last time it was open (the
 * site's high-value mark, EweSafeParent). Nothing opens for a site Safe
 * knows nothing about.
 *
 * A login that goes through another account is a row of its own, "Sign in
 * with Google", and picking it presses the site's button (EweSafeSignIn); no
 * secret is involved. On a page whose sign-in is that button alone, the list
 * hangs under it. A one-time code is offered by itself on a site Safe knows.
 *
 * A page that waits for a passkey in its username field gets those Safe has
 * for it on top ("Sign in with a passkey", EweSafePasskeys).
 *
 * A card's or an address's field lists those (names only: "Visa •• 4242").
 * The values come for one fill of the one picked, a card's only on a secure
 * page and after Safe asked for the password when it wants to.
 *
 * Against clickjacking (as in ewe-browser): a click counts only after the
 * list has stood still 500 ms and the pointer has moved over it since.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  EweCore: "resource://ewe/EweCore.sys.mjs",
  EweSafePasskeys: "resource://ewe/EweSafePasskeys.sys.mjs",
  EweSafePrompt: "resource://ewe/EweSafePrompt.sys.mjs",
  EweSafeSignIn: "resource://ewe/EweSafeSignIn.sys.mjs",
  EweSidebar: "resource://ewe/EweSidebar.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const XHTML = "http://www.w3.org/1999/xhtml";
const CLICK_GUARD_MS = 500;
const BLUR_CLOSE_MS = 200;
const isWallet = kind => kind === "card" || kind === "address";
const lists = new WeakMap();

function el(doc, tag, attrs = {}, kids = []) {
  const e = doc.createElementNS(XHTML, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined && v !== false) {
      e.setAttribute(k, v === true ? "" : v);
    }
  }
  for (const k of kids) {
    e.append(k);
  }
  return e;
}

class SafeList {
  constructor(win) {
    this.win = win;
    this.req = null; // { actor, origin, kind, field, rect, menu, rows, filtered, selected, ticket }
    this.ticket = 0;
    this.blurTimer = null;
    this.shownAt = 0;
    this.moved = false;
    const doc = win.document;
    const panel = doc.createXULElement("panel");
    panel.id = "ewe-safe-list";
    panel.setAttribute("noautofocus", "true");
    panel.setAttribute("consumeoutsideclicks", "false");
    panel.setAttribute("norolluponanchor", "true");
    panel.setAttribute("level", "parent");
    panel.classList.add("ewe-safe-panel");
    this.box = el(doc, "div", { class: "ewe-safe-list", role: "listbox" });
    panel.append(this.box);
    panel.addEventListener("popuphidden", () => this.#hidden());
    panel.addEventListener("mousemove", () => (this.moved = true));
    this.box.addEventListener("click", e => this.#click(e));
    doc.getElementById("mainPopupSet").append(panel);
    this.panel = panel;
  }

  /* ---- what the page script reports -------------------------------- */

  async open(actor, origin, req) {
    this.#cancelBlur();
    const ticket = ++this.ticket;
    const kind = req.kind;
    if (req.trigger === "page") {
      // only over the page in view, and never over a list someone asked for
      const browser = actor.browser();
      if (!browser || this.win.gBrowser.selectedBrowser !== browser || (this.req && this.req.trigger !== "page")) {
        return;
      }
    }
    let menu;
    try {
      menu = await lazy.EweCore.request(isWallet(kind) ? "safe.wallet" : "safe.menu", { origin, kind });
    } catch {
      menu = { state: "unavailable", logins: [], items: [] };
    }
    const passkeys = kind === "login" ? await lazy.EweSafePasskeys.offered(actor, origin) : [];
    if (ticket !== this.ticket || actor.origin() !== origin) {
      return; // a newer open, or the frame navigated meanwhile
    }
    const { EweSafe } = ChromeUtils.importESModule("resource://ewe/actors/EweSafeParent.sys.mjs");
    const rows = isWallet(kind)
      ? this.#walletRows(menu, req.trigger, kind)
      : this.#rows(menu, req.trigger, kind, EweSafe.known(origin), req.button === true);
    rows.unshift(...passkeys.map(p => ({ type: "passkey", passkey: p.credentialId, label: "Sign in with a passkey", sub: p.username || p.title })));
    EweSafe.lastOffer = { origin, kind, field: req.field, state: menu.state, logins: menu.logins ?? menu.items };
    if (!rows.length) {
      this.close(actor);
      return;
    }
    const site = displayHost(origin);
    const head = req.trigger !== "page" ? null : kind === "otp" ? `One-time code for ${site}` : `Sign in to ${site} with Safe`;
    this.req = { actor, origin, kind, asked: req, trigger: req.trigger, head, field: req.field, rect: req.rect, menu, rows, filtered: rows, selected: -1, ticket };
    this.#render();
    this.#show();
  }

  /** The page began to wait for a passkey: the list it has open says so. */
  refresh(actor) {
    const r = this.req;
    if (r?.actor === actor && r.kind === "login" && r.selected < 0) {
      this.open(actor, r.origin, { ...r.asked, rect: r.rect });
    } else if (!r) {
      actor.sendAsyncMessage("EweSafe:Scan");
    }
  }

  move(actor, rect) {
    if (this.req?.actor !== actor) {
      return;
    }
    this.req.rect = rect;
    if (this.panel.state === "open") {
      this.#show();
    }
  }

  key(actor, key) {
    const r = this.req;
    if (r?.actor !== actor) {
      return;
    }
    const n = r.filtered.length;
    if (key === "Escape") {
      this.close(actor);
      return;
    } else if (key === "ArrowDown" && n) {
      r.selected = (r.selected + 1) % n;
      this.#render();
    } else if (key === "ArrowUp" && n) {
      r.selected = r.selected <= 0 ? n - 1 : r.selected - 1;
      this.#render();
    } else if (key === "Enter" && r.selected >= 0) {
      this.#activate(r.filtered[r.selected]);
      return;
    }
    this.#tell();
  }

  filter(actor, text) {
    const r = this.req;
    if (r?.actor !== actor) {
      return;
    }
    const q = text.trim().toLowerCase();
    if (r.kind === "new-password") {
      return; // typing a password of one's own: the offer stays until it is left
    }
    const says = row => (row.login ? `${row.login.title} ${row.login.username}` : row.item || row.passkey ? `${row.label} ${row.sub}` : null);
    r.filtered = !q ? r.rows : r.rows.filter(row => says(row)?.toLowerCase().includes(q) ?? true);
    if (!r.filtered.some(row => says(row) !== null)) {
      r.filtered = [];
    }
    r.selected = -1;
    if (r.filtered.length) {
      this.#render();
      this.#show();
    } else {
      this.panel.hidePopup();
      this.#tell(false);
    }
  }

  blur(actor) {
    if (this.req?.actor !== actor) {
      return;
    }
    this.#cancelBlur();
    this.blurTimer = lazy.setTimeout(() => this.close(actor), BLUR_CLOSE_MS);
  }

  focus(actor) {
    if (this.req?.actor === actor) {
      this.#cancelBlur();
    }
  }

  close(actor) {
    if (actor && this.req && this.req.actor !== actor) {
      return;
    }
    this.#cancelBlur();
    const r = this.req;
    this.req = null;
    this.ticket++;
    if (this.panel.state !== "closed") {
      this.panel.hidePopup();
    }
    this.#send(r?.actor ?? actor, { open: false, visible: false, selected: false });
  }

  forget(actor) {
    if (this.req?.actor === actor) {
      this.close(actor);
    }
  }

  /* ---- rows ----------------------------------------------------------- */

  /** The rows of the site's logins: for a code, those that have one; under a
   * "Sign in with …" button, those that use one; else a login through another
   * account comes as that, and again with its password when it has one too. */
  #logins(menu, kind, button) {
    if (kind === "otp") {
      return menu.logins.filter(l => l.hasOtp).map(login => ({ type: "login", login }));
    }
    const rows = [];
    for (const login of menu.logins) {
      if (login.signInWith) {
        rows.push({ type: "sso", login });
      }
      // (one that is only a passkey is offered as that, by the page's asking)
      if (!button && (login.hasPassword || !(login.signInWith || login.hasPasskey))) {
        rows.push({ type: "login", login });
      }
    }
    return rows;
  }

  /** A card's or an address's field: those Safe has. Locked, a card field
   * says so; an address is nothing to interrupt a form for. */
  #walletRows(menu, trigger, kind) {
    if (menu.state === "ready") {
      return [
        ...menu.items.map(item => ({ type: kind, item, label: item.title || (kind === "card" ? "Card" : "Address"), sub: item.sub })),
        { type: "app", label: "Open Safe" },
      ];
    }
    if (menu.state === "locked" && (kind === "card" || trigger === "key")) {
      return [{ type: "unlock", label: "Unlock Safe" }];
    }
    const note = {
      empty: kind === "card" ? "No cards in Safe" : "No addresses in Safe",
      insecure: "Safe fills cards only on secure pages",
      "not-set-up": "Safe is not set up yet",
      unavailable: "Safe is not running",
    }[menu.state];
    return trigger === "key" && note ? [{ type: "note", label: note }] : [];
  }

  #rows(menu, trigger, kind, known, button) {
    const rows = [];
    const generate = { type: "generate", label: "Use a strong password", sub: "Safe keeps it for this site" };
    if (kind === "new-password") {
      if (menu.state === "ready" || menu.state === "empty") {
        rows.push(generate, { type: "app", label: "Open Safe" });
      } else if (menu.state === "locked") {
        rows.push(generate, { type: "unlock", label: "Unlock Safe" });
      } else if (trigger === "key") {
        rows.push({ type: "note", label: menu.state === "not-set-up" ? "Safe is not set up yet" : "Safe is not running" });
      }
      return rows;
    }
    if (trigger === "page") {
      // by itself only with something to offer: this site's logins
      if (menu.state === "ready") {
        rows.push(...this.#logins(menu, kind, button));
      } else if (menu.state === "locked" && known) {
        rows.push({ type: "unlock", label: "Unlock Safe" });
      }
      return rows;
    }
    if (menu.state === "ready") {
      rows.push(...this.#logins(menu, kind, button));
      if (!rows.length && trigger === "key") {
        rows.push({ type: "note", label: kind === "otp" ? "No one-time code for this site" : "No logins for this site" });
      }
      if (rows.length) {
        rows.push({ type: "app", label: "Open Safe" });
      }
    } else if (menu.state === "locked") {
      rows.push({ type: "unlock", label: "Unlock Safe" });
    } else if (trigger === "key") {
      // only when asked for (Ctrl+Shift+L): say why the list is empty
      const note = {
        empty: "No logins for this site",
        "not-set-up": "Safe is not set up yet",
        unavailable: "Safe is not running",
      }[menu.state];
      if (note) {
        rows.push({ type: "note", label: note });
      }
      if (menu.state !== "unavailable") {
        rows.push({ type: "app", label: "Open Safe" });
      }
    }
    return rows;
  }

  #render() {
    const r = this.req;
    const doc = this.win.document;
    this.box.replaceChildren(
      ...(r.head ? [el(doc, "div", { class: "ewe-safe-head", "aria-hidden": "true" }, [r.head])] : []),
      ...r.filtered.map((row, i) => {
        const selected = i === r.selected;
        if (row.login) {
          const { title, username, signInWith } = row.login;
          const [name, sub] =
            row.type === "sso" ? [`Sign in with ${signInWith.name}`, username || title] : [title || username || "Login", username];
          return el(doc, "div", { class: `ewe-safe-row ${row.type}`, role: "option", "data-i": i, selected, "aria-selected": selected ? "true" : "false" }, [
            el(doc, "span", { class: "title" }, [name]),
            el(doc, "span", { class: "user" }, [sub || ""]),
          ]);
        }
        if (row.sub) {
          return el(doc, "div", { class: `ewe-safe-row ${row.type}`, role: "option", "data-i": i, selected, "aria-selected": selected ? "true" : "false" }, [
            el(doc, "span", { class: "title" }, [row.label]),
            el(doc, "span", { class: "user" }, [row.sub]),
          ]);
        }
        return el(doc, "div", { class: `ewe-safe-row ${row.type}`, role: row.type === "note" ? "note" : "option", "data-i": i, selected }, [row.label]);
      })
    );
  }

  /* ---- showing -------------------------------------------------------- */

  #show() {
    const r = this.req;
    const browser = r?.actor.browser();
    if (!browser) {
      return;
    }
    const zoom = browser.fullZoom || 1;
    const rect = r.rect ?? { x: 0, y: 0, width: 280, height: 0 };
    const x = Math.round(rect.x * zoom);
    const y = Math.round((rect.y + rect.height) * zoom) + 4;
    this.box.style.minWidth = `${Math.max(280, Math.min(420, Math.round(rect.width * zoom)))}px`;
    if (this.panel.state === "open" || this.panel.state === "showing") {
      this.panel.moveToAnchor(browser, "overlap", x, y);
    } else {
      this.shownAt = Date.now();
      this.moved = false;
      this.panel.openPopup(browser, { position: "overlap", x, y });
    }
    this.#tell(true);
  }

  #tell(visible = this.panel.state !== "closed") {
    const r = this.req;
    if (r) {
      this.#send(r.actor, { open: true, visible, selected: r.selected >= 0 });
    }
  }

  #send(actor, state) {
    try {
      actor?.sendAsyncMessage("ewe:safe-suggest", state);
    } catch {}
  }

  #hidden() {
    // rolled up by a click elsewhere, Escape in chrome, the window losing focus
    if (this.req) {
      this.close(this.req.actor);
    }
  }

  #cancelBlur() {
    if (this.blurTimer) {
      lazy.clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
  }

  /* ---- picking --------------------------------------------------------- */

  #click(event) {
    const rowEl = event.target.closest?.(".ewe-safe-row");
    const r = this.req;
    if (!rowEl || !r) {
      return;
    }
    if (Date.now() - this.shownAt < CLICK_GUARD_MS || !this.moved) {
      return; // clickjacking guard
    }
    const row = r.filtered[Number(rowEl.dataset.i)];
    if (row) {
      this.#activate(row);
    }
  }

  /** "Use a strong password": Safe makes it, every new-password field of
   * the form gets it, and the core keeps it as this page's draft. */
  async #generate(actor, origin) {
    let reply;
    try {
      reply = await lazy.EweCore.request("safe.generate", { origin });
    } catch (e) {
      reply = { ok: false, message: String(e?.message ?? e) };
    }
    this.close(actor);
    if (!reply?.ok) {
      return;
    }
    // the frame must still show the page the password was made for
    if (actor.origin() !== origin) {
      lazy.EweCore.request("safe.draft_drop", { draftId: reply.draftId }).catch(() => {});
      return;
    }
    actor.sendAsyncMessage("ewe:safe-fill", { kind: "new-password", password: reply.password });
    const browser = actor.browser();
    if (browser) {
      lazy.EweSafePrompt.for(this.win).trackDraft(browser, reply.draftId, origin);
    }
  }

  async #activate(row) {
    const r = this.req;
    if (!r) {
      return;
    }
    const { actor, origin } = r;
    if (row.type === "app") {
      this.close(actor);
      lazy.EweCore.request("safe.open_app").catch(() => {});
      return;
    }
    if (row.type === "unlock") {
      this.close(actor);
      await lazy.EweCore.request("safe.unlock").catch(() => null);
      if (actor.origin() === origin) {
        actor.sendAsyncMessage("EweSafe:Open", { op: "key" }); // the list again, unlocked
      }
      return;
    }
    if (row.type === "generate") {
      await this.#generate(actor, origin);
      return;
    }
    if (row.type === "sso") {
      this.close(actor);
      if (actor.origin() === origin && !(await lazy.EweSafeSignIn.press(actor, row.login)) && row.login.username) {
        // no such button here: the username at least (a page that asks for it first)
        actor.sendAsyncMessage("ewe:safe-fill", { kind: "login", username: row.login.username });
      }
      return;
    }
    if (row.passkey) {
      this.close(actor);
      await lazy.EweSafePasskeys.use(actor, row.passkey);
      return;
    }
    if (row.item) {
      this.close(actor);
      let reply;
      try {
        // (Safe may ask for the password here, in its own window)
        reply = await lazy.EweCore.request("safe.wallet_fill", { origin, kind: r.kind, id: row.item.id });
      } catch {
        reply = null;
      }
      if (reply?.ok && actor.origin() === origin) {
        actor.sendAsyncMessage("ewe:safe-wallet-fill", reply.fill);
      } else if (!reply?.ok) {
        lazy.EweSidebar.showToast(this.win, reply?.message || "Safe did not fill it", null, null);
      }
      return;
    }
    if (row.type !== "login") {
      return;
    }
    const field = r.kind === "otp" ? "otp" : "password";
    if (field === "password" && !row.login.hasPassword) {
      this.close(actor);
      actor.sendAsyncMessage("ewe:safe-fill", { kind: "login", username: row.login.username ?? "" });
      return;
    }
    let reply;
    try {
      reply = await lazy.EweCore.request("safe.reveal", { origin, id: row.login.id, field });
    } catch (e) {
      reply = { ok: false, message: String(e.message || e) };
    }
    // the frame must still show the origin the list was built for
    if (!reply?.ok || actor.origin() !== origin) {
      this.close(actor);
      return;
    }
    const fill =
      field === "otp"
        ? { kind: "otp", otp: reply.value }
        : { kind: "login", username: reply.username ?? "", password: reply.value };
    this.close(actor);
    actor.sendAsyncMessage("ewe:safe-fill", fill);
  }
}

/** The host as people say it (no `www.`). */
function displayHost(origin) {
  try {
    return new URL(origin).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export const EweSafeList = {
  for(win) {
    let list = lists.get(win);
    if (!list) {
      list = new SafeList(win);
      lists.set(win, list);
    }
    return list;
  },
};
