Draco installer for the install over stock's USB network (desktop app)

NOT YET RUN ON A DRACO. The SteadyDigital's, the same installer for the same
stock system, ran on hardware 2026-12-21.

fpvos-update-draco.xz and bootstrap.sh are fpvOS's Draco updater and its stock
clean-mode launcher, built from the fpvOS commit in manifest.json (draco:
fpvos-update-draco.xz, fpvos-draco-bootstrap.sh). stages/p1-ssh-bootstrap.js
pins manifest.json by SHA-256 and the files by the manifest, stages them on
stock HGLRC_VRXPro_V2.0.0B07 over SSH and sets stock's one-shot clean flag; the
launcher unpacks the updater in RAM, and it then comes up on USB as the recovery
does. The executable embeds BusyBox (GPLv2, ../COPYING); its source is the
pinned fpvOS commit. To update: a new directory, a new manifest, a new pin.

What stock B07 is expected to have was read from HGLRC's own packages, V1.0.0B02
and V2.0.0B03 of the ground unit: 192.168.3.99, dropbear, and start_clean_system.sh
with the SHA-256 in the manifest. A unit where any of it differs is refused before
anything is written, and the page goes on through the bootloader.
