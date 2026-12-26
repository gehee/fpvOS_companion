// The SteadyDigital's install over stock's USB network
// (stages/p1-ssh-bootstrap.js, the P1's stage with the SteadyDigital's
// installer): its own USB id, address and secret, and the stock it takes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { loadP1AirBootstrap, loadP1GndBootstrap, loadSteadyDigitalBootstrap, checkCommand, stageCommand, stageP1Installer, SshRefused, loaderStockVersion,
  P1_SSH_SECRET, STEADYDIGITAL_SSH_SECRET, STEADYDIGITAL_STOCK_NET_USB } from '../stages/p1-ssh-bootstrap.js';
import { STEADYDIGITAL_STOCK_USB } from '../transports/p1-hid.js';
import { FPVOS_STEADYDIGITAL } from '../devices/fpvos-steadydigital.js';
import { FPVOS_P1_GND } from '../devices/fpvos-p1-gnd.js';

const fetcher = async (url) => new Response(await fs.readFile(new URL(url)));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const CLEAN = 'dc802e48d52086fdfb8c7681d1133d4ad790fc2d107b8259f478bb035dd3b132';
// a stock unit's own /usr/usrdata/sdk_version.json (SD10P_V2.0.0B03), as it is
const SDK = '{\n\t"hardware_version":     "V1.0",\n        "software_version":     "SD10P_V2.0.0B03",\n        "sequence_number":      "0.0.0.0",\n        "product_version":      "A1_GND"\n}\n';

test('the SteadyDigital installer loads, matches its manifest, and is for its board and stock', async (t) => {
  const a = await loadSteadyDigitalBootstrap({ fetcher });
  assert.equal(a.manifest.board, 'skyzone-steadydigital');
  assert.equal(a.manifest.board_id, 21316);
  assert.equal(a.manifest.stock.product, 'A1_GND');
  assert.deepEqual(a.manifest.stock.versions, ['SD10P_V2.0.0B03']);
  assert.equal(a.manifest.stock.start_clean_system_sha256['SD10P_V2.0.0B03'], CLEAN);
  assert.equal(sha(a.binary.bytes), a.manifest.files['fpvos-update-skyzone-steadydigital.xz'].sha256);
  // built from the commit it names, with what a run from stock's clean mode needs
  let elf;
  try { elf = execFileSync('xz', ['-dc'], { input: a.binary.bytes, maxBuffer: 1 << 23 }); }
  catch (e) { if (e.code === 'ENOENT') { t.skip('no xz on this computer'); return; } throw e; }
  assert.deepEqual([...elf.subarray(0, 4)], [0x7f, 0x45, 0x4c, 0x46]);
  const text = elf.toString('latin1');
  assert.ok(text.includes(`+g${a.manifest.source_commit.slice(0, 8)}`), 'the installer reports another commit');
  assert.ok(text.includes('fpvos-steadydigital') && !text.includes('fpvos-draco'), 'the USB serial of its board');
  assert.ok(text.includes('remount,size=75%') && text.includes('umount /tmp/sdcard'), 'room for a bundle, and a card let go of');
});

test('sent packed, with the launcher that unpacks it: room on the unit that had 1028 KB free', async () => {
  const a = await loadSteadyDigitalBootstrap({ fetcher });
  assert.equal(a.staged, 'fpvos-update.xz');
  assert.match(new TextDecoder().decode(a.launcher.bytes), /xz -dc "\$packed" >"\$work\/fpvos-update"/);
  const sh = stageCommand(a);
  assert.ok(Number(/-ge (\d+) \]/.exec(sh)[1]) < 640, 'KB needed on /usrdata');
  assert.ok(sh.includes('mv "$T/fpvos-update.xz" "$D/fpvos-update.xz"'));
  // an earlier try's files of either kind go first: the launcher takes a packed one before a plain one
  assert.ok(sh.includes('rm -rf "$T" "$D/fpvos-update" "$D/fpvos-update.xz" "$D/fpvos-bootstrap.sh"'));
  // the P1's go as they did
  for (const p1 of [await loadP1GndBootstrap({ fetcher }), await loadP1AirBootstrap({ fetcher })]) assert.equal(p1.staged, 'fpvos-update');
});

test('its profile takes the SSH path: its own secret and USB id, the bootloader steps kept', async () => {
  const prep = FPVOS_STEADYDIGITAL.meta.preparation;
  assert.equal(prep.ssh.secret, STEADYDIGITAL_SSH_SECRET);
  assert.notEqual(STEADYDIGITAL_SSH_SECRET, P1_SSH_SECRET);
  assert.deepEqual({ ...prep.ssh.modules }, { net: 1, ssh: 1 });
  assert.equal((await prep.ssh.loadAssets({ fetcher })).manifest.board, 'skyzone-steadydigital');
  // the USB network is on the unit its serial port is on
  assert.deepEqual([prep.ssh.usb.vendorId, prep.ssh.usb.productId], [STEADYDIGITAL_STOCK_USB.usbVendorId, STEADYDIGITAL_STOCK_USB.usbProductId]);
  assert.ok(prep.enterBootloader && prep.loadRecovery && prep.hidFilter);
  assert.equal(FPVOS_P1_GND.meta.preparation.ssh.usb, undefined, 'the P1\'s is the default');
  // its stock's version is no bootloader's: the preparation's own choice stays
  assert.equal(loaderStockVersion(prep, 'SD10P_V2.0.0B03'), prep.stockVersion);
});

// stock at `at` alone
function app(at, answers = {}, modules = { net: 1, ssh: 2 }) {
  const calls = [];
  return { calls, modules, ssh: { exec: async (req) => {
    calls.push(req);
    const tried = [req.link.remote, ...(modules.ssh >= 3 ? req.link.others ?? [] : [])].map((r) => r.join('.'));
    if (!tried.includes(at)) throw new Error(`no answer from ${tried.map((r) => `${r}:22`).join(' or ')} (is the unit on stock and plugged in?)`);
    req.onEvent?.({ link: 'Sirius', ...(modules.ssh >= 3 ? { remote: at.split('.').map(Number) } : {}) });
    if (/reboot/.test(req.command)) return { exitStatus: 0, text: '' };
    const stock = 'STOCK A1_GND SD10P_V2.0.0B03 V1.0\n';
    return req.input ? { exitStatus: 0, text: `${stock}CHECKED\nSTAGED\n` } : (answers.check ?? { exitStatus: 0, text: `${stock}CHECKED\n` });
  } } };
}
const stage = async (a, more = {}) => stageP1Installer({ app: a, auth: { secret: STEADYDIGITAL_SSH_SECRET }, assets: await loadSteadyDigitalBootstrap({ fetcher }), wait: async () => {}, ...more });

test('staged at 192.168.3.100 on 1d6b:0210, this computer on the same subnet, with its own secret', async () => {
  const a = app('192.168.3.100'), read = [];
  await stage(a, { onStock: (s) => read.push(s) });
  assert.equal(a.calls.length, 3, 'the check, the staging, the restart');
  for (const c of a.calls) {
    assert.deepEqual([c.link.vendorId, c.link.productId], [STEADYDIGITAL_STOCK_NET_USB.vendorId, STEADYDIGITAL_STOCK_NET_USB.productId]);
    assert.deepEqual(c.link.remote, [192, 168, 3, 100]);
    assert.equal(c.link.others, undefined, 'an app that tries one at a time is given one');
    assert.deepEqual(c.link.local, [...c.link.remote.slice(0, 3), 50]);
    assert.equal(c.secret, STEADYDIGITAL_SSH_SECRET);
  }
  assert.deepEqual(read, [{ product: 'A1_GND', version: 'SD10P_V2.0.0B03', hardware: 'V1.0', address: '192.168.3.100' }]);
});

test('at either address: in turn in an app with ssh 2, both at once with ssh 3; the one that answers gets the installer', async () => {
  for (const at of ['192.168.3.100', '192.168.3.99']) {
    const tried = (a) => a.calls.map((c) => [c.link.remote, ...(c.link.others ?? [])].map((r) => r[3]).join('+'));
    const last = at.split('.')[3];
    const old = app(at), now = app(at, {}, { net: 1, ssh: 3 }), read = [], said = [];
    await stage(old);
    assert.deepEqual(tried(old), [...(last === '99' ? ['100', '99'] : ['100']), last, last]);
    await stage(now, { onStock: (s) => read.push(s.address), status: (t) => said.push(t) });
    assert.deepEqual(tried(now), ['100+99', last, last], 'one check on both, then the one that answered');
    assert.deepEqual(read, [at]);
    assert.ok(said[0].includes('192.168.3.100 or 192.168.3.99'), said[0]);
  }
  const none = app('nowhere', {}, { net: 1, ssh: 3 });
  await assert.rejects(stage(none), (e) => e instanceof SshRefused && /192\.168\.3\.100 or 192\.168\.3\.99/.test(e.message));
  assert.equal(none.calls.length, 3, 'three tries, each on both');
});

test('no answer, or stock refusing: SshRefused, so the bootloader steps', async () => {
  await assert.rejects(stage(app('nowhere')), (e) => e instanceof SshRefused && /192\.168\.3\.100 or 192\.168\.3\.99/.test(e.message));
  await assert.rejects(stage(app('192.168.3.99', { check: { exitStatus: 3, text: 'STOCK A1_GND SD10P_V2.0.1B01 V1.0\nREFUSED: stock version not tested for this install: SD10P_V2.0.1B01\n' } })),
    (e) => e instanceof SshRefused && /SD10P_V2\.0\.1B01/.test(e.message));
});

// The check's own first lines, run by a real shell on a unit's version file.
function verdict(assets, sdk) {
  const lines = checkCommand(assets).split('\n'), to = lines.findIndex((l) => l.includes('stock version not tested'));
  const script = ['refuse() { echo "REFUSED: $*"; exit 3; }', `cat() { printf '%s' '${sdk}'; }`,
    ...lines.slice(lines.findIndex((l) => l.startsWith('V=$(cat')), to + 1), 'echo TAKEN'].join('\n');
  try { return execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8' }).trim(); } catch (e) { return String(e.stdout).trim(); }
}

test('each installer takes its own stock and no other unit\'s', async () => {
  const sd = await loadSteadyDigitalBootstrap({ fetcher }), gnd = await loadP1GndBootstrap({ fetcher }), air = await loadP1AirBootstrap({ fetcher });
  assert.equal(verdict(sd, SDK), 'STOCK A1_GND SD10P_V2.0.0B03 V1.0\nTAKEN');
  assert.match(verdict(sd, SDK.replace('SD10P_V2.0.0B03', 'SD10P_V2.0.0B04')), /REFUSED: stock version not tested for this install: SD10P_V2\.0\.0B04$/);
  assert.match(verdict(sd, SDK.replace('A1_GND', 'P1_GND_COMMON')), /REFUSED: not this unit's stock firmware \(A1_GND\)$/);
  for (const p1 of [gnd, air]) assert.match(verdict(p1, SDK), /REFUSED: not this unit's stock firmware/);
  assert.ok(stageCommand(sd).includes(sd.binary.sha256));
});
