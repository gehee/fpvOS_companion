// The Draco A2 Pro Air's install over stock's USB network
// (stages/p1-ssh-bootstrap.js). Its stock has the P1's USB id; the purchased
// SZ build answers at .98 and every other surveyed release configures usb0 at
// .99, and every bootloader there is the same: a unit chosen by mistake is
// told by what its stock says over SSH, wherever that answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadDracoAirBootstrap, loadP1AirBootstrap, loadP1GndBootstrap, loadDracoBootstrap, loadSteadyDigitalBootstrap, stageP1Installer, wrongStockOf,
  elsewhereOf, SshRefused, P1_SSH_SECRET, DRACO_AIR_SSH_SECRET, P1_SSH_BOARDS, P1_STOCK_NET_USB } from '../stages/p1-ssh-bootstrap.js';
import { wrongUnitNext } from '../install-flow.js';
import { preparationNamed, preparationsForUsb } from '../devices/index.js';
import { FPVOS_DRACO_AIR } from '../devices/fpvos-draco-air.js';
import { P1_STOCK_USB } from '../transports/p1-hid.js';

const fetcher = async (url) => new Response(await fs.readFile(new URL(url)));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const AIR = { at: '192.168.3.98', product: 'A1_SKY', version: 'SZ_AirPro_V2.0.0B02', secret: DRACO_AIR_SSH_SECRET };
const AIR_V210 = { ...AIR, at: '192.168.3.99', version: 'HGLRC_AirPro_V2.1.0B04' };
const AIR_V1 = { ...AIR, at: '192.168.3.99', product: '-', version: 'HGL_AirPro_V1.0.0B02' };
const P1 = { at: '192.168.3.99', product: 'P1_SKY', version: '2.1.2.rel', secret: P1_SSH_SECRET };
const P1_OLD = { ...P1, at: '192.168.3.100', version: '1.0.44.rel' };
const GND = { at: '192.168.3.100', product: 'P1_GND_COMMON', version: '2.1.4.rel', secret: P1_SSH_SECRET };

// An app with stock `unit` on USB. As the real one does (desktop/src/policy.rs),
// it refuses a secret for any address that is not its own, before connecting.
const ALLOWED = { [P1_SSH_SECRET]: ['192.168.3.99', '192.168.3.100'], [DRACO_AIR_SSH_SECRET]: ['192.168.3.98', '192.168.3.99'] };
function appWith(unit, { secrets = Object.keys(ALLOWED), ssh = 3, allowed = ALLOWED } = {}) {
  const calls = [];
  return { calls, secrets, modules: { net: 1, ssh }, ssh: { exec: async (req) => {
    calls.push(req);
    const at = [req.link.remote, ...(req.link.others ?? [])].map((r) => r.join('.'));
    if (req.secret && !(secrets.includes(req.secret) && at.every((a) => (allowed[req.secret] ?? []).includes(a)))) throw new Error(`The app's "${req.secret}" is not for that unit, address or user.`);
    if (!at.includes(unit?.at)) throw new Error(`no answer from ${at.join(' or ')}:22`);
    // as the real app's network layer does: say which address the unit answered at
    if (unit?.at) req.onEvent?.({ remote: unit.at.split('.').map(Number) });
    if (/reboot/.test(req.command)) return { exitStatus: 0, text: '' };
    const stock = `STOCK ${unit.product} ${unit.version} V1.0\n`;
    if (/not this unit's stock firmware/.test(req.command) && !req.command.includes(`"${unit.product}"`)) return { exitStatus: 3, text: `${stock}REFUSED: not this unit's stock firmware\n` };
    return { exitStatus: 0, text: `${stock}CHECKED\n${req.input ? 'STAGED\n' : ''}` };
  } } };
}
const stage = async (app, load, auth, signal) => stageP1Installer({ app, auth, assets: await load({ fetcher }), signal, wait: async () => {} });

test('its installer loads, matches its manifest, and is for its board and its seven stock versions', async () => {
  const a = await loadDracoAirBootstrap({ fetcher });
  assert.equal(a.manifest.board_id, 1145123408);
  assert.equal(a.manifest.stock.product, null);
  assert.deepEqual(a.manifest.stock.versions, ['SZ_AirPro_V2.0.0B02', 'HGLRC_AirPro_V2.0.0B07', 'HGLRC_AirPro_V2.1.0B04', 'KAP_V2.0.0B05', 'KAP_V2.0.0B03', 'HGL_AirPro_V2.0.0B02', 'HGL_AirPro_V1.0.0B02']);
  assert.equal(a.staged, 'fpvos-update.xz');
  assert.equal(sha(a.binary.bytes), a.manifest.files['fpvos-update-draco-air.xz'].sha256);
});

test('staged on the P1\'s USB id at its stock\'s own address, with its own secret, and nowhere else', async () => {
  for (const unit of [AIR, AIR_V210, AIR_V1]) {
    const app = appWith(unit);
    await stage(app, loadDracoAirBootstrap, { secret: DRACO_AIR_SSH_SECRET });
    assert.equal(app.calls.length, 3);
    // the read-only check goes to the board's first address, carrying the rest;
    // the installer goes where the unit actually answered
    assert.deepEqual(app.calls[0].link.remote, [192, 168, 3, 98]);
    assert.deepEqual(app.calls[0].link.others ?? [], [[192, 168, 3, 99]]);
    for (const c of app.calls.slice(1)) {
      assert.deepEqual([c.link.vendorId, c.link.productId, c.link.remote], [P1_STOCK_NET_USB.vendorId, P1_STOCK_NET_USB.productId, unit.at.split('.').map(Number)]);
    }
    for (const c of app.calls) assert.equal(c.secret, DRACO_AIR_SSH_SECRET);
  }
});

test('another unit of that USB id chosen by mistake: named, nothing sent, and no bootloader steps', async () => {
  const air = 'HGLRC Draco A2 Pro Air', gnd = 'your BETAFPV P1 ground unit (VR04 HD, VR04 HD Pro or P1 HD VRX)';
  for (const [unit, load, secret, text, named] of [
    [P1, loadDracoAirBootstrap, DRACO_AIR_SSH_SECRET, 'This unit is a P1 Air, not a Draco A2 Pro Air.', 'BETAFPV P1 Air'],
    [P1_OLD, loadDracoAirBootstrap, DRACO_AIR_SSH_SECRET, 'This unit is a P1 Air, not a Draco A2 Pro Air.', 'BETAFPV P1 Air'],
    [GND, loadDracoAirBootstrap, DRACO_AIR_SSH_SECRET, 'This unit is a P1 ground unit, not a Draco A2 Pro Air.', gnd],
    [AIR, loadP1AirBootstrap, P1_SSH_SECRET, 'This unit is a Draco A2 Pro Air, not a P1 Air.', air],
    [AIR, loadP1GndBootstrap, P1_SSH_SECRET, 'This unit is a Draco A2 Pro Air, not a P1 ground unit.', air],
    [P1, loadP1GndBootstrap, P1_SSH_SECRET, 'This unit is a P1 Air, not a P1 ground unit.', 'BETAFPV P1 Air'],
    // the same address: said by the first check
    [GND, loadP1AirBootstrap, P1_SSH_SECRET, 'This unit is a P1 ground unit, not a P1 Air.', gnd],
  ]) for (const ssh of [2, 3]) {   // addresses in turn, and at once
    const app = appWith(unit, { ssh });
    await assert.rejects(stage(app, load, { secret }), (e) => {
      assert.ok(!(e instanceof SshRefused), 'a refusal would go on through the chosen unit\'s bootloader steps');
      assert.equal(e.message, `${text} Nothing was written to it.`);
      assert.equal(wrongUnitNext(e.wrongUnit, preparationNamed(e.wrongUnit.is)), `It is still on stock. Press Connect and choose ${named}.`);
      return true;
    }, `${unit.product} at ${unit.at}, ssh ${ssh}`);
    assert.ok(app.calls.every((c) => !c.input && !/reboot/.test(c.command)), 'the read-only check alone');
  }
});

test('the name to choose is one Connect offers on that port', () => {
  const offered = preparationsForUsb(P1_STOCK_USB).map((c) => c.ui.name);
  for (const label of ['P1 Air', 'Draco A2 Pro Air']) assert.ok(offered.includes(preparationNamed(label)), label);
});

test('the other unit\'s address is asked with a typed password too; one stock does not take is not the last', async () => {
  const app = appWith(P1, { secrets: [] }), exec = app.ssh.exec;
  app.ssh.exec = async (req) => { const r = await exec(req); if (req.password !== 'right') throw new Error('the unit did not accept the password'); return r; };
  await assert.rejects(stage(app, loadDracoAirBootstrap, { password: 'wrong,right' }), (e) => e.wrongUnit?.is === 'P1 Air');
});

test('a released app that allows this secret at .98 only: the wide request is refused, one address at a time stages the SZ unit', async () => {
  // Companion 1.2.10-preview's address list, as gehee simulated it: the
  // draco-air secret at .98 only, and it refuses the whole request when any
  // address in it is not allowed — the SZ B02 unit must still stage.
  const released = { [P1_SSH_SECRET]: ['192.168.3.99', '192.168.3.100'], [DRACO_AIR_SSH_SECRET]: ['192.168.3.98'] };
  const app = appWith(AIR, { ssh: 3, allowed: released });
  await stage(app, loadDracoAirBootstrap, { secret: DRACO_AIR_SSH_SECRET });
  const wide = app.calls.find((c) => (c.link.others ?? []).length);
  assert.ok(wide, "the board's addresses went in one request first");
  assert.ok(app.calls.some((c) => !c.input && !/reboot/.test(c.command) && !(c.link.others ?? []).length),
    'then the check went one address at a time');
  for (const c of app.calls.slice(-2)) assert.deepEqual(c.link.remote, [192, 168, 3, 98]);
});

test('a released app, .98 only: a unit slow to answer gets every try, and another unit chosen by mistake is still named', async () => {
  const released = { ...ALLOWED, [DRACO_AIR_SSH_SECRET]: ['192.168.3.98'] };
  for (const ssh of [2, 3]) {
    // its SSH not up yet for the first two tries
    const slow = appWith(AIR, { ssh, allowed: released }), exec = slow.ssh.exec;
    let silent = 2;
    slow.ssh.exec = async (req) => { const r = await exec(req); if (silent-- > 0) throw new Error('no answer from 192.168.3.98:22'); return r; };
    await stage(slow, loadDracoAirBootstrap, { secret: DRACO_AIR_SSH_SECRET });
    assert.ok(slow.calls.some((c) => c.input), 'staged');
    const refused = slow.calls.filter((c) => [c.link.remote, ...(c.link.others ?? [])].some((r) => r[3] === 99));
    assert.equal(refused.length, ssh === 3 ? 2 : 1, 'the refused address is not asked again');
    for (const unit of [P1, P1_OLD, GND]) {
      const app = appWith(unit, { ssh, allowed: released });
      await assert.rejects(stage(app, loadDracoAirBootstrap, { secret: DRACO_AIR_SSH_SECRET }), (e) => !(e instanceof SshRefused) && !!e.wrongUnit, `${unit.product} at ${unit.at}, ssh ${ssh}`);
      assert.ok(app.calls.every((c) => !c.input && !/reboot/.test(c.command)), 'the read-only check alone');
    }
    // a unit at .99 cannot be reached with this app: refused, and not taken for another
    await assert.rejects(stage(appWith(AIR_V210, { ssh, allowed: released }), loadDracoAirBootstrap, { secret: DRACO_AIR_SSH_SECRET }),
      (e) => e instanceof SshRefused && /did not answer SSH/.test(e.message));
  }
});

test('an app that does not let the other address be asked, or no answer there: refused as before (the bootloader steps)', async () => {
  // an app from before this unit: it has no secret for it, and the P1's own addresses go on working
  const old = appWith(AIR, { secrets: [P1_SSH_SECRET] });
  await assert.rejects(stage(old, loadP1AirBootstrap, { secret: P1_SSH_SECRET }), (e) => e instanceof SshRefused && /192\.168\.3\.99 or 192\.168\.3\.100/.test(e.message));
  assert.ok(old.calls.every((c) => c.secret === P1_SSH_SECRET && !JSON.stringify(c.link).includes('[192,168,3,98]')), 'the P1\'s secret offered to another address');
  const p1 = appWith(P1, { secrets: [P1_SSH_SECRET] });
  await stage(p1, loadP1AirBootstrap, { secret: P1_SSH_SECRET });
  assert.equal(p1.calls.length, 3);
  await assert.rejects(stage(appWith(null), loadDracoAirBootstrap, { secret: DRACO_AIR_SSH_SECRET }), (e) => e instanceof SshRefused && /did not answer SSH at 192\.168\.3\.98 or 192\.168\.3\.99/.test(e.message));
});

test('cancelled while the other address is asked: an AbortError, not another unit nor the bootloader steps', async () => {
  const stop = new AbortController(), app = appWith(null), exec = app.ssh.exec;
  app.ssh.exec = async (req) => { if (req.secret === P1_SSH_SECRET) stop.abort(); return exec(req); };
  await assert.rejects(stage(app, loadDracoAirBootstrap, { secret: DRACO_AIR_SSH_SECRET }, stop.signal), { name: 'AbortError' });
});

test('its card says which camera it is for, and its recovery gets as long to come up as its restarts', () => {
  const { preparation, notices } = FPVOS_DRACO_AIR.meta;
  for (const text of [preparation.ui.confirm, preparation.ui.ask, notices.flash]) assert.match(text, /A2 camera.*A1 camera/, text);
  assert.equal(preparation.recoveryWait, FPVOS_DRACO_AIR.transport.timeouts.normalBoot);
});

test('elsewhere: only the same USB id\'s other addresses, with the secret of the unit there; none for units that share theirs', async () => {
  assert.deepEqual(elsewhereOf('p1-air'), [{ secret: DRACO_AIR_SSH_SECRET, remotes: [[192, 168, 3, 98]] }]);
  assert.deepEqual(elsewhereOf('draco-air'), [{ secret: P1_SSH_SECRET, remotes: [[192, 168, 3, 100]] }]);
  assert.deepEqual([elsewhereOf('draco'), elsewhereOf('skyzone-steadydigital'), elsewhereOf('none')], [[], [], []]);
  // each profile's secret is its board's
  for (const [load, board] of [[loadDracoBootstrap, 'draco'], [loadSteadyDigitalBootstrap, 'skyzone-steadydigital'], [loadP1AirBootstrap, 'p1-air'], [loadP1GndBootstrap, 'p1-gnd'], [loadDracoAirBootstrap, 'draco-air']]) {
    assert.equal((await load({ fetcher })).manifest.board, board);
    assert.ok(P1_SSH_BOARDS[board].secret, board);
  }
  assert.equal(wrongStockOf('p1-air', '2.1.2.rel', 'P1_SKY'), null);
  assert.equal(wrongStockOf('p1-air', 'x', 'UNKNOWN'), null);
  assert.equal(wrongStockOf('draco-air', 'HGLRC_AirPro_V2.1.0B04', 'A1_SKY'), null);
  assert.equal(wrongStockOf('draco-air', 'KAP_V2.0.0B05', 'A1_SKY'), null);
  assert.equal(wrongStockOf('draco-air', 'HGL_AirPro_V1.0.0B02', '-'), null);
  assert.equal(wrongStockOf('draco-air', 'HGLRC_VRXPro_V2.0.0B07', 'A1_GND'), null, 'a unit of the other USB id');
});
