<div align="center">

<img src="frontend/public/mytel-emblem.svg" alt="MytelDesk" width="112" height="112">

# MytelDesk

**The Persian, right-to-left operator desk and browser phone for Issabel**

[![Release](https://img.shields.io/github/v/release/mytel-one/MytelDesk?style=flat-square&color=2ea44f)](https://github.com/mytel-one/MytelDesk/releases/latest)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](LICENSE)
[![Asterisk](https://img.shields.io/badge/Asterisk-16%20%7C%2018%20%7C%2020%20%7C%2022-orange?style=flat-square)](https://docs.asterisk.org/About-the-Project/Asterisk-Versions/)
[![Rocky Linux](https://img.shields.io/badge/Rocky%20Linux-8%20%7C%209-lightgrey?style=flat-square)](https://rockylinux.org/)

[فارسی](README.md) · **English**

</div>

MytelDesk is a web operator desk for an existing Issabel PBX: a browser softphone, live extension and queue status, call history, reports and recordings in one Persian, right-to-left interface. One command installs it on the PBX server itself, and the browser phone needs no manual WebRTC configuration.

[![Operator dashboard](docs/screenshots/dashboard.webp)](docs/screenshots/dashboard.webp)

## Features

- 🎧 **Browser phone:** inbound and outbound calls with two-way audio, hold, transfer, mute and a dial pad, on stock Issabel extensions.
- 📞 **Shared numbers:** when the operator's number is also registered on a desk phone or a mobile app, a call reaches both, and the browser's outbound calls show the same number.
- 📊 **Dashboard and reports:** live calls, queues, answer rate, waiting time, the weekly trend and call history with CSV export.
- 🌙 **Light and dark themes** and six languages: Persian, English, Arabic, Spanish, Portuguese and Ukrainian.
- 🔔 **Call notifications** with Web Push and mobile push, also while the tab is in the background.
- 🗣 **Speech analysis:** speech and silence detection on the server's own CPU, with no external service.
- 👥 **Sign-in with the Issabel account:** panel users sign in with their own account; the extensions and their live status are read from Issabel directly.
- 🔑 **Every extension signs in with its own password:** an extension number with the extension's own SIP password opens that extension's desk; the operator account is created at the first sign-in, so nobody has to add it by hand.
- 📱 **Extensions on the old SIP driver:** extensions created on chan_sip get browser calls too; the installer hands the SIP WebSocket to PJSIP itself and the health check shows it. Where that needs a restart of Asterisk, the installer asks for one in a way that ends no call.
- 🎵 **Wideband audio:** an extension the Desk makes ready for the browser (chan_sip, or a plain PJSIP endpoint) offers the wideband codecs (Opus, G.722) first; browser-to-browser calls connect in wideband, and wherever the other side has no wideband codec the PBX converts. A WebSocket endpoint that is ready already is left untouched.
- ⏸ **No configuration applied under a live call:** the Desk does not apply the PBX configuration while a call is up: it waits up to 45 seconds and, when the line stays busy, keeps the change saved and applies it in the background as soon as the line is free (for up to a day), and this survives a restart of the Desk. Only when the number of active calls cannot be read from Asterisk does it apply at once, with a line in the log. The one apply the installer runs at the end of an installation (for the recording module) waits up to 60 seconds for a free line as well, then applies with a warning.
- 🔐 **Three roles:** administrator, supervisor and operator, each with its own access.
- 🛠 **Simple installation and maintenance:** one-command install, update, rollback, health check and removal.

## Screenshots

<img src="docs/screenshots/dialer.webp" alt="Dial pad and softphone" width="49%"> <img src="docs/screenshots/incoming-call.webp" alt="Incoming call" width="49%">

<img src="docs/screenshots/active-call.webp" alt="Active call" width="49%"> <img src="docs/screenshots/analytics.webp" alt="Analytics" width="49%">

<img src="docs/screenshots/extensions.webp" alt="Extensions" width="49%"> <img src="docs/screenshots/dark-mode.webp" alt="Dark theme" width="49%">

<img src="docs/screenshots/settings.webp" alt="Settings" width="49%"> <img src="docs/screenshots/login.webp" alt="Sign-in page" width="49%">

## Install

Prerequisites: an Issabel PBX with Asterisk 16, 18, 20 or 22 on Rocky Linux 8 or 9, root access and a trusted HTTPS address, which the browser needs for the microphone.

Up to version 1.2.2, the install and browser calls were tested in a lab on fresh Issabel 5 with Asterisk 18 and 20. Version 1.3.0 was tested on a real server with Issabel 5 and Asterisk 18 whose extensions are on the old SIP driver: the extensions signed in with their own passwords and browser-to-browser calls connected in Opus; where the old driver held the SIP WebSocket, the hand-over needs one restart of Asterisk, which the installer requests without ending a call. The installer accepts Asterisk 16 and 22 and covers them with its automated tests. Issabel 4 (CentOS 7) is not supported: the installer refuses it.

As root on the Issabel server:

```bash
curl -fsSL https://raw.githubusercontent.com/mytel-one/MytelDesk/main/install.sh | bash
```

The installer downloads the [latest release](https://github.com/mytel-one/MytelDesk/releases/latest), verifies its files and has the desk ready at `https://pbx.example.com/MytellDesk/` within a few minutes. Read the first administrator's password, then choose **Desk account** on the sign-in page:

```bash
cat /etc/myteldesk/initial-admin.txt
```

To set the HTTPS domain, for example when you connect by IP address:

```bash
curl -fsSL https://raw.githubusercontent.com/mytel-one/MytelDesk/main/install.sh | bash -s -- --public-url https://pbx.example.com
```

## Update

Run the install command again. Data, users and passwords are kept, and the Desk's settings and database are backed up before the upgrade:

```bash
curl -fsSL https://raw.githubusercontent.com/mytel-one/MytelDesk/main/install.sh | bash
```

## Remove

```bash
myteldesk uninstall
```

The service, the proxy connection and the installer-managed settings are removed. The database, users, passwords, recordings and backups are kept; run the install command to install again.

<details>
<summary>Removing the data as well</summary>

What remains after removal: releases and the runtime in `/opt/myteldesk`, settings and backups in `/etc/myteldesk`, application data in `/var/lib/myteldesk`, and the `myteldesk` database and account in MariaDB. Removing these by hand cannot be undone; back up the PBX first.

</details>

## Maintenance commands

| Command | What it does |
| --- | --- |
| `myteldesk doctor` | Checks the service, database, AMI connection and browser-phone path; one line per check |
| `myteldesk rollback` | Returns to the previous release |
| `journalctl -u myteldesk -n 100 --no-pager` | The last 100 lines of the service log |

## Notes

- Automatic provisioning of an extension for the browser phone is switched off with `WEBRTC_AUTO_PROVISION=false` in `/etc/myteldesk/myteldesk.env`.
- Sign-in with the extension's own SIP password is switched off with `EXTENSION_SIGNIN=false` in the same file.
- A Desk installed in the 1.1.0 layout upgrades in place when `--adopt-legacy` is added to the install command.
- The full guide is in Persian: [docs/guide.fa.md](docs/guide.fa.md).

## License and origin

Based on [OpDesk](https://github.com/Ibrahimgamal99/OpDesk) by Ibrahim Gamal, released under the [GNU GPL version 3](LICENSE). The changes from the original are listed in [UPSTREAM.md](UPSTREAM.md).
