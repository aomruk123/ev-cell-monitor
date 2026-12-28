/* ตรวจว่าหัวอ่านคุยกับรถได้ทางไหน: ฟังอย่างเดียวก่อน แล้วค่อยถามด้วยคำขออ่าน (0100 และ 22xxxx) เท่านั้น */
(function (root) {
  'use strict';
  const { parseResponse } = typeof module !== 'undefined' ? require('./elm.js') : root.OBD;
  const NAMES = { 6: '11 บิต 500k', 7: '29 บิต 500k', 8: '11 บิต 250k', 9: '29 บิต 250k' };
  const hex2 = n => n.toString(16).toUpperCase().padStart(2, '0');
  const bitsOf = p => (p % 2 ? 29 : 11);

  // กล่องที่รู้จักอยู่แล้ว ลองก่อนไล่ทั้งช่วง
  const KNOWN = [
    { bits: 29, tx: '1DD01635', rx: '1EC6AE80' }, { bits: 29, tx: '1DD01650', rx: '1ECA0E80' },
    { bits: 11, tx: '704', rx: '784' }, { bits: 11, tx: '7E2', rx: '7EA' }, { bits: 11, tx: '7E4', rx: '7EC' }, { bits: 11, tx: '7E0', rx: '7E8' },
  ];

  /* say(ข้อความ) แจ้งความคืบหน้า, stop() คืน true เมื่อต้องหยุด */
  async function diagnose(elm, say, stop, listenMs = 1500) {
    const out = { heard: {}, alive: [], ecus: [], stopped: false };
    const ask = async (cmd, t = 6000) => { try { return await elm.cmd(cmd, t); } catch (e) { if (e.code !== 'TIMEOUT') throw e; return ''; } };
    elm.ecuKey = null; elm.proto = null;
    try {
      await ask('ATRV');
      for (const p of [6, 7, 8, 9]) {
        if (stop()) { out.stopped = true; return out; }
        say(`ฟังสัญญาณรถ ${NAMES[p]}…`);
        await ask('ATAR'); await ask('ATSP' + p);
        const lines = (await elm.monitor(listenMs)).split('\n');
        out.heard[p] = lines.filter(s => /^[0-9A-F]{5,}$/.test(s.replace(/\s/g, '')) && !/ERROR/.test(s)).length;
      }
      // ถามเฉพาะความเร็วที่ได้ยิน ถ้าเงียบหมดให้ใช้ 500k ซึ่งเป็นมาตรฐานของช่อง OBD2
      const heard = [6, 7, 8, 9].filter(p => out.heard[p]);
      const slow = heard.length && heard.every(p => p >= 8);
      for (const p of slow ? [8, 9] : [6, 7]) {
        if (stop()) { out.stopped = true; return out; }
        say(`ถามรถแบบ ${NAMES[p]}…`);
        for (const bypass of [false, true]) {
          await ask('ATAR'); await ask('ATSP' + p);
          if (bypass) await ask('ATBI');
          if (p % 2) { await ask('ATCP18'); await ask('ATSHDB33F1'); } else await ask('ATSH7DF');
          const raw = await ask('0100', 12000);
          const { messages, status } = parseResponse(raw, bitsOf(p));
          if (messages.length || status === 'NO_DATA') { out.alive.push({ p, bypass, answered: messages.length > 0 }); break; }
        }
      }
      await ask('ATDPN');
      const seen = new Set();
      const found = (bits, tx, rx) => { if (!seen.has(tx)) { seen.add(tx); out.ecus.push({ bits, tx, rx }); } };
      for (const a of out.alive) {
        const bits = bitsOf(a.p);
        await ask('ATSP' + a.p);
        if (a.bypass) await ask('ATBI');
        await ask('ATST19');
        // รับคำตอบจากทุกกล่องในช่วงเลขวินิจฉัย
        await ask(bits === 29 ? 'ATCF1E000000' : 'ATCF700');
        await ask(bits === 29 ? 'ATCM1F000000' : 'ATCM700');
        const list = KNOWN.filter(k => k.bits === bits).map(k => k.tx);
        // ข้าม 7E8-7EF ซึ่งเป็นเลขที่กล่องใช้ตอบ
        for (let i = 0; i < 256; i++) {
          const tx = bits === 29 ? '1DD016' + hex2(i) : '7' + hex2(i);
          if (!list.includes(tx) && !(bits === 11 && i >= 0xe8 && i <= 0xef) && !(bits === 11 && i === 0xdf)) list.push(tx);
        }
        let cp = '';
        for (let i = 0; i < list.length; i++) {
          if (stop()) { out.stopped = true; return out; }
          const tx = list[i];
          if (i % 8 === 0) say(`หากล่องควบคุมแบบ ${NAMES[a.p]} ${Math.round(i / list.length * 100)}% พบ ${out.ecus.length} กล่อง`);
          if (bits === 29 && cp !== tx.slice(0, 2)) { cp = tx.slice(0, 2); await ask('ATCP' + cp); }
          await ask('ATSH' + (bits === 29 ? tx.slice(2) : tx));
          const { messages } = parseResponse(await ask('22F186', 3000), bits);
          const m = messages.find(x => x.id !== tx && ((x.data[0] === 0x62 && x.data[1] === 0xf1) || (x.data[0] === 0x7f && x.data[1] === 0x22)));
          if (m) found(bits, tx, m.id);
        }
      }
      await ask('ATST64');
      for (const [i, e] of out.ecus.entries()) {
        if (stop()) { out.stopped = true; return out; }
        say(`ดูข้อมูลกล่องที่ ${i + 1} จาก ${out.ecus.length}…`);
        e.dids = [];
        for (const did of ['4801', '1109', 'F187']) {
          try { await elm.readDid(e, did); e.dids.push(did); } catch (err) { if (err.code === 'ADAPTER') break; }
        }
      }
      return out;
    } finally {
      elm.ecuKey = null; elm.proto = null;
      try { await ask('ATAR'); await ask('ATST64'); } catch (e) { /* หลุดไปแล้ว */ }
    }
  }

  function verdict(r) {
    const total = Object.values(r.heard).reduce((a, b) => a + b, 0);
    if (r.stopped) return ['หยุดก่อนตรวจครบ', 'กดเริ่มตรวจอีกครั้งเพื่อตรวจให้ครบ'];
    if (r.ecus.some(e => e.tx === '1DD01635' && e.dids && e.dids.includes('4801'))) return ['กล่องแบตตอบแล้ว', 'กลับไปหน้าภาพรวม ค่าควรเริ่มขึ้น'];
    if (r.ecus.length) return [`รถตอบ ${r.ecus.length} กล่อง`, 'ต่อกับรถได้แล้ว แต่ยังไม่รู้ว่ากล่องไหนเป็นแบต ส่งไฟล์ log มาเพื่อเพิ่มชุดคำสั่งของรถคันนี้'];
    if (r.alive.length) return ['ต่อเข้าระบบรถได้ แต่ไม่มีกล่องไหนตอบ', 'รถอาจปิดกั้นคำขอผ่านช่อง OBD2 หรือใช้ที่อยู่แบบอื่น ส่งไฟล์ log มาเพื่อดูต่อ'];
    if (total) return ['ได้ยินสัญญาณรถ แต่ส่งคำถามไม่ผ่าน', 'หัวอ่านน่าจะส่งคำขอแบบที่รถใช้ไม่ได้ ส่งไฟล์ log มาเพื่อยืนยัน'];
    return ['หัวอ่านไม่ได้ยินสัญญาณจากรถเลย', 'หัวอ่านได้ไฟเลี้ยงแต่ไม่มีข้อมูลที่ขา CAN ปกติ ลองหัวอ่านตัวนี้กับรถคันอื่น ถ้าใช้ได้ แปลว่ารถคันนี้ไม่ส่งข้อมูลทางขาที่หัวอ่านใช้'];
  }

  const api = { diagnose, verdict, NAMES };
  if (typeof module !== 'undefined') module.exports = api;
  else root.DIAG = api;
})(typeof window !== 'undefined' ? window : globalThis);
