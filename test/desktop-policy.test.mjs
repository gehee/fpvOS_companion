// The desktop app's bounds (desktop/src/policy.rs, its capability) against
// what this page asks of it: a unit the page knows and the app refuses would
// only show in the app ("not a unit this app opens"), a release later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PROFILES, CONNECT_FILTERS } from '../devices/index.js';
import { P1_STOCK_USB, STEADYDIGITAL_STOCK_USB } from '../transports/p1-hid.js';
import { BOOTSTRAP_USB } from '../stages/ar9311-bootstrap.js';
import { P1_SSH_BOARDS, P1_STOCK_NET_USB, STEADYDIGITAL_STOCK_NET_USB, STEADYDIGITAL_SSH_SECRET, DRACO_SSH_SECRET } from '../stages/p1-ssh-bootstrap.js';
import { STOCK_USB, SECRET } from '../recipes/p1-aio-recipe.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const policy = read('../desktop/src/policy.rs');
const hex4 = (n) => n.toString(16).padStart(4, '0');
// the (vendor, product, what) rows of a `pub const NAME: &[(u16, u16, &str)]`
function ids(name) {
  const body = new RegExp(`pub const ${name}: &\\[\\(u16, u16, &str\\)\\] = &\\[([\\s\\S]*?)\\n\\];`).exec(policy)?.[1];
  assert.ok(body, `policy.rs has no ${name}`);
  return [...body.matchAll(/\(0x([0-9a-f]{4}), 0x([0-9a-f]{4}),/g)].map((m) => `${m[1]}:${m[2]}`);
}

test('every serial port the page opens is one the app opens', () => {
  const app = ids('SERIAL');
  const page = [...PROFILES.flatMap((p) => p.meta.usb), ...CONNECT_FILTERS, P1_STOCK_USB, STEADYDIGITAL_STOCK_USB, ...BOOTSTRAP_USB,
    { usbVendorId: 0x1d75, usbProductId: 0x0101 }]   // stages/fpvos.js: the Ascent VRX back on stock
    .map((u) => `${hex4(u.usbVendorId)}:${hex4(u.usbProductId)}`);
  assert.ok(page.length >= 8);
  for (const id of new Set(page)) assert.ok(app.includes(id), `the page opens ${id}; desktop/src/policy.rs SERIAL does not list it`);
  // and nothing the page has no use for: the U-Boot loader is `usb`'s, not a serial port
  for (const id of app) assert.ok(page.includes(id), `policy.rs SERIAL lists ${id}, which no profile uses`);
  assert.ok(!app.includes('1d6b:0100'));
});

// a secret's bounds in the app: { usb: 'vvvv:pppp', remotes: ['a.b.c.d'] }
function secretUse(name) {
  const row = new RegExp(`SecretUse \\{ name: "${name}", usb: \\(0x([0-9a-f]{4}), 0x([0-9a-f]{4})\\), remotes: &\\[([^\\]]*(?:\\], \\[[^\\]]*)*)\\]\\], port: (\\d+), user: "(\\w+)" \\}`).exec(policy);
  assert.ok(row, `policy.rs has no bounds for ${name}`);
  assert.equal(Number(row[4]), 22);
  assert.equal(row[5], 'root');
  return { usb: `${row[1]}:${row[2]}`, remotes: [...row[3].matchAll(/(\d+), (\d+), (\d+), (\d+)/g)].map((m) => m.slice(1).join('.')) };
}

test('the stock passwords: named by the page only where the app sends them', () => {
  const p1 = secretUse(SECRET), sd = secretUse(STEADYDIGITAL_SSH_SECRET), draco = secretUse(DRACO_SSH_SECRET);
  const useOf = { 'skyzone-steadydigital': sd, draco };
  const idOf = (u) => `${hex4(u.vendorId)}:${hex4(u.productId)}`;
  for (const u of [P1_STOCK_NET_USB, STOCK_USB]) assert.equal(idOf(u), p1.usb);
  for (const { usb } of [sd, draco]) assert.equal(idOf(STEADYDIGITAL_STOCK_NET_USB), usb);
  for (const { usb } of [p1, sd, draco]) assert.ok(ids('NET').includes(usb));
  // the app has bounds for the page's three secrets, and no other
  assert.equal([...policy.matchAll(/^\s+SecretUse \{ name: "/gm)].length, 3);
  // every address the page tries a stock unit at (the P1 AIO's are the P1's two, recipes/p1-aio-recipe.js)
  for (const [board, b] of Object.entries(P1_SSH_BOARDS)) {
    const use = useOf[board] ?? p1;
    assert.equal(idOf(b.usb ?? P1_STOCK_NET_USB), use.usb, board);
    assert.ok(b.remotes.length >= 1);
    for (const r of b.remotes) assert.ok(use.remotes.includes(r.join('.')), `the page tries stock at ${r.join('.')} (${board}); policy.rs does not send the passwords there`);
  }
  const aio = read('../recipes/p1-aio-recipe.js');
  for (const m of aio.matchAll(/\[192, 168, 3, (\d+)\]/g)) if (m[1] !== '50') assert.ok(p1.remotes.includes(`192.168.3.${m[1]}`), `the AIO recipe tries 192.168.3.${m[1]}`);
  // never fpvOS's own address on the computer's network
  for (const { remotes } of [p1, sd, draco]) assert.ok(!remotes.includes('192.168.2.1') && !remotes.includes('192.168.3.1'));
  // Linux: a USB network the app opens is one its udev rules let the user open
  const rules = read('../desktop/linux/60-fpvos-companion.rules');
  for (const id of [...ids('USB'), ...ids('NET')]) assert.ok(rules.includes(`ATTRS{idVendor}=="${id.slice(0, 4)}", ATTRS{idProduct}=="${id.slice(5)}"`), `no udev rule for ${id}`);
});

test('fpvOS\'s SSH on the computer\'s network: every address the page asks, and no other', () => {
  const body = /pub const SYSTEM_SSH: &\[\(\[u8; 4\], u16, &str\)\] = &\[([\s\S]*?)\n\];/.exec(policy)?.[1];
  assert.ok(body, 'policy.rs has no SYSTEM_SSH');
  const app = [...body.matchAll(/\(\[(\d+), (\d+), (\d+), (\d+)\], (\d+),/g)].map((m) => `${m.slice(1, 5).join('.')}:${m[5]}`);
  // a report's read of a unit's own logs (app.js reportParts): where each fpvOS profile says its unit is
  const page = new Set(PROFILES.map((p) => p.meta.diagnostics?.host).filter(Boolean).map((h) => `${h}:22`));
  // and the P1 AIO's recipe, to fpvOS on its USB network
  for (const m of read('../recipes/p1-aio-recipe.js').matchAll(/system: \{ host: \[(\d+), (\d+), (\d+), (\d+)\], port: (\d+)/g)) page.add(`${m.slice(1, 5).join('.')}:${m[5]}`);
  assert.deepEqual([...page].sort(), ['192.168.2.1:22', '192.168.3.1:22']);
  assert.deepEqual([...app].sort(), [...page].sort());
  // the report's commands are the page's own, each whole; it logs in as fpvOS's root
  const sources = read('../report/sources.js');
  assert.match(sources, /system: \{ host, port: 22, connectTimeoutMs: 4000 \}, user: 'root', password: 'root', command \}/);
});

test('the app\'s commands: the site, and no page on this computer by default', () => {
  const urls = JSON.parse(read('../desktop/capabilities/default.json')).remote.urls;
  assert.deepEqual(urls, ['https://gehee.github.io/*']);
});
