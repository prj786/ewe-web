/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * "Sign in with Google", from the site's button to the provider and back
 * (RFC-013 §6.7). Two jobs:
 *
 * - The person picked such a login in Safe's list: press the site's own
 *   button, and in the provider's account chooser pick the account they
 *   picked here. Nothing else is ever pressed: a consent page ("Google will
 *   share …"), a password and a second factor stay theirs.
 * - The person pressed the button themselves and came back signed in: offer
 *   to remember it (EweSafePrompt), once the button is gone from the page.
 *
 * A sign-in is followed by tab: the site's own, and a popup only through its
 * opener. A provider's page in any other tab is somebody else's sign-in and
 * is left alone. Origins come from the browser, never from a page.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  EweCore: "resource://ewe/EweCore.sys.mjs",
  EweSafe: "resource://ewe/actors/EweSafeParent.sys.mjs",
  EweSafePrompt: "resource://ewe/EweSafePrompt.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const LIFE_MS = 5 * 60_000;
const SETTLE_MS = 1500;
const SETTLE_TRIES = 8;

/** The providers whose pages we recognise. `account`: the attribute that
 * names an account in its chooser; `frame`: its button in a frame. */
const PROVIDERS = {
  google: {
    origins: ["https://accounts.google.com"],
    account: "data-identifier",
    frame: { origin: "https://accounts.google.com", path: "/gsi/button" },
  },
  microsoft: { origins: ["https://login.microsoftonline.com", "https://login.live.com"], account: "data-test-id" },
  apple: { origins: ["https://appleid.apple.com"] },
  github: { origins: ["https://github.com"] },
  gitlab: { origins: ["https://gitlab.com"] },
  facebook: { origins: ["https://www.facebook.com", "https://m.facebook.com"] },
  x: { origins: ["https://x.com", "https://twitter.com", "https://api.x.com", "https://api.twitter.com"] },
  linkedin: { origins: ["https://www.linkedin.com"] },
  discord: { origins: ["https://discord.com"] },
  slack: { origins: ["https://slack.com"] },
};

// the site's tab (browserId) -> { home, opener, origin, provider, asked, username, account, away, there, picked, settling, at }
const pending = new Map();

function originOf(browser) {
  try {
    const p = browser.contentPrincipal;
    return p.schemeIs("https") || p.schemeIs("http") ? p.originNoSuffix : null;
  } catch {
    return null;
  }
}

const baseDomain = origin => lazy.EweSafe.baseDomain(origin);

function openerId(bc) {
  return bc?.opener?.top?.browserId ?? bc?.crossGroupOpener?.top?.browserId ?? null;
}

function browserOf(id) {
  return BrowsingContext.getCurrentTopByBrowserId(id)?.embedderElement ?? null;
}

/** The sign-in this tab belongs to: its own, or that of the tab that opened it. */
function pendingFor(bc) {
  const p = pending.get(bc?.browserId) ?? pending.get(openerId(bc));
  if (p && Date.now() - p.at > LIFE_MS) {
    pending.delete(p.home);
    return null;
  }
  return p ?? null;
}

function send(browser, name, data = {}) {
  try {
    return browser.browsingContext.currentWindowGlobal.getActor("EweSafe").sendQuery(name, data).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function begin(actor, provider, more = {}) {
  const top = actor.browsingContext?.top;
  const browser = top?.embedderElement;
  const origin = browser && originOf(browser);
  if (!origin || !Object.hasOwn(PROVIDERS, provider) || PROVIDERS[provider].origins.includes(origin)) {
    return null;
  }
  const p = {
    home: top.browserId,
    opener: openerId(top),
    origin,
    provider,
    asked: false,
    username: "",
    account: "",
    away: false,
    there: null,
    picked: false,
    settling: false,
    at: Date.now(),
    ...more,
  };
  pending.set(p.home, p);
  return p;
}

/** Back from the provider: signed in once the button is gone from the page. */
async function settle(p) {
  if (p.settling) {
    return;
  }
  p.settling = true;
  let gone = 0;
  for (let i = 0; i < SETTLE_TRIES && pending.get(p.home) === p; i++) {
    await new Promise(r => lazy.setTimeout(r, SETTLE_MS));
    const browser = browserOf(p.home);
    const origin = browser && originOf(browser);
    if (!origin || baseDomain(origin) !== baseDomain(p.origin)) {
      break; // closed, or on its way elsewhere (another trip settles again)
    }
    const has = await send(browser, "EweSafe:Has", { provider: p.provider });
    gone = has === false ? gone + 1 : 0;
    if (gone === 2) {
      pending.delete(p.home);
      await remember(browser, p);
      return;
    }
  }
  p.settling = false;
}

async function remember(browser, p) {
  const host = new URL(p.origin).hostname.replace(/^www\./, "");
  if (lazy.EweSafePrompt.neverHosts().includes(host)) {
    return;
  }
  const prompt = await lazy.EweCore.request("safe.capture_sign_in", {
    origin: p.origin,
    provider: p.provider,
    username: p.account || p.username,
  }).catch(() => null);
  lazy.EweSafe.lastPrompt = prompt;
  const win = browser.ownerDocument?.defaultView;
  if (prompt?.promptId && win) {
    lazy.EweSafePrompt.for(win).show(browser, prompt, p.origin);
  }
}

function onLocation(browser, uri, sameDocument) {
  const origin = originOf(browser);
  if (!origin) {
    return;
  }
  const bc = browser.browsingContext;
  const p = pendingFor(bc);
  if (p) {
    const provider = PROVIDERS[p.provider];
    if (provider.origins.includes(origin)) {
      p.away = true;
      p.there = bc.browserId;
      if (p.asked && p.username && !p.picked && provider.account && !sameDocument) {
        send(browser, "EweSafe:Choose", { attr: provider.account, value: p.username }).then(done => {
          p.picked ||= done === true;
        });
      }
      return;
    }
    if (p.away && bc.browserId === p.home && baseDomain(origin) === baseDomain(p.origin)) {
      if (/[?&#](error|denied|oauth_problem)=/.test(uri?.spec ?? "")) {
        pending.delete(p.home); // they said no
      } else {
        settle(p);
      }
    }
  }
  if (lazy.EweSafe.known(origin)) {
    // a site Safe has a login for: look for its sign-in, which may be a
    // button alone, a field that comes late, or a one-time code
    send(browser, "EweSafe:Scan");
  }
}

const observer = {
  observe(bc, _topic, how) {
    if (how === "replace" || bc.parent) {
      return; // the same tab in another process, or a frame
    }
    for (const p of [...pending.values()]) {
      if (bc.browserId === p.home) {
        // the site's own sign-in popup closed: on with the tab behind it
        pending.delete(p.home);
        if (p.opener && p.away) {
          p.home = p.opener;
          pending.set(p.home, p);
          settle(p);
        }
      } else if (bc.browserId === p.there) {
        settle(p);
      }
    }
  },
};
let watching = false;

export const EweSafeSignIn = {
  PROVIDERS,

  /** Every browser window, at its start. */
  decorate(win) {
    if (!watching) {
      watching = true;
      Services.obs.addObserver(observer, "browsing-context-discarded");
    }
    win.gBrowser.addTabsProgressListener({
      onLocationChange: (browser, webProgress, _request, uri, flags) => {
        if (webProgress?.isTopLevel) {
          onLocation(browser, uri, !!(flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT));
        }
      },
    });
  },

  /** The person pressed a page's sign-in button (the page script saw it). */
  began(actor, provider) {
    const now = pending.get(actor.browsingContext?.top?.browserId);
    if (now?.asked && now.provider === provider && Date.now() - now.at < 3000) {
      return; // that was us
    }
    begin(actor, provider);
  },

  /** An account named on the provider's page: chosen, or typed. */
  account(actor, origin, account) {
    const p = pendingFor(actor.browsingContext?.top);
    if (p && PROVIDERS[p.provider].origins.includes(origin)) {
      p.account = String(account ?? "").trim().slice(0, 320);
    }
  },

  /** Safe's list: sign in to this page with `login`. False when the page has
   * no button for it. */
  async press(actor, login) {
    const provider = login.signInWith?.provider;
    const p = begin(actor, provider, { asked: true, username: String(login.username ?? "") });
    if (!p) {
      return false;
    }
    const reply = await actor.sendQuery("EweSafe:Press", { provider }).catch(() => null);
    let done = reply?.ok === true && !reply.frame;
    const frame = PROVIDERS[provider].frame;
    if (reply?.frame && frame) {
      for (const bc of actor.browsingContext.getAllBrowsingContextsInSubtree()) {
        const wg = bc.currentWindowGlobal;
        if (wg?.documentPrincipal.originNoSuffix === frame.origin && wg.documentURI.filePath.startsWith(frame.path)) {
          done = (await wg.getActor("EweSafe").sendQuery("EweSafe:PressFirst").catch(() => false)) === true;
          break;
        }
      }
    }
    if (!done) {
      pending.delete(p.home);
    }
    return done;
  },

  /** tests */
  pendingFor: browser => pendingFor(browser.browsingContext),
};
