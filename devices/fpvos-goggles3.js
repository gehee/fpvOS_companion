// DJI Goggles 3 with fpvOS as a TinkerGlass mod (fpvOS's ./build.sh
// dji-goggles-3). Reached over WebUSB (transports/tinkerglass-usb.js), not a
// serial port, so it is not among PROFILES: its USB id must not be offered in
// the serial chooser, where a DJI unit's own port is no fpvOS port.
//
// This page sets what fpvOS keeps there and nothing else. It installs
// nothing on the goggles: TinkerGlass does, and DJI's firmware is never this
// page's. The mod answers FIND_DEVICE, GET_CONFIG and SET_CONFIG only.
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL } from '../transports/ascent.js';
import { hasTinkerGlass } from '../transports/tinkerglass-usb.js';
import { defineDevice, fpvosVersion } from './common.js';

export const matchesFpvosGoggles3 = (info) => info.name === 'fpvOS mod' && info.hardware === 'DJI_GOGGLES_3' && info.status === 0;

export const FPVOS_GOGGLES3 = defineDevice({
  meta: {
    id: 'fpvos-goggles3', name: 'DJI Goggles 3 · fpvOS', models: ['DJI Goggles 3 · fpvOS'],
    ground: true,
    settingsOnly: true,   // its settings and no more: no Gallery, Diagnostics, clock or install from here
    usb: [], webusb: true,
    deviceVersion: () => null,
    describe: (info) => ({ model: 'DJI Goggles 3', fpvos: true, firmware: fpvosVersion(info) }),
    identity: { matches: matchesFpvosGoggles3, normalMatches: (a, b) => matchesFpvosGoggles3(a) && matchesFpvosGoggles3(b) },
    installs: false,
    image: { pattern: /(?!)/, detect: () => false, parse: async () => ({ errors: ['This page installs nothing on these goggles.'] }), columns: [], checks: () => [] },
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true, protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession }) }),
  stages: { preflash: [], flash: [], postflash: [] },
});

// The goggles as Connect handles them, beside the serial ports.
// The same object for the same goggles.
const ports = new WeakMap();
export function gogglesPort(device) {
  if (!ports.has(device)) ports.set(device, { webusb: true, device, getInfo: () => ({ usbVendorId: device.vendorId, usbProductId: device.productId }) });
  return ports.get(device);
}
// Those this page was allowed before that have TinkerGlass on USB now.
export const knownGoggles = async (usb = globalThis.navigator?.usb) => (await usb?.getDevices().catch(() => []) ?? []).filter(hasTinkerGlass).map(gogglesPort);
