# Upstream and license notices

MytelDesk is a modified distribution of **OpDesk**, originally authored by
**Ibrahim Gamal**. The upstream project is
<https://github.com/Ibrahimgamal99/OpDesk>.

The source imported from the installed product includes the upstream GNU General
Public License, version 3, in [LICENSE](LICENSE). That license and the original
copyright and attribution notices remain applicable. MytelDesk modifications are
distributed under GPLv3 as part of this derivative work. This repository does
not claim ownership of the upstream authors' work or replace dependency licenses.

The initial import was taken from the existing MyTel deployment, rather than
represented as an unmodified checkout of an upstream commit. Its original
upstream commit was not recorded in that deployment. Release archives identify
the exact corresponding MytelDesk source tree in `SOURCE_TREE`, with file hashes
in `manifest.json`.

## MyTel changes

**2026-11-15:** prepared the standalone MytelDesk distribution and installer for
existing Issabel systems; retained the Persian/RTL MyTel operator workspace;
corrected application-relative HTTP, WebSocket and service-worker routing;
improved accessible dialogs and controls; included deployment and release
validation, host-independent corresponding source, and third-party notices.
Individual modifications and subsequent dates are recorded in Git history.

**2026-12-01:** the backend gained a WebRTC readiness gate with automatic provisioning in
`GET /api/webrtc/config` (new module `backend/src/services/webrtc-readiness.ts`): the
answer says whether Asterisk's loaded endpoint (read over the Manager interface) can carry
the browser's media, and a browser-only extension is provisioned through a strict verified
PBX write (every `asterisk.sip` row written in one transaction and read back before the
commit) plus one apply of the PBX configuration. The manual WebRTC toggle uses the same
strict write and reports a refused or unapplied PBX change as a failure instead of success.
Automatic provisioning can be switched off with `WEBRTC_AUTO_PROVISION`. Covered by the new
tests `backend/test/webrtc-readiness.spec.ts` and the extended route, database-layer and
gateway tests.

**2026-12-01:** the backend gained a zombie-call guard (new module
`backend/src/services/webrtc-zombie-guard.ts`). Closing the browser tab in the middle of a
call does not end the call in Asterisk, so the RFC 8599 gateway's Manager client
(`backend/src/services/sip-push.ts`) now hands every contact status event to a registered
listener, and the guard hangs up a channel of a WebRTC-only extension that is ringing or up
while that extension has no registered contact left: ten seconds after the event, and every
five minutes over the extensions of the active Desk users as the safety net, through the
Manager interface, with one log line and one audit row per hung-up channel. The application
lifespan (`backend/src/core/lifespan.ts`) starts and stops it. Covered by the new test
`backend/test/webrtc-zombie-guard.spec.ts` and the extended gateway test.

**2026-12-01:** the backend gained a browser sidecar for an extension that is also used by a
desk phone or a mobile app (new module `backend/src/services/webrtc-sidecar.ts`). One PJSIP
endpoint cannot carry both a desk phone's plain media and a browser's secure media, so
`GET /api/webrtc/config` hands such an extension's browser a companion endpoint
(`{extension}w`) instead of changing the shared one, which is never written. The Desk manages
the companion endpoint inside one delimited block of `/etc/asterisk/pjsip_custom.conf`
(marked `BEGIN`/`END MytellDesk browser sidecar`), replaced atomically with everything
outside the two marker lines untouched; applies it with the Manager action `pjsip reload`;
and routes inbound calls to the real number to it through Asterisk's own database
(`AMPUSER/{extension}/device` and the `DEVICE/{extension}w` keys), which it re-asserts
periodically. The RFC 8599 gateway's Manager client (`backend/src/services/sip-push.ts`)
gained a general action helper for these actions. Calls on the companion endpoint's channels
(`PJSIP/{extension}w-…`) are attributed to the real extension by the live call monitor
(`backend/src/services/ami.ts`) and by the call-detail helper of the database layer
(`backend/src/db/manager/pbx.ts`), the manual WebRTC switch removes or creates the companion
endpoint, and the zombie-call guard's periodic sweep covers the companion endpoints. Covered
by the new test `backend/test/webrtc-sidecar.spec.ts` and the extended gateway, route,
monitor and guard tests.

**2026-12-02:** the installer (`installer/install.py`, `installer/host.py`) gained the prerequisites of
the browser phone. `myteldesk doctor` prints one line per check (fifteen checks, among them the
WebSocket upgrade of the SIP proxy route, the DTLS certificate, the PJSIP transports, the write access
of the `asterisk` user to `/etc/asterisk/pjsip_custom.conf`, the Manager write class for a PJSIP reload
and the database grants), and accepts Asterisk 16, 18, 20 and 22. `install --adopt-legacy` upgrades a
1.1.0-era installation in place: it keeps the database and its account, keeps the existing secrets and
the settings encryption key file, backs up the previous unit, Apache file and environment, and returns
to them automatically when the new unit is not healthy; `myteldesk rollback` returns to that unit too,
and the next installer run repairs an adoption that was interrupted. `myteldesk uninstall` and a
rollback to a release without browser sidecars remove the companion endpoints from `pjsip_custom.conf`
and from Asterisk's database. Runtime downloads are limited to `nodejs.org` and `files.pythonhosted.org`
and refuse a redirect to another host. New tests: `tests/test_install_doctor.py`,
`tests/test_install_adopt_legacy.py`, `tests/test_install_sidecar_cleanup.py` and
`tests/test_install_download_hosts.py`. The README gained a Persian upgrade guide (Section B), a
description of the readiness behaviour of the browser phone and an English quick reference.

**2026-12-03:** a live test on a deployed 1.2.0 showed that an extension made WebRTC-ready first and
registered by a desk phone later was still answered `ready`, so the desk phone could not negotiate media.
`GET /api/webrtc/config` now restores such an extension's plain media profile (the Issabel panel's WebRTC
option is switched off as well, because Asterisk keeps an endpoint on DTLS while that option is on) before it
hands the browser the companion endpoint, and an extension that has a companion endpoint always answers it
when its main endpoint is WebRTC-ready. A new module, `backend/src/services/webrtc-shared-guard.ts`, runs the
same repair without a browser: ten seconds after a contact status event of the extension and in a sweep every
five minutes over the extensions of the active Desk users, both started and stopped by the application
lifespan (`backend/src/core/lifespan.ts`) next to the zombie-call guard. The browser phone
(`frontend/src/hooks/useWebPhone.ts`) refreshes its configuration every thirty seconds while it can connect,
the page is visible and no call is active, and registers again when the server assigns another registration
identity. Covered by the extended tests `backend/test/webrtc-readiness.spec.ts` and
`backend/test/webrtc-zombie-guard.spec.ts`, the new test `backend/test/webrtc-shared-guard.spec.ts` and the
extended node and browser tests of the frontend.

**2026-12-03:** readiness also judges the endpoint's transport (`transportUsable` in
`backend/src/services/webrtc-readiness.ts`). A live test on the deployed build showed an endpoint with WebRTC
media and `transport=transport-udp` answered `ready`: the browser registered over the WebSocket, but Asterisk
cannot send a request to a WebSocket contact through a UDP transport, so every inbound call failed with
CONGESTION while outbound calls worked. The transport's protocol is read from Issabel's
`/etc/asterisk/pjsip_transport_additional.conf` (`loadTransportProtocols`): no transport or a WebSocket
transport is usable, any other known protocol is not, and a transport the file does not list leaves the answer
unchanged. An unusable endpoint without a desk phone is provisioned (the write blanks the transport); the
repair of a shared extension (`needsSharedRepair` with `dtlsMedia`) now covers every DTLS endpoint a desk
phone is registered on, whatever else made it unusable. Covered by the extended tests of the readiness module
and of the shared-extension guard.

**2026-12-03:** the companion endpoint's caller id is written in Asterisk's order, `Name <Number>`
(`sidecarCallerId` in `backend/src/services/webrtc-sidecar.ts`), the order Issabel writes (`device <6002>`).
A live call showed the earlier order `2 <Name>` reaching the callee as `From: "2" <sip:name@host>`: the display
name as the calling number. The parser of an existing group reads the name in front of the brackets; a block of
the earlier build reads as the number, which the next provisioning replaces with the Desk user's display name.

**2026-12-03 (1.2.1):** `frontend/src/lib/webPhone.ts` asks for one registration at start-up. The transport's
`onConnect` used to register on the first connection as well, while `connect()` registered right after `start()`;
sip.js refuses a second REGISTER while the first has no final response, so every sign-in logged
`Connection error: REGISTER request already in progress, waiting for final response` and passed through the
`error` status while the first request went on to register. `onConnect` now registers only on a later connection,
after a drop, and the one refusal it may still get is not reported. `frontend/src/components/DashboardPanel.tsx`
asks for today's figures and the weekly trend only once the user's role is known: a page opened through the panel
bridge renders before `/api/auth/me` answers, and for an operator it made two requests that the server refused
with 403. `scripts/test-web-browser.cjs` gained a mock registrar that answers a REGISTER, a reconnect case and
the two regressions. The README became a short Persian front page with screenshots in `docs/screenshots/`
(taken on a test system; long numbers are masked); the earlier README is kept as `docs/guide.fa.md`.

**2026-12-03 (1.2.2):** `frontend/package-lock.json` takes `i18next` 26.7.2 in place of 26.0.4 and
`frontend/package.json` asks for `^26.3.4`. Releases before 26.3.4 carry GHSA-6jcc-5g8w-32mx (moderate),
which made the repository's `npm audit --omit=dev` step fail on every run.

**2026-12-03 (1.3.0):** five places where the Desk leaves the upstream behaviour. `backend/src/core/extension-auth.ts`
and `backend/src/api/routes/auth.controller.ts`: an extension signs in with its own SIP secret (the identity provider
`issabel-extension`); a wrong secret is refused with 401, the operator account is created at the first sign-in, and an
account with a wider role keeps its own password. `backend/src/services/webrtc-readiness.ts` and
`backend/src/services/webrtc-sidecar.ts`: an extension whose device is on chan_sip gets the companion endpoint
`<extension>w` in `/etc/asterisk/pjsip_custom.conf` and never a write to its chan_sip rows, not when WebRTC is
switched off either; the endpoints the Desk writes offer Opus and G.722 first, each only when Asterisk has it, while
a WebSocket endpoint that is ready already is left as it is, and while Asterisk's codec list cannot be read an existing
companion endpoint keeps its list and no endpoint is converted. `backend/src/services/dialplan.ts`: no apply of the
PBX configuration while a call is up — up to 45 seconds of waiting, then `pending_apply` with `webrtc.busyLine` and a
background apply that is recorded in the Desk's settings, followed up after a restart of the Desk and retried for a
day, and applies never overlap. `installer/install.py` and
`installer/host.py`: step 6 hands the SIP WebSocket from chan_sip to PJSIP (the Desk's block in
`/etc/asterisk/sip_general_custom.conf`, `sip reload` once no call is up, the transport loaded again until chan_sip's
monitor thread has released the sub-protocol, and `core restart when convenient` when the module had run before in
that Asterisk), Issabel's apply that ends every run (the recording module's) only once no call is up as well, the
doctor's `sip_websocket_server` and `chan_sip_jitterbuffer` checks, the hand-back on removal and rollback — only for an
installation that moved the WebSocket, and with the same wait for a free line — and the install command after an
uninstall, which installs again on the retained database. `frontend/src/hooks/useWebPhone.ts` keeps the first remote
stream at answer, `frontend/src/hooks/useAudioLevels.ts` repaints at most ten times a second, and
`frontend/src/components/UsersPanel.tsx` answers a put-off apply as a warning that says so.

`frontend/src/lib/webPhone.ts` reports why the microphone could not be obtained (permission refused, no
device, busy device, or a page without `getUserMedia`), the log line carries the error's name, and
`frontend/src/hooks/useWebPhone.ts` no longer counts that `Error` status as an active call: the header used
to say "in call", the floating button took the call state and the call button became "end call" while no call
existed and nothing had been sent to the PBX (seen on a real host: the user waited and nothing rang).
`frontend/src/components/Softphone.tsx` shows the reason and its remedy under the keypad, with the strings in
the six locales. The repository's public home is `mytel-one/MytelDesk`: `install.sh` and the README and guide
commands point there.

## Third-party materials

Dependencies keep their own licenses. `backend/package-lock.json` and
`frontend/package-lock.json` identify their pinned package sources and versions.
The release builder preserves full installed package LICENSE, COPYING, NOTICE
and copyright texts in `THIRD_PARTY_LICENSES/`, with an inventory in
`THIRD_PARTY_LICENSES/index.json`. A package README is retained as a fallback
when the package does not supply a standalone license text. SPDX metadata in
that inventory is descriptive and does not replace those texts.

The backend includes **web-push**, licensed under **MPL-2.0**. Its original
JavaScript source and LICENSE are included with the release runtime. Other
dependencies may use different licenses; they are not relicensed as GPLv3.

The bundled **Vazirmatn** font files, including the variable font, are by the
Vazirmatn Project Authors and retain the **SIL Open Font License 1.1** in
[`frontend/public/fonts/OFL.txt`](frontend/public/fonts/OFL.txt). The upstream
font project is <https://github.com/rastikerdar/vazirmatn>; the license text is
retained from that project's `OFL.txt`.

Existing application icons and audio tones are retained from the installed
derivative. No separate commercial license or ownership claim is introduced for
them by this distribution.
