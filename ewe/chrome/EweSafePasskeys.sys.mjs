/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Passkeys kept in Safe. A page asks for one with `navigator.credentials`;
 * EweSafeChild stands in front of Firefox's own and asks here first:
 *
 *   - making one: "Save a passkey in Safe?", or another device
 *   - signing in: the passkeys Safe has for the site, or another device
 *   - signing in from the username field (`mediation: "conditional"`): they
 *     are rows of Safe's list (EweSafeList) and nothing else is shown
 *
 * "Another device" and everything Safe has no part in (a security key, a
 * site Safe has nothing for, a request it can't answer) go to Firefox's own
 * WebAuthn, unchanged. Only pages that are not inside another site's page
 * are answered, only for a domain that is theirs, and only after a click in
 * the browser's own panel. ewe-web-core writes the client data for the
 * origin given here; Safe signs.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  EweCore: "resource://ewe/EweCore.sys.mjs",
  EweSafeList: "resource://ewe/EweSafeList.sys.mjs",
  EweSidebar: "resource://ewe/EweSidebar.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const XHTML = "http://www.w3.org/1999/xhtml";
const CLICK_GUARD_MS = 500;
const TIMEOUT_MS = { least: 30_000, usual: 300_000, most: 600_000 };
const NATIVE = { native: true };
// the person chose another device in ewe's panel: that click counts as one
// on the page, which Firefox's own WebAuthn wants to see
const ELSEWHERE = { native: true, activate: true };
const no = message => ({ ok: false, name: "NotAllowedError", message });
const NOT_NOW = no("The operation either timed out or was not allowed.");

const waiting = new Map(); // actor -> { id, origin, rpId, options, answer }: a username field's request
const dialogs = new WeakMap(); // window -> PasskeyDialog
const ask = (op, args) => lazy.EweCore.request(op, args).catch(() => null);

/** The RP ID a page may use, or null: its own host or a parent domain that
 * somebody can own (not "co.uk"), on a secure page. */
function rpIdFor(origin, wanted) {
  const { protocol, hostname: host } = new URL(origin);
  if (protocol !== "https:" && host !== "localhost") {
    return null;
  }
  const rp = wanted ?? host;
  if (typeof rp !== "string" || rp.length > 253 || !/^[a-z0-9.-]+$/.test(rp) || (rp !== host && !host.endsWith(`.${rp}`))) {
    return null;
  }
  if (rp === "localhost") {
    return rp;
  }
  try {
    Services.eTLD.getBaseDomainFromHost(rp); // throws for an address and for a public suffix
    return rp;
  } catch {
    return null;
  }
}

/** Is every page around this frame of the same origin? */
function ownPage(actor) {
  const principal = actor.manager.documentPrincipal;
  for (let bc = actor.browsingContext.parent; bc; bc = bc.parent) {
    if (!bc.currentWindowGlobal?.documentPrincipal.equals(principal)) {
      return false;
    }
  }
  return true;
}

const siteOf = origin => new URL(origin).hostname.replace(/^www\./, "");

function el(doc, tag, attrs = {}, kids = []) {
  const e = doc.createElementNS(XHTML, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined && v !== false) {
      e.setAttribute(k, v === true ? "" : v);
    }
  }
  e.append(...kids);
  return e;
}

/** One question at a time per window, over the page that asks: it is there
 * only while that page's tab is in view. */
class PasskeyDialog {
  constructor(win) {
    this.win = win;
    this.cur = null; // { actor, id, ask, done, shownAt, moved, timer }
    const doc = win.document;
    const panel = doc.createXULElement("panel");
    panel.id = "ewe-safe-passkey";
    panel.setAttribute("noautofocus", "true");
    panel.setAttribute("noautohide", "true");
    panel.setAttribute("level", "parent");
    this.box = el(doc, "div", { class: "ewe-safe-prompt", role: "dialog" });
    panel.append(this.box);
    panel.addEventListener("mousemove", () => this.cur && (this.cur.moved = true));
    this.box.addEventListener("click", e => this.#click(e));
    doc.getElementById("mainPopupSet").append(panel);
    this.panel = panel;
    win.gBrowser.tabContainer.addEventListener("TabSelect", () => this.#follow());
  }

  /** Ask; the answer is a button's or a row's action, null when it is
   * closed, replaced, aborted or out of time. */
  ask(actor, id, question, timeout) {
    if (this.win.gBrowser.selectedBrowser !== actor.browser()) {
      return Promise.resolve(null); // a tab out of view can't ask, nor take the place of one that does
    }
    this.close();
    return new Promise(resolve => {
      const done = answer => {
        lazy.clearTimeout(cur.timer);
        if (this.cur === cur) {
          this.cur = null;
          this.panel.hidePopup();
        }
        resolve(answer);
      };
      const cur = { actor, id, done, shownAt: 0, moved: false, timer: lazy.setTimeout(() => done(null), timeout) };
      this.cur = cur;
      this.#render(question);
      this.#follow();
    });
  }

  close(actor = null, id = null) {
    const c = this.cur;
    if (c && (!actor || c.actor === actor) && (!id || c.id === id)) {
      c.done(null);
    }
  }

  #follow() {
    const c = this.cur;
    const browser = c?.actor.browser();
    if (!browser || this.win.gBrowser.selectedBrowser !== browser) {
      this.panel.hidePopup();
      return;
    }
    if (this.panel.state === "closed") {
      c.shownAt = Date.now();
      c.moved = false;
      const width = 360;
      this.panel.openPopup(browser, { position: "overlap", x: Math.max(0, browser.clientWidth - width - 12), y: 12 });
    }
  }

  #render({ title, who, rows = [], buttons }) {
    const doc = this.win.document;
    this.box.replaceChildren(
      el(doc, "div", { class: "title" }, [title]),
      ...(who ? [el(doc, "div", { class: "who" }, [who])] : []),
      ...(rows.length
        ? [el(doc, "div", { class: "rows" }, rows.map(r =>
            el(doc, "div", { class: "ewe-safe-row", role: "button", "data-action": r.action }, [
              el(doc, "span", { class: "title" }, [r.title]),
              el(doc, "span", { class: "user" }, [r.sub]),
            ])))]
        : []),
      el(doc, "div", { class: "buttons" }, buttons.map(([action, label, primary]) =>
        el(doc, "button", { class: primary ? "primary" : "", "data-action": action }, [label])))
    );
  }

  #click(event) {
    const target = event.target.closest?.("[data-action]");
    const c = this.cur;
    if (!target || !c || Date.now() - c.shownAt < CLICK_GUARD_MS || !c.moved) {
      return; // nothing asked, or the clickjacking guard
    }
    c.done(target.dataset.action);
  }
}

function dialogFor(actor) {
  const win = actor.browser()?.ownerDocument?.defaultView;
  if (!win) {
    return null;
  }
  if (!dialogs.has(win)) {
    dialogs.set(win, new PasskeyDialog(win));
  }
  return dialogs.get(win);
}

const timeoutOf = options =>
  Math.min(TIMEOUT_MS.most, Math.max(TIMEOUT_MS.least, Number(options?.timeout) || TIMEOUT_MS.usual));

async function create(actor, origin, req) {
  const { id, options } = req;
  const rpId = rpIdFor(origin, options?.rp?.id);
  const dialog = dialogFor(actor);
  if (!rpId || !dialog || !ownPage(actor) || options.authenticatorSelection?.authenticatorAttachment === "cross-platform") {
    return NATIVE;
  }
  const state = (await ask("safe.state"))?.state;
  if (state !== "ready" && state !== "locked") {
    return NATIVE;
  }
  const locked = state === "locked";
  const who = [String(options.user?.name ?? "").slice(0, 64), siteOf(origin)].filter(Boolean).join(" · ");
  const answer = await dialog.ask(actor, id, {
    title: "Save a passkey in Safe?",
    who,
    buttons: [["save", locked ? "Unlock and save" : "Save", true], ["elsewhere", "Another device"], ["cancel", "Cancel"]],
  }, timeoutOf(options));
  if (answer === "elsewhere") {
    return ELSEWHERE;
  }
  if (answer !== "save" || (locked && !(await ask("safe.unlock"))?.ok) || actor.origin() !== origin) {
    return NOT_NOW;
  }
  const reply = await ask("safe.passkey_create", { origin, rpId, options });
  if (reply?.ok) {
    lazy.EweSidebar.showToast(dialog.win, "Passkey saved in Safe", null, null);
  }
  return reply ?? NOT_NOW;
}

async function get(actor, origin, req) {
  const { id, options, mediation } = req;
  const rpId = rpIdFor(origin, options?.rpId);
  const dialog = dialogFor(actor);
  if (!rpId || !dialog || !ownPage(actor) || mediation === "silent") {
    return NATIVE;
  }
  const state = (await ask("safe.state"))?.state;
  if (state !== "ready" && state !== "locked") {
    return NATIVE;
  }
  if (mediation === "conditional") {
    // until the person picks one in the list, the page aborts it, or leaves
    waiting.get(actor)?.answer(NOT_NOW);
    return new Promise(answer => {
      waiting.set(actor, { id, origin, rpId, options, answer });
      lazy.EweSafeList.for(dialog.win).refresh(actor);
    });
  }
  const { EweSafe } = ChromeUtils.importESModule("resource://ewe/actors/EweSafeParent.sys.mjs");
  if (state === "locked") {
    if (!EweSafe.known(origin)) {
      return NATIVE; // nothing of this site in Safe, as far as it told
    }
    const answer = await dialog.ask(actor, id, {
      title: `Sign in to ${siteOf(origin)} with a passkey`,
      who: "Safe is locked",
      buttons: [["unlock", "Unlock Safe", true], ["elsewhere", "Another device"], ["cancel", "Cancel"]],
    }, timeoutOf(options));
    if (answer !== "unlock") {
      return answer === "elsewhere" ? ELSEWHERE : NOT_NOW;
    }
    if (!(await ask("safe.unlock"))?.ok) {
      return NOT_NOW;
    }
  }
  const found = (await ask("safe.passkeys", { rpId, options }))?.passkeys ?? [];
  if (!found.length) {
    return state === "locked" ? ELSEWHERE : NATIVE;
  }
  const one = found.length === 1;
  const answer = await dialog.ask(actor, id, {
    title: `Sign in to ${siteOf(origin)} with a passkey`,
    who: one ? [found[0].username, "in Safe"].filter(Boolean).join(" · ") : "Pick the account",
    rows: one ? [] : found.map(p => ({ action: `use:${p.credentialId}`, title: p.title || siteOf(origin), sub: p.username })),
    buttons: [...(one ? [[`use:${found[0].credentialId}`, "Sign in", true]] : []), ["elsewhere", "Another device"], ["cancel", "Cancel"]],
  }, timeoutOf(options));
  if (answer === "elsewhere") {
    return ELSEWHERE;
  }
  if (!answer?.startsWith("use:") || actor.origin() !== origin) {
    return NOT_NOW;
  }
  return (await ask("safe.passkey_get", { origin, rpId, options, credentialId: answer.slice(4) })) ?? NOT_NOW;
}

export const EweSafePasskeys = {
  /** A page's request, from its actor. `origin` is the frame's own. */
  async handle(actor, origin, req) {
    switch (req?.op) {
      case "available": {
        const state = ownPage(actor) ? (await ask("safe.state"))?.state : null;
        return state === "ready" || state === "locked";
      }
      case "create":
        return create(actor, origin, { id: String(req.id), options: req.options ?? {} });
      case "get":
        return get(actor, origin, { id: String(req.id), options: req.options ?? {}, mediation: req.mediation });
      case "abort": {
        const w = waiting.get(actor);
        if (w && w.id === String(req.id)) {
          waiting.delete(actor);
          w.answer(NOT_NOW);
        }
        dialogFor(actor)?.close(actor, String(req.id));
        return null;
      }
      default:
        return NATIVE;
    }
  },

  /** The rows a username field's list adds: the page waits for one. */
  async offered(actor, origin) {
    const w = waiting.get(actor);
    if (!w || w.origin !== origin) {
      return [];
    }
    return (await ask("safe.passkeys", { rpId: w.rpId, options: w.options }))?.passkeys ?? [];
  },

  /** One of them was picked. */
  async use(actor, credentialId) {
    const w = waiting.get(actor);
    if (!w || actor.origin() !== w.origin) {
      return;
    }
    waiting.delete(actor);
    w.answer((await ask("safe.passkey_get", { origin: w.origin, rpId: w.rpId, options: w.options, credentialId })) ?? NOT_NOW);
  },

  /** The page is gone. */
  forget(actor) {
    waiting.get(actor)?.answer(NOT_NOW);
    waiting.delete(actor);
    const win = actor.browser()?.ownerDocument?.defaultView;
    dialogs.get(win)?.close(actor);
  },
};
