/* ชุดคำสั่งของรถแต่ละรุ่น
   reads: { ecu, did, every, sig, cells, mod, modBlock }
     every = อ่านทุกกี่รอบ   sig = ค่าที่ถอดได้จากไบต์ d (หลัง DID)
   ที่มาของสูตรอยู่ใน README.md */
(function (root) {
  'use strict';

  const u16 = (d, i = 0) => (i + 1 < d.length ? d[i] * 256 + d[i + 1] : null);
  const u24 = (d, i = 0) => (i + 2 < d.length ? d[i] * 65536 + d[i + 1] * 256 + d[i + 2] : null);
  const u32 = (d, i = 0) => (i + 3 < d.length ? u24(d, i) * 256 + d[i + 3] : null);
  const s16 = (d, i) => { const v = u16(d, i); return v === null ? null : v > 32767 ? v - 65536 : v; };
  const le16 = (d, i = 0) => (i + 1 < d.length ? d[i] + d[i + 1] * 256 : null);
  const u8 = (d, i = 0) => (i < d.length ? d[i] : null);
  const lin = (v, mul, add = 0) => (v === null ? null : v * mul + add);

  // ชื่อ หน่วย ทศนิยม และช่วงที่เป็นไปได้ ค่านอกช่วงถือว่าสูตรไม่ตรงกับรถ
  const METRICS = {
    soc: ['ระดับแบต (SOC)', '%', 1, 0, 100.5],
    soh: ['สุขภาพแบต (SOH)', '%', 1, 30, 120],
    volt: ['แรงดันแบตรวม', 'V', 1, 100, 1000],
    amp: ['กระแสแบต', 'A', 1, -1000, 1500],
    kw: ['กำลังไฟ', 'kW', 1, -600, 900],
    tmax: ['อุณหภูมิเซลล์สูงสุด', '°C', 1, -40, 90],
    tavg: ['อุณหภูมิแบตเฉลี่ย', '°C', 1, -40, 90],
    tmin: ['อุณหภูมิเซลล์ต่ำสุด', '°C', 1, -40, 90],
    cmax: ['แรงดันเซลล์สูงสุด', 'V', 3, 1.5, 4.5],
    cmin: ['แรงดันเซลล์ต่ำสุด', 'V', 3, 1.5, 4.5],
    cmaxNo: ['เซลล์ที่แรงดันสูงสุด', '', 0, 0, 500],
    cminNo: ['เซลล์ที่แรงดันต่ำสุด', '', 0, 0, 500],
    delta: ['ส่วนต่างเซลล์', 'mV', 0, 0, 3000],
    cellCount: ['จำนวนเซลล์', '', 0, 1, 400],
    cellSum: ['ผลรวมแรงดันเซลล์', 'V', 1, 100, 1000],
    energy: ['พลังงานคงเหลือ', 'kWh', 1, 0, 250],
    chgLimit: ['กำลังชาร์จที่รับได้', 'kW', 1, 0, 1000],
    disLimit: ['กำลังจ่ายสูงสุด', 'kW', 1, 0, 1500],
    ahIn: ['ไฟเข้าแบตสะสม', 'Ah', 0, 0, 5e6],
    ahOut: ['ไฟออกจากแบตสะสม', 'Ah', 0, 0, 5e6],
    kwhIn: ['พลังงานชาร์จสะสม', 'kWh', 0, 0, 2e6],
    kwhOut: ['พลังงานที่ใช้สะสม', 'kWh', 0, 0, 2e6],
    odo: ['เลขไมล์', 'km', 0, 0, 2e6],
    speed: ['ความเร็ว', 'km/h', 0, 0, 300],
    v12: ['แบต 12V', 'V', 1, 5, 17],
    coolant: ['น้ำหล่อเย็นแบต', '°C', 1, -40, 120],
    motorT: ['น้ำหล่อเย็นมอเตอร์', '°C', 1, -40, 200],
    invT: ['อินเวอร์เตอร์', '°C', 1, -40, 200],
    obcT: ['เครื่องชาร์จในรถ (OBC)', '°C', 0, -40, 150],
    dcdcT: ['แปลงไฟ 12V (DC-DC)', '°C', 0, -40, 150],
    rpm: ['รอบมอเตอร์', 'rpm', 0, 0, 30000],
    chargeLimitPct: ['ตั้งชาร์จไว้ที่', '%', 0, 0, 100],
  };

  const geelyEcus = {
    bms: { label: 'แบต (BECM)', bits: 29, tx: '1DD01635', rx: '1EC6AE80' },
    obc: { label: 'ชาร์จ (OBC/DC-DC)', bits: 29, tx: '1DD01650', rx: '1ECA0E80' },
  };
  const geelyReads = [
    { ecu: 'bms', did: '4802', every: 1, sig: { amp: d => lin(u16(d), 0.1, -1638.4) } },
    { ecu: 'bms', did: '4803', every: 1, sig: { volt: d => lin(u16(d), 0.01) } },
    { ecu: 'bms', did: '4801', every: 3, sig: { soc: d => lin(u16(d), 0.002) } },
    { ecu: 'bms', did: '4907', every: 2, sig: { cmaxNo: d => u8(d), cmax: d => lin(u16(d, 1), 0.001) } },
    { ecu: 'bms', did: '4908', every: 2, sig: { cminNo: d => u8(d), cmin: d => lin(u16(d, 1), 0.001) } },
    { ecu: 'bms', did: '4945', every: 4, sig: { tmax: d => lin(u16(d, 1), 0.01, -50) } },
    { ecu: 'bms', did: '491B', every: 4, sig: { tavg: d => lin(u16(d), 0.01, -50) } },
    { ecu: 'bms', did: '49A1', every: 4, sig: { tmin: d => lin(u16(d, 1), 0.01, -50) } },
    { ecu: 'bms', did: '497C', every: 8, sig: { cellSum: d => lin(u16(d), 0.01) } },
    { ecu: 'bms', did: '489C', every: 8, sig: { chgLimit: d => lin(u32(d), 1e-6) } },
    { ecu: 'bms', did: '489E', every: 8, sig: { disLimit: d => lin(u32(d), 1e-6) } },
    { ecu: 'bms', did: 'EE06', every: 60, sig: { soh: d => lin(u16(d), 0.02) } },
    { ecu: 'bms', did: 'DD02', every: 20, sig: { v12: d => lin(u8(d), 0.25) } },
    { ecu: 'bms', did: 'DD01', every: 60, sig: { odo: d => u24(d) } },
    { ecu: 'obc', did: 'EE1F', every: 30, sig: { obcT: d => lin(u8(d), 1, -40) } },
    { ecu: 'obc', did: 'EE07', every: 30, sig: { dcdcT: d => lin(u8(d), 1, -40) } },
  ];

  // EX2: จาก log และผลสแกนรถจริง 28 ธ.ค. 2026 ตอบแบบ 11 บิต จาก 7EA 7EC 7EF
  // เซลล์และหมายเลขจุดอุณหภูมิตรวจไขว้กันได้ในข้อมูลชุดเดียวกัน ส่วนค่าใน guess ยังไม่ได้เทียบกับหน้าจอรถ
  const ex2Ecus = {
    bms: { label: 'แบต (BMS)', bits: 11, tx: '7E2', rx: '7EA' },
    e4: { label: 'กล่อง 7EC', bits: 11, tx: '7E4', rx: '7EC' },
    e7: { label: 'กล่อง 7EF', bits: 11, tx: '7E7', rx: '7EF' },
    e6: { label: 'กล่อง 7EE', bits: 11, tx: '7E6', rx: '7EE' },
  };
  const ex2Reads = [
    { ecu: 'bms', did: '4B35', every: 2, sig: { soc: d => lin(u16(d), 0.1) } },
    { ecu: 'bms', did: '4B07', every: 60, sig: { cellCount: d => u8(d) } },
    { ecu: 'bms', did: '4B22', every: 1, sig: { amp: d => lin(u16(d), 0.1, -500) } },
    { ecu: 'bms', did: '4B21', every: 1, sig: { volt: d => lin(u16(d), 0.1) } },
    { ecu: 'bms', did: '4B1D', every: 2, sig: { cmax: d => lin(u16(d), 0.001) } },
    { ecu: 'bms', did: '4B1E', every: 2, sig: { cmaxNo: d => u8(d) } },
    { ecu: 'bms', did: '4B1F', every: 2, sig: { cmin: d => lin(u16(d), 0.001) } },
    { ecu: 'bms', did: '4B20', every: 2, sig: { cminNo: d => u8(d) } },
    { ecu: 'bms', did: '4BEC', every: 6, long: true, cells: d => Array.from({ length: Math.ceil(d.length / 2) }, (_, i) => (d[i * 2] === undefined || d[i * 2 + 1] === undefined ? undefined : (d[i * 2] * 256 + d[i * 2 + 1]) / 1000)) },
    { ecu: 'bms', did: '4B23', every: 6, sig: { tmax: d => lin(u8(d), 1, -40) } },
    { ecu: 'bms', did: '4B25', every: 6, sig: { tmin: d => lin(u8(d), 1, -40) } },
    { ecu: 'bms', did: '4BED', every: 15, long: true, temps: d => { const end = Array.from(d).findIndex(b => b === undefined || b === 255); return d.slice(0, end < 0 ? d.length : end).map(b => b - 40); } },
    { ecu: 'bms', did: '4BC1', every: 8, sig: { cellSum: d => lin(u16(d), 0.1) } },
    { ecu: 'bms', did: 'DF00', every: 20, sig: { v12: d => lin(u8(d), 0.1) } },
    { ecu: 'bms', did: 'DF04', every: 60, sig: { odo: d => u24(d) } },
  ];

  const xpengEcus = {
    bms: { label: 'แบต (BMS)', bits: 11, tx: '704', rx: '784' },
    vcu: { label: 'ควบคุมรถ (VCU)', bits: 11, tx: '7E0', rx: '7E8' },
  };
  const trimTail = a => { while (a.length && (a[a.length - 1] === 0 || a[a.length - 1] === 255)) a.pop(); return a; };
  const xpengReads = [
    { ecu: 'bms', did: '1103', every: 1, sig: { amp: d => lin(u16(d), 0.5, -1600) } },
    { ecu: 'bms', did: '1101', every: 1, sig: { volt: d => lin(u16(d), 0.1) } },
    { ecu: 'bms', did: '1109', every: 3, sig: { soc: d => lin(u16(d), 0.1) } },
    { ecu: 'bms', did: '1105', every: 2, sig: { cmax: d => lin(u16(d), 0.001) } },
    { ecu: 'bms', did: '1106', every: 2, sig: { cmin: d => lin(u16(d), 0.001) } },
    { ecu: 'bms', did: '1107', every: 4, sig: { tmax: d => lin(u8(d), 1, -40) } },
    { ecu: 'bms', did: '1108', every: 4, sig: { tmin: d => lin(u8(d), 1, -40) } },
    { ecu: 'bms', did: '1122', every: 6, cells: d => trimTail(d.slice()).map(b => b * 0.02), step: 20 },
    { ecu: 'bms', did: '1123', every: 12, temps: d => trimTail(d.slice()).map(b => b - 40) },
    { ecu: 'bms', did: '110A', every: 60, sig: { soh: d => lin(u16(d), 0.1) } },
    { ecu: 'bms', did: '1120', every: 60, sig: { ahIn: d => u32(d) } },
    { ecu: 'bms', did: '1121', every: 60, sig: { ahOut: d => u32(d) } },
    { ecu: 'vcu', did: '0104', every: 6, sig: { speed: d => lin(u16(d), 0.01) } },
    { ecu: 'vcu', did: '0327', every: 12, sig: { motorT: d => lin(u8(d), 0.5, -40) } },
    { ecu: 'vcu', did: '0328', every: 12, sig: { coolant: d => lin(u8(d), 0.5, -40) } },
    { ecu: 'vcu', did: '0325', every: 12, sig: { invT: d => lin(u8(d), 0.5, -40) } },
    { ecu: 'vcu', did: '0102', every: 30, sig: { v12: d => lin(u16(d), 0.01) } },
    { ecu: 'vcu', did: '0101', every: 60, sig: { odo: d => u24(d) } },
  ];

  const hex4 = n => n.toString(16).toUpperCase().padStart(4, '0');
  const bydReads = [
    { ecu: 'bms', did: '0009', every: 1, sig: { amp: d => lin(le16(d), 0.1, -500) } },
    { ecu: 'bms', did: '0008', every: 1, sig: { volt: d => le16(d) } },
    { ecu: 'bms', did: '1FFC', every: 3, sig: { soc: d => lin(le16(d), 0.01) } },
    { ecu: 'bms', did: '002D', every: 2, sig: { cmax: d => lin(le16(d), 0.001) } },
    { ecu: 'bms', did: '002B', every: 2, sig: { cmin: d => lin(le16(d), 0.001) } },
    { ecu: 'bms', did: '0031', every: 4, sig: { tmax: d => lin(u8(d), 1, -40) } },
    { ecu: 'bms', did: '0032', every: 4, sig: { tavg: d => lin(u8(d), 1, -40) } },
    { ecu: 'bms', did: '002F', every: 4, sig: { tmin: d => lin(u8(d), 1, -40) } },
    { ecu: 'bms', did: '0011', every: 60, sig: { kwhIn: d => le16(d) } },
    { ecu: 'bms', did: '0012', every: 60, sig: { kwhOut: d => le16(d) } },
  ];
  for (let i = 0; i < 10; i++) {
    bydReads.push({ ecu: 'bms', did: hex4(0x016d + i * 8), every: 12, mod: i, part: d => ({ min: lin(le16(d), 0.001) }) });
    bydReads.push({ ecu: 'bms', did: hex4(0x016f + i * 8), every: 12, mod: i, part: d => ({ max: lin(le16(d), 0.001) }) });
  }

  const mgReads = [
    { ecu: 'bms', did: 'B043', every: 1, sig: { amp: d => lin(u16(d), 0.025, -1000) } },
    { ecu: 'bms', did: 'B042', every: 1, sig: { volt: d => lin(u16(d), 0.25) } },
    { ecu: 'bms', did: 'B046', every: 3, sig: { soc: d => lin(u16(d), 0.1) } },
    { ecu: 'bms', did: 'B058', every: 2, sig: { cmax: d => lin(u16(d), 0.001) } },
    { ecu: 'bms', did: 'B059', every: 2, sig: { cmin: d => lin(u16(d), 0.001) } },
    { ecu: 'bms', did: 'B056', every: 4, sig: { tavg: d => lin(u8(d), 0.5, -40) } },
    { ecu: 'bms', did: 'B05C', every: 8, sig: { coolant: d => lin(u8(d), 0.5, -40) } },
    { ecu: 'bms', did: 'B061', every: 60, sig: { soh: d => lin(u16(d), 0.01) } },
  ];
  ['B001', 'B009', 'B011', 'B019', 'B021', 'B029', 'B0A3', 'B0AB', 'B0B3', 'B0BB', 'B0C3', 'B0CB', 'B0DB', 'B0DC', 'B0DD', 'B0DE',
    'B10E', 'B10F', 'B110', 'B111', 'B112', 'B113', 'B114', 'B115'].forEach((did, i) => mgReads.push({
    ecu: 'bms', did, every: 12, mod: i,
    part: d => (d.length < 6 ? {} : { min: u16(d) / 2000 + 1, max: u16(d, 2) / 2000 + 1, tmin: d[4] / 2 - 40, tmax: d[5] / 2 - 40 }),
  }));

  const egmpReads = [
    {
      ecu: 'bms', did: '0101', every: 1, sig: {
        amp: d => lin(s16(d, 10), 0.1), volt: d => lin(u16(d, 12), 0.1), tmax: d => u8(d, 14), tmin: d => u8(d, 15),
        cmax: d => lin(u8(d, 23), 0.02), cmaxNo: d => u8(d, 24), cmin: d => lin(u8(d, 25), 0.02), cminNo: d => u8(d, 26),
      },
    },
    { ecu: 'bms', did: '0105', every: 4, sig: { soh: d => lin(u16(d, 25), 0.1), soc: d => lin(u8(d, 31), 0.5) } },
  ];
  ['0102', '0103', '0104', '010A', '010B', '010C'].forEach((did, i) => egmpReads.push({
    ecu: 'bms', did, every: 10, at: i * 32, step: 20,
    cells: d => trimTail(d.slice(4, 36)).map(b => b * 0.02),
  }));

  // verified: 'model' = มีผู้ทดสอบกับรุ่นนี้แล้ว, 'sibling' = สูตรมาจากรถรุ่นใกล้เคียง
  const PROFILES = [
    {
      id: 'geely-ex2', name: 'Geely EX2', verified: 'sibling', ecus: ex2Ecus, reads: ex2Reads, probe: ['bms', '4B35'], scan: ['bms', '4B00', '4BFF'],
      auto: [0x4b, 0x11, 0x48, 0x49, 0xdf, 0x01, 0x10, 0x20, 0x22, 0x30, 0xb0, 0xd0, 0xdd, 0xee, 0xf1],
      guess: ['soc', 'amp', 'kw', 'volt', 'tmax', 'tmin', 'odo'],
      note: 'แรงดันเซลล์และแบต 12V ตรวจกับข้อมูลจากรถจริงแล้ว ส่วน SOC กระแส กำลังไฟ แรงดันแพ็ก อุณหภูมิ และเลขไมล์ ยังไม่ได้เทียบกับหน้าจอรถ',
    },
    {
      id: 'xpeng-l03', name: 'XPeng L03', verified: 'sibling', ecus: xpengEcus, reads: xpengReads, probe: ['bms', '1109'], scan: ['bms', '1100', '11FF'],
      note: 'ใช้สูตรจาก XPeng G6 ที่มีคนทดสอบแล้ว ยังไม่มีข้อมูลยืนยันกับ L03 ให้เทียบ SOC กับหน้าจอรถก่อนเชื่อค่าอื่น',
    },
    { id: 'geely-ex5', name: 'Geely EX5', verified: 'model', ecus: geelyEcus, reads: geelyReads, probe: ['bms', '4801'], scan: ['bms', '4800', '49FF'], cellNote: 'ชุดคำสั่งที่มีอยู่บอกได้เฉพาะเซลล์ที่แรงดันสูงสุดและต่ำสุด' },
    { id: 'xpeng-g6', name: 'XPeng G6', verified: 'model', ecus: xpengEcus, reads: xpengReads, probe: ['bms', '1109'], scan: ['bms', '1100', '11FF'] },
    {
      id: 'byd', name: 'BYD Atto 3 / Dolphin / Seal', verified: 'model', probe: ['bms', '0005'], scan: ['bms', '0000', '02FF'],
      ecus: { bms: { label: 'แบต (BMS)', bits: 11, tx: '7E7', rx: '7EF' } }, reads: bydReads,
      cellNote: 'BYD รายงานแรงดันสูงสุดและต่ำสุดของแต่ละโมดูล ไม่ใช่ทีละเซลล์',
    },
    {
      id: 'mg', name: 'MG4 / MG5 / ZS EV', verified: 'model', probe: ['bms', 'B046'], scan: ['bms', 'B000', 'B1FF'],
      ecus: { bms: { label: 'แบต (BMS)', bits: 11, tx: '7E5', rx: '7ED' } }, reads: mgReads,
      cellNote: 'MG รายงานแรงดันสูงสุดและต่ำสุดของแต่ละโมดูล ไม่ใช่ทีละเซลล์',
    },
    {
      id: 'egmp', name: 'Hyundai Ioniq 5/6, Kia EV6', verified: 'model', probe: ['bms', '0101'], scan: ['bms', '0100', '01FF'],
      ecus: { bms: { label: 'แบต (BMS)', bits: 11, tx: '7E4', rx: '7EC' } }, reads: egmpReads,
    },
    {
      id: 'ora', name: 'ORA Good Cat', verified: 'model', probe: ['vcu', 'D062'], scan: ['bms', 'D000', 'D0FF'],
      ecus: { vcu: { label: 'ควบคุมรถ (VCU)', bits: 11, tx: '78A', rx: '7CA' }, bms: { label: 'แบต (BMS)', bits: 11, tx: '78B', rx: '7CB' } },
      reads: [
        { ecu: 'vcu', did: 'D062', every: 1, sig: { soc: d => lin(u16(d), 0.1), energy: d => lin(u16(d, 2), 0.1) } },
        { ecu: 'vcu', did: 'D031', every: 4, sig: { coolant: d => lin(u16(d, 2), 0.1, -40) } },
        { ecu: 'bms', did: 'D004', every: 60, sig: { odo: d => u16(d, 1) } },
      ],
      cellNote: 'ยังไม่มีใครเผยแพร่รหัสแรงดันเซลล์ของ ORA',
    },
    {
      id: 'aion-v', name: 'GAC Aion V', verified: 'model', probe: ['bms', '1114'], scan: ['bms', '2000', '20FF'],
      ecus: { bms: { label: 'แบต (BMS)', bits: 11, tx: '7E2', rx: '7EA' } },
      reads: [
        { ecu: 'bms', did: '1404', every: 1, sig: { amp: d => lin(u16(d), 0.1, -800) } },
        { ecu: 'bms', did: '1401', every: 1, sig: { volt: d => lin(u16(d), 0.1) } },
        { ecu: 'bms', did: '1114', every: 3, sig: { soc: d => u8(d) } },
        { ecu: 'bms', did: '2024', every: 4, sig: { tmax: d => lin(u8(d), 1, -40) } },
        { ecu: 'bms', did: '2026', every: 4, sig: { tmin: d => lin(u8(d), 1, -40) } },
        { ecu: 'bms', did: '111E', every: 60, sig: { soh: d => u16(d) } },
        { ecu: 'bms', did: '1000', every: 30, sig: { v12: d => lin(u8(d), 0.1) } },
        { ecu: 'bms', did: '1400', every: 60, sig: { odo: d => u24(d) } },
      ],
      cellNote: 'ยังไม่มีรหัสแรงดันเซลล์ที่เชื่อถือได้ของ Aion V',
    },
  ];

  /* รูปแบบที่ใช้เดาว่าไบต์ชุดหนึ่งเป็นแรงดันรายเซลล์ */
  // แบบ 1 ไบต์ต้องมาก่อน: ถ้าเสมอกัน ไบต์ที่ซ้ำๆ กันคือ 1 ไบต์ต่อเซลล์
  const CELL_FORMATS = {
    u8x20: { label: '1 ไบต์, 20 mV', size: 1, read: (d, i) => d[i] * 0.02 },
    u16mv: { label: '2 ไบต์, 1 mV', size: 2, read: (d, i) => u16(d, i) / 1000 },
    le16mv: { label: '2 ไบต์กลับลำดับ, 1 mV', size: 2, read: (d, i) => le16(d, i) / 1000 },
    u16dmv: { label: '2 ไบต์, 0.1 mV', size: 2, read: (d, i) => u16(d, i) / 10000 },
  };
  function decodeCells(d, fmt, offset, count) {
    const f = CELL_FORMATS[fmt], out = [];
    for (let i = offset; i + f.size <= d.length && out.length < count; i += f.size) out.push(f.read(d, i));
    return out;
  }
  /* หาช่วงค่าติดกันอย่างน้อย 8 ค่าที่อยู่ในช่วงแรงดันเซลล์และเกาะกลุ่มกัน */
  function guessCells(d) {
    let best = null;
    for (const fmt of Object.keys(CELL_FORMATS)) {
      const f = CELL_FORMATS[fmt];
      for (let off = 0; off < Math.min(6, d.length); off++) {
        const all = decodeCells(d, fmt, off, 400);
        let n = 0, lo = 9, hi = 0;
        for (const v of all) {
          if (v < 2.5 || v > 4.3 || Math.max(hi, v) - Math.min(lo, v) > 0.3) break;
          lo = Math.min(lo, v); hi = Math.max(hi, v); n++;
        }
        if (n >= 8 && (!best || n * f.size > best.count * CELL_FORMATS[best.fmt].size)) best = { fmt, offset: off, count: n };
      }
    }
    return best;
  }

  const api = { METRICS, PROFILES, CELL_FORMATS, decodeCells, guessCells };
  if (typeof module !== 'undefined') module.exports = api;
  else root.CARS = api;
})(typeof window !== 'undefined' ? window : globalThis);
