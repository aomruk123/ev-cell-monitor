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
        // หัวอ่านรุ่นตัดทอนไม่มีคำสั่งฟัง จึงสรุปไม่ได้ว่ารถเงียบ
        out.heard[p] = lines[0] === '?' ? null : lines.filter(s => /^[0-9A-F]{5,}$/.test(s.replace(/\s/g, '')) && !/ERROR/.test(s)).length;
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
      // นับตามกล่องที่ตอบ ไม่ใช่ตามเลขที่ถาม
      const found = (bits, tx, rx) => { if (!seen.has(rx)) { seen.add(rx); out.ecus.push({ bits, tx, rx }); } };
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
          const ids = messages.filter(x => x.id !== tx && ((x.data[0] === 0x62 && x.data[1] === 0xf1) || (x.data[0] === 0x7f && x.data[1] === 0x22))).map(x => x.id);
          // หลายกล่องตอบพร้อมกัน แปลว่าคำขอไปถึงทุกกล่อง หัวอ่านไม่ได้ใช้ที่อยู่ที่สั่ง ไล่ต่อก็ได้คำตอบเดิม
          const shared = ids.length > 1;
          for (const id of ids) found(bits, shared && bits === 11 ? (parseInt(id, 16) - 8).toString(16).toUpperCase() : tx, id);
          if (shared) out.shared = true;
          if (shared && i >= 5) break;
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
    if (Object.values(r.heard).some(n => n === null)) return ['รถไม่ตอบคำถามใดเลย', 'หัวอ่านรุ่นนี้ฟังสัญญาณเฉยๆ ไม่ได้ จึงยังบอกไม่ได้ว่ารถเงียบหรือหัวอ่านส่งไม่ผ่าน ลองหัวอ่านตัวนี้กับรถคันอื่น'];
    if (total) return ['ได้ยินสัญญาณรถ แต่ส่งคำถามไม่ผ่าน', 'หัวอ่านน่าจะส่งคำขอแบบที่รถใช้ไม่ได้ ส่งไฟล์ log มาเพื่อยืนยัน'];
    return ['หัวอ่านไม่ได้ยินสัญญาณจากรถเลย', 'หัวอ่านได้ไฟเลี้ยงแต่ไม่มีข้อมูลที่ขา CAN ปกติ ลองหัวอ่านตัวนี้กับรถคันอื่น ถ้าใช้ได้ แปลว่ารถคันนี้ไม่ส่งข้อมูลทางขาที่หัวอ่านใช้'];
  }

  /* ไล่หารหัสที่กล่องตอบ โดยถามทุกกล่องพร้อมกันผ่าน 7DF
     รอบแรก: กลุ่มรหัส (สองหลักแรก) ที่รถใช้บ่อย ไล่ครบทุกรหัส
     รอบสอง: กลุ่มที่เหลือลองกลุ่มละ 16 รหัส กลุ่มไหนมีคำตอบค่อยไล่ครบ */
  const SKIP = ['F190', 'F18C']; // เลขตัวถังและเลขเครื่อง ไม่จำเป็นต้องอ่าน
  async function explore(elm, ecus, pages, say, stop, hit) {
    const rows = new Map(), more = [], t0 = Date.now();
    let asked = 0, dead = 0;
    const start = async () => {
      elm.ecuKey = null;
      await elm.setEcu({ bits: 11, tx: '7DF', rx: '7EA' });
      for (const c of ['ATAR', 'ATCF700', 'ATCM700', 'ATST19']) await elm.cmd(c);
    };
    const add = (rx, did, d) => {
      const key = rx + did;
      if (rows.has(key) || !ecus.includes(rx)) return;
      const row = { rx, did, d };
      rows.set(key, row); hit(row);
    };
    const ask = async n => {
      const did = n.toString(16).toUpperCase().padStart(4, '0');
      if (SKIP.includes(did)) return false;
      asked++;
      let raw = '';
      try { raw = await elm.cmd('22' + did, 4000); } catch (e) { if (e.code !== 'TIMEOUT') throw e; }
      const { messages, partial, status } = parseResponse(raw, 11);
      // หลุดจากระบบรถระหว่างทาง: เริ่มใหม่ ถ้ายังไม่ได้ให้เลิก
      if (status === 'BUS' || !raw) { if (++dead > 5) throw new Error('หัวอ่านหลุดจากระบบของรถระหว่างสแกน'); await start(); } else dead = 0;
      const mine = m => m.data[0] === 0x62 && m.data[1] === n >> 8 && m.data[2] === (n & 255);
      for (const m of messages.filter(mine)) add(m.id, did, m.data.slice(3));
      for (const m of partial.filter(mine)) if (ecus.includes(m.id) && !more.some(x => x.rx === m.id && x.did === did)) more.push({ rx: m.id, did });
      return messages.some(mine) || partial.some(mine);
    };
    const status = what => { if (asked % 8 === 0) say(`${what} พบ ${rows.size + more.length} รหัส ใช้ไป ${Math.floor((Date.now() - t0) / 60000)} นาที`); };
    const fetchLong = async () => {
      while (more.length && !stop()) {
        const { rx, did } = more.shift();
        say(`อ่านข้อมูลชุดยาว ${did} เหลือ ${more.length} ชุด`);
        const ecu = { bits: 11, tx: (parseInt(rx, 16) - 8).toString(16).toUpperCase(), rx };
        try { add(rx, did, await elm.readDid(ecu, did)); } catch (e) { hit({ rx, did, d: null, error: e.message }); }
      }
    };
    const whole = async (page, from) => { for (let i = from; i < 256 && !stop(); i++) { await ask(page * 256 + i); status(`กลุ่ม ${hex2(page)}xx`); } };
    elm.quiet = true;
    try {
      await start();
      for (const p of pages) { if (stop()) break; await whole(p, 0); await fetchLong(); await start(); }
      for (let p = 0; p < 256 && !stop(); p++) {
        if (pages.includes(p)) continue;
        let any = false;
        for (let i = 0; i < 16 && !stop(); i++) { any = (await ask(p * 256 + i)) || any; status(`ค้นกลุ่มอื่น ${Math.round(p / 2.56)}%`); }
        if (any) { await whole(p, 16); await fetchLong(); await start(); }
      }
      // อ่านซ้ำหนึ่งรอบ ค่าที่ขยับช่วยบอกว่ารหัสไหนเป็นกระแสหรือแรงดัน
      elm.quiet = false;
      await elm.cmd('ATST64');
      let i = 0;
      for (const r of [...rows.values()].sort((a, b) => (a.rx < b.rx ? -1 : a.rx > b.rx ? 1 : 0)).slice(0, 400)) {
        if (stop()) break;
        if (i++ % 4 === 0) say(`อ่านซ้ำเพื่อดูค่าที่เปลี่ยน ${Math.round(i / Math.min(400, rows.size) * 100)}%`);
        const ecu = { bits: 11, tx: (parseInt(r.rx, 16) - 8).toString(16).toUpperCase(), rx: r.rx };
        try { r.d2 = await elm.readDid(ecu, r.did); } catch (e) { /* ข้าม */ }
      }
      return [...rows.values()];
    } finally {
      elm.quiet = false; elm.ecuKey = null; elm.proto = null;
      try { await elm.cmd('ATAR'); await elm.cmd('ATST64'); } catch (e) { /* หลุดไปแล้ว */ }
    }
  }

  const api = { diagnose, verdict, explore, NAMES };
  if (typeof module !== 'undefined') module.exports = api;
  else root.DIAG = api;
})(typeof window !== 'undefined' ? window : globalThis);
