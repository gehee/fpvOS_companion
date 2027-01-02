// The Draco's install over stock's USB network (stages/p1-ssh-bootstrap.js):
// the SteadyDigital's way, with its own installer and stock version; and the
// two units, on one USB id, told apart by the version stock gives over SSH.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { loadDracoBootstrap, loadSteadyDigitalBootstrap, checkCommand, stageCommand, stageP1Installer, wrongStockOf, SshRefused,
  DRACO_SSH_SECRET, STEADYDIGITAL_SSH_SECRET, DRACO_STOCK_NET_USB, P1_SSH_BOARDS } from '../stages/p1-ssh-bootstrap.js';
import { DRACO_STOCK_USB } from '../transports/p1-hid.js';
import { wrongUnitNext } from '../install-flow.js';
import { preparationNamed } from '../devices/index.js';
import { FPVOS_DRACO } from '../devices/fpvos-draco.js';

const fetcher = async (url) => new Response(await fs.readFile(new URL(url)));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const B07 = 'HGLRC_VRXPro_V2.0.0B07';
// The five official HGLRC builds for the goggle: HGLRC's own packages, 2025-12 to 2026-06
const FIVE = ['HGL_GndPro_V2.0.0B02', 'HGLRC_PRO_V2.0.0B03',
  'HGLRC_VRXPro_V2.0.0B04', 'HGLRC_VRXPro_V2.0.0B05', B07];
// HGLRC's V2.0.0B03 ground package's sdk_version.json: every official GND build names the product
const sdk = (version) => `{\n\t"hardware_version":     "V1.0",\n        "software_version":     "${version}",\n        "sequence_number":      "0.0.0.0",\n        "product_version":      "A1_GND"\n}\n`;

test('the Draco installer loads, matches its manifest, and is for its board and the five stock builds', async (t) => {
  const a = await loadDracoBootstrap({ fetcher });
  assert.equal(a.manifest.board, 'draco');
  assert.equal(a.manifest.board_id, 1146241871);
  assert.deepEqual(a.manifest.stock.versions, FIVE);
  assert.equal(a.staged, 'fpvos-update.xz');
  assert.equal(sha(a.binary.bytes), a.manifest.files['fpvos-update-draco.xz'].sha256);
  // the launcher is the SteadyDigital's, byte for byte
  assert.equal(a.launcher.sha256, (await loadSteadyDigitalBootstrap({ fetcher })).launcher.sha256);
  let elf;
  try { elf = execFileSync('xz', ['-dc'], { input: a.binary.bytes, maxBuffer: 1 << 23 }); }
  catch (e) { if (e.code === 'ENOENT') { t.skip('no xz on this computer'); return; } throw e; }
  const text = elf.toString('latin1');
  // a build between releases reports its commit; a release's (the manifest names it), that name and no commit
  if (a.manifest.release) assert.ok(text.includes(`\n${a.manifest.release}\n`) && !/\d\+g[0-9a-f]{7}/.test(text), 'the installer reports another version');
  else assert.ok(text.includes(`+g${a.manifest.source_commit.slice(0, 8)}`), 'the installer reports another commit');
  // the stocks it runs on, checked again on the unit, and its board's USB serial
  for (const v of FIVE) assert.ok(text.includes(v), `the installer does not know ${v}`);
  assert.ok(!text.includes('HGL_AirPro_V1.0.0B02'), 'the installer still knows the dropped V1 image');
  assert.ok(text.includes('fpvos-draco') && !text.includes('fpvos-steadydigital'));
});

test('its profile takes the SSH path, and is a receiver\'s', () => {
  const { meta } = FPVOS_DRACO, { ssh } = meta.preparation;
  assert.equal(meta.ground, true);
  assert.equal(ssh.secret, DRACO_SSH_SECRET);
  assert.notEqual(DRACO_SSH_SECRET, STEADYDIGITAL_SSH_SECRET);
  assert.deepEqual([ssh.usb.vendorId, ssh.usb.productId], [DRACO_STOCK_USB.usbVendorId, DRACO_STOCK_USB.usbProductId]);
  assert.ok(meta.preparation.enterBootloader && meta.preparation.loadRecovery, 'the bootloader steps stay');
});

function verdict(assets, file) {
  const lines = checkCommand(assets).split('\n'), to = lines.findIndex((l) => l.includes('stock version not tested'));
  const script = ['refuse() { echo "REFUSED: $*"; exit 3; }', `cat() { printf '%s' '${file}'; }`,
    ...lines.slice(lines.findIndex((l) => l.startsWith('V=$(cat')), to + 1), 'echo TAKEN'].join('\n');
  try { return execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8' }).trim(); } catch (e) { return String(e.stdout).trim(); }
}

test('it takes all five official builds, and no other version', async () => {
  const draco = await loadDracoBootstrap({ fetcher }), sd = await loadSteadyDigitalBootstrap({ fetcher });
  for (const v of FIVE) {
    assert.equal(verdict(draco, sdk(v)), `STOCK A1_GND ${v} V1.0\nTAKEN`, v);
  }
  for (const v of ['HGL_GndPro_V1.0.0B02', 'SD10P_V2.0.0B03', `${B07}1`]) {
    assert.match(verdict(draco, sdk(v)), new RegExp(`REFUSED: stock version not tested for this install: ${v.replaceAll('.', '\\.')}$`));
  }
  assert.match(verdict(sd, sdk(B07)), /REFUSED: stock version not tested/);
  assert.ok(stageCommand(draco).includes('[ "$(sha256sum /etc/init.d/start_clean_system.sh'));
});

const running = (version) => {
  const calls = [];
  return { calls, ssh: { exec: async (req) => {
    calls.push(req);
    if (/reboot/.test(req.command)) return { exitStatus: 0, text: '' };
    const stock = `STOCK A1_GND ${version} V1.0\n`;
    if (!req.command.includes(`"${version}"`)) return { exitStatus: 3, text: `${stock}REFUSED: stock version not tested for this install: ${version}\n` };
    return { exitStatus: 0, text: `${stock}CHECKED\n${req.input ? 'STAGED\n' : ''}` };
  } } };
};
const stage = async (app, load, secret) => stageP1Installer({ app, auth: { secret }, assets: await load({ fetcher }), wait: async () => {} });

test('staged at 192.168.3.99 on 1d6b:0210 with its own secret', async () => {
  const app = running(B07);
  await stage(app, loadDracoBootstrap, DRACO_SSH_SECRET);
  assert.equal(app.calls.length, 3);
  for (const c of app.calls) {
    assert.deepEqual([c.link.vendorId, c.link.productId, c.link.remote], [DRACO_STOCK_NET_USB.vendorId, DRACO_STOCK_NET_USB.productId, [192, 168, 3, 99]]);
    assert.equal(c.secret, DRACO_SSH_SECRET);
  }
});

test('the other unit chosen by mistake: named, nothing sent, and no bootloader steps', async () => {
  for (const [version, load, secret, is, chosen, named] of [
    ['SD10P_V2.0.0B03', loadDracoBootstrap, DRACO_SSH_SECRET, 'SteadyDigital', 'Draco', 'Skyzone SteadyDigital'],
    ['SD10P_V2.0.1B01', loadDracoBootstrap, DRACO_SSH_SECRET, 'SteadyDigital', 'Draco', 'Skyzone SteadyDigital'],
    [B07, loadSteadyDigitalBootstrap, STEADYDIGITAL_SSH_SECRET, 'Draco', 'SteadyDigital', 'HGLRC Draco'],
    ['HGLRC_PRO_V2.0.0B03', loadSteadyDigitalBootstrap, STEADYDIGITAL_SSH_SECRET, 'Draco', 'SteadyDigital', 'HGLRC Draco'],
  ]) {
    const app = running(version);
    await assert.rejects(stage(app, load, secret), (e) => {
      assert.ok(!(e instanceof SshRefused), 'a refusal would go on through this unit\'s bootloader steps');
      assert.equal(e.message, `This unit is a ${is}, not a ${chosen}. Nothing was written to it.`);
      assert.equal(wrongUnitNext(e.wrongUnit, preparationNamed(is)), `It is still on stock. Press Connect and choose ${named}.`);
      return true;
    }, version);
    assert.ok(app.calls.length === 1 && !app.calls[0].input, 'the read-only check alone');
  }
});

test('a version neither unit is known by is refused as before (the bootloader steps), a P1\'s never compared', async () => {
  await assert.rejects(stage(running('HGLRC_VRXPro_V2.0.0B08'), loadDracoBootstrap, DRACO_SSH_SECRET), (e) => e instanceof SshRefused && /B08/.test(e.message));
  await assert.rejects(stage(running('A2_V3.0'), loadDracoBootstrap, DRACO_SSH_SECRET), SshRefused);
  assert.equal(wrongStockOf('p1-gnd', B07), null);
  assert.equal(wrongStockOf('draco', ''), null);
  // one pattern each on a shared USB id
  const shared = Object.values(P1_SSH_BOARDS).filter((b) => b.usb);
  for (const v of [B07, 'SD10P_V2.0.0B03']) assert.equal(shared.filter((b) => b.stockIs.test(v)).length, 1, v);
});
