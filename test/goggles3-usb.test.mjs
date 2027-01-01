// The DJI Goggles 3 over WebUSB (transports/tinkerglass-usb.js), against made-up ones (goggles3-usb.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../transports/ascent.js';
import { TinkerGlassLink, LinkFrames, encodeLinkFrame, fields, number, string, bytes, hasTinkerGlass, STREAM_MAX } from '../transports/tinkerglass-usb.js';
import { FPVOS_GOGGLES3, gogglesPort, knownGoggles } from '../devices/fpvos-goggles3.js';
import { PROFILES, CONNECT_FILTERS } from '../devices/index.js';
import { readHudConfig, writeHudConfig, SIDES, SPOTS, DEFAULTS, spotKey } from '../hud-config.js';
import { Goggles3Usb } from './goggles3-usb.mjs';

const CONFIG = ['format: 1', ...SIDES.flatMap((side) => SPOTS.map((s) => `${spotKey(side, s.id)}: ${DEFAULTS[side][s.id]}`)),
  'fields.figure: voltage,current,speed,altitude', 'fields.track: cell,sag', 'fields.row: flight,receiver', ''].join('\n');
async function connected(opts) {
  const usb = new Goggles3Usb(A, { config: CONFIG, ...opts });
  const link = new TinkerGlassLink(gogglesPort(usb));
  await link.open();
  return { usb, link, session: FPVOS_GOGGLES3.transport.protocol.createSession(link, () => {}, FPVOS_GOGGLES3.transport) };
}

test('who they are, and the HUD read, changed and read back', async () => {
  const { usb, link, session } = await connected();
  assert.deepEqual(usb.claims, [10], 'the higher of the two: TinkerGlass\'s page takes the lower');
  assert.deepEqual(usb.hellos, [{ role: 1, protocol: 2, client: 'fpvos-companion' }]);
  const info = await session.deviceInfo();
  assert.ok(FPVOS_GOGGLES3.meta.identity.matches(info));
  assert.deepEqual(FPVOS_GOGGLES3.meta.describe(info), { model: 'DJI Goggles 3', fpvos: true, firmware: 'fpvOS 2027.1.beta1' });
  const read = await readHudConfig(session);
  const after = await writeHudConfig(session, read.values, { ...read.values, canopy_right_big: 'altitude' });
  assert.deepEqual(usb.sets, ['format: 1\ncanopy_right_big: altitude\n']);
  assert.equal(after.values.canopy_right_big, 'altitude');
  usb.opts.refuse = () => 'canopy_left_big does not take cell';
  await assert.rejects(writeHudConfig(session, after.values, { ...after.values, canopy_left_big: 'cell' }), /does not take cell/);
  await link.close();
  assert.equal(usb.streamsClosed, 1, 'the mod is told');
  assert.equal(usb.opened, false);
  assert.deepEqual([...new Set(usb.asked)], [37, 38], 'nothing but a stream opened and closed is asked of TinkerGlass');
});

test('the other interface when one is held; both held: said', async () => {
  const { usb, link } = await connected({ held: [10] });
  assert.deepEqual(usb.claims, [9]);
  await link.close();
  await assert.rejects(connected({ held: [9, 10] }), /Another program has the goggles/);
});

test('why it does not connect', async () => {
  await assert.rejects(connected({ mod: false }), /fpvOS is not running/);
  await assert.rejects(connected({ protocol: 1 }), /too old/);
  await assert.rejects(connected({ protocol: 3 }), /newer than this page/);
  const at = Date.now();
  const usb = new Goggles3Usb(A, { silent: true });
  await assert.rejects(new TinkerGlassLink(gogglesPort(usb)).open(), /does not answer/);
  assert.ok(Date.now() - at < 4500);
  assert.equal(usb.opened, false, 'free for the next try');
  const plain = new Goggles3Usb(A);
  plain.configurations[0].interfaces.splice(2);
  assert.equal(hasTinkerGlass(plain), false);
  await assert.rejects(new TinkerGlassLink(gogglesPort(plain)).open(), /TinkerGlass does not run/);
});

test('unplugged, or fpvOS stopped: the waiting request ends at once, and it opens again', async () => {
  for (const leave of ['unplug', 'end']) {
    const { usb, link, session } = await connected({ service: () => ({ data() {} }) });
    const asked = assert.rejects(session.request(A.CMD.GET_CONFIG, new Uint8Array(0), { timeoutMs: 20000 }), A.LinkLostError);
    await new Promise((r) => setTimeout(r, 20));
    usb[leave]();
    await asked;
    await link.closed;
    await assert.rejects(link.write(new Uint8Array(4)), A.LinkLostError);
    usb.present = true; usb.opts.service = null;
    await link.open();
    assert.ok((await session.deviceInfo()).name);
    await link.close();
  }
});

test('a long write is cut into frames, whole packets end with an empty one, and bytes come back in order', async () => {
  const got = [];
  const { usb, link } = await connected({ service: (send) => ({ data: (b) => { got.push(b.length); send(b); } }) });
  const back = [];
  link.onBytes = (b) => back.push(...b);
  const data = Uint8Array.from({ length: STREAM_MAX + 504 }, (_, i) => i * 7);
  await link.write(data);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, [STREAM_MAX, 504]);
  assert.equal(usb.zero, 1, '504 and the 8 before it are one whole packet');
  assert.deepEqual(Uint8Array.from(back), data);
  await link.close();
});

test('frames and messages: in pieces, several at once, and what is neither', () => {
  const r = new LinkFrames(), f = encodeLinkFrame(3, Uint8Array.of(1, 2, 3));
  assert.deepEqual([...f].flatMap((b) => r.push(Uint8Array.of(b))), [{ channel: 3, payload: Uint8Array.of(1, 2, 3) }]);
  assert.equal(r.push(Uint8Array.of(...f, ...f, 84)).length, 2);
  assert.equal(r.push(Uint8Array.of(1, 3, 1, 0, 0, 0, 0)).length, 0, 'byte 3 is not 0');
  r.push(Uint8Array.of(9, 9));
  assert.equal(r.push(f).length, 1, 'goes on after bytes that are no frame');
  assert.deepEqual(fields(Uint8Array.from([...number(1, 300), ...string(37, 'ab'), ...bytes(2, [])])), { 1: 300, 37: Uint8Array.of(97, 98), 2: new Uint8Array(0) });
  for (const bad of [[0x0a, 5, 1], [0x80], [0x0b], [0x08]]) assert.equal(fields(Uint8Array.from(bad)), null);
});

test('they are not among the serial units: a DJI port is never offered as one', async () => {
  assert.ok(!PROFILES.includes(FPVOS_GOGGLES3));
  assert.ok(!CONNECT_FILTERS.some((f) => f.usbVendorId === 0x2ca3));
  assert.equal(FPVOS_GOGGLES3.meta.installs, false);
  const usb = new Goggles3Usb(A), other = Object.assign(new Goggles3Usb(A), { vendorId: 1 });
  const known = await knownGoggles({ getDevices: async () => [usb, other] });
  assert.deepEqual(known, [gogglesPort(usb)]);
});
