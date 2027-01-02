// Fetch and verify all recovery assets before any bootloader RAM modification.
import { P1HidRecovery, P1_RAM_FILES, P1_GND_RAM_FILES, STEADYDIGITAL_RAM_FILES, DRACO_RAM_FILES, DRACO_AIR_RAM_FILES, DRACO_LITE_AIR_RAM_FILES, p1Bootloader, sha256 } from '../transports/p1-hid.js';
export { enterP1Bootloader, enterSteadyDigitalBootloader, enterDracoBootloader, enterDracoAirBootloader, enterDracoLiteAirBootloader, P1_STOCK_USB, STEADYDIGITAL_STOCK_USB, DRACO_STOCK_USB, P1_HID_FILTER, P1_STOCK_VERSIONS, P1_GND_STOCK_VERSIONS, DRACO_AIR_RAM_FILES, DRACO_LITE_AIR_RAM_FILES, P1_AUTO, P1_AUTO_V2_FIRST } from '../transports/p1-hid.js';
export const P1_RECOVERY_BASE = new URL('../assets/p1-updater/browser-v1/', import.meta.url);
export const P1_RECOVERY_MANIFEST_SHA256 = 'aaae115896bc9eda97967391824091facd60e9cf23efa0975a7ef37f54fad3cf';
export const P1_GND_RECOVERY_BASE = new URL('../assets/p1-gnd-updater/browser-v1/', import.meta.url);
export const P1_GND_RECOVERY_MANIFEST_SHA256 = 'fa119a61bb51c84f4df91fb848a0494ead7fce9d5f6460179a02bf8ca3682f46';
export const STEADYDIGITAL_RECOVERY_BASE = new URL('../assets/steadydigital-updater/browser-v1/', import.meta.url);
export const STEADYDIGITAL_RECOVERY_MANIFEST_SHA256 = 'd5f8c4f6f07f3a135b6caab955ec4a5f179c302b83eec8a78300b73047b876d1';
export const DRACO_RECOVERY_BASE = new URL('../assets/fpvos-draco-updater/browser-v1/', import.meta.url);
export const DRACO_RECOVERY_MANIFEST_SHA256 = '9c9f01744d734d7085092cada72979c73ef5ed4c8592f566e0fe66a698efe8e5';
export const DRACO_AIR_RECOVERY_BASE = new URL('../assets/fpvos-draco-air-updater/browser-v1/', import.meta.url);
export const DRACO_AIR_RECOVERY_MANIFEST_SHA256 = 'e3ac1c44b83c89b5868ab9363926bc2981376cdf586eba6f03c370733d295e88';
export const DRACO_LITE_AIR_RECOVERY_BASE = new URL('../assets/fpvos-draco-lite-air-updater/browser-v1/', import.meta.url);
export const DRACO_LITE_AIR_RECOVERY_MANIFEST_SHA256 = 'c250242e227cef9efb737913a90a7441d257f1a55a2427f7dcae5ad2419f3a32';
async function fetchBytes(name, limit, fetcher, signal, base = P1_RECOVERY_BASE, label = 'P1') {
  const response = await fetcher(new URL(name, base), { signal, cache: 'no-store' });
  if (!response.ok) throw new Error(`Cannot load ${label} recovery ${name}: HTTP ${response.status}.`);
  const reader = response.body.getReader(), parts = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length; if (size > limit) throw new Error(`${label} recovery ${name} exceeds its size limit.`);
      parts.push(value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
// Fetch and verify one board's recovery set before any bootloader RAM is touched.
async function loadRecovery({ label, base, manifestSha256, boardId, ramFiles, fetcher, signal }) {
  const raw = await fetchBytes('manifest.json', 8192, fetcher, signal, base, label);
  if (await sha256(raw) !== manifestSha256) throw new Error(`${label} recovery manifest SHA-256 mismatch.`);
  const manifest = JSON.parse(new TextDecoder().decode(raw));
  if (manifest.format !== 1 || manifest.board_id !== boardId || manifest.version !== 'browser-v1') throw new Error(`Unsupported ${label} recovery manifest.`);
  const files = [];
  for (const [name, [address, limit]] of Object.entries(ramFiles)) {
    const entry = manifest.files[name];
    if (!Number.isInteger(entry?.size) || entry.size < 1 || entry.size > limit || entry.address !== address || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error(`Invalid ${label} recovery asset metadata.`);
    const bytes = await fetchBytes(name, entry.size, fetcher, signal, base, label);
    if (bytes.length !== entry.size || await sha256(bytes) !== entry.sha256) throw new Error(`${label} recovery ${name} size/SHA-256 mismatch.`);
    files.push({ name, bytes });
  }
  return { manifest, files };
}
export const loadP1Recovery = ({ fetcher = globalThis.fetch, signal } = {}) => loadRecovery({ label: 'P1', base: P1_RECOVERY_BASE,
  manifestSha256: P1_RECOVERY_MANIFEST_SHA256, boardId: 1345409867, ramFiles: P1_RAM_FILES, fetcher, signal });
// The P1 ground units share one recovery set, device tree included.
export const loadP1GndRecovery = ({ fetcher = globalThis.fetch, signal } = {}) => loadRecovery({ label: 'P1 ground', base: P1_GND_RECOVERY_BASE,
  manifestSha256: P1_GND_RECOVERY_MANIFEST_SHA256, boardId: 1345406788, ramFiles: P1_GND_RAM_FILES, fetcher, signal });
export const loadSteadyDigitalRecovery = ({ fetcher = globalThis.fetch, signal } = {}) => loadRecovery({ label: 'SteadyDigital', base: STEADYDIGITAL_RECOVERY_BASE,
  manifestSha256: STEADYDIGITAL_RECOVERY_MANIFEST_SHA256, boardId: 21316, ramFiles: STEADYDIGITAL_RAM_FILES, fetcher, signal });
export const loadDracoRecovery = ({ fetcher = globalThis.fetch, signal } = {}) => loadRecovery({ label: 'Draco', base: DRACO_RECOVERY_BASE,
  manifestSha256: DRACO_RECOVERY_MANIFEST_SHA256, boardId: 1146241871, ramFiles: DRACO_RAM_FILES, fetcher, signal });
export const prepareP1Recovery = (device, options = {}) => prepareP1(device, options, P1_RAM_FILES, loadP1Recovery);
// The same bootloaders and steps as the P1 Air, with the ground recovery set.
export const prepareP1GndRecovery = (device, options = {}) => prepareP1(device, options, P1_GND_RAM_FILES, loadP1GndRecovery);
async function prepareP1(device, { stockVersion, signal, fetcher, assets: preloaded, progress = () => {}, log = () => {}, readTimeout, commandPause }, ramFiles, load, label = 'P1') {
  // P1_AUTO / P1_AUTO_V2_FIRST: the bootloader is found by probing, v1 / v2 first.
  const { candidates } = p1Bootloader(stockVersion);
  progress(`Downloading and checking ${label} recovery…`);
  const assets = preloaded ?? await load({ fetcher, signal });
  // progress(text, fraction): the fraction of all the recovery's files loaded
  const all = assets.files.reduce((n, f) => n + f.bytes.length, 0);
  let base = 0;
  const link = new P1HidRecovery(device, { stockVersion, ramFiles, label, signal, log, ...(readTimeout && { readTimeout }), ...(commandPause != null && { commandPause }),
    progress: ({ bytes, checking }) => progress(checking ? `Loading ${label} recovery: checking ${checking} in RAM…` : `Loading ${label} recovery: ${Math.round((base + bytes) * 100 / all)}%`, (base + bytes) / all) });
  try {
    await link.open(); progress(`Checking the ${label} bootloader…`);
    await link.identify(Object.fromEntries(candidates.map((id) => [id, assets.manifest.bootloaders[id].fingerprints])));
    for (const { name, bytes } of assets.files) {
      progress(`Loading ${label} recovery: ${Math.round(base * 100 / all)}%`, base / all);
      log(`loading ${name} into RAM`, 'debug');
      await link.upload(name, bytes);
      base += bytes.length;
    }
    progress(`Starting ${label} recovery…`); await link.boot();
  } catch (e) { log(link.diagnostics(), 'warn'); throw e; } finally { await link.close(); }
}
// The Draco GND: the same v2 bootloader and steps as the P1 (16-byte reads,
// 15-byte write frames, crc32-verified uploads), with its own recovery set.
export const prepareDracoRecovery = (device, options = {}) => prepareP1(device, options, DRACO_RAM_FILES, loadDracoRecovery, 'Draco');
// The Draco A2 Pro Air: the same v2 bootloader - its stock U-Boot is the
// Draco GND's own, its fingerprint hashes included - and the same steps, with
// the air unit's own recovery set.
export const loadDracoAirRecovery = ({ fetcher = globalThis.fetch, signal } = {}) => loadRecovery({ label: 'Draco Air', base: DRACO_AIR_RECOVERY_BASE,
  manifestSha256: DRACO_AIR_RECOVERY_MANIFEST_SHA256, boardId: 1145123408, ramFiles: DRACO_AIR_RAM_FILES, fetcher, signal });
export const prepareDracoAirRecovery = (device, options = {}) => prepareP1(device, options, DRACO_AIR_RAM_FILES, loadDracoAirRecovery, 'Draco Air');
export const loadDracoLiteAirRecovery = ({ fetcher = globalThis.fetch, signal } = {}) => loadRecovery({ label: 'Draco Lite Air', base: DRACO_LITE_AIR_RECOVERY_BASE,
  manifestSha256: DRACO_LITE_AIR_RECOVERY_MANIFEST_SHA256, boardId: 1145123404, ramFiles: DRACO_LITE_AIR_RAM_FILES, fetcher, signal });
export const prepareDracoLiteAirRecovery = (device, options = {}) => prepareP1(device, options, DRACO_LITE_AIR_RAM_FILES, loadDracoLiteAirRecovery, 'Draco Lite Air');
// SteadyDigital: the same v2 bootloader, which takes frames of one 64-byte
// packet: 15 data bytes a write (the layout's own size) and commands of 15
// characters, so the images are booted with short `set` commands. It is read
// 8 bytes at a time. Its frames are at most 1000 a second: at 8 bytes a write,
// as this was until 2026-12-21, the recovery took 12 minutes.
export async function prepareSteadyDigitalRecovery(device, { signal, fetcher, assets: preloaded, progress = () => {}, log = () => {}, readTimeout } = {}) {
  progress('Downloading and checking SteadyDigital recovery…');
  const assets = preloaded ?? await loadSteadyDigitalRecovery({ fetcher, signal });
  const all = assets.files.reduce((n, f) => n + f.bytes.length, 0);
  let base = 0;
  const link = new P1HidRecovery(device, { stockVersion: '2.1.2', ramFiles: STEADYDIGITAL_RAM_FILES, readChunk: 8, label: 'SteadyDigital', signal, log, ...(readTimeout && { readTimeout }),
    progress: ({ bytes }) => progress(`Loading SteadyDigital recovery: ${Math.round((base + bytes) * 100 / all)}% (the kernel takes a few minutes)`, (base + bytes) / all) });
  const command = async (text) => { await link.send(6, new TextEncoder().encode(text)); await new Promise((r) => setTimeout(r, 200)); };
  try {
    await link.open(); progress('Checking the SteadyDigital bootloader…');
    try { await link.identify(assets.manifest.bootloaders.v2.fingerprints); } catch (e) {
      throw new Error(`${e.message} (SteadyDigital bootloader check; no firmware was written.)`);
    }
    for (const { name, bytes } of assets.files) {
      progress(`Loading SteadyDigital recovery: ${Math.round(base * 100 / all)}% (the kernel takes a few minutes)`, base / all);
      log(`loading ${name} into RAM`, 'debug');
      await link.write(STEADYDIGITAL_RAM_FILES[name][0], bytes);
      base += bytes.length;
    }
    progress('Starting SteadyDigital recovery…');
    await command('set a 24400000'); await command('set r 26000000'); await command('set f 22080000'); await command('bootm $a $r $f');
  } catch (e) { log(link.diagnostics(), 'warn'); throw e; } finally { await link.close(); }
}
