/* หัวอ่านจำลอง: ตอบเป็นข้อความแบบ ELM327 จริง จึงผ่านโค้ดถอดรหัสชุดเดียวกับรถจริง */
(function (root) {
  'use strict';
  const be = (v, n) => { v = Math.round(v); const o = []; for (let i = n - 1; i >= 0; i--) o.push(Math.floor(v / 2 ** (8 * i)) & 255); return o; };
  const hex = a => a.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('');

  class Car {
    constructor() { this.t0 = Date.now(); this.off = Array.from({ length: 104 }, (_, i) => Math.sin(i * 12.9898) * 0.004 + (i === 46 ? -0.024 : 0)); }
    tick() {
      const t = (Date.now() - this.t0) / 1000;
      this.amp = 38 + 55 * Math.sin(t / 7) + 22 * Math.sin(t / 2.3);
      this.soc = 72.4 - t / 90;
      this.base = 3.302 - this.amp * 0.00025;
      this.cells = this.off.map(o => this.base + o);
      this.volt = this.cells.reduce((a, b) => a + b, 0);
      this.max = Math.max(...this.cells); this.min = Math.min(...this.cells);
      this.tmax = 33 + Math.min(4, t / 60); this.tmin = this.tmax - 2.4;
      this.speed = Math.max(0, 52 + 30 * Math.sin(t / 7));
    }
    did(rx, did) {
      this.tick();
      const c = this;
      const geely = {
        4801: () => be(c.soc * 500, 2), 4802: () => be(c.amp * 10 + 16384, 2), 4803: () => be(c.volt * 100, 2),
        4907: () => [c.cells.indexOf(c.max) + 1, ...be(c.max * 1000, 2)], 4908: () => [c.cells.indexOf(c.min) + 1, ...be(c.min * 1000, 2)],
        4945: () => [3, ...be((c.tmax + 50) * 100, 2)], '491B': () => be((c.tmax - 1.1 + 50) * 100, 2), '49A1': () => [9, ...be((c.tmin + 50) * 100, 2)],
        '497C': () => be(c.volt * 100, 2), '489C': () => be(68e6, 4), '489E': () => be(92e6, 4), EE06: () => be(99.2 * 50, 2), DD02: () => [55], DD01: () => be(8421, 3),
      };
      const xpeng = {
        1101: () => be(c.volt * 10, 2), 1103: () => be((c.amp + 1600) * 2, 2), 1105: () => be(c.max * 1000, 2), 1106: () => be(c.min * 1000, 2),
        1107: () => [Math.round(c.tmax) + 40], 1108: () => [Math.round(c.tmin) + 40], 1109: () => be(c.soc * 10, 2), '110A': () => be(992, 2),
        1120: () => be(3120, 4), 1121: () => be(2986, 4), 1122: () => c.cells.map(v => Math.round(v * 50)),
        1123: () => Array.from({ length: 24 }, (_, i) => Math.round(c.tmin + (i % 6) * 0.45) + 40),
      };
      const vcu = {
        '0104': () => be(c.speed * 100, 2), '0327': () => [(47 + 40) * 2], '0328': () => [(31 + 40) * 2], '0325': () => [(52 + 40) * 2], '0102': () => be(1382, 2), '0101': () => be(8421, 3),
      };
      // EX2 จำลอง: โครงข้อมูลเหมือนรถจริง 127 ช่อง ใช้ 104 เซลล์ของรถจำลอง
      const ex2 = {
        '4B35': () => be(c.soc * 10, 2), '4B1E': () => [c.cells.indexOf(c.max) + 1], '4B20': () => [c.cells.indexOf(c.min) + 1], 
        '4B07': () => [104], '4B1D': () => be(c.max * 1000, 2), '4B1F': () => be(c.min * 1000, 2), '4B21': () => be(c.volt * 10, 2), '4B22': () => be((c.amp + 500) * 10, 2),
        '4B23': () => [Math.round(c.tmax) + 40], '4B25': () => [Math.round(c.tmin) + 40], '4BC1': () => be(c.volt * 10, 2), DF00: () => [138], DF04: () => be(8421, 3),
        '4BEC': () => [...c.cells.flatMap(v => be(v * 1000, 2)), ...Array(46).fill(0)],
        '4BED': () => Array.from({ length: 32 }, (_, i) => (i < 18 ? Math.round(c.tmin + (i % 6) * 0.45) + 40 : 255)),
      };
      const obc = { EE1F: () => [38 + 40], EE07: () => [41 + 40] };
      const map = { '1EC6AE80': geely, '1ECA0E80': obc, 784: xpeng, '7E8': vcu, '7EA': ex2, '7EC': {}, '7EF': {}, '7EE': {} }[rx];
      if (!map) return null;
      return map[did] ? map[did]() : false;
    }
  }

  class SimTransport {
    constructor() { this.name = 'หัวอ่านจำลอง'; this.fast = true; this.rx = null; this.car = new Car(); this.delay = 12; }
    async open(onData, onClose) { this.onData = onData; this.onClose = onClose; }
    async attach() {}
    async close() {}
    async write(text) {
      const cmd = text.trim().toUpperCase();
      const out = this.reply(cmd) + '\r\r>';
      const send = () => { for (let i = 0; i < out.length; i += 20) this.onData(out.slice(i, i + 20)); };
      if (this.delay) setTimeout(send, this.delay); else Promise.resolve().then(send);
    }
    reply(cmd) {
      if (cmd === 'ATZ' || cmd === 'ATI') return 'ELM327 v1.5';
      if (cmd === 'ATRV') return '13.8V';
      if (cmd === 'ATMA') return this.p === '7' ? '1EC6AE800102030405060708' : '';
      if (cmd.startsWith('ATSP')) this.p = cmd.slice(4);
      if (cmd.startsWith('ATCP')) this.cp = cmd.slice(4);
      if (cmd.startsWith('ATSH')) this.sh = cmd.slice(4);
      if (cmd.startsWith('ATCRA')) { this.rx = cmd.slice(5); return 'OK'; }
      if (cmd.startsWith('AT')) return 'OK';
      if (/^22[0-9A-F]{5}$/.test(cmd)) cmd = cmd.slice(0, 6);
      if (!/^22[0-9A-F]{4}$/.test(cmd)) return 'NO DATA';
      if (cmd === '22F186') {
        const rx = { '1DD01635': '1EC6AE80', '1DD01650': '1ECA0E80' }[this.cp + this.sh];
        return this.p === '7' && rx ? rx + '0462F18601AAAAAA' : 'NO DATA';
      }
      if (this.p === '6' && this.sh === '7DF') this.rx = '7EA';
      const did = cmd.slice(2), data = this.car.did(this.rx, did);
      if (data === null) return 'NO DATA';
      if (data === false) return this.rx + '037F2231AAAAAAAA';
      const msg = [0x62, parseInt(did.slice(0, 2), 16), parseInt(did.slice(2), 16), ...data];
      if (msg.length <= 7) return this.rx + hex([msg.length, ...msg]);
      const lines = [this.rx + hex([0x10 | (msg.length >> 8), msg.length & 255, ...msg.slice(0, 6)])];
      for (let i = 6, n = 1; i < msg.length; i += 7, n++) {
        const part = msg.slice(i, i + 7);
        while (part.length < 7) part.push(0xaa);
        lines.push(this.rx + hex([0x20 | (n & 15), ...part]));
      }
      return lines.join('\r');
    }
  }
  const SIM_IDS = ['geely-ex2', 'geely-ex5', 'xpeng-l03', 'xpeng-g6'];
  const api = { SimTransport, SIM_IDS };
  if (typeof module !== 'undefined') module.exports = api;
  else root.SIM = api;
})(typeof window !== 'undefined' ? window : globalThis);
