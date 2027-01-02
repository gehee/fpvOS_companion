# fpvOS Companion

**<https://gehee.github.io/fpvOS_companion/>**

> **Experimental: use it at your own risk.** Flashing can leave a device that
> has to be recovered by hand.

A web app for fpvOS units over USB, in Chrome or Edge on a desktop computer.
There is nothing to install. Its home page offers its functions, each a view
of the same page (the address's `#`), over one connection to the unit:

- **Configuration** (`#configure`): the settings of goggles and receivers
  running fpvOS, read from the unit and sent back. First, the Canopy HUD
  layout: what each spot of the HUD shows, or nothing (`hud-config.js`). On
  goggles with AR, also its AR and Wi-Fi settings (`ar-config.js`).
- **Mods** (`#mods`): on goggles whose fpvOS takes mods, puts them on and takes
  them off (`mods/`); they are played and set on the goggles. Three tabs: Catalog,
  Installed, and Manual install (a GitHub repository or a zip file), with the kinds of
  mod to choose from over the first two. With the goggles connected, the page reads its
  catalog and says which mods have a newer release: each has its Update button, and one
  updates them all.
  The catalog is `mods/catalog.json`: see [The mod catalog](#the-mod-catalog).
- **Map Editor** (`#courses`): puts a race course, or a map for a mod, where you
  fly (`courses/`). A course is gates in the order they are flown; a mod's map has what the
  mod says can be placed, see [Maps for mods](#maps-for-mods). **Save** keeps it on the
  goggles over USB (`courses/goggles.js`, `courses/maps.js`), where what is saved is listed,
  opened and deleted too; Import and Export are for files. The map is in 3D
  (`courses/ground3d.js`). It opens with goggles connected that take courses or maps, and
  loads no map before one is chosen.
- **Flasher** (`#flasher`): installs, updates and returns to stock. The page
  checks the image, then talks to the updater already on the device, which
  does the flashing itself. The rest of this file is mostly about it.

A later function (exporting DVR video with the HUD drawn in, say) is one more
card on the home page and one more `data-view` section in `index.html`.

Flashing the fpvOS air image? Follow
[fpvOS's install guide](https://github.com/gehee/fpvOS/blob/main/docs/INSTALL.md#flash-the-air-unit-optional).

## Supported devices

✅ supported and tested on hardware from that OS · ☑️ supported, not yet tested
on hardware from that OS · ❌ not supported. Every path also runs in the
simulated tests (Node and headless Chrome, on Linux in CI).

### Ratings

The page rates each device out of 4, as a gauge beside it (its word on hover,
the key under **What the ratings mean**):

1. **Experimental**: not yet run on a unit, or install, update and return to
   stock not all checked on hardware.
2. **Boots**: install, update and return to stock checked on hardware, with
   video. Known issues may be open.
3. **Tested**: as Boots, and no open issue affects video, display or install.
4. **Proven**: as Tested, on several units and across releases with no fix of
   its own.

A device-specific bug that breaks video, display or install takes a device down
a level until its fix is checked on hardware.

| Device | Rating |
| --- | --- |
| Ascent Lite, Ascent Lite+ | 4 Proven |
| Ascent VRX Pro | 4 Proven (from an SD card, not this page; its update over USB from this page is not run on hardware yet) |
| BETAFPV P1 Air, P1 AIO, P1 HD VRX (Standard, Nano) | 3 Tested |
| Skyzone SteadyDigital | 3 Tested |
| Ascent GT Pro 4W | 2 Boots |
| Ascent Nexus X5 / X5S | 2 Boots |
| Ascent VRX | 2 Boots |
| BETAFPV VR04 HD and HD Pro goggles | 2 Boots |
| HGLRC Draco A2 Pro Air | 2 Boots |
| HGLRC Draco VRX | 2 Boots |

Ratings set 2026-12-06 (the P1 AIO's and the P1 HD VRX's 2026-12-19, the Nexus X5S's 2026-12-27 on one unit, the GT Pro 4W's and the Draco A2 Pro Air's 2026-12-26; the Draco air unit's from its port's author, on one unit: installed beside stock, video and the link up from a cold start). Where a hardware check behind a rating left no stock
version or host OS, the tables below keep ☑️ for it.

### Stock → fpvOS

One row per stock version: check your unit's stock version against it. A
version not listed is not supported (the Ascent Lite's stock updater takes the
image without a version check, so other Lite versions may work).

| Device | Stock version | Linux | macOS | Windows | Notes |
| --- | --- | --- | --- | --- | --- |
| Ascent Lite | 17.5.3 | ☑️ | ☑️ | ☑️ | |
| | 18.21.10 | ✅ | ✅ | ✅ | Linux, macOS and Windows: stock → fpvOS 2026.10.beta4-99 (test build), 2026-11-23 |
| Ascent Lite+ | 18.21.10 | ✅ | ✅ | ✅ | Linux, macOS and Windows: stock → fpvOS 2026.10.beta4-99 (test build), 2026-11-23; keeps its serial number |
| Ascent Lite / Lite+ | 18.21.17 | ☑️ | ☑️ | ☑️ | a Lite+, 2026-12-15 (fpvOS 2026.12.alpha2), host OS not recorded: the 18.21.10-based image is sent under the unit's own version |
| | 18.21.18 | | | | the same air image as 18.21.17, byte for byte; not run on a unit yet |
| | any other 18.21.x | | | | allowed, with a warning before the install: not verified |
| Ascent GT Pro 4W | 17.5.16 | | | | your own `.img` only, no release; on one unit, from a Mac: stock → fpvOS and Switch to stock 2026-12-23, an update over fpvOS 2026-12-26 (rated Boots). fpvOS goes on the bank stock is not on. Not run on a unit: stock on bank 1; bridge mode (Device mode, on fpvOS builds after 2026.12.beta1) |
| Ascent Nexus X5 / X5S | 18.21.17 | ✅ | | | an X5S, 2026-12-27, from this page (Linux Chrome): Switch to stock, stock started, fpvOS installed again, its pairing kept and video on a VRX Pro; the plain X5 has not been tried. Needs an fpvOS image that carries the Nexus's radio setup: 2026.12.beta1 and older do not, and the page neither offers nor installs them there |
| Ascent VRX | 17.5.3 | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); stock version and host OS not recorded |
| | 17.5.8 | ☑️ | ☑️ | ☑️ | |
| | 18.21.10 | ☑️ | ☑️ | ☑️ | |
| BETAFPV P1 Air | 1.0.44 | ✅ | ✅ | ✅ | Linux: flashed by gehee (Linux Chromium, 2026-11-03), and again from this page 2026-11-23 (Linux Chromium), its bootloader detected with no version to pick. Windows (app 0.4.2) and macOS (app 0.4.5): through the fpvOS Recovery app, 2026-11-23, its bootloader detected the same way |
| | 2.0.5 | ☑️ | ❌ | ❌ | bootloader checked offline only; needs a P1 build with the U-Boot bank-selection fix |
| | 2.0.6 | ☑️ | ❌ | ❌ | bootloader checked offline only; needs the bank-selection fix |
| | 2.1.2 | ✅ | ✅ | ✅ | Linux: flashed by mh1412 (PR #2), and again from this page 2026-11-23 (Linux Chromium), its bootloader detected with no version to pick. macOS and Windows: through the fpvOS Recovery app, 2026-11-23 (Windows again with app 0.4.1; that time the unit needed a manual restart before the flasher could connect); fpvOS went to the bank stock was not running from, stock 2.1.2 kept on the other |
| BETAFPV VR04 HD FPV Goggles | 1.0.44, 2.0.5, 2.0.6, 2.1.4 | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); stock version and host OS not recorded. The bootloaders are the P1 Air's two |
| BETAFPV VR04 HD Pro FPV Goggles | 1.0.44, 2.0.5, 2.0.6, 2.1.4 | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); stock version and host OS not recorded; the same recovery; its own bundle, `fpvos-vr04-hd-pro`: stock programs a GM8773C bridge over I2C, which sends the panel its init, where the VR04 HD's panel takes it from the SoC. Its display driver was written from the stock firmware alone;  the USB-C DisplayPort output is not driven. `fpvos-vr04-hd` is expected to show no picture on it |
| BETAFPV P1 HD VRX (Standard) | 2.0.8, 2.1.4 | ☑️ | ☑️ | ☑️ | verified through the Nano, the same board and stock firmware (one stock product, `P1_GND_VRX`); the same recovery; its bundle is `fpvos-p1-hd-vrx`, shared with the Nano |
| BETAFPV P1 HD VRX (Nano) | 2.0.8, 2.1.4 | ☑️ | ☑️ | ☑️ | verified: installed from /preview1/ (2026.12.beta1-fe529882) and released as 2026.11.beta1; the same recovery; its bundle is `fpvos-p1-hd-vrx` |
| Skyzone SteadyDigital | SD10P_V2.0.0B03 | ✅ | ✅ | ✅ | macOS (2026-11-22) and Windows (2026-11-23) through the fpvOS Recovery app: stock → recovery → install, display and video working; fpvOS goes to the bank stock is not running from, stock kept on the other |
| HGLRC Draco VRX | HGL_AirPro_V1.0.0B02, HGL_GndPro_V2.0.0B02, HGLRC_PRO_V2.0.0B03, HGLRC_VRXPro_V2.0.0B04, HGLRC_VRXPro_V2.0.0B05, HGLRC_VRXPro_V2.0.0B07 | ✅ | ☑️ | ☑️ | Linux: stock → recovery → install from this page 2026-12-15, display and video working at 1080p60; fpvOS goes to the bank stock is not running from, stock kept on the other. The same v2 bootloader and Sirius port as the SteadyDigital's. All six official builds are accepted - B07 the one that ran on hardware, the other five from their packages' parsed checks, not yet run |
| HGLRC Draco A2 Pro Air | SZ_AirPro_V2.0.0B02, HGLRC_AirPro_V2.0.0B07, HGLRC_AirPro_V2.1.0B04, KAP_V2.0.0B05, KAP_V2.0.0B03, HGL_AirPro_V2.0.0B02, HGL_AirPro_V1.0.0B02 | ✅ | ☑️ | ☑️ | Linux: stock B02 → fpvOS over stock's USB network (the check, the staging and the restart into the installer), then re-flashed from fpvOS recovery, 2026-12-26; fpvOS went to the bank stock was not running from, stock B02 kept on the other. Stock's Sirius port is the P1's own (1d6b:0101), at 192.168.3.98 on SZ_AirPro_V2.0.0B02 and 192.168.3.99 on the others, so Connect asks which unit; its v2 bootloader carries the Draco VRX's own fingerprint hashes. By MasterCG, 2027-01-02: from stock HGLRC_AirPro_V2.1.0B04 over stock's USB network, and from stock B02 through the bootloader and the recovery. Not confirmed yet: an install from start to end through this page or the desktop app. Not run yet: the other five stock versions, whose checks were read from their packages. Only for a unit with the A2 camera: the A1 camera is not supported yet |
| HGLRC Draco Lite Air | HGLRC_AirTurbo_V2.0.0B02, HGLRC_AirTurbo_V2.1.0B01, HGLRC_TURBO_V2.0.0B01 | ✅ | ☑️ | ☑️ | Linux, by MasterCG on one unit, 2027-01-01: stock B02 → fpvOS over stock's USB network (19-27 s), Switch to stock and fpvOS again; the same from the V2.1.0 LITE+ (hardware V1.1), whose stock answers at 192.168.3.99; and from the bootloader through the recovery (35 s). fpvOS goes to the bank stock is not running from, stock kept on the other. Stock's Sirius port is the P1's own (1d6b:0101), so Connect asks which unit. Its stock names its product as the P1 Air's does (2.0.0) or the Draco A2 Pro Air's (V2.1.0), so its version and its settings' names tell it from them. Not run on a unit yet: the TURBO build, and the recovery's check of whose stock is in flash as it is now (it was run on HGLRC's and BETAFPV's packages: the V2.1.0 LITE+ goes on, a Pro Air, a P1 Air and the P1 ground units are refused by name). SC231AI camera, or the OS04J10 (A2) module |

A Lite was flashed to fpvOS beta3 on hardware (2026-10-08), but its stock
version and host OS were not recorded.

The P1 Air, SteadyDigital, Draco and Draco A2 Pro Air: the first install of
each starts with a one-time preparation over WebHID that works **only on Linux
and ChromeOS**: macOS and Windows cannot
send the stock bootloader's reports (confirmed on a SteadyDigital, 2026-11-20;
the P1 has the same loader). On macOS and Windows the page hands that step to
the **fpvOS Recovery** app instead (from
[fpvOS_recovery](https://github.com/gehee/fpvOS_recovery)): on macOS through a
one-line Terminal command, on Windows as one `.exe` that installs its USB driver
itself. The app only uses the unit's memory; the page then installs as usual.

### fpvOS → fpvOS (updates)

| Device | How | Linux | macOS | Windows | Notes |
| --- | --- | --- | --- | --- | --- |
| Ascent Lite / Lite+ | fpvOS `.img` through the unit's updater | ☑️ | ☑️ | ☑️ | host OS not recorded |
| Ascent Nexus X5 / X5S | fpvOS `.img` through the unit's updater | ✅ | | | an X5S, 2026-12-27, from Node; its pairing and stock's bank were kept |
| Ascent VRX | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); host OS not recorded |
| BETAFPV P1 Air | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | the 2026-11-03 install ran this step on Linux; checked on hardware since (rated Tested), host OS not recorded |
| BETAFPV VR04 goggles / P1 HD VRX | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); host OS not recorded |
| Skyzone SteadyDigital | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | checked on hardware (rated Tested); host OS not recorded |
| HGLRC Draco VRX | `.fwu` through fpvOS recovery | ✅ | ☑️ | ☑️ | Linux: re-flashed repeatedly from this page, 2026-12-15 (rated Boots); macOS and Windows not recorded |
| HGLRC Draco A2 Pro Air | `.fwu` through fpvOS recovery | ✅ | ☑️ | ☑️ | Linux: re-flashed from fpvOS recovery 2026-12-26 (rated Boots); macOS and Windows not recorded |

Stock → stock (Ascent signed upgrades, the unlocked VRX downgrade to 17.5.8)
works on any OS and was hardware-tested; host OS not recorded.

**Not supported:** a first install on the VRX Pro (it boots fpvOS from an SD
card, see the [install guide](https://github.com/gehee/fpvOS/blob/main/docs/INSTALL.md);
once on an fpvOS newer than 2026.12.beta2 it updates from this page, on the
card's second copy, settings and recordings kept: `devices/fpvos-vrx-pro.js`),
Avatar, L_Gnd and the P1 goggles.

### AR9311 custom firmware

On a standard VRX on a supported stock version, pick a full `fpvos-ar9311.fwu`.
The page loads a RAM updater, reboots into it and installs; **when asked, select
this unit's new USB port**, with other VRXs unplugged. A unit already on fpvOS
updates through its built-in recovery. Keep external DC power connected: the
kernel/DTB writes are not power-loss safe. A restoration `.fwu` puts the stock
kernel/DTB back from the unit's original backups. See
[AR9311 fpvOS recovery service](docs/architecture.md#ar9311-fpvos-recovery-service).

### BETAFPV P1 Air, Skyzone SteadyDigital, HGLRC Draco VRX and HGLRC Draco A2 Pro Air

1. On stock, click **Connect** and pick the unit's Sirius port. The page
   recognises it and offers to prepare it; the SteadyDigital and the Draco
   share that port, and the Draco A2 Pro Air the P1's own, so the page asks
   which unit is connected. For the P1 the
   page finds which bootloader it has, 1.0.44's or 2.x's, by probing the
   1.0.44 one first.
2. It restarts the unit into its USB download mode; click **2. Load P1 recovery** (or **SteadyDigital recovery**, **Draco recovery**, **Draco Air recovery**) and
   pick the **USB download gadget**. The page checks the bootloader and loads
   the fpvOS recovery into RAM; nothing is written to flash yet.
3. In recovery, pick the unit's serial port and its `.fwu` (`fpvos-p1-air.fwu`,
   the `skyzone-steadydigital-flash` build, the Draco's `fpvos-draco` build or
   the Draco A2 Pro Air's `fpvos-draco-air` build).
   The page installs it, reboots and checks the running package's SHA-256.

In the desktop app the SteadyDigital (SD10P_V2.0.0B03), the Draco
(any of its six official stock builds) and the Draco A2 Pro Air (any of
the seven stock versions in the table; those at 192.168.3.99 need an app newer than
1.2.10-preview) skip steps 1 and 2: the app sends fpvOS's installer
over stock's USB network (SSH), and stock restarts into it. Any other stock
version goes by the steps above. The SteadyDigital's and the Draco's have run on hardware: the
SteadyDigital's on macOS (under a minute), the Draco's on Windows. The Draco A2 Pro Air's
has run from stock B02 and V2.1.0B04 (Linux).

The P1 Air, the P1 ground units and the Draco A2 Pro Air look the same on USB, so
Connect asks which one it is. Told wrong, the install stops before anything is
written and says which unit to choose: over SSH by asking stock, and through the
bootloader by the recovery, whose `init` reads the product name out of stock's
own bank (not run on hardware yet).

The **VR04 HD FPV Goggles and the P1 HD VRX (Standard and Nano)** go the same way. A stock P1 ground unit
has the P1 Air's Sirius port and the same USB download gadget, and the two
kinds have different recoveries, so Connect asks one thing: P1 Air, or VR04
goggles or P1 HD VRX. Which ground unit it is is not asked: they share one
recovery. They share one fpvOS image too, in a bundle per unit for its device
tree (a panel, an HDMI output, or a panel behind a bridge): `fpvos-vr04-hd-<version>.fwu`,
`fpvos-p1-hd-vrx-<version>.fwu` (the P1 HD VRX, Standard and Nano) or
`fpvos-vr04-hd-pro-<version>.fwu` (the VR04 HD Pro FPV Goggles). Pick the one for the unit; the recovery
takes any of them, and a wrong one leaves the unit with no picture.
See the [P1 ground recovery guide](assets/p1-gnd-updater/README.txt).

Once on fpvOS, Connect reaches the unit directly. Stock bank, factory
calibration and settings are kept. A unit stuck in USB download mode is
power-cycled back to stock. Keep external power connected. Linux may need a USB
permission rule: see the [P1 recovery guide](assets/p1-updater/README.txt) and
the [P1 firmware README](https://github.com/gehee/fpvOS/blob/main/br-external/board/p1-air/README.md#persistent-installation-and-usb-recovery).

## Use

1. Plug in the device (**a standard VRX needs external DC power too**), click
   **Connect** and pick its port.
2. The page shows the device and what it runs. **Install fpvOS <release>**
   downloads the image published for it, checks it and asks once before
   flashing. Every device the page installs gets one; its rating says how far
   it is proven.

To flash your own file, open **More options**, drop an image or an archive
holding one (the vendor's `.zip` works as is), read the checks and click
**Flash this file**. An older standard VRX image turns on **Unlock before
flashing** by itself ([VRX preparation](docs/architecture.md#vrx-preparation)).
`?dev` in the address adds developer options.

Close the vendor's PC tool and any serial terminal first: only one program can
open the port. On Linux your user needs `/dev/ttyACM*` access (the `dialout`
group). Firefox and Safari have no Web Serial.

### Local copy and test builds

Web Serial needs a secure page, which `http://localhost` is:

```bash
mkdir -p test-firmware   # optional: builds to offer
tools/fetch-releases.sh  # optional: the published releases, as on Pages
python3 -m http.server 8000 --bind 127.0.0.1
```

Every image or archive in `test-firmware/` (git-ignored) shows up as a **test
build**, re-read on Connect and when the page comes back to the front. From
another computer, tunnel the port so the page stays on localhost:

```bash
ssh -N -L 8000:localhost:8000 user@build-host
```

## Configuration

Connect (the Flasher's own connection code) opens the unit. Its **Unit**
settings: **Clock** (Sync time: this computer's time zone and clock, on fpvOS
goggles and receivers) and **Device mode** (normal, or bridge: its radio on
USB for another device), on fpvOS units that have them. The Flasher keeps the
way back to stock under Tools, and says when a unit in bridge mode has to be
switched back here first. On fpvOS goggles
and receivers (kestrel-gnd running, normal mode) the page reads their
settings and shows the **Canopy HUD layout** editor: a preview of both blades
and a picker per spot. **Save to goggle** sends only the changed spots; the
goggle applies them at once and keeps them, or refuses the change with its
reason. Over the updater session: `GET_CONFIG` (203) answers `format: 1` and
`canopy_<left|right>_<spot>: <field>` lines plus the fields it takes,
`SET_CONFIG` (204) sends the changes (`default` for a spot back at its
default). An fpvOS too old to know them is told to update; a stock unit found
from Configuration goes to the Flasher to install fpvOS first.

The **AR** tab shows only on goggles that list a page of AR settings
(`pages: ar` in their answer): the Caddx Ascent VRX Pro, with a kestrel-gnd
that has them. Others show no tab and work as before. The goggles describe
every setting (its name, sentence, range, default, and whether it waits for
the next start) and check every value sent; the page only draws the
description, so a setting added in kestrel-gnd (`hud/ar_settings.cpp`) needs
nothing here. The page comes in parts: `show: ar 1` through `SET_CONFIG`, then
`GET_CONFIG`, and so on, then `show: hud`. The updater on the goggles needs no
change. For each quad the page shows what the goggles learned and lets the
pilot set it by hand instead: lens width, GPS delay, camera tilt and GPS rate,
and under **Fine tuning** the camera turned or leaning, the accelerometer's
scale and Betaflight's delay. It is kept under its air unit's address; only the address's last digits are shown, and none is written to the
log. No position, course or play area is ever sent. The goggles' side is in
kestrel-gnd's `docs/ar-gates.md`.

`test/fixtures/ar-page.txt` is a page as the goggles write it, printed by
their own test: `ar_settings_test --text`.

## Gallery

**Gallery** (`#gallery`; an old `#dvr` link still opens it) shows the recordings on the fpvOS receiver's card over its
USB network (or on the card, or a folder, on this computer) as a gallery:
thumbnails, the card's space, delete one or a selection. One clicked is
copied here, then opens in the editor: played with its HUD, trimmed, HUD on or
off, and exported, re-encoded as H.264 or H.265 with the HUD
drawn in, and saved on this computer. The HUD is drawn by the receiver's own renderer (kestrel-gnd's LVGL
UI, compiled to WebAssembly in `export/hud/`); decoding and encoding use
WebCodecs, so it needs a recent Chrome, Edge or Safari; H.265 the browser
refuses (macOS, with any radio damage) is decoded by FFmpeg's decoder in
WebAssembly (`export/hevc/`, LGPL-2.1). The receiver's card is
read over its USB network (the VRX Pro: kestrel-gnd's web server at
192.168.3.1, from kestrel-gnd b02e3a57, some 14 MB/s). Design, formats and
limits: [docs/EXPORT.md](docs/EXPORT.md).

## Diagnostics

**Diagnostics** (`#diagnostics`) collects what a bug report needs into one
`.zip` saved on this computer: a receiver's logs of the last flights (kept on
its card while SYSTEM › Debug is on; over USB, or from the card's folder), the
connected unit's own logs (in its memory: its app's log, `fpvos-diag`'s report,
the kernel's log), screenshots of the receiver's screen taken there (the video
with the HUD over it) and this page's log. **Save a report**, under the page's
log, saves the same without the card. Serial numbers and network hardware
addresses are replaced by a short hash, recordings are never included, and
nothing is sent anywhere: [docs/LOGS.md](docs/LOGS.md).

## What the page checks

- Archives: `.zip` (zip64 too), `.xz`, `.gz`, `.tar` and any nesting; their
  integrity checks are verified. From an archive it picks the connected unit's
  image, the newest if there are several.
- Air images: board, payload CRC-32, sizes and partition bounds.
- Standard VRX stock images: layout, SHA-256 and the pinned VRX RSA key.
- fpvOS bundles: board, the bundle header and its SHA-256, checked again after
  reboot.
- Transfers: whole-file MD5 and an acknowledgment for every chunk; the unit's
  identity before upload and after reboot.
- After a flash, an fpvOS goggle gets this computer's time zone and country if
  its time zone is not set.

Cancel stops the transfer only before the install starts. Updates are not
atomic A/B swaps: keep power connected.

## Development

Static ES modules, no build step. Node 22+, Python 3, `xz`, `tar` and
Chrome/Chromium run the tests:

```sh
node --test test/*.test.mjs test/test.mjs
python3 tools/package-p1-recovery.py --check
python3 tools/package-p1-gnd-recovery.py --check
node test/browser-check.mjs
```

`CHROME` picks the browser. Stock-fixture checks are optional: `ASCENT_IMG`,
`VRX_IMG` (stock `Ascent_G_Gnd_17_5_8.img`) and `VENDOR_ZIP`. Hardware tools
(`test/flash-node.mjs`, `test/hardware-browser.mjs`) are explicit and not in
CI; keep their output under `.local/`. See [Architecture](docs/architecture.md)
for the device-module contract.

### The mod catalog

`tools/mods-list.json` is kept by hand: a line for each listed repository, with the versions we approved and the
SHA-256 of each one's zip:

```json
{ "repo": "you/your-mod", "level": "listed", "approved": { "1.0.0": "<the zip's SHA-256>" } }
```

Only approved versions are in the catalog, and the page offers no others. (`"official"` is for our own mods.
`"withdrawn": ["1.1.0"]` takes a version back, `"withdrawn": "all"` the whole mod; the line stays, so that the page can tell
who has it.) `mods/catalog.json`, which the page reads, is made from the list with the ModKit tools in kestrel-gnd (here
beside this folder). They check each version first, and name the new ones that wait for approval, with the line to paste:

```bash
cmake -S ../kestrel-gnd/modkit -B ../kestrel-gnd/build/modkit && cmake --build ../kestrel-gnd/build/modkit
node ../kestrel-gnd/modkit/tools/catalog.mjs --list tools/mods-list.json --out mods/catalog.json --check-cmd ../kestrel-gnd/build/modkit/modkit-check
```

A newer version of a game that comes with fpvOS is listed the same way, as `"official"`, from that game's own
repository (`homeRepo` in `mods/goggles.js`). The page offers it as an update to goggles whose fpvOS takes
one, and "Back to" its first version takes it off again.

It also puts each mod's picture, its `cover.jpg`, in `mods/pictures/`.

Commit the list, the catalog and the pictures; they go out with the page. How to approve a version, step by step:
`modkit/catalog/README.md` in kestrel-gnd.

To try the page's own code against the goggles' own (built here, on Linux, no goggles needed), and
any zips of mods or a folder of them put on as well:

```bash
KESTREL_GND=../kestrel-gnd node test/mods-goggle-check.mjs my-mod.zip
```

### Maps for mods

A mod says in its `mod.json` what can be placed for it. The goggles tell the page (`maps/MOD/WHICH`), and the Map
Editor offers it: from the mod's window in Mods, and under "Map for". Nothing of the mod runs in the page.

```json
"content": [{ "id": "arenas", "name": "ARENAS", "kind": "map",
  "fields": [{ "id": "waves", "name": "WAVES", "kind": "number", "from": 1, "to": 10, "default": 3 }],
  "items": [
    { "id": "turret", "name": "TURRET", "shape": "point", "most": 30, "height": [3, 40], "turns": true },
    { "id": "ring", "name": "RING", "shape": "gate", "size": [4, 10] },
    { "id": "patrol", "name": "PATROL", "shape": "path" },
    { "id": "safe", "name": "SAFE ZONE", "shape": "zone", "size": [5, 60], "least": 1, "most": 4 }] }]
```

A `point` is a place and a height, with a heading if it `turns`; a `gate` is flown through, in order; a
`path` is points joined in order; a `zone` is a circle from one height up to another. An item and the map can have
`fields` of kind `number`, `choice`, `switch` or `text`. What is not right is left out.

A map is JSON: metres from the take-off (x east, y north, z up) and compass degrees. Only its
`start` says where that is, and a map exported without its place has none. `courses/items.js` has both forms in full.

The goggles check a map again and keep it on their SD card (`fpvos/mod-content/MOD/WHICH/1.json`). The first one saved
is in use at once; another is picked with Use, or on the game's page in the goggles. It takes an fpvOS that names the page
`maps`: older ones have race courses only.

To try the page's own code against the goggles' own:

```bash
KESTREL_GND=../kestrel-gnd node test/maps-goggle-check.mjs
```

### Deploy

A push to `main` runs the tests and publishes it: GitHub Pages serves `main` at the
root (the live page) and the `next` branch at `/next/`, each on every push to it,
the `preview` tag at `/preview/` and the `alpha` tag at `/alpha/` (same origin, so the same browser permissions); every deploy
rebuilds them all.

```bash
git tag -f preview COMMIT && git push -f origin preview
```

```bash
git tag -f alpha COMMIT && git push -f origin alpha
```

`git push origin --delete preview` takes the preview down, and the same for
`alpha`. `/alpha/` is for a branch under test: it lists the fpvOS releases, and
first the files its commit names in `tools/alpha-firmware.json`, if it has one
(the format of `tools/preview-firmware.json`). The `github-pages` environment
must allow the `alpha` tag (Settings > Environments). A tagged commit publishes
with its own copy of the workflow: one from before `/alpha/` drops that page
until the workflow is run by hand from `main` (`gh workflow run pages.yml --ref main`).

`/next/` has a catalog of its own, from the `next` branch:
`tools/next-catalog.json`, `{"catalog": URL}`, for one kept elsewhere (a gist), or
`tools/next-firmware.json` for images listed ahead of the releases (with
`"link": true` they stay at their URLs, a gist's, and the site keeps no copy); with neither
it lists every release, as the live page does: newest first by version, each image
copied from its release page when the site is deployed (a browser cannot download it
from there), the VRX Pro's SD card linked on the release page itself. An image both
pages list is kept once, in the live page's folder (`tools/share-images.mjs`): a
GitHub Pages site holds 1 GB. Merging next into main leaves the live page's catalog
alone. The `github-pages` environment must allow the `next` branch.

The live page lists every fpvOS release, unless its commit has
`tools/live-catalog.json`. With `{"releases": []}` it publishes none and says
so; a test catalog (a gist's id in the catalog box) still installs. With
`{"catalog": "https://..."}` it offers that catalog instead, as another page's
`tools/<page>-catalog.json` does: a gist's `catalog.json` pinned to one revision
(`https://gist.githubusercontent.com/<user>/<id>/raw/<revision>/catalog.json`,
made with `tools/make-gist-catalog.mjs`), its images beside it.
To publish the releases again, delete that file on `main`.
Without that file, `tools/live-firmware.json` lists images ahead of the releases
(the format of `tools/preview-firmware.json`); with `"link": true` they stay at
their URLs, a gist's, and the site keeps no copy.

## License

GPLv3, as fpvOS ([LICENSE](LICENSE)). The Chakra Petch fonts in `fonts/` are
under the SIL Open Font License ([fonts/OFL.txt](fonts/OFL.txt)).
