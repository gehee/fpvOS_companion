// The desktop app's install over stock's USB network for a stock P1 ground
// unit (stages/p1-ssh-bootstrap.js, app.js sshInstaller): the real page
// and desktop-shim.js in headless Chrome, against a fake macOS app whose
// ssh_exec answers as stock would.
//   - staged: the installer goes as the command's input with the app's
//     secret, the unit is told to restart, the bootloader is never used (its
//     step hidden), and the install goes on at the installer's port
//     (1d6b:0104); one another program holds is said on the card
//   - stock refuses (an untested version): nothing restarted over SSH, the
//     bootloader steps instead
//   - an app with no built-in password (a development build): the card asks
//     for it; left empty, the bootloader steps
//   - what comes up says its flash is another unit's (a recovery loaded on a
//     unit it is not for): the install stops at that step, with the unit to
//     choose, and nothing is sent to it
//
//   - a stock SteadyDigital (1d6b:0210): its own installer, secret, USB id and
//     address; an app that does not open that id goes by the bootloader, with
//     nothing about SSH on the card
//
//   - a report (app.js reportParts, report/sources.js): with no unit on a
//     serial port, a receiver's own logs are read over fpvOS's SSH at the
//     address its card is read at, by the page's fixed commands;
//     an app that does not list that address is not asked
//
//   CHROME=/path/to/chrome node test/desktop-ssh-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './browser-harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-ssh-check-'));
const fwu = path.join(out, 'p1-gnd.fwu');
fs.writeFileSync(fwu, new Uint8Array(64));

const SIRIUS = { path: '/dev/cu.usbmodem1101', usbVendorId: 0x1d6b, usbProductId: 0x0101, serialNumber: '', product: 'Sirius', manufacturer: '' };
const STEADY = { ...SIRIUS, usbProductId: 0x0210 };
const FPVOS = { path: '/dev/cu.usbmodem3101', usbVendorId: 0x1d6b, usbProductId: 0x0104, serialNumber: 'fpvos-p1-gnd', product: 'P1 ground unit - fpvOS [bootstrap]', manufacturer: 'fpvOS' };

// A Mac with a stock P1 ground unit. sessionStorage 'fake': { secrets, answer }
// (answer: the staging command's last line). After the restart command the
// stock port goes and the installer's comes.
const FAKE_APP = `(() => {
  const fake = JSON.parse(sessionStorage.getItem('fake') ?? '{}');
  Object.defineProperty(globalThis, 'FPVOS_DESKTOP', { value: Object.freeze({ version: '1.2.7', os: fake.os ?? 'macos',
    modules: { serial: 1, usb: 1, driver: 1, net: 1, ssh: fake.ssh ?? 2 }, usb: [{ vendorId: 0x1d6b, productId: 0x0100 }], net: fake.net ?? [{ vendorId: 0x1d6b, productId: 0x0101 }, { vendorId: 0x1d6b, productId: 0x0210 }], secrets: fake.secrets ?? [],
    ...(fake.systemSsh ? { systemSsh: fake.systemSsh } : {}) }) });
  const calls = window.__calls = [], execs = window.__execs = [], blobs = new Map();
  window.__ports = [fake.steady ? ${JSON.stringify(STEADY)} : ${JSON.stringify(SIRIUS)}];
  window.__TAURI__ = { core: { Channel: class { onmessage = null; }, invoke: async (cmd, args) => {
    calls.push(cmd);
    switch (cmd) {
      case 'serial_list': return window.__ports;
      case 'usb_ready': return null;
      // Windows: WinUSB on stock's USB network (fake.driver: what the app says)
      case 'driver_prepare': window.__driver = [args.vendorId, args.productId]; return fake.driver ?? { installed: true, present: true };
      case 'usb_list': return [];
      case 'blob_put': { const id = blobs.size + 1; blobs.set(id, args.length ?? args.byteLength ?? 0); return id; }
      case 'ssh_exec': {
        const e = args.exec;
        // fpvOS's own SSH, on the computer's network (fake.fpvos: a receiver there, answering a report's commands)
        if (e.system) {
          execs.push({ command: e.command, user: e.user, password: e.password, system: e.system.host.join('.') + ':' + e.system.port });
          if (!fake.fpvos) throw 'no answer from ' + e.system.host.join('.') + ':22';
          if (/fpvos-version/.test(e.command)) return { exitStatus: 0, text: '2026.12.alpha9\\n' };
          if (/^fpvos-diag/.test(e.command)) return { exitStatus: 0, text: '===== fpvos-diag =====\\nmodel: a fake receiver\\n' };
          if (/^dmesg/.test(e.command)) return { exitStatus: 0, text: '[    0.000000] Booting Linux\\n' };
          if (/kestrel-gnd\\/current\\.log/.test(e.command)) return { exitStatus: 0, text: 'kestrel: started\\n' };
          return { exitStatus: 3, text: '' };
        }
        execs.push({ command: e.command, user: e.user, secret: e.secret, password: e.password, remote: e.link?.remote, others: e.link?.others, usb: e.link?.productId, input: args.input ? blobs.get(args.input) : 0 });
        // ssh 3: the last of the addresses given is the one that answers
        if (fake.ssh >= 3) args.onEvent.onmessage?.({ link: 'fake', remote: e.link.others?.at(-1) ?? e.link.remote });
        args.onEvent.onmessage?.({ hostKey: 'fake' });
        if (/reboot/.test(e.command) && fake.reboot) throw fake.reboot;   // the link gone since the staging
        if (/reboot/.test(e.command)) { window.__ports = []; setTimeout(() => { window.__ports = [${JSON.stringify(FPVOS)}]; }, 300); return { exitStatus: 0, text: '' }; }
        if (/echo UNSTAGED/.test(e.command)) return { exitStatus: 0, text: 'UNSTAGED\\n' };
        // fake.hold: the upload under way until the check lets it end
        if (args.input && fake.hold) await new Promise((r) => { window.__uploaded = r; });
        // the check (no input), then the staging (the installer as input);
        // a P1 Air answers at its first address (2.x: .99), as a ground unit at .100
        const last = fake.answer ?? 'STAGED', stock = 'STOCK ' + (fake.stock ? fake.stock : /HGLRC_VRXPro/.test(e.command) ? 'A1_GND HGLRC_VRXPro_V2.0.0B07 V1.0' : /A1_GND/.test(e.command) ? 'A1_GND SD10P_V2.0.0B03 V1.0' : /P1_SKY/.test(e.command) ? 'P1_SKY 2.1.2.rel V1.0' : 'P1_GND_COMMON 2.1.4.rel -') + '\\n';
        if (/^REFUSED/.test(last)) return { exitStatus: 3, text: stock + last + '\\n' };
        if (!args.input) return { exitStatus: 0, text: stock + 'CHECKED\\n' };
        return { exitStatus: last === 'STAGED' ? 0 : 3, text: stock + 'CHECKED\\n' + last + '\\n' };
      }
      // fake.installer: the detail the installer's port answers FIND_DEVICE
      // with (an fpvOS updater on a P1 ground unit); busy without it
      case 'serial_open': if (!fake.installer) throw 'the fake port is busy'; window.__installer = { onData: args.onData, asked: [] }; return 7;
      case 'serial_write': {
        const A = await import('/transports/ascent.js'), port = window.__installer;
        port.parser = port.parser || new A.FrameParser({ maxPayload: 1 << 20 });
        for (const f of port.parser.push(new Uint8Array(args))) {
          port.asked.push(A.cmdName(f.cmd));
          if (f.cmd !== A.CMD.FIND_DEVICE) continue;
          const p = new Uint8Array(300), put = (at, text) => p.set(new TextEncoder().encode(text), at);
          new DataView(p.buffer).setInt32(0, 1 << 20, true);
          put(4, '2026.12.alpha10'); put(36, 'fpvOS updater'); put(168, 'fpvos-p1-gnd'); put(200, 'P1_GND'); put(236, fake.installer);
          port.onData.onmessage?.(Array.from(A.encodeFrame({ cmd: f.cmd, seq: f.seq, payload: p, type: 2 })));
        }
        return null;
      }
      case 'serial_close': case 'serial_signals': return null;
      default: throw 'unexpected ' + cmd;
    }
  } } };
})();`;

const failures = [];
const check = (ok, what) => { if (!ok) failures.push(what); };
const harness = await openBrowser({ root, out });
const { cdp, evaluate: js, until, click } = harness;
const step = (id) => js(`(() => { const li = [...document.querySelectorAll('#flow-list li')][${JSON.stringify(id)}]; return li ? { state: li.dataset.state, label: li.querySelector('.label').textContent, detail: li.querySelector('.detail').textContent } : null; })()`);

let runs = 0;
async function card(fake, unit = 'P1 HD VRX') {
  runs += 1;
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}#nothing` });
  await until(`document.readyState === 'complete'`, 10000, 'blank load');
  await js(`sessionStorage.setItem('fake', ${JSON.stringify(JSON.stringify(fake))}); localStorage.clear()`);
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}b#flasher` });
  await until(`document.readyState === 'complete' && !!globalThis.fpvosDesktop?.devices`, 10000, 'page loaded');
  await until(`[...document.querySelector('#device-select').options].some((o) => /stock|SteadyDigital/i.test(o.text))`, 5000, "stock unit listed");
  await js(`document.querySelector('#header-connect').click()`);
  await until(`document.querySelector('#unit-choice').open`, 5000, 'which unit');
  await js(`[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent.includes(${JSON.stringify(unit)})).click()`);
  await until(`!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS' && document.querySelector('#from-sub').textContent.includes(${JSON.stringify(unit)})`, 5000, 'install card');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [fwu] });
}

try {
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_APP });

  // 0. a report with no unit on a serial port: the receiver's own logs over
  // fpvOS's SSH, where its card is read; fixed commands, root
  // (first: the last install below leaves the page at work, and it then asks before it is left)
  const report = async (fake) => {
    runs += 1;
    await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}#nothing` });
    await until(`document.readyState === 'complete'`, 10000, 'blank load (report)');
    await js(`sessionStorage.setItem('fake', ${JSON.stringify(JSON.stringify(fake))}); localStorage.clear()`);
    await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}b#flasher` });
    await until(`document.readyState === 'complete' && !!globalThis.fpvosDesktop?.devices && !!window.fpvosReport`, 10000, 'page loaded (report)');
    return js(`window.fpvosReport.parts({ receiverHost: '192.168.3.1' }).then((p) => ({ files: p.files.map((f) => f.path + ' <- ' + f.from), missing: p.missing, app: p.page.app, execs: window.__execs }))`);
  };
  const both = [{ host: [192, 168, 2, 1], port: 22 }, { host: [192, 168, 3, 1], port: 22 }];
  const got = await report({ fpvos: true, systemSsh: both });
  check(got.files.join('; ') === 'companion.log <- this page\'s log; unit/diag.txt <- the unit, over SSH (192.168.3.1); unit/dmesg.txt <- the unit, over SSH (192.168.3.1); unit/kestrel-gnd.log <- the unit, over SSH (192.168.3.1)',
    `report over SSH: ${got.files.join('; ')}`);
  check(got.missing.length === 0, `report over SSH, missing: ${JSON.stringify(got.missing)}`);
  check(/^fpvOS Companion app 1\.2\.7 \(macos\)$/.test(got.app), `report: the app named "${got.app}"`);
  check(got.execs.length === 11 && got.execs.every((x) => x.system === '192.168.3.1:22' && x.user === 'root' && x.password === 'root'), `report over SSH: ${JSON.stringify(got.execs.slice(0, 2))} (${got.execs.length})`);
  check(/fpvos-version/.test(got.execs[0]?.command ?? ''), `report over SSH: first asked ${got.execs[0]?.command}`);
  // nobody answers there: said, and the page's log alone
  const silent = await report({ systemSsh: both });
  check(silent.files.length === 1 && silent.missing.some((m) => /not read over SSH at 192\.168\.3\.1: .*no answer/.test(m.why)) && silent.execs.length === 1, `report, no answer: ${JSON.stringify(silent)}`);
  // an app from before it reached a receiver's address: not asked, and why
  const older = await report({ fpvos: true, systemSsh: [{ host: [192, 168, 2, 1], port: 22 }] });
  check(older.execs.length === 0 && older.files.length === 1 && older.missing.some((m) => /does not reach 192\.168\.3\.1 over SSH: update the app/.test(m.why)), `report, an older app: ${JSON.stringify(older)}`);

  // 1. staged with the app's secret: no bootloader, on to the installer's port
  await card({ secrets: ['betafpv-p1-stock-root'] });
  check((await step(0))?.label === 'Send the fpvOS installer over USB', `first step: ${JSON.stringify(await step(0))}`);
  check(await js(`document.querySelector('#flow-password-row').hidden`), 'asked for a password the app has');
  await harness.screenshot('ssh-ready');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready'); await click('#flash');
  await until(`(window.__calls.includes('serial_open') && !window.__ports.some((p) => p.usbProductId === 0x0101)) || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'on to the installer');
  await harness.screenshot('ssh-staged');
  const execs = await js('window.__execs');
  check(execs.length === 3, `ssh commands: ${execs.length}`);
  const stockLine = await js(`[...document.querySelectorAll('#log > *')].map((e) => e.textContent).find((t) => /stock firmware P1_GND_COMMON/.test(t)) ?? ''`);
  check(/: stock firmware P1_GND_COMMON 2\.1\.4\.rel, read from the unit at 192\.168\.3\.100$/.test(stockLine), `stock version in the log: ${JSON.stringify(stockLine)}`);
  check(execs[0]?.secret === 'betafpv-p1-stock-root' && execs[0]?.user === 'root' && JSON.stringify(execs[0]?.remote) === '[192,168,3,100]', `login: ${JSON.stringify(execs[0])}`);
  check(!execs[0]?.input && /echo CHECKED$/.test(execs[0]?.command), `the check first, with no input: ${execs[0]?.input}`);
  check(execs[1]?.input > 1_400_000 && /STAGED/.test(execs[1]?.command), `staging command: input ${execs[1]?.input}`);
  check(/reboot/.test(execs[2]?.command ?? ''), 'no restart');
  check((await step(0))?.state === 'done', `ssh step: ${JSON.stringify(await step(0))}`);
  const restart = await step(1);
  check(restart?.state === 'done' && /fpvOS installer/.test(restart.label), `restart step: ${JSON.stringify(restart)}`);
  check(!await js(`[...document.querySelectorAll('#flow-list .label')].some((l) => /Load the recovery/.test(l.textContent))`), 'the recovery load shown though not needed');
  // the installer's port held by another program (the fake's is busy): the card says so
  await until(`/another program has its port open/.test(document.querySelector('#flow-list li[data-state="active"] .detail')?.textContent ?? '')`, 10000, 'busy port said');
  await harness.screenshot('ssh-port-busy');
  const calls = await js('window.__calls');
  check(!calls.includes('usb_open') && !calls.includes('usb_listen'), 'the bootloader was used after staging');

  // 2. stock refuses: the bootloader steps
  await card({ secrets: ['betafpv-p1-stock-root'], answer: 'REFUSED: stock version not tested for this install: 2.0.8.rel' });
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready'); await click('#flash');
  await until(`/Not used/.test(document.querySelector('#flow-list li .detail').textContent) && document.querySelectorAll('#flow-list li[data-state="todo"]').length < 5`, 15000, 'bootloader steps after a refusal');
  await harness.screenshot('ssh-refused');
  const refused = await step(0);
  check(/2\.0\.8\.rel/.test(refused?.detail ?? ''), `refusal detail: ${JSON.stringify(refused)}`);
  check(!(await js('window.__execs')).some((e) => /reboot/.test(e.command)), 'restarted over SSH after a refusal');
  await until(`document.querySelector('#flow-list li:nth-child(2)').dataset.state !== 'todo'`, 10000, 'restart step started');

  // 3. no built-in password: asked; left empty, the bootloader steps without SSH
  await card({ secrets: [] });
  check(await js(`document.querySelector('#flow-password-row').checkVisibility()`), 'no password field without a built-in password');
  await harness.screenshot('ssh-password');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready'); await click('#flash');
  await until(`/no stock root password/.test(document.querySelector('#flow-list li .detail').textContent)`, 10000, 'no password: not used');
  check((await js('window.__execs')).length === 0, 'SSH tried without a password');

  // 4. a stock P1 Air on the same port: its own installer, staged the same way
  await card({ secrets: ['betafpv-p1-stock-root'] }, 'P1 Air');
  check((await step(0))?.label === 'Send the fpvOS installer over USB', `P1 Air first step: ${JSON.stringify(await step(0))}`);
  await until(`!document.querySelector('#flash').disabled`, 3000, 'P1 Air Install ready'); await click('#flash');
  await until(`window.__calls.includes('serial_open') || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'P1 Air on to the installer');
  await harness.screenshot('ssh-p1-air-staged');
  const air = await js('window.__execs');
  check(air.length === 3 && /"P1_SKY"/.test(air[1]?.command) && /'"2\.1\.2\.rel"'/.test(air[1]?.command) && !/P1_GND_COMMON/.test(air[1]?.command), `P1 Air staging command: ${air.length} ${air[1]?.command?.slice(0, 80)}`);
  check(air.every((x) => JSON.stringify(x.remote) === '[192,168,3,99]'), `P1 Air at stock 2.x's address: ${air.map((x) => x.remote).join(' ')}`);
  const airLine = await js(`[...document.querySelectorAll('#log > *')].map((e) => e.textContent).find((t) => /stock firmware P1_SKY/.test(t)) ?? ''`);
  check(/P1 Air: stock firmware P1_SKY 2\.1\.2\.rel \(hardware V1\.0\), read from the unit at 192\.168\.3\.99$/.test(airLine), `P1 Air stock version in the log: ${JSON.stringify(airLine)}`);
  check(air[1]?.input > 1_000_000 && /reboot/.test(air[2]?.command ?? ''), `P1 Air staged and restarted: input ${air[1]?.input}`);
  check((await step(1))?.state === 'done' && /fpvOS installer/.test((await step(1))?.label), `P1 Air restart step: ${JSON.stringify(await step(1))}`);

  // 5. Windows: WinUSB goes on stock's USB network before any SSH (its own
  // RNDIS driver holds it otherwise), as the P1 AIO's recipe does
  await card({ secrets: ['betafpv-p1-stock-root'], os: 'windows' }, 'P1 Air');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Windows Install ready'); await click('#flash');
  await until(`window.__calls.includes('serial_open') || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'Windows on to the installer');
  const win = await js('window.__calls');
  check(win.includes('driver_prepare') && win.indexOf('driver_prepare') < win.indexOf('ssh_exec'), `WinUSB before SSH: ${win.join(' ')}`);
  check(JSON.stringify(await js('window.__driver')) === JSON.stringify([0x1d6b, 0x0101]), `WinUSB on 1d6b:0101: ${JSON.stringify(await js('window.__driver'))}`);
  check((await js('window.__execs')).length === 3, `Windows ssh commands: ${(await js('window.__execs')).length}`);
  // the network not there: the bootloader steps, no SSH
  await card({ secrets: ['betafpv-p1-stock-root'], os: 'windows', driver: { installed: false, present: false } }, 'P1 Air');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Windows Install ready (no network)'); await click('#flash');
  await until(`/Not used: stock's USB network \\(1D6B:0101\\) is not on USB/.test(document.querySelector('#flow-list li .detail').textContent)`, 10000, 'no network on Windows: not used');
  check((await js('window.__execs')).length === 0, 'SSH tried without the USB network');

  // 6. staged, but the restart never reaches stock: said as it is (the installer
  // is on the unit and starts at its next start), and no bootloader steps
  await card({ secrets: ['betafpv-p1-stock-root'], reboot: 'no answer from 192.168.3.100:22' });
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready (no restart)'); await click('#flash');
  await until(`document.querySelector('#flow-list li[data-state="failed"]')`, 30000, 'the restart that never got there fails the step');
  const unsent = await js(`({ detail: document.querySelector('#flow-list li[data-state="failed"] .detail').textContent, result: document.querySelector('#flow-result').textContent, calls: window.__calls, execs: window.__execs.length })`);
  check(/could not be told to restart/.test(unsent.detail), `restart not sent, step: ${unsent.detail}`);
  check(/installer is on the unit and starts by itself/.test(unsent.result) && !/Nothing was written/.test(unsent.result), `restart not sent, advice: ${unsent.result}`);
  check(!unsent.calls.includes('usb_open') && unsent.execs === 5, `restart not sent: ${unsent.execs} ssh commands, ${unsent.calls.join(' ')}`);

  // 7. a stock SteadyDigital: its own installer over its own USB network
  await card({ steady: true, secrets: ['betafpv-p1-stock-root', 'skyzone-steadydigital-stock-root'] }, 'SteadyDigital');
  check((await step(0))?.label === 'Send the fpvOS installer over USB', `SteadyDigital first step: ${JSON.stringify(await step(0))}`);
  check(await js(`document.querySelector('#flow-password-row').hidden`), 'SteadyDigital: asked for a password the app has');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'SteadyDigital Install ready'); await click('#flash');
  await until(`window.__calls.includes('serial_open') || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'SteadyDigital on to the installer');
  await harness.screenshot('ssh-steadydigital-staged');
  const steady = await js('window.__execs');
  check(steady.length === 3 && /"A1_GND"/.test(steady[1]?.command) && /'"SD10P_V2\.0\.0B03"'/.test(steady[1]?.command), `SteadyDigital staging command: ${steady.length} ${steady[1]?.command?.slice(0, 80)}`);
  check(steady.every((x) => x.usb === 0x0210 && JSON.stringify(x.remote) === '[192,168,3,100]' && !x.others && x.secret === 'skyzone-steadydigital-stock-root'), `SteadyDigital's link and secret: ${JSON.stringify(steady.map((x) => [x.usb, x.remote, x.secret]))}`);
  check(steady[1]?.input > 450_000 && /reboot/.test(steady[2]?.command ?? ''), `SteadyDigital staged and restarted: input ${steady[1]?.input}`);
  check((await step(1))?.state === 'done' && /fpvOS installer/.test((await step(1))?.label), `SteadyDigital restart step: ${JSON.stringify(await step(1))}`);
  check(!(await js('window.__calls')).includes('usb_open'), 'SteadyDigital: the bootloader was used after staging');
  // an app that tries several addresses at once: both in one go, the rest at the one that answered
  await card({ steady: true, ssh: 3, secrets: ['skyzone-steadydigital-stock-root'] }, 'SteadyDigital');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'SteadyDigital (ssh 3) Install ready'); await click('#flash');
  await until(`window.__calls.includes('serial_open') || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'SteadyDigital (ssh 3) on to the installer');
  const atOnce = (await js('window.__execs')).map((x) => [x.remote, ...(x.others ?? [])].map((r) => r[3]).join('+')).join(' ');
  check(atOnce === '100+99 99 99', `SteadyDigital's addresses, tried at once: ${atOnce}`);
  // an app from before it opens that USB network: the bootloader steps, and no password asked for
  await card({ steady: true, secrets: ['betafpv-p1-stock-root'], net: [{ vendorId: 0x1d6b, productId: 0x0101 }] }, 'SteadyDigital');
  check((await step(0))?.label === 'Restart into the bootloader', `an older app, SteadyDigital first step: ${JSON.stringify(await step(0))}`);
  check(await js(`document.querySelector('#flow-password-row').hidden`), 'an older app: a password asked for that it cannot use');

  // 8. a stock Draco on that same USB id: its own installer, address and secret
  const sharedPort = ['skyzone-steadydigital-stock-root', 'hglrc-draco-stock-root'];
  await card({ steady: true, secrets: sharedPort }, 'HGLRC Draco');
  check((await step(0))?.label === 'Send the fpvOS installer over USB', `Draco first step: ${JSON.stringify(await step(0))}`);
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Draco Install ready'); await click('#flash');
  await until(`window.__calls.includes('serial_open') || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'Draco on to the installer');
  const draco = await js('window.__execs');
  check(draco.length === 3 && /'"HGLRC_VRXPro_V2\.0\.0B07"'/.test(draco[1]?.command) && draco[1]?.input > 450_000, `Draco staging command: ${draco.length} ${draco[1]?.command?.slice(0, 80)}`);
  check(draco.every((x) => x.usb === 0x0210 && JSON.stringify(x.remote) === '[192,168,3,99]' && x.secret === 'hglrc-draco-stock-root'), `Draco's link and secret: ${JSON.stringify(draco.map((x) => [x.usb, x.remote, x.secret]))}`);

  // 9. the Draco chosen for a stock SteadyDigital: stock says what it is, and
  // the install stops there, before the bootloader steps and with nothing sent
  await card({ steady: true, secrets: sharedPort, stock: 'A1_GND SD10P_V2.0.0B03 V1.0', answer: 'REFUSED: stock version not tested for this install: SD10P_V2.0.0B03' }, 'HGLRC Draco');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'wrong unit Install ready'); await click('#flash');
  await until(`document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'the wrong stock unit fails the first step');
  await harness.screenshot('ssh-wrong-stock');
  const notDraco = await js(`({ detail: document.querySelector('#flow-list li[data-state="failed"] .detail').textContent, result: document.querySelector('#flow-result').textContent, execs: window.__execs.map((e) => !!e.input), calls: window.__calls })`);
  check(notDraco.detail === 'This unit is a SteadyDigital, not a Draco. Nothing was written to it.', `wrong stock unit, step: ${notDraco.detail}`);
  check(notDraco.result === "Nothing was written to the unit's flash. It is still on stock. Press Connect and choose Skyzone SteadyDigital.", `wrong stock unit, advice: ${notDraco.result}`);
  check(notDraco.execs.length === 1 && !notDraco.execs[0], `wrong stock unit: ${notDraco.execs.length} commands sent`);
  check(!notDraco.calls.includes('usb_open') && !notDraco.calls.includes('serial_open'), `wrong stock unit: ${notDraco.calls.join(' ')}`);

  // 10. what comes up after the restart says its flash is another unit's (the
  // SteadyDigital's and the Draco's recoveries say so, loaded on the other):
  // the install stops where it connects, names the unit and the one to choose,
  // and asks the unit for nothing but what it is
  await card({ secrets: ['betafpv-p1-stock-root'], installer: "wrong unit: flash is a SteadyDigital's, not a Draco's" });
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready (wrong unit)'); await click('#flash');
  await until(`document.querySelector('#flow-list li[data-state="failed"]')`, 30000, 'the wrong unit fails its step');
  await harness.screenshot('ssh-wrong-unit');
  const wrong = await js(`({ label: document.querySelector('#flow-list li[data-state="failed"] .label').textContent,
    detail: document.querySelector('#flow-list li[data-state="failed"] .detail').textContent, result: document.querySelector('#flow-result').textContent,
    todo: [...document.querySelectorAll('#flow-list li[data-state="todo"] .label')].map((l) => l.textContent),
    firmware: document.querySelector('#firmware').checkVisibility(), flash: document.querySelector('#flash').checkVisibility(),
    asked: window.__installer?.asked ?? null, go: document.querySelector('#flow-go').textContent })`);
  check(/Connect/i.test(wrong.label), `wrong unit: failed at "${wrong.label}"`);
  check(wrong.detail === 'This unit is a SteadyDigital, not a Draco. Nothing was written to it.', `wrong unit, step: ${wrong.detail}`);
  check(wrong.result === "Nothing was written to the unit's flash. Unplug it and its power for five seconds and plug it back in: "
    + 'it starts on stock again. Then press Connect and choose Skyzone SteadyDigital.', `wrong unit, advice: ${wrong.result}`);
  check(wrong.todo.some((l) => /Install/i.test(l)), `wrong unit: the install step is not left undone (${wrong.todo.join(' | ')})`);
  check(!wrong.firmware && !wrong.flash, 'wrong unit: an install is offered');
  check(wrong.asked?.length > 0 && wrong.asked.every((c) => c === 'FIND_DEVICE'), `wrong unit: the unit was asked ${wrong.asked}`);

  // 11. Cancel while the installer is sent: it is taken off the unit again,
  // nothing restarts and no bootloader steps follow
  await card({ steady: true, ssh: 3, hold: true, secrets: ['skyzone-steadydigital-stock-root'] }, 'SteadyDigital');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready (cancel)'); await click('#flash');
  await until(`!!window.__uploaded && /Cancel/.test(document.querySelector('#flow-go').textContent)`, 10000, 'the upload, with Cancel');
  await click('#flow-go');
  check((await step(0))?.detail === 'Cancelling…', `Cancel is said at once: ${JSON.stringify(await step(0))}`);
  await js('window.__uploaded()');
  await until(`document.querySelector('#flow-list li[data-state="failed"]')`, 10000, 'Cancel ends the step');
  const cancelled = await js(`({ detail: document.querySelector('#flow-list li[data-state="failed"] .detail').textContent, result: document.querySelector('#flow-result').textContent,
    execs: window.__execs.map((x) => /reboot/.test(x.command) ? 'reboot' : /echo UNSTAGED/.test(x.command) ? 'undo' : x.input ? 'staging' : 'check').join(' '), calls: window.__calls })`);
  check(cancelled.execs === 'check staging undo', `cancelled, on the unit: ${cancelled.execs}`);
  check(cancelled.detail === 'Cancelled.' && /^Nothing was written to the unit's flash\./.test(cancelled.result), `cancelled, said: ${cancelled.detail} ${cancelled.result}`);
  check(!cancelled.calls.includes('serial_open') && !cancelled.calls.includes('usb_open'), 'cancelled: the install went on');
} catch (e) {
  failures.push(e.message);
} finally {
  await harness.close();
}
for (const p of harness.problems ?? []) if (!/fake port|busy|NetworkError|unexpected usb|bootloader/.test(p)) failures.push(`page: ${p}`);
if (failures.length) { console.log(`FAIL\n${failures.join('\n')}\nscreens: ${out}`); process.exit(1); }
console.log('PASS');
