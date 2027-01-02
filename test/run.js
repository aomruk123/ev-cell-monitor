// node test/run.js
const assert = require('assert');
const { Elm, Assembler, parseResponse } = require('../js/elm.js');
const { PROFILES, METRICS, guessCells } = require('../js/profiles.js');
const { SimTransport } = require('../js/sim.js');
const { diagnose, verdict, explore } = require('../js/diag.js');

const P = id => PROFILES.find(p => p.id === id);
const read = (id, did) => P(id).reads.find(r => r.did === did);
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
const after = (line, bits) => parseResponse(line, bits).messages[0].data.slice(3);

// ข้อความจริงที่เจ้าของ smart #1 (เครือ Geely) บันทึกไว้
near(read('geely-ex5', '4801').sig.soc(after('1EC6AE80056248015492', 29)), 43.3);
near(read('geely-ex5', '4802').sig.amp(after('1EC6AE8005624802401F', 29)), 3.1, 1e-6);
near(read('geely-ex5', '4803').sig.volt(after('1EC6AE8005624803999A', 29)), 393.22, 1e-6);
near(read('geely-ex5', '4945').sig.tmax(after('1EC6AE800662494510195A', 29)), 14.9, 1e-6);
// ตัวอย่างจากเอกสาร XPeng G6
near(read('xpeng-l03', '1109').sig.soc(after('784 06 62 11 09 02 C6 00', 11)), 71);
near(read('xpeng-l03', '0104').sig.speed(after('7E8 05 62 01 04 2B C4', 11)), 112.04);

// เฟรมหาย ต้องทิ้งทั้งข้อความ
assert.deepStrictEqual(parseResponse('7841014621122A5A5A5\r78422A5A5A5A5A5A5A5', 11).messages, []);
assert.strictEqual(parseResponse('7841014621122A5A5A5', 11).status, 'INCOMPLETE');
assert.strictEqual(parseResponse('NO DATA', 11).status, 'NO_DATA');

// ตัวเดารูปแบบรายเซลล์
const mv = [0, 9]; for (let i = 0; i < 96; i++) mv.push(0x0c, 0xe0 + (i % 9));
assert.deepStrictEqual(guessCells(mv), { fmt: 'u16mv', offset: 2, count: 96 });
assert.deepStrictEqual(guessCells(Array.from({ length: 104 }, (_, i) => (i === 46 ? 0xa3 : 0xa4))), { fmt: 'u8x20', offset: 0, count: 104 });
assert.strictEqual(guessCells([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), null);

for (const p of PROFILES) {
  const seen = new Set();
  for (const r of p.reads) {
    assert.ok(p.ecus[r.ecu], p.id + r.did);
    assert.ok(/^[0-9A-F]{4}$/.test(r.did), r.did);
    assert.ok(!seen.has(r.ecu + r.did), 'ซ้ำ ' + r.did); seen.add(r.ecu + r.did);
    for (const k of Object.keys(r.sig || {})) {
      assert.ok(METRICS[k], k);
      assert.strictEqual(r.sig[k]([]), null, `${p.id} ${r.did} ข้อมูลสั้นต้องได้ null`);
    }
  }
}

(async () => {
  const t = new SimTransport(); t.delay = 0;
  const sent = [];
  const elm = new Elm(t, c => sent.push(c));
  await t.open(x => elm.onData(x), () => {});
  await elm.init();
  for (const id of ['geely-ex2', 'geely-ex5', 'xpeng-l03']) {
    for (const r of P(id).reads) {
      const d = r.long ? (await elm.readLong(P(id).ecus[r.ecu], r.did)).data : await elm.readDid(P(id).ecus[r.ecu], r.did);
      for (const [k, f] of Object.entries(r.sig || {})) {
        const v = f(d), [, , , lo, hi] = METRICS[k];
        assert.ok(v >= lo && v <= hi, `${id} ${k}=${v}`);
      }
      if (r.cells) assert.strictEqual(r.cells(d).filter(x => x > 1).length, 104);
      if (r.temps && id === 'geely-ex2') assert.strictEqual(r.temps(d).length, 18);
    }
  }
  await assert.rejects(elm.readDid(P('xpeng-l03').ecus.bms, '11FE'), e => e.code === 'NRC');
  await assert.rejects(elm.readDid({ bits: 11, tx: '710', rx: '718' }, '0005'), e => e.code === 'NO_DATA');
  await assert.rejects(elm.readDid(P('byd').ecus.bms, '2E00FF'), e => e.code === 'BAD_DID');
  // หัวอ่านเงียบ: ต้องหมดเวลา แล้วกลับมาใช้ได้
  const w = t.write; t.write = async () => {};
  const slow = elm.cmd('ATI', 50); await assert.rejects(slow, e => e.code === 'TIMEOUT');
  t.write = w; assert.ok((await elm.cmd('ATI')).includes('ELM327'));

  /* หัวอ่านรุ่นถูก v1.5: ถาม 0100 เองก่อนเมื่อเพิ่งเลือกโปรโตคอล ถ้าไม่ได้คำตอบจะขึ้น UNABLE TO CONNECT
     bi = รู้จัก ATBI, bus = โปรโตคอลที่รถใช้ (null = ขา CAN เงียบ) */
  class Clone extends SimTransport {
    constructor(o) { super(); Object.assign(this, { delay: 0, active: false, p: 0, sh: '', cp: '', all: false }, o); }
    reply(c) {
      if (c === '') return '';
      if (c.startsWith('ATSP')) { this.p = +c.slice(4); this.active = false; return 'OK'; }
      if (c === 'ATBI') { if (!this.bi) return '?'; this.active = true; return 'OK'; }
      if (c === 'ATAR') { this.rx = null; this.all = false; return 'OK'; }
      if (c.startsWith('ATCM')) { this.all = true; return 'OK'; }
      if (c.startsWith('ATCP')) { this.cp = c.slice(4); return 'OK'; }
      if (c.startsWith('ATSH')) { this.sh = c.slice(4); return 'OK'; }
      if (c === 'ATMA') return this.chat && this.p === this.bus ? '1EC6AE800102030405060708\r1EC6AE800102030405060708' : '';
      if (c.startsWith('AT')) return super.reply(c);
      const ok = this.p === this.bus;
      if (!this.active) { if (!ok || this.rx) return 'UNABLE TO CONNECT'; this.active = true; }
      if (!ok) return 'CAN ERROR';
      const rx = this.cp + this.sh === '1DD01635' ? '1EC6AE80' : null;
      if (c === '0100' || !rx || !(this.all || this.rx === rx)) return 'NO DATA';
      if (c === '22F186') return rx + '0462F18601000000';
      this.rx = rx; return super.reply(c);
    }
  }
  const open = async o => { const c = new Clone(o), e = new Elm(c, x => sent.push(x)); await c.open(x => e.onData(x), () => {}); await e.init(); return e; };
  const bms = P('geely-ex5').ecus.bms, obc = P('geely-ex5').ecus.obc;
  for (const bi of [true, false]) {
    const e = await open({ bi, bus: 7 });
    assert.strictEqual((await e.readDid(bms, '4801')).length, 2, 'bi=' + bi);
    assert.strictEqual(e.wake, !bi);
    await assert.rejects(e.readDid(obc, 'EE1F'), x => x.code === 'NO_DATA');
    assert.strictEqual((await e.readDid(bms, '4803')).length, 2);
  }
  const dead = await open({ bi: true, bus: null });
  await assert.rejects(dead.readDid(bms, '4801'), x => x.code === 'BUS');
  let r = await diagnose(dead, () => {}, () => false, 50);
  assert.ok(!r.alive.length && !r.ecus.length); assert.ok(verdict(r)[0].includes('ไม่ได้ยิน'));
  const live = await open({ bi: false, bus: 7, chat: true });
  r = await diagnose(live, () => {}, () => false, 50);
  assert.deepStrictEqual(r.ecus.map(x => [x.tx, x.rx, x.dids[0]]), [['1DD01635', '1EC6AE80', '4801']]);
  assert.strictEqual(r.heard[7], 2);
  assert.strictEqual((await live.readDid(bms, '4801')).length, 2);
  r = await diagnose(live, () => {}, () => true, 50); assert.ok(r.stopped);

  /* หัวอ่านกับ Geely EX2 ตัวจริง ตาม log 28 ธ.ค. 2026: รับ ATSH แต่คำขอไปถึงทุกกล่อง, ไม่มี ATMA, 29 บิตได้ CAN ERROR */
  class Ex2 extends SimTransport {
    constructor() { super(); this.delay = 0; }
    reply(c) {
      if (c === 'ATMA') return '?';
      if (/^(ATCF|ATCM|ATST)/.test(c)) return 'OK';
      if (c.startsWith('AT')) { if (c.startsWith('ATFCSH')) this.fc = c.slice(6); return super.reply(c); }
      if (this.p !== '6') return 'CAN ERROR';
      if (c === '0100') return '7EE06410080000000AA';
      if (c === '22F186') return '7EF0462F18601AAAAAA\r7EC0462F18601AAAAAA\r7EA0462F18601AAAAAA';
      if (c === '22F187') return '7EF100D62F187363630\r7EC100D62F187363630\r7EA100D62F187363630' + (this.fc === '7E7' ? '\r7EF2138333830353234' : '');
      this.rx = '7EA';
      const r = super.reply(c);
      if (r.includes('\r') && !this.full) return r.split('\r').slice(0, 5).join('\r');
      if (/7F22/.test(r)) return 'NO DATA';
      return r.includes('\r') && this.fc !== '7E2' ? r.split('\r')[0] : r;
    }
  }
  const ec = new Ex2(), ex = new Elm(ec, x => sent.push(x));
  await ec.open(x => ex.onData(x), () => {}); await ex.init();
  r = await diagnose(ex, () => {}, () => false, 50);
  assert.deepStrictEqual(r.ecus.map(x => x.tx + x.rx).sort(), ['7E27EA', '7E47EC', '7E77EF']);
  assert.ok(r.shared && verdict(r)[0].includes('3 กล่อง'));
  const hits = await explore(ex, ['7EA', '7EC', '7EF', '7EE'], [0x4b], () => {}, () => false, () => {});
  assert.ok(['4B1E', '4B20', '4B35', '4BC1'].every(d => hits.some(h => h.rx === '7EA' && h.did === d)));
  assert.ok(!hits.some(h => h.did === '4BEC'), 'ชุดที่ไม่ครบต้องไม่ถูกเก็บเป็นชุดเต็ม');

  // ข้อความจริงจาก EX2 คันของผู้ใช้
  const raw = '7EA1101624BEC0D340D\r7EA21330D160D340D32\r7EA220D330D220D210D\r7EA23280D2D0D2D0D2F\r7EA240D150D370D1E0D';
  const as = new Assembler('7EA', 0x4b, 0xec); as.feed(raw);
  const cells = read('geely-ex2', '4BEC').cells(Array.from(as.bytes).slice(3));
  assert.deepStrictEqual(cells.slice(0, 15), [3.38, 3.379, 3.35, 3.38, 3.378, 3.379, 3.362, 3.361, 3.368, 3.373, 3.373, 3.375, 3.349, 3.383, 3.358]);
  assert.ok(cells[15] === undefined && !as.complete && as.len === 257);
  as.feed('7EA260D010D020D030D'); // เฟรม 25 หาย: ช่องต้องไม่เลื่อน
  const b25 = Array.from(as.bytes).slice(3); assert.strictEqual(b25[3 + 7 * 4], undefined); assert.strictEqual(b25[3 + 7 * 5], 0x0d);
  const tb = new Assembler('7EA', 0x4b, 0xed); tb.feed('7EA1023624BED3E3E3D\r7EA213D3E3F3E3E3D3D\r7EA223E3E3E3D3D3D3E\r7EA233EFFFFFFFFFFFF\r7EA24FFFFFFFFFFFFFF');
  const tl = read('geely-ex2', '4BED').temps(Array.from(tb.bytes).slice(3));
  assert.ok(tl.length === 18 && tl[5] === 23 && tl[2] === 21, 'จุดร้อนสุด 6 เย็นสุด 3 ตามที่รถแจ้ง');
  near(read('geely-ex2', '4B1D').sig.cmax([0x0d, 0x8c]), 3.468); near(read('geely-ex2', '4B22').sig.amp([0x13, 0x8b]), 0.3, 1e-6);

  // แบบไม่แสดงเลขกล่อง
  const h0 = new Assembler('7EA', 0x4b, 0xed); h0.feed('023\r0:624BED3E3E3D\r1:3D3E3F3E3E3D3D\r2:3E3E3E3D3D3D3E\r3:3EFFFFFFFFFFFF\r4:FFFFFFFFFFFFFF\r5:FFAAAAAAAAAAAA');
  assert.ok(h0.complete && h0.len === 35 && h0.bytes[8] === 0x3f);

  /* หัวอ่านที่ตัดข้อความยาวเหลือ 5 เฟรม ปลดได้ด้วยวิธีเดียวตาม kind */
  class Cut extends SimTransport {
    constructor(kind) { super(); Object.assign(this, { delay: 0, kind, fc: '300000', on: {}, q: [] }); }
    reply(c) {
      if (c.startsWith('ATFCSD')) { this.fc = c.slice(6); return 'OK'; }
      if (c === 'ATZ' && this.kind === 'jam') this.jam = false;
      if (c === 'ATSTFF' && /^jam/.test(this.kind)) this.jam = true; // ค้างจนรีเซ็ต หรือจนถอดปลั๊ก
      if (c === 'AT SH 7E2') { this.solo = true; return 'OK'; }
      if (/^ATSH/.test(c)) this.solo = false;
      if (/^AT(AL|NL|H[01]|STFF|ST64)$/.test(c)) { this.on[c.slice(0, 3)] = c; return 'OK'; }
      if (c.startsWith('AT')) return super.reply(c);
      const fcOk = this.solo && this.kind === 'block';
      if (this.jam) return 'CAN ERROR';
      if (c === '0100') return 'NO DATA';
      if (c === '22F186') return fcOk ? '7EA0462F18601AAAAAA' : '7EF0462F18601AAAAAA\r7EA0462F18601AAAAAA';
      if (c === '3004000000000000') return fcOk ? this.q.splice(0, 4).join('\r') || 'NO DATA' : 'NO DATA';
      this.rx = '7EA';
      let l = super.reply(c).split('\r');
      const free = { plain: true, long: this.on.ATA === 'ATAL', nohead: this.on.ATH === 'ATH0', wait: this.on.ATS === 'ATSTFF', gap10: this.fc === '30000A' }[this.kind];
      if (l.length > 5 && !free) { this.q = l.slice(5); l = l.slice(0, 5); }
      if (this.on.ATH === 'ATH0') l = l.length < 2 ? [l[0].slice(5)] : [l[0].slice(4, 7), ...l.map((x, i) => (i % 16).toString(16) + ':' + x.slice(i ? 5 : 7))];
      return l.join('\r');
    }
  }
  const tryKind = async kind => {
    const mine = [], t2 = new Cut(kind), e = new Elm(t2, x => { sent.push(x); mine.push(x); }), b = P('geely-ex2').ecus.bms;
    await t2.open(x => e.onData(x), () => {}); await e.init();
    const cellsOf = g => read('geely-ex2', '4BEC').cells(g.data).filter(v => v > 1);
    // อ่านปกติต้องไม่ลองวิธีอื่นเอง
    const n0 = mine.length, first = await e.readLong(b, '4BEC');
    assert.strictEqual(cellsOf(first).length, kind === 'plain' ? 104 : 15);
    assert.ok(!mine.slice(n0).some(c => /^(วิธี|ATAL|ATCAF0|ATH0|ATAT0)/.test(c)), kind);
    const { result } = await e.tuneLong(b, '4BEC', '4B35');
    assert.strictEqual(result, { none: 'partial', jam: 'reset', 'jam-hard': 'dead' }[kind] || 'full', kind);
    if (kind === 'jam-hard') return;
    const got = await e.readLong(b, '4BEC'), cs = cellsOf(got);
    if (result !== 'full') { assert.ok(!got.complete && cs.length === 15); assert.ok(result !== 'reset' || e.longMode === null); } else {
      assert.strictEqual(e.longMode.name, kind); assert.ok(got.complete); assert.strictEqual(cs.length, 104);
      assert.strictEqual(cs.indexOf(Math.min(...cs)), 46, 'ลำดับเซลล์ต้องไม่เลื่อน');
      assert.ok((await e.readLong(b, '4BED')).complete);
    }
    // อ่านค่าปกติต้องใช้ได้หลังเปลี่ยนวิธีไปมา
    assert.strictEqual((await e.readDid(b, '4B35')).length, 2, kind);
  };
  await Promise.all(['plain', 'long', 'nohead', 'wait', 'gap10', 'block', 'none', 'jam', 'jam-hard'].map(tryKind));

  assert.ok(!sent.some(c => /^AT(PB|SPB|PP|D$)/.test(c)), 'ห้ามเปลี่ยนโปรโตคอลหรือค่าถาวรของหัวอ่าน');
  assert.ok(sent.every(c => /^(AT|0100$|22[0-9A-F]{4}$|3004000000000000$|วิธี )/.test(c)), 'มีคำสั่งที่ไม่ใช่การอ่าน');
  console.log('ผ่านทั้งหมด');
})().catch(e => { console.error(e); process.exit(1); });
