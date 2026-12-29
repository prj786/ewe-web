/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * ewe Web's home page (about:home, about:newtab; EweHome.sys.mjs). It runs
 * in the parent process with chrome privileges, like Settings, so it asks
 * Firefox directly: the most visited sites and the last pages from Places
 * (with the same blocked list as Firefox's own new tab), suggestions from
 * the default search engine (Firefox's own controller, so Settings → Search
 * decides whether there are any).
 *
 * The field answers as the command bar does (Ctrl T): the first row is what
 * Enter does, then open tabs, pages you know, and the engine's suggestions.
 *
 * Everything it shows comes from pages you visited: titles and addresses
 * are only ever text (textContent, attributes), never markup.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  NewTabUtils: "resource://gre/modules/NewTabUtils.sys.mjs",
  BrowserUtils: "resource://gre/modules/BrowserUtils.sys.mjs",
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  SearchSuggestionController: "moz-src:///toolkit/components/search/SearchSuggestionController.sys.mjs",
  EwePeek: "resource://ewe/EwePeek.sys.mjs",
});

const SVG = "http://www.w3.org/2000/svg";
const SITES = 8;
const CARDS = 4;
const ROWS = 7; // the list under the field, all kinds together
const MAX = { tabs: 2, pages: 4, suggestions: 4 };
// Settings → Home: "Web Search", "Shortcuts" and "Recent activity"
// (activity stream's own prefs)
const PREF_SEARCH = "browser.newtabpage.activity-stream.showSearch";
const PREF_SITES = "browser.newtabpage.activity-stream.feeds.topsites";
const PREF_RECENT = "browser.newtabpage.activity-stream.feeds.section.highlights";
const PREF_SUGGEST = "browser.search.suggest.enabled";

const $ = id => document.getElementById(id);
// Firefox 161 has no Services.search: the service is a module of its own
const engine = () => (isPrivate() ? lazy.SearchService.getDefaultPrivate() : lazy.SearchService.getDefault());
const chromeWin = () => window.browsingContext.topChromeWindow;
const isPrivate = () => lazy.PrivateBrowsingUtils.isContentWindowPrivate(window);
const ownTab = () => chromeWin().gBrowser.getTabForBrowser(window.browsingContext.embedderElement);

function make(tag, cls, ...kids) {
  const e = document.createElement(tag);
  if (cls) {
    e.className = cls;
  }
  e.append(...kids);
  return e;
}

function glyph(d) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "glyph");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}
const SEARCH_GLYPH = "M3 11a8 8 0 1 0 16 0 8 8 0 1 0-16 0 M21 21l-4.34-4.34";
const GLOBE_GLYPH = "M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0 M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20 M2 12h20";

function siteIcon(url, cls) {
  const img = document.createElement("img");
  img.alt = "";
  if (cls) {
    img.className = cls;
  }
  img.src = `page-icon:${url}`;
  return img;
}

/* ------------------------------------------------------------ hello */

/** "Good evening", and the day in the language of the system. */
function hello() {
  const now = new Date();
  const h = now.getHours();
  $("greeting").textContent =
    h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  $("today").textContent = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" }).format(now);
}

/* ------------------------------------------------------------ opening */

/** Where a click opens it: this tab, or a new one (middle click, Ctrl). */
function where(event) {
  return event ? lazy.BrowserUtils.whereToOpenLink(event, false, true) : "current";
}

function openURL(url, event) {
  const w = chromeWin();
  // Alt-click: a peek over this page, as on any link (EwePeek)
  if (event?.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
    const tab = w.gBrowser.getTabForBrowser(window.browsingContext.embedderElement);
    if (tab) {
      lazy.EwePeek.open(w, tab, url);
      return;
    }
  }
  w.openTrustedLinkIn(url, where(event));
}

/** The address in what was typed, or null when it is words to search for. */
function addressOf(text) {
  try {
    const info = Services.uriFixup.getFixupURIInfo(
      text,
      // with the look-up flag Firefox says which words it would search for
      // (one word that is no host you know is a search, as in the command bar)
      Ci.nsIURIFixup.FIXUP_FLAG_FIX_SCHEME_TYPOS | Ci.nsIURIFixup.FIXUP_FLAG_ALLOW_KEYWORD_LOOKUP
    );
    if (info.preferredURI && !info.keywordAsSent) {
      return info.preferredURI.spec;
    }
  } catch {}
  return null;
}

async function search(text, event) {
  openURL((await engine()).getSubmission(text).uri.spec, event);
}

/* ------------------------------------------------------------ the field */

let controller = null;
let rows = []; // what the list shows: { kind, name, caption, url | text | tab }
let picked = 0; // the row Enter takes: the first until the arrows move
let typed = ""; // what the person typed, while the arrows move
let run = 0; // the newest question asked: a slower, older answer is dropped

function closeList() {
  run++;
  rows = [];
  picked = 0;
  controller?.stop();
  $("panel").hidden = true;
  $("search").classList.remove("open");
  $("suggest").replaceChildren();
  $("q").setAttribute("aria-expanded", "false");
  $("q").removeAttribute("aria-activedescendant");
}

/** Do what a row says. */
function take(row, event) {
  closeList();
  if (row.kind === "tab") {
    const { gBrowser } = chromeWin();
    const own = ownTab();
    gBrowser.selectedTab = row.tab;
    // as from the command bar: the empty tab it was picked in goes away
    if (own && own !== row.tab && !own.pinned) {
      gBrowser.removeTab(own);
    }
  } else if (row.url) {
    openURL(row.url, event);
  } else {
    search(row.text, event);
  }
}

function pick(i, fill = true) {
  picked = i;
  const items = $("suggest").children;
  for (let n = 0; n < items.length; n++) {
    items[n].setAttribute("aria-selected", String(n === i));
  }
  if (items[i]) {
    $("q").setAttribute("aria-activedescendant", items[i].id);
  }
  if (fill) {
    const row = rows[i];
    $("q").value = i === 0 || !row ? typed : (row.text ?? row.url ?? typed);
  }
}

function rowOf(row, i) {
  const li = make("li");
  li.id = `s${i}`;
  li.dataset.kind = row.kind;
  li.setAttribute("role", "option");
  const icon = make("span", "icon", row.icon ? siteIcon(row.icon) : glyph(row.url ? GLOBE_GLYPH : SEARCH_GLYPH));
  const name = make("span", "name", row.name);
  const caption = make("span", "caption", row.caption);
  li.append(icon, make("span", "text", name, caption), make("kbd", "", "Enter"));
  li.addEventListener("mousedown", e => e.preventDefault()); // the field keeps focus
  li.addEventListener("mousemove", () => picked !== i && pick(i, false)); // pointing at a row picks it
  li.addEventListener("click", e => take(row, e));
  li.addEventListener("auxclick", e => e.button === 1 && take(row, e));
  return li;
}

function show(next) {
  rows = next.slice(0, ROWS);
  $("suggest").replaceChildren(...rows.map(rowOf));
  $("panel").hidden = false;
  $("search").classList.add("open");
  $("q").setAttribute("aria-expanded", "true");
  pick(0, false);
}

const bare = url => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

/** The open tabs of this window that fit. */
function tabsFor(words) {
  const own = ownTab();
  const out = [];
  for (const tab of chromeWin().gBrowser.visibleTabs) {
    const url = tab.linkedBrowser?.currentURI?.spec ?? "";
    const text = `${tab.label} ${url}`.toLowerCase();
    if (tab !== own && /^https?:/.test(url) && words.every(w => text.includes(w))) {
      out.push({ kind: "tab", tab, name: tab.label, caption: `Switch to tab · ${bare(url)}`, icon: url, at: url });
    }
  }
  return out.slice(0, MAX.tabs);
}

/** The pages you know (history and bookmarks) that fit, best first. */
async function pagesFor(words) {
  const params = {};
  const where = words.map((w, i) => {
    params[`w${i}`] = `%${w.replace(/[/%_]/g, c => "/" + c)}%`;
    return `(title LIKE :w${i} ESCAPE '/' OR url LIKE :w${i} ESCAPE '/')`;
  });
  const db = await lazy.PlacesUtils.promiseDBConnection();
  const found = await db.executeCached(
    `SELECT url, title FROM moz_places
     WHERE hidden = 0 AND frecency <> 0 AND title <> '' AND substr(url, 1, 4) = 'http' AND ${where.join(" AND ")}
     ORDER BY frecency DESC LIMIT 12`,
    params
  );
  return found.map(r => {
    const url = r.getResultByName("url");
    return { kind: "page", url, name: r.getResultByName("title"), caption: bare(url), icon: url, at: url };
  });
}

/** The site that starts with what was typed ("git" → github.com). */
async function siteFor(text) {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}.-]*$/u.test(text)) {
    return null;
  }
  const start = text.toLowerCase().replace(/_/g, "/_") + "%";
  const db = await lazy.PlacesUtils.promiseDBConnection();
  const [r] = await db.executeCached(
    `SELECT prefix, host FROM moz_origins
     WHERE prefix IN ('http://', 'https://') AND frecency > 0
       AND (host LIKE :start ESCAPE '/' OR host LIKE :www ESCAPE '/')
     ORDER BY frecency DESC LIMIT 1`,
    { start, www: `www.${start}` }
  );
  return r ? { url: `${r.getResultByName("prefix")}${r.getResultByName("host")}/`, host: r.getResultByName("host") } : null;
}

async function suggestionsFor(text) {
  if (!Services.prefs.getBoolPref(PREF_SUGGEST, true)) {
    return [];
  }
  controller ??= new lazy.SearchSuggestionController();
  try {
    const priv = isPrivate();
    const e = await engine();
    const result = await controller.fetch({
      searchString: text,
      inPrivateBrowsing: priv,
      engine: e,
      maxLocalResults: priv ? 0 : 2,
      maxRemoteResults: MAX.suggestions + 1,
    });
    return [...(result?.local ?? []), ...(result?.remote ?? [])]
      .map(r => r.value ?? String(r))
      .filter((v, i, all) => v && v.toLowerCase() !== text.toLowerCase() && all.indexOf(v) === i)
      .slice(0, MAX.suggestions)
      .map(v => ({ kind: "search", text: v, name: v, caption: `Search with ${e.name}` }));
  } catch {
    return []; // stopped by a newer question, or no network
  }
}

/** Something was typed: ask everybody, show what there is as it comes. */
async function ask(completes) {
  typed = $("q").value;
  const text = typed.trim();
  if (!text) {
    closeList();
    return;
  }
  const mine = ++run;
  const words = text.toLowerCase().split(/\s+/);
  const url = addressOf(text);
  const e = await engine();
  const [site, pages] = await Promise.all([
    url && /[/:]/.test(text) ? null : siteFor(text).catch(() => null),
    pagesFor(words).catch(() => []),
  ]);
  if (mine !== run) {
    return;
  }
  // the first row is what Enter does: the site it completes, the address, or a search
  let first;
  if (site && completes) {
    first = { kind: "go", url: site.url, name: bare(site.url), caption: "Open the site", icon: site.url };
    const host = site.host.toLowerCase().startsWith(text.toLowerCase()) ? site.host : site.host.replace(/^www\./, "");
    if (typed === text && host.length > text.length) {
      $("q").value = typed + host.slice(text.length);
      $("q").setSelectionRange(typed.length, $("q").value.length);
    }
  } else if (url) {
    first = { kind: "go", url, name: bare(url), caption: "Open the address" };
  } else {
    first = { kind: "search", text, name: text, caption: `Search with ${e.name}` };
  }
  const tabs = tabsFor(words);
  const seen = new Set([first.url, ...tabs.map(t => t.at)]);
  const known = pages.filter(p => !seen.has(p.at) && seen.add(p.at)).slice(0, MAX.pages);
  const base = [first, ...tabs, ...known];
  if (first.kind === "go") {
    base.splice(1, 0, { kind: "search", text, name: text, caption: `Search with ${e.name}` });
  }
  show(base);
  const more = await suggestionsFor(text);
  // the arrows are already in the list: leave it as it is under them
  if (mine === run && more.length && picked === 0 && !$("panel").hidden) {
    const room = Math.min(more.length, Math.max(2, ROWS - base.length));
    show([...base.slice(0, ROWS - room), ...more.slice(0, room)]);
  }
}

function wireSearch() {
  const q = $("q");
  q.addEventListener("input", e => ask(!e.inputType || e.inputType.startsWith("insert")));
  q.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!rows.length) {
        if (q.value.trim()) {
          e.preventDefault();
          ask(false);
        }
        return;
      }
      e.preventDefault();
      const n = rows.length;
      pick((picked + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const text = q.value.trim();
      // the list may still be the one for the letter before: then what is in
      // the field decides
      if (rows.length && (picked > 0 || typed.trim() === text || rows[0].url)) {
        take(rows[picked], e);
      } else if (text) {
        const url = addressOf(text);
        closeList();
        url ? openURL(url, e) : search(text, e);
      }
    } else if (e.key === "Escape" && (rows.length || q.value)) {
      e.preventDefault();
      const back = rows.length && picked > 0;
      closeList();
      q.value = back ? typed : "";
    }
  });
  q.addEventListener("blur", () => closeList());
  q.addEventListener("focus", () => q.value.trim() && ask(false));
  $("search").addEventListener("submit", e => e.preventDefault());
}

/** "Search with DuckDuckGo or enter address": the engine the field uses. */
async function placeholder() {
  try {
    $("q").placeholder = `Search with ${(await engine()).name} or enter address`;
  } catch {}
}

/* ------------------------------------------------------------ sites */

/** "github.com" → "github", "mail.google.com" → "mail.google". */
function label(url) {
  try {
    const uri = Services.io.newURI(url);
    let host = uri.host.replace(/^www\./, "");
    try {
      const suffix = Services.eTLD.getPublicSuffix(uri);
      if (suffix && host.length > suffix.length + 1 && host.endsWith("." + suffix)) {
        host = host.slice(0, -suffix.length - 1);
      }
    } catch {}
    return host || url;
  } catch {
    return url;
  }
}

/** A link that opens as links do here (Ctrl, middle click, Alt), and its
 * "remove": off this page for good (Firefox's own blocked list). */
function linked(li, link, name, ...kids) {
  const a = make("a", "", ...kids);
  a.href = link.url;
  a.title = link.title ? `${link.title}\n${link.url}` : link.url;
  a.addEventListener("click", e => {
    e.preventDefault();
    openURL(link.url, e);
  });
  a.addEventListener("auxclick", e => {
    if (e.button === 1) {
      e.preventDefault();
      openURL(link.url, e);
    }
  });
  const x = glyph("M18 6 6 18 M6 6l12 12");
  x.removeAttribute("class");
  const remove = make("button", "remove", x);
  remove.title = "Remove from this page";
  remove.setAttribute("aria-label", `Remove ${name} from this page`);
  remove.addEventListener("click", e => {
    e.preventDefault();
    lazy.NewTabUtils.activityStreamLinks.blockURL({ url: link.url });
    render();
  });
  li.append(a, remove);
  return li;
}

function tile(link) {
  const name = label(link.url);
  return linked(make("li", "tile"), link, name, make("span", "icon", siteIcon(link.url)), make("span", "name", name));
}

/** "just now", "12 min ago", "3 h ago", "yesterday", "4 days ago". */
function ago(ms) {
  const min = Math.floor((Date.now() - ms) / 60e3);
  if (min < 1) {
    return "just now";
  }
  if (min < 60) {
    return `${min} min ago`;
  }
  if (min < 24 * 60) {
    return `${Math.floor(min / 60)} h ago`;
  }
  const days = Math.floor(min / (24 * 60));
  return days === 1 ? "yesterday" : `${days} days ago`;
}

function card(link) {
  const host = bare(Services.io.newURI(link.url).prePath);
  const when = make("span", "when", ago(link.at));
  return linked(make("li", "card"), link, link.title,
    make("span", "band", siteIcon(link.url, "light"), make("span", "icon", siteIcon(link.url))),
    make("span", "text", make("span", "title", link.title),
      make("span", "meta", make("span", "host", host), when)));
}

async function topSites() {
  try {
    const links = await lazy.NewTabUtils.activityStreamLinks.getTopSites({
      numItems: SITES,
      onePerDomain: true,
      includeFavicon: false,
      // two visits in the last fortnight are enough to be "a site you visit";
      // Firefox's own page waits for seven in a month
      topsiteFrecency: lazy.PlacesUtils.history.pageFrecencyThreshold(14, 2, false),
    });
    return links.filter(l => /^https?:/.test(l.url)).slice(0, SITES);
  } catch (e) {
    console.error("ewe: the most visited sites", e);
    return [];
  }
}

/** The last pages, one per site: pages with a name that you opened (not a
 * frame, a download or a stop on the way), no search results. */
async function lastPages() {
  try {
    const { TRANSITIONS: T } = lazy.PlacesUtils.history;
    const db = await lazy.PlacesUtils.promiseDBConnection();
    const found = await db.executeCached(
      `SELECT p.url, p.title, MAX(v.visit_date) AS at
       FROM moz_historyvisits v JOIN moz_places p ON p.id = v.place_id
       WHERE p.hidden = 0 AND p.title <> '' AND substr(p.url, 1, 4) = 'http'
         AND v.visit_type IN (${[T.LINK, T.TYPED, T.BOOKMARK, T.REDIRECT_PERMANENT, T.REDIRECT_TEMPORARY].join(", ")})
         AND v.visit_date > :since
       GROUP BY p.id ORDER BY at DESC LIMIT 60`,
      { since: (Date.now() - 14 * 86400e3) * 1000 } // Places counts in microseconds
    );
    const hosts = new Set();
    const out = [];
    for (const r of found) {
      const url = r.getResultByName("url");
      const host = Services.io.newURI(url).host.replace(/^www\./, "");
      if (hosts.has(host) || lazy.NewTabUtils.blockedLinks.isBlocked({ url }) || lazy.SearchService.parseSubmissionURL(url)?.engine) {
        continue;
      }
      hosts.add(host);
      out.push({ url, title: r.getResultByName("title"), at: r.getResultByName("at") / 1000 });
      if (out.length === CARDS) {
        break;
      }
    }
    return out;
  } catch (e) {
    console.error("ewe: the last pages", e);
    return [];
  }
}

let rendering = null;

async function render() {
  const mine = (rendering = {});
  const pref = name => Services.prefs.getBoolPref(name, true);
  const on = { sites: pref(PREF_SITES), recent: pref(PREF_RECENT) && !isPrivate() };
  const [sites, recent] = await Promise.all([on.sites ? topSites() : [], on.recent ? lastPages() : []]);
  if (mine !== rendering) {
    return;
  }
  $("tiles").replaceChildren(...sites.map(tile));
  $("sites").hidden = !sites.length;
  $("cards").replaceChildren(...recent.map(card));
  $("recent").hidden = !recent.length;
  // the line only on a page that is otherwise just a field
  $("empty").hidden = !(on.sites || on.recent) || !!(sites.length || recent.length);
}

/* ------------------------------------------------------------ start */

function applyPrefs() {
  $("search").hidden = !Services.prefs.getBoolPref(PREF_SEARCH, true);
  render();
}

const prefObserver = { observe: () => applyPrefs() };
const PREFS = [PREF_SEARCH, PREF_SITES, PREF_RECENT];

function start() {
  hello();
  wireSearch();
  placeholder();
  applyPrefs();
  PREFS.forEach(p => Services.prefs.addObserver(p, prefObserver));
  Services.obs.addObserver(placeholder, "browser-search-engine-modified");
  // back to this tab: the hour, and what you visited since
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      hello();
      render();
    }
  });
  window.addEventListener("unload", () => {
    PREFS.forEach(p => Services.prefs.removeObserver(p, prefObserver));
    Services.obs.removeObserver(placeholder, "browser-search-engine-modified");
    controller?.stop();
  }, { once: true });
  if (!$("search").hidden && document.hasFocus()) {
    $("q").focus();
  }
}

start();
