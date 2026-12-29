# Keeping up with Firefox

One row per move to a new Firefox (RFC-013 §10): what it cost, what broke.
How it goes: `upstream.toml` (version, sha256), `tools/prepare.sh` (checks
Mozilla's signature, applies `patches/`), a fresh build image
(`podman build --pull=newer --no-cache`), `tools/build.sh dev`,
`tools/package.sh`, every test in `tests/` against the package.

| Date | From → to | Patches | What needed work | Time |
|---|---|---|---|---|
| 2026-12-29 | 161.0.1 → 162.0.2 (ewe Web 0.3.1-beta) | 1, applied unchanged | two places in ewe's chrome, two ids in the tests | about 2 h 15, of it 1 h 10 the build (6 jobs, nice 15, peak 21.5 GB) |

## 161.0.1 → 162.0.2

- **Tabs in the sidebar open and close by their height** now
  (`height-animating` on the tab). ewe's fixed row height kept a closed tab
  standing for the length of the animation and then dropped it. `ewe.css`
  lets the height come from the row's content while it moves, with ewe's own
  durations. `tests/window.py`: `a_row_opens_and_closes_by_its_height`.
- **Settings → About has a card for Firefox's newsletter**: hidden
  (`pages.css`), as Mozilla's support and recommendations are.
- Settings dropped the "2" from three groups: `cookiesAndSiteData`,
  `history`, `nonTechnicalPrivacy`. Only `tests/pages.py` named one.
- `browser.nova.enabled` (Firefox's new look) is locked on. ewe was built on
  it already.
- The tab strip's scripts became modules (`drag-and-drop.mjs` and others);
  what ewe calls on them is the same.
- Containers have a new store, and `containers.json` goes from version 8 to 9.
  A profile made by 0.3.0 opens in 0.3.1 with its tabs, pinned sites,
  containers, bookmarks and settings. Going back to 0.3.0 with the same
  profile is not tested.
- Not carried: Arch's patch for `aho-corasick` 1.1.5, which stops a crash on
  processors without SSE4.1 (Intel before 2008, AMD before about 2011).

What found these: comparing the two source trees for every name ewe's chrome
uses (modules, ids, classes, settings), comparing what Settings shows in both
builds, and the tests.
