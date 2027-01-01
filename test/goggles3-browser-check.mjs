// The DJI Goggles 3 over WebUSB in a real browser, the goggles made up (goggles3-usb.mjs):
// their button, the HUD layout set and saved, what the page does not offer on them, and what it says when it cannot reach them.
// CHROME=<browser> node test/goggles3-browser-check.mjs [folder for pictures]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './browser-harness.mjs';
import { Goggles3Usb } from './goggles3-usb.mjs';
import { SIDES, SPOTS, DEFAULTS, spotKey } from '../hud-config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'goggles3-check-'));
fs.mkdirSync(out, { recursive: true });
const CONFIG = ['format: 1', ...SIDES.flatMap((side) => SPOTS.map((s) => `${spotKey(side, s.id)}: ${DEFAULTS[side][s.id]}`)),
  'hud_height: 0', 'hud_inset: 0', 'range.hud_height: -20,20,2', 'range.hud_inset: 0,20,2',
  'fields.figure: voltage,current,speed,distance,snr,altitude', 'fields.track: cell,sag,rc,video,battery', 'fields.row: flight,receiver,air_unit,video_link', ''].join('\n');
const b = await openBrowser({ root, out });
const { cdp, evaluate: js, until, screenshot, origin } = b;
const ok = (what) => console.log(`ok  ${what}`);
const shown = (id) => js(`document.querySelector('${id}').checkVisibility()`);
try {
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `{
    ${Goggles3Usb}
    const q = new URLSearchParams(location.search), usb = new EventTarget();
    let g = null, allowed = q.has('allowed');
    const make = async () => g ??= window.__goggles = new Goggles3Usb(await import('/transports/ascent.js'),
      { config: ${JSON.stringify(CONFIG)}, mod: !q.has('nomod'), held: q.has('held') ? [9, 10] : [] });
    usb.getDevices = async () => (allowed ? [await make()] : []);
    usb.requestDevice = async (o) => { window.__filters = o.filters; window.__active = navigator.userActivation.isActive;
      if (q.has('none')) throw new DOMException('No device selected.', 'NotFoundError'); allowed = true; return make(); };
    Object.defineProperty(navigator, 'usb', { value: usb, configurable: true });
    const serial = new EventTarget(); serial.getPorts = async () => [];
    serial.requestPort = async () => { window.__serialAsked = true; throw new DOMException('No port selected.', 'NotFoundError'); };
    Object.defineProperty(navigator, 'serial', { value: serial, configurable: true });
  }` });
  let visits = 0;
  const visit = async (query = '', hash = '#home') => {
    await cdp('Page.navigate', { url: `${origin}/?visit=${++visits}${query}${hash}` });
    await until(`location.search.startsWith('?visit=${visits}') && document.readyState === 'complete' && !document.querySelector('#header-connect').hidden`, 10000, 'the page');
  };
  const connected = () => until("document.querySelector('#header-connect').hasAttribute('data-connected') && document.querySelector('#header-unit-name').textContent === 'DJI Goggles 3'", 10000, 'the goggles connected');

  await visit();
  assert.equal(await shown('#goggles-connect'), true);
  await screenshot('1-home');
  await b.click('#goggles-connect');
  await connected();
  assert.deepEqual(await js('__filters'), [{ vendorId: 0x2ca3, classCode: 255, subclassCode: 84, protocolCode: 1 }]);
  assert.equal(await js('__active'), true, 'asked within the click, as Chrome wants');
  await until("document.querySelector('#go-configure').checkVisibility()", 5000, 'Configuration');
  assert.deepEqual(await Promise.all(['#go-gallery', '#go-diagnostics', '#go-mods', '#go-courses', '#goggles-connect', '#goggles-note'].map(shown)), [false, false, false, false, false, false]);
  await screenshot('2-connected');
  ok('connected from their own button; only what they have is offered');

  await js("location.hash = '#configure'");
  await until("document.querySelector('#hud-save')?.checkVisibility() && !!document.querySelector('#hud-editor')?.checkVisibility()", 10000, 'the HUD layout');
  await js(`(() => { const s = document.querySelector('#hud-canopy_right_big'); window.__select = !!s; if (s) { s.value = 'altitude'; s.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
  await screenshot('3-configuration');
  assert.equal(await js('__select'), true, 'the spot\'s choice');
  await until("!document.querySelector('#hud-save').disabled", 3000, 'Save ready');
  await b.click('#hud-save');
  await until('__goggles.sets.length === 1', 5000, 'the change on the goggles');
  assert.deepEqual(await js('__goggles.sets'), ['format: 1\ncanopy_right_big: altitude\n']);
  await until("/Saved/.test(document.querySelector('#configure').innerText)", 5000, 'saved');
  await screenshot('4-saved');
  ok('the HUD layout read, changed and saved');

  await js("location.hash = '#flasher'");
  await until("document.querySelector('#installs-mod').checkVisibility()", 5000, 'what the Flasher says');
  assert.deepEqual(await Promise.all(['#firmware', '#installs-elsewhere', '#stock-return'].map(shown)), [false, false, false]);
  await screenshot('5-flasher');
  ok('the Flasher offers no install on them');

  await js("location.hash = '#gallery'");
  await until("location.hash === '#home'", 3000, 'no Gallery on them');
  await js('__goggles.unplug()');
  await until("!document.querySelector('#header-connect').hasAttribute('data-connected')", 5000, 'unplugged');
  ok('unplugged: seen at once');

  await visit('&allowed');
  await b.click('#header-connect');
  await connected();
  assert.equal(await js('window.__serialAsked ?? false'), false);
  await b.click('#header-connect');
  await until("!document.querySelector('#header-connect').hasAttribute('data-connected')", 5000, 'disconnected');
  assert.equal(await js('__goggles.streamsClosed'), 1);
  await b.click('#header-connect');
  await until('window.__serialAsked === true', 5000, 'after Disconnect, Connect asks which unit');
  ok('the plug button opens goggles allowed before, and asks again after Disconnect');

  for (const [query, says] of [['&none', /Start TinkerGlass/], ['&nomod', /fpvOS is not running/], ['&held', /Another program/]]) {
    await visit(query);
    await b.click('#goggles-connect');
    await until("document.querySelector('#goggles-note').checkVisibility()", 10000, `a note for ${query}`);
    assert.match(await js("document.querySelector('#goggles-note').textContent"), says);
    if (query === '&nomod') await screenshot('6-not-running');
  }
  ok('why it does not connect is said on the page');
  assert.deepEqual(b.problems ?? [], []);
  console.log(`pictures: ${out}`);
} finally { await b.close(); }
