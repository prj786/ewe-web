/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The page's own "Sign in with Google" buttons: which account a button is
// for, by what it says and where it leads. Used to offer a login that goes
// through that account, to press its button once the person picked it, and to
// notice when they press it themselves. Nothing here signs in.

type Visible = (el: HTMLElement) => boolean

const PROVIDERS: { id: string; word: RegExp }[] = [
  { id: 'google', word: /\bgoogle\b/i },
  { id: 'apple', word: /\bapple\b/i },
  { id: 'microsoft', word: /\b(microsoft|outlook|azure|office ?365)\b/i },
  { id: 'github', word: /\bgithub\b/i },
  { id: 'gitlab', word: /\bgitlab\b/i },
  { id: 'facebook', word: /\bfacebook\b/i },
  { id: 'x', word: /\btwitter\b|\b(with|via) x\b/i },
  { id: 'linkedin', word: /\blinkedin\b/i },
  { id: 'discord', word: /\bdiscord\b/i },
  { id: 'slack', word: /\bslack\b/i },
]

const SAYS_SIGN_IN = /\b(sign|log|continue|connect|join|register|use|with|via)\b/i
// a button that names the company for another reason
const OTHER_REASON =
  /\b(share|follow|tweet|post|play|calendar|maps?|translate|pay|wallet|store|download|install|like|watch|reviews?|drive|docs|analytics|policy|terms|privacy|star|import|export|issues?|community|server|invite|disconnect|unlink|remove)\b/i
const SIGN_IN_LINK =
  /oauth|openid|omniauth|social|sso|saml|federat|identity|[/._-](auth|login|signin|sign-in|connect)([/?._-]|$)/i

// Google draws its own button in a frame of its own
const GOOGLE_FRAME = 'https://accounts.google.com/gsi/button'
export const BUTTONS = `button, a[href], [role="button"], input[type="submit"], input[type="button"], iframe[src^="${GOOGLE_FRAME}"]`

const LONGEST = 60
const MOST_ROOTS = 40

function wordsOf(el: Element): string {
  const said = [
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('title') ?? '',
    el instanceof HTMLInputElement ? el.value : (el.textContent ?? ''),
    ...Array.from(el.querySelectorAll('img[alt]'))
      .slice(0, 2)
      .map((i) => i.getAttribute('alt') ?? ''),
  ]
  // a card or a paragraph that happens to be clickable is no button
  return said
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter((t) => t !== '' && t.length <= LONGEST)
    .join(' ')
}

/** The account this button signs in with, or null. */
export function providerOf(el: Element): string | null {
  if (el instanceof HTMLIFrameElement) return el.src.startsWith(GOOGLE_FRAME) ? 'google' : null
  const words = wordsOf(el)
  if (words === '' || OTHER_REASON.test(words)) return null
  const provider = PROVIDERS.find((p) => p.word.test(words))
  if (provider === undefined) return null
  if (el instanceof HTMLAnchorElement && !SAYS_SIGN_IN.test(words) && !SIGN_IN_LINK.test(el.href))
    return null
  return provider.id
}

function shown(el: Element, visible: Visible): boolean {
  if (el instanceof HTMLIFrameElement) {
    // often laid, all but transparent, over a button of the site's own
    const r = el.getBoundingClientRect()
    return el.isConnected && r.width >= 20 && r.height >= 20
  }
  return visible(el as HTMLElement)
}

/** The document and the open shadow roots of its components. */
function roots(): ParentNode[] {
  const out: ParentNode[] = [document]
  for (const el of Array.from(document.querySelectorAll('*'))) {
    if (!el.localName.includes('-') || el.shadowRoot === null) continue
    out.push(el.shadowRoot)
    if (out.length > MOST_ROOTS) break
  }
  return out
}

/** The page's sign-in buttons, the first of each account; Google's own frame
 * before a button of the site's that lies under it. */
export function providersOn(visible: Visible): Map<string, HTMLElement> {
  const found = new Map<string, HTMLElement>()
  for (const root of roots()) {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>(BUTTONS))) {
      const id = providerOf(el)
      if (id === null || !shown(el, visible)) continue
      if (!found.has(id) || (el instanceof HTMLIFrameElement && !(found.get(id) instanceof HTMLIFrameElement)))
        found.set(id, el)
    }
  }
  return found
}

/** The account of the button under a click; inside Google's frame, Google. */
export function providerAt(target: Element | null): string | null {
  if (location.href.startsWith(GOOGLE_FRAME)) return 'google'
  const button = target?.closest(BUTTONS) ?? null
  return button === null ? null : providerOf(button)
}

/** In an account chooser (Google's, Microsoft's): the account under a click. */
export function accountAt(target: Element | null): string | null {
  const row = target?.closest('[data-identifier], [data-test-id]') ?? null
  const account = row?.getAttribute('data-identifier') ?? row?.getAttribute('data-test-id') ?? ''
  return account.includes('@') && account.length <= 320 ? account.trim() : null
}
