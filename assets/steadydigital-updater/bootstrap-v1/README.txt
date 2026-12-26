SteadyDigital installer for the install over stock's USB network (desktop app)

fpvos-update-skyzone-steadydigital.xz and bootstrap.sh are fpvOS's SteadyDigital
updater and its stock clean-mode launcher, built from the fpvOS commit in
manifest.json (skyzone-steadydigital-flash: fpvos-update-skyzone-steadydigital.xz,
fpvos-skyzone-steadydigital-bootstrap.sh). stages/p1-ssh-bootstrap.js pins
manifest.json by SHA-256 and the files by the manifest, stages them on stock
A1_GND SD10P_V2.0.0B03 over SSH and sets stock's one-shot clean flag; the
launcher unpacks the updater in RAM (stock can leave less room on /usrdata
than the whole updater needs: 1028 KB on one unit), and it then comes up on USB as the recovery does. The executable embeds
BusyBox (GPLv2, ../../p1-gnd-updater/COPYING); its source is the pinned fpvOS
commit. To update: a new directory, a new manifest, a new pin.
