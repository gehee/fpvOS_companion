// fpvOS Companion: a home page of functions, each a view of this one page
// (the address's #: #configure, #mods, #flasher), over one connection to a unit.
//
// Flasher: Web Serial transport and UI over hardware profiles. Connected, the
// page shows the unit and one button that installs the fpvOS image published
// for it (firmware/catalog.json); a file of your own is under More options.
// Served from a build computer, it also offers the test builds in test-firmware/.
//
// Configuration: the connected fpvOS goggle's settings, read from it and sent
// back over the same updater session (hud-config.js: the Canopy HUD layout).
import { keepSettings, giveBackSettings } from './kept-settings.js';
import { readBanks } from './banks.js';
import { LinkLostError, deviceModeOf, deviceModeRequest, CMD, rebootPayload, withTimeout, wrongUnitOf, wrongUnitText } from './transports/ascent.js';
import { WebSerialLink } from './transports/web-serial.js';
import { TinkerGlassLink, TINKERGLASS_USB } from './transports/tinkerglass-usb.js';
import { FPVOS_GOGGLES3, gogglesPort, knownGoggles } from './devices/fpvos-goggles3.js';
import {
  PROFILES, USB_FILTERS, CONNECT_FILTERS, getProfile, profileForUsb, profileForDevice, preparationsForUsb, preparationsForLoader, leftInUpdateMode, preparationNamed,
} from './devices/index.js';
import { cardImageUpdates } from './devices/fpvos-vrx-pro.js';
import { prepareFirmware, evaluateSelection, flashFirmware, installResult } from './flasher.js';
import { releaseForUnit, ownFileFor, notTheRecovery, wrongUnitNext } from './install-flow.js';
import { formatBytes, fpvosNewer } from './devices/common.js';
import { SEND_LOCATION, syncClock } from './stages/location.js';
import { hostLocation } from './location.js';
import {
  SIDES, SPOTS, FIELDS, DEFAULTS, PLACE, spotKey, choicesFor, readHudConfig, writeHudConfig, placeSupported, scaleSupported, placeRange, placeLabel,
} from './hud-config.js';
import {
  pageSupported, arItems, arParts, arShown, isGameGroup, arValues, arLabel, arTakes, encodeText, decodeText, textProblem, readArPage, writeArPage, doArAction, withoutAddress,
} from './ar-config.js';
import { vrxStockRestore, unitStockRoot, VRX_STOCK_ROOTS } from './stages/vrx-stock-restore.js';
import { browserPrepareSupport, recoveryAppDownload, recoveryAppUrl } from './prepare-support.js';
import { desktopApp, heldByAnother, recipeFor, stepsOf, runRecipe } from './desktop-recipe.js';
import { SshRefused, P1_STOCK_NET_USB, loaderStockVersion } from './stages/p1-ssh-bootstrap.js';
import { loadAr9311Bootstrap } from './stages/ar9311-bootstrap.js';
import { saveText, DOWNLOADS } from './save.js';
import { chosenGist, parseGistRef, readGist, refText, remember, rememberedGist, testWarning } from './gist-catalog.js';
import { downloadFile } from './download.js';
import { buildBundle, settingsText } from './report/bundle.js';
import { unitReportSerial, unitReportSsh } from './report/sources.js';

const isOurs = (port) => !!port.webusb || !!profileForUsb(port.getInfo());
const hex4 = (n) => (n ?? 0).toString(16).padStart(4, '0');
const usbId = (port) => `${hex4(port.getInfo().usbVendorId)}:${hex4(port.getInfo().usbProductId)}`;

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ state --

const state = {
  link: null,
  session: null,
  info: null,
  profile: null,     // positively identified connected hardware, never a UI override
  stranded: null,    // the profile of a unit an earlier attempt left in update mode (a power cycle restarts it)
  wrongUnit: null,   // { is, chosen }: the recovery of another unit runs on this one, and found its flash (wrongUnitOf)
  unlockOverride: null, // null = version-based automatic selection; boolean = manual choice
  prepChoice: null,  // the stock unit being prepared: { profile, unit, ui } (devices/index.js preparationsForUsb)
  flow: null,        // a stock unit's install, run step by step on its card: see runFlow
  recoveryApp: null, // macOS/Windows: the recovery-app download to offer, or null
  recipe: null,      // the desktop app: the unit whose recipe the panel runs ({ profile, unit, ui }), or null
  connecting: false,
  image: null,       // { file, bytes, parsed, md5 }
  operation: null,
  preparing: false,
  downloading: false,
  catalog: undefined, // published releases, newest first; undefined while loading, null when none
  catalogUrl: null,   // where that list was read from: its files are resolved against it
  gist: null,        // a test catalog from a gist (gist-catalog.js): { ref, loading, error, info }, or null
  pick: '',          // what the main button flashes: a release tag, 'file', 'test:<path>', or '' for nothing
  localFile: null,   // the file the user chose, kept to go back to it from a release
  tests: [],         // test builds in test-firmware/: [{ path, url }], newest folder first
  testDir: false,    // whether the server has test-firmware/ (a build computer, not the published site)
  testFile: null,    // the test build last downloaded: { path, file }
  notice: null,      // shown above Connect after a device mode switch let go of the unit
  expectMode: null,  // the device mode just asked for: the unit can come back before it is in it
  get busy() { return this.operation !== null || this.preparing || this.downloading; },
  flashed: null,     // result line after a flash
  hud: null,         // the HUD layout editor: { session, loading, saving, device, draft, error, said, built }
  reporting: false,  // a report is being read from the unit (saveReport, the Gallery's Save logs)
  reportNote: '',    // what the last Save a report did, beside its buttons
  toFlasher: false,
  configTab: null,   // Configuration's open tab ('hud', 'ar', 'wifi' or 'unit'); null: the first the unit has
  stockError: null,   // the unit refused the switch to stock, or it failed: said on its row, in the Flasher
  stockGone: false,   // it said its other bank holds no stock: no switch, flash stock instead
  modeError: null,   // the unit refused a device mode switch: said on its row, in Configuration  // Connect from Configuration: a stock unit's install goes to the Flasher
};

// -------------------------------------------------------------------- log --

const logLines = [];

// a warning or an error was logged: the log shows even with no unit connected
let logTrouble = false;
function log(msg, level = 'info') {
  const l = { t: new Date().toISOString().slice(11, 23), level, msg };
  logLines.push(l);
  if ((level === 'warn' || level === 'error') && !logTrouble) { logTrouble = true; queueMicrotask(() => render()); }
  showLogLine(l);
}

function showLogLine(l) {
  if (l.level === 'debug' && !$('verbose').checked) return;
  const box = $('log');
  const line = document.createElement('div');
  line.className = `log-${l.level}`;
  line.textContent = `${l.t}  ${l.msg}`;
  box.append(line);
  box.scrollTop = box.scrollHeight;
}

// The deployed page's commit (its module URLs carry it), once per log.
let pageLogged = false;
function logPage() {
  if (pageLogged) return;
  pageLogged = true;
  const rev = /\/releases\/([0-9a-f]{40})\//.exec(import.meta.url)?.[1];
  log(`page ${location.origin}${location.pathname}${rev ? ` at ${rev.slice(0, 12)}` : ' (unversioned)'}; ${navigator.userAgent}`, 'debug');
}

// The serial numbers this page's log has named: a report takes them out of
// its files (report/bundle.js), the unit's now connected and the ones before.
const serialsSeen = new Set();
// Everything FIND_DEVICE said, for a bug report.
function logUnit(info) {
  if (info.serial) serialsSeen.add(info.serial);
  log(`unit: name "${info.name}", firmware "${info.firmware}", sdk "${info.sdk}", hw "${info.hardware}", `
    + `sn "${info.serial}", status ${info.status}, detail "${info.detail}", chunk ${info.maxChunk}, temp ${info.cpuTemp}`, 'debug');
}

function logText() {
  return logLines.map((l) => `${l.t} ${l.level.padEnd(5)} ${l.msg}`).join('\n');
}

// ------------------------------------------------------------------ report --
// A report to share (report/bundle.js): one .zip with this page's log and,
// from the unit connected, its own report: its logs in memory, fpvos-diag's
// and the kernel's log, over the updater session (fpvOS's REPORT_LIST and
// REPORT_READ) or, in the desktop app, over fpvOS's SSH where the unit's
// fpvOS is older than that. The Gallery's Save logs adds a receiver's card
// logs to the same parts, in its own view (window.fpvosReport,
// report/report-view.js: Diagnostics).
// Nothing is sent anywhere: the file is saved on this computer.

function saveFile(bytes, name, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type }));
  a.download = name;
  // WebView2 (the Windows app) starts the download after click() returns: a
  // URL revoked at once is gone by then, and it saves the page instead
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  // the app's window shows no download, and its Save dialog (save.js) takes text only: said where the file went
  if (desktopApp()) log(`Saved ${name} in ${DOWNLOADS}`);
}

const UNIT_REPORT = 'the unit\'s own report (its logs in memory, fpvos-diag, the kernel\'s log)';
// What a report takes from this page and the connected unit:
// {files, missing, unit, unitName, page} (buildBundle's). receiverHost: where
// the Gallery reads a receiver's card ("192.168.3.1"), for SSH with no unit
// connected over serial.
async function reportParts({ signal = null, onProgress = () => {}, receiverHost = null } = {}) {
  const files = [], missing = [];
  const session = state.session, info = state.info, profile = state.profile;
  const about = info && profile ? profile.meta.describe(info) : null;
  let got = false;
  if (!session || !info) missing.push({ what: UNIT_REPORT, why: 'no unit was connected over USB serial (Connect, at the top of the page)' });
  else if (!about?.fpvos) missing.push({ what: UNIT_REPORT, why: 'the connected unit does not run fpvOS' });
  else if (state.busy || state.connecting || state.syncing || settingsAtWork() || state.reporting) {
    missing.push({ what: UNIT_REPORT, why: 'the page was at work on the unit: save a report again once it is done' });
  } else {
    state.reporting = true;
    try {
      while (tempReading) await new Promise((r) => setTimeout(r, 50));
      const r = await unitReportSerial(session, { signal, onProgress, log });
      files.push(...r.files); missing.push(...r.missing);
      got = r.files.length > 0;
      if (state.session === session) {
        try {
          const text = settingsText(state.hud?.session === session && state.hud.device ? state.hud.device : await readHudConfig(session));
          if (text) files.push({ path: 'unit/settings.txt', bytes: text, from: 'the unit, over USB serial (the settings this page reads)' });
        } catch (e) {
          missing.push({ what: 'unit/settings.txt', why: /not know|invalid command/i.test(e.message) ? 'this unit has no settings to read from here' : e.message });
        }
      }
    } finally {
      state.reporting = false;
    }
  }
  const app = desktopApp();
  const hostText = (about?.fpvos && profile.meta.diagnostics?.host) || (!session && receiverHost) || null;
  if (!got && app && !app.needs({ ssh: 2 }).length && /^\d+\.\d+\.\d+\.\d+$/.test(hostText ?? '') && !state.busy) {
    const host = hostText.split('.').map(Number);
    const reaches = !app.systemSsh?.length || app.systemSsh.some((h) => h.port === 22 && h.host.join('.') === hostText);
    if (!reaches) missing.push({ what: UNIT_REPORT, why: `this version of the desktop app does not reach ${hostText} over SSH: update the app` });
    else {
      const r = await unitReportSsh(app.ssh, host, { signal, onProgress, log });
      if (r.files.length) for (let i = missing.length - 1; i >= 0; i--) if (missing[i].what === UNIT_REPORT) missing.splice(i, 1);
      files.push(...r.files); missing.push(...r.missing);
    }
  }
  const rev = /\/releases\/([0-9a-f]{40})\//.exec(import.meta.url)?.[1] ?? '';
  files.unshift({ path: 'companion.log', bytes: `${logText()}\n`, from: 'this page\'s log' });
  return { files, missing, unit: info ? { ...info, model: about?.model ?? '' } : null, unitName: about?.model ?? '', serials: [...serialsSeen],
    page: { url: `${location.origin}${location.pathname}`, revision: rev, userAgent: navigator.userAgent, app: app ? `fpvOS Companion app ${app.version} (${app.os})` : '' } };
}

let reportAbort = null;
async function saveReport() {
  if (reportAbort) { reportAbort.abort(); return; }
  reportAbort = new AbortController();
  state.reportNote = 'Reading the unit…';
  render();
  try {
    const parts = await reportParts({ signal: reportAbort.signal,
      onProgress: ({ name }) => { const note = `Reading ${name}…`; if (state.reportNote !== note) { state.reportNote = note; renderReport(); } } });
    const bundle = await buildBundle(parts);
    saveFile(bundle.bytes, bundle.name, 'application/zip');
    const lacks = bundle.manifest.missing.length;
    state.reportNote = `Saved ${bundle.name} (${formatBytes(bundle.bytes.length)}, ${bundle.manifest.files.length} file${bundle.manifest.files.length === 1 ? '' : 's'}`
      + `${lacks ? `; ${lacks} thing${lacks === 1 ? '' : 's'} could not be read: its manifest.json says why` : ''}). Attach it to your report.`;
    log(`report saved: ${bundle.name}, ${bundle.manifest.files.map((f) => f.path).join(', ')}`
      + `${lacks ? `; missing: ${bundle.manifest.missing.map((m) => `${m.what} (${m.why})`).join('; ')}` : ''}`);
  } catch (e) {
    state.reportNote = e.message === 'Canceled' ? 'Canceled: no report was saved.' : `No report was saved: ${e.message}`;
    if (e.message !== 'Canceled') log(`report not saved: ${e.message}`, 'warn');
  } finally {
    reportAbort = null;
    render();
  }
}
function renderReport() {
  for (const id of ['save-report', 'flow-report', 'result-report']) {
    $(id).textContent = reportAbort ? 'Cancel the report' : id === 'save-report' ? 'Save a report' : 'Save a report for a bug report (.zip)';
  }
  for (const id of ['report-note', 'flow-report-note', 'result-report-note']) $(id).textContent = state.reportNote;
}
// The unit a report would read, for the Diagnostics view to say.
function reportUnit() {
  const connected = !!state.link && !state.connecting && !!state.info && !!state.profile;
  const about = connected ? state.profile.meta.describe(state.info) : null;
  const app = desktopApp();
  return { connected, name: about?.model || state.profile?.meta.name || '', fpvos: !!about?.fpvos, ground: !!(connected && state.profile.meta.ground && !state.profile.meta.settingsOnly),
    ssh: !!app && !app.needs({ ssh: 2 }).length };
}
window.fpvosReport = { parts: reportParts, save: saveFile, unit: reportUnit, log };

// -------------------------------------------------------------- other tabs --

// Every tab of this site may open a unit it was allowed before, and a serial
// port opens in one place at a time. So a tab at work on a unit (installing,
// preparing) holds UNIT_LOCK, and no other tab opens a unit on its own while
// it is held; a tab that cannot open a port asks the others to let go of it.
const UNIT_LOCK = 'fpvos-flasher-unit';
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('fpvos-flasher') : null;

// Takes the lock for the work about to start and returns its release. Never
// waits: a second tab at work on another unit goes ahead without it.
async function holdUnitLock() {
  if (!navigator.locks) return () => {};
  let release = () => {};
  await new Promise((held) => {
    navigator.locks.request(UNIT_LOCK, { ifAvailable: true }, (lock) => {
      if (!lock) { held(); return null; }
      return new Promise((r) => { release = r; held(); });
    });
  });
  return release;
}

async function anotherTabAtWork() {
  if (state.busy || !navigator.locks?.query) return false;
  const { held = [] } = await navigator.locks.query().catch(() => ({}));
  return held.some((l) => l.name === UNIT_LOCK);
}

// Asks the other tabs to close this kind of port if they have it open and are
// idle; at most every few seconds, as a reconnect retries.
let releaseAsked = 0;
function askTabsToRelease(id) {
  if (!tabs || Date.now() - releaseAsked < 3000) return;
  releaseAsked = Date.now();
  tabs.postMessage({ type: 'release', usb: id });
}
tabs?.addEventListener('message', async (e) => {
  if (e.data?.type !== 'release' || !state.link || state.busy || state.connecting) return;
  if (usbId(state.link.port) !== e.data.usb) return;
  log('another flasher tab needs this unit: let go of it here', 'warn');
  await disconnect();
  state.notice = 'Another tab of this page is working with the unit. Use that tab, or close it and press Connect here.';
  render();
});

// The page opens a unit when Connect is pressed, and never by itself: one left
// open (the desktop app behind a browser, a second tab) would take a unit
// from the page at work on it - an update lost its unit that way, the app
// having opened it as it came back from its restart. The exception is a unit
// this page itself sent away and waits for: an install under way whose unit
// comes up on USB again (the recovery a stock unit restarts into), and a unit
// just told to change its mode or restart (for a minute: state.backBy). A
// port this page was allowed before is opened for it, as it is plugged in or
// as this tab is shown again. Not while another tab is at work, nor once the
// Flasher Companion app has the unit: its installer comes up on fpvOS's USB
// id, and a port this page held would shut the app out of it.
const BACK_WITHIN = 60000;
async function openForInstall(port) {
  if (state.flow?.status !== 'running' && !(Date.now() < (state.backBy ?? 0))) return;
  if (state.busy || state.link || state.connecting || document.visibilityState !== 'visible') return;
  if (state.recoveryApp) return;
  if (await anotherTabAtWork()) return;
  const ports = port ? [port] : await navigator.serial.getPorts().catch(() => []);
  const p = ports.find(isOurs);
  if (p) openPort(p);
}

// ------------------------------------------------------------------ unit --

// In the desktop app Connect's list also shows the units a recipe reaches with
// no serial port (the P1 AIO in its USB loader).
const desktopUsb = () => PROFILES.flatMap((p) => (recipeFor(p)?.usb ?? []).map((u) => ({ ...u, profile: p.meta.id })));

// Connect, in a browser: the one unit on USB that this page was allowed
// before is opened straight away, with no chooser to go through each time.
// The chooser comes when there is none or more than one, when a stock unit
// allowed before is there too (Connect may be for it), and for a unit just
// let go of by hand or whose port did not open (viaChooser): Connect may be
// for another one, which only the chooser reaches.
const viaChooser = new WeakSet();
async function knownUnit() {
  const ports = await navigator.serial.getPorts().catch(() => []);
  const ours = [...ports.filter(isOurs), ...await knownGoggles()];
  if (ours.length !== 1 || viaChooser.has(ours[0])) return null;
  if (ports.some((p) => !isOurs(p) && preparationsForUsb(p.getInfo()).length)) return null;
  return ours[0];
}

// picked: a device from the desktop app's list (fpvosDesktop.devices.take),
// as the chooser would give it; none: the unit this page knows, else the chooser
async function connect(picked = null) {
  let port = picked;
  if (!port && !deviceApi()) port = await knownUnit();
  if (!port) {
    const usb = desktopUsb();
    try {
      port = await navigator.serial.requestPort({ filters: CONNECT_FILTERS, ...(usb.length ? { desktopUsb: usb } : {}) });
    } catch {
      return;   // chooser closed
    }
  }
  if (port?.desktopUsb) {
    // A unit in its USB bootloader: every P1-family unit's has the same USB
    // id, and which unit it is decides what is loaded into it and which fpvOS
    // file goes on it (the P1 AIO's tools write its boot record), so the user
    // says. A unit with a stock install goes on from loading the recovery.
    const { vendorId, productId } = port.desktopUsb;
    const aio = getProfile(port.desktopUsb.profile);
    openFlasher();
    const options = [...preparationsForLoader(vendorId, productId),
      { profile: aio, unit: null, ui: aio.meta.preparation.ui, recipe: true }];
    const i = await chooseOne('Which unit is this?',
      'Every unit in its USB bootloader looks the same over USB. Choose the one that is connected.', options.map((c) => c.ui.name));
    const choice = options[i];
    if (!choice) return;
    if (choice.recipe) await showRecipeUi({ profile: choice.profile, unit: null, ui: choice.ui });
    else showFlow({ profile: choice.profile, unit: choice.unit, ui: choice.ui }, null, { inLoader: true });
    return;
  }
  // A stock unit that must be prepared first (a P1 or SteadyDigital on its
  // Sirius port) is not yet an fpvOS device, so it cannot just be opened: hand
  // it to preparation, which works from the profile the port belongs to.
  state.recoveryApp = null;
  const stock = isOurs(port) ? [] : preparationsForUsb(port.getInfo());
  if (stock.length) {
    openFlasher();   // a stock unit's install is the Flasher's: its page first, then which unit
    // Several units share that stock port (every stock P1): the user says which.
    const choice = stock.length === 1 ? stock[0] : stock[await chooseOne('Which unit is this?',
      'These units look the same over USB on their stock firmware. Choose the one that is connected.', stock.map((c) => c.ui.name))];
    if (choice) await beginPreparation(port, choice);
    return;
  }
  await openPort(port);
}

// The DJI Goggles 3 (devices/fpvos-goggles3.js): they are on WebUSB, whose chooser
// is not the serial ports', so they have a button of their own.
async function connectGoggles() {
  state.gogglesNote = null;
  let [port] = await knownGoggles();
  if (!port) {
    try {
      port = gogglesPort(await navigator.usb.requestDevice({ filters: [TINKERGLASS_USB] }));
    } catch {   // chooser closed, as when there was nothing in it
      state.gogglesNote = 'No goggles in the list? Start TinkerGlass on them first, with the USB cable in.';
      render();
      return;
    }
  }
  await connectHere(port);
}

// What may hold a unit's port: said where an open fails.
const closeHolders = () => `Close ${desktopApp() ? 'any browser tab of fpvOS Companion' : 'the fpvOS Companion app if it is open, any other tab of this page'}, `
  + "and any program that may use it (the vendor's PC tool, a configurator, a serial terminal)";

// A unit back on USB after its restart whose port is there and does not open
// (transports/web-serial.js reopen): something else holds it. Said where the
// wait is seen, not only in the log; the wait goes on, and ends by itself
// once the port opens.
function portHeld() {
  const text = `The unit is back on USB, but its port does not open: something else is holding it. ${closeHolders()}. `
    + 'This goes on by itself once the port is free.';
  log(text, 'warn');
  $('stage-text').textContent = text;
  $('stage-text').dataset.warn = '';
  if (state.flow?.status === 'running') setStep('verify', { detail: text });
}

function portFree(opened) {
  delete $('stage-text').dataset.warn;
  const text = opened ? 'The unit\'s port opened' : 'Waiting for the unit to come back on USB…';
  log(opened ? 'the unit\'s port is free again: going on' : 'the unit whose port was held left USB', 'debug');
  $('stage-text').textContent = text;
  if (state.flow?.status === 'running') setStep('verify', { detail: text });
}

// again: a retry of an open that just failed (its failure is not logged a second time)
async function openPort(port, { again = false } = {}) {
  if (state.link || state.busy || state.connecting || !isOurs(port)) return;
  const before = lastOpenError;
  state.connecting = true;
  const usbProfile = port.webusb ? FPVOS_GOGGLES3 : profileForUsb(port.getInfo());
  state.gogglesNote = null;
  const link = port.webusb ? new TinkerGlassLink(port, { log }) : new WebSerialLink(port, {
    // fpvOS boards share USB IDs and the same strict transport. Resolve the
    // board from FIND_DEVICE; each stage supplies its reconnect policy.
    acceptPort: (info) => profileForUsb(info) === usbProfile,
    serial: usbProfile.transport.serial,
    filters: usbProfile.meta.usb,
    log,
    onNeedPort: askForPort,
    onPortBack: () => { $('reselect').hidden = true; portRequest = null; if (state.flow) setStep('verify', { pick: null }); },
    onOpenFailed: (p) => askTabsToRelease(usbId(p)),
    onPortHeld: portHeld,
    onPortFree: portFree,
  });
  setUnitStatus('connecting', 'Connecting…');
  render();
  try {
    await link.open();
  } catch (first) {
    // another tab of this page may have it: ask, then try once more
    log(`open: ${first.message}`, again && first.message === before ? 'debug' : 'warn');
    if (port.webusb) {   // the link says what to do; nothing to gain from a second try
      state.gogglesNote = first.message;
      viaChooser.add(port);
      state.connecting = false;
      setUnitStatus('error', first.message);
      render();
      return;
    }
    askTabsToRelease(usbId(port));
    await new Promise((r) => setTimeout(r, 1500));
    try {
      await link.open();
    } catch (e) {
      lastOpenError = e.message;
      setUnitStatus('error', `Could not open the port. ${closeHolders()}, then press Connect again.`);
      log(`open: ${e.message}`, again && e.message === before ? 'debug' : 'error');
      viaChooser.add(port);
      state.connecting = false;
      render();
      return;
    }
  }
  viaChooser.delete(port);
  state.backBy = 0;
  state.link = link;
  state.session = usbProfile.transport.protocol.createSession(link, log, usbProfile.transport);
  watchLink(link);
  // which device this is, and whether another one with the same id is
  // allowed too (the browser does not tell their serial numbers)
  const same = (await navigator.serial.getPorts().catch(() => [])).filter((p) => usbId(p) === usbId(port)).length;
  logPage();
  log(`opened the port of USB device ${usbId(port)}${same > 1 ? ` (${same} such devices allowed on this page)` : ''}`);
  try {
    state.info = await state.session.deviceInfo({ timeoutMs: usbProfile.transport.timeouts.connect ?? 6000 });
    // Left in update mode by an earlier attempt: no install from there (its
    // identity cannot be checked); a power cycle starts it normally again.
    state.stranded = leftInUpdateMode(state.info, port.getInfo());
    // The recovery of another unit (the one Connect was told this is): it
    // found this unit's flash, takes nothing, and no install is offered.
    state.wrongUnit = wrongUnitOf(state.info);
    state.profile = state.stranded || state.wrongUnit ? null
      : port.webusb ? (usbProfile.meta.identity.matches(state.info) ? usbProfile : null) : profileForDevice(state.info, port.getInfo());
    state.unlockOverride = null;
    // a unit that says which it is (the P1 ground units on fpvOS): not asked
    const said = state.profile?.meta.unitOf?.(state.info, port.info?.product);
    if (said) {
      state.unitId = said;
      log(`the unit says it is the ${state.profile.meta.preparation?.units?.find((u) => u.id === said)?.name ?? said}`);
    }
    log(`connected: ${state.info.firmware || state.info.name} (hw ${state.info.hardware}, sn ${state.info.serial})`);
    logUnit(state.info);
    // Back from bridge mode, the unit is on USB again before it has reloaded
    // its radio, and says bridge until then: ask until it says the mode asked for.
    const want = state.expectMode;
    state.expectMode = null;
    for (let i = 0; want && state.profile && deviceModeOf(state.info) && deviceModeOf(state.info) !== want && i < 15; i++) {
      setUnitStatus('connecting', `Waiting for ${want} mode…`);
      await new Promise((r) => setTimeout(r, 1000));
      state.info = await state.session.deviceInfo({ timeoutMs: 3000 });
    }
    if (want) log(`the unit says ${deviceModeOf(state.info) ?? state.info.detail}`);
    await askBanks();
    if (state.profile?.meta.keepsSettings) await putBackSettings();
    if (state.stranded) log(`this ${state.stranded.meta.updateModeModel} is still in update mode from an earlier attempt: `
      + 'unplug it and its power, plug it back in, then press Connect again', 'warn');
    if (state.wrongUnit) log(wrongUnitWhole(state.wrongUnit), 'warn');
    // (the install card, and its hint, are hidden for such a unit: said here in full)
    setUnitStatus(state.profile ? 'ok' : 'error', state.profile ? 'Connected'
      : state.stranded ? 'Still in update mode from an earlier attempt.'
      : state.wrongUnit ? wrongUnitWhole(state.wrongUnit) : 'Connected device has no supported hardware profile.');
  } catch (e) {
    log(`no answer to FIND_DEVICE: ${e.message}`, 'error');
    if (port.webusb) state.gogglesNote = 'fpvOS on the goggles does not answer. Start it there again, then connect again.';
    setUnitStatus('error', state.gogglesNote ?? 'The port opened but the device does not answer. Wait for it to finish booting, then reconnect. '
      + 'If other USB devices are plugged in (a flight controller, an ESP32 board), unplug them and plug the unit straight into the computer.');
    await link.close();
    state.link = state.session = state.info = state.profile = state.stranded = state.wrongUnit = null; state.unitId = undefined;
  }
  state.connecting = false;
  // a downloaded image belongs to the unit it was fetched for; a chosen file is
  // checked again against whatever is connected now
  if (state.image?.catalog) { state.image = null; state.flashed = null; }
  // (a unit's own bundle is chosen again once this connection has said which
  // unit it is: the one chosen for the unit before is not this one's)
  const kept = releasesFor(state.profile).find((e) => e.key === state.pick);
  if ((!kept || (kept.unit && state.unitId == null)) && state.pick !== 'file'
    && !state.tests.some((t) => `test:${t.path}` === state.pick)) state.pick = '';
  render();
  if (state.profile && state.image?.file) loadFile(state.image.file);
  loadTests();
}

// closed is a new promise after every reopen, and a flash reopens on its own
function watchLink(link) {
  link.closed.then(() => {
    if (state.link !== link) return;
    if (!state.busy) { disconnected(); return; }
    // gone during a download or a recipe's step: said once the page is free
    // (render). A flash expects its unit to leave, reopens, and arms this again.
    if (state.operation === null) goneWhileBusy = link;
  });
}
let goneWhileBusy = null;
// True when the unit left while the page was busy: it is no longer connected.
function noticeGone() {
  const gone = goneWhileBusy;
  if (!gone || state.busy) return false;
  goneWhileBusy = null;
  if (state.link !== gone) return false;
  log('the unit left USB while the page was busy', 'warn');
  disconnected();
  return true;
}

function disconnected() {
  state.link = state.session = state.info = state.profile = state.stranded = state.wrongUnit = null; state.unitId = undefined;
  state.modeError = state.stockError = null;
  state.stockGone = false;
  state.unlockOverride = null;
  // a release chosen for this unit is not the next unit's (a file is checked
  // again against whatever connects)
  if (!pickedIsFile()) state.pick = '';
  // the Gallery's list is this unit's card (export-view.js reads the next one's anew)
  window.dispatchEvent(new Event('fpvos-unit-gone'));
  setUnitStatus('idle', 'Not connected');
  log('device disconnected');
  render();
}

async function disconnect() {
  const link = state.link;
  if (!link || state.busy) return;
  state.link = null;
  viaChooser.add(link.port);   // let go of by hand (or for another tab): the next Connect asks which
  await link.close();
  disconnected();
}

let portRequest = null;

function askForPort() {
  // in the install card: its last row waits for the unit (the app reopens
  // it by itself; a browser needs it picked again, from the row)
  if (state.flow?.status === 'running') {
    if (desktopApp()) {
      setStep('verify', { detail: 'Waiting for the unit to come back on USB…' });
      log('the unit restarted; waiting for it to come back on USB', 'debug');
      return new Promise((resolve) => { portRequest = resolve; });
    }
    setStep('verify', { detail: 'The unit restarted: select it again.', pick: { label: 'Select the device again', run: reselect } });
  }
  $('reselect').hidden = false;
  $('stage-text').textContent = 'Click “Select the device again” and pick the unit';
  log('The unit restarted, and the browser needs it picked again: click “Select the device again” and choose it. '
    + 'If it is not in the list, wait a few seconds and click again.', 'warn');
  return new Promise((resolve) => { portRequest = resolve; });
}

async function reselect() {
  try {
    const port = await navigator.serial.requestPort({ filters: state.link?.filters ?? USB_FILTERS });
    $('reselect').hidden = true;
    if (state.flow) setStep('verify', { pick: null });
    portRequest?.(port);
    portRequest = null;
  } catch { /* chooser closed; keep the button */ }
}

function setUnitStatus(kind, text) {
  for (const s of [$('unit-status'), $('config-status')]) {
    s.dataset.kind = kind;
    s.querySelector('span').textContent = text;
    s.hidden = kind === 'ok' && text === 'Connected';   // the top bar says so
  }
}

// Reached only from a Connect click where the chosen port is a stock board's
// Sirius serial id (profile.meta.preparation.serialFilter), never from
// auto-open on plug. Confirm, then run the first step with the port we already
// have, so the restart needs no second chooser.

// macOS/Windows hand-off: show the fpvOS Companion panel with the
// OS-specific download and the steps to run it. The native app does the
// bootloader work the browser can't, and the install; Connect afterwards for
// updates, Tools and Configuration.
let recoveryWhy = null;   // the panel's own reason, kept while a unit shows its own
async function showRecoveryAppUi(choice, dl, port) {
  const { ui } = choice;
  // The app takes the unit from here: let go of every port this page holds -
  // a unit it was connected to, and the stock port just picked - so the app
  // can open them, and openForInstall leaves fpvOS's installer to the app
  // (marked first, so nothing opens them again in between).
  state.recoveryApp = dl;
  if (state.link) await disconnect();
  if (port?.readable || port?.writable) await port.close().catch(() => {});
  log(`the fpvOS Companion app takes it from here (${dl.os}): this page holds no port of the unit`);
  state.prepChoice = choice;
  state.flow = null;
  state.recoveryApp = dl;
  $('recovery-summary').textContent = `Install fpvOS on your ${ui.name} with the ${dl.name} app`;
  $('recovery-app-name').textContent = dl.name;
  // why the app: the browser and the stock bootloader, or the unit's own reason
  recoveryWhy ??= $('recovery-why').innerHTML;
  if (ui.appWhy) $('recovery-why').textContent = ui.appWhy;
  else { $('recovery-why').innerHTML = recoveryWhy; $('recovery-os').textContent = dl.os; }
  $('recovery-os-note').textContent = [ui.appNote, dl.note].filter(Boolean).join(' ');
  $('recovery-first-run').textContent = dl.firstRun;
  $('recovery-download').textContent = dl.label;
  $('recovery-download').onclick = () => { window.location.href = recoveryAppUrl(dl.file); };
  // macOS: the Terminal command is the main path (no Gatekeeper prompts); the
  // plain download stays as a quieter alternative.
  $('recovery-terminal').hidden = !dl.terminal;
  $('recovery-download').classList.toggle('quiet-alt', Boolean(dl.terminal));
  if (dl.terminal) {
    $('recovery-command').textContent = dl.terminal;
    $('recovery-copy').textContent = 'Copy';
    $('recovery-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(dl.terminal);
        $('recovery-copy').textContent = 'Copied';
      } catch {
        // No clipboard permission: select the command so Cmd-C copies it.
        getSelection().selectAllChildren($('recovery-command'));
        $('recovery-copy').textContent = 'Press ⌘C';
      }
    };
  }
  $('recovery-app').open = true;
  render();
}
// The desktop app runs the unit's recipe (its profile's preparation.recipe,
// desktop-recipe.js) in place of handing it to the Companion: the panel lists
// the recipe's steps. The serial port picked is let go: a recipe reaches the
// unit its own way (its USB network, its USB loader).
async function showRecipeUi(choice, port = null) {
  if (state.link) await disconnect();
  if (port?.readable || port?.writable) await port.close().catch(() => {});
  const recipe = recipeFor(choice.profile);
  state.recipe = choice;
  state.prepChoice = choice;
  state.flow = null;
  $('recipe-file').value = '';   // another unit's file is not this one's
  const steps = stepsOf(recipe);
  $('recipe-summary').textContent = `fpvOS on your ${choice.ui.name}, with this app`;
  $('recipe-intro').textContent = choice.ui.recipeIntro ?? '';
  const pw = recipe.password;
  $('recipe-password-label').textContent = pw?.label ?? 'Password';
  $('recipe-password-row').hidden = !pw || desktopApp().secrets.includes(pw.secret);
  const button = (s) => {
    const b = document.createElement('button');
    b.textContent = s.label;
    b.dataset.step = s.id;
    if (s.primary) b.className = 'solid';
    if (s.missing.length) b.title = `Needs a newer fpvOS Companion app (it lacks ${s.missing.join(', ')}).`;
    b.onclick = () => recipeStep(s.id);
    return b;
  };
  $('recipe-steps').replaceChildren(...steps.filter((s) => !s.more).map(button));
  $('recipe-more').replaceChildren(...steps.filter((s) => s.more).map((s) => {
    const li = document.createElement('li');
    li.append(button(s), ' ', Object.assign(document.createElement('span'), { textContent: s.note ?? '' }));
    return li;
  }));
  $('recipe-more-box').hidden = !steps.some((s) => s.more);
  $('recipe').open = true;
  log(`the desktop app runs the ${choice.ui.name}'s recipe`);
  render();
}
async function recipeStep(id, extra = {}) {
  const choice = state.recipe;
  if (!choice || state.busy || state.preparing) return;
  const recipe = recipeFor(choice.profile);
  const step = stepsOf(recipe).find((s) => s.id === id);
  const status = (text) => { $('recipe-status').textContent = text; };
  if (step.missing.length) { status(`This needs a newer fpvOS Companion app (it lacks ${step.missing.join(', ')}).`); return; }
  const bar = $('recipe-progress');
  const fill = (frac) => { bar.firstElementChild.style.width = `${(frac * 100).toFixed(1)}%`; };
  const entry = releasesFor(choice.profile)[0] ?? null;
  const own = ownFileFor(entry, $('recipe-file').files?.[0]);   // as the flow's: only where its row shows
  const password = $('recipe-password').value;
  if (step.fwu && !entry && !own) { status('This page lists no fpvOS release for this unit: choose its .fwu file above.'); return; }
  if (step.password && !$('recipe-password-row').hidden && !password) { status(`Enter ${recipe.password.label.replace(/^./, (c) => c.toLowerCase())} first.`); return; }
  if (step.fwu && !own && entry.test && !await askTest(entry, choice.ui.name)) return;
  state.preparing = true;
  render();
  try {
    let fwu = step.fwu ? own : null;
    if (step.fwu && !fwu) {
      bar.hidden = false;
      fwu = await downloadRelease(entry, { show: (text, frac) => { status(`${text}…`); fill(frac); } });
      log(`downloaded ${entry.file}: ${formatBytes(fwu.size)}`);
    }
    const said = await runRecipe(recipe, id, { fwu, password: password || null, ...extra, onUpdate: (u) => {
      if (u.text) { status(`${u.text}…`); log(`${choice.ui.name}: ${u.text}`); }
      if (u.status) log(`${choice.ui.name}: ${u.status}`, 'debug');
      if (u.progress) { bar.hidden = false; fill(u.progress.total ? u.progress.done / u.progress.total : 0); }
    } });
    bar.hidden = true;
    status(said);
    log(`${choice.ui.name}: ${id} done: ${said}`);
  } catch (e) {
    bar.hidden = true;
    status(e.message);
    log(`${choice.ui.name} ${id}: ${e.message}`, 'warn');
  } finally { state.preparing = false; render(); }
}
// On fpvOS, the recipe's way back to stock through the USB loader, for an
// fpvOS whose updater refuses the switch: ask fpvOS for its loader (an fpvOS
// that has the request restarts into it), let the port go, then the recipe.
async function stockThroughLoader() {
  const session = state.session, profile = state.profile;
  const step = profile?.meta.stockRecipe;
  if (!session || state.busy || !step || !recipeFor(profile)) return;
  if (!await ask('Back to stock through the USB loader?', 'For an fpvOS whose updater refuses the switch to stock. The unit '
    + 'restarts into its USB loader (on an older fpvOS, by crashing its kernel up to four times: nothing is written), then fpvOS\'s '
    + 'boot record is erased and stock starts again. fpvOS stays on its bank.', 'Go back to stock')) return;
  let asked = false;
  try {
    await session.request(CMD.REBOOT, rebootPayload('loader'), { timeoutMs: 30000, retryMs: 0 });
    asked = true;
    log('fpvOS accepted the request for its USB loader');
  } catch (e) {
    // lost as it restarts: it may well be on its way
    asked = e instanceof LinkLostError;
    log(`fpvOS's USB loader request: ${e.message}`, asked ? 'info' : 'warn');
  }
  await disconnect();
  // the loader's steps are the Flasher's (asked from its stock row)
  if (view() !== 'flasher') location.hash = '#flasher';
  await showRecipeUi({ profile, unit: null, ui: profile.meta.preparation.ui });
  await recipeStep(step, { askedLoader: asked });
}

async function beginPreparation(port, choice) {
  if (state.busy || state.connecting || state.link) return;
  const { ui } = choice;
  // In the desktop app, a unit with a recipe runs it here. Else a unit only
  // the app installs from stock (the P1 AIO, over its own USB network): the
  // app's download on every system it is built for, else why not.
  if (recipeFor(choice.profile)) { await showRecipeUi(choice, port); return; }
  if (choice.profile.meta.preparation.companion) {
    const dl = recoveryAppDownload(navigator.userAgent);
    if (dl) { await showRecoveryAppUi(choice, dl, port); return; }
    await ask('Use the fpvOS Companion app', ui.noCompanion);
    return;
  }
  // The stock preparation step only works on Linux/ChromeOS (see prepare-support.js).
  // On macOS/Windows, explain why rather than dropping the user into a flow that
  // cannot talk to the bootloader; keep a deliberate opt-out for edge cases.
  const osSupport = browserPrepareSupport(navigator.userAgent);
  if (!osSupport.supported) {
    // macOS/Windows: the browser can't drive the bootloader. Offer the native
    // recovery app, which boots the unit into fpvOS recovery mode; the user
    // then returns here and Connects to the recovery serial to install.
    const dl = recoveryAppDownload(navigator.userAgent);
    if (dl) { await showRecoveryAppUi(choice, dl, port); return; }
    // No build for this OS (e.g. Android): explain the Linux/ChromeOS path.
    await ask('Use Linux or ChromeOS for this step', osSupport.message);
    return;
  }
  showFlow(choice, port);
}

// ------------------------------------------------------------------- flow --
// A stock unit's install takes the page: its card lists the steps and runs
// them one after the other, as the Flasher Companion does. Restart stock into
// its bootloader (Web Serial, the port Connect picked), load fpvOS's recovery
// into RAM (WebHID), connect to the recovery's serial port, install the
// page's release, and check what the unit runs after its restart. In the
// desktop app nothing asks for a device: each comes back under a known USB id
// (desktopAuto). In a browser a device chooser needs a click, so the row
// that needs one shows a button.
// The desktop app's first step for a unit whose stock takes the installer over
// SSH (preparation.ssh): done, the bootloader steps are not needed.
const SSH_STEP = Object.freeze({ id: 'ssh', label: 'Send the fpvOS installer over USB' });
const FLOW = Object.freeze([
  { id: 'restart', label: 'Restart into the bootloader' },
  { id: 'load', label: 'Load the recovery' },
  { id: 'connect', label: 'Connect to the recovery' },
  { id: 'install', label: 'Install fpvOS' },
  { id: 'verify', label: 'Restart and check' },
]);
let preparationAbort = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// inLoader: the unit is already in its bootloader (picked as such on
// Connect, in the app): no stock port, and the restart step is skipped.
// The SSH install, where the app and the unit's stock can do it: the app's
// net and ssh modules, a stock port (not a unit already in its bootloader). A
// unit whose stock is on USB under another id than the P1's (ssh.usb) needs an
// app that opens that one: an older app goes by the bootloader, asking nothing.
function sshFor(choice, port, inLoader) {
  const ssh = choice.profile.meta.preparation?.ssh, app = desktopApp();
  if (!ssh || !app || !port || inLoader || app.needs(ssh.modules).length) return null;
  return !ssh.usb || app.netIds.some((d) => d.vendorId === ssh.usb.vendorId && d.productId === ssh.usb.productId) ? ssh : null;
}

function showFlow(choice, port, { inLoader = false } = {}) {
  // the card's firmware choice starts over at this unit's latest release; a file
  // chosen on another unit's card (or for a connected unit) is not this one's
  const again = state.prepChoice?.profile === choice.profile && state.prepChoice?.unit === choice.unit;
  if (!again) {
    state.localFile = null; $('file').value = '';
    if (state.image && !state.image.catalog) state.image = null;
  }
  if (!again || state.pick !== 'file') state.pick = '';
  state.prepChoice = choice;
  state.flashed = null;
  state.recipe = null; state.recoveryApp = null;
  const steps = [...(sshFor(choice, port, inLoader) ? [SSH_STEP] : []), ...FLOW];
  state.flow = { choice, port, inLoader, status: 'ready', result: null, steps: steps.map((s) => ({ ...s, state: 'todo', detail: '', frac: null, pick: null })) };
  log(inLoader ? `${choice.ui.name} in its bootloader: its install is ready to start` : `${choice.ui.name} on stock: its install is ready to start`);
  render();
  window.scrollTo({ top: 0 });
}

const flowStep = (id) => state.flow?.steps.find((s) => s.id === id);
function setStep(id, patch) {
  const step = flowStep(id);
  if (!step) return;
  Object.assign(step, patch);
  renderFlow();
}

// The release this unit installs: the newest, the unit's own bundle where
// there is one per unit (a P1 ground unit), or the file chosen on the card.
// A bundle per unit is taken only for the unit Connect was told it is: a
// wrong unit's tree leaves it with no picture, so none is guessed.
// The newest release's bundle for the unit this stock install is for, over the
// whole catalog: where the newest release with a bundle per unit has none for
// it, null. The card then chooses nothing by itself: an older release is the
// user's to pick, not dug up in its place.
const flowRelease = (choice) => releaseForUnit(((state.catalog || []).flatMap((r) => r.images
  .filter((i) => i.devices?.includes(choice.profile.meta.id)).map((i) => ({ ...i, release: r.release })))), choice.unit);

// A device for `id`'s step: in the app, the one that appears (no chooser); in
// a browser, the one picked once the row's button is clicked.
function flowDevice(id, request, label, signal) {
  if (desktopApp()) return request(true);
  return new Promise((resolve, reject) => {
    const stop = () => { setStep(id, { pick: null }); reject(Object.assign(new Error('Cancelled.'), { name: 'AbortError' })); };
    if (signal?.aborted) { stop(); return; }
    signal?.addEventListener('abort', stop, { once: true });
    setStep(id, { pick: { label, run: async () => {
      try {
        const got = await request(false);
        if (signal?.aborted) return;
        if (!got || got.length === 0) { setStep(id, { detail: 'No device selected: select it to go on.' }); return; }
        signal?.removeEventListener('abort', stop);
        setStep(id, { pick: null });
        resolve(got);
      } catch (e) {
        if (e.name === 'NotFoundError') setStep(id, { detail: 'No device selected: select it to go on.' });
        else { signal?.removeEventListener('abort', stop); setStep(id, { pick: null }); reject(e); }
      }
    } } });
  });
}

async function runFlow() {
  const f = state.flow;
  if (!f || f.status === 'running' || state.busy || state.connecting) return;
  const { profile, unit, ui } = f.choice;
  const prep = profile.meta.preparation;
  // what the unit card (before the install) has chosen: a release of this unit's, or a file
  const own = state.pick === 'file' ? state.localFile : null, entry = own ? null : pickedRelease();
  if (!entry && !own) return;
  f.entry = entry;
  if (!own && entry.test && !await askTest(entry, ui.name)) return;
  f.status = 'running'; f.result = null;
  // a unit connected meanwhile (another, plugged in beside this one) is not the
  // one this installs on: only the recovery this flow starts is taken
  if (state.link) await disconnect();
  for (const s of f.steps) Object.assign(s, { state: 'todo', detail: '', frac: null, pick: null, hidden: false, label: [SSH_STEP, ...FLOW].find((x) => x.id === s.id).label });
  let at = f.steps[0].id;
  const ssh = sshFor(f.choice, f.port, f.inLoader);
  const password = $('flow-password').value;
  const begin = (id, detail = '') => { at = id; setStep(id, { state: 'active', detail }); log(`${ui.name}: ${flowStep(id).label}`, 'debug'); };
  const done = (id, detail = '') => setStep(id, { state: 'done', detail, frac: null, pick: null });
  const releaseLock = await holdUnitLock();
  state.preparing = true;
  preparationAbort = new AbortController();
  const signal = preparationAbort.signal;
  render();
  let staged = false;
  f.stockVersion = null;
  f.fetched = null;
  try {
    // The release first, while the unit is still on stock: a download that
    // fails leaves no unit in its recovery without a file, and none runs as the
    // recovery's USB network comes up. A unit already in its bootloader is not
    // kept waiting there (it may stop answering): its download comes after.
    if (entry && !f.inLoader) {
      begin(at);
      const file = await downloadRelease(entry, { signal, show: (text, frac) => setStep(at, { detail: text, frac }) })
        .catch((e) => { throw e.name === 'AbortError' ? e : new Error(downloadFailed(e)); });
      f.fetched = { entry, file };
      log(`downloaded ${entry.file}: ${formatBytes(file.size)}`);
      setStep(at, { frac: null });
    }
    if (ssh) staged = await sshInstaller(ssh, { ui, password, signal, begin, done, stockRead: (v) => { f.stockVersion = v; } });
  } catch (e) {
    state.preparing = false; preparationAbort = null; releaseLock?.(); render();
    return flowFailed(at, e);
  }
  if (staged) {
    // the installer comes up as the recovery does: the bootloader steps are not needed
    setStep('restart', { state: 'done', label: 'Restart into the fpvOS installer', detail: 'Stock\'s clean mode starts it' });
    setStep('load', { state: 'done', hidden: true });
    state.preparing = false; preparationAbort = null; releaseLock?.(); render();
  } else try {
    begin('restart', 'Fetching and checking the recovery…');
    // the recovery's files first: a page updated since it was opened finds
    // them gone while the unit is still on stock
    const assets = await prep.loadAssets({ signal, unit });
    // The app's USB access first (on macOS its administrator prompt): a stock
    // loader kept waiting through the prompt stopped answering (a P1 HD VRX,
    // 2026-12-16), so the unit restarts only once the access is there.
    if (globalThis.fpvosDesktop?.usb?.ready) {
      setStep('restart', { detail: 'Asking for USB access…' });
      await globalThis.fpvosDesktop.usb.ready();
    }
    if (f.inLoader) done('restart', 'Already in its bootloader');
    else {
      setStep('restart', { detail: 'Asking stock to restart…' });
      await prep.enterBootloader(f.port, { signal, log: (m, level) => {
        log(m, level);
        if (/not restarted yet/.test(m)) setStep('restart', { detail: 'Stock is still starting; asking again…' });
      } });
      done('restart');
    }

    begin('load', 'Waiting for the bootloader…');
    const [device] = await flowDevice('load', (auto) => navigator.hid.requestDevice({ filters: [prep.hidFilter], ...(auto ? { desktopAuto: 120000 } : {}) }),
      `Select the ${ui.serialName ?? ui.name} (USB download gadget)`, signal);
    if (!device) throw Object.assign(new Error('The bootloader did not appear on USB within two minutes.'), { name: 'NotFoundError' });
    // the bootloader of the stock version read over SSH just before, when the
    // page has it; found by probing otherwise
    const stockVersion = loaderStockVersion(prep, f.stockVersion);
    if (stockVersion !== prep.stockVersion) log(`${ui.name}: the bootloader of stock ${stockVersion}, as read over USB network`, 'debug');
    await prep.loadRecovery(device, { stockVersion, unit, assets, signal, log,
      progress: (text, frac) => setStep('load', { detail: text, frac: frac ?? flowStep('load').frac }) });
    done('load');
    log(`${ui.name} recovery loaded`);
  } catch (e) {
    return flowFailed(at, e);
  } finally { state.preparing = false; preparationAbort = null; releaseLock?.(); render(); }

  try {
    begin('connect', 'Waiting for the recovery to start…');
    await connectRecovery(profile, ui);
    done('connect', state.info ? `${state.info.name}, ${state.info.detail || 'ready'}` : '');

    begin('install', entry ? `fpvOS ${entry.release}` : own.name);
    if (own) { state.localFile = own; state.pick = 'file'; await loadFile(own); }
    else pick(entry.key);
    await go({ confirmed: true });
    if (!state.flashed) {
      const why = selection().issues?.filter((i) => i.level === 'error').map((i) => i.text).join(' ');
      throw new Error(why || 'The install did not start: the page\'s checks refused it (see the log).');
    }
    if (!state.flashed.ok) throw Object.assign(new Error(state.flashed.wrongUnit ? wrongUnitText(state.flashed.wrongUnit) : state.flashed.text),
      { updateTriggered: state.flashed.writing, wrongUnit: state.flashed.wrongUnit });
    for (const s of f.steps) if (s.state !== 'done') Object.assign(s, { state: 'done', frac: null, pick: null });
    // "Done in": the unit came back and said it runs the release (installResult)
    const runs = /^Done in/.test(state.flashed.text);
    if (runs) flowStep('verify').detail = `It runs fpvOS ${entry?.release ?? ''}`.trim();
    f.status = 'done';
    f.result = { ok: true, title: runs ? `Your ${ui.name} runs fpvOS` : 'fpvOS is installed', text: state.flashed.text };
  } catch (e) {
    return flowFailed(at === 'install' && currentStage === 'restart' ? 'verify' : at, e, { staged: staged && at === 'connect' });
  } finally { render(); }
}

// The installer over stock's USB network (preparation.ssh): true once the
// unit was told to restart into it; false when it is not possible here or
// stock refused it (nothing written): the bootloader steps then.
async function sshInstaller(ssh, { ui, password, signal, begin, done, stockRead }) {
  const app = desktopApp();
  begin('ssh', 'Checking the fpvOS installer…');
  const instead = (why) => {
    done('ssh', `Not used: ${why}. The bootloader steps instead.`);
    log(`${ui.name}: no install over USB network: ${why}`, 'warn');
    return false;
  };
  // what was typed (several passwords: comma-separated), then the app's own
  const auth = [...(password.trim() ? [{ password }] : []), ...(app.secrets.includes(ssh.secret) ? [{ secret: ssh.secret }] : [])];
  if (!auth.length) return instead('no stock root password in this app');
  let assets;
  try { assets = await ssh.loadAssets({ signal }); } catch (e) {
    if (e.name === 'AbortError') throw e;
    return instead(e.message);
  }
  // on macOS the app's USB network needs its administrator prompt first
  if (app.usb?.ready) { setStep('ssh', { detail: 'Asking for USB access…' }); await app.usb.ready(); }
  // on Windows, WinUSB on stock's USB network (once per PC, a UAC prompt), as
  // the P1 AIO's recipe does: Windows' own RNDIS driver holds it otherwise
  if (app.os === 'windows' && app.driver?.prepare) {
    setStep('ssh', { detail: 'Preparing USB access (Windows may ask for permission once)…' });
    const { vendorId, productId } = ssh.usb ?? P1_STOCK_NET_USB, id = [vendorId, productId].map((n) => n.toString(16).toUpperCase().padStart(4, '0')).join(':');
    let ready;
    try { ready = await app.driver.prepare(vendorId, productId); } catch (e) {
      return instead(`no WinUSB on stock's USB network (${String(e?.message ?? e)})`);
    }
    if (!ready?.present) return instead(`stock's USB network (${id}) is not on USB`);
    if (ready.installed) log(`${ui.name}: WinUSB is bound to stock's USB network`);
  }
  // Cancel is said at once: a command under way on the unit (a connection
  // tried, the upload) ends by itself first, seconds later
  const cancelling = () => setStep('ssh', { detail: 'Cancelling…', frac: null });
  signal.addEventListener('abort', cancelling, { once: true });
  try {
    await ssh.stage({ app, auth, assets, signal, status: (text) => { if (!signal.aborted || /^Cancel/.test(text)) setStep('ssh', { detail: text, frac: null }); log(text, 'debug'); },
      progress: (frac) => { if (!signal.aborted) setStep('ssh', { frac }); },
      onStock: ({ product, version, hardware, address }) => {
        stockRead?.(version);
        log(`${ui.name}: stock firmware ${[product, version].filter(Boolean).join(' ') || '(version unknown)'}`
          + `${hardware ? ` (hardware ${hardware})` : ''}, read from the unit at ${address}`);
      } });
  } catch (e) {
    if (signal.aborted && e instanceof SshRefused) throw Object.assign(new Error('Cancelled.'), { name: 'AbortError' });
    if (e instanceof SshRefused) return instead(e.message);
    throw e;
  } finally { signal.removeEventListener('abort', cancelling); }
  done('ssh', 'Sent; stock restarts into it');
  log(`${ui.name}: fpvOS installer ${assets.manifest.source_commit.slice(0, 7)} staged over USB network; restarting into stock's clean mode`);
  return true;
}

// The recovery's serial port: in the app, the one that appears; in a browser,
// a port this page was allowed before opens by itself (openForInstall), else the
// row asks for it.
// The last port that would not open, and why: the install card says when
// another program has the recovery's port (a browser's page of this site,
// which reconnects a port it was allowed before by itself).
let lastOpenError = '';

async function connectRecovery(profile, ui) {
  // two minutes, or as long as this unit's recovery can take (preparation.recoveryWait)
  const wait = profile.meta.preparation?.recoveryWait ?? 120000, began = Date.now(), until = began + wait;
  lastOpenError = '';
  const filters = profile.meta.usb;
  let asked = false;
  while (!(state.session && state.info)) {
    if (Date.now() > until) throw new Error(`The recovery did not come up on USB within ${wait / 60000} minutes.`);
    if (!state.link && !state.connecting) {
      if (desktopApp()) {
        // a second open that fails as the first did is not logged again (one try every two seconds)
        try { const port = await navigator.serial.requestPort({ filters, desktopAuto: 3000 }); if (isOurs(port)) await openPort(port, { again: !!lastOpenError }); } catch { /* not yet */ }
        if (heldByAnother(lastOpenError)) setStep('connect', { detail: `The unit is up, but another program has its port open. ${closeHolders()}. The app keeps trying.` });
      } else if (!asked && Date.now() > began + 10000) {
        asked = true;
        flowDevice('connect', async () => { const port = await navigator.serial.requestPort({ filters }); openPort(port); return port; },
          `Select the ${ui.serialName ?? ui.name} serial port`).catch(() => {});
      }
    }
    await sleep(500);
  }
  // what answered must be this unit's recovery: another unit that connected
  // first (plugged in beside it, running fpvOS) would get the install instead.
  // The recovery never says normal or bridge mode; after a failed try it may
  // say that failure, so only those two are refused.
  // The recovery says this unit's flash is another unit's: Connect was told
  // the wrong one. It stops here, before anything is sent to it.
  if (state.wrongUnit) throw Object.assign(new Error(wrongUnitText(state.wrongUnit)), { wrongUnit: state.wrongUnit });
  const other = notTheRecovery({ want: profile, got: state.profile, info: state.info, name: ui.name });
  if (other) throw new Error(other);
  setStep('connect', { pick: null });
}

// A recovery that found another unit's flash (state.wrongUnit): what it is,
// that nothing was written, and how to start again as the right unit.
const wrongUnitAdvice = (wrong) => wrongUnitNext(wrong, preparationNamed(wrong.is));
const wrongUnitWhole = (wrong) => `${wrongUnitText(wrong)} ${wrongUnitAdvice(wrong)}`;

function flowFailed(id, e, { staged = false } = {}) {
  const f = state.flow;
  if (!f) return;
  const text = e.name === 'AbortError' ? 'Cancelled.' : pageWasUpdated(e) ? STALE : e.message;
  setStep(id, { state: 'failed', detail: text, frac: null, pick: null });
  f.status = 'failed';
  // the installer staged over stock's USB network (its files and stock's
  // clean-mode flag on /usrdata) starts at stock's next start, whatever failed after
  const where = staged || e?.staged ? 'The fpvOS installer is on the unit and starts by itself at its next start; stock is otherwise unchanged.'
    : ['ssh', 'restart', 'connect'].includes(id) ? 'Nothing was written to the unit\'s flash.'
    : id === 'load' ? 'Nothing was written to the unit: the recovery runs in RAM only.'
    : 'Stock is still on its own bank.';
  // the unit was told to install: it may still be writing, so no power cut yet
  const wait = e?.updateTriggered ? 'The unit may still be writing its flash: leave it plugged in and powered for 10 minutes. Then unplug' : 'Unplug';
  f.result = { ok: false, text: e?.wrongUnit ? `Nothing was written to the unit's flash. ${wrongUnitAdvice(e.wrongUnit)}`
    : `${where} ${wait} the unit and its power for five seconds, plug it back in, then press Connect${
    staged || e?.staged ? ': it comes up as the fpvOS installer, and its card installs from there (if it comes up on stock, start again).' : ' to start again.'}` };
  log(`${f.choice.ui.name}: ${flowStep(id)?.label ?? id} failed: ${text}`, 'warn');
  render();
}

// Leave the flow: the device list again (or, once installed, the unit's own panel).
// The stock unit unplugged before its install started: the card goes, back
// to the devices (once started, the install's own steps say what happened).
function stockUnplugged() {
  if (!stockReady()) return;
  log(`${state.flow.choice.ui.name}: unplugged`);
  leaveFlow();
}

function leaveFlow() {
  if (state.busy || state.preparing || state.connecting || state.flow?.status === 'running') return;
  state.flow = null; state.recipe = null; state.recoveryApp = null; state.prepChoice = null;
  render();
  window.scrollTo({ top: 0 });
}

function flowAction() {
  const f = state.flow;
  if (!f) return;
  if (f.status === 'ready') runFlow();
  else if (f.status === 'running') {
    if (preparationAbort) preparationAbort.abort();
    else if (downloadAbort) downloadAbort.abort();
    else if (!$('cancel').hidden) $('cancel').click();
  } else leaveFlow();
}

// --------------------------------------------------------------- firmware --

// An image as is, or the one inside a .zip / .xz / .gz / .tar. catalog is the
// published entry it was downloaded for, null for a file the user chose.
async function loadFile(file, catalog = null) {
  if (!file || state.busy) return;
  state.unlockOverride = null;
  state.flashed = null;
  const current = { file, catalog, loading: 'Opening' };
  state.image = current;
  render();
  let opened;
  try {
    opened = await prepareFirmware(file, {
      profile: state.profile,
      onProgress: (text) => {
        if (state.image !== current) return;
        current.loading = text;
        $('file-status').textContent = `${text}…`;
      },
    });
  } catch (e) {
    if (state.image !== current) return;
    state.image = { file, catalog, error: e.message };
    log(`file ${file.name}: ${e.message}`, 'error');
    render();
    return;
  }
  if (state.image !== current) return;   // another file was dropped meanwhile
  // Caddx's VRX image on a VRX running fpvOS: back to stock, with its kernel
  // and device tree, when they go with the stock system the VRX keeps
  if (state.profile?.meta.id === 'fpvos-ar9311' && opened.parsed.profileId === 'ascent-vrx') {
    current.loading = 'Checking the stock system this VRX keeps';
    render();
    const restore = await caddxRestore(opened);
    if (state.image !== current) return;
    if (restore.error) {
      state.image = { file, catalog, error: restore.error };
      log(`file ${file.name}: ${restore.error}`, 'error');
      render();
      return;
    }
    opened = restore;
  }
  const { bytes, name, trail, parsed, md5 } = opened;
  state.image = { file, catalog, ...opened };
  if (catalog && opened.md5 && opened.md5 !== catalog.md5) {
    state.image = { file, catalog, error: 'The downloaded firmware is not the published one (MD5 differs). Reload the page and try again.' };
  }
  log(`file ${[...trail, name].join(' > ')}: ${bytes.length} bytes, ${parsed.boardName ?? 'not an image'} `
    + `${parsed.versionText ?? ''}${md5 ? `, md5 ${md5}` : ''}`);
  render();
}

// A Caddx VRX image for a VRX on fpvOS: the restoration bundle of its stock
// kernel and device tree, or why not. The VRX keeps the stock system it ran
// before fpvOS; only that version's kernel goes with it, so the image's stock
// system must be the one the VRX reports (STOCK_ROOT).
async function caddxRestore(opened) {
  if (opened.parsed.errors.length) return { error: opened.parsed.errors[0] };
  let unit;
  try {
    unit = await unitStockRoot(state.session);
  } catch (e) {
    log(`stock system: ${e.message}`, 'warn');
    return { error: /does not know/.test(e.message)
      ? 'This VRX\'s fpvOS cannot tell which stock image goes with it: install the latest fpvOS first, then choose the stock image again.'
      : `This VRX's stock system could not be read: ${e.message}` };
  }
  let r;
  try {
    r = await vrxStockRestore(opened.bytes, opened.parsed);
  } catch (e) {
    return { error: e.message };
  }
  const keeps = VRX_STOCK_ROOTS[unit];
  const named = (k) => `${k.version} (built ${k.built})`;
  log(`stock system: the VRX keeps ${keeps ? named(keeps) : `one this page does not know (${unit.slice(0, 12)})`}; `
    + `${opened.name} holds ${r.version} (${r.fingerprint.slice(0, 12)})`);
  if (r.fingerprint !== unit) {
    return { error: !keeps
      ? `This VRX keeps a stock version this page does not know, not this ${r.version}: choose Caddx's image of the version it ran before fpvOS.`
      : keeps.version === r.version
        ? `This VRX keeps another build of stock ${keeps.version} than this file: Caddx published ${keeps.version} more than once. Choose the Ascent_G_Gnd_${keeps.version.replaceAll('.', '_')}.img built ${keeps.built}.`
        : `This VRX keeps stock ${named(keeps)}, not ${r.version}: choose Ascent_G_Gnd_${keeps.version.replaceAll('.', '_')}.img to go back to stock. Once it runs stock, any Caddx version installs from here.` };
  }
  const image = await prepareFirmware(new File([r.bundle], `caddx-stock-${r.version}.fwu`));
  image.trail = [...opened.trail, opened.name];
  image.view.facts.unshift(['Back to stock', `Caddx ${r.version}: its kernel and device tree, from ${opened.name}`]);
  return image;
}

// ---------------------------------------------------------------- catalog --

// The images this page offers, published next to it from the fpvOS releases:
// firmware/catalog.json = { releases: [{ release, images: [{ devices: [profile id], file, name, size, md5 }] }] },
// newest release first; file relative to the catalog (or a URL of its own),
// name the one it is sent as. A device with a bundle per unit has one image
// per unit (unit, unitName). A test page's firmware/catalog.json may instead
// point at a catalog elsewhere, { catalog: URL } (a gist's, whose files are
// links pinned to a revision), followed once - as the Flasher Companion app does.
async function loadCatalog() {
  const chosen = chosenGist(location.search);
  if (chosen) { await loadGistCatalog(chosen); return; }
  if (state.gist) {   // back from a test catalog: none of its releases stays on offer
    state.catalog = undefined;
    if (state.image?.catalog) { state.image = null; state.flashed = null; }
  }
  state.gist = null;
  renderGist();
  let catalog = null;
  let url = new URL('firmware/catalog.json', location.href);
  const read = async (u) => {
    const r = await fetch(u, { cache: 'no-cache' });
    return r.ok ? r.json() : null;
  };
  try {
    catalog = await read(url);
    if (typeof catalog?.catalog === 'string' && !catalog.releases) {
      url = new URL(catalog.catalog, url);
      log(`firmware list: ${url.href}`);
      catalog = await read(url);
    }
  } catch { catalog = null; }
  state.catalogUrl = url;
  state.catalog = Array.isArray(catalog?.releases)
    ? catalog.releases.filter((r) => r.release && Array.isArray(r.images)) : null;
  if (state.catalog) log(state.catalog.length ? `firmware releases: ${state.catalog.map((r) => r.release).join(', ')}`
    : 'firmware releases: none published right now');
  showCards(url);
  render();
}

// Live publishes nothing for now: its catalog was read and lists no release
// (tools/live-catalog.json). Not a catalog that could not be read (null), nor
// a test catalog. The Flasher says so in place of a release to choose; the
// catalog box still takes a test catalog.
const unpublished = () => !state.gist && Array.isArray(state.catalog) && state.catalog.length === 0;

// A unit that installs from an SD card (the VRX Pro): the page links the card
// image of the newest release that lists one ({ cards: [{ device, file, name,
// size, sha256 }] }, file resolved against the catalog; a test gist's are its
// own files, gist-catalog.js), instead of the one index.html names, which comes
// back on Live when its catalog lists none (Live's releases list no card: that
// link is its card). A test catalog with no card image of its own, or Live
// while it publishes nothing, offers none: the link is plain words, never an
// image of another release.
// What the page says of the image goes by its release too: only one after
// 2026.12.beta2 updates from this page (cardImageUpdates).
function showCards(catalogUrl) {
  const card = (state.catalog ?? []).flatMap((r) => (Array.isArray(r.cards) ? r.cards : [])
    .map((c) => ({ ...c, release: r.release }))).find((c) => c.device === 'fpvos-vrx-pro' && c.file);
  const updates = !!card && cardImageUpdates(card.release);
  for (const s of document.querySelectorAll('[data-card]')) s.hidden = (s.dataset.card === 'updates') !== updates;
  for (const a of document.querySelectorAll('a.vrxpro-card')) {
    // index.html's link, kept the first time it is replaced
    if (!('defaultHref' in a.dataset)) Object.assign(a.dataset, { defaultHref: a.getAttribute('href'), defaultText: a.textContent });
    if (!card && (unpublished() || state.gist)) {
      a.removeAttribute('href');
      a.textContent = state.gist ? 'its microSD image (none in this test catalog)' : 'its microSD image (none is published right now)';
      a.removeAttribute('title');
      continue;
    }
    if (!card) {
      a.href = a.dataset.defaultHref;
      a.textContent = a.dataset.defaultText;
      a.removeAttribute('title');
      continue;
    }
    a.href = catalogUrl ? new URL(card.file, catalogUrl).href : card.file;
    a.textContent = `its microSD image, ${card.test ? 'test catalog' : 'fpvOS'} ${card.release} ↗`;
    a.title = `${card.name}, ${formatBytes(card.size)}${card.sha256 ? `, sha256 ${card.sha256}` : ''}`;
  }
  if (card) log(`VRX Pro card: ${card.test ? `gist ${card.test.gist}` : 'fpvOS'} ${card.release}, ${card.name}`);
}

// ----------------------------------------------------------- test images --
// A test catalog from a public gist (gist-catalog.js), in place of the page's
// own: a gist id typed in the catalog box by the heading, which puts it in
// the address (?gist=<id or address>). The banner says which gist, or what
// went wrong.
async function loadGistCatalog({ ref, given }) {
  testWarned = null;
  state.gist = { ref, given, loading: !!ref, error: ref ? null : `${JSON.stringify(given)} is not a gist id or address.`, info: null };
  state.catalog = ref ? undefined : null;
  state.catalogUrl = null;
  renderGist();
  render();
  if (!ref) { log(`test catalog: ${state.gist.error}`, 'error'); return; }
  log(`test catalog: gist ${refText(ref)}`);
  try {
    const info = await readGist(ref);
    if (state.gist?.ref !== ref) return;   // another gist was chosen meanwhile
    Object.assign(state.gist, { loading: false, info });
    remember(storage(), ref);   // offered in the field next time
    state.catalog = info.releases;
    state.catalogUrl = new URL(info.apiUrl);
    log(`test catalog: ${info.owner ?? '?'}/${info.id} at ${info.revision?.slice(0, 7) ?? 'its latest'}: ${info.releases.map((r) => r.release).join(', ')}`);
    for (const p of info.problems) log(`test catalog: ${p}`, 'warn');
  } catch (e) {
    if (state.gist?.ref !== ref) return;
    Object.assign(state.gist, { loading: false, error: e.message });
    state.catalog = null;
    log(`test catalog: ${e.message}`, 'error');
  }
  showCards(state.catalogUrl);
  if (!releasesFor(state.profile).some((e) => e.key === state.pick) && !pickedIsFile()) state.pick = '';
  if (state.image?.catalog) { state.image = null; state.flashed = null; }
  renderGist();
  render();
}

// this browser's storage, or null where it is refused (reading localStorage can throw)
const storage = () => { try { return window.localStorage; } catch { return null; } };

// The catalog to read: a gist's (text as typed, or null for the published one).
function useCatalog(text) {
  if (state.busy) { log('the firmware catalog changes once the install is done', 'warn'); renderGist(); return; }
  const url = new URL(location.href);
  if (text != null) url.searchParams.set('gist', parseGistRef(text) ? refText(parseGistRef(text)) : text.trim());
  else url.searchParams.delete('gist');
  history.replaceState(history.state, '', url);
  state.pick = state.pick === 'file' ? 'file' : '';
  loadCatalog();
}

function renderGist() {
  const g = state.gist, banner = $('gist-banner'), box = $('catalog');
  // the box says the catalog on offer, but for what is being typed in it
  const shown = g ? (g.ref ? refText(g.ref) : (g.given ?? '')) : 'Live';
  if (document.activeElement !== box) box.value = shown;
  box.dataset.shown = shown;
  box.toggleAttribute('data-gist', !!g);
  box.title = g ? 'Test catalog from a gist: choose Live to go back' : 'Firmware catalog';
  box.disabled = $('catalog-open').disabled = !!state.busy;
  banner.hidden = !g;
  if (!g) return;
  const info = g.info;
  const name = info ? info.id : g.ref ? refText(g.ref) : '';
  $('gist-banner').title = info?.updated ? `Updated ${new Date(info.updated).toLocaleString()}` : '';
  $('gist-banner-text').textContent = g.loading ? `Reading test catalog ${name}…`
    : g.error ? `Test catalog: ${g.error}`
    : `${name}${info.description ? ` (“${info.description}”)` : ''}, ${info.pinned ? 'pinned at' : 'revision'} `
      + `${info.revision?.slice(0, 7) ?? '?'} · not fpvOS releases${info.problems.length ? ' · some entries left out (see the log)' : ''}`;
  banner.dataset.state = g.loading ? 'loading' : g.error ? 'error' : 'ok';
}

// The warning before a test image, for an install that does not stop at flash()'s own question.
let testWarned = null;
async function askTest(entry, model) {
  const ok = await ask(`Install the test image ${entry.release} on your ${model}?`, testWarning(entry), 'Install the test image');
  testWarned = ok ? entry.key : null;
  return ok;
}

// The catalog box by the heading: Live (the published releases), or a gist
// id or address typed in and Enter. Its list offers Live and the last gist
// read on this browser.
function chooseCatalog(text) {
  closeCatalogList();
  $('catalog').blur();
  const t = String(text ?? '').trim();
  if (!t || /^live$/i.test(t)) { if (state.gist) useCatalog(null); else renderGist(); return; }
  useCatalog(t);
}
let catalogActive = -1;
function openCatalogList() {
  const now = $('catalog').dataset.shown, kept = rememberedGist(storage());
  const options = [['Live', 'fpvOS releases'], ...(kept ? [[kept, 'last test catalog']] : [])];
  $('catalog-list').replaceChildren(...options.map(([value, what], i) => {
    const li = el('li', value);
    li.id = `catalog-option-${i}`;
    li.setAttribute('role', 'option');
    li.dataset.value = value;
    li.setAttribute('aria-selected', String(value === now));
    li.append(el('small', what));
    return li;
  }));
  catalogActive = -1;
  $('catalog-list').hidden = false;
  $('catalog').setAttribute('aria-expanded', 'true');
}
function closeCatalogList() {
  $('catalog-list').hidden = true;
  $('catalog').setAttribute('aria-expanded', 'false');
  $('catalog').removeAttribute('aria-activedescendant');
}
function setCatalogActive(i) {
  const items = [...$('catalog-list').children];
  catalogActive = (i + items.length) % items.length;
  items.forEach((li, n) => li.classList.toggle('active', n === catalogActive));
  $('catalog').setAttribute('aria-activedescendant', items[catalogActive]?.id ?? '');
}
function initGist() {
  const box = $('catalog'), list = $('catalog-list');
  box.onfocus = () => box.select();
  box.onblur = () => { closeCatalogList(); renderGist(); };
  box.onkeydown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) openCatalogList();
      setCatalogActive(catalogActive + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter' && !list.hidden && catalogActive >= 0) {
      e.preventDefault();
      chooseCatalog(list.children[catalogActive].dataset.value);
    } else if (e.key === 'Escape') {
      if (!list.hidden) closeCatalogList(); else box.blur();
    }
  };
  $('catalog-choice').onsubmit = (e) => { e.preventDefault(); chooseCatalog(box.value); };
  // the list's button and options keep the box's focus
  $('catalog-open').onmousedown = list.onmousedown = (e) => e.preventDefault();
  $('catalog-open').onclick = () => {
    if (list.hidden) { box.focus(); openCatalogList(); } else closeCatalogList();
  };
  list.onclick = (e) => { const li = e.target.closest('li'); if (li) chooseCatalog(li.dataset.value); };
}

// A device with a bundle per unit whose units look the same to the page (the
// P1 ground units' updater reports P1_GND on all three): which one is
// connected is asked once per connection, in the Flasher, as for a stock
// unit; its images alone are listed after. Closed unanswered: all of them
// (the installed unit takes only its own bundle, so a wrong one is refused).
function askUnit(releases) {
  if (state.unitId !== undefined || view() !== 'flasher' || !state.link || state.connecting || state.busy
    || inFlow() || document.querySelector('dialog[open]') || !releases.some((e) => e.unit)) return;
  // the units the device's own profile names, whichever of them the catalog
  // lists: a catalog with one unit's bundle does not make the connected unit
  // that one (a test catalog), and a unit it leaves out gets no other's bundle
  const listed = new Map(releases.filter((e) => e.unit).map((e) => [e.unit, e.unitName ?? e.unit]));
  const known = state.profile.meta.preparation?.units;
  const units = known ? known.map((u) => [u.id, listed.get(u.id) ?? u.name]) : [...listed.entries()];
  state.unitId = units.length === 1 ? units[0][0] : null;
  if (units.length < 2) return;
  queueMicrotask(async () => {
    const i = await chooseOne('Which unit is this?',
      'These units look the same over USB. Choose the one that is connected: only its firmware is listed.',
      units.map(([, name]) => name));
    if (!state.link) return;
    state.unitId = units[i]?.[0] ?? null;
    if (state.pick && !releasesFor(state.profile).some((e) => e.key === state.pick) && !pickedIsFile()) state.pick = '';
    render();
  });
}

// The published images for a device, newest first: [{ release, key, ...image }],
// one per release, or one per unit of it where the device has a bundle per
// unit (key: what the firmware choice holds, the release or release/unit).
const releasesFor = (profile) => ((profile && state.catalog) || []).flatMap((r) => {
  // and that the connected unit can run (a Nexus X5: not every air unit image)
  const info = profile === state.profile ? state.info : null;
  const images = r.images.filter((i) => i.devices?.includes(profile.meta.id)
    && (!info || profile.meta.takesImage?.(info, i) !== false));
  // a bundle per unit: only the connected unit's, once it is known (askUnit),
  // or the unit a stock install was started for
  const unit = profile === state.profile ? state.unitId
    : profile === state.flow?.choice.profile ? state.flow.choice.unit : null;
  return (images.some((i) => i.unit) ? images.filter((i) => i.unit && (!unit || i.unit === unit)) : images.slice(0, 1))
    .map((image) => ({ ...image, release: r.release, key: image.unit ? `${r.release}/${image.unit}` : r.release }));
});
// The unit card's unit: the connected one, or before a stock install starts,
// the one it is for (stockReady: the card shows that install's firmware choice)
const stockReady = () => state.flow?.status === 'ready' && !state.link;
const cardProfile = () => (stockReady() ? state.flow.choice.profile : state.profile);
const pickedRelease = () => releasesFor(cardProfile()).find((e) => e.key === state.pick) ?? null;
// a file of your own or a test build: flashed as it is, with all its checks shown
const pickedIsFile = () => state.pick === 'file' || state.pick.startsWith('test:');
const pickedFile = () => state.pick === 'file' ? state.localFile
  : state.testFile && state.pick === `test:${state.testFile.path}` ? state.testFile.file : null;

// A firmware file downloaded (download.js: tried again when the network fails
// it), show(text, frac) saying how it goes.
function download(url, name, { size = 0, sha256 = null, signal = null, text, show }) {
  return downloadFile(url, { name, size, sha256, signal,
    onProgress: (frac) => show(text, frac),
    onRetry: ({ error, attempt, attempts }) => {
      log(`download of ${name}: ${error.message}, trying again (${attempt} of ${attempts})`, 'warn');
      show(`${text}: the connection was interrupted, trying again (${attempt} of ${attempts})`, 0);
    } });
}
const downloadRelease = (entry, { signal, show }) => download(new URL(entry.file, state.catalogUrl ?? new URL('firmware/catalog.json', location.href)),
  entry.name, { size: entry.size, sha256: entry.sha256, signal, text: `Downloading fpvOS ${entry.release}`, show });
const downloadFailed = (e) => (e.name === 'AbortError' ? 'Cancelled: nothing was sent to the unit.'
  : `The download failed (${e.message}). Check the internet connection and try again.`);
// ends the download under way (state.downloading), a wait between two tries too
let downloadAbort = null;

// ------------------------------------------------------------ test builds --

// Images just built, before any release: on the build computer, test-firmware/
// next to index.html (a folder, or a link to the build output) served with a
// directory listing (python3 -m http.server). Every firmware file in it and in
// the folders in it is offered as a test build, whichever unit is connected:
// picking one shows its checks, which say whether this unit can take it. The
// published site has no such folder, so only a page served from this computer
// or a private address looks for one (no 404 in the site's console).
const TEST_DIR = new URL('test-firmware/', location.href);
const BUILD_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[\w-]+\.local)$/.test(location.hostname);
const TEST_FILE = /\.(img|fwu|zip|xz|gz|tgz|tar)$/i;

// the links of a directory listing to what is inside it, null for no listing
async function listDir(dir) {
  const r = await fetch(dir, { cache: 'no-cache' });
  if (!r.ok || !/html/.test(r.headers.get('content-type') ?? '')) return null;
  const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
  const urls = [...doc.querySelectorAll('a[href]')].map((a) => new URL(a.getAttribute('href'), dir))
    .filter((u) => !u.search && !u.hash && u.href.startsWith(dir.href) && u.href !== dir.href);
  return [...new Map(urls.map((u) => [u.href, u])).values()];
}

// Read when the page opens and again on Connect, when the firmware list opens
// and when the page comes back to the front, so a build copied in after the page
// was opened shows up without a reload. One read at a time.
let testScan = null;
function loadTests() {
  if (state.busy) return Promise.resolve();
  testScan ??= scanTests().finally(() => { testScan = null; });
  return testScan;
}

async function scanTests() {
  const found = [];
  let top = null;
  try {
    top = BUILD_HOST ? await listDir(TEST_DIR) : null;
    for (const u of top ?? []) {
      found.push(...((u.pathname.endsWith('/') ? await listDir(u) : [u]) ?? []).filter((f) => !f.pathname.endsWith('/')));
    }
  } catch { /* none */ }
  const tests = found.map((url) => ({ url, path: decodeURIComponent(url.href.slice(TEST_DIR.href.length)) }))
    .filter((t) => TEST_FILE.test(t.path))
    .sort((a, b) => (a.path < b.path ? 1 : -1));
  const names = (list) => list.map((t) => t.path).join(', ');
  const listed = names(tests) !== names(state.tests);
  const changed = listed || state.testDir !== !!top;
  state.testDir = !!top;
  state.tests = tests;
  if (listed && tests.length) log(`test builds in ${TEST_DIR.pathname}: ${names(tests)}`);
  // a test build picked before it was taken away
  if (state.pick.startsWith('test:') && !tests.some((t) => `test:${t.path}` === state.pick)) state.pick = '';
  if (changed) render();
}

// Fetched again on every pick, so a rebuilt image under the same name is the new one.
async function loadTest(path) {
  const test = state.tests.find((t) => t.path === path);
  if (!test || state.busy) return;
  const text = `Fetching ${path}`;
  state.downloading = true;
  downloadAbort = new AbortController();
  render();
  setProgress({ stage: 'download', frac: 0, text });
  try {
    const file = await download(test.url, path.split('/').pop(), { signal: downloadAbort.signal, text,
      show: (said, frac) => setProgress({ stage: 'download', frac, text: said }) });
    state.testFile = { path, file };
    log(`fetched test build ${path}: ${formatBytes(file.size)}`);
  } catch (e) {
    const stopped = e.name === 'AbortError';
    state.flashed = { ok: false, text: stopped ? 'Cancelled.' : `Could not fetch ${path} (${e.message}).` };
    log(`test build ${path}: ${e.message}`, stopped ? 'warn' : 'error');
    setProgress({ stage: 'failed', frac: null, text: 'Failed' });
    return;
  } finally {
    state.downloading = false;
    downloadAbort = null;
    render();
  }
  if (state.pick === `test:${path}`) loadFile(state.testFile.file);
}

// A file of your own: it becomes the selection, checked against the unit.
function chooseLocal(file) {
  if (!file || state.busy) return;
  state.localFile = file;
  state.pick = 'file';
  loadFile(file);
}

function pick(value) {
  if (state.busy) return;
  state.pick = value;
  state.flashed = null;
  state.unlockOverride = null;
  if (value.startsWith('test:')) loadTest(value.slice(5));
  else if (value === 'file' && state.localFile && state.image?.file !== state.localFile) loadFile(state.localFile);
  else render();
}

// The release the stock install flow downloaded before it restarted the unit,
// null for any other image than that one.
function fetchedByFlow(entry) {
  const got = state.flow?.status === 'running' ? state.flow.fetched : null;
  return got && ['file', 'size', 'sha256'].every((k) => got.entry[k] === entry[k]) ? got.file : null;
}

// The main button: the chosen file as it is, or the chosen release downloaded,
// checked against the published MD5, then the same flash.
async function go({ confirmed = false } = {}) {
  if (pickedIsFile()) { await flash({ confirmed }); return; }
  const entry = pickedRelease();
  if (!entry || !state.session || state.busy || state.connecting) return;
  state.downloading = true;
  downloadAbort = new AbortController();
  state.flashed = null;
  render();
  setProgress({ stage: 'download', frac: 0, text: `Downloading fpvOS ${entry.release}` });
  let file;
  try {
    file = fetchedByFlow(entry);
    if (!file) {
      file = await downloadRelease(entry, { signal: downloadAbort.signal, show: (text, frac) => setProgress({ stage: 'download', frac, text }) });
      log(`downloaded ${entry.file}: ${formatBytes(file.size)}`);
    }
  } catch (e) {
    state.flashed = { ok: false, text: downloadFailed(e) };
    log(`download ${entry.file}: ${e.message}`, e.name === 'AbortError' ? 'warn' : 'error');
    setProgress({ stage: 'failed', frac: null, text: 'Failed' });
    return;
  } finally {
    state.downloading = false;
    downloadAbort = null;
    render();
  }
  // unplugged meanwhile (render saw it): nothing is sent to whatever is plugged in next
  if (!state.session) {
    state.flashed = { ok: false, text: 'The unit was unplugged during the download: nothing was sent to it. Plug it back in, press Connect and start again.' };
    setProgress({ stage: 'failed', frac: null, text: 'Failed' });
    render();
    return;
  }
  await loadFile(file, entry);
  if (state.image?.catalog === entry && state.pick === entry.key && canFlash()) await flash({ confirmed });
}

// A file of this page's own version is gone: the page was updated while open.
const STALE = 'This page was updated since you opened it, and the files this step needs went with the old version. '
  + 'Reload the page (Ctrl+F5, or ⌘⇧R on a Mac), then start again.';
const pageWasUpdated = (e) => /HTTP 404\b/.test(e?.message ?? '');

// Problems from the image and the unit together: [{level, text}]
// ?dev: the Developer tools, and installs the page would refuse from the unit's version
function developerPage() { return new URLSearchParams(location.search).has('dev'); }

function selection() {
  return state.operation?.plan ?? evaluateSelection({ info: state.info, profile: state.profile, image: state.image,
    unlockOverride: state.unlockOverride, developer: developerPage(), unit: flowUnit() });
}
// the unit the stock install flow was told this is, or the one the user said
// is connected (askUnit): a bundle for another is refused
const flowUnit = () => (state.flow?.status === 'running' ? state.flow.choice.unit ?? null : state.unitId ?? null);

// ------------------------------------------------------------------ flash --

const STAGES = ['download', 'unlock', 'clean', 'upload', 'install', 'restart'];
let abort = null;

// confirmed: the install flow's own button was the confirmation. An issue with
// `confirm` is said in the question too: a published release is downloaded, and
// so checked, only once Install is pressed.
async function flash({ confirmed = false } = {}) {
  const img = state.image;
  if (!canFlash()) return;
  const profile = state.profile;
  const session = state.session, info = state.info, plan = selection();
  const unlock = plan.unlockSelected;
  const model = profile.meta.describe(info).model;
  const title = img.catalog?.test ? `Install the test image ${img.catalog.release} on your ${model}?`
    : img.catalog ? `Install fpvOS ${img.catalog.release} on your ${model}?`
    : `${unlock ? 'Unlock and flash' : 'Flash'} ${img.parsed.remoteName}?`;
  // a test catalog's image: warned of here, or by the install card before it started (testWarned)
  const ok = (confirmed && (!img.catalog?.test || testWarned === img.catalog.key)) || await ask(title,
    `${plan.issues.filter((i) => i.confirm).map((i) => `${i.text} `).join('')}${img.catalog?.test ? `${testWarning(img.catalog)} ` : ''}${plan.bootstrapSelected ? 'Upload the experimental RAM updater, then select this VRX’s new USB port. Disconnect other VRXs. No backup export is performed. ' : ''}${unlock ? profile.meta.unlock.notice + ' ' : ''}${plan.executionProfile.meta.notices.flash} This flasher is experimental: use it at your own risk.`,
    img.catalog?.test ? 'Install the test image' : img.catalog ? 'Install' : unlock ? 'Unlock and flash' : 'Flash');
  if (!ok || !canFlash() || state.image !== img || state.profile !== profile || state.session !== session
    || state.info !== info || selection().unlockSelected !== unlock) return;

  state.operation = Object.freeze({ plan, session, info, image: img });
  state.flashed = null;
  abort = new AbortController();
  render();
  setProgress({ stage: 'clean', frac: 0, text: 'Starting' });
  const t0 = Date.now();
  // each stage as it starts, in the log, and the last one reached if it fails
  let stage = null;
  const releaseLock = await holdUnitLock();
  const progress = (p) => {
    if (p.stage !== stage) { stage = p.stage; log(`step ${p.stage}: ${p.text ?? ''}`, 'debug'); }
    setProgress(p);
  };
  try {
    // The RAM updater's files, before the unit is sent anything: a page whose
    // release was replaced while it stayed open finds them gone (HTTP 404) and
    // stops here, at the download, with nothing sent and no power cycle to do.
    let bootstrapAssets;
    if (plan.bootstrapSelected) {
      progress({ stage: 'download', frac: null, text: 'Downloading the AR9311 RAM updater' });
      bootstrapAssets = await loadAr9311Bootstrap({ signal: abort.signal });
    }
    if (profile.meta.keepsSettings && profile.meta.describe(info).fpvos && !await keepBeforeInstall(session)) throw new Error('Cancelled: nothing was sent to the unit.');
    const after = await flashFirmware(session, profile, img, {
      info, usbInfo: state.link.port.getInfo(),
      unlock, developer: developerPage(), unit: flowUnit(),
      progress, log, signal: abort.signal, bootstrapAssets,
    });
    const secs = Math.round((Date.now() - t0) / 1000);
    // An fpvOS release: said to run only once the unit, back, says it does.
    const meta = after ? profileForDevice(after, state.link.port.getInfo())?.meta ?? profile.meta : null;
    state.flashed = img.catalog
      ? installResult({ model, release: img.catalog.release, secs, now: after ? meta.describe(after) : null,
        answers: profile.meta.releaseAnswers })
      : { ok: true, text: after ? `Flashed in ${secs} s. The device now reports ${after.firmware || after.name}.`
        : `Flashed in ${secs} s. ${profile.meta.afterFlash && !profile.meta.describe(info).fpvos ? `Stock did not come back, as expected. ${profile.meta.afterFlash}` : 'The device is restarting; reconnect to check it.'}` };
    if (after) { state.info = after; state.profile = profileForDevice(after, state.link.port.getInfo()); state.unlockOverride = null; }
    log(state.flashed.text);
    // the install is done whatever becomes of this
    if (after) await askBanks().then(putBackSettings).catch((e) => log(`settings from before the install: ${e.message}`, 'warn'));
  } catch (e) {
    state.flashed = { ok: false, text: e?.wrongUnit ? wrongUnitWhole(e.wrongUnit) : e.message, writing: !!e?.updateTriggered, wrongUnit: e?.wrongUnit ?? null };
    log(`flash failed${stage ? ` at ${stage}` : ''}: ${e.message}`, 'error');
    if (pageWasUpdated(e)) { state.flashed = { ok: false, text: STALE }; log(STALE, 'warn'); }
    // Once FileEnd went out the unit may be writing its flash (U-Boot and env on a
    // stock Lite): never advise a power cut then, whatever stage the page last showed.
    if (e?.updateTriggered)
      log('The unit may still be writing its flash: leave it plugged in and powered for 10 minutes, then unplug it and its power, plug it back in, and press Connect again.', 'warn');
    // stock's updater stays in update mode until it is power-cycled
    else if (profile.meta.leftInUpdateMode && ['unlock', 'clean', 'upload'].includes(stage))
      log('The unit may still be in update mode: unplug it and its power, plug it back in, then press Connect again.', 'warn');
    const host = profile.meta.diagnostics?.host;
    if (host && profile.meta.describe(info).fpvos)
      log(`For the full picture, while the unit is still in fpvOS or its recovery: ssh root@${host} fpvos-diag --dump > fpvos-diag.txt `
        + '(password root), and send that file with this log.', 'warn');
    setProgress({ stage: 'failed', frac: null, text: 'Failed' });
  } finally {
    releaseLock?.();
    state.operation = null;
    abort = null;
    $('reselect').hidden = true;
    if (state.link?.writer) watchLink(state.link);
    else if (state.link) disconnected();
    render();
  }
}

function canFlash() {
  return !!state.session && !state.busy && !state.connecting && selection().canFlash;
}

let currentStage = null;

function setProgress({ stage, frac, text }) {
  currentStage = stage;
  // the install flow's rows: writing is "Install fpvOS", the restart "Restart and check"
  if (state.flow?.status === 'running' && stage !== 'failed') {
    if (stage === 'restart') {
      if (flowStep('install').state !== 'done') setStep('install', { state: 'done', frac: null });
      setStep('verify', { state: 'active', detail: text ?? '' });
    } else if (stage !== 'done') setStep('install', { state: 'active', detail: text ?? '', frac: frac ?? flowStep('install').frac });
  }
  if (frac != null) $('bar').style.width = `${(frac * 100).toFixed(1)}%`;
  $('bar').dataset.state = stage === 'failed' ? 'failed' : stage === 'done' ? 'done' : 'run';
  $('stage-text').textContent = text;
  delete $('stage-text').dataset.warn;
  $('cancel').hidden = !downloadAbort && (!state.busy || !['unlock', 'clean', 'upload'].includes(stage));
  const idx = STAGES.indexOf(stage);
  document.querySelectorAll('#stages li').forEach((li, i) => {
    li.dataset.state = stage === 'done' || i < idx ? 'done' : i === idx ? 'active' : '';
  });
}

async function networkMode() {
  if (!state.session || !state.profile?.transport.protocol.networkMode || state.busy) return;
  if (!await ask('Enable USB network mode?', state.profile.meta.notices.network, 'Enable')) return;
  try {
    await state.profile.transport.protocol.networkMode(state.session);
  } catch (e) {
    if (!(e instanceof LinkLostError)) log(`network mode: ${e.message}`, 'warn');
  }
  log('asked the device to switch to network mode');
}

// What each mode is, under the switch, and what to expect after switching.
// Bridge mode is kept across power cycles where the unit saves it (the Lite's,
// fpvOS_usb SAVED_MODE); a unit without (the P1, meta.bridgeKept false) starts
// in normal mode again.
const bridgeKept = () => state.profile?.meta.bridgeKept !== false;
const DEVICE_MODE_ABOUT = Object.freeze({
  normal: () => 'Normal: the unit uses its own radio',
  bridge: () => `Bridge: its radio is on USB for another device, until ${bridgeKept() ? 'you switch it back here' : 'it restarts'}`,
});
const DEVICE_MODE_ASK = Object.freeze({
  normal: () => 'The unit stops being a USB radio and flies with its own radio again.',
  bridge: () => 'The unit stops its own radio and video, and its AR8030 shows up on USB for the device it is '
    + `plugged into. It stays that way${bridgeKept() ? ', also after a power cycle,' : ''} until you switch it back to normal here`
    + (bridgeKept() ? '.' : ' or it restarts.')
    + (state.profile?.meta.bridgeNote ? ` ${state.profile.meta.bridgeNote}` : ''),
});
// back in normal mode the page shows the unit again by itself: nothing to say
const DEVICE_MODE_DONE = Object.freeze({
  normal: () => null,
  bridge: () => (bridgeKept()
    ? 'The unit is in bridge mode: plug it into the device that uses its radio. To switch it back, connect it here again.'
    : 'The unit is in bridge mode until it restarts: keep it powered if you move its USB cable to the device that '
      + 'uses its radio. To switch it back, connect it here again, or power it off and on.'),
});

async function switchDeviceMode(to) {
  const from = deviceModeOf(state.info), name = deviceModeRequest(from, to);
  const session = state.session;
  if (!session || !name || state.busy || !state.profile?.transport.protocol.deviceMode) return;
  const restart = from === 'update';
  if (!restart && !await ask(`Switch to ${to} mode?`, DEVICE_MODE_ASK[to](), 'Switch')) return;
  if (state.session !== session || state.busy) return;
  state.modeError = null;
  try {
    const r = await state.profile.transport.protocol.deviceMode(session, name);
    if (r.status !== 0) {
      const text = `The unit refused ${to} mode: ${r.detail || `status ${r.status}`}.`;
      if (restart) state.flashed = { ok: false, text }; else state.modeError = text;
      log(`${to} mode refused: ${r.detail || `status ${r.status}`}`, 'error');
      render();
      return;
    }
    log(`the unit is switching to ${to} mode${r.detail ? ` (${r.detail})` : ''}`);
  } catch (e) {
    if (!(e instanceof LinkLostError)) {
      const text = `Switching to ${to} mode failed: ${e.message}`;
      if (restart) state.flashed = { ok: false, text }; else state.modeError = text;
      log(`${to} mode: ${e.message}`, 'error');
      render();
      return;
    }
    log(`the unit went away while switching to ${to} mode`, 'warn');
  }
  // The unit re-enumerates (bridge mode under other USB IDs): this port is done.
  state.notice = restart ? 'The unit is restarting normally. Connect it again in a few seconds.' : DEVICE_MODE_DONE[to]();
  state.expectMode = to;
  state.backBy = Date.now() + BACK_WITHIN;   // its return is this page's to open (openForInstall)
  await state.link?.close().catch(() => {});
  render();
}

// Sync time: the time zone and clock an install sends by itself (an fpvOS
// goggle's), now. The note says what the unit did with the time: kept by its
// battery clock, or only until it is switched off.
const clockNote = () => `From this computer: ${hostLocation().zone || 'its time zone'}`;
const syncsClock = (profile) => !!profile?.meta.clock || !!profile?.stages?.postflash?.includes(SEND_LOCATION);
async function syncTime() {
  const session = state.session;
  if (!session || state.busy || state.syncing || state.reporting) return;
  state.syncing = true; state.clockNote = 'Setting the time…';
  render();
  try {
    const r = await syncClock(session, { force: true, log });
    const at = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    // An older fpvOS keeps the zone for its next start, and only if none is set.
    const zone = r.location ? ` · ${r.location.zone || r.location.tz}${r.forced ? '' : ' (at its next start, if none is set)'}` : '';
    state.clockNote = !r.time ? (r.location ? 'Time zone set; this fpvOS cannot set the clock yet' : 'Not set: see the log')
      : `Set ${at} from this computer${zone} · ${/power-off/.test(r.time) ? 'until it is switched off' : 'kept by the battery clock'}`;
  } catch (e) {
    state.clockNote = `Sync failed: ${e.message}`;
  } finally {
    state.syncing = false;
    if (state.session === session) render();
  }
}

// ---------------------------------------------------------- configuration --
// HUD layout: what each spot of an fpvOS goggle's Canopy HUD shows, or
// nothing (hud-config.js). Read from the goggle when the Configuration page
// shows it, sent back with Save; kestrel-gnd applies it at once and keeps it.
// The goggle's settings are being read or written, the HUD's, AR's or Wi-Fi's, or its courses (courses/goggles.js): one at a time.
const pagesAtWork = () => [state.hud, state.ar, state.wifi].some((s) => s?.loading || s?.saving || s?.polling);
const settingsAtWork = () => pagesAtWork() || !!state.coursesWork;
const HUD_ABOUT = 'Choose what each spot of the Canopy HUD shows, or hide it, and where the HUD sits on the screen';
function hud() {
  if (state.hud?.session !== state.session) state.hud = { session: state.session };
  return state.hud;
}
async function hudLoad() {
  const h = hud(), session = state.session;
  if (!session || settingsAtWork() || state.busy || state.reporting) return;
  h.loading = true; h.error = null; h.said = null;
  render();
  try {
    h.device = await readHudConfig(session);
    h.draft = { ...h.device.values };
    log(`HUD layout read: ${Object.entries(h.device.values).map(([k, v]) => `${k.replace(/^canopy_/, '')}=${v}`).join(' ')}`, 'debug');
  } catch (e) {
    h.error = /not know|UNKNOWN/i.test(e.message) ? 'This fpvOS is too old to set the HUD from here: update it first.' : e.message;
    log(`the goggle's HUD layout was not read: ${e.message}`, view() === 'configure' ? 'warn' : 'debug');
  } finally {
    h.loading = false;
    if (state.session === session) render();
  }
}
async function hudSave() {
  const h = hud(), session = state.session;
  if (!session || !h.device || settingsAtWork() || state.busy || state.reporting) return;
  h.saving = true; h.error = null; h.said = 'Saving…';
  render();
  try {
    h.device = await writeHudConfig(session, h.device.values, h.draft, { log });
    h.draft = { ...h.device.values };
    h.said = 'Saved: the goggle shows it now';
  } catch (e) {
    h.said = null;
    h.error = `Not saved: ${e.message}`;
    log(`the goggle did not take the HUD layout: ${e.message}`, 'warn');
  } finally {
    h.saving = false;
    if (state.session === session) render();
  }
}
function hudSet(key, id) {
  const h = hud();
  if (!h.draft) return;
  h.draft[key] = id; h.said = null; h.error = null;
  render();
}
const ICON_PATHS = {
  drone: 'M6 6l12 12M18 6L6 18M4 4h4v4H4zM16 4h4v4h-4zM4 16h4v4H4zM16 16h4v4h-4z',
  goggles: 'M2 8h20v8h-7l-3-3-3 3H2z',
};
function hudEl(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
// One blade of the preview, as the goggle lays it out (hud/hud_canopy.cpp):
// the figures in a line, the two tracks, the two rows.
function hudBlade(side, draft) {
  const at = (spot) => draft[spotKey(side, spot)] ?? 'none';
  const spot = (node, id) => {
    node.dataset.spot = spotKey(side, id);
    if (at(id) === 'none') node.classList.add('empty');
    return node;
  };
  const blade = [];
  const head = hudEl('div', 'hud-head');
  ['big', 'small', 'small2'].forEach((id, i) => {
    const f = FIELDS[at(id)];
    const part = spot(hudEl('span', i ? 'small' : 'big'), id);
    if (f?.kind === 'figure') {
      part.append(f.sample[0], hudEl('span', 'unit', f.sample[1]));
      if (head.childElementCount && head.querySelector('[data-spot]:not(.empty)')) head.append(hudEl('span', 'dot', '•'));
    } else if (at(id) !== 'none') part.append(at(id));
    else part.textContent = ' ';
    head.append(part);
  });
  blade.push(head);
  for (const [id, thin] of [['bar1', false], ['bar2', true]]) {
    const f = FIELDS[at(id)];
    const row = spot(hudEl('div', `hud-track${thin ? ' thin' : ''} ${f?.sample[2] ?? 'data'}`), id);
    if (f?.kind === 'track') {
      const blocks = hudEl('span', 'blocks'); blocks.style.setProperty('--lvl', `${Math.round(f.sample[1] * 100)}%`);
      row.append(hudEl('span', 'label', f.sample[0]), blocks);
    } else if (at(id) !== 'none') row.append(hudEl('span', 'label', at(id)));
    blade.push(row);
  }
  for (const id of ['row1', 'row2']) {
    const f = FIELDS[at(id)];
    const row = spot(hudEl('div', 'hud-row'), id);
    if (f?.kind === 'row') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', ICON_PATHS[f.sample[0]]);
      svg.append(path);
      row.append(svg, hudEl('span', '', f.sample[1]));
    } else if (at(id) !== 'none') row.append(hudEl('span', '', at(id)));
    blade.push(row);
  }
  return blade;
}
function renderHud(show, read = show) {
  const h = hud();
  $('hud-layout').hidden = !show;
  // read once per connection, at home, in Configuration or in Mods (it says which other tabs the goggle has, and whether it takes mods)
  if (read && !h.device && !h.loading && !h.error && !state.busy && !state.connecting) { hudLoad(); return; }
  $('hud-editor').hidden = !show || !h.device;
  $('hud-reload').hidden = !show || h.loading || h.saving || !h.error && !h.device;
  $('hud-reload').disabled = state.busy || state.connecting;
  const changed = h.device && h.draft ? Object.keys(h.draft).filter((k) => h.draft[k] !== h.device.values[k]) : [];
  $('hud-note').textContent = h.loading ? 'Reading the goggle’s layout…' : h.error ?? h.said
    ?? (changed.length ? `${changed.length} change${changed.length > 1 ? 's' : ''} not saved yet` : HUD_ABOUT);
  if (!show) return;
  const ready = !!h.device && !h.loading;
  $('hud-save').disabled = !ready || settingsAtWork() || !changed.length || state.busy;
  $('hud-revert').disabled = !ready || !changed.length;
  const placed = ready && placeSupported(h.device);
  $('hud-defaults').disabled = !ready || SIDES.every((side) => SPOTS.every((s) => h.draft[spotKey(side, s.id)] === DEFAULTS[side][s.id]))
    && (!placed || Object.keys(PLACE).every((k) => Number(h.draft[k]) === 0));
  $('hud-status').textContent = h.loading ? 'Reading…' : h.saving ? 'Saving…' : '';
  if (!ready) return;
  // the pickers, made once per reading of the goggle (its fields), then kept in step
  if (h.built !== h.device) {
    h.built = h.device;
    for (const side of SIDES) {
      const set = document.querySelector(`#hud-editor fieldset[data-side="${side}"]`);
      set.querySelectorAll('label').forEach((l) => l.remove());
      for (const s of SPOTS) {
        const key = spotKey(side, s.id);
        const label = hudEl('label', '', s.name);
        const select = hudEl('select');
        select.id = `hud-${key}`;
        for (const c of choicesFor(s.kind, h.device.fields)) {
          const o = hudEl('option', '', c.name); o.value = c.id; select.append(o);
        }
        select.onchange = () => hudSet(key, select.value);
        select.onfocus = () => document.querySelector(`#hud-preview [data-spot="${key}"]`)?.classList.add('focus');
        select.onblur = () => document.querySelector(`#hud-preview [data-spot="${key}"]`)?.classList.remove('focus');
        label.append(select);
        set.append(label);
      }
    }
  }
  for (const side of SIDES) {
    for (const s of SPOTS) {
      const key = spotKey(side, s.id), select = $(`hud-${key}`);
      if (!select) continue;
      if (![...select.options].some((o) => o.value === h.draft[key])) {
        const o = hudEl('option', '', h.draft[key]); o.value = h.draft[key]; select.append(o);
      }
      select.value = h.draft[key] ?? 'none';
      select.classList.toggle('changed', h.draft[key] !== h.device.values[key]);
      select.disabled = h.saving;
    }
    document.querySelector(`#hud-preview .blade.${side}`).replaceChildren(...hudBlade(side, h.draft));
  }
  renderHudPlace(h, placed);
}
// Where the HUD sits: a blade of the preview dragged where it should be, the
// other following as the goggle moves both (kestrel-gnd's ui/hud_place.hpp:
// inset in percent of the width from the sides and of the height from the
// top and bottom, height moving both, neither edge past the screen's). Up and
// down is its height, in and out its inset, snapped to the goggle's steps;
// the arrow keys do the same with the preview focused. A goggle on an older
// fpvOS has no such setting: the blades stay put, and the line says why.
const HUD_PLACE_OLD = 'This goggle’s fpvOS cannot move the HUD yet: update it to set the height and inset from here.';
const HUD_SCALE_OLD = 'This goggle’s fpvOS cannot size the HUD from here yet: update it to set UI Scaling from here.';
const HUD_PLACE_HINT = 'Drag a blade to move the HUD, or focus the preview and use the arrow keys.';
function hudPlaceable() {
  const h = hud();
  return !!h.device && !h.loading && !h.saving && placeSupported(h.device) ? h : null;
}
// A value for key snapped to its step and kept in its range; the draft takes
// it as text, as the goggle's config says it.
function hudPlaceSet(h, key, value) {
  const r = placeRange(h.device, key);
  const v = Math.min(r.max, Math.max(r.min, r.min + Math.round((value - r.min) / r.step) * r.step));
  if (String(v) !== h.draft[key]) hudSet(key, String(v));
}
function renderHudPlace(h, placed) {
  $('hud-place').classList.toggle('unsupported', !placed);
  // its size: UI Scaling, the whole canopy from the screen's edges and bottom
  const sized = !!h.device && scaleSupported(h.device);
  const scale = sized ? Number(h.draft.ui_scale) || 100 : 100, slider = $('hud-ui_scale'), range = placeRange(h.device, 'ui_scale');
  Object.assign(slider, { min: range.min, max: range.max, step: range.step, value: scale, disabled: !sized || h.saving });
  $('hud-ui_scale-value').textContent = placeLabel('ui_scale', scale);
  $('hud-ui_scale-value').classList.toggle('changed', sized && h.draft.ui_scale !== h.device.values.ui_scale);
  $('hud-scale').classList.toggle('unsupported', !sized);
  $('hud-preview').style.setProperty('--hud-scale', String(scale / 100));
  $('hud-place-note').textContent = !placed ? HUD_PLACE_OLD : !sized ? HUD_SCALE_OLD : '';
  for (const key of Object.keys(PLACE)) {
    const value = placed ? Number(h.draft[key] ?? 0) : 0;
    const out = $(`hud-${key}-value`);
    out.textContent = placeLabel(key, value);
    out.classList.toggle('changed', placed && h.draft[key] !== h.device.values[key]);
  }
  const height = placed ? Number(h.draft.hud_height) || 0 : 0, inset = placed ? Number(h.draft.hud_inset) || 0 : 0;
  $('hud-place-centre').disabled = !placed || h.saving || (height === 0 && inset === 0);
  const preview = $('hud-preview');
  preview.style.setProperty('--hud-l', `${inset}%`);
  preview.style.setProperty('--hud-r', `${inset}%`);
  preview.style.setProperty('--hud-b', `${Math.max(0, inset + height)}%`);
  const movable = placed && !h.saving;
  preview.classList.toggle('movable', movable);
  preview.tabIndex = movable ? 0 : -1;
  preview.setAttribute('role', 'group');
  preview.setAttribute('aria-label', movable
    ? `HUD position: height ${placeLabel('hud_height', height)}, inset ${placeLabel('hud_inset', inset)}. ${HUD_PLACE_HINT}`
    : 'HUD preview');
  preview.title = movable ? HUD_PLACE_HINT : '';
}
// The preview's drag: a press on a blade that moves more than a few pixels
// moves the HUD; one that does not is a click (a spot's picker).
function hudPlaceDrag() {
  const preview = $('hud-preview');
  let drag = null, dragged = false;
  preview.addEventListener('pointerdown', (e) => {
    const blade = e.target.closest('.blade'), h = hudPlaceable();
    if (!blade || !h || e.button !== 0) return;
    const box = preview.getBoundingClientRect();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, w: box.width, hgt: box.height, left: blade.dataset.side === 'left',
      height: Number(h.draft.hud_height) || 0, inset: Number(h.draft.hud_inset) || 0, moving: false, blade };
    dragged = false;
  });
  preview.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moving) {
      if (Math.hypot(dx, dy) < 4) return;
      drag.moving = true;
      drag.blade.setPointerCapture(e.pointerId);
      preview.classList.add('dragging');
    }
    const h = hudPlaceable();
    if (!h) return;
    // in from the blade's own side; up from the bottom
    hudPlaceSet(h, 'hud_inset', drag.inset + (drag.left ? dx : -dx) / drag.w * 100);
    hudPlaceSet(h, 'hud_height', drag.height - dy / drag.hgt * 100);
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    dragged = drag.moving;
    preview.classList.remove('dragging');
    drag = null;
  };
  preview.addEventListener('pointerup', end);
  preview.addEventListener('pointercancel', end);
  // a drag's release is not a click on the spot under it
  preview.addEventListener('click', (e) => { if (dragged) { e.stopImmediatePropagation(); dragged = false; } }, true);
  preview.addEventListener('keydown', (e) => {
    const h = hudPlaceable();
    const step = { ArrowUp: ['hud_height', 1], ArrowDown: ['hud_height', -1], ArrowRight: ['hud_inset', 1], ArrowLeft: ['hud_inset', -1] }[e.key];
    if (!h || !step) return;
    e.preventDefault();
    const [key, sign] = step;
    hudPlaceSet(h, key, (Number(h.draft[key]) || 0) + sign * placeRange(h.device, key).step);
  });
  $('hud-ui_scale').oninput = () => {
    const h = hud();
    if (h.device && !h.loading && !h.saving && scaleSupported(h.device)) hudPlaceSet(h, 'ui_scale', Number($('hud-ui_scale').value));
  };
  $('hud-place-centre').onclick = () => {
    const h = hudPlaceable();
    if (h) for (const key of Object.keys(PLACE)) hudPlaceSet(h, key, 0);
  };
}


// AR's and Wi-Fi's settings (ar-config.js), a tab each, drawn from what the goggle says of them: a
// heading per group, a row per setting with what it does, its control and the way
// back to its default. Read when its tab is opened, sent with Save.
const PAGES = {
  ar: { id: 'ar', name: 'AR', about: 'Settings for AR in the goggles. What each quad needs is kept for that quad alone', saved: 'Saved: the goggle uses it now' },
  wifi: { id: 'wifi', name: 'Wi-Fi', about: 'The goggles’ own Wi-Fi network, or one for them to join', saved: 'Saved on the goggles' },
};
function pageOf(p) {
  if (state[p.id]?.session !== state.session) state[p.id] = { session: state.session };
  return state[p.id];
}
// One exchange with the goggle: fn resolves with the page as it is after it.
// keep: the changes not saved yet stay (an action, a refusal).
async function arDo(p, fn, { flag, keep = false, said = null, failed }) {
  const a = pageOf(p), session = state.session;
  // (pressed while this page is being read again by itself: it waits for that reading, and is not lost)
  while (a.polling && flag !== 'polling') await new Promise((r) => setTimeout(r, 50));
  if (!session || state.session !== session || settingsAtWork() || state.busy || state.reporting) return;
  a[flag] = true;
  if (!a.polling) { a.error = null; a.said = null; render(); }
  try {
    // (a game's own options are set on the goggles, on the game's page there: not shown here)
    const got = await fn(session, a), page = { ...got, groups: got.groups.filter((g) => !isGameGroup(g)) };
    const was = a.page && keep ? a : null;
    const draft = arValues(page);
    if (was) for (const i of arItems(was.page)) if (i.key in draft && was.draft[i.key] !== i.value) draft[i.key] = was.draft[i.key];
    a.page = page; a.draft = draft; if (!a.polling) a.said = said?.() ?? null;
  } catch (e) {
    a.error = `${failed}${e.message}`;
    log(`${p.name} settings: ${withoutAddress(e.message)}`, 'warn');
  } finally {
    a[flag] = false;
    if (state.session === session) render();
  }
}
const arLoad = (p, flag = 'loading') => arDo(p, (s) => readArPage(s, p.id, p.name), { flag, keep: true, failed: '' });
// Something is under way on the goggle (joining a network): read again until it is done, while the page is shown.
function arAgain(p, a) {
  if (!a.page?.again || a.page === a.asked) return;
  a.asked = a.page;
  const page = a.page;
  setTimeout(() => {
    if (state[p.id] !== a || a.page !== page) return;
    a.asked = null;
    if (settingsAtWork() || state.busy || state.reporting) return render();
    if (!$(`${p.id}-settings`).hidden) arLoad(p, 'polling');
  }, page.again * 1000);
}
function arSave(p) {
  const a = pageOf(p);
  if (!a.page) return;
  const late = arChanged(a).filter((i) => i.restart).map((i) => i.label);
  arDo(p, (s) => writeArPage(s, a.page, a.draft, { log, id: p.id, name: p.name }), { flag: 'saving', failed: 'Not saved: ',
    said: () => (late.length ? `Saved. When the goggles are next switched on: ${late.join(', ')}` : p.saved) });
}
async function arAction(p, item) {
  const session = state.session;
  if (item.confirm && !await ask(`${item.label}?`, item.confirm, item.label)) return;
  if (state.session !== session) return;
  arDo(p, (s) => doArAction(s, item, { log }), { flag: 'saving', keep: true, failed: `${item.label}: `, said: () => `${item.label}: done` });
}
const arChanged = (a) => (a.page ? arItems(a.page).filter((i) => a.draft[i.key] !== i.value) : []);
function arSet(p, key, value) {
  const a = pageOf(p);
  if (!a.draft || a.loading || a.saving) return;
  a.draft[key] = value; a.said = null; a.error = null;
  render();
}
// A setting's row, and what puts it in step with the draft.
function arRow(p, item, n) {
  const row = hudEl('div', 'ar-row'), about = hudEl('div'), control = hudEl('div', 'control');
  row.dataset.key = item.key;
  const id = `${p.id}-set-${n}`;
  const name = hudEl('span', 'name', item.label); name.id = `${id}-name`;
  const help = hudEl('p', 'help', item.help); help.id = `${id}-help`;
  about.append(name, help);
  row.append(about, control);
  const named = (e) => { e.setAttribute('aria-labelledby', name.id); e.setAttribute('aria-describedby', help.id); return e; };
  if (item.kind === 'action') {
    const b = hudEl('button', '', item.label);
    b.setAttribute('aria-describedby', help.id);
    b.onclick = () => arAction(p, item);
    control.append(b);
    return { row, sync: (a) => { b.disabled = !!(a.loading || a.saving || state.busy); } };
  }
  const steps = [];   // each control kept in step: (value, disabled)
  if (item.kind === 'switch') {
    const both = named(hudEl('div', 'segmented')); both.setAttribute('role', 'radiogroup');
    const buttons = ['on', 'off'].map((v) => {
      const b = hudEl('button', '', v === 'on' ? 'On' : 'Off');
      b.setAttribute('role', 'radio'); b.dataset.value = v;
      b.onclick = () => arSet(p, item.key, v);
      return b;
    });
    both.onkeydown = (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const other = buttons.find((b) => b.getAttribute('aria-checked') !== 'true');
      other.click(); other.focus();
    };
    both.append(...buttons);
    control.append(both);
    steps.push((value, off) => buttons.forEach((b) => {
      const on = b.dataset.value === value;
      b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; b.disabled = off;
    }));
  } else if (item.kind === 'text' || item.kind === 'secret') {
    const input = named(hudEl('input')), wrong = hudEl('p', 'wrong');
    // (new-password, one-time names: the browser must not offer to keep or fill them)
    Object.assign(input, { type: item.kind === 'secret' ? 'password' : 'text', spellcheck: false, autocomplete: item.kind === 'secret' ? 'new-password' : 'off' });
    input.setAttribute('autocapitalize', 'none');
    wrong.id = `${id}-wrong`; wrong.setAttribute('role', 'status');
    input.setAttribute('aria-describedby', `${help.id} ${wrong.id}`);
    input.oninput = () => arSet(p, item.key, item.kind === 'secret' && !input.value ? item.value : encodeText(input.value));
    control.append(input);
    if (item.kind === 'secret') {
      const show = hudEl('label', 'show'), box = hudEl('input');
      box.type = 'checkbox';
      box.onchange = () => { input.type = box.checked ? 'text' : 'password'; };
      show.append(box, ' Show what I type');
      control.append(show);
    }
    control.append(wrong);
    steps.push((value, off) => {
      const text = decodeText(value);
      if (input.value !== text) input.value = text;
      input.placeholder = item.kind !== 'secret' ? '' : value === 'set' ? 'Set. Type a new one to change it' : 'None set';
      input.disabled = off;
      wrong.textContent = textProblem(item, value);
      input.setAttribute('aria-invalid', String(!!wrong.textContent));
    });
  } else {
    const listed = item.kind === 'choice' ? item.choices : item.special;
    const CUSTOM = ' custom';
    const isListed = (value) => listed.some((c) => c.value === value);
    if (listed.length) {
      const select = named(hudEl('select'));
      const option = (value, label) => { const o = hudEl('option', '', label); o.value = value; select.append(o); };
      listed.forEach((c) => option(c.value, c.label));
      if (item.range) option(CUSTOM, item.custom?.label ?? 'Set by hand');
      // (the goggle's own file can hold another, set there by hand)
      else if (!isListed(item.value)) option(item.value, arLabel(item, item.value));
      select.onchange = () => arSet(p, item.key, select.value !== CUSTOM ? select.value
        : !isListed(item.value) ? item.value : item.custom?.value ?? String(item.range.min));
      control.append(select);
      steps.push((value, off) => { select.value = item.range && !isListed(value) ? CUSTOM : value; select.disabled = off; });
    }
    if (item.range) {
      const slide = hudEl('div', 'slide'), input = named(hudEl('input')), out = hudEl('output');
      Object.assign(input, { type: 'range', min: item.range.min, max: item.range.max, step: item.range.step });
      input.oninput = () => arSet(p, item.key, input.value);
      slide.append(input, out);
      control.append(slide);
      steps.push((value, off) => {
        slide.hidden = isListed(value);
        if (!slide.hidden) { input.value = value; out.textContent = arLabel(item, value); input.setAttribute('aria-valuetext', out.textContent); }
        input.disabled = off;
      });
    }
  }
  const back = hudEl('div', 'back'), said = hudEl('span', '', `Default: ${arLabel(item, item.def)}`), reset = hudEl('button', 'link', 'Set to default');
  reset.setAttribute('aria-label', `${item.label}: set to default`);
  if (item.kind === 'text' || item.kind === 'secret') {
    said.hidden = true; reset.textContent = item.kind === 'secret' ? 'Remove the password' : 'Clear';
    reset.setAttribute('aria-label', `${item.label}: ${item.kind === 'secret' ? 'remove' : 'clear'}`);
  }
  reset.onclick = () => arSet(p, item.key, item.def);
  back.append(said, reset);
  control.append(back);
  if (item.restart) about.append(hudEl('p', 'help', 'Takes effect when the goggles are next switched on.'));
  return { row, sync: (a) => {
    const value = a.draft[item.key], off = !!(a.loading || a.saving || state.busy);
    steps.forEach((s) => s(value, off));
    row.classList.toggle('changed', value !== item.value);
    row.hidden = !arShown(item, a.draft);
    reset.hidden = value === item.def; reset.disabled = off;
  } };
}
function arBuild(p, a) {
  const groups = $(`${p.id}-groups`), at = groups.contains(document.activeElement) ? document.activeElement : null;
  const held = at && { key: at.closest('.ar-row')?.dataset.key, tag: at.tagName, type: at.type, from: at.type === 'text' || at.type === 'password' ? at.selectionStart : null };
  // the quads that were folded open stay so over a reading
  const open = new Map([...groups.querySelectorAll('details')].map((d) => [d.dataset.group, d.open]));
  const quads = a.page.groups.filter((g) => g.id.startsWith('quad.'));
  a.rows = [];
  // A part's heading before the first of its groups (AR's: the engine's own, then the quads').
  const build = (g) => {
    const quad = g.id.startsWith('quad.');
    const box = hudEl(quad ? 'details' : 'section', `ar-group${quad ? ' quad' : ''}`);
    box.dataset.group = g.id;
    if (quad) box.open = open.get(g.id) ?? (!!g.badge || quads.length === 1);
    const head = hudEl(quad ? 'summary' : 'h3', '', g.title);
    if (g.badge) head.append(hudEl('span', 'badge', g.badge));
    box.append(head);
    if (g.about) box.append(hudEl('p', 'about', g.about));
    if (g.facts.length) {
      const dl = hudEl('dl', 'ar-facts');
      for (const f of g.facts) { const d = hudEl('div'); d.append(hudEl('dt', '', f.value), hudEl('dd', '', f.label)); dl.append(d); }
      box.append(dl);
    }
    const rows = hudEl('div', 'ar-rows');
    if (g.items.length) box.append(rows);
    const folds = new Map();   // some are folded away under a heading of their own; open while one of them is set
    for (const item of g.items) {
      const r = arRow(p, item, a.rows.length);
      a.rows.push(r);
      if (item.fold && !folds.has(item.fold)) {
        const fold = hudEl('details', 'ar-fold');
        fold.dataset.group = `${g.id} ${item.fold}`;
        fold.open = open.get(fold.dataset.group) ?? g.items.some((i) => i.fold === item.fold && i.value !== i.def);
        fold.append(hudEl('summary', '', item.fold));
        folds.set(item.fold, fold); box.append(fold);
      }
      (item.fold ? folds.get(item.fold) : rows).append(r.row);
    }
    return box;
  };
  groups.replaceChildren(...arParts(a.page).flatMap(({ part, groups: of }) => {
    const boxes = of.map(build);
    if (!part) return boxes;
    const head = hudEl('h2', 'ar-part', part);
    head.dataset.part = part;
    return [head, ...boxes];
  }));
  a.rows.forEach((row) => row.sync(a));
  // read again while someone is typing: they go on where they were
  const back = held?.key && [...groups.querySelectorAll(`.ar-row[data-key="${CSS.escape(held.key)}"] ${held.tag}`)].find((e) => e.type === held.type);
  if (back) { back.focus({ preventScroll: true }); if (held.from != null) back.setSelectionRange(held.from, held.from); }
}
function renderPage(p, show) {
  const a = pageOf(p), el = (name) => $(`${p.id}-${name}`);
  el('settings').hidden = !show;
  if (!show) return;
  if (!a.page && !a.error && !settingsAtWork() && !state.busy && !state.connecting && !state.reporting) { arLoad(p); return; }
  const changed = arChanged(a), work = settingsAtWork(), wrong = changed.some((i) => !arTakes(i, a.draft[i.key]));
  arAgain(p, a);
  el('editor').hidden = !a.page;
  el('reload').hidden = work;
  el('reload').disabled = state.busy || state.connecting;
  el('note').textContent = a.loading ? `Reading the goggle’s ${p.name} settings…` : a.saving ? 'Saving…' : a.error ?? a.said
    ?? (changed.length ? `${changed.length} change${changed.length > 1 ? 's' : ''} not saved yet` : p.about);
  if (!a.page) return;
  if (a.built !== a.page) { a.built = a.page; arBuild(p, a); }
  a.rows.forEach((r) => r.sync(a));
  el('save').disabled = work || wrong || !changed.length || state.busy;
  el('revert').disabled = work || !changed.length;
  el('defaults').disabled = work || arItems(a.page).every((i) => a.draft[i.key] === i.def);
  el('status').textContent = a.loading ? 'Reading…' : a.saving ? 'Saving…' : changed.length ? `${changed.length} not saved` : '';
}

// What the Configuration page says of the connected unit when it has nothing
// to set there, and the page itself: Connect, the unit, then its settings.
function renderConfig({ deviceMode, onFpvos, goggle, about, updaterOnly, name }) {
  // the unit's own settings: its clock and device mode (their rows, drawn by render)
  const settings = !!state.link && !state.connecting && (!$('clock').hidden || !$('device-mode').hidden);
  const linked = !!state.link;
  $('config-connect-box').hidden = linked;
  $('config-unit').hidden = !linked;
  $('config-note').hidden = !state.notice;
  $('config-note').textContent = state.notice ?? '';
  const why = !linked || state.connecting || !state.profile ? ''
    : state.busy ? 'The Flasher is at work on this unit: its settings come back here when it is done.'
    : deviceMode === 'update' ? 'It is in update mode, where its radio and app are off and it has no settings to change.'
    : deviceMode === 'bridge' ? ''
    : !onFpvos ? 'It does not run fpvOS: install it with the Flasher first.'
    : !goggle && !settings ? 'This unit has nothing to set from here yet: the HUD layout is on fpvOS goggles and receivers. Its way back to stock is in the Flasher.'
    : '';
  coursesUnit = !linked ? null : why || (state.connecting || !state.profile ? 'Connecting…' : !goggle ? 'This unit keeps no courses: they are on the Ascent VRX Pro.' : '');
  $('config-why').hidden = !why;
  $('config-why').replaceChildren(why);
  // the top panel only when it says something: connecting, a state beyond Connected, or why no settings
  $('config-start').hidden = linked && $('config-status').hidden && !why;
  if (deviceMode === 'update' && why) {
    const b = document.createElement('button'); b.textContent = 'Restart normally'; b.id = 'config-restart';
    b.disabled = state.busy || state.connecting;
    b.onclick = () => switchDeviceMode('normal');
    $('config-why').append(b);
  } else if (why && /Flasher/.test(why)) {
    const a = document.createElement('a'); a.href = '#flasher'; a.textContent = 'Open the Flasher';
    $('config-why').append(' ', a);
  }
  // a tab per group the unit has: the unit's own first, then the HUD layout, then AR and Wi-Fi on a goggle that has them
  const hudTab = linked && !!goggle && !why && !state.busy;
  const groups = [settings && 'unit', hudTab && 'hud', ...Object.keys(PAGES).map((id) => hudTab && pageSupported(hud().device, id) && id)].filter(Boolean);
  const tab = groups.includes(state.configTab) ? state.configTab : groups[0];
  $('config-tabs').hidden = groups.length < 2;
  for (const b of $('config-tabs').querySelectorAll('[role="tab"]')) {
    b.hidden = !groups.includes(b.dataset.tab);
    b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    b.tabIndex = b.dataset.tab === tab ? 0 : -1;
  }
  $('unit-settings').hidden = tab !== 'unit';
  renderHud(view() === 'configure' && tab === 'hud', ['configure', 'home', 'mods', 'courses'].includes(view()) && hudTab);
  for (const p of Object.values(PAGES)) renderPage(p, view() === 'configure' && tab === p.id);
  // Mods and the Map Editor, pages of their own (mods/mods-view.js and courses/courses-view.js draw them, when they are
  // shown), and their cards at home: on goggles that take them. Their address on a unit that does not: home.
  const h = hud(), mods = hudTab && pageSupported(h.device, 'mods'), maps = hudTab && ['courses', 'maps'].some((id) => pageSupported(h.device, id));
  $('go-mods').hidden = !mods;
  $('go-courses').hidden = !maps;
  if ((view() === 'mods' && !mods || view() === 'courses' && !maps) && linked && !state.connecting && state.profile && !state.busy && (why || !goggle || h.device || h.error)) {
    history.replaceState(history.state, '', `${location.pathname}${location.search}#home`);
    renderView();
  }
  $('mods-settings').hidden = view() !== 'mods';
}

// The Map Editor's way to the goggles (courses/courses-view.js). why: what keeps it from them, in
// words ('' when nothing does; null: no unit, Connect); use(fn): fn(session), with nothing else asked
// of the unit meanwhile.
let coursesUnit = null;
window.fpvosGoggles = {
  get session() { return state.session; },
  get why() { return coursesUnit; },
  log,
  has: (id) => pageSupported(hud().device, id),   // whether the goggle has this page
  async use(fn) {
    const session = state.session;
    if (!session || coursesUnit || state.coursesWork) throw new Error('The goggles are not ready: try again in a moment.');
    state.coursesWork = true;
    render();
    try {
      while (tempReading || pagesAtWork() || state.reporting) await new Promise((r) => setTimeout(r, 50));
      return await fn(session);
    } finally {
      state.coursesWork = false;
      render();
    }
  },
};

// Connect from Configuration or the home page: a stock unit's install is the Flasher's
// The Flasher's view, from wherever Connect was pressed (home): a stock unit
// found there is asked about, and installed, on the Flasher's page.
function openFlasher() {
  if (view() === 'flasher') return;
  history.replaceState(null, '', `${location.pathname}${location.search}#flasher`);
  render();
}

async function connectHere(picked = null) {
  state.toFlasher = true;
  try { await connect(picked); } finally { state.toFlasher = false; }
  render();
}

// ---------------------------------------------------------- device list --
// The desktop app has no chooser for Connect: the units on USB are in a
// select beside Connect, on every view and nowhere else, polled every second
// while nothing is connected; Connect opens the one chosen (the one there,
// when it is alone). None connects by itself.
// Chrome keeps its own chooser (fpvosDesktop.devices is the app's).
const deviceApi = () => globalThis.fpvosDesktop?.devices ?? null;
const devices = { rows: [], chosen: null, polling: false, looking: false };
const LOOK_FOR_LOADERS = '__usb';

// What a row says: the unit (or what it may be) and where it stands.
function deviceRow(item) {
  const info = { usbVendorId: item.usbVendorId, usbProductId: item.usbProductId };
  if (item.kind === 'usb') {
    return { name: 'A unit in its USB bootloader', state: '' };
  }
  const profile = profileForUsb(info);
  if (profile) {
    const same = PROFILES.filter((p) => p.meta.usb.some((u) => u.usbVendorId === info.usbVendorId && u.usbProductId === info.usbProductId));
    const name = item.productName || (same.length === 1 ? profile.meta.name : 'fpvOS unit');
    return { name, state: '' };
  }
  const stock = preparationsForUsb(info);
  if (stock.length === 1) return { name: `${stock[0].ui.name} Stock`, state: '' };
  // units that share a stock port: named by their brand where it is one; the P1's
  // is BETAFPV's and HGLRC's, so neither is named. Connect asks which unit
  const brands = new Set(stock.map((c) => c.ui.name.split(' ')[0]));
  return { name: brands.size === 1 ? `${[...brands][0]} Stock` : 'A unit on stock firmware', state: '' };
}

function deviceListShown() {
  return !!deviceApi() && !state.link && !state.busy && !inFlow();
}

async function pollDevices() {
  const api = deviceApi();
  if (!api || devices.polling) return;
  // before its install starts, a unit in its bootloader has no port to say it
  // was unplugged (stockUnplugged): it is looked for in the list instead
  if (stockReady() && state.flow.inLoader) {
    devices.polling = true;
    let rows = null;
    try { rows = await api.list({ filters: CONNECT_FILTERS, desktopUsb: desktopUsb() }); } catch { /* asked again in a second */ } finally { devices.polling = false; }
    if (rows && stockReady() && !rows.some((r) => r.kind === 'usb')) stockUnplugged();
    return;
  }
  if (!deviceListShown()) { if (devices.rows.length) { devices.rows = []; renderDevices(); } return; }
  devices.polling = true;
  try {
    devices.rows = await api.list({ filters: CONNECT_FILTERS, desktopUsb: desktopUsb() });
  } catch { devices.rows = []; } finally { devices.polling = false; }
  renderDevices();
  // the unit this page just sent away (a mode switch, a restart: state.backBy)
  // is back, alone on USB: opened, once (a tab does it at the port's connect event)
  const [item] = devices.rows;
  if (devices.rows.length === 1 && Date.now() < (state.backBy ?? 0) && item.kind !== 'usb'
    && profileForUsb({ usbVendorId: item.usbVendorId, usbProductId: item.usbProductId })) {
    state.backBy = 0;
    connectDevice(item);
  }
}

async function connectDevice(item) {
  const api = deviceApi();
  let picked;
  try { picked = api.take(item); } catch (e) { log(e.message, 'warn'); pollDevices(); return; }
  if (view() === 'flasher') await connect(picked); else await connectHere(picked);
}

// macOS: units in their USB bootloader are listed once the app may use USB
// (its administrator prompt), asked for by a button rather than at start.
async function lookForLoaders() {
  devices.looking = true; renderDevices();
  try { await globalThis.fpvosDesktop.usb.ready(); } catch (e) { log(`USB access: ${e.message}`, 'warn'); }
  devices.looking = false;
  await pollDevices();
}

// Connect, in the desktop app: the unit chosen in the select
function connectChosen() {
  const item = devices.rows.find((r) => r.id === devices.chosen) ?? (devices.rows.length === 1 ? devices.rows[0] : null);
  if (item) connectDevice(item);
}

// The select beside Connect: the units on USB while none is connected, the
// connected one after; Connect's state follows it (renderConnect).
function renderDevices() {
  const api = deviceApi();
  const select = $('device-select');
  select.hidden = !api;
  if (!api) return;
  const option = (value, text, disabled = false) => { const o = el('option', text); o.value = value; o.disabled = disabled; return o; };
  let options;
  if (state.link || state.busy || inFlow()) {
    // a stock install: the unit it is for, as the user named it
    options = [option('', state.link ? (devices.connectedName ?? 'Connected') : state.flow?.choice.ui.name ?? 'Busy…')];
    devices.chosen = null;
  } else {
    if (!devices.rows.some((r) => r.id === devices.chosen)) devices.chosen = devices.rows[0]?.id ?? null;
    options = devices.rows.map((item) => {
      const r = deviceRow(item);
      return option(item.id, [r.name, r.state].filter(Boolean).join(' · '));
    });
    if (!options.length) options.push(option('', state.connecting ? 'Connecting…' : 'No unit on USB: plug one in', true));
    if (!api.usbListed && desktopUsb().length) {
      options.push(option(LOOK_FOR_LOADERS, devices.looking ? 'Asking for USB access…' : 'Look for a unit in its USB bootloader…', devices.looking));
    }
  }
  const value = devices.chosen ?? '';
  const same = select.options.length === options.length
    && options.every((o, i) => select.options[i].value === o.value && select.options[i].text === o.text && select.options[i].disabled === o.disabled);
  if (!same) select.replaceChildren(...options);
  select.value = value;
  if (select.selectedIndex < 0) select.selectedIndex = 0;
  select.toggleAttribute('data-empty', !devices.rows.length && !state.link);
  select.disabled = !!state.link || !!state.busy || !!state.connecting || inFlow() || devices.looking;
  select.title = select.options[select.selectedIndex]?.text ?? '';
  renderConnect();
}

function chooseDevice() {
  const v = $('device-select').value;
  if (v === LOOK_FOR_LOADERS) { lookForLoaders(); return; }
  devices.chosen = v || null;
  renderDevices();
}

// ------------------------------------------------------------------ views --
// Home and each function are views of this page, named by the address's #:
// an anchor inside a view (#ratings, in the Flasher) shows that view.
const VIEW_TITLES = Object.freeze({ home: '', configure: 'CONFIGURATION', mods: 'MODS', flasher: 'FLASHER', gallery: 'GALLERY', courses: 'MAP EDITOR', diagnostics: 'DIAGNOSTICS' });
// Former names of views: an old link opens the view by its name now.
const VIEW_RENAMED = Object.freeze({ dvr: 'gallery' });
function view() {
  let id = decodeURIComponent(location.hash.slice(1));
  if (VIEW_RENAMED[id]) { id = VIEW_RENAMED[id]; history.replaceState(null, '', `${location.pathname}${location.search}#${id}`); }
  return (id && document.getElementById(id)?.closest('[data-view]')?.dataset.view) || 'home';
}
function renderView() {
  // Connect from Configuration found a stock unit: its install is the Flasher's
  if (state.toFlasher && inFlow()) {
    state.toFlasher = false;
    history.replaceState(null, '', '#flasher');
  }
  const v = view();
  document.body.dataset.view = v;
  for (const node of document.querySelectorAll('main > [data-view]')) node.hidden = node.dataset.view !== v;
  // the log: not on home, and on the Flasher's landing only once it has a warning or an error
  $('quiet').hidden = v === 'home' || (!state.link && !inFlow() && !logTrouble);
  // the header names the app; beside it, the view (none on home)
  $('app-name').textContent = VIEW_TITLES[v];
  $('app-name').hidden = !VIEW_TITLES[v];
  document.title = v === 'home' ? 'fpvOS Companion'
    : `${{ flasher: 'Flasher', configure: 'Configuration', mods: 'Mods', gallery: 'Gallery', courses: 'Map Editor', diagnostics: 'Diagnostics' }[v]} · fpvOS Companion`;
  // Connect / Disconnect, on every view (the unit's name and temperature are in its card)
  const connected = !!state.link;
  // none during a stock unit's install: its flow opens and closes the ports itself
  $('header-connect').hidden = !('serial' in navigator) || inFlow();
  $('goggles-connect').hidden = !('usb' in navigator) || !('serial' in navigator) || !!deviceApi() || connected || inFlow();
  $('goggles-connect').disabled = !!state.busy || !!state.connecting;
  $('goggles-note').hidden = !state.gogglesNote || connected;
  $('goggles-note').textContent = state.gogglesNote ?? '';
  renderConnect();
  $('header-unit').hidden = !connected;   // its words: render()
  if (v === 'home') renderHome();
}

// Connect / Disconnect, an icon: a lime button with the plug apart, or an
// outlined one with the plug in, lit, that turns red on hover (Disconnect);
// it pulses while connecting. Its words are for screen readers and the
// tooltip. In the desktop app Connect needs a unit in the select.
function renderConnect() {
  const b = $('header-connect');
  const connected = !!state.link;
  const label = connected ? 'Disconnect' : state.connecting ? 'Connecting…' : 'Connect';
  b.querySelector('.label').textContent = label;
  b.title = connected ? 'Connected · click to disconnect' : label;
  b.toggleAttribute('data-connecting', !connected && !!state.connecting);
  b.toggleAttribute('data-connected', connected);
  const none = !connected && !!deviceApi() && !devices.rows.length;
  b.disabled = !!state.busy || !!state.connecting || none;
}

// The unit's processor temperature, beside its name wherever the page shows
// it (header, home, Configuration, Flasher), so that it is watched: read with
// the unit's identity (FIND_DEVICE) and again every TEMP_EVERY ms while the
// page is idle with a unit that reports one. Amber from TEMP_WARM, red from
// TEMP_HOT.
const TEMP_EVERY = 10000, TEMP_WARM = 80, TEMP_HOT = 95;
const unitTemp = () => (state.link && !state.connecting && state.info?.cpuTemp > 0 ? state.info.cpuTemp : null);
function withTemp(node, name) {
  node.replaceChildren(name);
  const t = unitTemp();
  if (!t || !name) return;
  const tag = document.createElement('span');
  tag.className = 'temp';
  tag.dataset.level = t >= TEMP_HOT ? 'hot' : t >= TEMP_WARM ? 'warm' : 'ok';
  tag.textContent = `${t} °C`;
  tag.title = `Its processor temperature, read every ${TEMP_EVERY / 1000} s`;
  node.append(' ', tag);
}
let tempReading = false;
async function readTemp() {
  const session = state.session;
  if (!session || !unitTemp() || tempReading || state.busy || state.syncing || state.reporting || settingsAtWork()
    || document.visibilityState !== 'visible' || document.querySelector('dialog[open]')) return;
  tempReading = true;
  try {
    const info = await session.deviceInfo({ timeoutMs: 3000 });
    // (not under an open question: an install's confirmation is for the unit as
    // it was read, and a new reading under it made its Install do nothing)
    if (state.session !== session || !state.info || !(info.cpuTemp > 0) || info.cpuTemp === state.info.cpuTemp
      || document.querySelector('dialog[open]')) return;
    state.info = { ...state.info, cpuTemp: info.cpuTemp };
    render();
  } catch (e) {
    log(`temperature not read: ${e.message}`, 'debug');
  } finally {
    tempReading = false;
  }
}

// The home page's strip: what the Flasher has for the unit plugged in (a
// newer fpvOS, or fpvOS on a unit still on stock); nothing else to say, no
// strip. Its name, firmware and Connect are in the top bar.
function renderHome() {
  const info = state.info, about = info && state.profile ? state.profile.meta.describe(info) : null;
  const connected = !!state.link && !state.connecting;
  // the newest fpvOS this page lists for the unit, against what it reports
  const latest = about ? releasesFor(state.profile)[0]?.release : null;
  const badge = !about || !latest || state.stranded ? null
    : !about.fpvos ? { kind: 'install', text: 'Install fpvOS' }
    : fpvosNewer(latest, info.sdk) ? { kind: 'update', text: `fpvOS ${latest} available` } : null;
  // with a unit connected: Configuration for any unit on fpvOS (an air unit has
  // its Unit tab), the Gallery for fpvOS receivers and goggles; a unit still on
  // stock has only the Flasher
  const known = connected && !!about, full = known && !state.profile.meta.settingsOnly;
  $('go-configure').hidden = !known || !about.fpvos;
  // the Gallery only with a receiver or goggles on fpvOS connected
  $('go-gallery').hidden = !full || !(state.profile.meta.ground && about.fpvos);
  // Diagnostics too: its logs and screenshots are a receiver's or goggles' on fpvOS
  $('go-diagnostics').hidden = !full || !(state.profile.meta.ground && about.fpvos);
  $('home-unit').hidden = !badge || !connected;
  if (badge) {
    $('home-unit-name').textContent = badge.kind === 'install' ? 'This unit runs its stock firmware.' : 'A newer fpvOS is available for this unit.';
    $('home-unit-badge').textContent = badge.text;
    $('home-unit-badge').dataset.kind = badge.kind;
  }
}

// Back to stock where the unit keeps it on its other bank (P1 Air,
// SteadyDigital, and the Lite when fpvOS went on over stock): the updater's
// "stock" request selects that bank and restarts. fpvOS stays on its own
// bank, but only an install from this page starts it again. Units without a
// stock copy are told how to get stock back.
const CADDX_AIR_UPDATE = 'download Caddx\'s Ascent air unit update and install it here with Choose a file: '
  + 'it replaces fpvOS.';
// One line under Stock firmware; the rest (STOCK_RETURN_MORE) in the switch's
// confirmation, or behind How where there is no switch.
const STOCK_RETURN_SHORT = Object.freeze({
  bank: 'Kept on the other bank: switching restarts into it',
  'bank-if-kept': 'Kept on the other bank: switching restarts into it',
  flash: 'Not available: flash a stock image instead',
  restore: 'Not available: flash a stock image instead',
  // the VRX Pro: fpvOS runs from its SD card, stock stays on its flash
  card: 'Take out the fpvOS SD card: it starts stock',
});
const STOCK_RETURN_MORE = Object.freeze({
  // the Lite on an fpvOS from before updates kept stock's bank
  'bank-if-kept': 'An update of this fpvOS may have written over that bank, and the unit then refuses; to go back to stock after one, '
    + CADDX_AIR_UPDATE,
});
const STOCK_SWITCH = new Set(['bank', 'bank-if-kept']);
// A profile's stockReturn: a kind, or a function of what the unit reports.
// A unit this page installs nothing on: a VRX Pro whose fpvOS is from before
// updates over USB (its SD card is written again). The profile's `installs`:
// false, or what it says of the connected unit.
const installsNothing = (profile, info) => {
  const i = profile?.meta.installs;
  return (typeof i === 'function' ? i(info ?? {}) : i) === false;
};
const stockReturnOf = (profile, info) => {
  const r = profile?.meta.stockReturn;
  return (typeof r === 'function' ? r(info ?? {}) : r) ?? null;
};

// Whether an install keeps the stock on the other bank (banks.js), for the
// profile's installIssues and stockReturn; on a VRX Pro, whether its fpvOS
// updates the SD card it runs from (the profile's installs).
async function askBanks() {
  if (!state.session || !state.profile?.meta.readsBanks?.(state.info) || deviceModeOf(state.info) === 'update') return;
  const banks = await readBanks(state.session);
  log(state.profile.meta.stockReturn === 'card'
    ? (banks.cardUpdate ? `card: this fpvOS updates over USB (it runs root ${banks.root}, boot ${banks.boot})` : 'card: this fpvOS does not update its card over USB')
    : `banks: ${banks.keepsStock ? `an install keeps the other one (${banks.other})` : 'this fpvOS installs over the other one'}`);
  state.info = { ...state.info, banks };
}

// Before anything erases a unit's settings: read and kept, or the user says go on.
async function keepBeforeInstall(session, goOn = 'Install anyway') {
  let why;
  try {
    const store = storage();
    if (!store) throw new Error('this browser keeps no data for this page');
    const kept = await keepSettings(session, store);
    log(`settings kept in this browser for the next install${kept.paired ? ', the pairing included' : ' (no paired receiver)'}`);
    return true;
  } catch (e) {
    if (e instanceof LinkLostError) throw e;
    why = e.message;
    log(`settings not kept: ${why}`, 'warn');
  }
  return ask('Its settings could not be kept', `Installing fpvOS again erases the unit's pairing and settings, and they could not be read first (${why}). `
    + 'You would have to pair it with your receiver again.', goOn);
}

// A unit whose install erases its settings gets the kept ones back
// (kept-settings.js). It restarts then: waited for, and asked again who it is.
async function putBackSettings() {
  const { session, link, profile } = state, store = storage();
  if (!session || !store || !profile?.meta.keepsSettings || !profile.meta.describe(state.info).fpvos) return;
  try {
    if (!await giveBackSettings(session, store)) return;
  } catch (e) {
    if (e instanceof LinkLostError) throw e;
    // an fpvOS from before this says it does not know the command
    log(`settings from before the install: ${e.message}`, 'warn');
    return;
  }
  log('the unit took back its pairing and settings from before the install, and restarts');
  // an operation of its own when no install runs, so that the unit leaving is
  // not taken for a disconnection (watchLink)
  const alone = state.operation === null;
  if (alone) state.operation = Object.freeze({ info: state.info });
  try {
    await withTimeout(link.closed, 20000, 'The unit did not restart after taking its settings back.');
    session.reset();
    await link.reopen({ timeoutMs: 60000 });
    session.attach(link);
    state.info = await session.deviceInfo({ timeoutMs: 15000 });
    await askBanks();
    await giveBackSettings(session, store);   // it has them now: the copy goes
  } finally {
    if (alone) { state.operation = null; if (link.writer) watchLink(link); }
  }
}

async function switchToStock() {
  const session = state.session;
  if (!session || state.busy || !STOCK_SWITCH.has(stockReturnOf(state.profile, state.info))) return;
  const which = stockReturnOf(state.profile, state.info);
  if (!await ask('Switch to stock firmware?', 'The unit restarts into the stock firmware kept on its other bank. '
    + 'fpvOS stays installed but does not start again until you install it from this page.'
    + (STOCK_RETURN_MORE[which] ? ' ' + STOCK_RETURN_MORE[which] : ''), 'Switch to stock')) return;
  if (state.session !== session || state.busy) return;
  state.stockError = null;
  if (state.profile.meta.keepsSettings) {
    try {
      if (!await keepBeforeInstall(session, 'Switch anyway')) return;
    } catch (e) {
      log(`stock: ${e.message}`, 'warn');
      return;
    }
    if (state.session !== session || state.busy) return;
  }
  try {
    const r = await state.profile.transport.protocol.deviceMode(session, 'stock');
    if (r.status !== 0) {
      const why = r.detail || `status ${r.status}`;
      log(`stock refused: ${why}`, 'error');
      // the Lite says when its other bank holds no stock (an fpvOS update wrote
      // over it): no switch then, and it is said where it cannot be missed,
      // with the way back - Caddx's update, flashed here
      if (/no (intact )?stock firmware/.test(why)) {
        const cause = /holds fpvOS/.test(why) ? 'an fpvOS update wrote over the stock kept there'
          : 'the stock kept there is damaged';
        state.stockGone = true;
        // nothing left to write over: an install may go on from here
        if (state.info?.banks) state.info = { ...state.info, banks: { ...state.info.banks, stockGone: true } };
        state.stockError = `No stock firmware on the other bank: ${cause}. To go back to stock, ${CADDX_AIR_UPDATE}`;
        render();
        if (await ask('No stock firmware on the other bank', `The unit cannot switch back: ${cause} ("${why}"). `
          + 'To go back to stock, flash Caddx\'s stock firmware: download Caddx\'s Ascent air unit update, then '
          + 'choose it in the Flasher. It replaces fpvOS.', 'Flash stock firmware')) {
          if (view() !== 'flasher') location.hash = '#flasher';
          $('file').click();
        }
        return;
      }
      const hint = /unsupported/.test(why) ? 'Its fpvOS is too old for this; install a newer fpvOS first.' : '';
      state.stockError = `The unit refused to switch to stock: ${why}. ${hint}`.trim();
      render();
      return;
    }
    log(`the unit is switching to stock${r.detail ? ` (${r.detail})` : ''}`);
  } catch (e) {
    if (!(e instanceof LinkLostError)) {
      state.stockError = `Switching to stock failed: ${e.message}`;
      log(`stock: ${e.message}`, 'error');
      render();
      return;
    }
    log('the unit went away while switching to stock', 'warn');
  }
  state.notice = 'The unit is restarting into its stock firmware. To use fpvOS again, connect it and install fpvOS.';
  await state.link?.close().catch(() => {});
  render();
}

// A dialog's answer: its returnValue the moment it closes (call it right after
// showModal). Not its close event: that comes a moment later, so one from an
// earlier showing can arrive once the dialog is open again (a question asked
// right after another was answered) and be taken for this one's answer, and
// this one's answer then goes nowhere. The open attribute's removal is seen
// before anything else runs.
function dialogAnswer(d) {
  return new Promise((resolve) => {
    const seen = new MutationObserver(() => {
      if (d.open) return;
      seen.disconnect();
      resolve(d.returnValue);
    });
    seen.observe(d, { attributes: true, attributeFilter: ['open'] });
  });
}

// One question at a time: the Gallery's own (export-view.js) is asked in the
// same dialog, and one written over another had a single click answer both
// (a recording deleted and an install started). A second waits for the first.
async function ask(title, text, okLabel) {
  const d = $('ask');
  while (d.open) await dialogAnswer(d);
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-ok').textContent = okLabel ?? 'OK';
  d.returnValue = '';
  d.showModal();
  return dialogAnswer(d).then((v) => v === 'ok');
}

// One of several, each a button: resolves to its index, or -1 when cancelled.
function chooseOne(title, text, options) {
  const d = $('unit-choice');
  $('unit-choice-title').textContent = title;
  $('unit-choice-text').textContent = text;
  $('unit-choice-options').replaceChildren(...options.map((label, i) => {
    const b = el('button', label); b.value = String(i); return b;
  }));
  d.returnValue = '';
  d.showModal();
  return dialogAnswer(d).then((v) => (/^\d+$/.test(v) ? Number(v) : -1));
}

// ----------------------------------------------------------------- render --

function render() {
  if (noticeGone()) return;   // it rendered
  renderDevices();
  // Configuration, Mods, the Map Editor and the Gallery are the connected unit's: never open without
  // one, and closed by Disconnect (home instead)
  if (['configure', 'mods', 'courses', 'gallery'].includes(view()) && !state.link && !state.connecting) {
    history.replaceState(history.state, '', `${location.pathname}${location.search}#home`);
  }
  if (view() === 'gallery' && state.profile?.meta.settingsOnly) history.replaceState(history.state, '', `${location.pathname}${location.search}#home`);
  // Diagnostics is a receiver's or goggles' on fpvOS: not open with no unit,
  // nor with an air unit or a unit on stock connected
  if (view() === 'diagnostics' && !state.connecting) {
    const u = reportUnit();
    if (!state.link || (state.info && state.profile && !(u.fpvos && u.ground))) {
      history.replaceState(history.state, '', `${location.pathname}${location.search}#home`);
    }
  }
  const plan = selection();
  const supported = 'serial' in navigator;
  $('unsupported').hidden = supported;
  if (!supported && !window.isSecureContext) {
    $('unsupported').textContent = `Chrome only allows USB serial on https:// pages and on localhost, and this page `
      + `was opened from ${location.origin}. Open it as http://localhost on the computer that serves it, or in `
      + `chrome://flags enable "Insecure origins treated as secure" for ${location.origin}, then relaunch Chrome.`;
  }

  // nothing connected: Connect and its help; connected: the unit
  const info = state.info;
  // the install card stays up while it works with the connected recovery
  const browsing = location.hash === '#supported';
  // a stock unit, before its install starts: the unit card, with the install's
  // firmware choice; its checklist once Install is pressed
  const ready = stockReady();
  $('start').hidden = !!state.link && !inFlow() && !browsing || ready;
  $('device').hidden = !state.link && !ready;
  $('card-exit').hidden = !ready;
  if (ready) $('unit-status').hidden = true;
  $('developer').hidden = !developerPage();
  if (state.link) state.notice = null;
  $('start-note').hidden = !state.notice;
  $('start-note').textContent = state.notice ?? '';

  // fpvOS's device modes: the switch, or the way out of update mode. In bridge
  // mode the radio is another device's: nothing to install until it is back.
  const deviceMode = state.session && state.profile?.transport.protocol.deviceMode ? deviceModeOf(state.info) : null;
  // the switch, in Configuration, on firmware that keeps bridge mode, and
  // always for a unit already in it (then the only way back);
  // installed fpvOS (normal mode): the way back to stock, in the Flasher;
  // a unit whose fpvOS service has no device modes (the VRX) is always fpvOS
  const onFpvos = deviceMode === 'normal' || !!state.session && !!info && !!state.profile
    && !state.profile.transport.protocol.deviceMode && state.profile.meta.describe(info).fpvos;
  const stockReturn = onFpvos ? stockReturnOf(state.profile, info) : null;
  const clock = onFpvos && info?.name === 'fpvOS updater' && syncsClock(state.profile);
  // the way back to stock is the Flasher's (the card's last row); the clock and
  // device mode are Configuration's (its Unit tab)
  $('bridge-note').hidden = deviceMode !== 'bridge';
  for (const to of ['normal', 'bridge']) {
    $(`mode-${to}`).setAttribute('aria-checked', String(deviceMode === to));
    $(`mode-${to}`).disabled = state.busy || state.connecting || !deviceModeRequest(deviceMode, to) && deviceMode !== to;
  }
  $('device-mode-note').textContent = state.modeError ?? DEVICE_MODE_ABOUT[deviceMode]?.() ?? '';
  $('device-mode-note').toggleAttribute('data-error', !!state.modeError);
  $('device-mode').hidden = !(deviceMode === 'bridge' || deviceMode === 'normal' && state.profile.meta.deviceModes?.(state.info));
  $('stock-return').hidden = !stockReturn;
  $('stock-return-note').textContent = state.stockError ?? STOCK_RETURN_SHORT[stockReturn] ?? '';
  $('stock-return-note').toggleAttribute('data-error', !!state.stockError);
  $('stock-switch').hidden = !STOCK_SWITCH.has(stockReturn) || state.stockGone;
  $('stock-recipe').hidden = !STOCK_SWITCH.has(stockReturn) || !state.profile?.meta.stockRecipe || !recipeFor(state.profile);
  $('stock-recipe').disabled = state.busy;
  $('stock-switch').disabled = state.busy || state.connecting;
  $('update-mode').hidden = deviceMode !== 'update';
  // the goggle's clock: on installed fpvOS whose installs send it (not air units)
  $('clock').hidden = !clock || deviceMode === 'bridge';
  if ($('clock').hidden) state.clockNote = null;
  $('sync-time').disabled = state.busy || state.connecting || !!state.syncing;
  $('clock-note').textContent = state.clockNote ?? clockNote();
  $('mode-restart').disabled = state.busy || state.connecting;
  $('firmware').hidden = deviceMode === 'bridge' || !!state.stranded || !!state.wrongUnit || installsNothing(state.profile, state.info);
  const mod = !!state.profile?.meta.settingsOnly;
  $('installs-elsewhere').hidden = mod || !(installsNothing(state.profile, state.info) && deviceMode !== 'bridge');
  $('installs-mod').hidden = !mod;
  const about = info && state.profile ? state.profile.meta.describe(info) : null;
  const deviceName = about?.model ?? (state.stranded ? `${state.stranded.meta.updateModeModel}, in update mode`
    : state.wrongUnit ? `${state.wrongUnit.is}, on the ${state.wrongUnit.chosen} recovery`
    : info ? 'Unsupported device' : 'Connecting…');
  // the unit's name and what it runs: in the top bar, on every view, and nowhere else
  withTemp($('header-unit-name'), deviceName);
  // the desktop app names it in the select beside Connect: here only its temperature
  devices.connectedName = info ? deviceName : null;
  if (deviceApi()) $('header-unit-name').firstChild?.remove();
  // fpvOS's updater in RAM (a stock unit's recovery, or the updater an install
  // restarts into) reports the fpvOS version it was built from: it is not the
  // unit's firmware, and stays only until the next restart
  const updaterOnly = info?.detail === 'clean RAM mode';
  $('header-unit-firmware').textContent = !about ? '' : updaterOnly ? 'Running the fpvOS updater temporarily' : `Runs ${about.firmware}`;
  renderView();
  // Configuration: the Canopy HUD's layout, on the goggles that keep a clock
  // (kestrel-gnd running), never in bridge mode
  renderConfig({ deviceMode, onFpvos, goggle: (clock || mod && onFpvos) && deviceMode !== 'bridge', about, updaterOnly, name: deviceName });

  // what to flash: the newest release for this unit unless something else was chosen
  const releases = releasesFor(cardProfile());
  askUnit(releases);
  // a bundle per unit is chosen for the user only once the user said which unit
  // it is (askUnit, or the unit a stock install is for)
  if (!state.pick && releases.length && (ready ? flowRelease(state.flow.choice)?.release === releases[0].release
    : !releases[0].unit || state.unitId)) state.pick = releases[0].key;
  if (!state.pick && state.localFile) state.pick = 'file';
  const options = [...releases.map((e) => [e.key,
    `fpvOS ${e.release}${e.unitName ? ` · ${e.unitName}` : ''}${e.test ? ' · test image' : e.release === releases[0].release ? ' · latest' : ''}`]),
    // a test build's folder (one per build) is a line under its name in the list
    ...(ready ? [] : state.tests).map((t) => [`test:${t.path}`, `${t.path.split('/').pop()} · test`,
      t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : '']),
    ...(state.localFile ? [['file', `Local file: ${state.localFile.name}`]] : [])];
  // only test builds: none is fetched before it is chosen
  if (!state.pick && options.length) options.unshift(['', releases.length ? 'Choose the firmware for your unit' : 'Choose a test build']);
  if (!options.length) options.push(['', state.catalog === undefined ? 'Looking for fpvOS releases…' : 'No fpvOS release for this device']);
  const key = JSON.stringify(options);
  if ($('release').dataset.key !== key) {
    $('release').dataset.key = key;
    $('release').replaceChildren(...options.map(([value, text, sub]) => {
      const o = el('option', text);
      o.value = value;
      if (sub) o.dataset.sub = sub;
      return o;
    }));
  }
  $('release').value = state.pick;
  $('release').disabled = state.busy || state.connecting || options.length < 2;
  renderPicker();
  $('choose-file').disabled = $('none-file').disabled = state.busy;
  // Live publishes nothing: said above the card, and with no file or test
  // build to install the card shows no empty list and no Install to press
  const nothing = unpublished() && options.every(([value]) => !value) && !pickedIsFile();
  $('firmware').toggleAttribute('data-nothing', nothing);
  $('firmware-none').hidden = !nothing;
  renderCard({ about, updaterOnly, releases, deviceMode, ready });
  // the catalog box: by the landing's heading, or beside the unit's name once one is connected
  const catalogHost = $('start').hidden ? $('device-head') : $('landing-head');
  if ($('catalog-choice').parentNode !== catalogHost) catalogHost.append($('catalog-choice'));
  renderGist();
  $('netmode').disabled = !state.session || !state.profile?.transport.protocol.networkMode || state.busy || state.connecting;
  renderFlow();
  $('recovery-app').hidden = state.recoveryApp == null;
  $('recipe').hidden = state.recipe == null;
  $('unpublished').hidden = !unpublished();
  for (const b of document.querySelectorAll('#recipe button[data-step]')) b.disabled = state.busy || state.preparing;
  $('recipe-file-row').hidden = state.recipe == null || releasesFor(state.recipe.profile).length > 0;
  const unlockFeature = state.profile?.meta.unlock;
  $('unlock-options').hidden = !unlockFeature || !pickedIsFile();
  $('unlock-before-flash').disabled = state.busy || !plan.unlockAvailable;
  $('unlock-before-flash').checked = plan.unlockSelected;
  $('unlock-label').textContent = unlockFeature?.label ?? '';
  $('unlock-hint').textContent = !plan.unlockAvailable ? 'Connect a healthy normal-mode standard VRX with a valid reported firmware version to use preflash unlock.'
    : state.unlockOverride != null ? `Manually ${plan.unlockSelected ? 'enabled' : 'disabled'} for this selection. Signed firmware validation remains enabled.`
    : plan.automaticUnlock ? `Automatically selected for downgrade: ${state.image.parsed.versionText} < ${plan.currentVersion.join('.')}. One-shot RAM overlay; signed firmware validation remains enabled.`
    : !state.image?.md5 || state.image.parsed.profileId !== state.profile.meta.id ? 'Choose a valid matching image to compare with the connected firmware. You can also select unlock manually.'
    : 'Automatically off for equal/newer images. You can enable it manually; signed firmware validation remains enabled.';
  $('stage-unlock').hidden = !plan.unlockSelected;
  $('profile-hint').textContent = cardProfile() ? `Detected: ${cardProfile().meta.name}.`
    : 'Connect a device to select its image from an archive.';
  // Device details: only what the unit really reports and the top bar does not
  // say (its name, firmware and temperature are there). fpvOS's own updater
  // answers with placeholders (its own name, its board, fpvos-<board>): none
  // shown, and no details at all then. Everything it said is in the log (Details).
  $('unit-info').hidden = !info;
  const placeholders = /^fpvOS\b/.test(info?.name ?? '');
  const rows = !info || placeholders ? [] : [
    ['Device', info.name],
    ['Hardware', info.hardware],
    ['Serial', info.serial],
    // an fpvOS unit on stock's updater reports stock's SDK for the vendor's tools
    ['SDK', about?.fpvos ? '' : info.sdk],
  ].filter(([, v]) => v);
  $('unit-more').hidden = !rows.length;
  $('unit-info').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', k), el('dd', v)]));

  // the chosen file's details; a downloaded release is shown only by its checks
  const image = state.image;
  const fromCatalog = !!image?.catalog;
  const img = fromCatalog ? null : image;
  const current = pickedIsFile() ? !!img && img.file === pickedFile() : fromCatalog && image.catalog.key === state.pick;
  $('image-details').hidden = !pickedIsFile() || !current;
  $('file').disabled = state.busy;
  $('file-info').hidden = !img;
  $('file-status').hidden = !img?.loading;
  $('file-status').textContent = img?.loading ? `${img.loading}…` : '';
  const p = img?.parsed;
  $('file-meta').hidden = !p;
  $('sections').hidden = !p?.sections.length;
  if (img) $('file-name').textContent = img.name ?? img.file.name;
  if (p) {
    const headings = $('sections').querySelectorAll('th');
    img.view.columns.forEach((text, i) => { headings[i].textContent = text; });
    $('file-meta').replaceChildren(...img.view.facts.flatMap(([k, v, cls]) => [el('dt', k), el('dd', v, cls)]));
    $('sections').querySelector('tbody').replaceChildren(...img.view.rows.map((row) => {
      const tr = document.createElement('tr');
      row.forEach((text, i) => tr.append(el('td', text, i === 1 || i === 2 ? 'num' : '')));
      return tr;
    }));
  }

  // checks of what is selected: all of them for a file, only what needs
  // attention for a published release
  const cs = current ? plan.issues : [];
  const shown = fromCatalog ? cs.filter((c) => c.level !== 'info') : cs;
  $('checks').replaceChildren(...shown.map((c) => {
    const li = el('li', c.text);
    li.dataset.level = c.level;
    // a check whose way out is the unit's way back to stock: the card's stock row
    if (c.action === 'stock') {
      const a = el('a', 'Return to stock ↓');
      a.href = '#flasher'; a.className = 'check-action';
      a.onclick = (e) => { e.preventDefault(); $('stock-return').scrollIntoView({ behavior: 'smooth', block: 'center' }); };
      li.append(' ', a);
    }
    return li;
  }));
  $('checks').hidden = !shown.length || ready;

  // the main button
  const entry = pickedRelease();
  const installed = !!state.flashed?.ok && current;
  const errors = cs.some((c) => c.level === 'error');
  $('flash').hidden = installed;
  $('flash').disabled = ready ? state.busy || state.connecting || !(entry || state.pick === 'file' && state.localFile)
    : state.busy || state.connecting || !state.session
    || (pickedIsFile() ? !current || !canFlash() : !entry);
  $('flash').textContent = state.downloading ? 'Downloading…'
    : state.operation ? (fromCatalog ? 'Installing…' : 'Flashing…')
    : ready && pickedIsFile() ? 'Install fpvOS from this file'
    : pickedIsFile() ? (plan.unlockSelected ? 'Unlock and flash' : 'Flash this file')
    : entry ? `Install ${entry.test ? 'the test image' : 'fpvOS'} ${entry.release}${entry.unitName ? ` · ${entry.unitName}` : ''}` : 'Install';
  $('cancel').hidden = !downloadAbort && (!state.operation || !['unlock', 'clean', 'upload'].includes(currentStage));
  $('progress').hidden = !state.operation && !state.downloading && !state.flashed;
  $('keep-plugged').hidden = !state.operation;
  $('stage-download').hidden = !fromCatalog && !state.downloading;
  $('result').hidden = !state.flashed;
  $('result-log').hidden = !state.flashed || state.flashed.ok;
  $('result-report-row').hidden = $('result-log').hidden;
  renderReport();
  window.fpvosDiagnostics?.render();
  window.fpvosCourses?.unit();
  window.fpvosMods?.unit();
  if (state.flashed) {
    $('result').dataset.ok = state.flashed.ok;
    $('result').textContent = state.flashed.text;
  }
  const flow = state.flow;
  $('hint').textContent = ready ? [!state.pick ? (state.catalog === undefined ? 'Looking for fpvOS releases…'
      : releases.length ? 'The newest fpvOS release has no build for this unit: choose an older one from the list, or a file.'
      : 'This page has no fpvOS release for this unit yet: choose a file.') : '', flow.choice.ui.confirm ?? '',
    // (in a browser: how the install asks for the unit; the app finds it by itself)
    desktopApp() ? '' : 'When the unit comes back as a new USB device, your browser asks you to select it: its step shows a button.']
      .filter(Boolean).join(' ')
    : !state.link ? 'Connect a device first.'
    : state.stranded ? 'An earlier attempt left it in update mode, where it cannot be checked. Unplug it and its power, '
      + 'wait a few seconds, plug it back in, then press Connect again: it starts normally, and the install can start over.'
    : state.busy || state.connecting ? ''
    : installed ? 'Done. You can unplug the device.'
    : !state.pick ? (state.catalog === undefined ? 'Looking for fpvOS releases…'
      : releases.length ? 'Choose the firmware for your unit. The wrong one leaves it with no picture.'
      : state.tests.length ? 'Choose a test build, or a local file.'
      : state.testDir ? 'No fpvOS release for this device, and no test build in test-firmware/. Choose a file.'
      : 'This page has no fpvOS release for this device yet. Choose a file.')
    : pickedIsFile() ? (!current ? 'Choose a firmware image.' : img.loading ? 'Unpacking the firmware.'
      : errors ? 'Fix the problems above first.' : '')
    : errors ? 'This release cannot be installed on this device.'
    : info?.detail === 'clean RAM mode' ? 'It is running the fpvOS updater temporarily: this installs the chosen release.' : '';
}

// The unit's card: its kind's glyph and what the card does for it (the title),
// what it runs (from) and what it installs (to: the firmware choice), and
// the chosen release's notes.
// (fpvOS keeps its lowercase f: it is a name)
const capital = (s) => (/^fpvOS\b/.test(s) ? s : s.charAt(0).toUpperCase() + s.slice(1));
function renderCard({ about, updaterOnly, releases, deviceMode, ready }) {
  const meta = cardProfile()?.meta;
  // a stock install's unit: named by the user's choice, not by what it reports
  const unitName = ready ? state.flow.choice.ui.name : about?.model ?? '';
  const kind = !meta ? '' : !meta.ground ? 'air' : /goggle/i.test(unitName) ? 'goggles' : 'receiver';
  $('device-glyph').dataset.kind = kind;
  $('device-glyph').style.display = kind ? '' : 'none';
  const latest = releases[0]?.release;
  $('device-title').textContent = ready ? 'Install fpvOS'
    : state.stranded ? 'Left in update mode'
    : state.wrongUnit ? 'Not this unit\'s recovery'
    : deviceMode === 'bridge' ? 'In bridge mode'
    : meta?.settingsOnly ? 'fpvOS as a TinkerGlass mod'
    : installsNothing(cardProfile(), state.info) ? 'fpvOS from an SD card'
    : !about ? (state.connecting ? 'Connecting…' : 'Unsupported device')
    : !about.fpvos || updaterOnly ? 'Install fpvOS'
    : latest && fpvosNewer(latest, state.info.sdk) ? 'Update fpvOS' : 'Reinstall fpvOS';
  // from: what it runs; to: the chosen firmware, its size
  $('from-name').textContent = ready ? (state.flow.inLoader ? 'Its USB bootloader' : 'Stock firmware')
    : !about ? '—' : updaterOnly ? 'The fpvOS updater' : capital(about.firmware);
  $('from-sub').textContent = ready ? unitName : updaterOnly ? 'running temporarily, until it restarts' : '';
  const entry = pickedRelease(), file = pickedFile();
  // a file: the fpvOS it installs once unpacked, and its size
  const unpacked = file && state.image?.file === file ? state.image : null;
  $('to-sub').textContent = entry?.size ? formatBytes(entry.size)
    : file ? [unpacked?.loading ? 'Unpacking…' : unpacked?.parsed?.versionText ? `${/^fpvos/.test(unpacked.parsed.profileId ?? '') ? 'fpvOS ' : ''}${unpacked.parsed.versionText}` : '', formatBytes(file.size)].filter(Boolean).join(' · ') : '';
  // the release's notes: a published release's, never a test image's
  $('release-notes').hidden = !entry || !!entry.test;
  if (entry && !entry.test) $('release-notes').href = `https://github.com/gehee/fpvOS/releases/tag/${encodeURIComponent(entry.release)}`;
}

// The firmware list, drawn by the page over the hidden select: a button that
// shows the choice, and a list that opens under it (mouse or arrow keys).
// A long name is cut short in the button and wraps in the list; tags stay whole.
function pickerItem(option, i) {
  const [name, ...tags] = option.textContent.split(' · ');
  const li = document.createElement('li');
  const label = el('span', name, 'name');
  if (option.dataset.sub && i >= 0) label.append(el('small', option.dataset.sub));
  li.append(label);
  li.id = `release-option-${i}`;
  li.setAttribute('role', 'option');
  li.dataset.value = option.value;
  li.setAttribute('aria-selected', String(option.value === $('release').value));
  for (const t of tags) li.append(el('span', t, 'tag'));
  return li;
}

function renderPicker() {
  const select = $('release'), button = $('release-button'), list = $('release-list');
  const options = [...select.options];
  const chosen = options.find((o) => o.value === select.value) ?? options[0];
  button.replaceChildren(...(chosen ? [...pickerItem(chosen, -1).childNodes] : []));
  button.disabled = select.disabled;
  if (select.disabled) closePicker();
  list.replaceChildren(...options.map(pickerItem));
}

let pickerActive = -1;
function openPicker() {
  if ($('release-button').disabled) return;
  loadTests();
  const items = [...$('release-list').children];
  $('release-list').hidden = false;
  $('release-button').setAttribute('aria-expanded', 'true');
  setPickerActive(Math.max(0, items.findIndex((li) => li.getAttribute('aria-selected') === 'true')));
}
function closePicker() {
  $('release-list').hidden = true;
  $('release-button').setAttribute('aria-expanded', 'false');
}
function setPickerActive(i) {
  const items = [...$('release-list').children];
  pickerActive = Math.min(Math.max(i, 0), items.length - 1);
  items.forEach((li, n) => li.classList.toggle('active', n === pickerActive));
  items[pickerActive]?.scrollIntoView({ block: 'nearest' });
  $('release-button').setAttribute('aria-activedescendant', items[pickerActive]?.id ?? '');
}
function choosePicked(value) {
  closePicker();
  if (value == null) return;
  $('release-button').focus();
  if (value !== $('release').value) { $('release').value = value; $('release').dispatchEvent(new Event('change')); }
}

function el(tag, text, cls) {
  const e = document.createElement(tag);
  e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

// ------------------------------------------------------------ flow card --
// Installing from stock takes the page: the device list and Connect step
// aside for the unit's card, until the user leaves (All devices). A browser
// or app install shows its checklist; the desktop app's recipe panel and the
// Companion hand-off carry their own steps under the same title.
const inFlow = () => state.flow != null || state.recipe != null || state.recoveryApp != null;
function renderFlow() {
  const on = inFlow();
  $('flow').hidden = !on;
  // (before a stock install starts the unit card shows it: not hidden by the flow)
  for (const node of [$('start'), document.body]) if (on && !stockReady()) node.dataset.flow = ''; else delete node.dataset.flow;
  if (!on) return;
  // the flow's panel has no summary to open it by: it is open
  for (const id of ['recipe', 'recovery-app']) $(id).open = true;
  const f = state.flow, ui = (f?.choice ?? state.prepChoice)?.ui ?? getProfile('fpvos-p1-air').meta.preparation.ui;
  const entry = f?.entry ?? null;
  $('flow-title').textContent = `Install fpvOS on your ${ui.name}`;
  $('flow-sub').textContent = !f ? ''
    : f.status === 'ready' ? `${entry ? `fpvOS ${entry.release}${entry.unitName ? ` for the ${entry.unitName}` : ''}` : 'fpvOS'} goes on the bank stock is not on: stock stays installed, and still starts if anything fails. Keep the unit on external power until the end.`
    : f.status === 'running' ? 'Keep the unit plugged in and on power. Each step runs on its own.'
    : '';
  $('flow-exit').disabled = state.busy || state.preparing || state.connecting || f?.status === 'running';
  for (const id of ['flow-list', 'flow-actions', 'flow-note', 'flow-links']) $(id).hidden = !f;
  // the SSH install's password, where this app has none built in (a development build)
  const ssh = f && sshFor(f.choice, f.port, f.inLoader);
  $('flow-password-row').hidden = !ssh || f.status !== 'ready' || desktopApp().secrets.includes(ssh.secret);
  if (ssh) $('flow-password-label').textContent = `${ssh.passwordLabel}, for the install over USB (about a minute; several: separate them with commas; empty: the bootloader, about 6 minutes):`;
  if (!f) { $('flow-result').hidden = true; return; }
  $('flow-list').replaceChildren(...f.steps.filter((step) => !step.hidden).map((step) => {
    const li = el('li');
    li.dataset.state = step.state;
    if (step.state === 'active') li.setAttribute('aria-current', 'step');
    const body = el('div');
    body.append(el('span', step.label, 'label'), el('span', step.detail, 'detail'));
    if (step.state === 'active' && step.frac != null) {
      const track = el('div', '', 'track'), bar = el('div', '', 'bar');
      bar.style.width = `${(step.frac * 100).toFixed(1)}%`;
      track.append(bar); body.append(track);
    }
    if (step.pick) {
      const b = el('button', step.pick.label, 'solid pick');
      b.onclick = () => step.pick?.run();
      body.append(b);
    }
    li.append(el('span', '', 'mark'), body);
    return li;
  }));
  $('flow-result').hidden = !f.result;
  if (f.result) {
    $('flow-result').replaceChildren(...(f.result.title ? [el('strong', f.result.title), el('br')] : []), f.result.text);
    $('flow-result').dataset.kind = f.result.ok ? 'done' : 'failed';
  }
  const go = $('flow-go');
  const cancellable = f.status === 'running' && (preparationAbort != null || downloadAbort != null || !$('cancel').hidden);
  go.textContent = { ready: 'Install fpvOS', running: 'Cancel', done: 'Done', failed: 'Back to all devices' }[f.status];
  go.hidden = f.status === 'running' && !cancellable;
  go.className = f.status === 'running' ? 'big' : 'solid big';
  go.disabled = f.status === 'ready' && (state.busy || state.connecting);
  $('flow-note').textContent = f.status === 'ready'
    ? `${f.choice.ui.confirm ?? ''} ${desktopApp() ? 'Nothing else to click: the app finds the unit at each step.' : 'When the unit comes back as a new USB device, your browser asks you to select it: its step shows a button.'}`.trim()
    : '';
  $('flow-links').hidden = f.status !== 'failed';
}

// ------------------------------------------------------------------ wiring --

function init() {
  window.addEventListener('hashchange', () => {
    const v = view();
    render();
    // a new view starts at its top; an anchor in the same view is the browser's to scroll to
    if (document.body.dataset.shown !== v) window.scrollTo({ top: 0 });
    document.body.dataset.shown = v;
  });
  document.body.dataset.shown = view();
  setInterval(readTemp, TEMP_EVERY);
  render();
  initGist();
  loadCatalog();
  loadTests();
  // a build copied into test-firmware/ while the page was open
  window.addEventListener('focus', () => loadTests());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadTests(); });
  if (!('serial' in navigator)) return;

  // the Flasher connects as its Connect does; elsewhere a stock unit's install goes to the Flasher
  // in the desktop app Connect opens the unit chosen beside it, not a chooser
  $('header-connect').onclick = () => (state.link ? disconnect()
    : deviceApi() ? connectChosen()
    : view() === 'flasher' ? connect() : connectHere());
  $('goggles-connect').onclick = connectGoggles;
  if (deviceApi()) {
    $('start-lead').textContent = 'Plug your device into this computer with a USB cable, choose it at the top right, then press Connect.';
    $('device-select').onchange = chooseDevice;
    setInterval(pollDevices, 1000);
  }
  $('config-tabs').onclick = (e) => { const b = e.target.closest('[role="tab"]'); if (b) { state.configTab = b.dataset.tab; render(); } };
  $('config-tabs').onkeydown = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = [...$('config-tabs').querySelectorAll('[role="tab"]:not([hidden])')];
    const at = tabs.findIndex((b) => b.getAttribute('aria-selected') === 'true');
    const next = tabs[(at + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    state.configTab = next.dataset.tab; render(); next.focus();
  };
  $('hud-save').onclick = hudSave;
  for (const p of Object.values(PAGES)) {
    $(`${p.id}-save`).onclick = () => arSave(p);
    $(`${p.id}-reload`).onclick = () => arLoad(p);
    $(`${p.id}-revert`).onclick = () => { const a = pageOf(p); a.draft = arValues(a.page); a.said = a.error = null; render(); };
    $(`${p.id}-defaults`).onclick = () => { const a = pageOf(p); for (const i of arItems(a.page)) a.draft[i.key] = i.def; a.said = a.error = null; render(); };
  }
  $('hud-reload').onclick = () => { const h = hud(); h.device = null; h.error = null; h.said = null; hudLoad(); };
  $('hud-revert').onclick = () => { const h = hud(); if (h.device) { h.draft = { ...h.device.values }; h.said = null; h.error = null; render(); } };
  $('hud-defaults').onclick = () => {
    const h = hud();
    if (!h.draft) return;
    for (const side of SIDES) for (const s of SPOTS) h.draft[spotKey(side, s.id)] = DEFAULTS[side][s.id];
    // and where it sits, back where it always was (on a goggle that can move it)
    if (placeSupported(h.device)) for (const key of Object.keys(PLACE)) h.draft[key] = '0';
    h.said = null; h.error = null; render();
  };
  hudPlaceDrag();
  $('hud-preview').onclick = (e) => { const spot = e.target.closest('[data-spot]'); if (spot) $(`hud-${spot.dataset.spot}`)?.focus(); };
  $('flow-exit').onclick = leaveFlow;
  $('card-exit').onclick = leaveFlow;
  $('flow-go').onclick = flowAction;
  $('flow-log').onclick = () => navigator.clipboard.writeText(logText());
  for (const id of ['save-report', 'flow-report', 'result-report']) $(id).onclick = saveReport;
  $('netmode').onclick = networkMode;
  for (const to of ['normal', 'bridge']) $(`mode-${to}`).onclick = () => { if (deviceModeOf(state.info) !== to) switchDeviceMode(to); };
  $('mode-restart').onclick = () => switchDeviceMode('normal');
  $('stock-switch').onclick = () => switchToStock();
  $('stock-recipe').onclick = () => stockThroughLoader();
  $('sync-time').onclick = syncTime;
  $('reselect').onclick = reselect;
  // before a stock install, the card's button starts it (its checklist then)
  $('flash').onclick = () => (stockReady() ? flowAction() : go());
  $('release').onchange = () => pick($('release').value);
  $('release-button').onclick = () => ($('release-list').hidden ? openPicker() : closePicker());
  $('release-list').onclick = (e) => { const li = e.target.closest('li'); if (li) choosePicked(li.dataset.value); };
  $('release-list').onmousemove = (e) => {
    const li = e.target.closest('li');
    if (li) setPickerActive([...$('release-list').children].indexOf(li));
  };
  $('release-button').onkeydown = (e) => {
    const open = !$('release-list').hidden;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) openPicker();
      else setPickerActive(pickerActive + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (open && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      choosePicked($('release-list').children[pickerActive]?.dataset.value);
    } else if (open && (e.key === 'Escape' || e.key === 'Tab')) closePicker();
  };
  document.addEventListener('click', (e) => { if (!e.target.closest('.picker')) closePicker(); });
  $('choose-file').onclick = $('none-file').onclick = () => $('file').click();
  $('result-log').onclick = () => navigator.clipboard.writeText(logText());
  $('unlock-before-flash').onchange = () => { state.unlockOverride = $('unlock-before-flash').checked; render(); };
  $('cancel').onclick = () => {
    if (downloadAbort) { downloadAbort.abort(); return; }
    abort?.abort(); log('cancelling after the current step', 'warn');
  };
  // cleared after each pick: choosing the same file again fires no change
  // event otherwise, and the pick would be silently ignored
  $('file').onchange = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    chooseLocal(f);
  };
  $('verbose').onchange = () => {
    $('log').replaceChildren();
    logLines.forEach(showLogLine);
  };
  $('copy-log').onclick = () => navigator.clipboard.writeText(logText());
  // a fresh log, still starting with the page and the unit (for a bug report)
  $('clear-log').onclick = () => {
    logLines.length = 0;
    logTrouble = false;
    $('log').replaceChildren();
    pageLogged = false;
    logPage();
    if (state.info) logUnit(state.info);
    render();
  };
  // in the app, where the file went: its window shows no download (save.js)
  $('save-log').onclick = async () => {
    try {
      const said = await saveText(logText(), `fpvos-flasher-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
      if (said) log(said);
    } catch (e) {
      log(`The log was not saved: ${e.message}`, 'warn');
    }
  };

  window.addEventListener('beforeunload', (e) => { if (state.busy) e.preventDefault(); });
  // for the page's own reload onto a newer release (index.html): not while it
  // is at work, nor under a connected unit (it would not come back by itself).
  // later: the release came out with the page long open, which may hold a
  // chosen file too.
  window.fpvosAtWork = (later = false) => !!(state.busy || state.preparing || state.connecting || state.downloading || state.syncing
    || state.hud?.saving || state.ar?.saving || state.wifi?.saving || state.coursesWork || inFlow() || document.querySelector('dialog[open]') || window.fpvosGalleryAtWork?.()
    || window.fpvosDiagnostics?.atWork() || state.link || (later && pickedIsFile()));
  // a file dropped anywhere on the page is a local file; the browser would
  // otherwise open it and leave the page
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); chooseLocal(e.dataTransfer.files[0]); });

  // the unit an install waits for, plugged in (a port this page was allowed before)
  navigator.serial.addEventListener('connect', (e) => { if (isOurs(e.target)) openForInstall(e.target); });
  // unplugged: the stock unit whose install has not started
  navigator.serial.addEventListener('disconnect', (e) => { if (state.flow?.port && e.target === state.flow.port) stockUnplugged(); });
  document.addEventListener('visibilitychange', () => openForInstall());
}

init();
