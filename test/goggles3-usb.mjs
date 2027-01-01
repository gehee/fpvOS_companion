// Made-up DJI Goggles 3 on WebUSB: TinkerGlass's two link interfaces, its
// control server's answers to what transports/tinkerglass-usb.js asks, and
// behind them fpvOS's mod. Self-contained (no imports, one class), so that
// browser checks put its source in the page.
export class Goggles3Usb {
  // A: transports/ascent.js. opts: config (kestrel-gnd's "current"), refuse(text),
  // mod false (fpvOS not running), protocol, held: interfaces another program has,
  // silent (no TinkerGlass session), service(send, end): another mod behind the
  // stream, { data(bytes), closed() }.
  constructor(A, opts = {}) {
    this.A = A; this.opts = { protocol: 2, mod: true, held: [], ...opts };
    Object.assign(this, { vendorId: 0x2ca3, productId: 0x0020, opened: false, configuration: null, present: true, sets: [], asked: [], hellos: [], streamsClosed: 0, zero: 0 });
    const face = (interfaceNumber, c, s, p, at) => ({ interfaceNumber, claimed: false, alternates: [{ alternateSetting: 0, interfaceClass: c, interfaceSubclass: s, interfaceProtocol: p,
      endpoints: [{ endpointNumber: at, direction: 'in', type: 'bulk', packetSize: 512 }, { endpointNumber: at, direction: 'out', type: 'bulk', packetSize: 512 }] }] });
    // (the others, as the goggles have them: a storage, ADB)
    this.configurations = [{ configurationValue: 1, interfaces: [face(2, 8, 6, 80, 2), face(8, 255, 66, 1, 8), face(9, 255, 84, 1, 9), face(10, 255, 84, 1, 10)] }];
    this.faces = new Map(); this.waiting = new Map(); this.queues = new Map(); this.conns = new Map();
  }

  async open() { if (!this.present) throw new DOMException('The device was disconnected.', 'NotFoundError'); this.opened = true; }
  async close() {
    this.opened = false;
    for (const i of this.configurations[0].interfaces) i.claimed = false;
    this.#abort();
  }
  #abort() { for (const w of this.waiting.values()) w.reject(new DOMException('The transfer was cancelled.', 'AbortError')); this.waiting.clear(); }
  async selectConfiguration() { this.configuration = this.configurations[0]; }
  #face(n) { return this.configurations[0].interfaces.find((i) => i.interfaceNumber === n); }
  async claimInterface(n) {
    if (!this.opened) throw new DOMException('The device must be opened first.', 'InvalidStateError');
    if (this.opts.held.includes(n)) throw new DOMException('Unable to claim interface.', 'NetworkError');
    this.#face(n).claimed = true; (this.claims ??= []).push(n);
  }
  async releaseInterface(n) { this.#face(n).claimed = false; this.waiting.get(n)?.reject(new DOMException('The transfer was cancelled.', 'AbortError')); this.waiting.delete(n); }
  unplug() { this.present = this.opened = false; for (const i of this.configurations[0].interfaces) i.claimed = false; this.#abort(); }

  transferIn(n) {
    const queue = this.queues.get(n) ?? [];
    if (queue.length) return Promise.resolve({ status: 'ok', data: new DataView(queue.shift().buffer) });
    if (!this.opened || !this.#face(n).claimed) return Promise.reject(new DOMException('The device must be opened first.', 'InvalidStateError'));
    return new Promise((resolve, reject) => this.waiting.set(n, { resolve, reject }));
  }
  #in(n, b) {
    const w = this.waiting.get(n);
    if (w) { this.waiting.delete(n); w.resolve({ status: 'ok', data: new DataView(b.buffer) }); } else { if (!this.queues.has(n)) this.queues.set(n, []); this.queues.get(n).push(b); }
  }

  async transferOut(n, data) {
    if (!this.opened || !this.#face(n).claimed) throw new DOMException('The device must be opened first.', 'InvalidStateError');
    if (this.opts.silent) return new Promise(() => {});
    if (!data.length) { this.zero++; return { status: 'ok' }; }
    const length = data[4] | data[5] << 8 | data[6] << 16 | data[7] << 24;
    if (data[0] !== 84 || data[1] !== 1 || data[3] || length !== data.length - 8) throw new Error('not a frame');
    const body = data.slice(8);
    if (data[2]) this.#stream(n, data[2], body); else this.#control(n, body);
    return { status: 'ok', bytesWritten: data.length };
  }

  #frame(n, channel, body) { const b = new Uint8Array(8 + body.length); b.set([84, 1, channel, 0, body.length & 255, body.length >> 8 & 255, body.length >> 16]); b.set(body, 8); this.#in(n, b); }
  // messages of fields below 128 bytes and numbers below 128, which is all there is
  #read(b) { const o = {}; for (let i = 0; i < b.length;) { const k = b[i++]; const f = k & 128 ? (k & 127) | b[i++] << 7 : k; const v = b[i++]; if ((f & 7) === 2) { o[f >> 3] = b.slice(i, i + v); i += v; } else o[f >> 3] = v; } return o; }
  #field(f, v) { const key = (f << 3) | (typeof v === 'number' ? 0 : 2), k = key > 127 ? [key & 127 | 128, key >> 7] : [key]; if (typeof v === 'number') return [...k, v]; const b = typeof v === 'string' ? [...new TextEncoder().encode(v)] : v; return [...k, b.length, ...b]; }

  #control(n, body) {
    const m = this.#read(body), td = new TextDecoder();
    const answer = (id, code, more = []) => this.#frame(n, 0, this.#field(2, [...this.#field(1, id), ...(code ? this.#field(2, code) : []), ...more]));
    if (m[1]) {
      const h = this.#read(m[1]);
      this.hellos.push({ role: h[1], protocol: h[2], client: td.decode(h[3]) });
      this.#end(n);
      this.#frame(n, 0, this.#field(1, [...this.#field(1, this.opts.protocol), ...this.#field(2, 'made-up')]));
      if (h[2] !== this.opts.protocol) this.#frame(n, 0, this.#field(3, this.#field(3, this.#field(1, 'update'))));
      return;
    }
    const r = this.#read(m[2]);
    this.asked.push(Object.keys(r).filter((k) => k !== '1').map(Number)[0]);
    if (r[37]) {
      const service = td.decode(this.#read(r[37])[1]);
      if (service !== 'fpvos' || !this.opts.mod) { answer(r[1], 9, this.#field(3, 'nothing listens')); return; }
      const channel = 3, send = (b) => this.#frame(n, channel, b), end = (why) => this.end(why);
      this.conns.set(n, { channel, mod: this.opts.service?.(send, end) ?? this.#mod(send) });
      answer(r[1], 0, this.#field(20, this.#field(1, channel)));
    } else if (r[38]) { this.streamsClosed++; this.#end(n); answer(r[1], 0); } else answer(r[1], 1);
  }
  #end(n) { this.conns.get(n)?.mod.closed?.(); this.conns.delete(n); }
  // the mod closes its streams
  end(why = 'the mod closed the stream') { for (const [n, c] of this.conns) { this.conns.delete(n); this.#frame(n, 0, this.#field(3, this.#field(7, [...this.#field(1, c.channel), ...this.#field(2, why)]))); } }
  #stream(n, channel, body) { const c = this.conns.get(n); if (c?.channel === channel) c.mod.data(body); }

  // fpvOS's mod, as service/fpvos_companion.c answers
  #mod(send) {
    const { FrameParser, encodeFrame, CMD } = this.A, parser = new FrameParser(), te = new TextEncoder(), td = new TextDecoder();
    const reply = (f, payload) => { const b = encodeFrame({ cmd: f.cmd, seq: f.seq, payload, type: 2 }); for (let i = 0; i < b.length; i += 50) send(b.slice(i, i + 50)); };
    const status = (f, n, text) => { const p = new Uint8Array(68); new DataView(p.buffer).setInt32(0, n, true); p.set(te.encode(text).slice(0, 63), 4); reply(f, p); };
    return { data: (b) => {
      for (const f of parser.push(b)) {
        if (f.cmd === CMD.FIND_DEVICE) {
          const p = new Uint8Array(300), put = (at, s) => p.set(te.encode(s), at);
          put(4, '2027.1.beta1'); put(36, 'fpvOS mod'); put(168, 'fpvos-goggles3'); put(200, this.opts.hardware ?? 'DJI_GOGGLES_3'); put(236, 'normal mode');
          reply(f, p);
        } else if (f.cmd === CMD.GET_CONFIG) {
          const text = te.encode(this.opts.config ?? ''), p = new Uint8Array(4 + text.length);
          p.set(text, 4); reply(f, p);
        } else if (f.cmd === CMD.SET_CONFIG) {
          const text = td.decode(f.payload), no = this.opts.refuse?.(text);
          this.sets.push(text);
          if (no) { status(f, -1, no); continue; }
          for (const line of text.split('\n')) { const at = line.indexOf(': '); if (at > 0 && !line.startsWith('format')) this.opts.config = this.opts.config.split('\n').map((l) => (l.startsWith(line.slice(0, at + 2)) ? line : l)).join('\n'); }
          status(f, 0, 'OK');
        } else reply({ ...f, cmd: CMD.UNKNOWN }, new Uint8Array(0));
      }
    } };
  }
}
