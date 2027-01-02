#!/usr/bin/env node
// Runs the page in headless Chrome against fake-serial.js and flashes an
// image through the real UI: bare image, archive and reselect paths, plus
// profile mismatch / unsupported device checks. No physical USB access.
//   node test/browser-check.mjs [IMG] [OUTDIR]
// CHROME=/path/to/chromium selects a browser; VRX_IMG adds signed stock VRX flows;
// ONLY=exportView,unifiedRecording runs only those scenarios.
// Defaults to a synthetic air image. Screenshots go to OUTDIR (a temp dir by default).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { airImage, nexusImage, vrxImage, storedZip } from './fixtures.mjs';
import { ArGoggle } from './ar-goggle.mjs';
import { openBrowser, PUBLIC_ASSETS } from './browser-harness.mjs';
import { crc32 } from '../checksum.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[3] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'flasher-check-'));
fs.mkdirSync(out, { recursive: true });
const img = process.argv[2] ? path.resolve(process.argv[2]) : path.join(out, 'Ascent_H_Sky_18_21_10.img');
if (!process.argv[2]) fs.writeFileSync(img, airImage());
if (!fs.existsSync(img)) { console.error('usage: browser-check.mjs [IMG] [OUTDIR]'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fake = fs.readFileSync(path.join(root, 'test/fake-serial.js'), 'utf8');

// A page with its unit connected: Connect pressed (the page opens no unit by
// itself). Configuration and the Gallery are a connected unit's: an address
// in one of them is gone to once the unit is connected.
async function visitConnected(url) {
  await cdp('Page.navigate', { url });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'the page, before Connect');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#header-connect').hasAttribute('data-connected')", 10000, 'connected');
  const hash = new URL(url).hash;
  if (['#configure', '#gallery', '#dvr', '#diagnostics'].includes(hash)) await js(`location.hash = ${JSON.stringify(hash)}`);
}

async function connectedPage(query = '') {
  await visitConnected(`${base}${query}`);
  await until("document.querySelector('#unit-info') && !document.querySelector('#unit-info').hidden", 10000, 'the unit\'s card');
  await js("document.querySelector('#image-details').open = true");   // a chosen file's details
}

// Configuration opens on the unit's own tab: open the HUD layout, its second.
async function toHud() {
  await until("document.body.dataset.view === 'configure' && !document.querySelector('#tab-hud').hidden && !document.querySelector('#config-tabs').hidden", 10000, 'the HUD layout tab');
  await js("document.querySelector('#tab-hud').click()");
}

// A stock unit from Connect: the unit card, ready to start (its checklist once started).
async function stockCard(query, unitName) {
  await cdp('Page.navigate', { url: `${base}${query}` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page');
  await js("document.querySelector('#header-connect').click()");
  if (unitName) {
    await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1');
    await js(`[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === ${JSON.stringify(unitName)}).click()`);
  }
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'install card');
}

// the test catalog lists no P1 Air release: the card asks for a local file
async function flowFile(file) {
  if (!await js("document.querySelector('#flash').disabled && /choose a file/i.test(document.querySelector('#hint').textContent)")) throw new Error('With no release listed, the card must ask for the unit\'s file.');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [file] });
}

async function p1PreparationControls() {
  console.log('--- P1 install card: steps run on their own, a chooser is a button in its row, cancel');
  await stockCard('?device=p1stock', 'BETAFPV P1 Air');
  // nothing happens before the one button
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) throw new Error('The unit was restarted before Install was pressed.');
  if (!await js("document.querySelector('#flow').checkVisibility() === false && /stock firmware/i.test(document.querySelector('#from-name').textContent)")) throw new Error('The card must start as the unit card, stock firmware on the left.');
  await flowFile(p1Fwu);
  await until("!document.querySelector('#flash').disabled && /Install fpvOS/.test(document.querySelector('#flash').textContent)", 3000, 'Install for the file');
  await shot('p1-ready-card');
  await js(`navigator.hid.requestDevice = () => new Promise(resolve => { window.resolveP1Chooser = resolve; });
    document.querySelector('#flash').click();`);
  // once started: the checklist, every step on its own
  await until("!document.querySelector('#flow-list').hidden && document.querySelector('#device').hidden", 3000, 'the checklist');
  // step 1 runs by itself, then step 2 waits for its chooser behind a button in its row
  await until("Array.isArray(window.__fake.p1RebootRaw) && document.querySelector('#flow-list li:nth-child(1)').dataset.state === 'done'", 8000, 'step 1 done');
  await until("document.querySelector('#flow-list li:nth-child(2)').dataset.state === 'active' && document.querySelector('#flow-list li:nth-child(2) button.pick')", 8000, 'step 2 asks for the device');
  if (!await js("document.querySelector('#flow-exit').disabled && document.querySelector('#flow-go').textContent === 'Cancel'")) throw new Error('A running install must offer Cancel and not leave.');
  await js("document.querySelector('#flow-list li:nth-child(2) button.pick').click()");
  await until("typeof window.resolveP1Chooser === 'function'", 3000, 'HID chooser requested');
  await js("window.resolveP1Chooser([])");
  // nothing selected: the step keeps its button
  await until("/No device selected/.test(document.querySelector('#flow-list li:nth-child(2)').textContent) && document.querySelector('#flow-list li:nth-child(2) button.pick')", 3000, 'no device: ask again');
  // Cancel ends the waiting step
  await js("document.querySelector('#flow-go').click()");
  await until("document.querySelector('#flow-list li:nth-child(2)').dataset.state === 'failed' && !document.querySelector('#flow-list li:nth-child(2) button.pick')", 3000, 'cancel ends the step');
  if (!await js("/power/.test(document.querySelector('#flow-result').textContent) && document.querySelector('#flow-go').textContent === 'Back to all devices' && !document.querySelector('#flow-links').hidden")) throw new Error('A failed step must say what to do next and offer the log.');
  await shot('p1-flow-failed');
}

async function steadyDigitalStockDetection() {
  console.log('--- SteadyDigital stock detection from Connect, the same card as the P1');
  await cdp('Page.navigate', { url: `${base}?device=sdstock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock SteadyDigital page');
  const fail = [];
  if (!await js("document.querySelector('#unit-info').hidden")) fail.push('stock SteadyDigital auto-connected as a device');
  if (!await js("document.querySelector('#flow').hidden")) fail.push('install card shown before a stock SteadyDigital was found');
  // the stock Sirius port belongs to the SteadyDigital and the Draco alike: the user says which
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock Sirius unit');
  const offered = String(await js("[...document.querySelectorAll('#unit-choice-options button')].map((b) => b.textContent).join('|')"));
  if (offered !== 'Skyzone SteadyDigital|HGLRC Draco') fail.push(`wrong stock Sirius choices: ${offered}`);
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a reboot was sent before the unit was chosen');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'Skyzone SteadyDigital').click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'install card');
  if (!await js("/Skyzone SteadyDigital/.test(document.querySelector('#from-sub').textContent) && !/P1/.test(document.querySelector('#device').textContent)")) fail.push('card names the wrong board');
  await flowFile(p1Fwu);
  await until("!document.querySelector('#flash').disabled", 3000, 'Install for the file');
  await js("navigator.hid.requestDevice = () => new Promise(() => {}); document.querySelector('#flash').click()");
  await until("/Skyzone SteadyDigital/.test(document.querySelector('#flow-title').textContent)", 3000, 'the checklist');
  await until("Array.isArray(window.__fake.p1RebootRaw)", 8000, 'restart sent');
  if (String(await js("window.__fake.p1RebootRaw")) !== String([0xaa, 5, 0, 0x1d, 0, 0, 0xcc, 0xeb, 0xaa])) fail.push('wrong SteadyDigital restart bytes');
  await until("document.querySelector('#flow-list li:nth-child(1)').dataset.state === 'done' && document.querySelector('#flow-list li:nth-child(2)').dataset.state === 'active'", 8000, 'steps walked');
  await shot('sd-flow');
  return fail;
}

async function preparationBlockedOffLinux(linuxUA) {
  console.log('--- off Linux/ChromeOS, stock preparation goes to the fpvOS Companion app (macOS, Windows)');
  const fail = [];
  const uas = {
    macOS: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
    Windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
  };
  try {
    for (const [os, ua] of Object.entries(uas)) {
      await cdp('Emulation.setUserAgentOverride', { userAgent: ua });
      await cdp('Page.navigate', { url: `${base}?device=sdstock` });
      await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, `stock page (${os} UA)`);
      await js("document.querySelector('#header-connect').click()");
      await until("document.querySelector('#unit-choice').open", 3000, `which stock Sirius unit (${os})`);
      await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'Skyzone SteadyDigital').click()");
      await until("!document.querySelector('#recovery-app').hidden && document.querySelector('#recovery-app').open", 3000, `recovery app panel (${os})`);
      if (!await js(`document.querySelector('#recovery-os').textContent === ${JSON.stringify(os)}`)) fail.push(`${os}: the panel does not name ${os}`);
      if (os === 'macOS') {
        // the Terminal command fetches the app (no quarantine): the latest release's zip,
        // or ./recovery-app/'s when the page is served from localhost, as here
        if (await js("document.querySelector('#recovery-terminal').hidden")) fail.push('macOS: no Terminal command');
        if (!await js("/(releases\\/download\\/desktop-v[\\w.-]+|recovery-app)\\/fpvOS-Companion-macOS\\.zip'/.test(document.querySelector('#recovery-command').textContent)")) fail.push('macOS: the command does not fetch the app zip');
      } else if (!await js("document.querySelector('#recovery-terminal').hidden")) fail.push(`${os}: a Terminal command shown`);
      if (!await js("/Download/.test(document.querySelector('#recovery-download').textContent)")) fail.push(`${os}: no download button`);
      // the app does the bootloader step: the page must not start preparation or send a reboot
      if (!await js("document.querySelector('#flow-list').hidden")) fail.push(`${os}: the browser install card opened`);
      if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push(`${os}: a reboot was sent`);
      await shot(`recovery-app-${os}`);
      // the app starts the unit's installer, on fpvOS's USB id: the page must
      // not open it (the app could not reach the unit)
      if (!await js("document.body.textContent.includes('this page holds no port of the unit')")) fail.push(`${os}: no word that the page let go of the unit`);
      await js('window.__fake.installerUp()');
      await new Promise((r) => setTimeout(r, 1500));
      if (await js('window.__fake.opens')) fail.push(`${os}: the page opened the Companion's installer port`);
    }
    // on the next page: its own app, which opens that page
    await cdp('Emulation.setUserAgentOverride', { userAgent: uas.macOS });
    await cdp('Page.navigate', { url: `${base}?device=sdstock` });
    await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page, as the next page');
    await js("history.replaceState(null, '', '/next/' + location.search + location.hash); document.querySelector('#header-connect').click()");
    await until("document.querySelector('#unit-choice').open", 3000, 'which stock Sirius unit (next page)');
    await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'Skyzone SteadyDigital').click()");
    await until("document.querySelector('#recovery-app').open", 3000, 'recovery app panel (next page)');
    if (!await js(`/fpvOS-Companion-Next-macOS\\.zip'.*fpvOS Companion Next\\.app"$/.test(document.querySelector('#recovery-command').textContent)
      && document.querySelector('#recovery-app-name').textContent === 'fpvOS Companion Next'
      && /with the fpvOS Companion Next app$/.test(document.querySelector('#recovery-summary').textContent)`)) fail.push('the next page does not hand out fpvOS Companion Next');
  } finally {
    await cdp('Emulation.setUserAgentOverride', { userAgent: linuxUA });
  }
  return fail;
}

// A stock P1 AIO: Connect offers it with the other stock P1s; the Flasher
// Companion installs it, on every system (no browser path), and where there is
// no app (Linux) the page says so and does nothing to the unit.
async function p1AioStock(linuxUA) {
  console.log('--- stock P1 AIO: the fpvOS Companion app, never the browser preparation');
  const fail = [];
  const pick = async (os) => {
    await cdp('Page.navigate', { url: `${base}?device=p1stock` });
    await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, `stock P1 page (${os})`);
    await js("document.querySelector('#header-connect').click()");
    await until("document.querySelector('#unit-choice').open", 3000, `which stock P1 (${os})`);
    await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'BETAFPV P1 AIO').click()");
  };
  try {
    await cdp('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36' });
    await pick('macOS');
    await until("!document.querySelector('#recovery-app').hidden && document.querySelector('#recovery-app').open", 3000, 'Companion panel for the AIO');
    if (!await js("/P1 AIO/.test(document.querySelector('#recovery-summary').textContent)")) fail.push('AIO: the panel does not name the P1 AIO');
    if (!await js("/choose BETAFPV P1 AIO/.test(document.querySelector('#recovery-os-note').textContent)")) fail.push('AIO: the panel does not say what to choose in the app');
    if (!await js("/own USB network/.test(document.querySelector('#recovery-why').textContent) && !/bootloader/.test(document.querySelector('#recovery-why').textContent)")) fail.push('AIO: the panel gives the bootloader as the reason');
    if (!await js("document.querySelector('#flow-list').hidden")) fail.push('AIO: the browser install card opened');
    if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('AIO: a reboot was sent');
    await shot('p1-aio-companion');
  } finally {
    await cdp('Emulation.setUserAgentOverride', { userAgent: linuxUA });
  }
  await pick('Linux');
  await until("document.querySelector('#ask').open", 3000, 'no-app notice for the AIO (Linux)');
  if (!await js("/fpvOS Companion app/.test(document.querySelector('#ask-text').textContent) && /macOS/.test(document.querySelector('#ask-text').textContent)")) fail.push('AIO on Linux: the notice does not send to the app');
  if (!await js("document.querySelector('#ask-ok').textContent.trim() !== ''")) fail.push('AIO on Linux: the notice has a blank button');
  await shot('p1-aio-linux');
  await js("document.querySelector('#ask-ok')?.click()");
  await new Promise((r) => setTimeout(r, 500));
  if (!await js("document.querySelector('#flow').hidden && document.querySelector('#recovery-app').hidden")) fail.push('AIO on Linux: a preparation or app panel opened');
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('AIO on Linux: a reboot was sent');
  return fail;
}

async function p1StockDetection() {
  console.log('--- P1 stock detection from Connect');
  await cdp('Page.navigate', { url: `${base}?device=p1stock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page');
  const fail = [];
  // a stock P1 is offered by Connect but must not auto-connect as a device
  if (!await js("document.querySelector('#unit-info').hidden")) fail.push('stock P1 auto-connected as a device');
  if (!await js("document.querySelector('#flow').hidden")) fail.push('install card shown before a stock P1 was found');
  await js("document.querySelector('#header-connect').click()");
  // every stock P1 has the same port: the air unit or a ground unit, a recovery each
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1');
  const offered = String(await js("[...document.querySelectorAll('#unit-choice-options button')].map((b) => b.textContent).join('|')"));
  if (offered !== 'BETAFPV P1 Air|BETAFPV P1 AIO|BETAFPV VR04 HD FPV Goggles|BETAFPV VR04 HD Pro FPV Goggles|BETAFPV P1 HD VRX (Standard or Nano)|HGLRC Draco A2 Pro Air|HGLRC Draco Lite Air') fail.push(`wrong stock P1 choices: ${offered}`);
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a reboot was sent before the unit was chosen');
  await shot('p1-stock-choice');
  await js("document.querySelector('#unit-choice-options button').click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'install card');
  // the unit card takes the page: no device list, no Connect; one main button
  if (!await js("document.querySelector('#start').hidden && document.querySelector('#header-connect').hidden")) fail.push('the install card did not take the page');
  if (!await js("/P1 Air/.test(document.querySelector('#from-sub').textContent) && document.querySelectorAll('#flow-list li').length === 5")) fail.push('card unit or steps wrong');
  if (!await js("/stock firmware 1\\.0\\.44/.test(document.querySelector('#hint').textContent)")) fail.push('card lacks the supported-version scope');
  if (!await js("(() => { const b = document.querySelector('#flash').getBoundingClientRect(), c = document.querySelector('#device').getBoundingClientRect(); return Math.abs((b.left + b.right) / 2 - (c.left + c.right) / 2) < 2; })()")) fail.push('the Install button is not centered');
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a reboot was sent before Install');
  await shot('p1-stock-detection');
  await js("document.querySelector('#card-exit').click()");
  if (!await js("document.querySelector('#flow').hidden && document.querySelector('#device').hidden && !document.querySelector('#header-connect').hidden")) fail.push('All devices did not leave the card');
  // the same port as a ground unit: cancelling the choice does nothing; a ground unit gets its own wording
  await cdp('Page.navigate', { url: `${base}?device=p1stock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page again');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (cancel)');
  // Cancel, and Connect again at once: the cancelled question's close event
  // comes a moment after it closed, and must not answer the next question
  await js("document.querySelector('#unit-choice button[value=cancel]').click(); document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (ground)');
  await new Promise((r) => setTimeout(r, 200));   // the cancelled question's close event delivered
  if (!await js("document.querySelector('#unit-choice').open")) fail.push('the question asked again closed by itself (the cancelled one\'s close event answered it)');
  if (await js("document.querySelector('#ask').open || !document.querySelector('#flow').hidden || Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a cancelled choice still opened the card');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'ground unit card');
  if (!await js("/P1 HD VRX \\(Standard or Nano\\)/.test(document.querySelector('#from-sub').textContent)")) fail.push('card does not name the ground unit');
  // the unit's own bundle, alone and picked, never the first one listed (the goggles')
  const sub = String(await js("[...document.querySelectorAll('#release option')].map((o) => o.value).join('|') + ' ' + document.querySelector('#release').value"));
  if (sub !== 'test-units/vrx test-units/vrx') fail.push(`ground unit card takes another bundle: ${sub}`);
  await shot('p1-gnd-detection');
  // and the goggles Pro its own
  await cdp('Page.navigate', { url: `${base}?device=p1stock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page (Pro)');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (Pro)');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /VR04 HD Pro/.test(b.textContent)).click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'goggles Pro card');
  const pro = String(await js("[...document.querySelectorAll('#release option')].map((o) => o.value).join('|') + ' ' + document.querySelector('#release').value"));
  if (!/^(test-units\/[a-z0-9-]+) \1$/.test(pro) || /vrx$/.test(pro)) fail.push(`goggles Pro card takes another bundle: ${pro}`);
  return fail;
}

// A Nexus X5 is offered only the releases listed for it, and refuses a chosen
// air unit image without its radio setup; one with it installs.
async function nexusX5() {
  console.log('--- Nexus X5: only images that carry its radio setup');
  const fail = [], query = '?nexus&fw=18_21_17&installsFpvos=test-nexus';
  const options = () => js("[...document.querySelectorAll('#release option')].map((o) => o.textContent).join('|')");
  await connectedPage(query);
  await until("/No fpvOS|Choose a|no fpvOS|test build/.test(document.querySelector('#hint').textContent)", 8000, 'the catalog read');
  if (!/Nexus X5/.test(await js("document.querySelector('#header-unit-name').textContent"))) fail.push('Nexus not named');
  if (/fpvOS test-(new|old)/.test(await options())) fail.push(`Nexus offered a release without its setup: ${await options()}`);
  await shot('nexus-no-release');
  await chooseFile(img);
  await until("/no Nexus X5 support/.test(document.querySelector('#checks').textContent)", 10000, 'image without Nexus support refused');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('Nexus: flash enabled for an image without its setup');
  const before = fs.readFileSync(catalog, 'utf8');
  try {
    const all = JSON.parse(before), bytes = fs.readFileSync(nexusImg);
    all.releases.splice(1, 0, { release: 'test-nexus', images: [{ devices: ['ascent-air'], nexus: true, file: 'test-nexus/air.img',
      name: 'Ascent_H_Sky_18_21_10.img', size: bytes.length, md5: createHash('md5').update(bytes).digest('hex') }] });
    fs.writeFileSync(catalog, JSON.stringify(all));
    await connectedPage(query);
    await until("document.querySelector('#flash').textContent === 'Install fpvOS test-nexus'", 8000, 'the Nexus release chosen');
    if (/fpvOS test-(new|old)/.test(await options())) fail.push(`Nexus also offered: ${await options()}`);
    await shot('nexus-release');
    await js("document.querySelector('#flash').click()");
    await until("document.querySelector('#ask').open", 10000, 'confirm dialog');
    await js("document.querySelector('#ask-ok').click()");
    await until("!document.querySelector('#result').hidden", 60000, 'installed');
    const r = await js("({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent, path: window.__fake.remotePath, md5ok: window.__fake.md5ok })");
    if (r.ok !== 'true' || !r.md5ok || !/Nexus X5.*runs fpvOS test-nexus/.test(r.text)) fail.push(`Nexus install: ${JSON.stringify(r)}`);
    if (!/Ascent_H_Sky_18_21_17\.img$/.test(r.path)) fail.push(`Nexus image sent as ${r.path}`);
  } finally { fs.writeFileSync(catalog, before); }
  return fail;
}

async function scenario(name, query, { reselect, file = img, source = img, profile = 'ascent-air', unlock = false, bootstrap = false, sentAs = null, unverified = null, during = null }) {
  console.log(`--- ${name}`);
  await connectedPage(query);
  if (profile === 'fpvos-p1-air') {
    if (!await js("document.querySelector('#flow').hidden")) throw new Error('The install card must not show for a connected unit.');
  }
  await chooseFile(file);
  await until("!document.querySelector('#file-info').hidden && /[0-9a-f]{32}/.test(document.querySelector('#file-meta').innerText)", 30000, 'image parsed');
  const shown = await js("[...document.querySelectorAll('#file-meta dt')].find(e => e.textContent === 'MD5').nextElementSibling.textContent");
  const expectedMd5 = createHash('md5').update(fs.readFileSync(source)).digest('hex');
  if (shown !== expectedMd5) throw new Error(`${name}: page shows md5 ${shown}, image is ${expectedMd5}`);
  if (!await js(`document.querySelector('#profile-hint').textContent.includes(${JSON.stringify(profile === 'ascent-vrx' ? 'Ascent VRX · Stock' : profile === 'fpvos-ar9311' ? 'Ascent VRX · fpvOS' : profile === 'fpvos-p1-air' ? 'BETAFPV P1 Air · fpvOS' : profile === 'fpvos-vrx-pro' ? 'Ascent VRX Pro · fpvOS' : 'Ascent Lite')})`)) {
    throw new Error(`${name}: wrong detected hardware profile`);
  }
  await until("!document.querySelector('#flash').disabled", 5000, 'flash enabled');
  if (sentAs && !await js(`document.querySelector('#checks').textContent.includes(${JSON.stringify(`sent as ${sentAs}`)}) && !/may refuse it/.test(document.querySelector('#checks').textContent)`)) {
    throw new Error(`${name}: the checks do not say the image is sent as ${sentAs}: ${await js("document.querySelector('#checks').textContent")}`);
  }
  if (unlock) {
    if (await js("document.querySelector('#unlock-before-flash').disabled")) throw new Error('unlock unavailable');
    if (!await js("document.querySelector('#unlock-before-flash').checked")) throw new Error('downgrade did not auto-select unlock');
  }
  await shot(`${name}-ready`);
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  const notice = await js("document.querySelector('#ask-text').textContent");
  if (profile === 'ascent-vrx' && !/external DC power/.test(notice)) throw new Error('VRX confirmation lacks its power/update policy');
  if (unlock && !/0\.0\.0/.test(notice)) throw new Error('unlock confirmation lacks the version overlay policy');
  if (bootstrap && !/RAM updater/.test(notice)) throw new Error('bootstrap confirmation lacks its experimental preparation policy');
  if (profile === 'fpvos-vrx-pro' && !/SD card in/.test(notice)) throw new Error('VRX Pro confirmation does not say to keep the SD card in');
  const warned = notice.match(/Installing from stock (\S+) has not been verified/)?.[1] ?? null;
  if (warned !== unverified) throw new Error(`${name}: the confirmation warns of stock ${warned}, expected ${unverified}`);
  await shot(`${name}-confirm`);
  await js("document.querySelector('#ask-ok').click()");
  let reselects = 0;
  const t0 = Date.now();
  while (await js("document.querySelector('#result').hidden")) {
    if (Date.now() - t0 > 120000) throw new Error('flash did not finish');
    if (reselect && !(await js("document.querySelector('#reselect').hidden"))) {
      if (reselects === 0) await shot(`${name}-reselect`);
      await js("document.querySelector('#reselect').click()");
      reselects++;
    }
    await during?.();
    await sleep(200);
  }
  await js("document.querySelector('#log-panel').open = true");
  await shot(`${name}-done`);
  const r = await js(`({
    result: document.querySelector('#result').textContent,
    ok: document.querySelector('#result').dataset.ok,
    md5ok: window.__fake.md5ok,
    remotePath: window.__fake.remotePath,
    mode: window.__fake.mode,
    requested: window.__fake.requested || 0,
    cmds: window.__fake.log.filter(l => !/FILE_DATA|UPGRADE_STATUS/.test(l)),
    starts: window.__fake.starts, reboots: window.__fake.rebootPayloads,
  })`);
  console.log(`${r.result} (${reselects} port reselections)`);
  const fail = [];
  if (r.ok !== 'true') fail.push(`result: ${r.result}`);
  if (!r.md5ok) fail.push('unit md5 check failed');
  if (r.mode !== 'normal') fail.push(`unit ends in ${r.mode} mode`);
  if (reselect && r.requested < (bootstrap ? 1 : 2)) fail.push(`missing port reselection (${r.requested})`);
  if (!reselect && r.requested) fail.push('asked for the port without need');
  const expectedName = sentAs ?? (['fpvos-p1-air', 'fpvos-vrx-pro'].includes(profile) ? 'fpvos.fwu' : path.basename(source));
  if (r.remotePath !== `/tmp/pc/${expectedName}`) fail.push(`wrong remote filename: ${r.remotePath}`);
  if (unlock && (r.starts.length !== 3 || r.reboots[0] !== 'normal' || r.cmds.filter(c => /FILE_END/.test(c)).length !== 1)) fail.push('unlock staging/reboot/update trigger order was wrong');
  if (bootstrap && (r.starts.length !== 4 || r.starts[0] !== '/usrdata/fpvos-update' || r.starts[1] !== '/usrdata/fpvos-bootstrap.sh'
    || r.reboots[0] !== 'normal' || r.cmds.filter(c => /FILE_END/.test(c)).length !== 1)) fail.push('bootstrap staging/reboot/update trigger order was wrong');
  return fail;
}

// Stock 18.21.x newer than the image: sent under the unit's own version, and
// one no install was verified from is warned of in the confirmation, for a file
// and for a published release (downloaded, so checked, only on Install).
async function stockVersions() {
  const fail = [
    ...await scenario('stock-18.21.17', '?fw=18_21_17', { reselect: false, sentAs: 'Ascent_H_Sky_18_21_17.img' }),
    ...await scenario('stock-18.21.20', '?fw=18_21_20', { reselect: false, sentAs: 'Ascent_H_Sky_18_21_20.img', unverified: '18.21.20' }),
  ];
  for (const [fw, warns] of [['18_21_18', false], ['18_21_20', true]]) {
    await connectedPage(`?fw=${fw}`);
    await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
    await js("document.querySelector('#flash').click()");
    await until("document.querySelector('#ask').open", 10000, 'install confirm');
    if (await js("/has not been verified/.test(document.querySelector('#ask-text').textContent)") !== warns) fail.push(`release on stock ${fw}: warning ${warns ? 'missing' : 'shown'}`);
    await shot(`release-on-${fw}`);
  }
  return fail;
}

// The GT Pro: told that stock stays, and once flashed it is
// not asked to be picked again: stock not coming back is how it went well.
async function gtPro() {
  const file = path.join(out, 'Ascent_G_Sky_17_5_16.img'), full = path.join(out, 'stock', 'Ascent_G_Sky_17_5_16.img');
  fs.writeFileSync(file, airImage([17, 5, 16], 4, [0, 0, 0, 1, 1]));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, airImage([17, 5, 16], 4));
  const fail = [];
  for (const again of [true, false]) {
    console.log(`--- gt pro${again ? ', back on stock' : ''}`);
    await connectedPage(`?device=gtpro${again ? '&stockAgain=1' : ''}`);
    if (again) {
      await chooseFile(full);
      await until("/also writes boot or env/.test(document.querySelector('#checks').textContent)", 5000, 'stock image refused');
      if (!await js("document.querySelector('#flash').disabled")) fail.push('gt pro: an image that writes boot and env can be flashed');
    }
    await chooseFile(file);
    await until("!document.querySelector('#flash').disabled", 5000, 'flash enabled');
    await js("document.querySelector('#flash').click()");
    await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
    if (!/stock stays on the other/.test(await js("document.querySelector('#ask-text').textContent"))) fail.push('gt pro: the confirmation does not speak of the bank');
    await shot(`gt-pro-confirm`);
    await js("document.querySelector('#ask-ok').click()");
    let asked = false;
    for (const t0 = Date.now(); await js("document.querySelector('#result').hidden"); await sleep(250)) {
      if (Date.now() - t0 > 90000) throw new Error('gt pro: the flash did not finish');
      asked ||= !await js("document.querySelector('#reselect').hidden");
    }
    await shot(`gt-pro-${again ? 'stock-again' : 'done'}`);
    const r = await js("({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent, path: window.__fake.remotePath, md5: window.__fake.md5ok })");
    console.log(r.text);
    if (asked) fail.push('gt pro: asked to pick a port');
    if (!r.md5 || r.path !== '/tmp/pc/Ascent_G_Sky_17_5_16.img') fail.push(`gt pro: sent ${r.path}, md5 ${r.md5}`);
    if (r.ok !== String(!again) || !(again ? /restarted on stock/ : /press Connect and choose it/).test(r.text)) fail.push(`gt pro: ${r.text}`);
  }
  return fail;
}

// From stock, by a page that was given fpvOS's port before: it opens that by
// itself, and the unit says what it runs.
async function gtProBack() {
  console.log('--- gt pro: from stock, back on fpvOS\'s own port');
  const fail = [], file = path.join(out, 'Ascent_G_Sky_17_5_16.img');
  fs.writeFileSync(file, airImage([17, 5, 16], 4, [0, 0, 0, 1, 1]));
  await connectedPage('?device=gtpro&fpvosPort=1');
  await chooseFile(file);
  await until("!document.querySelector('#flash').disabled", 5000, 'flash enabled');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 40000, 'fpvOS found without waiting for stock');
  const text = await js("document.querySelector('#result').textContent");
  console.log(text);
  if (!/now reports/.test(text)) fail.push(`gt pro back: ${text}`);
  await sleep(1500);
  if (!await js("document.querySelector('#header-connect').hasAttribute('data-connected') && !document.querySelector('#stock-switch').hidden")) fail.push('gt pro back: not connected on fpvOS');
  await shot('gt-pro-back');
  return fail;
}

// The GT Pro on an fpvOS that installs nothing yet: named, no install, and back to stock.
async function gtProStock() {
  console.log('--- gt pro on fpvOS: back to stock');
  const fail = [], file = path.join(out, 'Ascent_G_Sky_17_5_16.img');
  fs.writeFileSync(file, airImage([17, 5, 16], 4, [0, 0, 0, 1, 1]));
  await connectedPage('?device=gtpro&airFpvos=2026.12.alpha11%2Bgabcdef12');
  const title = () => js("document.querySelector('#header-unit-name').firstChild.textContent");
  if (await title() !== 'Caddx Ascent GT Pro') fail.push(`gt pro on fpvOS: called ${await title()}`);
  if (!await js("document.querySelector('#device-mode').hidden")) fail.push('gt pro on alpha11: a device mode switch, before bridge mode came to it');
  await chooseFile(file);
  await until("/Switch it to stock/.test(document.querySelector('#checks').textContent)", 5000, 'install over stock refused');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('gt pro on fpvOS: an install is offered');
  if (await js("document.querySelector('#stock-switch').hidden")) return [...fail, 'gt pro on fpvOS: no switch to stock'];
  await shot('gt-pro-fpvos');
  await js("document.querySelector('#stock-switch').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  await js("document.querySelector('#ask-ok').click()");
  // an fpvOS that does not say its settings: the pairing goes, and that is asked about
  await until("document.querySelector('#ask').open && /could not be kept/.test(document.querySelector('#ask-title').textContent)", 3000, 'warned that the settings go');
  if (await js("!!window.__fake.stockBooted")) fail.push('gt pro on fpvOS: switched before the answer');
  await js("document.querySelector('#ask-ok').click()");
  await until("window.__fake.stockBooted && window.__fake.rebootPayloads.includes('stock')", 5000, 'stock asked for');
  await until("document.querySelector('#stock-return').hidden", 10000, 'the page sees it left fpvOS');
  await sleep(2500);
  console.log(await js("document.querySelector('#unit-status').textContent + ' | ' + document.body.innerText.match(/Ascent[^\\n]*17[^\\n]*/)?.[0]"));
  await shot('gt-pro-stock');
  return fail;
}

// The GT Pro's pairing over an install: kept before stock, given back after.
async function gtProKept() {
  console.log('--- gt pro: pairing kept over an install');
  const fail = [], unit = '?device=gtpro&airFpvos=2026.12.alpha11%2Bgabcdef12';
  const stored = () => js("Object.keys(localStorage).filter((k) => k.startsWith('fpvos-kept-settings:')).length");
  await connectedPage(`${unit}&kept=full`);
  await js("document.querySelector('#stock-switch').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  await js("document.querySelector('#ask-ok').click()");
  await until("window.__fake.stockBooted", 5000, 'stock asked for, with no second question');
  if (await stored() !== 1) fail.push('gt pro: its settings were not kept');
  await connectedPage(`${unit}&kept=empty`);
  await until("window.__fake.restores === 1 && !document.querySelector('#stock-switch').hidden && !document.querySelector('#stock-switch').disabled", 15000, 'settings given back, and the unit connected again');
  if (!/^file factory\/user_cfg\.json /m.test(await js('window.__fake.kept'))) fail.push('gt pro: the pairing did not come back');
  await sleep(1500);
  if (!await js("document.querySelector('#header-connect').hasAttribute('data-connected')")) fail.push('gt pro: the page lost the unit after its settings came back');
  await shot('gt-pro-kept');
  return fail;
}

// An update over fpvOS: the GT Pro with its pairing carried over, the Lite, and a
// Lite whose fpvOS would write over stock, until it says it has none.
async function overFpvos() {
  const fail = [], gt = path.join(out, 'Ascent_G_Sky_17_5_16.img'), lite = img;
  fs.writeFileSync(gt, airImage([17, 5, 16], 4, [0, 0, 1, 1, 1]));
  const install = async (what) => {
    await until("!document.querySelector('#flash').disabled", 5000, `${what}: flash enabled`);
    await js("document.querySelector('#flash').click()");
    await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
    await js("document.querySelector('#ask-ok').click()");
    await until("!document.querySelector('#result').hidden", 90000, `${what}: finished`);
    const r = await js("({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent, md5: window.__fake.md5ok })");
    console.log(`${what}: ${r.text}`);
    if (r.ok !== 'true' || !r.md5 || /Stock did not come back/.test(r.text)) fail.push(`${what}: ${r.text}`);
  };
  console.log('--- update over fpvOS');
  await connectedPage('?device=gtpro&airFpvos=2026.12.beta2&banks=stock&kept=full');
  await chooseFile(gt);
  await install('gt pro over fpvOS');
  if (await js('window.__fake.restores') !== 1 || !/^file factory\/user_cfg\.json /m.test(await js('window.__fake.kept'))) fail.push('gt pro over fpvOS: the pairing did not come back');
  await shot('over-fpvos-gt');
  await connectedPage('?airFpvos=2026.12.beta2&banks=stock');
  await chooseFile(lite);
  await install('lite over fpvOS');
  await connectedPage('?airFpvos=2026.12.beta1&airOtherBank=fpvos');
  await chooseFile(lite);
  await until("/Switch it to stock/.test(document.querySelector('#checks').textContent)", 5000, 'install over stock refused');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('lite: an install that writes over stock is offered');
  await shot('over-fpvos-old');
  await js("document.querySelector('#stock-switch').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  await js("document.querySelector('#ask-ok').click()");
  await until("document.querySelector('#ask').open && /No stock firmware/.test(document.querySelector('#ask-title').textContent)", 5000, 'said to have none');
  await js("document.querySelector('#ask').close('')");
  await install('lite without stock left');
  return fail;
}

// A unit an earlier attempt left in update mode: named as such, no install
// offered, and told to power-cycle it.
async function leftInUpdateMode(name, query, model) {
  console.log(`--- ${name}`);
  await connectedPage(query);
  const r = await js(`({ title: document.querySelector('#header-unit-name').firstChild.textContent,
    firmware: document.querySelector('#firmware').hidden, hint: document.querySelector('#hint').textContent,
    status: document.querySelector('#unit-status').textContent })`);
  console.log(`${r.title}: ${r.status}`);
  const fail = [];
  if (r.title !== `${model}, in update mode`) fail.push(`${name}: title ${r.title}`);
  if (!r.firmware) fail.push(`${name}: an install is offered`);
  if (!/Unplug it and its power/.test(r.hint)) fail.push(`${name}: no power-cycle advice: ${r.hint}`);
  return fail;
}

// The recovery of another unit (Connect was told the wrong one of two units
// that look the same on stock): it says whose flash it found. No install is
// offered, nothing is sent to it, and the page says which unit to choose.
async function wrongUnitRecovery() {
  console.log('--- a recovery on a unit it is not for: named, no install, nothing sent');
  const fail = [];
  for (const [is, chosen] of [['SteadyDigital', 'Draco'], ['Draco', 'SteadyDigital']]) {
    await connectedPage(`?device=fpvos&wrongUnit=${is}:${chosen}`);
    // the unit to choose: by the name Connect offers it under, where this page installs it
    const named = await js(`import('./devices/index.js').then((m) => m.preparationNamed(${JSON.stringify(is)}))`);
    const r = await js(`({ title: document.querySelector('#header-unit-name').firstChild.textContent,
      card: document.querySelector('#device-title').textContent, glyph: document.querySelector('#device-glyph').style.display,
      firmware: document.querySelector('#firmware').checkVisibility(), flash: document.querySelector('#flash').checkVisibility(),
      status: document.querySelector('#unit-status').textContent.trim(), shown: document.querySelector('#unit-status').checkVisibility(),
      kind: document.querySelector('#unit-status').dataset.kind, sent: window.__fake.rebootPayloads.length, starts: window.__fake.starts.length })`);
    console.log(`${r.title}: ${r.status}`);
    await shot(`wrong-unit-${is}`);
    const next = named ? `Then press Connect and choose ${named}.` : `This page has no fpvOS install for a ${is} yet.`;
    if (is === 'SteadyDigital' && named !== 'Skyzone SteadyDigital') fail.push(`wrong unit: the SteadyDigital is offered as ${named}`);
    if (r.title !== `${is}, on the ${chosen} recovery`) fail.push(`wrong unit ${is}: title ${r.title}`);
    if (r.card !== "Not this unit's recovery") fail.push(`wrong unit ${is}: card title ${r.card}`);
    if (r.firmware || r.flash) fail.push(`wrong unit ${is}: an install is offered`);
    if (!r.shown || r.kind !== 'error') fail.push(`wrong unit ${is}: the status line is not shown as an error`);
    if (r.status !== `This unit is a ${is}, not a ${chosen}. Nothing was written to it. `
      + `Unplug it and its power for five seconds and plug it back in: it starts on stock again. ${next}`) fail.push(`wrong unit ${is}: status ${r.status}`);
    if (r.sent || r.starts) fail.push(`wrong unit ${is}: the page sent the unit a request (${r.sent} restarts, ${r.starts} uploads)`);
  }
  // A recovery that says it only when the install asks it to prepare: the
  // install stops there with the same words, and (as after any failed
  // install) the page lets go of the unit: no second try without Connect.
  await connectedPage('?device=fpvos&wrongUnit=SteadyDigital:Draco&wrongUnitLate');
  await chooseFile(fwu);
  await until("!document.querySelector('#flash').disabled", 30000, 'flash enabled');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 30000, 'the install stopped');
  const late = await js(`({ result: document.querySelector('#result').textContent, ok: document.querySelector('#result').dataset.ok,
    firmware: document.querySelector('#firmware').checkVisibility(), flash: document.querySelector('#flash').checkVisibility(),
    sent: window.__fake.rebootPayloads, starts: window.__fake.starts.length,
    remotePath: window.__fake.remotePath ?? null })`);
  console.log(`refused at the install: ${late.result}`);
  await shot('wrong-unit-at-install');
  if (late.ok !== 'false' || !/^This unit is a SteadyDigital, not a Draco\. Nothing was written to it\. Unplug it and its power.*choose Skyzone SteadyDigital\.$/.test(late.result)) fail.push(`wrong unit at install: result ${late.result}`);
  if (late.firmware || late.flash) fail.push('wrong unit at install: the install is offered again');
  if (String(late.sent) !== 'clean' || late.starts || late.remotePath) fail.push(`wrong unit at install: sent ${late.sent}, ${late.starts} uploads, ${late.remotePath}`);
  return fail;
}

// The unit is back from its restart, on a port this page may open, and the
// port stays shut for 13 s (the desktop app left open took it: a VR04 HD,
// Windows): said where the wait is seen and in the log, no pick asked for
// (the page has the port), and the install goes on once it opens.
async function portHeld() {
  let shown = '';
  const fail = await scenario('port held', '?held=13000', { reselect: false, during: async () => {
    const t = await js("document.querySelector('#stage-text').hasAttribute('data-warn') ? document.querySelector('#stage-text').textContent : ''");
    if (t && !shown) { shown = t; await shot('port held-warning'); }
  } });
  if (!/back on USB, but its port does not open: something else is holding it\. Close the fpvOS Companion app if it is open/.test(shown)) fail.push(`port held: not said where the wait is seen (${shown || 'nothing'})`);
  const log = await js("document.querySelector('#log').innerText");
  if (!/its port does not open: something else is holding it/.test(log)) fail.push('port held: not in the log');
  if (/needs it picked again/.test(log)) fail.push('port held: a pick was asked for, of a port the page already has');
  if (await js("document.querySelector('#stage-text').hasAttribute('data-warn')")) fail.push('port held: the warning stayed after the port opened');
  return fail;
}

// The page opens no unit by itself: not at its start, not when one is plugged
// in, not when the tab is back in view or in use (a page left open would take
// a unit from the one at work on it). Connect opens the one unit this page
// was allowed before with no chooser; after a Disconnect by hand it asks
// which, as Connect may then be for another unit.
async function connectByHand() {
  console.log('--- Connect: no unit opened by itself; the known unit opened with no chooser');
  const fail = [];
  await cdp('Page.navigate', { url: base });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'the page');
  const connected = "document.querySelector('#header-connect').hasAttribute('data-connected')";
  const fakeSays = () => js('({ opens: window.__fake.opens ?? 0, asked: window.__fake.requested ?? 0 })');
  await sleep(2000);
  if (await js(connected) || (await fakeSays()).opens) fail.push('the page opened a unit at its start');
  await js('window.__fake.unplug(); window.__fake.plug()');
  await js("document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus'))");
  await sleep(2000);
  if (await js(connected) || (await fakeSays()).opens) fail.push('a unit plugged in was opened by itself');
  if (await js("!!document.querySelector('#auto-connect')")) fail.push('an Auto-connect switch is in the page');
  await js("document.querySelector('#header-connect').click()");
  try { await until(connected, 5000, 'Connect'); } catch { fail.push('Connect did not open the unit'); return fail; }
  if ((await fakeSays()).asked) fail.push('Connect went through the chooser for the one unit the page knows');
  await js('window.__fake.unplug()');
  await until(`!(${connected})`, 5000, 'unplugged');
  await js('window.__fake.plug()');
  await sleep(2000);
  if (await js(connected)) fail.push('a unit plugged in again was opened by itself');
  await js("document.querySelector('#header-connect').click()");
  try { await until(connected, 5000, 'Connect again'); } catch { fail.push('Connect did not open the unit plugged in again'); return fail; }
  if ((await fakeSays()).asked) fail.push('Connect went through the chooser for the unit plugged in again');
  // let go of by hand: the next Connect asks which unit
  await js("document.querySelector('#header-connect').click()");
  await until(`!(${connected})`, 5000, 'disconnected by hand');
  await sleep(1000);
  if (await js(connected)) fail.push('a unit disconnected by hand was opened again by itself');
  await js("document.querySelector('#header-connect').click()");
  try { await until(connected, 5000, 'Connect after Disconnect'); } catch { fail.push('Connect after a Disconnect did not open the unit'); return fail; }
  if ((await fakeSays()).asked !== 1) fail.push(`Connect after a Disconnect did not ask which unit (${(await fakeSays()).asked} chooser)`);
  return fail;
}

// The port picked again keeps failing to open (another tab or program holds
// it): the page says so where it is seen, offers the pick again, and goes on
// once the port opens.
async function pickedPortBusy() {
  const fail = await scenario('picked port busy', '?regrant=0&openFails=8', { reselect: true });
  const log = await js("document.querySelector('#log').innerText");
  if (!/does not open: Failed to open serial port\. Close the fpvOS Companion app if it is open, and any other flasher tab or program/.test(log)) fail.push('picked port busy: no visible reason in the log');
  if (await js('window.__fake.requested') < 3) fail.push('picked port busy: the pick was not offered again');
  return fail;
}

// The cable pulled while the release downloads: the page says so when the
// download ends, sends nothing, and is no longer connected to a unit that is gone.
async function unpluggedDuringDownload() {
  console.log('--- firmware choice: unplugged during the download');
  const fail = [];
  await connectedPage();
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
  await js(`(() => { const f = window.fetch; window.__hold = new Promise((r) => { window.__release = r; });
    window.fetch = async (...a) => { const u = String(a[0] && a[0].url ? a[0].url : a[0]); if (u.includes('firmware/') && !u.includes('catalog')) await window.__hold; return f(...a); }; })()`);
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#flash').textContent === 'Downloading…'", 5000, 'download started');
  await js('window.__fake.unplug()');
  await new Promise((r) => setTimeout(r, 300));
  await js('window.__release()');
  await until("!document.querySelector('#result').hidden", 10000, 'download ended');
  const r = await js(`({ text: document.querySelector('#result').textContent, ok: document.querySelector('#result').dataset.ok,
    plug: document.querySelector('#header-connect').title, ask: document.querySelector('#ask').open })`);
  if (!/unplugged during the download: nothing was sent/.test(r.text) || r.ok !== 'false') fail.push(`unplugged during the download: ${r.text}`);
  if (r.plug !== 'Connect') fail.push(`unplugged during the download: still shown as connected (${r.plug})`);
  if (r.ask) fail.push('unplugged during the download: the install was still offered');
  return fail;
}

// The page's image requests: the first `fails` fail as when the network
// changes under them, the rest are answered.
const failImages = (fails) => js(`(() => { const f = window.fetch; window.__images = 0;
  window.fetch = async (...a) => {
    const u = String(a[0]?.url ?? a[0]);
    if (u.includes('/firmware/') && !u.includes('catalog') && ++window.__images <= ${fails}) throw new TypeError('Failed to fetch');
    return f(...a);
  }; })()`);

// The network drops the release's download: said, tried again, then checked and
// installed as any other. Cancel ends the wait at once, with nothing sent.
async function downloadRetries() {
  console.log('--- firmware choice: a download the network failed is tried again, or cancelled');
  const fail = [];
  await connectedPage();
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
  await failImages(2);
  await js("document.querySelector('#flash').click()");
  await until("/interrupted, trying again \\(2 of 6\\)/.test(document.querySelector('#stage-text').textContent)", 3000, 'the first retry said');
  if (!await js("document.querySelector('#cancel').checkVisibility()")) fail.push('download retry: no Cancel');
  await shot('download-retry');
  await until("/interrupted, trying again \\(3 of 6\\)/.test(document.querySelector('#stage-text').textContent)", 5000, 'the second retry said');
  await until("document.querySelector('#ask').open", 10000, 'downloaded: the install confirm');
  if (await js('window.__images') !== 3) fail.push(`download retry: ${await js('window.__images')} requests, not 3`);
  await js("document.querySelector('#ask button[value=cancel]').click()");

  await connectedPage();
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected again');
  await failImages(99);
  await js("document.querySelector('#flash').click()");
  await until("/3 of 6/.test(document.querySelector('#stage-text').textContent)", 5000, 'waiting for the third try');
  // read right after the click's own tasks: the wait itself lasts 2 s
  const r = await js(`(async () => { document.querySelector('#cancel').click(); await new Promise((r) => setTimeout(r, 200));
    return { text: document.querySelector('#result').textContent, shown: document.querySelector('#result').checkVisibility(),
      cancel: document.querySelector('#cancel').checkVisibility(), flash: document.querySelector('#flash').disabled,
      ask: document.querySelector('#ask').open, starts: window.__fake.starts.length }; })()`);
  if (!r.shown || !/^Cancelled: nothing was sent/.test(r.text) || r.cancel || r.flash || r.ask || r.starts) fail.push(`download cancelled: ${JSON.stringify(r)}`);
  await sleep(2500);
  if (await js('window.__images') !== 2) fail.push('download cancelled: asked again after Cancel');
  return fail;
}

// A stock install takes its release before it restarts the unit: a network
// that fails leaves the unit on stock, and the recovery, once up, is sent the
// file already here. The bootloader and the recovery are the simulation's.
async function stockDownloadFirst() {
  console.log('--- stock install: the release first, then the restart');
  const fail = [], before = fs.readFileSync(catalog, 'utf8'), bytes = fs.readFileSync(p1Fwu);
  const step = "document.querySelector('#flow-list li:nth-child(1)')";
  const start = async (fails) => {
    await stockCard('?device=p1stock', 'BETAFPV P1 Air');
    await until("document.querySelector('#flash').textContent === 'Install fpvOS test-p1'", 5000, 'the P1 release selected');
    await js("navigator.hid.requestDevice = async () => [{}]");
    await failImages(fails);
    await js("document.querySelector('#flash').click()");
  };
  const restarted = () => js('Array.isArray(window.__fake.p1RebootRaw)');
  try {
    const all = JSON.parse(before);
    all.releases.unshift({ release: 'test-p1', images: [{ devices: ['fpvos-p1-air'], file: 'test-p1/fpvos.fwu', name: 'fpvos.fwu',
      size: bytes.length, md5: createHash('md5').update(bytes).digest('hex'), sha256: createHash('sha256').update(bytes).digest('hex') }] });
    fs.writeFileSync(catalog, JSON.stringify(all));
    const stage = fs.readFileSync(path.join(root, 'stages/p1-bootstrap.js'), 'utf8');
    const stub = stage.replace(/export const prepareP1Recovery = .*/, 'export const prepareP1Recovery = async () => { window.__fake.recovery(); };');
    if (stub === stage) throw new Error('stages/p1-bootstrap.js: no prepareP1Recovery to simulate');
    served['stages/p1-bootstrap.js'] = path.join(out, 'p1-bootstrap-simulated.js');
    fs.writeFileSync(served['stages/p1-bootstrap.js'], stub);

    // cancelled while it waits: the unit was not touched
    served['firmware/test-p1/fpvos.fwu'] = p1Fwu;
    await start(99);
    await until(`/trying again/.test(${step}.textContent)`, 3000, 'the retry said in the first step');
    await shot('stock-download-retry');
    await js("document.querySelector('#flow-go').click()");
    await until(`${step}.dataset.state === 'failed'`, 900, 'Cancel ends the wait');
    if (await restarted()) fail.push('stock download cancelled: the unit was restarted');
    if (!await js("/Nothing was written/.test(document.querySelector('#flow-result').textContent)")) fail.push('stock download cancelled: not said that nothing was written');

    // a file the server does not have: said at once, the unit still on stock
    delete served['firmware/test-p1/fpvos.fwu'];
    await start(0);
    await until(`/answered 404/.test(${step}.textContent) && ${step}.dataset.state === 'failed'`, 900, 'a 404 is not tried again');
    if (await js('window.__images') !== 1 || await restarted()) fail.push('stock download 404: asked again, or the unit was restarted');

    // one failure, then the whole install, on one downloaded file
    served['firmware/test-p1/fpvos.fwu'] = p1Fwu;
    await start(1);
    await until(`/trying again/.test(${step}.textContent)`, 3000, 'the failed download said');
    if (await restarted()) fail.push('stock download: the unit was restarted before its release was here');
    await until("document.querySelector('#flow-list li:nth-child(2) button.pick')", 10000, 'the bootloader to pick');
    if (await js('window.__images') !== 2) fail.push('stock download: not here before the bootloader');
    await js("document.querySelector('#flow-list li:nth-child(2) button.pick').click()");
    await until("!document.querySelector('#flow-result').hidden", 60000, 'the install ended');
    const r = await js(`({ kind: document.querySelector('#flow-result').dataset.kind, text: document.querySelector('#flow-result').textContent,
      images: window.__images, starts: window.__fake.starts.length })`);
    console.log(r.text);
    if (r.kind !== 'done' || r.starts !== 1) fail.push(`stock install: ${JSON.stringify(r)}`);
    if (r.images !== 2) fail.push(`stock install: the release was downloaded again (${r.images} requests)`);
    await shot('stock-download-installed');
  } finally {
    fs.writeFileSync(catalog, before);
    delete served['stages/p1-bootstrap.js']; delete served['firmware/test-p1/fpvos.fwu'];
  }
  return fail;
}

// The unit card's own file is another unit's no longer: a card opened for the
// next unit starts at its latest release.
async function flowFileNotCarriedOver() {
  console.log('--- unit card: a file chosen for one unit is not the next unit\'s');
  const fail = [];
  await cdp('Page.navigate', { url: `${base}?device=p1stock&carried` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1');
  await js("document.querySelector('#unit-choice-options button').click()");
  await until("!document.querySelector('#flow-list').hidden", 3000, 'install card');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [p1Fwu] });
  await until("document.querySelector('#release').value === 'file'", 3000, 'the file chosen on the card');
  await js("document.querySelector('#flow-exit').click(); document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (again)');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("!document.querySelector('#flow-list').hidden", 3000, 'ground unit card');
  const now = await js("document.querySelector('#release').value");
  if (now === 'file') fail.push('the earlier unit\'s file is still chosen on the next unit\'s card');
  if (await js("[...document.querySelector('#release').options].some((o) => o.value === 'file')")) fail.push('the earlier unit\'s file is still offered on the next unit\'s card');
  return fail;
}

// A release installed, and the unit back answering as stock: no "runs fpvOS".
// The test releases are named like none with fpvOS's own updater (which would
// say its device mode), so no telling either way: no failure claimed.
async function catalogInstallStillStock() {
  console.log('--- firmware choice: installed, but the unit comes back on stock');
  const fail = [];
  await connectedPage();
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 10000, 'install confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 120000, 'install finished');
  const r = await js("({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent })");
  console.log(r.text);
  if (r.ok !== 'true' || /runs fpvOS|not fpvOS/.test(r.text) || !/cannot tell/.test(r.text)) fail.push(`still-stock install result: ${r.text}`);
  return fail;
}

// The firmware choice: published releases newest first, an older one installed
// from the list (downloaded, checked against its MD5, one confirmation), then a
// local file joins the list.
async function vrxProCard() {
  console.log('--- the VRX Pro SD card image: the catalog\'s, not the built-in one');
  const fail = [];
  await cdp('Page.navigate', { url: base });
  await until("document.readyState === 'complete' && document.querySelector('a.vrxpro-card').textContent.includes('test-new')", 5000, 'card link from the catalog');
  const hrefs = await js("[...document.querySelectorAll('a.vrxpro-card')].map(a => a.href)");
  const want = `${base}firmware/test-new/fpvos-vrx-pro/fpvos-vrxpro-test-new.img.xz`;
  if (hrefs.length !== 2 || hrefs.some((h) => h !== want)) fail.push(`VRX Pro card links: ${hrefs.join(', ')}`);
  // what the page promises of that image goes by its release: updates from this page only after 2026.12.beta2
  const said = () => js("['.supported-note', '#installs-elsewhere'].map((q) => { const p = [...document.querySelectorAll(q)].find((e) => e.querySelector('a.vrxpro-card')); return [...p.querySelectorAll('[data-card]')].filter((s) => !s.hidden).map((s) => s.dataset.card).join(); }).join(' ')");
  if (!/^rewrite rewrite$/.test(await said())) fail.push(`VRX Pro card of an unnamed release: ${await said()}`);
  const was = fs.readFileSync(catalog);
  try {
    for (const [release, want] of [['2026.12.beta2', 'rewrite rewrite'], ['2026.12.beta3', 'updates updates,updates']]) {
      fs.writeFileSync(catalog, JSON.stringify({ releases: [{ ...withCard, release }] }));
      await cdp('Page.navigate', { url: base });
      await until(`document.readyState === 'complete' && document.querySelector('a.vrxpro-card').textContent.includes('${release}')`, 5000, `card link of ${release}`);
      if (await said() !== want) fail.push(`VRX Pro card of ${release}: ${await said()}`);
      await shot(`vrx-pro-card-${release}`);
    }
  } finally {
    fs.writeFileSync(catalog, was);
  }
  return fail;
}

async function catalogInstall() {
  console.log('--- firmware choice: an older release, then a local file');
  const fail = [];
  await connectedPage('?installsFpvos=test-old');
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
  const options = await js("[...document.querySelectorAll('#release option')].map(o => o.textContent).join('|')");
  if (options !== `fpvOS test-new · latest|fpvOS test-old|fpvOS-vrxpro-abc1234.img.xz · test|fpvOS-old-Ascent_H_Sky.img · test|${buildImg} · test`) fail.push(`release list: ${options}`);
  if (!await js("document.querySelector('#header-unit-name').firstChild.textContent === 'Caddx Ascent Lite'")) fail.push('device name');
  if (!await js("document.querySelector('#start').hidden && document.querySelector('#developer').hidden && document.querySelector('#image-details').hidden")) fail.push('connect panel, developer section or image details shown');
  await shot('install-ready');
  await js("document.querySelector('#release-button').click()");
  if (await js("document.querySelector('#release-list').hidden")) fail.push('firmware list did not open');
  await shot('install-list-open');
  await js("document.querySelector('#release-list li[data-value=\"test-old\"]').click()");
  if (!await js("document.querySelector('#release-list').hidden && document.querySelector('#release').value === 'test-old'")) fail.push('firmware list did not pick and close');
  if (!await js("document.querySelector('#flash').textContent === 'Install fpvOS test-old'")) fail.push('older release not selected');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 10000, 'install confirm');
  if (!await js("document.querySelector('#ask-title').textContent === 'Install fpvOS test-old on your Caddx Ascent Lite?'")) fail.push('install confirm title');
  await shot('install-confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 120000, 'install finished');
  const r = await js(`({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent,
    md5ok: window.__fake.md5ok, remotePath: window.__fake.remotePath, mode: window.__fake.mode,
    hidden: document.querySelector('#flash').hidden, hint: document.querySelector('#hint').textContent })`);
  await shot('install-done');
  console.log(r.text);
  if (r.ok !== 'true' || !/runs fpvOS test-old/.test(r.text)) fail.push(`install result: ${r.text}`);
  if (!r.md5ok) fail.push('unit md5 check failed');
  if (r.mode !== 'normal') fail.push(`unit ends in ${r.mode} mode`);
  if (r.remotePath !== '/tmp/pc/Ascent_H_Sky_18_21_10.img') fail.push(`wrong remote filename: ${r.remotePath}`);
  if (!r.hidden || !/unplug/.test(r.hint)) fail.push('install offered again after success');
  // a local file joins the list and becomes the selection
  await chooseFile(img);
  await until("document.querySelector('#release').value === 'file' && document.querySelector('#flash').textContent === 'Flash this file' && !document.querySelector('#flash').disabled", 10000, 'local file selected');
  if (!await js(`[...document.querySelectorAll('#release option')].pop().textContent === ${JSON.stringify(`Local file: ${path.basename(img)}`)}`)) fail.push('local file not in the list');
  if (await js("document.querySelector('#image-details').hidden")) fail.push('local file details hidden');
  await shot('install-local-file');
  // a VRX has no published image here: nothing to install until a test build or a file is chosen
  await connectedPage('?device=vrx');
  await until("/choose a test build/i.test(document.querySelector('#hint').textContent)", 5000, 'no-release hint');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('install offered without an image');
  // a unit on fpvOS shows fpvOS's version, not the stock name it reports for the PC tool
  await connectedPage('?airFpvos=2026.10.beta4-42-g3a8bff1');
  if (!await js("document.querySelector('#header-unit-firmware').textContent === 'Runs fpvOS 2026.10.beta4-42-g3a8bff1'")) fail.push(`fpvOS version: ${await js("document.querySelector('#header-unit-firmware').textContent")}`);
  // on stock's updater: its real name, hardware and serial, not the stock SDK it reports for the PC tool
  const dts = await js("[...document.querySelectorAll('#unit-info dt')].map((d) => d.textContent).join()");
  if (dts !== 'Device,Hardware,Serial' || await js("document.querySelector('#unit-more').hidden") || await js("document.querySelector('#hint').textContent")) fail.push(`fpvOS unit details or hint: ${dts}`);
  await shot('fpvos-unit');
  // fpvOS's updater in RAM reports the fpvOS it was built from: not the unit's firmware
  await connectedPage('?airFpvos=2026.11.beta1&airMode=clean');
  if (!await js("document.querySelector('#header-unit-firmware').textContent === 'Running the fpvOS updater temporarily'")) fail.push(`updater line: ${await js("document.querySelector('#header-unit-firmware').textContent")}`);
  if (!await js("/running the fpvOS updater temporarily/.test(document.querySelector('#hint').textContent)")) fail.push(`updater hint: ${await js("document.querySelector('#hint').textContent")}`);
  // ?dev shows the developer section
  await connectedPage('?dev');
  if (await js("document.querySelector('#developer').hidden")) fail.push('developer section hidden with ?dev');
  return fail;
}

// Test builds from test-firmware/: fetched when chosen, shown with every check of
// a local file (an unversioned name warns), and flashed as one.
async function testBuilds() {
  console.log('--- test builds from test-firmware/');
  const fail = [];
  await connectedPage();
  await until("document.querySelector('#release-list li[data-value^=\"test:\"]')", 5000, 'test builds listed');
  await js(`document.querySelector('#release-button').click(); document.querySelector('#release-list li[data-value="test:fpvOS-old-Ascent_H_Sky.img"]').click()`);
  await until("document.querySelector('#flash').textContent === 'Flash this file' && !document.querySelector('#flash').disabled", 10000, 'unversioned test build loaded');
  if (!await js("/file name has no version/.test(document.querySelector('#checks').textContent)")) fail.push('no version warning for an unversioned test build');
  if (await js("document.querySelector('#image-details').hidden")) fail.push('test build details hidden');
  await js(`document.querySelector('#release-button').click(); document.querySelector('#release-list li[data-value="test:${build}/${buildImg}"]').click()`);
  await until(`document.querySelector('#file-name').textContent === ${JSON.stringify(buildImg)} && !document.querySelector('#flash').disabled`, 10000, 'test build loaded');
  if (await js("/file name has no version/.test(document.querySelector('#checks').textContent)")) fail.push('version warning for a versioned test build');
  if (!await js(`document.querySelector('#release-list li[data-value="test:${build}/${buildImg}"] small')?.textContent === ${JSON.stringify(build)}`)) fail.push('build folder not under the test build name');
  // a long name is cut short in the button, its tag and the arrow stay whole
  if (!await js("(() => { const b = document.querySelector('#release-button'), t = b.querySelector('.tag'); return b.scrollWidth <= b.clientWidth && t && t.getBoundingClientRect().right <= b.getBoundingClientRect().right - 40; })()")) fail.push('test build name overflows the firmware button');
  await shot('test-build');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 10000, 'test build confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 120000, 'test build flashed');
  const r = await js("({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent, remotePath: window.__fake.remotePath })");
  if (r.ok !== 'true') fail.push(`test build flash: ${r.text}`);
  if (r.remotePath !== '/tmp/pc/Ascent_H_Sky_18_21_10.img') fail.push(`wrong remote filename: ${r.remotePath}`);
  // every test build is listed whatever is connected (its checks say whether the unit takes it)
  await connectedPage('?device=vrx');
  const listed = await js("[...document.querySelectorAll('#release option')].filter(o => o.value.startsWith('test:')).length");
  if (listed !== 3) fail.push(`a VRX lists ${listed} of the 3 test builds`);
  // a build copied in while the page is open shows when the page comes back to the front
  listing('test-root.html', [...testRoot, 'fpvOS-new-Ascent_H_Sky.img']);
  await js("window.dispatchEvent(new Event('focus'))");
  await until(`document.querySelector('#release option[value="test:fpvOS-new-Ascent_H_Sky.img"]')`, 5000, 'new test build listed');
  listing('test-root.html', testRoot);
  return fail;
}

// A device with a bundle per unit (the P1 ground units, which look the same
// over USB): the Flasher asks which unit it is, then lists that unit's images
// alone and picks its newest; closed unanswered, every unit's, none picked.
async function unitChoice() {
  console.log('--- firmware choice: a bundle per unit, the unit asked');
  const fail = [];
  const listed = () => js("[...document.querySelectorAll('#release option')].map(o => `${o.value}=${o.textContent}`).join('|')");
  await connectedPage('?device=p1gnd');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit');
  const asked = await js("[...document.querySelectorAll('#unit-choice-options button')].map((b) => b.textContent).join('|')");
  if (asked !== 'VR04 HD FPV Goggles|VR04 HD Pro FPV Goggles|P1 HD VRX (Standard or Nano)') fail.push(`units asked: ${asked}`);
  await shot('unit-choice');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("!document.querySelector('#unit-choice').open && document.querySelector('#release').value === 'test-units/vrx'", 3000, 'the VRX\'s image picked');
  // the releases (the test-firmware/ builds this harness serves are listed for any unit)
  const options = String(await listed()).split('|').filter((o) => !o.startsWith('test:')).join('|');
  if (options !== 'test-units/vrx=fpvOS test-units · P1 HD VRX (Standard or Nano) · latest') fail.push(`another unit's image listed: ${options}`);
  const picked = await js("({ text: document.querySelector('#flash').textContent, off: document.querySelector('#flash').disabled })");
  if (picked.text !== 'Install fpvOS test-units · P1 HD VRX (Standard or Nano)' || picked.off) fail.push(`unit pick: ${JSON.stringify(picked)}`);
  // the button shows the release's name whole, its tags under it
  const name = await js("(() => { const n = document.querySelector('#release-button .name'); return { w: n.getBoundingClientRect().width, cut: n.scrollWidth > n.clientWidth + 1, text: n.textContent }; })()");
  if (name.w < 100 || name.cut) fail.push(`release name squeezed in the button: ${JSON.stringify(name)}`);
  await shot('unit-chosen');
  // asked once per connection: closed unanswered, every unit's image, none picked
  await connectedPage('?device=p1gnd&again');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, again');
  await js("document.querySelector('#unit-choice').close('cancel')");
  await until("!document.querySelector('#unit-choice').open", 2000, 'closed');
  await new Promise((r) => setTimeout(r, 300));
  const all = await listed();
  if (!all.startsWith('=Choose the firmware for your unit|test-units/goggles=') || !all.includes('test-units/vrx=')) fail.push(`closed unanswered: ${all}`);
  if (await js("document.querySelector('#unit-choice').open")) fail.push('asked again in the same connection');
  // unplugged, another ground unit connected, the question closed unanswered:
  // the first unit's bundle is not left chosen for it
  await connectedPage('?device=p1gnd&next');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, before the next');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("document.querySelector('#release').value === 'test-units/vrx'", 3000, 'the VRX\'s image picked (next)');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#header-connect').title === 'Connect'", 3000, 'disconnected');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, the next one');
  await js("document.querySelector('#unit-choice').close('cancel')");
  await until("!document.querySelector('#unit-choice').open", 2000, 'closed (next unit)');
  await new Promise((r) => setTimeout(r, 300));
  const carried = await js("({ value: document.querySelector('#release').value, text: document.querySelector('#flash').textContent })");
  if (carried.value !== '' || /P1 HD VRX/.test(carried.text)) fail.push(`the unit before's bundle is still chosen for the next unit: ${JSON.stringify(carried)}`);
  // the unit said to be a P1 HD VRX: a file whose device tree is the goggles' is refused
  await connectedPage('?device=p1gnd&file');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, for a file');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("document.querySelector('#release').value === 'test-units/vrx'", 3000, 'the VRX\'s image picked (file)');
  await chooseFile(gogglesFwu);
  await until("/not for this unit/.test(document.querySelector('#checks').textContent)", 10000, 'the goggles\' file refused on a P1 HD VRX').catch(async (e) => fail.push(`${e.message.split(';')[0]}: ${await js("document.querySelector('#checks').textContent")}`));
  if (!await js("document.querySelector('#flash').disabled")) fail.push('a goggles file can be installed on a unit said to be a P1 HD VRX');
  // an fpvOS updater that says which unit it is (its device tree): not asked,
  // its own bundle chosen, the other units' not listed, another unit's file refused
  await connectedPage('?device=p1gnd&unitTree=betafpv%2Cp1-nano-vrx');
  await until("document.querySelector('#release').value === 'test-units/vrx'", 5000, 'the VRX\'s image picked, unasked')
    .catch((e) => fail.push(e.message.split(';')[0]));
  await new Promise((r) => setTimeout(r, 500));
  if (await js("document.querySelector('#unit-choice').open")) fail.push('asked which unit, though the unit said');
  const own = String(await listed()).split('|').filter((o) => !o.startsWith('test:')).join('|');
  if (own !== 'test-units/vrx=fpvOS test-units · P1 HD VRX (Standard or Nano) · latest') fail.push(`the unit said, listed: ${own}`);
  if (!/the unit says it is the P1 HD VRX/.test(await js("document.querySelector('#log').textContent"))) fail.push('not logged which unit it said');
  await chooseFile(gogglesFwu);
  await until("/not for this unit/.test(document.querySelector('#checks').textContent)", 10000, 'the goggles\' file refused on a unit that says P1 HD VRX')
    .catch((e) => fail.push(e.message.split(';')[0]));
  // the RAM recovery's tree (any ground unit) says nothing: asked
  await connectedPage('?device=p1gnd&unitTree=betafpv%2Cp1-gnd');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, on the recovery\'s tree')
    .catch((e) => fail.push(e.message.split(';')[0]));
  await js("document.querySelector('#unit-choice').open && document.querySelector('#unit-choice').close('cancel')");
  return fail;
}

// A stock unit's card waiting for its Install: another unit plugged in beside
// it (one this page was allowed before) is not connected under the card.
async function stockCardKept() {
  console.log('--- install card: another unit plugged in does not connect under it');
  const fail = [];
  await stockCard('?device=p1stock&kept', 'BETAFPV P1 Air');
  const before = await js("({ opens: window.__fake.opens ?? 0, flash: document.querySelector('#flash').textContent })");
  await js('window.__fake.another()');
  await new Promise((r) => setTimeout(r, 1500));
  const after = await js("({ opens: window.__fake.opens ?? 0, flash: document.querySelector('#flash').textContent, plug: document.querySelector('#header-connect').title, list: !document.querySelector('#flow-list').hidden })");
  if (after.opens !== before.opens || after.plug !== 'Connect') fail.push(`another unit was connected under a ready stock card: ${JSON.stringify(after)}`);
  if (after.flash !== before.flash || !after.list) fail.push(`the stock card changed: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  return fail;
}

// Questions share one dialog: a second one asked while the first is open waits
// for it (it used to write over it, and one click answered both). And the
// temperature read again under an install's question leaves its Install working.
async function oneQuestion() {
  console.log('--- one question at a time; an install confirmed across a temperature reading');
  const fail = [];
  await connectedPage('?airFpvos=2026.11.beta1%2Bg304b4c79');
  await js("document.querySelector('#stock-switch').click()");
  await until("document.querySelector('#ask').open", 3000, 'stock question');
  await js("document.querySelector('#mode-bridge').click()");
  await new Promise((r) => setTimeout(r, 400));
  const first = await js("document.querySelector('#ask-title').textContent");
  if (first !== 'Switch to stock firmware?') fail.push(`a second question wrote over the open one: ${first}`);
  await js("document.querySelector('#ask-cancel').click()");
  await until("document.querySelector('#ask').open && /^Switch to bridge mode/.test(document.querySelector('#ask-title').textContent)", 3000, 'the second question, once the first was answered')
    .catch((e) => fail.push(e.message.split(';')[0]));
  await js("document.querySelector('#ask').open && document.querySelector('#ask-cancel').click()");

  await connectedPage('?device=p1&p1Temp=53');
  await chooseFile(p1Fwu);
  await until("!document.querySelector('#flash').disabled", 10000, 'P1 file ready');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000, 'install question');
  await js('window.__fake.temp = 61');
  await new Promise((r) => setTimeout(r, 12000));   // a temperature reading comes every 10 s
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#progress').hidden || !document.querySelector('#result').hidden", 5000, 'the install starts once confirmed')
    .catch(() => fail.push('Install confirmed after a temperature reading did nothing'));
  await until("!document.querySelector('#result').hidden", 120000, 'install finished (one question)').catch((e) => fail.push(e.message.split(';')[0]));
  return fail;
}

// An fpvOS P1: the version and SoC temperature its updater reports, the bundle
// it installed, and its device modes (bridge mode not kept across a restart).
async function p1OnFpvos() {
  console.log('--- P1 on fpvOS: version, installed bundle, temperature, device modes');
  const fail = [];
  const rows = "Object.fromEntries([...document.querySelectorAll('#unit-info dt')].map(d => [d.textContent, d.nextElementSibling.textContent]))";
  // an updater from before: no version, no temperature
  await connectedPage('?device=p1&p1Version=development');
  // fpvOS's updater reports placeholders: no Device details; what it runs is in the top bar
  let info = await js(rows);
  if (Object.keys(info).length || !await js("document.querySelector('#unit-more').hidden") || await js("document.querySelector('#header-unit-firmware').textContent") !== 'Runs fpvOS') fail.push(`older P1 updater: ${JSON.stringify(info)}`);
  // its fpvOS is too old to take these bundles: the check links to the way back to stock
  await chooseFile(p1Fwu);
  await until("document.querySelector('#checks a.check-action')", 10000, 'stock link in the checks');
  if (!await js("/needs to be installed from its stock firmware/.test(document.querySelector('#checks').textContent) && document.querySelector('#flash').disabled")) fail.push(`old P1 check: ${await js("document.querySelector('#checks').textContent")}`);
  await shot('p1-old-stock-link');
  await js("document.querySelector('#checks a.check-action').click()");
  await until("document.body.dataset.view === 'flasher' && !document.querySelector('#stock-return').hidden && !document.querySelector('#stock-return').closest('[hidden]')", 5000, 'the stock link shows the Flasher\'s stock row');
  const hash = 'ab'.repeat(32);
  await connectedPage(`?device=p1&p1Version=2026.10.beta4-23-g1234567&p1Temp=53&installed=${hash}`);
  info = await js(rows);
  if (Object.keys(info).length || await js("document.querySelector('#header-unit-firmware').textContent") !== 'Runs fpvOS 2026.10.beta4-23-g1234567') fail.push(`P1: ${JSON.stringify(info)}`);
  // its temperature beside its name, read again while the page is idle
  if (await js("[...document.querySelectorAll('#header-unit-name .temp')].map((t) => t.textContent + t.dataset.level).join()") !== '53 °Cok') fail.push('P1 temperature not beside its name');
  await js('window.__fake.temp = 91');
  await until("document.querySelector('#header-unit-name .temp')?.textContent === '91 °C' && document.querySelector('#header-unit-name .temp').dataset.level === 'warm'", 15000, 'temperature read again');
  await shot('p1-temperature');
  if (!await js("!document.querySelector('#unit-settings').hidden && !document.querySelector('#device-mode').hidden")) fail.push('no device mode switch for the P1');
  if (!await js("document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true'")) fail.push('P1 normal mode not shown');
  await js("document.querySelector('#mode-bridge').click()");
  await until("document.querySelector('#ask').open", 3000, 'P1 bridge confirm');
  if (await js("/after a power cycle/.test(document.querySelector('#ask-text').textContent)")) fail.push('P1 bridge confirm says it is kept');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#start').hidden && /until it restarts/.test(document.querySelector('#start-note').textContent)", 5000, 'P1 bridge done');
  // back under the running AR8030's USB ids, the page connects to it again
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-bridge').getAttribute('aria-checked') === 'true'", 10000, 'P1 in bridge mode');
  if (!await js("/until it restarts$/.test(document.querySelector('#device-mode-note').textContent)")) fail.push('P1 bridge note');
  await shot('p1-bridge');
  await js("document.querySelector('#mode-normal').click()");
  await until("document.querySelector('#ask').open", 3000, 'P1 normal confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true'", 10000, 'P1 back in normal mode');
  if (String(await js('window.__fake.rebootPayloads')) !== 'bridge,normal') fail.push(`P1 mode requests: ${await js('window.__fake.rebootPayloads')}`);
  return fail;
}

// The GT Pro's bridge mode, from the builds after 2026.12.beta1: the switch,
// what the question says of this unit (a battery, 4 W, the heat guard), kept
// across a power cycle, and back in bridge mode on the page.
async function gtProBridge() {
  console.log('--- gt pro: bridge mode');
  const fail = [];
  await connectedPage('?device=gtpro&airFpvos=2026.12.beta2&banks=stock&modeLag=3');
  if (!await js("!document.querySelector('#unit-settings').hidden && !document.querySelector('#device-mode').hidden")) return ['gt pro: no device mode switch'];
  await js("document.querySelector('#mode-bridge').click()");
  await until("document.querySelector('#ask').open", 3000, 'gt pro bridge confirm');
  const text = await js("document.querySelector('#ask-text').textContent");
  for (const want of [/also after a power cycle/, /needs a battery/, /up to 4 W/, /At 100 °C it goes back to normal mode by itself/]) {
    if (!want.test(text)) fail.push(`gt pro bridge question lacks ${want}: ${text}`);
  }
  await shot('gt-pro-bridge-ask');
  await js("document.querySelector('#ask-ok').click()");
  await until("window.__fake.rebootPayloads.includes('bridge')", 5000, 'gt pro bridge asked for');
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-bridge').getAttribute('aria-checked') === 'true'", 10000, 'gt pro in bridge mode');
  if (await js("document.querySelector('#header-unit-name').firstChild.textContent") !== 'Caddx Ascent GT Pro') fail.push('gt pro in bridge mode: not named');
  await shot('gt-pro-bridge');
  return fail;
}

// fpvOS's device modes on an air unit: normal -> bridge -> normal through the
// switch (the unit re-enumerates each time), a unit found in update mode, a
// refused switch, and none of it on stock's updater.
async function deviceModes() {
  console.log('--- Device modes: bridge and back, update mode, refusal, stock');
  const fail = [];
  const q = '?airFpvos=2026.10.beta5&modeLag=3';
  // firmware before persistent bridge mode: no switch (the Unit tab has only the way back to stock)
  await connectedPage('?airFpvos=2026.10.beta4-44-g4372d89-dirty');
  if (!await js("document.querySelector('#device-mode').hidden")) fail.push('device mode switch shown on beta4-44');
  const flip = async (to, text) => {
    await js(`document.querySelector('#mode-${to}').click()`);
    await until("document.querySelector('#ask').open", 3000, `${to} confirm`);
    if (!await js(`document.querySelector('#ask-title').textContent === 'Switch to ${to} mode?'`)) fail.push(`${to} confirm title`);
    await js("document.querySelector('#ask-ok').click()");
    await until(text ? `!document.querySelector('#start').hidden && document.querySelector('#start-note').textContent.includes(${JSON.stringify(text)})`
      : `window.__fake.rebootPayloads.includes('${to}')`, 5000, `${to} done`);
  };
  await connectedPage(q);
  // in Configuration, with the unit's other settings
  if (!await js("!document.querySelector('#unit-settings').hidden && !document.querySelector('#device-mode').hidden")) fail.push('device mode not in Configuration');
  await js("location.hash = '#configure'");
  if (!await js("document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true' && /^Normal:/.test(document.querySelector('#device-mode-note').textContent)")) fail.push('normal mode not shown');
  await shot('device-mode-normal');
  await flip('bridge', 'is in bridge mode');
  await shot('device-mode-switched');
  // the unit comes back (in bridge mode) and the page connects to it again
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-bridge').getAttribute('aria-checked') === 'true'", 10000, 'bridge unit');
  if (!await js("!document.querySelector('#bridge-note').hidden && document.querySelector('#firmware').hidden && /^Bridge: its radio is on USB/.test(document.querySelector('#device-mode-note').textContent)")) fail.push('bridge mode card');
  await shot('device-mode-bridge');
  await flip('normal', '');
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true'", 10000, 'normal unit');
  if (!await js("document.querySelector('#start-note').hidden")) fail.push('a note after switching back to normal');
  if (String(await js('window.__fake.rebootPayloads')) !== 'bridge,normal') fail.push(`mode requests: ${await js('window.__fake.rebootPayloads')}`);
  // found in update mode: one button out, no confirmation
  await connectedPage(`${q}&airMode=clean`);
  if (!await js("!document.querySelector('#update-mode').hidden && document.querySelector('#stock-return').hidden && document.querySelector('#unit-settings').hidden && !!document.querySelector('#config-restart')")) fail.push('update mode notice');
  await shot('device-mode-update');
  await js("document.querySelector('#mode-restart').click()");
  await until("document.querySelector('#start-note').textContent.includes('restarting normally')", 5000, 'restart');
  if (String(await js('window.__fake.rebootPayloads')) !== 'reboot') fail.push('restart request');
  // a refused switch keeps the unit and says why
  await connectedPage(`${q}&refuseMode=1`);
  await js("document.querySelector('#mode-bridge').click()");
  await until("document.querySelector('#ask').open", 3000, 'refused confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("document.querySelector('#device-mode-note').hasAttribute('data-error')", 5000, 'refusal shown');
  if (!await js("/refused bridge mode/.test(document.querySelector('#device-mode-note').textContent) && !document.querySelector('#device').hidden")) fail.push('refusal');
  // stock's updater has no modes
  await connectedPage();
  if (!await js("document.querySelector('#stock-return').hidden && document.querySelector('#update-mode').hidden && document.querySelector('#unit-settings').hidden")) fail.push('device modes shown for stock');
  return fail;
}

// The VRX Pro on an fpvOS that updates its SD card over USB: the install card
// in place of the note, and an update of its own carried through, onto the
// card's other copies.
async function vrxProUpdate() {
  console.log('--- VRX Pro on fpvOS: updated over USB, on the card it runs from');
  const fail = [];
  await connectedPage('?device=vrxpro&card');
  const s = await js(`({ firmware: !document.querySelector('#firmware').hidden, note: !document.querySelector('#installs-elsewhere').hidden,
    title: document.querySelector('#device-title').textContent, stock: document.querySelector('#stock-return-note').textContent,
    clock: !document.querySelector('#clock').hidden })`);
  if (!s.firmware || s.note || !/^(Update|Reinstall) fpvOS$/.test(s.title) || !/SD card/.test(s.stock) || !s.clock) fail.push(`VRX Pro that updates: ${JSON.stringify(s)}`);
  // another board's bundle is not taken
  await chooseFile(fwu);
  await until("document.querySelectorAll('#checks li[data-level=error]').length > 0", 10000, 'another board refused');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('VRX Pro: another board\'s bundle may be flashed');
  fail.push(...await scenario('vrx-pro-update', '?device=vrxpro&card', { reselect: false, file: vrxProFwu, source: vrxProFwu, profile: 'fpvos-vrx-pro' }));
  const after = await js(`({ copy: window.__fake.cardCopy, reboots: window.__fake.rebootPayloads, starts: window.__fake.starts,
    firmware: !document.querySelector('#firmware').hidden, note: !document.querySelector('#installs-elsewhere').hidden })`);
  // checked first without a restart (clean), sent once, then one restart; it runs from the other copies
  if (after.copy !== 1 || String(after.reboots) !== 'clean,reboot' || String(after.starts) !== '/tmp/pc/fpvos.fwu' || !after.firmware || after.note) {
    fail.push(`VRX Pro after its update: ${JSON.stringify(after)}`);
  }
  return fail;
}

// The VRX Pro on an fpvOS from before updates over USB: no install here (its
// SD card is written once more), its Tools open with
// Clock, Device mode and how stock comes back; bridge mode not kept.
async function vrxProTools() {
  console.log('--- VRX Pro on fpvOS: Tools only (clock, device mode), no install');
  const fail = [];
  await connectedPage('?device=vrxpro');
  const s = await js(`({ name: document.querySelector('#header-unit-name').firstChild.textContent, firmware: !document.querySelector('#firmware').hidden,
    note: !document.querySelector('#installs-elsewhere').hidden, stockRow: !document.querySelector('#stock-return').hidden,
    clock: !document.querySelector('#clock').hidden, modes: !document.querySelector('#device-mode').hidden,
    stock: document.querySelector('#stock-return-note').textContent, switch: !document.querySelector('#stock-switch').hidden })`);
  if (s.name !== 'Caddx Ascent VRX Pro' || s.firmware || !s.note || !s.stockRow || !s.clock || !s.modes || s.switch
    || !/SD card/.test(s.stock)) fail.push(`VRX Pro: ${JSON.stringify(s)}`);
  if (!/once more/.test(await js("document.querySelector('#installs-elsewhere').textContent"))) fail.push('VRX Pro: the note does not say to write the card once more');
  await shot('vrx-pro-tools');
  await js("document.querySelector('#sync-time').click()");
  await until("/^Set [0-9].* · kept by the battery clock$/.test(document.querySelector('#clock-note').textContent)", 8000, 'VRX Pro clock set');
  if (String(await js('window.__fake.clockRequests')) !== '200,201') fail.push('VRX Pro clock requests');
  return fail;
}

// Sync time: on an fpvOS goggle, the zone then the clock, and what the unit
// did with it; not on stock, not on an air unit.
async function syncTime() {
  console.log('--- Sync time: an fpvOS goggle, one with no battery clock, stock, an air unit');
  const fail = [];
  await connectedPage('?device=fpvos');
  await js("location.hash = '#configure'");
  // a goggle opens on its Unit tab (the clock there), the first; the HUD layout is the second
  if (await js("document.querySelector('#tab-unit').getAttribute('aria-selected') !== 'true' || document.querySelector('#unit-settings').hidden || !document.querySelector('#hud-layout').hidden || document.querySelector('#tab-unit').nextElementSibling !== document.querySelector('#tab-hud')")) fail.push('goggle: not on the Unit tab, first');
  if (await js("document.querySelector('#clock').hidden || document.querySelector('#unit-settings').hidden || !document.querySelector('#hud-layout').hidden")) fail.push('no Sync time on an fpvOS goggle');
  const before = Date.now();
  await js("document.querySelector('#sync-time').click()");
  await until("/^Set [0-9].* · kept by the battery clock$/.test(document.querySelector('#clock-note').textContent)", 8000, 'clock set');
  const sent = await js('({ cmds: window.__fake.clockRequests, at: window.__fake.clockSet })');
  if (String(sent.cmds) !== '200,201' || !(sent.at >= before - 1000 && sent.at <= Date.now() + 1000)) fail.push(`clock requests: ${JSON.stringify(sent)}`);
  await shot('sync-time');
  await connectedPage('?device=fpvos&noBatteryClock=1');
  await js("document.querySelector('#sync-time').click()");
  await until("/until it is switched off$/.test(document.querySelector('#clock-note').textContent)", 8000, 'no battery clock note');
  await connectedPage('?device=vrx');
  if (!await js("document.querySelector('#clock').hidden")) fail.push('Sync time on stock');
  await connectedPage('?airFpvos=2026.11.beta1%2Bg304b4c79');
  if (!await js("document.querySelector('#clock').hidden")) fail.push('Sync time on an air unit');
  return fail;
}

// The Companion's home page and its Configuration: the Canopy HUD layout read
// from an fpvOS goggle, changed and saved back; its refusal; an fpvOS too old
// to know it; a unit not on fpvOS; a stock unit's install handed to the Flasher.
async function configuration() {
  console.log('--- Companion: home, Configuration (HUD layout), the Flasher from a stock unit');
  const fail = [];
  await visitConnected(`${base}?device=fpvos#home`);
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected');
  if (await js("[...document.querySelectorAll('main > [data-view]')].filter((v) => !v.hidden).map((v) => v.id).join()") !== 'home') fail.push('home: other views shown');
  if (await js("document.querySelector('.experimental').checkVisibility()")) fail.push('home: the Experimental note shows');
  // the unit and Disconnect in the top bar, nowhere else
  const top = await js("({ name: document.querySelector('#header-unit-name').firstChild.textContent, firmware: document.querySelector('#header-unit-firmware').textContent, button: document.querySelector('#header-connect .label').textContent, strip: !!document.querySelector('#home-connect, #home-disconnect') })");
  if (top.name !== 'Caddx Ascent VRX' || !/^Runs fpvOS/.test(top.firmware) || top.button !== 'Disconnect' || top.strip) fail.push(`home: top bar ${JSON.stringify(top)}`);
  await shot('companion-home');
  // the cards shown, in the order the page has them: Gallery, Configuration, Diagnostics, Flasher (Mods and the Map Editor: on goggles that take them)
  const cards = () => js("[...document.querySelectorAll('nav.functions a.function')].filter((a) => a.checkVisibility()).map((a) => a.id).join()");
  if (await cards() !== 'go-gallery,go-configure,go-diagnostics,go-flasher') fail.push(`home, fpvOS receiver: cards ${await cards()}`);
  // an air unit on fpvOS: Configuration (its Unit tab) and the Flasher; a unit on stock: only the Flasher
  for (const [query, want] of [['?airFpvos=2026.11.beta1', 'go-configure,go-flasher'], ['?device=air', 'go-flasher'], ['?device=vrx', 'go-flasher']]) {
    await visitConnected(`${base}${query}#home`);
    await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, `home, ${query}`);
    if (await cards() !== want) fail.push(`home, ${query}: cards ${await cards()}`);
  }
  await visitConnected(`${base}?device=fpvos#home`);
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected again');
  // Configuration and the Gallery: closed by Disconnect, their cards gone, never opened with no unit
  await js("location.hash = '#configure'");
  await until("document.body.dataset.view === 'configure'", 3000, 'Configuration, connected');
  // nothing to say above the settings: no empty top panel
  await until("document.querySelector('#config-start').hidden && !document.querySelector('#unit-settings').hidden", 5000, 'Configuration: no empty top panel');
  await js("document.querySelector('#header-connect').click()");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'Disconnect closes Configuration');
  await js("location.hash = '#configure'");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'Configuration opened with no unit');
  // another address than the page's own (?device=fpvos#home): the same one only moves to its anchor, no reload
  await visitConnected(`${base}?device=fpvos&again#home`);
  await until("document.readyState === 'complete' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected for the Gallery');
  await js("location.hash = '#gallery'");
  await until("document.body.dataset.view === 'gallery'", 3000, 'the Gallery, connected');
  await js("document.querySelector('#header-connect').click()");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'Disconnect closes the Gallery');
  if (!await js("document.querySelector('#go-gallery').hidden && document.querySelector('#go-configure').hidden")) fail.push('home, disconnected: the Gallery or Configuration card shows');
  await js("location.hash = '#gallery'");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'the Gallery opened with no unit');
  await visitConnected(`${base}?device=fpvos#home`);
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected once more');
  // the supported devices, from the home page, also with a unit connected
  await js("document.querySelector('.home-links a[href=\"#supported\"]').click()");
  await until("document.body.dataset.view === 'flasher' && !document.querySelector('#start').hidden && document.querySelector('#header-connect .label').textContent === 'Disconnect'", 3000, 'supported devices');
  if (!await js("document.querySelector('.experimental').checkVisibility()")) fail.push('Flasher: no Experimental note');
  await js("location.hash = '#home'");
  await js("location.hash = '#configure'");
  await toHud();
  await until("document.body.dataset.view === 'configure' && !document.querySelector('#hud-editor').hidden", 8000, 'HUD layout read');
  if (await js("document.querySelector('#hud-canopy_right_big').value") !== 'speed') fail.push('HUD: not the goggle\'s layout');
  await js(`for (const [k, v] of [['canopy_right_big', 'altitude'], ['canopy_left_bar2', 'none']]) {
    const e = document.getElementById('hud-' + k); e.value = v; e.dispatchEvent(new Event('change')); }`);
  if (await js("document.querySelector('#hud-note').textContent") !== '2 changes not saved yet') fail.push('HUD: changes not counted');
  await shot('configuration-hud');
  await js("document.querySelector('#hud-save').click()");
  await until("/^Saved/.test(document.querySelector('#hud-note').textContent)", 8000, 'HUD saved');
  if (String(await js('window.__fake.configSets')) !== 'format: 1\ncanopy_left_bar2: none\ncanopy_right_big: altitude\n') fail.push('HUD: wrong SET_CONFIG');
  // where the HUD sits: a blade of the preview dragged (the mouse, as a pilot would) and the
  // arrow keys, the other blade following, saved as numbers
  const place0 = await js(`({ movable: document.querySelector('#hud-preview').classList.contains('movable'), tab: document.querySelector('#hud-preview').tabIndex,
    note: document.querySelector('#hud-place-note').textContent, label: document.querySelector('#hud-hud_height-value').textContent,
    centre: document.querySelector('#hud-place-centre').disabled, cursor: getComputedStyle(document.querySelector('#hud-preview .blade.left')).cursor })`);
  if (!place0.movable || place0.tab !== 0 || place0.note || place0.label !== 'Centre (0%)' || !place0.centre || place0.cursor !== 'move') fail.push(`HUD place: controls ${JSON.stringify(place0)}`);
  const at = await js(`(() => { const p = document.querySelector('#hud-preview'); p.scrollIntoView({ block: 'center' });
    const r = p.getBoundingClientRect(), b = document.querySelector('#hud-preview .blade.left [data-spot]').getBoundingClientRect();
    return { w: r.width, h: r.height, x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  const mouse = (type, x, y) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  await mouse('mousePressed', at.x, at.y);
  for (let i = 1; i <= 10; i++) await mouse('mouseMoved', at.x + at.w * 0.10 * i / 10, at.y - at.h * 0.06 * i / 10);
  const dragging = await js("document.querySelector('#hud-preview').classList.contains('dragging')");
  await mouse('mouseReleased', at.x + at.w * 0.10, at.y - at.h * 0.06);
  const place1 = await js(`(() => { const p = document.querySelector('#hud-preview');
    const st = getComputedStyle(p); return { l: st.getPropertyValue('--hud-l').trim(), r: st.getPropertyValue('--hud-r').trim(), b: st.getPropertyValue('--hud-b').trim(),
    frame: !!p.querySelector('.hud-frame'), dragging: p.classList.contains('dragging'), label: document.querySelector('#hud-hud_height-value').textContent, inset: document.querySelector('#hud-hud_inset-value').textContent,
    picker: document.activeElement?.tagName, note: document.querySelector('#hud-note').textContent }; })()`);
  if (!dragging || place1.dragging || place1.l !== '10%' || place1.r !== '10%' || place1.b !== '16%' || place1.frame || place1.label !== 'Up 6%' || place1.inset !== '10%'
      || place1.picker === 'SELECT' || place1.note !== '2 changes not saved yet') fail.push(`HUD place: drag ${JSON.stringify({ dragging, ...place1 })}`);
  // the arrow keys, the preview focused: a step down, a step up
  await js("document.querySelector('#hud-preview').focus()");
  const key = async (k) => { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: { ArrowDown: 40, ArrowUp: 38 }[k] }); };
  await key('ArrowDown');
  const down = await js("document.querySelector('#hud-hud_height-value').textContent");
  await key('ArrowUp');
  if (down !== 'Up 4%' || await js("document.querySelector('#hud-hud_height-value').textContent") !== 'Up 6%') fail.push(`HUD place: arrow keys ${down}`);
  // a click (no drag) on a spot still opens its picker
  await mouse('mousePressed', at.x + at.w * 0.10, at.y - at.h * 0.06);
  await mouse('mouseReleased', at.x + at.w * 0.10, at.y - at.h * 0.06);
  if (await js("document.activeElement?.tagName") !== 'SELECT' || await js("document.querySelector('#hud-hud_inset-value').textContent") !== '10%') fail.push('HUD place: a click moved the HUD or opened no picker');
  await shot('configuration-hud-place');
  await js("document.querySelector('#hud-save').click()");
  await until("/^Saved/.test(document.querySelector('#hud-note').textContent) && window.__fake.configSets.length === 2", 8000, 'HUD place saved');
  if (await js('window.__fake.configSets[1]') !== 'format: 1\nhud_height: 6\nhud_inset: 10\n') fail.push(`HUD place: wrong SET_CONFIG ${JSON.stringify(await js('window.__fake.configSets[1]'))}`);
  if (await js("document.querySelector('#hud-hud_height-value').textContent") !== 'Up 6%' || await js("document.querySelector('#hud-hud_height-value').classList.contains('changed')")) fail.push('HUD place: not read back');
  // Centre puts it back (not saved)
  await js("document.querySelector('#hud-place-centre').click()");
  if (await js("document.querySelector('#hud-hud_height-value').textContent + '/' + document.querySelector('#hud-hud_inset-value').textContent") !== 'Centre (0%)/Off') fail.push('HUD place: Centre');
  // UI Scaling: the slider scales the blades from the edge and bottom, saved in percent
  const blade0 = await js("document.querySelector('#hud-preview .blade.left').getBoundingClientRect().width");
  await js("const e = document.querySelector('#hud-ui_scale'); e.value = '150'; e.dispatchEvent(new Event('input'))");
  const scaled = await js(`({ label: document.querySelector('#hud-ui_scale-value').textContent, changed: document.querySelector('#hud-ui_scale-value').classList.contains('changed'),
    scale: getComputedStyle(document.querySelector('#hud-preview')).getPropertyValue('--hud-scale').trim(),
    w: document.querySelector('#hud-preview .blade.left').getBoundingClientRect().width, left: document.querySelector('#hud-preview .blade.left').getBoundingClientRect().left,
    bottom: document.querySelector('#hud-preview').getBoundingClientRect().bottom - document.querySelector('#hud-preview .blade.left').getBoundingClientRect().bottom })`);
  if (scaled.label !== '1.5x' || !scaled.changed || scaled.scale !== '1.5' || Math.abs(scaled.w / blade0 - 1.5) > 0.08) fail.push(`HUD scale: ${JSON.stringify({ blade0, ...scaled })}`);
  await shot('configuration-hud-scale');
  await js("document.querySelector('#hud-save').click()");
  await until("/^Saved/.test(document.querySelector('#hud-note').textContent) && window.__fake.configSets.length === 3", 8000, 'HUD scale saved');
  if (await js('window.__fake.configSets[2]') !== 'format: 1\nhud_height: default\nhud_inset: default\nui_scale: 150\n') fail.push(`HUD scale: wrong SET_CONFIG ${JSON.stringify(await js('window.__fake.configSets[2]'))}`);
  if (await js("document.querySelector('#hud-ui_scale-value').textContent") !== '1.5x' || await js("document.querySelector('#hud-ui_scale-value').classList.contains('changed')")) fail.push('HUD scale: not read back');
  // a goggle that moves the HUD but cannot size it: the slider disabled, and why
  await visitConnected(`${base}?device=fpvos&noScale#configure`);
  await toHud();
  await until("!document.querySelector('#hud-editor').hidden", 10000, 'HUD layout read (no scale)');
  const noScale = await js(`({ disabled: document.querySelector('#hud-ui_scale').disabled, note: document.querySelector('#hud-place-note').textContent,
    movable: document.querySelector('#hud-preview').classList.contains('movable'), scale: getComputedStyle(document.querySelector('#hud-preview')).getPropertyValue('--hud-scale').trim() })`);
  if (!noScale.disabled || !/cannot size the HUD/.test(noScale.note) || !noScale.movable || noScale.scale !== '1') fail.push(`HUD scale on an older fpvOS: ${JSON.stringify(noScale)}`);
  // an fpvOS from before it: the blades stay put, and why
  await visitConnected(`${base}?device=fpvos&noPlace#configure`);
  await toHud();
  await until("!document.querySelector('#hud-editor').hidden", 10000, 'HUD layout read (no place)');
  const old = await js(`({ movable: document.querySelector('#hud-preview').classList.contains('movable'), tab: document.querySelector('#hud-preview').tabIndex,
    note: document.querySelector('#hud-place-note').textContent, b: getComputedStyle(document.querySelector('#hud-preview')).getPropertyValue('--hud-b').trim(),
    cursor: getComputedStyle(document.querySelector('#hud-preview .blade.left')).cursor })`);
  if (old.movable || old.tab !== -1 || !/cannot move the HUD yet/.test(old.note) || old.b !== '0%' || old.cursor === 'move') fail.push(`HUD place on an older fpvOS: ${JSON.stringify(old)}`);
  await visitConnected(`${base}?device=fpvos&configRefuse=no%20room#configure`);
  await toHud();
  await until("!document.querySelector('#hud-editor').hidden", 10000, 'HUD layout read (refusal)');
  await js("const e = document.getElementById('hud-canopy_left_big'); e.value = 'speed'; e.dispatchEvent(new Event('change')); document.querySelector('#hud-save').click()");
  await until("document.querySelector('#hud-note').textContent === 'Not saved: no room'", 8000, 'HUD refusal shown');
  await visitConnected(`${base}?device=fpvos&noConfig#configure`);
  await toHud();
  await until("/too old/.test(document.querySelector('#hud-note').textContent)", 10000, 'older fpvOS');
  await visitConnected(`${base}?device=vrx#configure`);
  await until("/does not run fpvOS/.test(document.querySelector('#config-why').textContent)", 10000, 'stock unit: no settings');
  if (!await js("document.querySelector('#hud-layout').hidden")) fail.push('HUD layout on stock');
  // nothing connected: no Configuration; Connect from home sends a stock unit's install to the Flasher
  await cdp('Page.navigate', { url: `${base}?device=sdstock#configure` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && !document.querySelector('#header-connect').hidden", 10000, 'Configuration with no unit: home');
  if (!await js("document.querySelector('#go-configure').hidden && document.querySelector('#go-gallery').hidden")) fail.push('home, disconnected: Configuration or Gallery card shows');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock Sirius unit');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'Skyzone SteadyDigital').click()");
  await until("location.hash === '#flasher' && !document.querySelector('#flow').hidden", 5000, 'stock unit: its install in the Flasher');
  // a stock P1 from home: the Flasher's page first, and the question of which unit asked on it
  await cdp('Page.navigate', { url: `${base}?device=p1stock&fromhome#home` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && !document.querySelector('#header-connect').hidden", 10000, 'home, a stock P1');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1, from home');
  if (!await js("location.hash === '#flasher' && document.body.dataset.view === 'flasher'")) fail.push('stock P1 from home: the unit is asked about before the Flasher is open');
  await shot('p1-stock-choice-from-home');
  return fail;
}

// AR's settings, on a goggle that names the page: drawn from what it says, changed, saved, read
// back; no game's own options (they are set on the goggles); a quad's own; learned again; a refusal; a goggle without AR has no such tab.
async function arSettings() {
  console.log('--- Configuration: AR settings');
  const fail = [];
  const row = (key) => `document.querySelector('.ar-row[data-key="${key}"]')`;
  const open = async (query) => {
    await visitConnected(`${base}?device=fpvos&${query}#configure`);
    await until("!document.querySelector('#tab-ar').hidden && document.querySelector('#tab-unit').getAttribute('aria-selected') === 'true'", 10000, 'the AR tab, by itself');
    await js("document.querySelector('#tab-ar').click()");
    await until("!document.querySelector('#ar-editor').hidden && !document.querySelector('#ar-reload').hidden", 10000, 'AR settings read');
  };
  const slide = (key, v) => js(`{ const e = ${row(key)}.querySelector('input'); e.value = '${v}'; e.dispatchEvent(new Event('input')); }`);
  const pick = (key, v) => js(`{ const e = ${row(key)}.querySelector('select'); e.selectedIndex = [...e.options].findIndex((o) => o.textContent === ${JSON.stringify(v)}); e.dispatchEvent(new Event('change')); }`);
  await open('ar');
  const first = await js(`({ parts: [...document.querySelectorAll('#ar-groups > .ar-part')].map((h) => h.textContent).join(), groups: [...document.querySelectorAll('.ar-group')].map((g) => g.dataset.group + (g.tagName === 'DETAILS' ? (g.open ? '+' : '-') : '')).join(),
    rows: document.querySelectorAll('.ar-row').length, helped: [...document.querySelectorAll('.ar-row .help')].every((h) => h.textContent.length > 20),
    save: document.querySelector('#ar-save').disabled, defaults: document.querySelector('#ar-defaults').disabled, area: ${row('ar_area_m')}.querySelector('output').textContent,
    room: ${row('ar_room_m')}.querySelector('.slide').hidden, shows: window.__fake.ar.shows.join() })`);
  if (first.parts !== 'AR engine,Quads and tuning' || first.groups !== 'games,look,sound,quads,quad.00AABBCCDD02+,quad.00AABBCCDD01-,advanced' || first.rows !== 30 || !first.helped || !first.save || !first.defaults
      || first.area !== '120 m' || !first.room || !/^(show: ar \d,){2,}show: hud$/.test(first.shows)) fail.push(`AR: as read ${JSON.stringify(first)}`);
  await shot('configuration-ar');
  await slide('ar_area_m', 200);
  await pick('ar_room_m', 'Set the size');
  await pick('quad.00AABBCCDD02.gps', 'Custom');
  await slide('quad.00AABBCCDD02.gps', 95);
  await js(`${row('ar_record')}.querySelector('[data-value="off"]').click()`);
  const changed = await js(`({ note: document.querySelector('#ar-note').textContent, room: ${row('ar_room_m')}.querySelector('output').textContent,
    gps: ${row('quad.00AABBCCDD02.gps')}.querySelector('output').textContent, marked: document.querySelectorAll('.ar-row.changed').length,
    reset: ${row('ar_area_m')}.querySelector('.back button').hidden, off: ${row('ar_record')}.querySelector('[data-value="off"]').getAttribute('aria-checked') })`);
  if (changed.note !== '4 changes not saved yet' || changed.room !== '6 m' || changed.gps !== '95 ms' || changed.marked !== 4 || changed.reset || changed.off !== 'true') fail.push(`AR: changed ${JSON.stringify(changed)}`);
  // another tab and back: the changes are still there
  await js("document.querySelector('#tab-hud').click()");
  await until("!document.querySelector('#hud-editor').hidden", 8000, 'the HUD layout beside AR');
  await js("document.querySelector('#tab-ar').click()");
  await js(`${row('quad.00AABBCCDD02.gps')}.scrollIntoView({ block: 'center' })`);
  await shot('configuration-ar-changed');
  await js("document.querySelector('#ar-save').click()");
  await until("/^Saved/.test(document.querySelector('#ar-note').textContent)", 10000, 'AR saved');
  const saved = await js(`({ sets: window.__fake.ar.sets, hud: window.__fake.configSets ?? [], note: document.querySelector('#ar-note').textContent, marked: document.querySelectorAll('.ar-row.changed').length, area: ${row('ar_area_m')}.querySelector('output').textContent })`);
  if (JSON.stringify(saved.sets) !== JSON.stringify(['format: 1\nar_area_m: 200\nar_room_m: 6\nquad.00AABBCCDD02.gps: 95\nar_record: off\n']) || saved.hud.length
      || !/next switched on: Record flights$/.test(saved.note) || saved.marked || saved.area !== '200 m') fail.push(`AR: saved ${JSON.stringify(saved)}`);
  // one setting back to its default, an unsaved change kept while a quad is learned again
  await js(`${row('ar_area_m')}.querySelector('.back button').click()`);
  await js(`${row('quad.00AABBCCDD01.learn')}.querySelector('button').click()`);
  await until("document.querySelector('#ask').open", 3000, 'learn again asks');
  await js("document.querySelector('#ask-ok').click()");
  await until("document.querySelector('#ar-note').textContent === 'Learn again: done'", 10000, 'learned again');
  const learn = await js(`({ last: window.__fake.ar.sets.at(-1), gone: !${row('quad.00AABBCCDD01.learn')}, area: ${row('ar_area_m')}.querySelector('output').textContent, save: document.querySelector('#ar-save').disabled })`);
  if (learn.last !== 'format: 1\nquad.00AABBCCDD01.learn: go\n' || !learn.gone || learn.area !== '120 m' || learn.save) fail.push(`AR: learn again ${JSON.stringify(learn)}`);
  // a quad's own values: tilt beside what was learned, the fine ones folded away until opened
  const fold = "document.querySelector('.ar-group[data-group=\"quad.00AABBCCDD02\"] .ar-fold')";
  const folded = await js(`({ open: ${fold}.open, seen: ${row('quad.00AABBCCDD02.yaw')}.checkVisibility(), rows: ${fold}.querySelectorAll('.ar-row').length, tilt: ${row('quad.00AABBCCDD02.tilt')}.querySelector('select').selectedOptions[0].textContent })`);
  if (folded.open || folded.seen || folded.rows !== 4 || folded.tilt !== 'As learned (25 degrees)') fail.push(`AR: fine tuning ${JSON.stringify(folded)}`);
  await js(`${fold}.querySelector('summary').click()`);
  await pick('quad.00AABBCCDD02.tilt', 'Set your own');
  await slide('quad.00AABBCCDD02.tilt', 32);
  await pick('quad.00AABBCCDD02.yaw', 'Set your own');
  await slide('quad.00AABBCCDD02.yaw', -3);
  await pick('quad.00AABBCCDD02.acc', '4096');
  await js(`${row('quad.00AABBCCDD02.tilt')}.scrollIntoView({ block: 'start' })`);
  await shot('configuration-ar-fine');
  await js("document.querySelector('#ar-save').click()");
  await until("/^Saved/.test(document.querySelector('#ar-note').textContent)", 10000, 'own values saved');
  const own = await js(`({ last: window.__fake.ar.sets.at(-1), open: ${fold}.open, yaw: ${row('quad.00AABBCCDD02.yaw')}.querySelector('output').textContent })`);
  if (own.last !== 'format: 1\nar_area_m: default\nquad.00AABBCCDD02.tilt: 32\nquad.00AABBCCDD02.yaw: -3\nquad.00AABBCCDD02.acc: 4096\n' || !own.open || own.yaw !== '-3 degrees') fail.push(`AR: own values ${JSON.stringify(own)}`);
  await js("document.querySelector('#ar-defaults').click()");
  await js("document.querySelector('#ar-save').click()");
  await until("/^Saved/.test(document.querySelector('#ar-note').textContent)", 10000, 'AR defaults saved');
  if (await js('window.__fake.ar.sets.at(-1)') !== 'format: 1\nar_room_m: default\nquad.00AABBCCDD02.gps: default\nquad.00AABBCCDD02.tilt: default\nquad.00AABBCCDD02.yaw: default\nquad.00AABBCCDD02.acc: default\nar_record: default\n') fail.push('AR: defaults not sent as such');
  if (await js("document.body.textContent.includes('00AABBCCDD')")) fail.push('AR: an air unit\'s whole address on the page or in its log');
  // a refusal: said, and what was changed is still there
  await open('ar&arRefuse=no%20room');
  await slide('ar_area_m', 200);
  await js("document.querySelector('#ar-save').click()");
  await until("document.querySelector('#ar-note').textContent === 'Not saved: no room'", 8000, 'AR refusal shown');
  if (await js(`${row('ar_area_m')}.querySelector('output').textContent`) !== '200 m') fail.push('AR: a refusal lost the change');
  // a phone's width: nothing past the screen's edge
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  await js(`document.querySelectorAll('.ar-fold').forEach((d) => { d.open = true; })`);
  const narrow = await js(`({ page: document.documentElement.scrollWidth, out: [...document.querySelectorAll('#ar-settings *')].filter((e) => e.checkVisibility() && e.getBoundingClientRect().right > 376).length })`);
  if (narrow.page > 375 || narrow.out) fail.push(`AR on a phone: ${JSON.stringify(narrow)}`);
  await js("scrollTo(0, 0)");
  await shot('configuration-ar-phone');
  await js(`${row('quad.00AABBCCDD02.gps')}.scrollIntoView({ block: 'center' })`);
  await shot('configuration-ar-phone-quad');
  await cdp('Emulation.clearDeviceMetricsOverride');
  // no AR there (an AR9311 receiver, an older fpvOS): no tab, and the goggle is not asked
  await visitConnected(`${base}?device=fpvos#configure`);
  await toHud();
  await until("!document.querySelector('#hud-editor').hidden", 10000, 'HUD layout read (no AR)');
  if (await js("!document.querySelector('#tab-ar').hidden || !document.querySelector('#ar-settings').hidden || !!window.__fake.configSets")) fail.push('AR on a goggle without it');
  return fail;
}

async function wifiSettings() {
  console.log('--- Configuration: Wi-Fi settings');
  const fail = [];
  const row = (key) => `document.querySelector('.ar-row[data-key="${key}"]')`;
  const note = "document.querySelector('#wifi-note').textContent";
  const facts = "document.querySelector('#wifi-groups .ar-facts').textContent";
  const type = (key, v) => js(`{ const e = ${row(key)}.querySelector('input'); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input')); }`);
  const open = async (query) => {
    await visitConnected(`${base}?device=fpvos&${query}#configure`);
    await until("!document.querySelector('#tab-wifi').hidden", 10000, 'the Wi-Fi tab, by itself');
    await js("document.querySelector('#tab-wifi').click()");
    await until("!document.querySelector('#wifi-editor').hidden && !document.querySelector('#wifi-reload').hidden", 10000, 'Wi-Fi settings read');
  };
  await open('wifi&ar');
  const first = await js(`({ groups: [...document.querySelectorAll('#wifi-groups .ar-group')].map((g) => g.dataset.group).join(), rows: document.querySelectorAll('#wifi-groups .ar-row').length,
    ar: document.querySelector('#tab-ar').hidden, save: document.querySelector('#wifi-save').disabled, facts: ${facts},
    pass: ${row('wifi_join_pass')}.querySelector('input').type, hint: ${row('wifi_ap_pass')}.querySelector('input').placeholder })`);
  if (first.groups !== 'wifi,join,ap,ssh' || first.rows !== 8 || first.ar || !first.save || first.facts !== 'StateOff' || first.pass !== 'password' || first.hint !== 'None set') fail.push(`Wi-Fi: as read ${JSON.stringify(first)}`);
  // a password too short: said, and not sent
  await type('wifi_join_pass', 'short');
  const short = await js(`({ why: ${row('wifi_join_pass')}.querySelector('.wrong').textContent, save: document.querySelector('#wifi-save').disabled })`);
  if (short.why !== '8 characters or more' || !short.save) fail.push(`Wi-Fi: a short password ${JSON.stringify(short)}`);
  await shot('configuration-wifi-short');
  await type('wifi_join_name', 'Gögg field ');
  await type('wifi_join_pass', ' made up: one');
  await js(`{ const e = ${row('wifi_mode')}.querySelector('select'); e.value = '2'; e.dispatchEvent(new Event('change')); }`);
  await shot('configuration-wifi');
  await js("document.querySelector('#wifi-save').click()");
  await until(`${note} === 'Saved on the goggles'`, 10000, 'Wi-Fi saved');
  const saved = await js(`({ sets: window.__fake.wifi.sets, ar: window.__fake.ar.sets.length, facts: ${facts}, pass: ${row('wifi_join_pass')}.querySelector('input').value,
    hint: ${row('wifi_join_pass')}.querySelector('input').placeholder, name: ${row('wifi_join_name')}.querySelector('input').value })`);
  if (JSON.stringify(saved.sets) !== JSON.stringify(['format: 1\nwifi_mode: 2\nwifi_join_name: =G%C3%B6gg%20field%20\nwifi_join_pass: =%20made%20up%3A%20one\n']) || saved.ar
      || saved.facts !== 'StateJoining' || saved.pass || !/^Set\./.test(saved.hint) || saved.name !== 'Gögg field ') fail.push(`Wi-Fi: saved ${JSON.stringify(saved)}`);
  // it goes on reading until the goggles have joined; what is typed meanwhile stays, and so does the cursor
  await js(`${row('wifi_ap_name')}.querySelector('input').focus()`);
  await type('wifi_ap_name', 'Mine');
  await until(`${facts}.startsWith('StateJoined')`, 12000, 'joined, by itself');
  const joined = await js(`({ facts: ${facts}, name: ${row('wifi_ap_name')}.querySelector('input').value, held: document.activeElement === ${row('wifi_ap_name')}.querySelector('input') })`);
  if (joined.facts !== 'StateJoinedVideo and recordingshttp://10.1.2.3' || joined.name !== 'Mine' || !joined.held) fail.push(`Wi-Fi: joined ${JSON.stringify(joined)}`);
  const shows = await js('window.__fake.wifi.shows.length');
  await new Promise((r) => setTimeout(r, 1600));
  if (await js('window.__fake.wifi.shows.length') !== shows) fail.push('Wi-Fi: still reading after it joined');
  // its log says which settings went, never a name or a password
  if (await js("/made|Gögg|G%C3/.test(document.body.textContent)")) fail.push("Wi-Fi: a network's name or password in the log");
  if (!await js("document.body.textContent.includes('Wi-Fi settings sent: wifi_mode: 2, wifi_join_name, wifi_join_pass')")) fail.push('Wi-Fi: the log does not say what was sent');
  // SSH's key: a private one is stopped here, a public one goes
  await type('wifi_ssh_key', '-----BEGIN OPENSSH PRIVATE KEY----- madeup');
  const priv = await js(`({ why: ${row('wifi_ssh_key')}.querySelector('.wrong').textContent, save: document.querySelector('#wifi-save').disabled })`);
  if (!/private key/.test(priv.why) || !priv.save) fail.push(`Wi-Fi: a private key ${JSON.stringify(priv)}`);
  await type('wifi_ssh_key', `ssh-ed25519 ${'A'.repeat(68)}`);
  await js(`${row('wifi_ssh')}.querySelector('[data-value="on"]').click()`);
  await js(`${row('wifi_ssh')}.scrollIntoView({ block: 'center' })`);
  await shot('configuration-wifi-ssh');
  // the password taken away
  await js(`${row('wifi_join_pass')}.querySelector('.back button').click()`);
  await js("document.querySelector('#wifi-save').click()");
  await until(`${note} === 'Saved on the goggles'`, 10000, 'password removed');
  if (!new RegExp(`wifi_ssh: on\nwifi_ssh_key: =ssh-ed25519%20${'A'.repeat(68)}\n`).test(await js('window.__fake.wifi.sets.at(-1)'))) fail.push("Wi-Fi: SSH's settings not sent");
  if (!/wifi_join_pass: default\n/.test(await js('window.__fake.wifi.sets.at(-1)'))) fail.push('Wi-Fi: the password not removed');
  // a refusal keeps what was typed
  await open('wifi&wifiRefuse=give%20the%20password');
  await type('wifi_join_name', 'Barn');
  await js("document.querySelector('#wifi-save').click()");
  await until(`${note} === 'Not saved: give the password'`, 8000, 'Wi-Fi refusal shown');
  if (await js(`${row('wifi_join_name')}.querySelector('input').value`) !== 'Barn') fail.push('Wi-Fi: a refusal lost the name');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  const narrow = await js(`({ page: document.documentElement.scrollWidth, out: [...document.querySelectorAll('#wifi-settings *')].filter((e) => e.checkVisibility() && e.getBoundingClientRect().right > 376).length })`);
  if (narrow.page > 375 || narrow.out) fail.push(`Wi-Fi on a phone: ${JSON.stringify(narrow)}`);
  await shot('configuration-wifi-phone');
  await cdp('Emulation.clearDeviceMetricsOverride');
  // Save pressed while the page is being read again (the goggles are joining): it waits for that reading, and is not lost
  await open('wifi');
  await js(`{ const e = ${row('wifi_mode')}.querySelector('select'); e.value = '2'; e.dispatchEvent(new Event('change')); }`);
  await js("document.querySelector('#wifi-save').click()");
  await until(`${facts} === 'StateJoining' && ${note} === 'Saved on the goggles'`, 10000, 'joining, for a Save during a reading');
  await type('wifi_ap_name', 'Later');
  // (pressed from inside the goggles' answer to that reading: it is under way for certain)
  await js(`{ const g = window.__fake.wifi, set = g.set.bind(g); g.joining = 9; g.set = (r) => { if (/^show: wifi/.test(r) && !g.pressed) { g.pressed = { off: document.querySelector('#wifi-save').disabled, sets: g.sets.length }; document.querySelector('#wifi-save').click(); } return set(r); }; }`);
  await until('!!window.__fake.wifi.pressed', 8000, 'a reading of the Wi-Fi page, by itself');
  const during = await js('window.__fake.wifi.pressed');
  if (during.off || during.sets !== 1) fail.push(`Wi-Fi: Save during a reading, as pressed ${JSON.stringify(during)}`);
  await sleep(1500);
  const after = await js(`({ sets: window.__fake.wifi.sets.slice(1), note: ${note}, name: ${row('wifi_ap_name')}.querySelector('input').value })`);
  if (JSON.stringify(after.sets) !== JSON.stringify(['format: 1\nwifi_ap_name: =Later\n']) || after.note !== 'Saved on the goggles' || after.name !== 'Later') fail.push(`Wi-Fi: Save pressed during a reading was lost ${JSON.stringify(after)}`);
  await visitConnected(`${base}?device=fpvos&ar#configure`);
  await until("!document.querySelector('#tab-ar').hidden", 10000, 'AR alone');
  if (!await js("document.querySelector('#tab-wifi').hidden")) fail.push('Wi-Fi on goggles that do not offer it');
  return fail;
}

// A receiver's web server on another port, answering as kestrel-gnd's does
// (export/receiver-http.js): /api/recordings, /dvr/<name> with Range, CORS
// for this page's origin only (preflight with Chrome's private network
// header), the sample recordings (export/wasm/make_sample.sh) on its card.
const NO_HOST = 'http://127.0.0.1:9';
// A receiver's screenshot: 64 x 36, a white box at its top left.
const SHOT_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAQKADAAQAAAABAAAAJAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAJABAAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwQDAwMEBQQEBAQFBwUFBQUFBwgHBwcHBwcICAgICAgICAoKCgoKCgsLCwsLDQ0NDQ0NDQ0NDf/bAEMBAgICAwMDBgMDBg0JBwkNDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDf/dAAQABP/aAAwDAQACEQMRAD8A/Ulf25v2Wn+741J/7hOqf/IdTr+27+zA/wB3xmT/ANwrU/8A5Er8DLfSuny1u2+ldOK/Sa3CmWQ2nP71/wDIn5bl3H1bEW54x+Sf+Z9tft0fGD4ZfGtvA5+HOsf2v/Y39rfbP9FubbyvtX2Pyv8Aj4ii3bvKf7ucY5xkZ+E7fSuny119vpXT5a3LfSuny13UMVTwWHjhqTfLG+++rv28z9EybiC7Tucjb6T0+Wt230rpxXXW+k9Plrdt9J6fLXmYnOfM/X8kz7bU5C30rpxW7b6V0+Wuut9K6fLW7b6V/s18/ic58z9gyTPttT//0PJ7fSeny1u2+ldPlrr7fSeny1uW+ldPlr7DE5z5n8S5Jn22pyNvpX+zW7b6V04rrrfSeny1u2+ldOK+fxOc+Z+wZJn22pyFvpPT5a3bfSuny111vpX+zW7b6V0+WvnsTnHmfsGSZ9tqcjb6T0+Wty30rp8tdfb6V0+Wty30np8tfPYnOPM/YMkz7bU//9Hs7a2iOOK3be2i9KybbtW7b9a5sTJn+b+SSempq29tFnpW7b20XHFZNv1rdg7V8/iWz9gyST01Na3tosZxW7bW0RxxWTb9K3bbtXz+JbP2DJJPTU1ba2i44rdt7eL0rJtu1btv1r57FSdj9gyST01P/9k=', 'base64');
// A flat PNG, for the thumbnails (an <img> takes it whatever the URL says).
function flatPng(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

// Beyond the samples: two short broken recordings to delete (the second's
// delete fails), and one being written. Thumbnails: 202 + Retry-After the
// first time each is asked (kestrel-gnd making it), then the picture; the
// most asked for at once is kept (thumbsAtOnce).
// slowMs: a read of more than 64 KB from a file's start (a copy's, not the
// index's or the preview's) answered that late, for the editor to be seen
// open before the copy is done.
// Its card's logs (oldLogs: a kestrel-gnd from before it gave them): four
// sessions, the newest being written, two with their radio frames.
// A picture of its screen (kestrel-gnd's /api/screenshot): 202 at a new id's
// first asking, then SHOT_JPEG; 404 from an old one (oldLogs).
async function receiverServer({ noCard = false, slowMs = 60, oldLogs = false } = {}) {
  const logs = new Map(noCard ? [] : [
    ['fpvOS_20261214_142900.log', { number: 27, mtime: 1797260400, bytes: Buffer.from(`sd-log: log #27 on this card\nusb: serial=STOCK12345678\n${'link: ok\n'.repeat(30000)}`) }],
    ['fpvOS_20261214_142900.frames.csv', { mtime: 1797260400, bytes: Buffer.from(`t_us,frame\n${'1,2\n'.repeat(50000)}`) }],
    ['fpvOS_20261213_101010.log', { number: 26, mtime: 1797158000, bytes: Buffer.from('sd-log: log #26 on this card\n') }],
    ['fpvOS_20261213_101010.frames.csv', { mtime: 1797158000, bytes: Buffer.from('t_us,frame\n') }],
    ['fpvOS_20261212_090000.log', { number: 25, mtime: 1797067000, bytes: Buffer.from('sd-log: log #25 on this card\n') }],
    ['fpvOS_20261201_080000.log', { number: 24, mtime: 1796112000, bytes: Buffer.from('sd-log: log #24 on this card\nan older flight\n') }],
  ]);
  const files = noCard ? new Map() : new Map(EXPORT_FIXTURES.map((n, i) => [n, { bytes: fs.readFileSync(path.join(root, 'test/fixtures/export', n)), mtime: 1797258600 + (i >> 1) * 1800 }]));
  const DEL1 = 'fpvOS_20261201_110000.mp4', DEL2 = 'fpvOS_20261201_100000.mp4', NOW = 'fpvOS_20261214_160000.mp4';
  if (!noCard) for (const n of [DEL1, DEL2]) files.set(n, { bytes: Buffer.alloc(4096, 1), mtime: 1796112000 });
  const seen = [], thumbAsked = new Set(), shotAsked = new Set();
  const stats = { thumbsAtOnce: 0, thumbs: 0, deleted: [] };
  let thumbsNow = 0;
  const png = flatPng(32, 18, [40, 120, 160]);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push(`${req.method} ${url.pathname}${req.headers.range ? ` ${req.headers.range}` : ''}`);
    // as the receiver: its recordings' replies carry the headers, its thumbnails' do not (httpd/server.cpp)
    if (req.headers.origin === harness.origin && !url.pathname.startsWith('/thumb/')) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, DELETE');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      if (req.headers['access-control-request-private-network']) res.setHeader('Access-Control-Allow-Private-Network', 'true');
      return res.end();
    }
    if (url.pathname === '/api/screenshot') {
      const id = url.searchParams.get('t') ?? '';
      if (oldLogs) { res.statusCode = 404; return res.end('not found\n'); }
      if (req.method !== 'GET' || !/^[A-Za-z0-9_-]{1,32}$/.test(id)) { res.statusCode = 400; return res.end('bad id\n'); }
      if (!shotAsked.has(id)) { shotAsked.add(id); res.writeHead(202, { 'Retry-After': '1', 'Content-Type': 'text/plain' }); return res.end('making it\n'); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': SHOT_JPEG.length });
      return res.end(SHOT_JPEG);
    }
    // its card's logs (kestrel-gnd's /api/logs and /logs/<name>): read-only
    if (url.pathname === '/api/logs') {
      if (oldLogs) { res.statusCode = 404; return res.end('not found\n'); }
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ card: !noCard, debug: !noCard, logs: [...logs].filter(([n]) => n.endsWith('.log')).map(([name, l], i) => ({ name, size: l.bytes.length,
        mtime: l.mtime, number: l.number, frames: logs.get(name.replace(/\.log$/, '.frames.csv'))?.bytes.length ?? 0, current: i === 0 })) }));
    }
    if (url.pathname.startsWith('/logs/')) {
      const l = logs.get(decodeURIComponent(url.pathname.slice(6)));
      if (!l || (req.method !== 'GET' && req.method !== 'HEAD')) { res.statusCode = 404; return res.end('not found\n'); }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      const a = m ? Number(m[1]) : 0, b = m ? Math.min(Number(m[2]), l.bytes.length - 1) : l.bytes.length - 1;
      if (m) { res.statusCode = 206; res.setHeader('Content-Range', `bytes ${a}-${b}/${l.bytes.length}`); }
      res.setHeader('Content-Length', b - a + 1);
      return res.end(req.method === 'HEAD' ? undefined : l.bytes.subarray(a, b + 1));
    }
    if (url.pathname === '/api/recordings') {
      const recordings = [...files].filter(([n]) => n.endsWith('.mp4')).map(([name, f]) => ({ name, size: f.bytes.length, mtime: f.mtime,
        duration: 3, recording: false, playable: true, telemetry: files.get(`${name}.telemetry.jsonl`)?.bytes.length ?? 0 }));
      if (!noCard) recordings.push({ name: NOW, size: 52428800, mtime: 1797264000, duration: 12, recording: true, playable: false, telemetry: 0 });
      res.setHeader('Content-Type', 'application/json');
      const used = [...files.values()].reduce((n, f) => n + f.bytes.length, 0);
      return res.end(JSON.stringify(noCard ? { card: false, free: 0, total: 0, recordings }
        : { card: true, free: 32e9 - 5e9 - used, total: 32e9, recordings }));
    }
    if (url.pathname.startsWith('/thumb/')) {
      const name = decodeURIComponent(url.pathname.slice(7));
      if (!files.has(name)) { res.statusCode = 404; return res.end(); }
      stats.thumbs++;
      stats.thumbsAtOnce = Math.max(stats.thumbsAtOnce, ++thumbsNow);
      return setTimeout(() => {
        thumbsNow--;
        if (!thumbAsked.has(name)) { thumbAsked.add(name); res.writeHead(202, { 'Retry-After': '1', 'Content-Length': 0 }); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
        res.end(png);
      }, 150);
    }
    if (req.method === 'DELETE') {
      const name = decodeURIComponent(url.pathname.slice(5));
      if (!url.pathname.startsWith('/dvr/') || !files.has(name)) { res.statusCode = 404; return res.end('not found\n'); }
      if (name === DEL2) { res.statusCode = 500; return res.end('Read-only file system\n'); }
      files.delete(name); files.delete(`${name}.telemetry.jsonl`);
      stats.deleted.push(name);
      return setTimeout(() => res.end(JSON.stringify({ deleted: name })), 100);
    }
    const f = url.pathname.startsWith('/dvr/') && files.get(decodeURIComponent(url.pathname.slice(5)));
    if (!f) { res.statusCode = 404; return res.end('not found\n'); }
    res.setHeader('Accept-Ranges', 'bytes');
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    const a = m ? Number(m[1]) : 0, b = m ? Math.min(Number(m[2]), f.bytes.length - 1) : f.bytes.length - 1;
    if (m) { res.statusCode = 206; res.setHeader('Content-Range', `bytes ${a}-${b}/${f.bytes.length}`); }
    res.setHeader('Content-Length', b - a + 1);
    // each read a little late, for the copy's progress to be seen
    setTimeout(() => res.end(req.method === 'HEAD' ? undefined : f.bytes.subarray(a, b + 1)), !m ? 0 : a === 0 && b - a + 1 > 65536 ? slowMs : 60);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { host: `http://127.0.0.1:${server.address().port}`, seen, stats, files, DEL1, DEL2, NOW,
    close: () => { server.closeAllConnections(); server.close(); } };
}

// The Gallery's list across a delete and another unit: the recordings left
// after a delete still get their length and format read; a unit unplugged and
// another plugged in, its card is read anew (not the list of the one before).
async function galleryUnits() {
  console.log('--- Companion: Gallery, the list after a delete, and another unit\'s card');
  const fail = [];
  const HEVC = 'fpvOS_20261214_143000.mp4', AVC = 'fpvOS_20261214_150000.mp4', OTHER = 'fpvOS_20270102_090000.mp4';
  const rx = await receiverServer();
  try {
    await visitConnected(`${base}?dvrHost=${encodeURIComponent(rx.host)}&device=fpvos#home`);
    await until("document.readyState === 'complete' && !document.querySelector('#go-gallery').hidden", 10000, 'page (gallery units)');
    await js("document.querySelector('#go-gallery').click()");
    // deleted as soon as the list is there, before the others' details are read
    await until("document.querySelectorAll('.dvr-card').length === 5", 10000, 'the receiver\'s list');
    await js(`import('/export/export-view.js').then((m) => { m.deleteByName(${JSON.stringify(rx.DEL1)}); })`);
    await until("document.querySelector('#ask').open", 3000, 'delete question');
    await js("document.querySelector('#ask-ok').click()");
    await until(`!document.querySelector('.dvr-card[data-name="${rx.DEL1}"]')`, 5000, 'deleted');
    await until("/1080p60 H.265/.test(document.querySelector('#export-list').textContent) && /720p60 H.264/.test(document.querySelector('#export-list').textContent)", 10000,
      'the recordings left after a delete have their format').catch((e) => fail.push(`${e.message.split(';')[0]}: ${rx.seen.length} requests`));
    // another unit: this one unplugged, the next one's card holds one other recording
    await js("document.querySelector('#header-connect').click()");
    await until("document.querySelector('#header-connect').title === 'Connect' && document.body.dataset.view !== 'gallery'", 5000, 'unplugged: out of the Gallery');
    const one = rx.files.get(AVC);
    rx.files.clear();
    rx.files.set(OTHER, one);
    await js("document.querySelector('#header-connect').click()");
    await until("document.querySelector('#header-connect').title !== 'Connect' && !document.querySelector('#go-gallery').hidden", 10000, 'the next unit connected');
    await js("location.hash = '#home'");
    await until("document.body.dataset.view === 'home'", 3000, 'home');
    await js("document.querySelector('#go-gallery').click()");
    await until(`document.body.dataset.view === 'gallery' && !!document.querySelector('.dvr-card[data-name="${OTHER}"]')`, 10000, 'the next unit\'s card listed')
      .catch((e) => fail.push(e.message.split(';')[0]));
    const cards = await js("[...document.querySelectorAll('.dvr-card')].map((c) => c.dataset.name)");
    if (cards.includes(HEVC) || cards.includes(AVC)) fail.push(`the unit before's recordings are still listed: ${cards.join(' ')}`);
  } finally { rx.close(); }
  return fail;
}

// Diagnostics, a view of its own (the Gallery has none of it): the receiver's
// card logs listed, the newest three chosen, saved with this page's log and
// the connected unit's own report as one archive, read back with the page's
// own zip reader; the same from a folder; a receiver with no card and one
// from before the logs' list say so, in the view too; nothing plugged in;
// Save a report under the page's log, with no receiver at all.
async function saveLogs() {
  console.log('--- Companion: Diagnostics, the logs saved as one .zip; Save a report under the log');
  const fail = [];
  const diag = (code) => js(`import('/report/report-view.js').then(async (m) => ${code})`);
  // the archive read back in the page: {name, size, manifest, texts: {name: text}} (a long file as its two ends and its length)
  const READ = `(async (b) => { if (!b) return null; const a = await import('/archive.js'); const blob = new Blob([b.bytes]); const out = { name: b.name, size: b.bytes.length, manifest: b.manifest, texts: {} };
    for (const e of await a.zipEntries(blob)) { const t = new TextDecoder().decode(await a.zipExtract(blob, e)); out.texts[e.name] = e.name.endsWith('.csv') || t.length > 4000 ? t.slice(0, 200) + '…' + t.slice(-60) + '…' + t.length : t; }
    return out; })`;
  const rx = await receiverServer();
  try {
    await visitConnected(`${base}?dvrHost=${encodeURIComponent(rx.host)}&device=fpvos#home`);
    await until("document.readyState === 'complete' && document.querySelector('#header-connect').title !== 'Connect'", 10000, 'page (diagnostics)');
    // its own card on the home page, and its own view: the Gallery is not on the way
    if (!await js("document.querySelector('#go-diagnostics').checkVisibility()")) fail.push('Diagnostics: no card on the home page');
    await js("document.querySelector('#go-diagnostics').click()");
    await until("document.body.dataset.view === 'diagnostics' && document.querySelectorAll('#diag-sessions label').length === 4", 10000, 'the card\'s sessions listed');
    await until("/2 recordings/.test(document.querySelector('#diag-sessions').textContent)", 10000, 'the sessions\' recordings counted');
    if (await js('document.title') !== 'Diagnostics · fpvOS Companion' || await js("document.querySelector('#app-name').textContent") !== 'DIAGNOSTICS') fail.push(`Diagnostics: titled "${await js('document.title')}"`);
    if (!await js("document.querySelector('#gallery').hidden && !document.querySelector('#gallery #diag-save') && !document.querySelector('#gallery [id^=logs-]')")) fail.push('Diagnostics: something of it is in the Gallery');
    const shown = await diag('m.view()');
    if (shown.source !== 'receiver' || shown.sessions.map((x) => x.chosen).join() !== 'true,true,true,false') fail.push(`Diagnostics: the newest three are not the ones chosen: ${JSON.stringify(shown.sessions.map((x) => [x.name, x.chosen]))}`);
    if (!/2026-12-14 14:29:00 · this session/.test(shown.sessions[0].text) || !/log 27/.test(shown.sessions[0].text) || !/radio frames/.test(shown.sessions[0].text)
      || !/2 recordings/.test(shown.sessions[0].text)) fail.push(`Diagnostics: the newest session reads "${shown.sessions[0].text}"`);
    if (!/^4 sessions on the receiver's card\. Choose the ones to save: the newest 3 are chosen\.$/.test(shown.say) || shown.save !== 'Save logs (.zip)') fail.push(`Diagnostics: "${shown.say}" / "${shown.save}"`);
    if (!/read over USB serial when you save/.test(shown.unit)) fail.push(`Diagnostics: the unit's line reads "${shown.unit}"`);
    await shot('diagnostics');
    await js("document.querySelector('#diag-save').click()");
    await until("/^Saved fpvOS-logs-|No report was saved|Canceled/.test(document.querySelector('#diag-result').textContent)", 20000, 'Diagnostics: saved');
    const after = await diag('m.view()');
    const saved = await js(`import('/report/report-view.js').then(async (m) => ${READ}(m.last()))`);
    if (!saved) fail.push(`Diagnostics: nothing saved: ${after?.result}`);
    else {
      const names = Object.keys(saved.texts);
      const want = ['manifest.json', 'companion.log', 'unit/kestrel-gnd.log', 'unit/diag.txt', 'unit/dmesg.txt', 'unit/settings.txt',
        'card/fpvOS_20261214_142900.log', 'card/fpvOS_20261213_101010.log', 'card/fpvOS_20261212_090000.log', 'card/fpvOS_20261214_142900.frames.csv', 'card/fpvOS_20261213_101010.frames.csv'];
      if (names.join() !== want.join()) fail.push(`Diagnostics: the archive holds ${names.join(' ')}`);
      if (!/^fpvOS-logs-[a-z0-9-]+-\d{8}-\d{6}Z\.zip$/.test(saved.name)) fail.push(`Diagnostics: named ${saved.name}`);
      const m = saved.manifest;
      if (m.missing.length) fail.push(`Diagnostics: missing ${JSON.stringify(m.missing)}`);
      if (m.card?.debug !== true || m.card.sessions.length !== 4 || m.card.sessions.filter((x) => x.taken).length !== 3) fail.push(`Diagnostics: the manifest's card: ${JSON.stringify(m.card)}`);
      if (!m.card?.sessions[0].recordings?.some((r) => r.name === 'fpvOS_20261214_143000.mp4')) fail.push(`Diagnostics: the newest session's recordings: ${JSON.stringify(m.card?.sessions[0].recordings)}`);
      if (m.unit?.serial !== 'fpvos-ar9311' || !m.unit.name) fail.push(`Diagnostics: the manifest's unit: ${JSON.stringify(m.unit)}`);
      if (!/127\.0\.0\.1/.test(m.page.url) || !m.page.userAgent) fail.push(`Diagnostics: the manifest's page: ${JSON.stringify(m.page)}`);
      const all = JSON.stringify(saved.texts);
      if (/STOCK12345678|02:1a:2b:3c:4d:5e/.test(all)) fail.push('Diagnostics: a serial number or a hardware address is in the archive');
      if (!/usb: serial=sn-[0-9a-f]{10}\\n/.test(JSON.stringify(saved.texts['card/fpvOS_20261214_142900.log']))) fail.push('Diagnostics: the card log\'s serial is not a hash');
      if (!/link\/ether mac-[0-9a-f]{10} brd/.test(saved.texts['unit/diag.txt']) || !/serial=fpvos-ar9311/.test(saved.texts['unit/diag.txt'])) fail.push(`Diagnostics: diag.txt reads ${saved.texts['unit/diag.txt']}`);
      if (m.privacy.replaced.serial !== 1 || m.privacy.replaced.mac !== 1) fail.push(`Diagnostics: replaced ${JSON.stringify(m.privacy.replaced)}`);
      if (!/^format: 1\ncanopy_left_bar1: cell\n/.test(saved.texts['unit/settings.txt'])) fail.push(`Diagnostics: settings.txt reads ${saved.texts['unit/settings.txt']}`);
      if (!/connected: /.test(saved.texts['companion.log'])) fail.push('Diagnostics: companion.log has no connection in it');
      if (!/kestrel: the last line\n…\d+$/.test(saved.texts['unit/kestrel-gnd.log'])) fail.push('Diagnostics: the unit\'s log is not whole');
      if (!/^Saved fpvOS-logs-.*\.zip \([0-9.]+ KiB\): 3 flight logs, 10 files in all\. Attach it to your report\.$/.test(after.result)) fail.push(`Diagnostics: it says "${after.result}"`);
      if (after.missing.length || after.save !== 'Save logs (.zip)') fail.push(`Diagnostics: after the save: ${JSON.stringify(after.missing)} / "${after.save}"`);
    }
    if (rx.seen.some((r) => /\/logs\//.test(r) && !/^GET \/logs\/fpvOS_[0-9_]+\.(log|frames\.csv) bytes=\d+-\d+$/.test(r))) fail.push(`Diagnostics: asked ${rx.seen.filter((r) => /\/logs\//.test(r)).join('; ')}`);
    if (rx.seen.some((r) => /^(DELETE|POST|PUT)/.test(r))) fail.push(`Diagnostics: it changed something on the receiver: ${rx.seen.filter((r) => /^(DELETE|POST|PUT)/.test(r)).join('; ')}`);
    await shot('diagnostics-saved');
    // screenshots: taken, shown, in the report as taken unless unticked, saved alone, removed
    await js("document.querySelector('#shot-take').click()");
    await until("document.querySelectorAll('#shots figure').length === 1 && document.querySelector('#shots img').complete && !/Asking|making/.test(document.querySelector('#shot-say').textContent)", 10000, 'a screenshot taken');
    let v = await diag('m.view()');
    if (!v.shot.shots[0]?.loaded || v.shot.shots[0].width !== 64 || !v.shot.shots[0].chosen || !/^Taken \([0-9.]+ KiB\)\. It goes in the report unless you untick it\.$/.test(v.shot.say))
      fail.push(`Diagnostics, a screenshot: ${JSON.stringify(v.shot)}`);
    if (rx.seen.filter((r) => r.startsWith('GET /api/screenshot')).length !== 2) fail.push(`Diagnostics, a screenshot asked ${rx.seen.filter((r) => /screenshot/.test(r)).join('; ')}`);
    const two = await diag('m.takeShot()');
    if (!two) fail.push('Diagnostics: a second screenshot not taken');
    await shot('diagnostics-screenshots');
    const withShots = await diag(`${READ}(await m.save())`);
    const shotNames = Object.keys(withShots?.texts ?? {}).filter((n) => n.startsWith('screen/'));
    if (shotNames.length !== 2 || !shotNames.every((n) => /^screen\/screen-\d{8}-\d{6}Z(-2)?\.jpg$/.test(n))) fail.push(`Diagnostics: the screenshots in the report: ${shotNames.join(' ')}`);
    const sameBytes = await js(`import('/report/report-view.js').then(async (m) => { const a = await import('/archive.js'); const b = m.last(); const blob = new Blob([b.bytes]);
      const e = (await a.zipEntries(blob)).find((x) => x.name.startsWith('screen/')); const got = new Uint8Array(await a.zipExtract(blob, e));
      const want = Uint8Array.from(atob('${SHOT_JPEG.toString('base64')}'), (c) => c.charCodeAt(0)); return e.method === 0 && got.length === want.length && got.every((x, i) => x === want[i]); })`);
    if (!sameBytes) fail.push('Diagnostics: a screenshot in the report is not the receiver\'s picture, stored');
    if (!/as taken/.test(withShots?.manifest.privacy.screenshots ?? '') || withShots?.manifest.files.filter((f) => f.path.startsWith('screen/')).some((f) => f.changed))
      fail.push(`Diagnostics: the manifest on screenshots: ${JSON.stringify(withShots?.manifest.privacy)}`);
    if (!/: 3 flight logs, 2 screenshots, 12 files in all\./.test((await diag('m.view()')).result)) fail.push(`Diagnostics with screenshots: it says "${(await diag('m.view()')).result}"`);
    // unticked: not in the report; removed: gone
    await js("document.querySelector('#shots figure input').click()");
    const unticked = await diag(`${READ}(await m.save())`);
    if (Object.keys(unticked?.texts ?? {}).filter((n) => n.startsWith('screen/')).length !== 1) fail.push(`Diagnostics: an unticked screenshot went in: ${Object.keys(unticked?.texts ?? {}).join(' ')}`);
    await js("[...document.querySelectorAll('#shots figure button')].find((b) => b.textContent === 'Remove').click()");
    v = await diag('m.view()');
    if (v.shot.shots.length !== 1 || !v.shot.shots[0].chosen) fail.push(`Diagnostics: after Remove: ${JSON.stringify(v.shot.shots)}`);
    await diag(`(async () => { for (const s of m.view().shot.shots) m.removeShot(s.id); })()`);
    // one session chosen by hand; then all of them, and none
    await diag("m.choose('fpvOS_20261201_080000.log')");
    const one = await diag(`${READ}(await m.save())`);
    if (Object.keys(one?.texts ?? {}).filter((n) => n.startsWith('card/')).join() !== 'card/fpvOS_20261201_080000.log') fail.push(`Diagnostics: one session chosen, the archive holds ${Object.keys(one?.texts ?? {}).join(' ')}`);
    await js("document.querySelector('#diag-all').click()");
    if ((await diag('m.view()')).sessions.some((x) => !x.chosen)) fail.push('Diagnostics: Select all leaves some out');
    await js("document.querySelector('#diag-none').click()");
    if ((await diag('m.view()')).sessions.some((x) => x.chosen)) fail.push('Diagnostics: Select none leaves some in');
    // a folder (the card in this computer): its logs, with no receiver asked
    const before = rx.seen.length;
    await diag(`m.openFiles([new File(['sd-log: log #3 on this card\\nfrom a folder\\n'], 'fpvOS_20261101_120000.log', { lastModified: 1794000000000 }),
      new File(['t_us,frame\\n9,9\\n'], 'fpvOS_20261101_120000.frames.csv'), new File(['x'], 'notes.txt')], 'CARD')`);
    const folder = await diag('m.view()');
    if (folder.source !== 'folder' || folder.sessions.length !== 1 || !/log 3/.test(folder.sessions[0].text) || !/^1 session in CARD\./.test(folder.say)
      || !/From a folder on this computer: CARD/.test(folder.from)) fail.push(`Diagnostics: a folder's logs: ${JSON.stringify(folder)}`);
    const fromFolder = await diag(`${READ}(await m.save())`);
    if (!/from a folder/.test(fromFolder?.texts['card/fpvOS_20261101_120000.log'] ?? '') || !('card/fpvOS_20261101_120000.frames.csv' in (fromFolder?.texts ?? {}))) fail.push(`Diagnostics: from a folder, the archive holds ${Object.keys(fromFolder?.texts ?? {}).join(' ')}`);
    if (!/a folder on this computer \(CARD\)/.test(fromFolder?.manifest.card?.source ?? '')) fail.push(`Diagnostics: the folder's source reads ${fromFolder?.manifest.card?.source}`);
    if (rx.seen.slice(before).some((r) => /logs|dvr/.test(r))) fail.push('Diagnostics: a folder\'s logs asked the receiver');
    // and back to the receiver
    await js("document.querySelector('#diag-look').click()");
    await until("document.querySelectorAll('#diag-sessions label').length === 4", 10000, 'back to the receiver\'s sessions');
  } finally { rx.close(); }
  // no card in the receiver, then a receiver from before the logs' list: said, and a report all the same
  for (const [options, why] of [[{ noCard: true }, /has no card in it: its logs are kept on the card/], [{ oldLogs: true }, /older than the one that gives its logs over USB/]]) {
    const other = await receiverServer(options);
    try {
      await visitConnected(`${base}?dvrHost=${encodeURIComponent(other.host)}&device=fpvos&noReport#diagnostics`);
      await until("document.readyState === 'complete' && document.querySelector('#header-connect').title !== 'Connect' && /card|older/.test(document.querySelector('#diag-card-say')?.textContent ?? '')", 15000, 'page (no logs)');
      const none = await diag('m.view()');
      if (!why.test(none.say) || none.sessions.length || none.save !== 'Save logs (.zip)') fail.push(`Diagnostics, ${JSON.stringify(options)}: "${none.say}" / "${none.save}"`);
      const bare = await diag(`${READ}(await m.save())`);
      if (Object.keys(bare?.texts ?? {}).join() !== 'manifest.json,companion.log,unit/settings.txt') fail.push(`Diagnostics, ${JSON.stringify(options)}: the archive holds ${Object.keys(bare?.texts ?? {}).join(' ')}`);
      const lacks = (bare?.manifest.missing ?? []).map((x) => x.why).join(' | ');
      if (!why.test(lacks) || !/older than the one that gives its report over USB/.test(lacks)) fail.push(`Diagnostics, ${JSON.stringify(options)}: missing reads ${lacks}`);
      // what the report lacks is said in the view, not only in its manifest
      const told = (await diag('m.view()')).missing.join(' | ');
      if (!why.test(told) || !/^Not in it: /.test(told)) fail.push(`Diagnostics, ${JSON.stringify(options)}: the view says "${told}"`);
      if (options.oldLogs) {
        await diag('m.takeShot()');
        const said = (await diag('m.view()')).shot;
        if (!/older than the screenshot/.test(said.say) || said.shots.length) fail.push(`Diagnostics, an older receiver's screenshot: ${JSON.stringify(said)}`);
      }
    } finally { other.close(); }
  }
  // Diagnostics is an fpvOS receiver's or goggles': with no unit, a unit on
  // stock or an air unit on fpvOS, no card on the home page and the view not opened
  await cdp('Page.navigate', { url: `${base}?dvrHost=${NO_HOST}&device=fpvos&nounit#diagnostics` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && location.hash === '#home' && !document.querySelector('#header-connect').hidden", 10000, 'Diagnostics with no unit: home');
  if (!await js("document.querySelector('#go-diagnostics').hidden")) fail.push('home, no unit: the Diagnostics card shows');
  for (const [query, what] of [['?device=vrx', 'a receiver on stock'], ['?airFpvos=2026.11.beta1', 'an air unit on fpvOS']]) {
    await visitConnected(`${base}${query}&dvrHost=${NO_HOST}#home`);
    await until("document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, `home, ${what}`);
    if (!await js("document.querySelector('#go-diagnostics').hidden")) fail.push(`home, ${what}: the Diagnostics card shows`);
    await js("location.hash = '#diagnostics'");
    await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, `Diagnostics opened with ${what}`).catch((e) => fail.push(e.message.split(';')[0]));
  }
  // Save a report, under the page's log: no receiver, the unit's own report
  await visitConnected(`${base}?dvrHost=${NO_HOST}&device=fpvos#flasher`);
  await until("document.readyState === 'complete' && document.querySelector('#header-connect').title !== 'Connect'", 10000, 'page (save a report)');
  await js("document.querySelector('#save-report').click()");
  await until("/^Saved fpvOS-logs-|No report was saved/.test(document.querySelector('#report-note').textContent)", 15000, 'Save a report: its note');
  const note = await js("document.querySelector('#report-note').textContent");
  if (!/^Saved fpvOS-logs-[a-z0-9-]+-\d{8}-\d{6}Z\.zip \([0-9.]+ KiB, 5 files\)\. Attach it to your report\.$/.test(note)) fail.push(`Save a report: it says "${note}"`);
  const asked = await js('window.__fake.reportRequests.length');
  if (!(asked >= 4)) fail.push(`Save a report: ${asked} report requests reached the unit`);
  if (!await js("/report saved: fpvOS-logs-.*companion\\.log, unit\\/kestrel-gnd\\.log, unit\\/diag\\.txt, unit\\/dmesg\\.txt, unit\\/settings\\.txt/.test(document.querySelector('#log').textContent)")) fail.push('Save a report: the log does not name what was saved');
  await js("document.querySelector('#log-panel').open = true");
  await shot('save-report');
  return fail;
}

// DVR: the receiver's card over its USB network listed; one clicked, copied
// with its progress, opened in the editor, trimmed to its middle second and
// exported with its HUD (WebCodecs, the receiver's HUD in WebAssembly), read
// back; the other exported without the HUD. Then a folder's recordings, and
// no receiver answering.
async function exportView() {
  console.log('--- Companion: Gallery, the list, a copy, the editor, export');
  const fail = [];
  const HEVC = 'fpvOS_20261214_143000.mp4', AVC = 'fpvOS_20261214_150000.mp4';
  const dvr = (code) => js(`import('/export/export-view.js').then(async (m) => ${code})`);
  const readBack = (out) => `(async () => { const o = ${out}; const d = await import('/export/mp4-demux.js');
    const rec = o.blob && await d.readRecording(o.blob); return { ok: o.ok, message: o.message, count: rec && rec.count, width: rec && rec.width, us: rec && rec.durationUs }; })()`;
  const rx = await receiverServer({ slowMs: 2500 });
  try {
    await visitConnected(`${base}?dvrHost=${encodeURIComponent(rx.host)}#home`);
    await until("document.readyState === 'complete'", 10000, 'page');
    if (await js("document.querySelector('#go-gallery .function-name').textContent") !== 'Gallery') fail.push('home: no Gallery card');
    await js("document.querySelector('#go-gallery').click()");
    await until("document.body.dataset.view === 'gallery' && location.hash === '#gallery' && document.title === 'Gallery · fpvOS Companion' && /1080p60 H.265/.test(document.querySelector('#export-list').textContent) && /720p60 H.264/.test(document.querySelector('#export-list').textContent)", 10000, 'receiver\'s recordings listed');
    const card = (n) => `document.querySelector('.dvr-card[data-name="${n}"]')`;
    const listed = await js(`({ source: document.querySelector('#export-source').textContent, cards: [...document.querySelectorAll('.dvr-card')].map((c) => c.dataset.name),
      space: document.querySelector('#dvr-space').hidden ? null : document.querySelector('#dvr-space').textContent,
      now: { badge: !!${card(rx.NOW)}.querySelector('.dvr-badge.rec'), trash: !!${card(rx.NOW)}.querySelector('.dvr-trash') },
      hud: !!${card(HEVC)}.querySelector('.dvr-badge:not(.rec)'), trash: !!${card(HEVC)}.querySelector('.dvr-trash') })`);
    if (listed.source !== 'On the receiver · USB network' || listed.cards.join() !== [rx.NOW, AVC, HEVC, rx.DEL1, rx.DEL2].join()) fail.push(`DVR: gallery ${JSON.stringify(listed)}`);
    if (!/^[\d.]+ GB free of 32\.00 GB$/.test(listed.space ?? '')) fail.push(`DVR: space "${listed.space}"`);
    if (!listed.now.badge || listed.now.trash || !listed.hud || !listed.trash) fail.push(`DVR: badges and trash ${JSON.stringify(listed)}`);
    // the thumbnails: 202 at first, asked again, then shown; a few at a time
    await until(`[${JSON.stringify(AVC)}, ${JSON.stringify(HEVC)}, ${JSON.stringify(rx.DEL1)}, ${JSON.stringify(rx.DEL2)}].every((n) => document.querySelector('.dvr-card[data-name="' + n + '"] .dvr-thumb img'))`, 15000, 'thumbnails');
    // two requests each, and one more: the first that failed asked again by fetch, to learn that this receiver's answers cannot be read
    if (rx.stats.thumbsAtOnce > 3 || rx.stats.thumbs !== 9) fail.push(`DVR thumbnails: ${JSON.stringify(rx.stats)}`);
    await shot('dvr-list');
    // the 1080p one clicked: copied (its progress seen), then the editor
    await js(`${card(rx.NOW)}.click()`);
    if (await js("document.querySelector('#dvr-list-panel').hidden")) fail.push('DVR: the recording being written opened');
    await js(`${card(HEVC)}.click()`);
    await until("!document.querySelector('#dvr-copy-panel').hidden && /elapsed/.test(document.querySelector('#dvr-copy-time').textContent)", 5000, 'copy shown');
    await shot('dvr-copy');
    await until("!document.querySelector('#dvr-edit-panel').hidden && document.querySelector('#export-name').textContent === " + JSON.stringify(HEVC), 30000, 'opened, editor');
    // opened before it is copied: its index read by ranges, played in software
    // from the receiver, the copy's progress under it, the export waiting for it
    const early = await js(`({ copying: !document.querySelector('#dvr-bg-copy').hidden, line: document.querySelector('#dvr-bg-copy').textContent,
      go: document.querySelector('#export-go').disabled, sub: document.querySelector('#export-go-sub').textContent,
      facts: document.querySelector('#export-facts').textContent })`);
    if (!early.copying || !/^Copying to this computer: \d+%/.test(early.line) || !early.go || !/^Once copied/.test(early.sub) || !/1920×1080/.test(early.facts)) {
      fail.push(`DVR: not opened early ${JSON.stringify(early)}`);
    }
    await until("import('/export/export-view.js').then((m) => m.previewState().mode === 'software' && m.previewState().drawn > 0 && m.previewState().copying !== null)", 8000, 'its first picture, from the receiver, before the copy');
    await shot('dvr-open-early');
    // copied: the browser's own player from the copy, or — where the browser
    // has no HEVC decoder — the software player the page falls back to for the
    // same copy (video.onerror); the export is offered either way
    await until(`document.querySelector('#dvr-bg-copy').hidden && import('/export/export-view.js').then((m) => {
      const s = m.previewState();
      return s.mode === 'video' || (s.mode === 'software' && s.drawn > 0);
    })`, 60000, 'copied, played from the copy');
    if (!rx.seen.some((l) => new RegExp(`^GET /dvr/${HEVC}.telemetry.jsonl bytes=0-`).test(l)) || !rx.seen.some((l) => new RegExp(`^GET /dvr/${HEVC} bytes=0-`).test(l))) {
      fail.push(`DVR: not copied by ranges (${rx.seen.join('; ')})`);
    }
    // the editor's controls: switches and segmented buttons, no checkboxes or drop-downs
    // (no Betaflight OSD switch: what the receiver's settings say is drawn)
    const kinds = await js(`({ hud: document.querySelector('#dvr-hud').getAttribute('role'), bf: !!document.querySelector('#export-bf'),
      boxes: document.querySelectorAll('#dvr-edit-panel input[type=checkbox], #dvr-edit-panel select').length })`);
    if (kinds.hud !== 'switch' || kinds.bf || kinds.boxes) fail.push(`DVR controls: ${JSON.stringify(kinds)}`);
    // the timeline's filmstrip: thumbnails drawn along it (not the empty track)
    await until(`(() => { const c = document.querySelector('#dvr-tl-strip'); if (!c.width) return false;
      const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let lit = 0;
      for (let i = 3; i < px.length; i += 4 * 97) lit += px[i] > 0; return lit > px.length / (4 * 97) * 0.9; })()`, 15000, 'filmstrip');
    // one timeline: the end handle dragged to the middle moves the trim's end, and the player shows that picture
    await until("import('/export/export-view.js').then((m) => m.previewState().mode !== null)", 8000, 'preview ready');
    await js(`(() => { const bar = document.querySelector('#dvr-timeline'), h = document.querySelector('#dvr-handle-end'), box = bar.getBoundingClientRect(), hb = h.getBoundingClientRect();
      const at = (x) => ({ clientX: x, clientY: hb.top + hb.height / 2, bubbles: true, pointerId: 7, button: 0 });
      h.dispatchEvent(new PointerEvent('pointerdown', at(hb.left + 4)));
      bar.dispatchEvent(new PointerEvent('pointermove', at(box.left + box.width / 2)));
      bar.dispatchEvent(new PointerEvent('pointerup', at(box.left + box.width / 2))); })()`);
    const dragged = await js(`({ end: Number(document.querySelector('#dvr-end').value), kept: document.querySelector('#dvr-kept').textContent })`);
    if (Math.abs(dragged.end - 1.5) > 0.1 || !/^Keeps 0:01\.5/.test(dragged.kept)) fail.push(`DVR timeline: end handle ${JSON.stringify(dragged)}`);
    await until("import('/export/export-view.js').then((m) => Math.abs(m.previewState().seconds - 1.48) < 0.05)", 5000, 'the end handle\'s picture shown');
    await dvr('m.editCurrent({ startUs: 1000000, endUs: 2000000 })');
    await until("/Keeps 0:01.0/.test(document.querySelector('#dvr-kept').textContent) && (document.querySelectorAll('#export-codec button:not([hidden])').length > 0 || /cannot/.test(document.querySelector('#export-preview-note').textContent))", 8000, 'trim shown');
    await new Promise((r) => setTimeout(r, 800));
    await shot('dvr-edit');
    const note = await js("document.querySelector('#export-preview-note').textContent");
    if (/cannot/.test(note)) {
      // A browser without H.265 decoding (Chromium without proprietary codecs): said so, nothing to export.
      console.log(`    (no H.265 here: ${note})`);
      if (!await js("document.querySelector('#export-go').disabled")) fail.push('Export: offered without a decoder');
    } else {
      if (await js("document.querySelector('#export-go').textContent") !== 'Export' || await js("document.querySelector('#export-go').title") !== 'Saves fpvOS_20261214_143000-hud-cut.mp4') fail.push('DVR: export button');
      await js("window.__revoked = []; URL.revokeObjectURL = ((was) => (u) => { window.__revoked.push(u); was.call(URL, u); })(URL.revokeObjectURL)");
      const r = await dvr(readBack('await m.exportSelected()'));
      if (!r.ok || r.count !== 60 || r.width !== 1920 || r.us !== 1000000) fail.push(`Export, trimmed: ${JSON.stringify(r)}`);
      const firstLink = await js("document.querySelector('a.export-save')?.href ?? ''");
      await shot('dvr-exported');
      // back to the list, the other one, without its HUD
      await js("document.querySelector('#dvr-back-list').click()");
      await until("!document.querySelector('#dvr-list-panel').hidden", 3000, 'back to the list');
      if (await dvr(`m.openByName(${JSON.stringify(AVC)})`) !== true) fail.push('DVR: the 720p one not opened');
      await dvr('m.editCurrent({ hud: false })');
      await until("document.querySelectorAll('#export-codec button:not([hidden])').length > 0 && !document.querySelector('#export-go').disabled", 8000, '720p ready');
      const r2 = await dvr(readBack('await m.exportSelected()'));
      if (!r2.ok || r2.count !== 120 || r2.width !== 1280 || !/-copy\.mp4/.test(r2.message)) fail.push(`Export, no HUD: ${JSON.stringify(r2)}`);
      // the export before is let go once there is a new one (each is a whole recording in memory)
      if (!firstLink || !(await js('window.__revoked')).includes(firstLink)) fail.push(`Export: the earlier export's link is still held (${firstLink})`);
      await js("document.querySelector('#dvr-back-list').click()");
    }
    // deleting one: its trash, the confirmation (Cancel keeps it), then gone
    await until("!document.querySelector('#dvr-list-panel').hidden", 3000, 'the list, to delete');
    await js(`${card(AVC)}.querySelector('.dvr-trash').click()`);
    await until("document.querySelector('#ask').open", 3000, 'delete confirmation');
    const asked = await js("document.querySelector('#ask-text').textContent");
    if (asked !== `Delete ${AVC} (0.2 MB) from the receiver? This can't be undone.`) fail.push(`DVR delete asks: "${asked}"`);
    await js("document.querySelector('#ask-cancel').click()");
    await new Promise((r) => setTimeout(r, 300));
    if (rx.stats.deleted.length || !await js(`!!${card(AVC)}`)) fail.push('DVR: deleted though cancelled');
    await js(`${card(AVC)}.querySelector('.dvr-trash').click()`);
    await until("document.querySelector('#ask').open", 3000, 'delete confirmation again');
    await js("document.querySelector('#ask-ok').click()");
    await until(`!${card(AVC)} && /^1 recording deleted\.$/.test(document.querySelector('#dvr-delete-note').textContent)`, 5000, 'one deleted');
    if (rx.stats.deleted.join() !== AVC) fail.push(`DVR delete: ${rx.stats.deleted}`);
    // select mode: two, one confirmation, one after the other; the second fails
    await js("document.querySelector('#dvr-select').click()");
    // Select all: every recording but the one being recorded; then Select none; neither asks or deletes anything
    const all = async () => js(`({ label: document.querySelector('#dvr-select-all').textContent, hidden: document.querySelector('#dvr-select-all').hidden,
      del: document.querySelector('#dvr-delete-selected').textContent, off: document.querySelector('#dvr-delete-selected').disabled,
      on: [...document.querySelectorAll('.dvr-card[data-selected="true"]')].map((c) => c.dataset.name).sort().join(), now: ${card(rx.NOW)}.dataset.selected })`);
    const a0 = await all();
    await js("document.querySelector('#dvr-select-all').click()");
    const a1 = await all();
    await shot('dvr-select-all');
    await js(`${card(rx.DEL1)}.click()`);     // one taken out: Select all again
    const a2 = await all();
    await js("document.querySelector('#dvr-select-all').click()");
    await js("document.querySelector('#dvr-select-all').click()");
    const a3 = await all();
    const three = [HEVC, rx.DEL1, rx.DEL2].sort().join();
    if (a0.label !== 'Select all' || a0.hidden || a0.on || !a0.off || a1.label !== 'Select none' || a1.on !== three || a1.now !== 'false'
      || !/^Delete 3 recordings \(/.test(a1.del) || a2.label !== 'Select all' || !/^Delete 2 /.test(a2.del) || a3.label !== 'Select all' || a3.on || !a3.off
      || await js("document.querySelector('#ask').open") || rx.stats.deleted.join() !== AVC) fail.push(`DVR select all: ${JSON.stringify([a0, a1, a2, a3])}`);
    for (const n of [rx.DEL1, rx.DEL2]) await js(`${card(n)}.click()`);
    const sel = await js(`({ label: document.querySelector('#dvr-delete-selected').textContent, boxes: document.querySelectorAll('.dvr-check').length,
      nowBox: !!${card(rx.NOW)}.querySelector('.dvr-check') })`);
    if (sel.label !== 'Delete 2 recordings (0.0 MB)' || sel.boxes !== 3 || sel.nowBox) fail.push(`DVR select: ${JSON.stringify(sel)}`);
    await js("document.querySelector('#dvr-delete-selected').click()");
    await until("document.querySelector('#ask').open && /^Delete 2 recordings \\(/.test(document.querySelector('#ask-text').textContent)", 3000, 'selection confirmation');
    await js("document.querySelector('#ask-ok').click()");
    await until(`/^1 deleted\. ${rx.DEL2.replace(/\./g, '\\.')} was not deleted: the receiver answered 500 \\(Read-only file system\\)\.$/.test(document.querySelector('#dvr-delete-note').textContent)`, 5000, 'selection deleted, one failing');
    if (await js(`!!${card(rx.DEL1)} || !${card(rx.DEL2)}`)) fail.push('DVR select: the cards after');
    if (rx.files.has(rx.DEL1) || !rx.files.has(rx.DEL2)) fail.push('DVR select: the card on the receiver');
    await shot('dvr-gallery');
    // a folder's recordings, picked on this computer: no copy, straight to the editor
    await dvr(`{
      const get = async (n) => new File([await (await fetch('/test/fixtures/export/' + n)).blob()], n);
      m.openFiles(await Promise.all(${JSON.stringify(EXPORT_FIXTURES)}.map(get)), 'Fixtures');
    }`);
    await until("document.querySelector('#export-source').textContent === 'Fixtures' && /720p60 H.264/.test(document.querySelector('#export-list').textContent)", 8000, 'folder listed');
    await js("document.querySelector('#export-list .dvr-card').click()");
    await until("!document.querySelector('#dvr-edit-panel').hidden", 5000, 'a folder\'s recording in the editor');
    // A recording whose key picture came damaged (a SteadyDigital's first
    // second; the HUD data borrowed from a sample): where the browser's
    // decoder refuses it (macOS, a Chromium without H.265), played and
    // exported in software (export/hevc.js, FFmpeg's decoder); where it plays
    // it, the software player forced, as on a decoder error.
    const SD = 'fpvOS_19691231_190330.mp4';
    await dvr(`{
      const get = async (u, n) => new File([await (await fetch(u)).blob()], n);
      m.openFiles([await get('/test/fixtures/export/sd-damaged.mp4', ${JSON.stringify(SD)}),
        await get('/test/fixtures/export/fpvOS_20261214_143000.mp4.telemetry.jsonl', ${JSON.stringify(`${SD}.telemetry.jsonl`)})], 'Damaged');
    }`);
    await until("document.querySelector('#export-source').textContent === 'Damaged' && document.querySelectorAll('.dvr-card').length === 1", 8000, 'damaged recording listed');
    await js("document.querySelector('#export-list .dvr-card').click()");
    await until("!document.querySelector('#dvr-edit-panel').hidden && document.querySelectorAll('#export-codec button:not([hidden])').length > 0", 8000, 'damaged recording in the editor');
    await new Promise((r) => setTimeout(r, 1500));
    const played = await dvr('m.previewState().mode');
    if (played !== 'software') await dvr('m.previewInSoftware()');
    await until("import('/export/export-view.js').then((m) => m.previewState().mode === 'software' && m.previewState().drawn >= 1)", 15000, 'played in software');
    const before = await dvr('m.previewState().drawn');
    await dvr('m.previewSeek(0.8)');
    await until(`import('/export/export-view.js').then((m) => m.previewState().drawn > ${before} && Math.abs(m.previewState().seconds - 0.8) < 0.02)`, 10000, 'a jump in software');
    if (!/^0:00\.8 \/ 0:01\.0/.test(await js("document.querySelector('#dvr-time').textContent"))) fail.push('DVR software: the time shown after a jump');
    await dvr('m.previewSeek(0)');
    await new Promise((r) => setTimeout(r, 800));
    const atStart = await dvr('m.previewState().drawn');
    await dvr('m.previewPlay()');
    await until(`import('/export/export-view.js').then((m) => m.previewState().paused && m.previewState().drawn > ${atStart + 10})`, 15000, 'played to its end in software');
    await shot('dvr-software');
    const sw = await dvr(readBack("await m.exportSelected('software')"));
    if (!sw.ok || sw.count !== 60 || sw.width !== 1920 || !/decoded in software/.test(sw.message)) fail.push(`DVR software export: ${JSON.stringify(sw)}`);
    console.log(`    (the <video> ${played === 'software' ? 'refused it' : 'played it: software forced'})`);
    if (await dvr('m.previewState().note')) fail.push('DVR software: a note shown about it');
  } finally { rx.close(); }
  // a receiver with no card in it: said, no space shown
  const empty = await receiverServer({ noCard: true });
  try {
    await visitConnected(`${base}?dvrHost=${encodeURIComponent(empty.host)}#gallery`);
    await until("/has no card in it/.test(document.querySelector('#export-receiver').textContent)", 10000, 'DVR: no card');
    if (!await js("document.querySelector('#dvr-space').hidden && document.querySelector('#dvr-select').hidden && /No card in the receiver/.test(document.querySelector('#export-list').textContent)")) {
      fail.push('DVR: no card, space or Select shown');
    }
  } finally { empty.close(); }
  // no receiver answering: said, with Refresh and the folder
  await visitConnected(`${base}?dvrHost=${NO_HOST}#dvr`);
  await until("document.body.dataset.view === 'gallery' && location.hash === '#gallery'", 8000, 'an old #dvr link opens the Gallery');
  await until("/No receiver answered at 127\\.0\\.0\\.1:9/.test(document.querySelector('#export-receiver').textContent) && !document.querySelector('#export-refresh').disabled", 25000, 'DVR: no receiver');
  return fail;
}

// A unified recording (one MP4: video, GPMF gyro, HUD overlay layers, JSON;
// test/unified-sample.mjs): the HUD and Gyro badges, the overlay drawn over
// the preview at a jump (its layers' pixels where the script puts them), the
// details (the JSON header, the gyro, Gyroflow-ready), the .gcsv and CSV,
// exported with the overlay drawn in and trimmed (the gyro and metadata
// kept, the overlay not), and whole without it (every track kept).
async function unifiedRecording() {
  console.log('--- Companion: Gallery, a unified recording (overlay, gyro, metadata tracks)');
  const fail = [];
  const NAME = 'fpvOS_20261214_170000.mp4';
  const dvr = (code) => js(`import('/export/export-view.js').then(async (m) => ${code})`);
  await visitConnected(`${base}?dvrHost=${NO_HOST}#gallery`);
  await until("document.readyState === 'complete' && document.body.dataset.view === 'gallery'", 10000, 'gallery');
  await dvr(`m.openFiles([new File([await (await fetch('/test/fixtures/export/${NAME}')).blob()], '${NAME}')], 'Unified')`);
  await until(`/1080p60 H.265/.test(document.querySelector('#export-list').textContent)`, 8000, 'unified recording listed');
  const badges = await js("[...document.querySelectorAll('.dvr-card .dvr-badge')].map((b) => b.textContent).join()");
  if (badges !== 'HUD,Gyro') fail.push(`unified: badges "${badges}"`);
  await js("document.querySelector('#export-list .dvr-card').click()");
  await until("!document.querySelector('#dvr-edit-panel').hidden && !document.querySelector('#dvr-details').hidden && /samples at/.test(document.querySelector('#dvr-gyro').textContent)", 8000, 'unified recording in the editor');
  const d = await dvr('m.details()');
  const facts = Object.fromEntries(d.facts);
  if (!/^Recorded as the goggles drew it/.test(d.hudSub) || await js("document.querySelector('#dvr-hud').getAttribute('aria-checked')") !== 'true') fail.push(`unified: HUD switch ${JSON.stringify(d)}`);
  if (facts.Build !== 'fpvOS 2026.12.beta1-7-gabc1234' || !facts.Started || !/^Ascent Lite · IMX415/.test(facts['Air unit'] || '') || facts.Receiver !== 'ascent-vrx') fail.push(`unified: facts ${JSON.stringify(d.facts)}`);
  if (!/^format: 1\nbf_osd: 1/.test(d.settings || '') || !d.readings) fail.push(`unified: settings/readings ${JSON.stringify(d)}`);
  if (!/^3,000 samples at 1000 Hz, with the accelerometer\. This MP4 is Gyroflow-ready/.test(d.gyro || '')) fail.push(`unified: gyro "${d.gyro}"`);
  // the overlay over the preview, at 1.2 s: layer 1's left half yellow, layer 3 moved, layer 2 tinted at half opacity
  await until("import('/export/export-view.js').then((m) => m.previewState().mode !== null)", 8000, 'unified preview ready');
  await dvr('m.previewSeek(1.2)');
  const px = `(() => { const c = document.querySelector('#export-overlay').getContext('2d');
    const at = (x, y) => [...c.getImageData(x, y, 1, 1).data];
    return { strip: at(10, 10), l1: at(150, 850), l1b: at(350, 850), l3: at(1032, 482), l3was: at(932, 532), clear: at(960, 700) }; })()`;
  // Canvas compositing can round a full-intensity channel down by one (254 where
  // 255 was drawn): poll with the same <=2 tolerance the pixel assertions below
  // already use, not exact equality.
  await until(`(() => { const p = ${px}; const near = (v, w) => Math.abs(v - w) <= 2; return near(p.l1[0], 255) && near(p.l1[1], 255) && near(p.l1[3], 255) && near(p.l3[1], 255) && near(p.l3was[3], 0); })()`, 8000, 'overlay drawn at 1.2 s');
  const p = await js(px);
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
  if (!near(p.strip, [255, 64, 64, 128]) || !near(p.l1b, [0, 0, 255, 128]) || !near(p.clear, [0, 0, 0, 0])) fail.push(`unified: overlay pixels ${JSON.stringify(p)}`);
  await new Promise((r) => setTimeout(r, 400));
  await shot('dvr-unified');
  // back to 1.7 s: layer 2 hidden
  await dvr('m.previewSeek(1.7)');
  await until(`(() => { const p = ${px}; const near = (v, w) => Math.abs(v - w) <= 2; return near(p.strip[3], 0) && near(p.l1[1], 255); })()`, 8000, 'overlay at 1.7 s (layer 2 hidden)');
  // the gyro as .gcsv, the readings as CSV
  const g = await dvr('m.gyroText()');
  const lines = g.trim().split('\n'), head = lines.indexOf('t,gx,gy,gz,ax,ay,az');
  if (lines[0] !== 'GYROFLOW IMU LOG' || !lines.includes('frame_readout_time,15.230') || lines.length - head - 1 !== 3000) fail.push(`unified: gcsv (${lines.slice(0, 16).join(' | ')})`);
  const csv = await dvr('m.readingsCsvText()');
  if (!csv.startsWith('t_s,flight.alt_m,link.rssi_dbm,text.clock\n0.100,1,-61,')) fail.push(`unified: CSV "${csv.slice(0, 80)}"`);
  // exported trimmed, the overlay drawn in: the gyro and metadata kept
  await dvr('m.editCurrent({ startUs: 1200000, endUs: 2400000 })');
  await until("document.querySelectorAll('#export-codec button:not([hidden])').length > 0 && !document.querySelector('#export-go').disabled", 8000, 'unified export ready');
  if (await js("document.querySelector('#export-go').title") !== 'Saves fpvOS_20261214_170000-hud-cut.mp4') fail.push('unified: export name');
  const readTracks = (out) => `(async () => { const o = ${out}; const d = await import('/export/mp4-demux.js');
    const rec = o.blob && await d.readRecording(o.blob);
    return { ok: o.ok, message: o.message, count: rec && rec.count, us: rec && rec.durationUs,
      tracks: rec && Object.entries(rec.tracks).filter(([, t]) => t).map(([k, t]) => k + ':' + t.samples.length).join(),
      note: document.querySelector('#export-result .export-tracks')?.textContent || '' }; })()`;
  const cut = await dvr(readTracks('await m.exportSelected()'));
  if (!cut.ok || cut.count !== 72 || cut.us !== 1200000 || cut.tracks !== 'gpmf:2,meta:13' || cut.note !== 'Kept in it: gyro, metadata (Gyroflow-ready). HUD overlay not kept: drawn into the pictures.') fail.push(`unified: cut export ${JSON.stringify(cut)}`);
  await shot('dvr-unified-exported');
  // whole, without the HUD: every track kept as it was
  await dvr('m.editCurrent({ hud: false, startUs: 0, endUs: 3000000 })');
  await until("!document.querySelector('#export-go').disabled", 8000, 'unified whole ready');
  const whole = await dvr(readTracks('await m.exportSelected()'));
  if (!whole.ok || whole.count !== 180 || whole.tracks !== 'gpmf:3,meta:30,overlay:6' || !/-copy\.mp4/.test(whole.message)) fail.push(`unified: whole export ${JSON.stringify(whole)}`);
  return fail;
}

// The way back to stock, the Flasher card's last row: the Lite's bank switch on fpvOS from
// 2026.11.beta1 (refused when an fpvOS update wrote over the stock bank, with
// Caddx's update as the way instead), the reflash note on older fpvOS, the
// restoration note on the standard VRX, nothing on stock.
async function stockReturn() {
  console.log('--- Back to stock: the Lite bank switch, its refusal, older fpvOS, the VRX');
  const fail = [];
  const card = () => js(`({ shown: document.body.dataset.view === 'flasher' && !document.querySelector('#stock-return').hidden && !document.querySelector('#stock-return').closest('[hidden]'),
    note: document.querySelector('#stock-return-note').textContent, button: !document.querySelector('#stock-switch').hidden,
    modes: !document.querySelector('#device-mode').hidden })`);
  await connectedPage('?airFpvos=2026.10.beta4-113-g304b4c7');
  let c = await card();
  if (!c.shown || c.button || !/^Not available: flash a stock image instead$/.test(c.note)) fail.push(`older fpvOS stock card: ${JSON.stringify(c)}`);
  const q = '?airFpvos=2026.11.beta1%2Bg304b4c79';
  await connectedPage(q);
  c = await card();
  if (!c.shown || !c.button || !c.modes || !/^Kept on the other bank/.test(c.note)) fail.push(`Lite stock card: ${JSON.stringify(c)}`);
  await shot('stock-return-lite');
  const press = async () => {
    await js("document.querySelector('#stock-switch').click()");
    await until("document.querySelector('#ask').open", 3000, 'stock confirm');
    if (!await js("document.querySelector('#ask-title').textContent === 'Switch to stock firmware?'")) fail.push('stock confirm title');
    await js("document.querySelector('#ask-ok').click()");
  };
  await press();
  await until("!document.querySelector('#start').hidden && document.querySelector('#start-note').textContent.includes('restarting into its stock firmware')", 5000, 'stock switch');
  if (String(await js('window.__fake.rebootPayloads')) !== 'stock') fail.push(`stock requests: ${await js('window.__fake.rebootPayloads')}`);
  await shot('stock-return-switched');
  // an fpvOS update wrote over the stock bank: refused, said in a dialog that
  // offers Caddx's update; closed, the note says it in red and the switch goes
  const refused = async () => {
    await connectedPage(`${q}&airOtherBank=fpvos`);
    await press();
    await until("document.querySelector('#ask').open && document.querySelector('#ask-title').textContent === 'No stock firmware on the other bank'", 5000, 'stock refusal dialog');
    if (!await js("/the other bank holds fpvOS/.test(document.querySelector('#ask-text').textContent) && /Caddx's Ascent air unit update/.test(document.querySelector('#ask-text').textContent) && document.querySelector('#ask-ok').textContent === 'Flash stock firmware'")) fail.push(`stock refusal dialog: ${await js("document.querySelector('#ask-text').textContent")}`);
  };
  await refused();
  await shot('stock-return-refused-dialog');
  await js("document.querySelector('#ask').close('cancel')");
  await until("!document.querySelector('#ask').open", 3000, 'refusal dialog closed');
  if (!await js("(() => { const n = document.querySelector('#stock-return-note'); const red = getComputedStyle(n).color; n.removeAttribute('data-error'); const plain = getComputedStyle(n).color; n.setAttribute('data-error', ''); return red !== plain; })()")) fail.push('stock refusal note not shown as an error');
  if (!await js("document.querySelector('#stock-return-note').hasAttribute('data-error') && /No stock firmware on the other bank/.test(document.querySelector('#stock-return-note').textContent) && /Caddx's Ascent air unit update/.test(document.querySelector('#stock-return-note').textContent) && document.querySelector('#stock-switch').hidden && document.body.dataset.view === 'flasher'")) fail.push(`stock refusal note: ${await js("document.querySelector('#stock-return-note').textContent")}`);
  await shot('stock-return-refused');
  // Flash stock firmware: the Flasher, with the file chooser asked for
  await refused();
  await js("document.querySelector('#file').click = () => { window.__fileAsked = true; }");
  await js("document.querySelector('#ask-ok').click()");
  await until("document.body.dataset.view === 'flasher' && window.__fileAsked === true", 5000, 'Flash stock firmware: the Flasher and its file chooser');
  // the standard VRX on fpvOS: no switch, how to restore
  await connectedPage('?device=fpvos');
  c = await card();
  if (!c.shown || c.button || !c.modes || !/^Not available: flash a stock image instead$/.test(c.note)) fail.push(`VRX stock card: ${JSON.stringify(c)}`);
  await shot('stock-return-vrx');
  // stock: nothing
  await connectedPage();
  if (!await js("document.querySelector('#stock-return').hidden")) fail.push('stock card shown on stock firmware');
  return fail;
}

async function looks() {
  console.log('--- looks: dark, phone width, an unsupported L_Gnd image');
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await connectedPage();
  const bad = path.join(out, 'Ascent_L_Gnd_17_5_8.img');
  fs.writeFileSync(bad, airImage([17, 5, 8], 1));
  await chooseFile(bad);
  await until("document.querySelectorAll('#checks li[data-level=error]').length > 0", 5000, 'error shown');
  const disabled = await js("document.querySelector('#flash').disabled");
  const overflow = await js('document.documentElement.scrollWidth > window.innerWidth');
  await shot('looks-dark-phone-bad-image');
  const fail = [];
  if (!disabled) fail.push('flash enabled for an unsupported ground image');
  if (overflow) fail.push('horizontal scroll at 390 px');
  return fail;
}

async function rejectedProfile(name, query, file) {
  console.log(`--- ${name}`);
  await connectedPage(query);
  await chooseFile(file);
  await until("document.querySelectorAll('#checks li[data-level=error]').length > 0", 10000, 'profile mismatch');
  await shot(name);
  const disabled = await js("document.querySelector('#flash').disabled");
  const commands = await js('window.__fake.log');
  return disabled && commands.every((c) => /FIND_DEVICE/.test(c)) ? [] : [`${name}: mismatch allowed a flash`];
}

// Back to stock on a VRX running fpvOS, from Caddx's VRX image: offered when
// the image's stock system is the one the VRX keeps; the right version named
// when not; a newer fpvOS asked for when the VRX cannot tell.
async function caddxRestore(vrx) {
  console.log('--- a VRX on fpvOS back to stock from Caddx\'s image');
  const fail = [];
  const { parseVrx } = await import('../devices/ascent-vrx.js');
  const { vrxStockRestore } = await import('../stages/vrx-stock-restore.js');
  const bytes = new Uint8Array(fs.readFileSync(vrx));
  const own = (await vrxStockRestore(bytes, await parseVrx(bytes))).fingerprint;
  const text = () => js("document.querySelector('#device').textContent");
  await connectedPage(`?device=fpvos&stockRoot=${own}`);
  await chooseFile(vrx);
  await until("document.querySelector('#device').textContent.includes('Back to stock') && !document.querySelector('#flash').disabled", 15000, 'restore offered');
  await shot('caddx-restore-ready');
  const other = own === '65ecb4824e8cf0b497f504a39117d00ea18a5108285f032c65dc2e078f1f18b9'
    ? '5badd2d1b56064ee2bc2bfdbdae7450fa8c8fefb21daa17a82864ac02044f553' : '65ecb4824e8cf0b497f504a39117d00ea18a5108285f032c65dc2e078f1f18b9';
  await connectedPage(`?device=fpvos&stockRoot=${other}`);
  await chooseFile(vrx);
  await until("/This VRX keeps stock [0-9.]+ \\(built [0-9-]+\\), not/.test(document.querySelector('#device').textContent)", 15000, 'wrong version named');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('restore offered for another stock version');
  await shot('caddx-restore-wrong-version');
  // Caddx published 17.5.8 twice: the other build is named by its date
  const builds = ['65ecb4824e8cf0b497f504a39117d00ea18a5108285f032c65dc2e078f1f18b9', 'f5348a8537d1ca4b24807bbe88bd4d9eb8220dbd0bd52dd17fa5368c3f0136cc'];
  if (builds.includes(own)) {
    await connectedPage(`?device=fpvos&stockRoot=${builds.find((b) => b !== own)}`);
    await chooseFile(vrx);
    await until("/another build of stock 17\\.5\\.8 than this file.*built 2026-0[45]-/.test(document.querySelector('#device').textContent)", 15000, 'other 17.5.8 build named');
    await shot('caddx-restore-other-build');
  }
  await connectedPage('?device=fpvos');
  await chooseFile(vrx);
  await until("document.querySelector('#device').textContent.includes('install the latest fpvOS first')", 15000, 'older fpvOS');
  if (!/install the latest fpvOS first/.test(await text())) fail.push('older fpvOS');
  return fail;
}

async function offlineArchive(bundle) {
  console.log('--- mixed archive with no device connected');
  await connectedPage();
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-status').dataset.kind === 'idle'", 5000);
  await chooseFile(bundle);
  await until("document.querySelector('#checks').textContent.includes('different hardware')", 10000, 'ambiguous bundle rejected');
  if (!await js("document.querySelector('#flash').disabled")) return ['flash enabled while disconnected'];
  await shot('offline-archive');
  return [];
}

async function failedTransfer(install = false) {
  console.log(install ? '--- negative install status with empty detail fails immediately' : '--- failed chunk releases the device');
  await connectedPage(`?${install ? 'installFailure' : 'rejectData'}=1`);
  await chooseFile(img);
  await until("!document.querySelector('#flash').disabled", 10000);
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000);
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 10000);
  const ok = await js(`document.querySelector('#result').dataset.ok === 'false'
    && document.querySelector('#result').textContent.includes(${JSON.stringify(install ? 'update failure (status -6)' : 'rejected or miscounted chunk')})
    && document.querySelector('#unit-status').dataset.kind === 'idle'
    && document.querySelector('#flash').disabled
    && ${install ? "window.__fake.log.filter(c => /UPGRADE_STATUS/.test(c)).length === 1" : "!window.__fake.log.some(c => /FILE_END/.test(c))"}`);
  await shot(install ? 'failed-install-disconnected' : 'failed-chunk-disconnected');
  return ok ? [] : ['failed transfer/install did not stop/release the updater session'];
}

// A page left open across a deploy: its release folder, and the RAM updater's
// files in it, are gone. It stops at the download, before the unit is sent
// anything, says to reload, and gives no power-cycle advice.
async function staleBootstrap() {
  console.log('--- RAM updater files gone (page updated while open): nothing sent');
  await connectedPage('?device=vrx&fw=18_21_10');
  await chooseFile(fwu);
  await until("!document.querySelector('#flash').disabled", 30000, 'flash enabled');
  await js(`(() => { const f = window.fetch;
    window.fetch = async (...a) => String(a[0] && a[0].url ? a[0].url : a[0]).includes('ar9311-updater/') ? new Response('', { status: 404 }) : f(...a); })()`);
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 10000, 'result');
  const r = await js(`({ ok: document.querySelector('#result').dataset.ok, result: document.querySelector('#result').textContent,
    log: document.querySelector('#log').textContent, starts: window.__fake.starts.length, reboots: window.__fake.rebootPayloads.length })`);
  await shot('stale-bootstrap');
  const fail = [];
  if (r.ok !== 'false' || !/updated since you opened it/.test(r.result)) fail.push(`stale bootstrap: result ${r.result}`);
  if (r.starts || r.reboots) fail.push(`stale bootstrap: the unit was sent ${r.starts} file(s), ${r.reboots} reboot(s)`);
  if (!/flash failed at download/.test(r.log)) fail.push('stale bootstrap: not stopped at the download');
  if (/may still be in update mode/.test(r.log)) fail.push('stale bootstrap: power-cycle advice for a unit sent nothing');
  return fail;
}

async function failedUnlock(file) {
  console.log('--- unlock verification blocks firmware upload');
  await connectedPage('?device=vrx&fw=18_21_10&unlockFails=1');
  await chooseFile(file);
  await until("!document.querySelector('#flash').disabled", 10000);
  await js("document.querySelector('#unlock-before-flash').checked = true; document.querySelector('#unlock-before-flash').dispatchEvent(new Event('change')); document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000);
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 10000);
  const ok = await js("document.querySelector('#result').dataset.ok === 'false' && window.__fake.starts.length === 2 && !window.__fake.log.some(c => /FILE_END/.test(c))");
  return ok ? [] : ['failed unlock proof allowed firmware upload'];
}

async function unlockSelection(file, invalidFile) {
  console.log('--- automatic unlock selection, manual override and context reset');
  const failures = [];
  const selected = () => js("document.querySelector('#unlock-before-flash').checked");
  const loaded = (name = path.basename(file)) => until(`document.querySelector('#file-name').textContent === ${JSON.stringify(name)}
    && !document.querySelector('#file-meta').hidden && [...document.querySelectorAll('#file-meta dt')].some(e => e.textContent === 'MD5')
    && !document.querySelector('#file-status').textContent`, 10000, 'valid image loaded');
  const anotherFile = path.join(out, 'reselected-vrx.img');
  fs.copyFileSync(file, anotherFile);
  await connectedPage('?device=vrx&fw=18_21_10');
  if (await selected()) failures.push('unlock selected without an image');
  await chooseFile(file); await loaded();
  if (!await selected()) failures.push('older image did not select unlock');
  await js("document.querySelector('#unlock-before-flash').click(); document.querySelector('#verbose').click()");
  if (await selected()) failures.push('manual disable was overwritten');
  await chooseFile(anotherFile); await loaded(path.basename(anotherFile));
  if (!await selected()) failures.push('new file selection did not restore automatic unlock');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-status').dataset.kind === 'idle'", 5000);
  if (await selected()) failures.push('unlock remained selected while disconnected');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-status').dataset.kind === 'ok'", 10000); await loaded(path.basename(anotherFile));
  if (!await selected()) failures.push('reconnection did not re-evaluate the existing image');
  for (const fw of ['17_5_8', '16_5_7', '19_0_0']) {
    await connectedPage(`?device=vrx&fw=${fw}`);
    await chooseFile(file); await loaded();
    if (await selected() !== (fw === '19_0_0')) failures.push(`wrong automatic selection for current ${fw}`);
    if (fw === '17_5_8') {
      await js("document.querySelector('#unlock-before-flash').click(); document.querySelector('#verbose').click()");
      if (!await selected()) failures.push('manual enable was overwritten');
    }
  }
  await chooseFile(invalidFile);
  await until("document.querySelector('#checks').textContent.includes('RSA signature')", 10000);
  if (await selected()) failures.push('invalid image auto-selected unlock');
  if (!await js("window.__fake.log.every(c => /FIND_DEVICE/.test(c))")) failures.push('selection tests wrote to the device');
  return failures;
}

// a zip shaped like the vendor's download, and an .img.xz
const zip = path.join(out, 'Firmware_V18.21.10.zip');
execFileSync('python3', ['-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('Firmware_V18.21.10/Readme.txt', 'read me')
    z.writestr('Firmware_V18.21.10/Ascent_G_Gnd_18_21_10.img', b'ground' * 1000)
    z.write(sys.argv[2], 'Firmware_V18.21.10/' + sys.argv[3])
`, zip, img, path.basename(img)]);
const xzFile = path.join(out, `${path.basename(img)}.xz`);
fs.writeFileSync(xzFile, execFileSync('xz', ['-c', '-6', img], { maxBuffer: 1 << 30 }));
const syntheticVrx = path.join(out, 'Ascent_G_Gnd_17_5_8.img');
fs.writeFileSync(syntheticVrx, vrxImage());
const syntheticBundle = path.join(out, 'synthetic-mixed.zip');
fs.writeFileSync(syntheticBundle, storedZip([[path.basename(img), fs.readFileSync(img)], [path.basename(syntheticVrx), fs.readFileSync(syntheticVrx)]]));
const fwu = path.join(out, 'fpvos.fwu');
const fwuHeader = Buffer.alloc(512), fwuParts = ['kernel','dtb','root'].map((s) => Buffer.from(s));
fwuHeader.write('FPVOSUP1'); [1,485,525,3].forEach((n,i) => fwuHeader.writeUInt32LE(n,8+i*4)); fwuHeader.write('browser-test',24);
fwuParts.forEach((p,i) => { const at=96+104*i; fwuHeader.write(['kernel.img','ascent-gnd485.dtb','rootfs.cpio.uboot'][i],at);
  fwuHeader.writeUInt32LE(p.length,at+32); fwuHeader.write(createHash('sha256').update(p).digest('hex'),at+36); });
fwuHeader.writeUInt32LE(crc32(fwuHeader),508); fs.writeFileSync(fwu,Buffer.concat([fwuHeader,...fwuParts]));

// an update of the VRX Pro's SD card, made by fpvOS's packer from made-up data
const vrxProFwu = path.join(root, 'test/fixtures/vrx-pro/fpvos-ascent-vrxpro-2026.12.test1.fwu');

const p1Fwu = path.join(out, 'fpvos-p1-air.fwu');
const p1Header = Buffer.from(fwuHeader);
p1Header.writeUInt32LE(1345409867, 12);
['kernel.img', 'betafpv-p1-air.dtb', 'rootfs.squashfs'].forEach((name, i) => {
  const at = 96 + 104 * i; p1Header.fill(0, at, at + 32); p1Header.write(name, at);
});
p1Header.fill(0, 508); p1Header.writeUInt32LE(crc32(p1Header), 508);
fs.writeFileSync(p1Fwu, Buffer.concat([p1Header, ...fwuParts]));

// a P1 ground bundle whose device tree is the VR04 HD goggles'
const gogglesFwu = path.join(out, 'fpvos-vr04-hd.fwu');
{
  const parts = [Buffer.from('kernel'), Buffer.from('tree betafpv,p1-goggle\0 end'), Buffer.from('root')];
  const h = Buffer.from(fwuHeader);
  h.writeUInt32LE(1345406788, 12);
  h.writeUInt32LE(512 + parts.reduce((n, p) => n + p.length, 0), 16);
  ['kernel.img', 'p1-gnd.dtb', 'rootfs.squashfs'].forEach((name, i) => {
    const at = 96 + 104 * i; h.fill(0, at, at + 104); h.write(name, at);
    h.writeUInt32LE(parts[i].length, at + 32); h.write(createHash('sha256').update(parts[i]).digest('hex'), at + 36);
  });
  h.fill(0, 508); h.writeUInt32LE(crc32(h), 508);
  fs.writeFileSync(gogglesFwu, Buffer.concat([h, ...parts]));
}

// two published releases for the firmware choice: the synthetic air image
const catalog = path.join(out, 'catalog.json');
// the synthetic air image with the Nexus X5's radio setup in it
const nexusImg = path.join(fs.mkdtempSync(path.join(out, 'nexus-')), 'Ascent_H_Sky_18_21_10.img');
fs.writeFileSync(nexusImg, nexusImage());
const published = (release) => ({ release, images: [{ devices: ['ascent-air'], file: `${release}/air.img`,
  name: 'Ascent_H_Sky_18_21_10.img', size: fs.statSync(img).size, md5: createHash('md5').update(fs.readFileSync(img)).digest('hex') }] });
// and one for the P1 ground units, an image per unit (never downloaded here)
const units = { release: 'test-units', images: [['goggles', 'VR04 HD FPV Goggles'], ['goggles-pro', 'VR04 HD Pro FPV Goggles'], ['vrx', 'P1 HD VRX (Standard or Nano)']]
  .map(([unit, unitName]) => ({ devices: ['fpvos-p1-gnd'], unit, unitName, file: `test-units/fpvos-p1-gnd/${unit}/fpvos.fwu`, name: 'fpvos.fwu', size: 1, md5: '0'.repeat(32) })) };
// the newest release also lists the VRX Pro's SD card, which the page links
// (resolved against the catalog) in place of the one index.html names
const withCard = { ...published('test-new'), cards: [{ device: 'fpvos-vrx-pro', file: 'test-new/fpvos-vrx-pro/fpvos-vrxpro-test-new.img.xz', name: 'fpvos-vrxpro-test-new.img.xz', size: 1048576, sha256: 'a'.repeat(64) }] };
fs.writeFileSync(catalog, JSON.stringify({ releases: [units, withCard, published('test-old')] }));
// test builds in test-firmware/, as python3 -m http.server lists them: a build
// folder with an air image and a note, a goggle image and an unversioned air image
const listing = (name, links) => {
  fs.writeFileSync(path.join(out, name), `<html><body><ul>${links.map((l) => `<li><a href="${l}">${l}</a></li>`).join('')}</ul></body></html>`);
  return path.join(out, name);
};
const build = '2026-11-06-fpvOS-abc1234', buildImg = 'fpvOS-abc1234-Ascent_H_Sky_18_21_10.img';
const testRoot = [`${build}/`, 'fpvOS-vrxpro-abc1234.img.xz', 'fpvOS-old-Ascent_H_Sky.img', '?C=N;O=D'];
const EXPORT_FIXTURES = ['fpvOS_20261214_143000.mp4', 'fpvOS_20261214_150000.mp4'].flatMap((f) => [f, `${f}.telemetry.jsonl`]);
const served = { 'firmware/catalog.json': catalog,
  ...Object.fromEntries(EXPORT_FIXTURES.map((f) => [`test/fixtures/export/${f}`, path.join(root, 'test/fixtures/export', f)])),
  'test/fixtures/export/sd-damaged.mp4': path.join(root, 'test/fixtures/export/sd-damaged.mp4'),
  'test/fixtures/export/fpvOS_20261214_170000.mp4': path.join(root, 'test/fixtures/export/fpvOS_20261214_170000.mp4'),
  'firmware/test-new/air.img': img, 'firmware/test-old/air.img': img, 'firmware/test-nexus/air.img': nexusImg,
  'test-firmware/': listing('test-root.html', testRoot), 'test-firmware/fpvOS-new-Ascent_H_Sky.img': img,
  [`test-firmware/${build}/`]: listing('test-build.html', [buildImg, 'notes.txt', '../']),
  [`test-firmware/${build}/${buildImg}`]: img, 'test-firmware/fpvOS-old-Ascent_H_Sky.img': img };
const harness = await openBrowser({ root, out, extra: served });
const { cdp, evaluate: js, until, screenshot: shot, chooseFile, problems } = harness;
const base = `${harness.origin}/`;
let failures = [];
try {
  for (const name of PUBLIC_ASSETS) {
    const response = await fetch(`${base}${name}`);
    if (!response.ok) throw new Error(`Missing public asset: ${name}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (name.startsWith('assets/p1-updater/browser-v1/')
      && !data.equals(fs.readFileSync(path.join(root, name)))) throw new Error('P1 recovery asset differs from the repository.');
  }
  for (const name of ['test/fake-serial.js', 'test/browser-harness.mjs', 'transports/node-serial.mjs', '.git/config']) {
    if ((await fetch(`${base}${name}`)).status !== 404) throw new Error(`Private asset served: ${name}`);
  }
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    // the Flasher's view of the Companion, unless the address names another
    source: `if (!location.hash) history.replaceState(null, '', location.pathname + location.search + '#flasher');\n`
      + `window.__ArGoggle = ${ArGoggle}; window.__arText = ${JSON.stringify(fs.readFileSync(path.join(root, 'test/fixtures/ar-page.txt'), 'utf8'))};\n`
      + `window.__wifiText = ${JSON.stringify(fs.readFileSync(path.join(root, 'test/fixtures/wifi-page.txt'), 'utf8'))};\n`
      + `window.__fake = { regrant: !location.search.includes('regrant=0') };\n${fake}`,
  });
  // The stock-preparation gate (prepare-support.js) is OS-gated, and this check
  // may run on any host. Pin a Linux UA so the stock-detection scenarios test the
  // supported path deterministically; the gate itself is covered separately.
  const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
  await cdp('Emulation.setUserAgentOverride', { userAgent: LINUX_UA });
  // ONLY=exportView,unifiedRecording runs those scenarios alone
  const vrxBootstrap = async () => [
    ...await scenario('stock-to-fpvos', '?device=vrx&fw=18_21_10', { reselect: true, file:fwu, source:fwu, profile:'ascent-vrx', bootstrap:true }),
    ...await scenario('stock-to-fpvos-18-21-17', '?device=vrx&fw=18_21_17', { reselect: true, file:fwu, source:fwu, profile:'ascent-vrx', bootstrap:true }),
  ];
  const ONLY = { vrxBootstrap, caddxRestore: () => caddxRestore(path.resolve(process.env.VRX_IMG)), stockVersions, nexusX5, preparationBlockedOffLinux: () => preparationBlockedOffLinux(LINUX_UA), catalogInstall, catalogInstallStillStock, gtPro, gtProBack, gtProStock, gtProKept, overFpvos, exportView, unifiedRecording, configuration, arSettings, wifiSettings, unitChoice, flowFileNotCarriedOver, oneQuestion, stockCardKept, galleryUnits, saveLogs, staleBootstrap, portHeld, connectByHand, downloadRetries, stockDownloadFirst, vrxProUpdate, vrxProTools };
  if (process.env.ONLY) {
    for (const n of process.env.ONLY.split(',')) {
      if (!ONLY[n]) throw new Error(`ONLY: no scenario ${n} (${Object.keys(ONLY).join(', ')})`);
      failures.push(...await ONLY[n]());
    }
  } else {
  await p1PreparationControls();
  failures.push(...await p1StockDetection());
  failures.push(...await flowFileNotCarriedOver());
  failures.push(...await steadyDigitalStockDetection());
  failures.push(...await preparationBlockedOffLinux(LINUX_UA));
  failures.push(...await p1AioStock(LINUX_UA));
  failures.push(...await scenario('kept', '?fw=17_5_3', { reselect: false }));
  failures.push(...await scenario('zip', '', { reselect: false, file: zip }));
  failures.push(...await scenario('xz', '', { reselect: false, file: xzFile }));
  failures.push(...await stockVersions());
  failures.push(...await scenario('lost', '?regrant=0', { reselect: true }));
  failures.push(...await nexusX5());
  failures.push(...await pickedPortBusy());
  failures.push(...await portHeld());
  failures.push(...await connectByHand());
  failures.push(...await leftInUpdateMode('lite left in update mode', '?airMode=clean', 'Caddx Ascent Lite, Lite+ or Nexus X5'));
  failures.push(...await leftInUpdateMode('vrx left in update mode', '?device=vrx&airMode=clean', 'Caddx Ascent VRX'));
  failures.push(...await leftInUpdateMode('gt pro left in update mode', '?device=gtpro&airMode=clean', 'Caddx Ascent GT'));
  failures.push(...await gtPro());
  failures.push(...await gtProBack());
  failures.push(...await gtProStock());
  failures.push(...await gtProKept());
  failures.push(...await gtProBridge());
  failures.push(...await overFpvos());
  failures.push(...await wrongUnitRecovery());
  failures.push(...await vrxBootstrap());
  failures.push(...await staleBootstrap());
  failures.push(...await scenario('fpvos-update', '?device=fpvos', { reselect:false, file:fwu, source:fwu, profile:'fpvos-ar9311' }));
  failures.push(...await scenario('p1-update', '?device=p1&startupDelay=8000', { reselect:false, file:p1Fwu, source:p1Fwu, profile:'fpvos-p1-air' }));
  failures.push(...await scenario('p1-lost-reboot-answer', '?device=p1&lostReboot', { reselect:false, file:p1Fwu, source:p1Fwu, profile:'fpvos-p1-air' }));
  failures.push(...await scenario('p1-reselect', '?device=p1&regrant=0', { reselect:true, file:p1Fwu, source:p1Fwu, profile:'fpvos-p1-air' }));
  failures.push(...await rejectedProfile('p1-rejects-vrx', '?device=p1', fwu));
  failures.push(...await rejectedProfile('fpvos-vrx-rejects-p1', '?device=fpvos', p1Fwu));
  failures.push(...await rejectedProfile('vrx-rejects-air', '?device=vrx', img));
  failures.push(...await rejectedProfile('pro-rejects-air', '?device=pro', img));
  failures.push(...await rejectedProfile('vrx-rejects-untrusted-signature', '?device=vrx', syntheticVrx));
  failures.push(...await offlineArchive(syntheticBundle));
  failures.push(...await failedTransfer());
  failures.push(...await failedTransfer(true));
  if (process.env.VRX_IMG) {
    const vrx = path.resolve(process.env.VRX_IMG);
    const bundle = path.join(out, 'mixed-hardware.zip');
    fs.writeFileSync(bundle, storedZip([[path.basename(img), fs.readFileSync(img)], [path.basename(vrx), fs.readFileSync(vrx)]]));
    failures.push(...await scenario('vrx-mixed-zip', '?device=vrx', { reselect: false, file: bundle, source: vrx, profile: 'ascent-vrx' }));
    failures.push(...await scenario('vrx-lost', '?device=vrx&regrant=0', { reselect: true, file: vrx, source: vrx, profile: 'ascent-vrx' }));
    failures.push(...await unlockSelection(vrx, syntheticVrx));
    failures.push(...await scenario('vrx-unlock-downgrade', '?device=vrx&fw=18_21_10&enforceRollback=1', { reselect: false, file: vrx, source: vrx, profile: 'ascent-vrx', unlock: true }));
    failures.push(...await failedUnlock(vrx));
    failures.push(...await rejectedProfile('air-rejects-vrx', '', vrx));
    failures.push(...await caddxRestore(vrx));
  }
  failures.push(...await catalogInstall());
  failures.push(...await vrxProCard());
  failures.push(...await unitChoice());
  failures.push(...await oneQuestion());
  failures.push(...await stockCardKept());
  failures.push(...await unpluggedDuringDownload());
  failures.push(...await downloadRetries());
  failures.push(...await stockDownloadFirst());
  failures.push(...await catalogInstallStillStock());
  failures.push(...await testBuilds());
  failures.push(...await deviceModes());
  failures.push(...await stockReturn());
  failures.push(...await syncTime());
  failures.push(...await vrxProTools());
  failures.push(...await vrxProUpdate());
  failures.push(...await configuration());
  failures.push(...await arSettings());
  failures.push(...await wifiSettings());
  failures.push(...await exportView());
  failures.push(...await galleryUnits());
  failures.push(...await saveLogs());
  failures.push(...await unifiedRecording());
  failures.push(...await p1OnFpvos());
  failures.push(...await looks());
  }
} catch (e) {
  failures.push(e.message);
}
failures.push(...problems);
console.log(`screenshots: ${out}`);
console.log(failures.length ? `FAIL\n  ${failures.join('\n  ')}` : 'PASS');
// in GitHub Actions, each failure as an annotation on the run
if (process.env.GITHUB_ACTIONS) for (const f of failures) console.log(`::error title=browser-check::${String(f).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
await harness.close();
process.exit(failures.length ? 1 : 0);
