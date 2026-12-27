// node test/run.js
const assert = require('assert');
const { Elm, parseResponse } = require('../js/elm.js');
const { PROFILES, METRICS, guessCells } = require('../js/profiles.js');
const { SimTransport } = require('../js/sim.js');

const P = id => PROFILES.find(p => p.id === id);
const read = (id, did) => P(id).reads.find(r => r.did === did);
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
const after = (line, bits) => parseResponse(line, bits).messages[0].data.slice(3);

// ข้อความจริงที่เจ้าของ smart #1 (เครือ Geely) บันทึกไว้
near(read('geely-ex2', '4801').sig.soc(after('1EC6AE80056248015492', 29)), 43.3);
near(read('geely-ex2', '4802').sig.amp(after('1EC6AE8005624802401F', 29)), 3.1, 1e-6);
near(read('geely-ex2', '4803').sig.volt(after('1EC6AE8005624803999A', 29)), 393.22, 1e-6);
near(read('geely-ex2', '4945').sig.tmax(after('1EC6AE800662494510195A', 29)), 14.9, 1e-6);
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
  for (const id of ['geely-ex2', 'xpeng-l03']) {
    for (const r of P(id).reads) {
      const d = await elm.readDid(P(id).ecus[r.ecu], r.did);
      for (const [k, f] of Object.entries(r.sig || {})) {
        const v = f(d), [, , , lo, hi] = METRICS[k];
        assert.ok(v >= lo && v <= hi, `${id} ${k}=${v}`);
      }
      if (r.cells) assert.strictEqual(r.cells(d).length, 104);
    }
  }
  await assert.rejects(elm.readDid(P('xpeng-l03').ecus.bms, '11FE'), e => e.code === 'NRC');
  await assert.rejects(elm.readDid(P('byd').ecus.bms, '0005'), e => e.code === 'NO_DATA');
  await assert.rejects(elm.readDid(P('byd').ecus.bms, '2E00FF'), e => e.code === 'BAD_DID');
  // หัวอ่านเงียบ: ต้องหมดเวลา แล้วกลับมาใช้ได้
  const w = t.write; t.write = async () => {};
  const slow = elm.cmd('ATI', 50); await assert.rejects(slow, e => e.code === 'TIMEOUT');
  t.write = w; assert.ok((await elm.cmd('ATI')).includes('ELM327'));
  assert.ok(sent.every(c => /^(AT|22[0-9A-F]{4}$)/.test(c)), 'มีคำสั่งที่ไม่ใช่การอ่าน');
  console.log('ผ่านทั้งหมด');
})().catch(e => { console.error(e); process.exit(1); });
