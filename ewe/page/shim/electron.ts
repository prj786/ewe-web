/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Stands in for Electron's `ipcRenderer` in the page code
// ported from ewe-browser, so that code runs unchanged in ewe Web: the
// EweSafe actor puts `__eweIpc` into the sandbox the page code runs in
// (ewe/chrome/actors/EweSafeChild.sys.mjs) and carries the messages.

interface EweIpc {
  invoke(channel: string, data: unknown): Promise<unknown>
  on(channel: string, listener: (event: null, value: unknown) => void): void
}

declare const __eweIpc: EweIpc

export const ipcRenderer = {
  invoke: (channel: string, data?: unknown): Promise<unknown> => __eweIpc.invoke(channel, data),
  on: (channel: string, listener: (event: null, value: unknown) => void): void =>
    __eweIpc.on(channel, listener),
}