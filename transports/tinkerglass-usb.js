// fpvOS as a TinkerGlass mod on the DJI Goggles 3, over WebUSB. TinkerGlass
// puts two alike interfaces on USB (class ff, subclass 54, protocol 1); each
// is a connection of its own to its control server, which opens a stream of
// bytes to a mod by the mod's id. The bytes are then the same frames
// fpvOS's units take on their serial port (ascent.js), so the Session, and
// what is built on it, is the same.
//
// Written from TinkerGlass's protocol (contract/tinkerglass-control.proto and
// docs/architecture.md), version 2. Of its requests only the two this page
// needs are here: open a stream, close it. Nothing else can be asked with it.
//
// TinkerGlass's own web page takes the lowest of the two interfaces: this
// takes the highest free one, so that both pages can be open.
import { LinkLostError, TimeoutError, sleep, withTimeout } from './ascent.js';

export const TINKERGLASS_USB = Object.freeze({ vendorId: 0x2ca3, classCode: 0xff, subclassCode: 0x54, protocolCode: 1 });
export const PROTOCOL = 2;
const HEADER = 8, MAGIC = 0x54, VERSION = 1;
const CONTROL_MAX = 16384;
export const STREAM_MAX = 65536;
const RECEIVE = (Math.ceil((HEADER + STREAM_MAX) / 512) + 1) * 512;
const CODE = Object.freeze({ OK: 0, NOT_FOUND: 9, BUSY: 12 });
const HELLO_MS = 2000, OPEN_MS = 4000, CLOSE_MS = 1000;

// ------------------------------------------------------------- protobuf --
// As much of it as these messages use: varints, strings, messages in messages.

const utf8 = new TextEncoder(), text = new TextDecoder();
const varint = (n) => { const out = []; do { out.push((n % 128) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return out; };
export const number = (field, n) => [...varint(field << 3), ...varint(n)];
export const bytes = (field, b) => [...varint((field << 3) | 2), ...varint(b.length), ...b];
export const string = (field, s) => bytes(field, utf8.encode(s));

// The fields of a message: { number: value }, a number or a Uint8Array; the
// last of a repeated one. Null for what is not a message.
export function fields(p) {
  const out = {};
  let at = 0;
  const read = () => {
    let n = 0;
    for (let i = 0, scale = 1; i < 10; i++, scale *= 128) {
      if (at >= p.length) return null;
      const b = p[at++];
      n += (b & 127) * scale;
      if (b < 128) return n;
    }
    return null;
  };
  while (at < p.length) {
    const key = read();
    if (key === null) return null;
    const field = Math.floor(key / 8), kind = key % 8;
    if (kind === 0) {
      if ((out[field] = read()) === null) return null;
    } else {
      const n = kind === 2 ? read() : kind === 1 ? 8 : kind === 5 ? 4 : null;
      if (n === null || at + n > p.length) return null;
      out[field] = p.subarray(at, at += n);
    }
  }
  return out;
}
const inner = (v) => (v instanceof Uint8Array ? fields(v) ?? {} : {});
const words = (v) => (v instanceof Uint8Array ? text.decode(v) : '');

// --------------------------------------------------------------- frames --

// A frame of a channel: 0 a control message, 1-255 a stream's bytes.
export function encodeLinkFrame(channel, payload) {
  const out = new Uint8Array(HEADER + payload.length);
  out.set([MAGIC, VERSION, channel, 0]);
  new DataView(out.buffer).setUint32(4, payload.length, true);
  out.set(payload, HEADER);
  return out;
}

export class LinkFrames {
  #rest = new Uint8Array(0);

  push(chunk) {
    let b = new Uint8Array(this.#rest.length + chunk.length);
    b.set(this.#rest); b.set(chunk, this.#rest.length);
    const out = [];
    while (b.length) {
      if (b[0] !== MAGIC) { b = new Uint8Array(0); break; }   // the rest of an earlier client's
      if (b.length < HEADER) break;
      const n = new DataView(b.buffer, b.byteOffset, b.length).getUint32(4, true);
      if (b[1] !== VERSION || b[3] !== 0 || n > (b[2] ? STREAM_MAX : CONTROL_MAX)) { b = new Uint8Array(0); break; }
      if (b.length < HEADER + n) break;
      out.push({ channel: b[2], payload: b.slice(HEADER, HEADER + n) });
      b = b.subarray(HEADER + n);
    }
    this.#rest = b.slice();
    return out;
  }
}

// ----------------------------------------------------------------- link --

const linkAlternate = (i) => i.alternates.find((a) => a.interfaceClass === TINKERGLASS_USB.classCode
  && a.interfaceSubclass === TINKERGLASS_USB.subclassCode && a.interfaceProtocol === TINKERGLASS_USB.protocolCode);
// Whether a device this page was allowed has TinkerGlass on it now.
export const hasTinkerGlass = (device) => device.vendorId === TINKERGLASS_USB.vendorId
  && device.configurations.some((c) => c.interfaces.some(linkAlternate));

// Chrome's answer while another change of the same device is under way: gone in a moment.
const settling = (e) => /InvalidStateError|AbortError/.test(e?.name) || /operation that changes|must be opened first/i.test(e?.message ?? '');

export class TinkerGlassLink {
  #pending = new Map();   // requests by id: { resolve, reject }
  #id = 1;
  #channel = 0;
  #sending = Promise.resolve();
  #welcomed = null;
  #why = null;
  #end = null;
  #releasing = null;

  // port: { device, getInfo() }; service: the mod's id
  constructor(port, { service = 'fpvos', client = 'fpvos-companion', log = () => {} } = {}) {
    Object.assign(this, { port, service, client, log });
    this.filters = [];
    this.onBytes = null;
    this.onClose = null;
    this.closed = Promise.resolve();
    this.closing = false;
  }

  async open() {
    const device = this.port.device;
    await this.#releasing;
    this.#why = null; this.#channel = 0; this.closing = false;
    await this.#claim(device);
    this.closed = new Promise((r) => { this.#end = r; });
    this.#readLoop(device);
    try {
      const welcome = await this.#hello();
      if (welcome.protocol !== PROTOCOL) {
        throw new Error(welcome.protocol < PROTOCOL ? 'TinkerGlass on the goggles is too old for this page: update TinkerGlass.'
          : 'TinkerGlass on the goggles is newer than this page knows: this page needs an update.');
      }
      this.log(`TinkerGlass ${welcome.version || '(no version)'}, interface ${this.interface}`, 'debug');
      await this.#openStream();
    } catch (e) {
      await this.close();
      throw e;
    }
  }

  async #claim(device) {
    const settled = async (fn) => {
      for (let i = 0; ; i++) {
        try { return await fn(); } catch (e) { if (i >= 10 || !settling(e)) throw e; }
        await sleep(150);
      }
    };
    await settled(async () => {
      if (!device.opened) await device.open();
      if (!device.configuration) await device.selectConfiguration(1);
    });
    const links = device.configuration.interfaces.filter(linkAlternate).sort((a, b) => b.interfaceNumber - a.interfaceNumber);
    if (!links.length) { await device.close().catch(() => {}); throw new Error('TinkerGlass does not run on the goggles: start it, then connect again.'); }
    for (const i of links) {
      if (i.claimed) continue;
      try { await settled(() => device.claimInterface(i.interfaceNumber)); } catch (e) {
        this.log(`interface ${i.interfaceNumber} not free: ${e.message}`, 'debug');
        continue;
      }
      const ends = linkAlternate(i).endpoints.filter((e) => e.type === 'bulk');
      this.in = ends.find((e) => e.direction === 'in'); this.out = ends.find((e) => e.direction === 'out');
      this.interface = i.interfaceNumber;
      if (this.in && this.out) return;
      await device.releaseInterface(i.interfaceNumber).catch(() => {});
    }
    await device.close().catch(() => {});
    throw new Error('Another program has the goggles: close TinkerGlass\'s page and its other programs, then connect again.');
  }

  async #readLoop(device) {
    const frames = new LinkFrames();
    try {
      for (;;) {   // until the interface is given back, or the goggles are gone
        const r = await device.transferIn(this.in.endpointNumber, RECEIVE);
        if (r.status !== 'ok') throw new Error(`USB read: ${r.status}`);
        if (!r.data?.byteLength) continue;
        for (const f of frames.push(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength))) {
          if (f.channel === 0) this.#control(f.payload);
          else if (f.channel === this.#channel) this.onBytes?.(f.payload);
        }
        if (this.#why) break;
      }
    } catch (e) {
      this.#why ??= e.message;
      if (!this.closing) this.log(`USB: ${e.message}`, 'debug');
    }
    this.#lost();
  }

  // No more from the goggles: whoever waits hears it, once.
  #lost() {
    const end = this.#end;
    if (!end) return;
    this.#end = null;
    this.#channel = 0;
    const gone = new LinkLostError(this.#why ? `The goggles ended the connection: ${this.#why}` : undefined);
    for (const p of this.#pending.values()) p.reject(gone);
    this.#pending.clear();
    this.#welcomed?.reject(gone);
    if (!this.closing) this.#release();
    end();
    this.onClose?.();
  }

  #control(payload) {
    const m = fields(payload) ?? {};
    if (m[1] !== undefined) {
      const w = inner(m[1]);
      this.#welcomed?.resolve({ protocol: w[1] ?? 0, version: words(w[2]) });
    } else if (m[2] !== undefined) {
      const r = inner(m[2]), id = r[1] ?? 0, opened = inner(r[20])[1];
      const p = this.#pending.get(id);
      this.#pending.delete(id);
      // the stream's first bytes may be in the same transfer
      if (p?.opens && opened) this.#channel = opened;
      p?.resolve({ code: r[2] ?? 0, message: words(r[3]) });
    } else if (m[3] !== undefined) {
      const event = inner(m[3]);
      const gone = inner(event[7]);
      // (after a Hello of another version the server says so and closes: the Welcome is what to tell)
      if (event[3] !== undefined) this.#why = words(inner(event[3])[1]) || 'TinkerGlass stopped';
      else if (gone[1] && gone[1] === this.#channel) this.#why = words(gone[2]) || 'fpvOS closed it';
    }
  }

  // Whole frames, one after the other.
  #send(channel, payload) {
    const frame = encodeLinkFrame(channel, payload), { device } = this.port;
    const sent = this.#sending.then(async () => {
      const r = await device.transferOut(this.out.endpointNumber, frame);
      if (r.status !== 'ok') throw new Error(`USB write: ${r.status}`);
      if (frame.length % this.out.packetSize === 0) await device.transferOut(this.out.endpointNumber, new Uint8Array(0));
    });
    this.#sending = sent.catch(() => {});
    return sent;
  }

  async #hello() {
    const answer = new Promise((resolve, reject) => { this.#welcomed = { resolve, reject }; });
    answer.catch(() => {});
    try {
      return await withTimeout((async () => {
        await this.#send(0, bytes(1, [...number(1, 1), ...number(2, PROTOCOL), ...string(3, this.client)]));
        return answer;
      })(), HELLO_MS, 'TinkerGlass does not answer: is it running on the goggles? If it is, unplug them and plug them in again.');
    } finally { this.#welcomed = null; }
  }

  #request(field, body, { timeoutMs, opens = false }) {
    const id = this.#id++;
    const answer = new Promise((resolve, reject) => { this.#pending.set(id, { resolve, reject, opens }); });
    answer.catch(() => {});
    return withTimeout((async () => {
      await this.#send(0, bytes(2, [...number(1, id), ...bytes(field, body)]));
      return answer;
    })(), timeoutMs, 'TinkerGlass did not answer.').finally(() => this.#pending.delete(id));
  }

  async #openStream() {
    const r = await this.#request(37, string(1, this.service), { timeoutMs: OPEN_MS, opens: true });
    if (r.code === CODE.NOT_FOUND) throw new Error('fpvOS is not running on the goggles, or it is from before this page could reach it. Start fpvOS there, then connect again.');
    if (r.code !== CODE.OK || !this.#channel) throw new Error(r.message || (r.code === CODE.BUSY ? 'TinkerGlass is busy: try again in a moment.' : `TinkerGlass refused (${r.code}).`));
  }

  async write(data) {
    if (!this.#channel) throw new LinkLostError();
    for (let at = 0; at < data.length; at += STREAM_MAX) await this.#send(this.#channel, data.subarray(at, at + STREAM_MAX));
  }

  // The interface given back. A transfer under way holds the release, so the device is closed then.
  #release() {
    this.#releasing ??= this.#giveBack().finally(() => { this.#releasing = null; });
    return this.#releasing;
  }

  async #giveBack() {
    const { device } = this.port;
    const done = await Promise.race([device.releaseInterface(this.interface).then(() => true, () => true), sleep(CLOSE_MS)]);
    if (!done) this.log('the USB interface was held: closing the device', 'debug');
    await device.close().catch(() => {});
  }

  async close() {
    if (this.closing || !this.#end) { await this.closed; return; }
    this.closing = true;
    const channel = this.#channel;
    this.#channel = 0;
    // told, or the mod keeps a stream nobody reads (giving an interface back says nothing to the goggles)
    if (channel && !this.#why) await this.#request(38, number(1, channel), { timeoutMs: CLOSE_MS }).catch(() => {});
    await this.#release();
    this.#lost();
    await this.closed;
  }

  // The same goggles again (Session's stages ask for it; fpvOS here has none that restart them).
  async reopen({ timeoutMs = 30000, signal } = {}) {
    await this.close();
    for (const until = Date.now() + timeoutMs; ; await sleep(500)) {
      if (signal?.aborted) throw new Error('Cancelled.');
      try { await this.open(); return; } catch (e) { if (Date.now() >= until) throw new TimeoutError(e.message); }
    }
  }
}
