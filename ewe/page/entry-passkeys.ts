/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The page's side of passkeys: ewe-browser's page-script, bundled by
// tools/page.sh into ewe/chrome/page/passkeys-page.js. The EweSafe actor
// loads it into a sandbox of the page's own (no Xrays: it reads the page's
// options and makes the page's objects) the first time the page asks.
import { pageScript } from './safe/page-script'
;(globalThis as Record<string, unknown>).__ewePasskeys = pageScript
