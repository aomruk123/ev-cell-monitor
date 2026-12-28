/* การสื่อสารกับหัวอ่าน ELM327: ช่องทางเชื่อมต่อ, คิวคำสั่ง, ประกอบเฟรม ISO-TP
   คำขอไปยังรถถูกจำกัดไว้ที่การ "อ่าน" เท่านั้น (UDS 0x22 และ OBD mode 01) */
(function (root) {
  'use strict';

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const uuid16 = s => `0000${s}-0000-1000-8000-00805f9b34fb`;

  // บริการ BLE ที่หัวอ่าน ELM327 ใช้กันทั่วไป เรียงตามลำดับที่จะลอง
  const BLE_SERVICES = [
    uuid16('fff0'), uuid16('ffe0'), uuid16('18f0'), uuid16('ffb0'), uuid16('ae00'), uuid16('ae30'),
    'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
    '49535343-fe7d-4ae5-8fa9-9fafd205e455',
    '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  ];

  class BleTransport {
    static get supported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }
    async open(onData, onClose) {
      this.device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
      this.name = this.device.name || 'BLE';
      this.onData = onData;
      this.device.addEventListener('gattserverdisconnected', () => onClose());
      await this.attach();
    }
    async attach() {
      const gatt = await this.device.gatt.connect();
      let services = [];
      try { services = await gatt.getPrimaryServices(); } catch (e) { /* ไม่มีบริการที่รู้จัก */ }
      services.sort((a, b) => BLE_SERVICES.indexOf(a.uuid) - BLE_SERVICES.indexOf(b.uuid));
      const writers = [];
      let listening = 0;
      const dec = new TextDecoder();
      for (const s of services) {
        let chars = [];
        try { chars = await s.getCharacteristics(); } catch (e) { continue; }
        for (const c of chars) {
          if (c.properties.notify || c.properties.indicate) {
            try {
              await c.startNotifications();
              c.addEventListener('characteristicvaluechanged', ev => {
                this.gotData = true;
                this.onData(dec.decode(ev.target.value));
              });
              listening++;
            } catch (e) { /* ลองช่องถัดไป */ }
          }
          if (c.properties.write || c.properties.writeWithoutResponse) writers.push(c);
        }
      }
      if (!writers.length || !listening) {
        gatt.disconnect();
        throw new Error('อุปกรณ์นี้ไม่มีช่องรับส่งข้อมูลแบบ BLE ที่ใช้กับ ELM327 ถ้าเป็นหัวอ่าน OBD2 อาจเป็น Bluetooth Classic ให้ลองปุ่ม "ต่อแบบ Classic"');
      }
      // หาช่องส่งที่หัวอ่านตอบกลับจริง
      for (const w of writers) {
        this.writer = w;
        this.gotData = false;
        try { await this.write('ATI\r'); } catch (e) { continue; }
        for (let i = 0; i < 15 && !this.gotData; i++) await sleep(100);
        if (this.gotData) { await sleep(300); return; }
      }
      gatt.disconnect();
      throw new Error('ต่อบลูทูธได้ แต่หัวอ่านไม่ตอบคำสั่ง ลองถอดเสียบหัวอ่านใหม่ และปิดแอพอื่นที่ต่ออยู่');
    }
    async write(text) {
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < bytes.length; i += 20) {
        const part = bytes.slice(i, i + 20);
        const c = this.writer;
        if (c.properties.writeWithoutResponse && c.writeValueWithoutResponse) await c.writeValueWithoutResponse(part);
        else if (c.writeValueWithResponse) await c.writeValueWithResponse(part);
        else await c.writeValue(part);
      }
    }
    async close() { try { this.device.gatt.disconnect(); } catch (e) { /* ปิดไปแล้ว */ } }
  }

  // Bluetooth Classic (SPP) ผ่าน Web Serial สำหรับเบราว์เซอร์ที่รองรับ
  class SerialTransport {
    static get supported() { return typeof navigator !== 'undefined' && !!navigator.serial; }
    async open(onData, onClose) {
      this.port = await navigator.serial.requestPort();
      this.name = 'Bluetooth Classic';
      this.onData = onData;
      this.onClose = onClose;
      await this.attach();
    }
    async attach() {
      await this.port.open({ baudRate: 38400 });
      this.writerStream = this.port.writable.getWriter();
      this.reader = this.port.readable.getReader();
      this.closing = false;
      const dec = new TextDecoder();
      (async () => {
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            this.onData(dec.decode(value, { stream: true }));
          }
        } catch (e) { /* หลุดการเชื่อมต่อ */ }
        if (!this.closing) {
          await this.close();
          this.onClose();
        }
      })();
    }
    async write(text) { await this.writerStream.write(new TextEncoder().encode(text)); }
    async close() {
      this.closing = true;
      try { await this.reader.cancel(); this.reader.releaseLock(); } catch (e) { /* ปิดไปแล้ว */ }
      try { this.writerStream.releaseLock(); } catch (e) { /* ปิดไปแล้ว */ }
      try { await this.port.close(); } catch (e) { /* ปิดไปแล้ว */ }
    }
  }

  class ObdError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  /* แปลงบรรทัดที่ ELM327 ส่งมา (ATH1) เป็นข้อความเต็มต่อ CAN ID
     bits = 11 หรือ 29 */
  function parseResponse(text, bits) {
    const idLen = bits === 29 ? 8 : 3;
    const open = {};
    const messages = [];
    let status = null;
    for (const raw of text.split(/[\r\n]+/)) {
      const line = raw.replace(/[\s>\0]/g, '').toUpperCase().replace(/^SEARCHING\.*/, '');
      if (!line) continue;
      if (!/^[0-9A-F]+$/.test(line)) {
        if (/NODATA/.test(line)) status = status || 'NO_DATA';
        else if (/UNABLETOCONNECT|CANERROR|BUSERROR|BUSINIT|BUSBUSY|FBERROR/.test(line)) status = 'BUS';
        else if (/BUFFERFULL|DATAERROR|RXERROR/.test(line)) status = 'CORRUPT';
        else if (/STOPPED/.test(line)) status = 'STOPPED';
        else if (line === '?') status = 'UNKNOWN_CMD';
        continue;
      }
      if (line.length < idLen + 2 || (line.length - idLen) % 2) continue;
      const id = line.slice(0, idLen);
      const b = line.slice(idLen).match(/../g).map(h => parseInt(h, 16));
      const kind = b[0] >> 4;
      if (kind === 0) {
        const len = b[0] & 15;
        if (len && b.length > len) messages.push({ id, data: b.slice(1, 1 + len) });
      } else if (kind === 1 && b.length > 2) {
        open[id] = { id, len: ((b[0] & 15) << 8) | b[1], data: b.slice(2), next: 1 };
      } else if (kind === 2 && open[id]) {
        const m = open[id];
        // เฟรมหายหนึ่งเฟรมจะทำให้หมายเลขเซลล์เลื่อนทั้งหมด จึงทิ้งทั้งข้อความ
        if ((b[0] & 15) !== m.next) { delete open[id]; status = 'CORRUPT'; continue; }
        m.next = (m.next + 1) & 15;
        m.data.push(...b.slice(1));
        if (m.data.length >= m.len) {
          messages.push({ id, data: m.data.slice(0, m.len) });
          delete open[id];
        }
      }
    }
    const partial = Object.values(open);
    if (partial.length) status = 'INCOMPLETE';
    return { messages, partial, status };
  }

  /* ประกอบข้อความยาวทีละเฟรม ยอมให้บางเฟรมหายแล้วเว้นช่องไว้ ไม่เลื่อนตำแหน่ง */
  class Assembler {
    constructor(rx, hi, lo) { Object.assign(this, { rx, hi, lo, len: 0, bytes: [], n: 0, last: 0 }); }
    feed(text) {
      let fresh = 0;
      for (const raw of text.split(/[\r\n]+/)) {
        const line = raw.replace(/\s/g, '').toUpperCase();
        if (!/^[0-9A-F]+$/.test(line) || !line.startsWith(this.rx)) continue;
        const b = (line.slice(this.rx.length).match(/../g) || []).map(h => parseInt(h, 16));
        const kind = b[0] >> 4;
        if (kind === 0 && b[1] === 0x62 && b[2] === this.hi && b[3] === this.lo) { this.len = b[0]; this.put(0, b.slice(1)); fresh++; }
        else if (kind === 1 && b[2] === 0x62 && b[3] === this.hi && b[4] === this.lo) { this.len = ((b[0] & 15) << 8) | b[1]; this.put(0, b.slice(2)); fresh++; }
        else if (kind === 2 && this.len) {
          // เลขเฟรมวน 0-15: ใช้เลขถัดไปที่ตรงกัน จึงถูกต้องตราบใดที่หายไม่ถึง 16 เฟรมติดกัน
          let n = this.n + 1;
          while ((n & 15) !== (b[0] & 15)) n++;
          if (6 + 7 * (n - 1) >= this.len) continue;
          this.n = n; this.put(6 + 7 * (n - 1), b.slice(1)); fresh++;
        }
      }
      if (fresh) this.last = Date.now();
      return fresh;
    }
    put(at, list) { list.forEach((x, i) => { if (at + i < this.len) this.bytes[at + i] = x; }); }
    get ended() { return this.len > 0 && 6 + 7 * this.n >= this.len; }
    get got() { return this.bytes.filter(x => x !== undefined).length; }
    get complete() { return this.len > 0 && this.got === this.len; }
  }

  // วิธีขอข้อความยาว เรียงจากเร็วไปช้า: [ค่า flow control, ชื่อ]
  const LONG_MODES = [
    ['300000', 'plain'], ['30000A', 'gap10'], ['300032', 'gap50'], ['300400', 'block'], ['30007F', 'slow'], ['300000', 'count'],
  ];

  class Elm {
    constructor(transport, log) {
      this.t = transport;
      this.log = log || (() => {});
      this.buf = '';
      this.waiter = null;
      this.chain = Promise.resolve();
      this.ecuKey = null;
      this.flowControl = true;
      this.version = '';
      this.wake = false;
      this.proto = null;
      this.longMode = null;
      this.tunes = 0;
    }
    onData(text) {
      this.buf += text;
      if (this.waiter && this.buf.includes('>')) {
        const w = this.waiter;
        this.waiter = null;
        w(this.buf);
      }
    }
    cmd(text, timeout = 3000) {
      const run = () => this._cmd(text, timeout);
      const p = this.chain.then(run, run);
      this.chain = p.catch(() => {});
      return p;
    }
    _wait(timeout) {
      return new Promise(resolve => {
        const timer = setTimeout(() => { this.waiter = null; resolve(null); }, timeout);
        this.waiter = v => { clearTimeout(timer); resolve(v); };
      });
    }
    async _cmd(text, timeout) {
      this.buf = '';
      const waiting = this._wait(timeout);
      await this.t.write(text + '\r');
      let out = await waiting;
      if (out === null) {
        // หัวอ่านค้าง: อักขระใดๆ จะหยุดงานเดิมและคืน prompt
        this.buf = '';
        const again = this._wait(1200);
        await this.t.write('\r');
        await again;
        this.log(text, '(หมดเวลา)');
        throw new ObdError('TIMEOUT', 'หัวอ่านไม่ตอบ');
      }
      out = out.replace(/>[\s\S]*$/, '').split(/[\r\n]+/).map(s => s.trim())
        .filter((s, i) => s && !(i <= 1 && s.replace(/\s/g, '').toUpperCase() === text.replace(/\s/g, '').toUpperCase()))
        .join('\n');
      if (!(this.quiet && /^(NO DATA)?$/.test(out))) this.log(text, out);
      return out;
    }
    /* ฟังสัญญาณบนสายโดยไม่ส่งอะไร */
    monitor(ms) {
      const run = async () => {
        this.buf = '';
        await this.t.write('ATMA\r');
        for (let i = 0; i < ms / 50 && !this.buf.includes('>'); i++) await sleep(50);
        let out = this.buf;
        if (!out.includes('>')) {
          const waiting = this._wait(2000);
          await this.t.write('\r');
          out = (await waiting) || this.buf;
          await sleep(100);
        }
        const lines = out.replace(/>/g, '').split(/[\r\n]+/).map(s => s.trim()).filter(s => s && s !== 'ATMA');
        this.log('ATMA', lines.slice(0, 40).join('\n') + (lines.length > 40 ? `\n(ทั้งหมด ${lines.length} บรรทัด)` : ''));
        return lines.join('\n');
      };
      const p = this.chain.then(run, run);
      this.chain = p.catch(() => {});
      return p;
    }
    async init() {
      try { await this.cmd('ATZ', 5000); } catch (e) { /* บางรุ่นรีเซ็ตช้า */ }
      await sleep(this.t.fast ? 0 : 600);
      for (const c of ['ATE0', 'ATL0', 'ATS0', 'ATH1', 'ATAT1', 'ATST64']) await this.cmd(c);
      this.version = (await this.cmd('ATI')).split('\n').pop();
      this.ecuKey = null; this.proto = null; this.wake = false;
    }
    async voltage() {
      const m = (await this.cmd('ATRV')).match(/(\d+(?:\.\d+)?)\s*V/i);
      return m ? parseFloat(m[1]) : null;
    }
    async setEcu(ecu) {
      const key = `${ecu.bits}:${ecu.tx}:${ecu.rx}`;
      if (this.ecuKey === key) return;
      this.ecuKey = null;
      const hex = ecu.bits === 29 ? /^[01][0-9A-F]{7}$/ : /^[0-7][0-9A-F]{2}$/;
      if (!hex.test(ecu.tx) || !hex.test(ecu.rx)) throw new ObdError('BAD_ECU', 'ที่อยู่กล่องควบคุมไม่ถูกต้อง');
      const must = ecu.bits === 29
        ? ['ATCP' + ecu.tx.slice(0, 2), 'ATSH' + ecu.tx.slice(2)]
        : ['ATSH' + ecu.tx];
      await this.cmd('ATAR');
      if (!this.wake || this.proto !== ecu.bits) must.unshift(ecu.bits === 29 ? 'ATSP7' : 'ATSP6');
      if (this.wake && this.proto !== ecu.bits) {
        // ให้หัวอ่านเปิดช่องสัญญาณด้วยคำขอมาตรฐานก่อน แล้วค่อยเปลี่ยนที่อยู่
        await this.cmd(must.shift());
        for (const c of ecu.bits === 29 ? ['ATCP18', 'ATSHDB33F1'] : ['ATSH7DF']) await this.cmd(c);
        await this.cmd('0100', 12000);
        this.proto = ecu.bits;
      }
      for (const c of must) {
        if ((await this.cmd(c)).includes('?')) {
          throw new ObdError('ADAPTER', `หัวอ่านไม่รองรับคำสั่ง ${c} ที่รถรุ่นนี้ต้องใช้`);
        }
        // บางหัวอ่านถามรถด้วย 0100 เองก่อน ถ้ารถไม่ตอบแบบนั้นจะขึ้น UNABLE TO CONNECT จึงสั่งข้าม
        if (c.startsWith('ATSP')) await this.cmd('ATBI');
      }
      await this.cmd('ATCRA' + ecu.rx);
      let fc = true;
      for (const c of ['ATFCSH' + ecu.tx, 'ATFCSD300000', 'ATFCSM1']) {
        if ((await this.cmd(c)).includes('?')) fc = false;
      }
      this.flowControl = fc;
      this.ecuKey = key;
    }
    /* อ่านข้อความยาว หัวอ่านบางตัวส่งต่อแค่ไม่กี่เฟรม จึงลองหลายวิธีแล้วจำวิธีที่ได้มากที่สุด
       คืน { data, complete } โดย data อาจมีช่องว่าง (undefined) ตรงเฟรมที่หาย */
    async readLong(ecu, did) {
      if (!/^[0-9A-F]{4}$/.test(did)) throw new ObdError('BAD_DID', 'รหัสต้องเป็นเลขฐานสิบหก 4 หลัก');
      let best = null;
      if (this.longMode) best = await this._long(ecu, did, this.longMode);
      if (!best || (!best.complete && this.longMode[1] !== 'slow' && this.tunes < 3)) {
        this.tunes++;
        for (const mode of LONG_MODES) {
          const a = await this._long(ecu, did, mode);
          this.log('วิธี ' + mode[1], `${did} ได้ ${a.got} จาก ${a.len} ไบต์`);
          if (!best || a.got > best.got) { best = a; if (a.got) this.longMode = mode; }
          if (a.complete) break;
          if (!a.len && mode[1] === 'gap10') break; // รถไม่ตอบรหัสนี้เลย
        }
      }
      if (best.got <= 3) throw new ObdError('NO_DATA', 'รถไม่ตอบรหัสนี้');
      return { data: Array.from(best.bytes).slice(3), complete: best.complete };
    }
    async _long(ecu, did, [fc, mode]) {
      const a = new Assembler(ecu.rx, parseInt(did.slice(0, 2), 16), parseInt(did.slice(2), 16));
      const ask = async (c, t = 6000) => { try { return await this.cmd(c, t); } catch (e) { if (e.code !== 'TIMEOUT') throw e; return ''; } };
      await this.setEcu(ecu);
      if (mode === 'block') await this._isolate(ecu);
      const slow = mode === 'slow' || mode === 'gap50';
      if (slow) await ask('ATAT0');
      await ask('ATFCSD' + fc);
      a.feed(await ask('22' + did + (mode === 'count' ? 'F' : '')));
      if (a.len && !a.ended && (mode === 'block' || mode === 'slow')) {
        await ask('ATCAF0');
        for (let i = 0; i < 80 && !a.ended; i++) {
          // block: ขออีก 4 เฟรม, slow: ส่งเฟรมว่างที่ไม่มีความหมาย เพื่อให้หัวอ่านกลับมาฟังเฟรมที่รถยังทยอยส่ง
          const fresh = a.feed(await ask(mode === 'block' ? '3004000000000000' : '0000000000000000', 3000));
          if (!fresh && (mode === 'block' || Date.now() - a.last > 1500)) break;
        }
        await ask('ATCAF1');
      }
      await ask('ATFCSD300000');
      if (slow) await ask('ATAT1');
      if (mode === 'block') this.ecuKey = null;
      return a;
    }
    /* หาแบบเขียน ATSH ที่ทำให้คำขอไปถึงกล่องเดียวจริง */
    async _isolate(ecu) {
      if (ecu.bits !== 11) return;
      const h = ecu.tx, forms = ['ATSH' + h, 'AT SH ' + h, 'ATSH000' + h, `AT SH 00 0${h[0]} ${h.slice(1)}`];
      for (const f of this.header !== undefined ? [forms[this.header]] : forms) {
        await this.cmd(f);
        if (this.header !== undefined) return;
        const ids = new Set(parseResponse(await this.cmd('22F186', 6000), 11).messages.map(m => m.id));
        if (ids.size === 1 && ids.has(ecu.rx)) { this.header = forms.indexOf(f); return; }
      }
      this.header = 0;
      await this.cmd(forms[0]);
    }
    /* อ่านค่าหนึ่งรายการ คืนอาร์เรย์ไบต์หลัง DID */
    async readDid(ecu, did) {
      if (!/^[0-9A-F]{4}$/.test(did)) throw new ObdError('BAD_DID', 'รหัสต้องเป็นเลขฐานสิบหก 4 หลัก');
      await this.setEcu(ecu);
      const hi = parseInt(did.slice(0, 2), 16), lo = parseInt(did.slice(2), 16);
      for (let attempt = 0; ; attempt++) {
        const { messages, status } = parseResponse(await this.cmd('22' + did, 6000), ecu.bits);
        const mine = messages.filter(m => m.id === ecu.rx);
        const ok = mine.find(m => m.data[0] === 0x62 && m.data[1] === hi && m.data[2] === lo);
        if (ok) return ok.data.slice(3);
        const neg = mine.find(m => m.data[0] === 0x7f && m.data[1] === 0x22 && m.data[2] !== 0x78);
        if (neg) throw new ObdError('NRC', 'รถปฏิเสธคำขอ (NRC ' + neg.data[2].toString(16).toUpperCase().padStart(2, '0') + ')');
        const pending = mine.some(m => m.data[0] === 0x7f && m.data[2] === 0x78);
        if (attempt < 1 && (pending || status === 'CORRUPT' || status === 'STOPPED')) continue;
        if (status === 'BUS' && !this.wake) {
          this.wake = true; this.proto = null; this.ecuKey = null;
          await this.setEcu(ecu);
          attempt = -1;
          continue;
        }
        const text = {
          NO_DATA: 'รถไม่ตอบรหัสนี้', BUS: 'ต่อเข้าระบบของรถไม่ได้', CORRUPT: 'ข้อมูลมาไม่ครบ',
          INCOMPLETE: 'ข้อมูลหลายเฟรมมาไม่ครบ', UNKNOWN_CMD: 'หัวอ่านไม่รู้จักคำสั่ง',
        };
        throw new ObdError(status || 'NO_DATA', text[status] || text.NO_DATA);
      }
    }
  }

  const api = { BleTransport, SerialTransport, Elm, Assembler, ObdError, parseResponse, sleep };
  if (typeof module !== 'undefined') module.exports = api;
  else root.OBD = api;
})(typeof window !== 'undefined' ? window : globalThis);
