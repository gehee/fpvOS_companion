// HGLRC Draco A2 Pro Air (AR9311 VTX) running the fpvOS update service
// (USB 1d6b:0104), either installed fpvOS or the clean RAM recovery. Same
// framing and service as the Draco GND's profile; the board reports hardware
// "DRACO_AIR_SKY" and serial "fpvos-draco-air" to FIND_DEVICE (fpvOS's
// br-external/package/fpvos-update/backends/draco-air/profile.json).
//
// A full fpvOS .fwu (board 1145123408) installs on the bank fpvOS's updater
// picks - the one already holding fpvOS, else the one not booted - and the
// other keeps what it holds, so a power cut still boots what it did before.
// Factory calibration, the environment and U-Boot are never written.
//
// A stock unit enumerates as an Artosyn Sirius composite gadget (1d6b:0101,
// the P1's own stock port; the purchased SZ build answers at 192.168.3.98 and
// every other surveyed release configures usb0 at 192.168.3.99), not on this
// service. Connect
// recognises that port and prepares the unit from the browser (the Sirius
// reboot packet into the U-Boot download gadget, then the fpvOS RAM recovery
// over WebHID - the same v2 bootloader the Draco GND uses, whose stock U-Boot
// carries the same fingerprint hashes); once it runs fpvOS or the clean
// recovery, this profile installs from there. The desktop app first tries
// fpvOS's installer over stock's USB network and SSH, as on the SteadyDigital
// and the Draco GND (stages/p1-ssh-bootstrap.js).
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL, deviceModeOf } from '../transports/ascent.js';
import { defineDevice, fpvosVersion } from './common.js';
import { FPVOS_PREPARE, FPVOS_TRANSFER, FPVOS_INSTALL, FPVOS_REBOOT_VERIFY } from '../stages/fpvos.js';
import { SEND_LOCATION } from '../stages/location.js';
import { enterDracoAirBootloader, prepareDracoAirRecovery, loadDracoAirRecovery, P1_STOCK_USB, P1_HID_FILTER } from '../stages/p1-bootstrap.js';
import { loadDracoAirBootstrap, stageP1Installer, DRACO_AIR_SSH_SECRET } from '../stages/p1-ssh-bootstrap.js';
import { parseFpvosBundle as parseBundle, bundleForBoard } from './fpvos-bundle.js';

export const parseFpvosBundle = (bytes) => parseBundle(bytes, {
  board: 1145123408, boardName: 'fpvOS HGLRC Draco Pro Air', maxSize: 16777216,
  // fpvOS's backends/draco-air/profile.json: kernel, device tree and the
  // squashfs root the unit mounts from flash (UBI in the installed bank), up
  // to 8 MiB.
  names: ['kernel.img', 'hglrc-draco-pro-air.dtb', 'rootfs.squashfs'],
  limits: [6291456, 61440, 8388608],
});

export const matchesFpvosDracoAir = (info) => info.name === 'fpvOS updater'
  && info.hardware === 'DRACO_AIR_SKY' && info.serial === 'fpvos-draco-air' && info.status === 0;

export const FPVOS_DRACO_AIR = defineDevice({
  meta: {
    // fpvOS and its recovery answer SSH here (root/root): fpvos-diag's report
    diagnostics: Object.freeze({ host: '192.168.2.1' }),
    id: 'fpvos-draco-air', name: 'HGLRC Draco A2 Pro Air · fpvOS',
    models: ['HGLRC Draco A2 Pro Air · Stock', 'HGLRC Draco A2 Pro Air · fpvOS'],
    // fpvOS's serial port, and in bridge mode (fpvOS_usb) the AR8030's boot ROM,
    // then the running chip, the serial port kept with the updater on it
    usb: [{ usbVendorId: 0x1d6b, usbProductId: 0x0104 }, { usbVendorId: 0x4152, usbProductId: 0x8030 },
      { usbVendorId: 0x1d6b, usbProductId: 0x8030 }],
    deviceVersion: () => null,
    // normal and bridge mode where the updater names its mode (fpvOS from
    // 2026.11 with fpvOS_usb); bridge lasts until the unit restarts
    deviceModes: (info) => deviceModeOf(info) !== null,
    // stock stays on the other bank: the updater's "stock" request selects it
    // and restarts (fpvos-update nand stock)
    stockReturn: 'bank',
    // the install picks a bank and leaves the other as it is; the recovery
    // install never writes the stock bank
    preparation: Object.freeze({ enterBootloader: enterDracoAirBootloader, loadRecovery: prepareDracoAirRecovery, loadAssets: loadDracoAirRecovery,
      ssh: Object.freeze({ loadAssets: loadDracoAirBootstrap, stage: stageP1Installer, secret: DRACO_AIR_SSH_SECRET,
        modules: Object.freeze({ net: 1, ssh: 1 }), passwordLabel: 'Stock\'s root password' }),
      serialFilter: P1_STOCK_USB, hidFilter: P1_HID_FILTER, stockVersions: Object.freeze(['2.1.2']),
      // found on the unit 2026-12-26: its stock U-Boot is the Draco GND's own
      // v2 loader (the same fingerprint hashes), so there is nothing to probe
      stockVersion: '2.1.2',
      // as normalBoot below: its recovery can take minutes to answer
      recoveryWait: 240000,
      // its recovery's short name for it (59 characters for the whole line: preparationNamed)
      calledBy: Object.freeze({ label: 'Draco Air', name: 'HGLRC Draco A2 Pro Air' }),
      ui: Object.freeze({ name: 'HGLRC Draco A2 Pro Air', title: 'Stock HGLRC Draco A2 Pro Air',
        confirm: 'This is an HGLRC Draco Pro Air with the A2 camera, on its stock firmware. fpvOS does not support the A1 camera yet: do not install it on a unit that has one.',
        ask: 'Prepare this unit in the browser and install fpvOS? Only for a unit with the A2 camera: the A1 camera is not supported yet. Keep external power connected throughout. Nothing is written to flash yet; the bootloader is checked first, and stock stays in its bank.',
        restart: '1. Restart stock Draco Air', load: '2. Load Draco Air recovery', serialName: 'Draco Air' }) }),
    describe: (info) => ({ model: 'HGLRC Draco A2 Pro Air', fpvos: true, firmware: fpvosVersion(info) }),
    identity: { matches: matchesFpvosDracoAir, normalMatches: (a, b) => matchesFpvosDracoAir(a) && matchesFpvosDracoAir(b) },
    image: { pattern: /\.fwu$/i, detect: (b) => bundleForBoard(b, 1145123408), parse: parseFpvosBundle,
      columns: ['Component', 'Size', 'Offset', 'Update flag'],
      checks: (p) => [['Bundle SHA-256', p.sha256 ?? ''], ['Operation', 'Install fpvOS']] },
    notices: { flash: 'Only for a unit with the A2 camera: the A1 camera is not supported yet. A stock unit is prepared from this page first (Connect, then the two steps in the Device panel); an fpvOS or clean-recovery unit installs directly. Keep external power connected throughout. The install writes the bank fpvOS\'s updater picks - the one already holding fpvOS, else the one not booted - and leaves the other as it is, so a power cut still boots what it did before; factory calibration, the environment and U-Boot are never written. Settings and pairing are preserved. Unsigned development firmware; keep a verified backup and a working U-Boot RAM recovery path.' },
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true,
    protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession, deviceMode: ASCENT_PROTOCOL.deviceMode }),
    timeouts: Object.freeze({ ...ASCENT_TRANSPORT.timeouts, connect: 30000, install: 15 * 60000,
      // fpvOS's Draco Air updater can leave the receiver silent for minutes
      // around its clean-mode reboot (tools/fpvos-update/client.py gives it
      // 180 s there); the reconnects after it get the same room here
      normalBoot: 240000 }) }),
  stages: { preflash: [FPVOS_PREPARE], flash: [FPVOS_TRANSFER, FPVOS_INSTALL], postflash: [FPVOS_REBOOT_VERIFY, SEND_LOCATION] },
});
