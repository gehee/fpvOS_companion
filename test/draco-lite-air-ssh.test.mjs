// The Draco Lite Air's install over stock's USB network
// (stages/p1-ssh-bootstrap.js). Its stock shares the P1's USB id and the
// Pro Air's address (.98), and is told from both by its version: a unit
// chosen by mistake is named by what its stock says over SSH, wherever that
// answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadDracoLiteAirBootstrap, loadP1AirBootstrap, loadP1GndBootstrap, loadDracoBootstrap, loadDracoAirBootstrap, loadSteadyDigitalBootstrap, stageP1Installer, wrongStockOf,
  elsewhereOf, SshRefused, P1_SSH_SECRET, DRACO_AIR_SSH_SECRET, DRACO_LITE_AIR_SSH_SECRET, P1_SSH_BOARDS, P1_STOCK_NET_USB } from '../stages/p1-ssh-bootstrap.js';
import { wrongUnitNext } from '../install-flow.js';
import { preparationNamed, preparationsForUsb } from '../devices/index.js';
import { FPVOS_DRACO_LITE_AIR } from '../devices/fpvos-draco-lite-air.js';
import { P1_STOCK_USB } from '../transports/p1-hid.js';

const fetcher = async (url) => new Response(await fs.readFile(new URL(url)));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const LITE = { at: '192.168.3.98', product: 'P1_SKY', version: 'HGLRC_AirTurbo_V2.0.0B02', secret: DRACO_LITE_AIR_SSH_SECRET };
const LITE_TURBO = { ...LITE, version: 'HGLRC_TURBO_V2.0.0B01' };
const LITE_V210 = { ...LITE, at: '192.168.3.99', product: 'A1_SKY', version: 'HGLRC_AirTurbo_V2.1.0B01' };
const AIR = { at: '192.168.3.98', product: 'A1_SKY', version: 'SZ_AirPro_V2.0.0B02', secret: DRACO_AIR_SSH_SECRET };
const P1 = { at: '192.168.3.99', product: 'P1_SKY', version: '2.1.2.rel', secret: P1_SSH_SECRET };
const P1_OLD = { ...P1, at: '192.168.3.100', version: '1.0.44.rel' };
const GND = { at: '192.168.3.100', product: 'P1_GND_COMMON', version: '2.1.4.rel', secret: P1_SSH_SECRET };

// An app with stock `unit` on USB. As the real one does (desktop/src/policy.rs),
// it refuses a secret for any address that is not its own, before connecting.
const ALLOWED = { [P1_SSH_SECRET]: ['192.168.3.99', '192.168.3.100'], [DRACO_AIR_SSH_SECRET]: ['192.168.3.98', '192.168.3.99'], [DRACO_LITE_AIR_SSH_SECRET]: ['192.168.3.98', '192.168.3.99'] };
function appWith(unit, { secrets = Object.keys(ALLOWED), ssh = 3 } = {}) {
  const calls = [];
  return { calls, secrets, modules: { net: 1, ssh }, ssh: { exec: async (req) => {
    calls.push(req);
    const at = [req.link.remote, ...(req.link.others ?? [])].map((r) => r.join('.'));
    if (req.secret && !(secrets.includes(req.secret) && at.every((a) => ALLOWED[req.secret].includes(a)))) throw new Error(`The app's "${req.secret}" is not for that unit, address or user.`);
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

test('its installer loads, matches its manifest, and is for its board and its three stock versions', async () => {
  const a = await loadDracoLiteAirBootstrap({ fetcher });
  assert.equal(a.manifest.board_id, 1145123404);
  assert.equal(a.manifest.board, 'draco-lite-air');
  assert.equal(a.manifest.stock.product, null);
  assert.deepEqual(a.manifest.stock.versions, ['HGLRC_AirTurbo_V2.0.0B02', 'HGLRC_AirTurbo_V2.1.0B01', 'HGLRC_TURBO_V2.0.0B01']);
  assert.equal(a.staged, 'fpvos-update.xz');
  assert.equal(sha(a.binary.bytes), a.manifest.files['fpvos-update-draco-lite-air.xz'].sha256);
});

test('staged on the P1\'s USB id at its stock\'s own address, with its own secret, and nowhere else', async () => {
  for (const unit of [LITE, LITE_TURBO, LITE_V210]) {
    const app = appWith(unit);
    await stage(app, loadDracoLiteAirBootstrap, { secret: DRACO_LITE_AIR_SSH_SECRET });
    assert.equal(app.calls.length, 3);
    // the read-only check goes to the board's first address, carrying the rest;
    // the installer goes where the unit actually answered
    assert.deepEqual(app.calls[0].link.remote, [192, 168, 3, 98]);
    assert.deepEqual(app.calls[0].link.others ?? [], [[192, 168, 3, 99]]);
    for (const c of app.calls.slice(1)) {
      assert.deepEqual([c.link.vendorId, c.link.productId, c.link.remote], [P1_STOCK_NET_USB.vendorId, P1_STOCK_NET_USB.productId, unit.at.split('.').map(Number)]);
    }
    for (const c of app.calls) assert.equal(c.secret, DRACO_LITE_AIR_SSH_SECRET);
  }
});

test('another unit of that USB id chosen by mistake: named, nothing sent, and no bootloader steps', async () => {
  const lite = 'Draco Lite Air', air = 'Draco A2 Pro Air', gnd = 'your BETAFPV P1 ground unit (VR04 HD, VR04 HD Pro or P1 HD VRX)';
  for (const [unit, load, secret, text, named] of [
    [P1, loadDracoLiteAirBootstrap, DRACO_LITE_AIR_SSH_SECRET, 'This unit is a P1 Air, not a Draco Lite Air.', 'BETAFPV P1 Air'],
    [P1_OLD, loadDracoLiteAirBootstrap, DRACO_LITE_AIR_SSH_SECRET, 'This unit is a P1 Air, not a Draco Lite Air.', 'BETAFPV P1 Air'],
    [GND, loadDracoLiteAirBootstrap, DRACO_LITE_AIR_SSH_SECRET, 'This unit is a P1 ground unit, not a Draco Lite Air.', gnd],
    [AIR, loadDracoLiteAirBootstrap, DRACO_LITE_AIR_SSH_SECRET, 'This unit is a Draco A2 Pro Air, not a Draco Lite Air.', 'HGLRC Draco A2 Pro Air'],
    [LITE, loadDracoAirBootstrap, DRACO_AIR_SSH_SECRET, 'This unit is a P1 Air, not a Draco A2 Pro Air.', 'BETAFPV P1 Air'],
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

test('the P1 Air\'s product check alone cannot tell a lite air from a P1 air: the lite air answers on its own address, and the installer\'s board id is the guard', async () => {
  // the lite air's stock says P1_SKY as the P1 Air's does, so under a chosen
  // P1 Air the product check alone would take it for one; but the lite air
  // answers on .98, where the P1 Air never asks, so the install is refused
  // with nothing sent, and a bundle's board id refuses a mismatched installer
  const app = appWith(LITE);
  await assert.rejects(stage(app, loadP1AirBootstrap, { secret: P1_SSH_SECRET }), /did not answer SSH at 192\.168\.3\.99 or 192\.168\.3\.100/);
  assert.ok(app.calls.every((c) => !c.input), 'nothing was sent');
});

test('the name to choose is one Connect offers on that port', () => {
  const offered = preparationsForUsb(P1_STOCK_USB).map((c) => c.ui.name);
  for (const label of ['P1 Air', 'Draco A2 Pro Air', 'Draco Lite Air']) assert.ok(offered.includes(preparationNamed(label)), label);
});

test('the other unit\'s address is asked with a typed password too; one stock does not take is not the last', async () => {
  const app = appWith(P1, { secrets: [] }), exec = app.ssh.exec;
  app.ssh.exec = async (req) => { const r = await exec(req); if (req.password !== 'right') throw new Error('the unit did not accept the password'); return r; };
  await assert.rejects(stage(app, loadDracoLiteAirBootstrap, { password: 'wrong,right' }), (e) => e.wrongUnit?.is === 'P1 Air');
});

test('an app that does not let the other address be asked, or no answer there: refused as before (the bootloader steps)', async () => {
  // an app from before this unit: it has no secret for it, and the P1's own addresses go on working
  const old = appWith(LITE, { secrets: [P1_SSH_SECRET] });
  await assert.rejects(stage(old, loadP1AirBootstrap, { secret: P1_SSH_SECRET }), (e) => e instanceof SshRefused && /192\.168\.3\.99 or 192\.168\.3\.100/.test(e.message));
  assert.ok(old.calls.every((c) => c.secret === P1_SSH_SECRET && !JSON.stringify(c.link).includes('[192,168,3,98]')), 'the P1\'s secret offered to another address');
  const p1 = appWith(P1, { secrets: [P1_SSH_SECRET] });
  await stage(p1, loadP1AirBootstrap, { secret: P1_SSH_SECRET });
  assert.equal(p1.calls.length, 3);
  await assert.rejects(stage(appWith(null), loadDracoLiteAirBootstrap, { secret: DRACO_LITE_AIR_SSH_SECRET }), (e) => e instanceof SshRefused && /did not answer SSH at 192\.168\.3\.98/.test(e.message));
});

test('cancelled while the other address is asked: an AbortError, not another unit nor the bootloader steps', async () => {
  const stop = new AbortController(), app = appWith(null), exec = app.ssh.exec;
  app.ssh.exec = async (req) => { if (req.secret === P1_SSH_SECRET) stop.abort(); return exec(req); };
  await assert.rejects(stage(app, loadDracoLiteAirBootstrap, { secret: DRACO_LITE_AIR_SSH_SECRET }, stop.signal), { name: 'AbortError' });
});

test('its card says which camera it is for, and its recovery gets as long to come up as its restarts', () => {
  const { preparation, notices } = FPVOS_DRACO_LITE_AIR.meta;
  for (const text of [preparation.ui.confirm, preparation.ui.ask, notices.flash]) assert.match(text, /SC231AI.*OS04J10/, text);
  assert.equal(preparation.recoveryWait, FPVOS_DRACO_LITE_AIR.transport.timeouts.normalBoot);
});

test('elsewhere: only the same USB id\'s other addresses, with the secret of the unit there; none for units that share theirs', async () => {
  // the two air units own .98 and .99 between them, so only the P1's .100 is elsewhere
  assert.deepEqual(elsewhereOf('draco-lite-air'), [{ secret: P1_SSH_SECRET, remotes: [[192, 168, 3, 100]] }]);
  assert.deepEqual(elsewhereOf('draco-air'), [{ secret: P1_SSH_SECRET, remotes: [[192, 168, 3, 100]] }]);
  assert.deepEqual([elsewhereOf('draco'), elsewhereOf('skyzone-steadydigital'), elsewhereOf('none')], [[], [], []]);
  // each profile's secret is its board's
  for (const [load, board] of [[loadDracoBootstrap, 'draco'], [loadSteadyDigitalBootstrap, 'skyzone-steadydigital'], [loadP1AirBootstrap, 'p1-air'], [loadP1GndBootstrap, 'p1-gnd'], [loadDracoAirBootstrap, 'draco-air'], [loadDracoLiteAirBootstrap, 'draco-lite-air']]) {
    assert.equal((await load({ fetcher })).manifest.board, board);
    assert.ok(P1_SSH_BOARDS[board].secret, board);
  }
  assert.equal(wrongStockOf('p1-air', '2.1.2.rel', 'P1_SKY'), null);
  assert.equal(wrongStockOf('p1-air', 'x', 'UNKNOWN'), null);
  assert.equal(wrongStockOf('draco-air', 'HGLRC_VRXPro_V2.0.0B07', 'A1_GND'), null, 'a unit of the other USB id');
  assert.equal(wrongStockOf('draco-lite-air', 'HGLRC_AirTurbo_V2.0.0B02', 'P1_SKY'), null);
  assert.equal(wrongStockOf('draco-lite-air', 'HGLRC_AirTurbo_V2.1.0B01', 'A1_SKY'), null);
  assert.equal(wrongStockOf('draco-lite-air', 'HGLRC_TURBO_V2.0.0B01', 'P1_SKY'), null);
  assert.deepEqual(wrongStockOf('draco-lite-air', '2.1.2.rel', 'P1_SKY'), { is: 'P1 Air', chosen: 'Draco Lite Air', onStock: true });
  // the lite air says P1_SKY as the P1 Air's does, so the P1 Air's product
  // check alone takes it for one (as it takes a P1 AIO): its own address and
  // the installer's board id are the guards; under the Draco A2 Pro Air it is
  // told for a P1 Air, the first board whose product it shares
  assert.equal(wrongStockOf('p1-air', 'HGLRC_TURBO_V2.0.0B01', 'P1_SKY'), null);
  assert.deepEqual(wrongStockOf('draco-air', 'HGLRC_AirTurbo_V2.0.0B02', 'P1_SKY'), { is: 'P1 Air', chosen: 'Draco A2 Pro Air', onStock: true });
});