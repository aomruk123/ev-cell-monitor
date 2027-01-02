(function () {
  'use strict';
  const { BleTransport, SerialTransport, Elm, sleep } = window.OBD;
  const { METRICS, PROFILES, CELL_FORMATS, decodeCells, guessCells } = window.CARS;
  const { SimTransport, SIM_IDS } = window.SIM;
  const { diagnose, verdict, explore, NAMES } = window.DIAG;

  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem('evcell.' + k)) ?? d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('evcell.' + k, JSON.stringify(v)); } catch (e) { /* โหมดส่วนตัว */ } },
  };
  const fmt = (k, v) => (v === null || v === undefined ? '–' : v.toLocaleString('en-US', { minimumFractionDigits: METRICS[k][2], maximumFractionDigits: METRICS[k][2] }));
  const HISTORY = ['soc', 'kw', 'volt', 'amp', 'tmax', 'tavg', 'tmin', 'cmax', 'cmin', 'delta', 'speed', 'v12'];

  let car = PROFILES.find(p => p.id === store.get('car', 'geely-ex2')) || PROFILES[0];
  let elm = null, transport = null, demo = false, state = 'off', session = 0, conn = 0, busy = false, reading = false, wake = null;
  let S = blank(), history = [], logLines = [], scanRows = [], scanStop = false;

  let tuneMsg = '', tuneBlocked = false, tuneStop = false;
  function blank() { return { v: {}, cells: [], mods: [], temps: [], step: 1, reads: {}, bad: {}, direct: {} }; }

  /* ---------- การเชื่อมต่อ ---------- */
  function log(cmd, out) {
    logLines.push(`${new Date().toLocaleTimeString('en-GB')}  ${cmd}  ->  ${out.replace(/\n/g, ' | ')}`);
    if (logLines.length > 20000) logLines.splice(0, 1000);
  }
  function notice(html) { $('notice').hidden = !html; $('notice').innerHTML = html || ''; }

  async function connect(t) {
    if (state !== 'off') return;
    notice('');
    demo = t instanceof SimTransport;
    transport = t;
    state = 'connecting';
    const id = ++conn;
    render();
    try {
      elm = new Elm(t, log);
      await t.open(text => elm && elm.onData(text), () => lost(id));
      if (id !== conn) { await t.close(); return; }
      resetData();
      await begin(id);
    } catch (e) {
      if (id !== conn) return;
      await disconnect();
      if (e.name !== 'NotFoundError') notice(`<b>เชื่อมต่อไม่สำเร็จ</b><br>${esc(e.message)}`);
    }
  }
  async function begin(id) {
    tuneMsg = ''; tuneBlocked = false;
    await elm.init();
    if (id !== conn) return;
    state = 'on';
    try { wake = await navigator.wakeLock.request('screen'); } catch (e) { /* ไม่รองรับ */ }
    render();
    poll(++session);
  }
  async function lost(id) {
    if (id !== conn || state !== 'on') return;
    state = 'lost';
    session++;
    render();
    for (let i = 0; i < 5; i++) {
      await sleep(1500 * (i + 1));
      if (id !== conn) return;
      try { await transport.attach(); await begin(id); return; } catch (e) { /* ลองใหม่ */ }
    }
    if (id !== conn) return;
    await disconnect();
    notice('<b>หัวอ่านหลุดและต่อกลับไม่ได้</b><br>เช็กว่าหัวอ่านยังเสียบแน่นและมือถืออยู่ใกล้รถ แล้วกดเชื่อมต่ออีกครั้ง');
  }
  async function disconnect() {
    session++; conn++;
    scanStop = true;
    state = 'off';
    const t = transport;
    transport = null; elm = null;
    if (wake) { wake.release().catch(() => {}); wake = null; }
    if (t) await t.close();
    render();
  }
  function resetData() { S = blank(); history = []; scanRows = []; renderScan(); }

  /* ---------- วนอ่านค่า ---------- */
  function put(key, value) {
    if (value === null || !isFinite(value)) return false;
    const [, , , lo, hi] = METRICS[key];
    if (value < lo || value > hi) { S.bad[key] = value; return false; }
    delete S.bad[key];
    S.v[key] = value;
    return true;
  }
  const okCell = v => v >= 1.5 && v <= 4.5;

  function apply(r, d) {
    let good = false;
    for (const [k, f] of Object.entries(r.sig || {})) good = put(k, f(d)) || good;
    if (r.cells) {
      let list = r.cells(d);
      // ข้อความยาวอาจมีเฟรมหาย ใช้เฉพาะช่องที่ได้มาและไม่เกินจำนวนเซลล์จริง
      if (r.long) list = list.slice(0, S.v.cellCount).map(v => (okCell(v) ? v : undefined));
      if (list.length && (r.long ? list.some(okCell) : list.every(okCell))) {
        list.forEach((v, i) => { if (v !== undefined) S.cells[(r.at || 0) + i] = v; });
        S.step = r.step || 1;
        good = true;
      }
    }
    if (r.temps) {
      const list = r.temps(d);
      if (list.length && list.every(t => t >= -40 && t <= 90)) { S.temps = list; good = true; }
    }
    if (r.part) {
      const p = r.part(d);
      if (['min', 'max'].every(k => p[k] === undefined || okCell(p[k])) && Object.keys(p).length) {
        S.mods[r.mod] = Object.assign(S.mods[r.mod] || {}, p);
        good = true;
      }
    }
    return good;
  }
  function derive() {
    const v = S.v;
    if (v.volt !== undefined && v.amp !== undefined) v.kw = v.volt * v.amp / 1000;
    const all = S.cells.filter(x => x !== undefined);
    const vals = all.length ? all : S.mods.flatMap(m => (m ? [m.min, m.max] : [])).filter(x => x !== undefined);
    // ค่าสูงสุด/ต่ำสุดที่รถรายงานเองละเอียดกว่า ใช้ค่ารายเซลล์เฉพาะเมื่อไม่มี
    if (vals.length && !S.direct.cmax) v.cmax = Math.max(...vals);
    if (vals.length && !S.direct.cmin) v.cmin = Math.min(...vals);
    if (v.cmax !== undefined && v.cmin !== undefined && v.cmax >= v.cmin) v.delta = (v.cmax - v.cmin) * 1000;
  }
  function customRead() {
    const c = store.get('cells.' + car.id, null);
    if (!c || !car.ecus[c.ecu] || !CELL_FORMATS[c.fmt]) return [];
    return [{ ecu: c.ecu, did: c.did, every: 6, custom: true, cells: d => decodeCells(d, c.fmt, c.offset, c.count), step: c.fmt === 'u8x20' ? 20 : 1 }];
  }
  async function poll(id) {
    const custom = customRead();
    const reads = [...(custom.length ? car.reads.filter(r => !r.cells) : car.reads), ...custom];
    for (let round = 0; id === session && state === 'on'; round++) {
      let asked = 0;
      for (const ecu of Object.keys(car.ecus)) {
        for (const r of reads) {
          if (r.ecu !== ecu) continue;
          const key = r.ecu + r.did;
          const rec = S.reads[key] || (S.reads[key] = { r, fails: 0, ok: false, error: '' });
          // รหัสที่ล้มเหลวซ้ำจะถูกลองใหม่นานๆ ครั้ง ไม่ให้ถ่วงค่าที่ใช้ได้
          const every = rec.fails >= 2 ? Math.max(40, r.every) : r.every;
          if (round % every !== 0 && !(rec.fails === 1)) continue;
          while (busy && id === session) await sleep(150);
          if (id !== session || state !== 'on') return;
          asked++;
          reading = true;
          try {
            const d = r.long ? (await elm.readLong(car.ecus[r.ecu], r.did)).data : await elm.readDid(car.ecus[r.ecu], r.did);
            if (id !== session) return;
            rec.last = d;
            rec.ok = apply(r, d);
            rec.fails = rec.ok ? 0 : rec.fails + 1;
            rec.error = rec.ok ? '' : 'ค่าที่ได้อยู่นอกช่วงที่เป็นไปได้ จึงไม่นำมาแสดง';
            if (rec.ok) for (const k of Object.keys(r.sig || {})) S.direct[k] = true;
          } catch (e) {
            if (id !== session) return;
            rec.ok = false; rec.fails++; rec.error = e.message; rec.code = e.code;
            if (e.code === 'ADAPTER') { S.fatal = e.message; break; }
          } finally { reading = false; }
          derive();
          sample();
          queueRender();
        }
      }
      if (round % 10 === 0) { try { S.adapterV = await elm.voltage(); } catch (e) { /* ไม่จำเป็น */ } }
      health(round);
      if (!asked) await sleep(300);
      await sleep(demo ? 250 : 40);
    }
  }
  function health(round) {
    const recs = Object.values(S.reads);
    const any = recs.some(x => x.last);
    if (any) { if (S.warned) { S.warned = false; notice(''); } return; }
    if (round < 1 || S.warned) return;
    S.warned = true;
    notice(S.fatal
      ? `<b>หัวอ่านนี้ใช้กับ ${esc(car.name)} ไม่ได้</b><br>${esc(S.fatal)} หัวอ่าน ELM327 ราคาถูกบางตัวตัดคำสั่งส่วนนี้ออก ต้องเปลี่ยนเป็นหัวอ่านที่รองรับครบ`
      : recs.every(x => x.code === 'BUS')
        ? '<b>หัวอ่านต่อเข้าระบบของรถไม่ได้</b><br>บลูทูธและไฟเลี้ยงปกติ แต่หัวอ่านคุยกับรถไม่ได้ ถอดหัวอ่านออก 10 วินาทีแล้วเสียบใหม่ เปิดรถให้อยู่ที่ READY แล้วเชื่อมต่ออีกครั้ง ถ้ายังไม่ได้ให้กดตรวจ แอพจะหาว่ารถคันนี้คุยทางไหน<br><button data-act="diag">ตรวจการต่อกับรถ</button>'
      : car.auto ? `<b>รถไม่ตอบรหัสที่แอพรู้จัก</b><br>ถอดหัวอ่านออก 10 วินาทีแล้วเสียบใหม่ก่อน ถ้ายังไม่ได้ ให้แอพไล่หารหัสของ ${esc(car.name)} คันนี้ ทำตอนจอดนิ่งและเปิดรถไว้ที่ READY<br><button data-act="auto">หารหัสอัตโนมัติ</button>`
      : `<b>รถยังไม่ตอบคำขอ</b><br>เปิดรถให้อยู่ในสถานะพร้อมขับ (READY) แล้วรอสักครู่ ถ้ายังเงียบ ชุดคำสั่งอาจไม่ตรงกับ ${esc(car.name)} คันนี้<br><button data-go="tools">ไปหารุ่นที่ตรงกับรถ</button>`);
  }
  let lastSample = 0;
  function sample() {
    const now = Date.now();
    if (now - lastSample < 1000 || !Object.keys(S.v).length) return;
    lastSample = now;
    const row = { t: now };
    for (const k of HISTORY) if (S.v[k] !== undefined) row[k] = S.v[k];
    history.push(row);
    if (history.length > 14400) history.shift();
  }

  /* ---------- แสดงผล ---------- */
  let queued = false;
  function queueRender() {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; render(); }, 200);
  }
  const ICON = {
    good: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="#0aac23"/><path d="M5.5 10.5l3 3 6-6.5" fill="none" stroke="#fff" stroke-width="2.2"/></svg>',
    warn: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1.5L19.3 18H.7z" fill="#fbb315"/><path d="M10 7v5.2M10 14v2" stroke="#0b0b0b" stroke-width="2"/></svg>',
    crit: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 1h8l5 5v8l-5 5H6l-5-5V6z" fill="#dc3c3d"/><path d="M10 5v6M10 13.2v2.2" stroke="#fff" stroke-width="2.2"/></svg>',
  };
  const status = (k, text) => `<span class="status">${ICON[k]}${text}</span>`;
  function cellStatus() {
    const d = S.v.delta;
    if (d === undefined) return '';
    // ความละเอียด 20 mV ต่อขั้นแยกความต่างเล็กๆ ไม่ได้
    if (!S.direct.cmax && S.step >= 20 && d <= 40) return status('good', 'ไม่พบเซลล์ผิดปกติ');
    if (d <= 50) return status('good', 'เซลล์สมดุลดี');
    if (S.v.soc >= 95 || S.v.soc <= 10) return status('warn', 'วัดใหม่ที่ SOC 30–80%');
    if (d <= 120) return status('warn', 'เริ่มต่างกัน');
    return status('crit', 'ต่างกันมาก');
  }
  function tempStatus() {
    const t = S.v.tmax ?? S.v.tavg;
    if (t === undefined) return '';
    if (t >= 55) return status('crit', 'ร้อนมาก');
    if (t >= 45) return status('warn', 'ค่อนข้างร้อน');
    if ((S.v.tmin ?? t) <= 5) return status('warn', 'เย็นจัด');
    return status('good', 'ปกติ');
  }
  const trio = rows => `<div class="trio">${rows.map(([label, k, extra]) => `<div><span>${label}</span><b>${fmt(k, S.v[k])}<small>${METRICS[k][1]}</small></b>${extra ? `<em>${extra}</em>` : ''}</div>`).join('')}</div>`;

  function render() {
    const on = state === 'on' || state === 'lost';
    $('connect').textContent = state === 'off' ? 'เชื่อมต่อ' : state === 'connecting' ? 'ยกเลิก' : 'หยุด';
    $('connect').classList.toggle('primary', state === 'off');
    $('link').innerHTML = {
      off: 'ยังไม่ได้เชื่อมต่อ',
      connecting: 'กำลังเชื่อมต่อหัวอ่าน…',
      lost: 'หัวอ่านหลุด กำลังต่อใหม่…',
      on: demo ? '<b>โหมดจำลอง</b> ตัวเลขทั้งหมดเป็นค่าสมมติ ไม่ได้มาจากรถ'
        : `ต่อกับ <b>${esc(transport && transport.name)}</b>${S.adapterV ? ` ไฟที่ช่อง OBD ${S.adapterV.toFixed(1)} V` : ''}${elm && !elm.flowControl ? ' หัวอ่านนี้อาจอ่านแรงดันรายเซลล์ไม่ได้' : ''}`,
    }[state];
    $('start').hidden = on;
    $('live').hidden = !on;
    if (!on) renderStart();
    const tab = document.querySelector('.tabs [aria-selected=true]').dataset.tab;
    if (tab === 'main' && on) renderMain();
    if (tab === 'cells') renderCells();
    if (tab === 'trend') renderCharts();
    if (tab === 'tools') renderTools();
  }

  let startKey = '';
  function renderStart() {
    const key = car.id + state;
    if (startKey === key) return;
    startKey = key;
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    let warn = '';
    if (!window.isSecureContext) warn = 'เบราว์เซอร์ให้ใช้บลูทูธเฉพาะหน้าเว็บที่เปิดผ่าน https:// ตอนนี้จึงดูได้แค่โหมดจำลอง';
    else if (!BleTransport.supported) warn = ios
      ? 'Safari และ Chrome บน iPhone ต่อบลูทูธจากเว็บไม่ได้ ให้ติดตั้งแอพ Bluefy จาก App Store แล้วเปิดหน้านี้ในนั้น'
      : 'เบราว์เซอร์นี้ต่อบลูทูธไม่ได้ ให้เปิดด้วย Chrome หรือ Edge';
    const dis = state === 'off' ? '' : 'disabled';
    $('start').innerHTML = `
      <h1>ดูแรงดันเซลล์และอุณหภูมิแบตของ ${esc(car.name)}</h1>
      ${warn ? `<p>${ICON.warn.replace('<svg', '<svg width="18" height="18" style="vertical-align:-3px"')} ${warn}</p>` : ''}
      <ol>
        <li>เสียบหัวอ่านเข้าช่อง OBD2 แล้วเปิดรถให้พร้อมขับ (READY)</li>
        <li>เปิดบลูทูธของเครื่องนี้ และปิดแอพอื่นที่ต่อหัวอ่านอยู่</li>
        <li>กดเชื่อมต่อ แล้วเลือกหัวอ่าน ชื่อมักเป็น OBDII, OBDBLE หรือ V-LINK</li>
      </ol>
      <div class="row">
        <button class="primary" data-act="ble" ${dis || (BleTransport.supported ? '' : 'disabled')}>เชื่อมต่อบลูทูธ</button>
        ${SerialTransport.supported ? `<button data-act="serial" ${dis}>ต่อแบบ Classic</button>` : ''}
        <button data-act="demo" ${dis}>ดูโหมดจำลอง</button>
      </div>
      ${car.note ? `<p class="note">${esc(car.note)}</p>` : ''}
      <p class="note">แอพอ่านค่าอย่างเดียว ไม่เขียนหรือสั่งงานรถ ถอดหัวอ่านออกเมื่อเลิกใช้ เพื่อไม่ให้แบต 12V หมด</p>`;
  }

  const guess = k => (car.guess || []).includes(k);
  function renderMain() {
    const v = S.v;
    $('soc').textContent = fmt('soc', v.soc);
    $('socbar').style.width = Math.min(100, v.soc || 0) + '%';
    $('energy').textContent = v.energy !== undefined ? `เหลือ ${fmt('energy', v.energy)} kWh` : '';
    $('kw').textContent = v.kw === undefined ? '–' : fmt('kw', Math.abs(v.kw));
    $('flow').textContent = v.kw === undefined ? '' : guess('amp') ? 'ค่านี้ยังไม่ยืนยัน' : v.kw > 0.3 ? 'แบตกำลังจ่ายไฟ' : v.kw < -0.3 ? 'ไฟกำลังเข้าแบต' : 'แทบไม่ใช้ไฟ';
    $('volt').textContent = v.volt === undefined ? '' : fmt('volt', v.volt) + ' V';
    $('amp').textContent = v.amp === undefined ? '' : fmt('amp', Math.abs(v.amp)) + ' A';
    const no = k => (v[k] !== undefined ? 'เซลล์ที่ ' + v[k] : cellNo(k));
    $('cellcard').innerHTML = `<header><h2>แรงดันเซลล์</h2>${cellStatus()}</header>` + (v.cmax === undefined && v.cmin === undefined
      ? `<p class="note">${esc(pending(['cmax', 'cmin']))}</p>`
      : trio([['สูงสุด', 'cmax', no('cmaxNo')], ['ต่ำสุด', 'cmin', no('cminNo')], ['ต่างกัน', 'delta']]));
    const temps = [['สูงสุด', 'tmax'], ['เฉลี่ย', 'tavg'], ['ต่ำสุด', 'tmin']].filter(r => v[r[1]] !== undefined);
    $('tempcard').innerHTML = `<header><h2>อุณหภูมิแบต</h2>${tempStatus()}</header>` + (temps.length ? trio(temps) : `<p class="note">${esc(pending(['tmax', 'tavg', 'tmin']))}</p>`);
    const shown = ['soc', 'kw', 'volt', 'amp', 'energy', 'cmax', 'cmin', 'cmaxNo', 'cminNo', 'delta', 'tmax', 'tavg', 'tmin'];
    $('more').innerHTML = Object.keys(METRICS).filter(k => !shown.includes(k) && v[k] !== undefined)
      .map(k => `<div><dt>${METRICS[k][0]}${guess(k) ? ' (ยังไม่ยืนยัน)' : ''}</dt><dd>${fmt(k, v[k])} ${METRICS[k][1]}</dd></div>`).join('');
    $('carnote').textContent = car.note || '';
  }
  function cellNo(k) {
    const list = S.cells.filter(x => x !== undefined);
    if (!list.length || S.step >= 20) return '';
    return 'เซลล์ที่ ' + (S.cells.indexOf(k === 'cmaxNo' ? Math.max(...list) : Math.min(...list)) + 1);
  }
  function pending(keys) {
    const recs = Object.values(S.reads).filter(x => keys.some(k => (x.r.sig || {})[k]));
    if (recs.length && recs.every(x => x.fails > 0 && !x.ok)) return 'รถไม่ตอบค่านี้ หรือค่าที่ได้ไม่น่าเชื่อถือ';
    if (!car.reads.some(r => keys.some(k => (r.sig || {})[k]))) return car.cellNote || 'ยังไม่มีรหัสของรถรุ่นนี้';
    return 'กำลังอ่าน…';
  }

  function tint(dev, scale) {
    const p = Math.min(1, Math.abs(dev) / scale) * 48;
    return p < 1 ? '' : `background:color-mix(in srgb, var(${dev > 0 ? '--high' : '--s1'}) ${p.toFixed(0)}%, var(--mid))`;
  }
  let cellView = store.get('cellview', 'no'), cellHtml = '';
  $('cellviews').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    cellView = b.dataset.view;
    store.set('cellview', cellView);
    renderCells();
  });
  // ใช้หมายเลขที่รถแจ้งก่อน เพราะรายการอาจยังมาไม่ครบ
  const isTop = (i, x, hi) => (S.v.cmaxNo ? i + 1 === S.v.cmaxNo : x === hi);
  const isLow = (i, x, lo) => (S.v.cminNo ? i + 1 === S.v.cminNo : x === lo);
  function cellRows(list, avg, scale, hi, lo, mark) {
    const rows = cellView === 'low' ? [...list].sort((a, b) => a[1] - b[1] || a[0] - b[0]) : list;
    return `<ol class="celllist">${rows.map(([i, x]) => {
      const mv = Math.round((x - avg) * 1000), w = mv ? Math.min(50, Math.abs(x - avg) / scale * 50) : 0;
      const tag = mark && isTop(i, x, hi) ? '<em>สูงสุด</em>' : mark && isLow(i, x, lo) ? '<em>ต่ำสุด</em>' : '';
      return `<li><span>${i + 1}${tag}</span><span class="dev"><i class="${x > avg ? 'up' : 'down'}" style="width:${w.toFixed(1)}%"></i></span><b>${x.toFixed(S.step >= 20 ? 2 : 3)} V</b><small>${mv > 0 ? '+' : mv < 0 ? '−' : ''}${Math.abs(mv)} mV</small></li>`;
    }).join('')}</ol>`;
  }
  function renderCells() {
    const list = S.cells.map((v, i) => [i, v]).filter(x => x[1] !== undefined);
    const mods = S.mods.map((m, i) => [i, m]).filter(x => x[1]);
    const v = S.v;
    const head = v.cmax !== undefined || v.cmin !== undefined
      ? `<header class="row between"><h2>${list.length ? `แรงดันรายเซลล์ ${list.length} เซลล์` : mods.length ? `แรงดันรายโมดูล ${mods.length} โมดูล` : 'แรงดันเซลล์สูงสุดและต่ำสุด'}</h2>${cellStatus()}</header>`
        + trio([['สูงสุด', 'cmax', v.cmaxNo !== undefined ? 'เซลล์ที่ ' + v.cmaxNo : cellNo('cmaxNo')], ['ต่ำสุด', 'cmin', v.cminNo !== undefined ? 'เซลล์ที่ ' + v.cminNo : cellNo('cminNo')], ['ต่างกัน', 'delta']])
        + '<p class="note">เกณฑ์ที่ใช้: ต่างกันไม่เกิน 50 mV ถือว่าดี เกิน 120 mV ควรให้ศูนย์ตรวจ เป็นเกณฑ์คร่าวๆ แบต LFP จะต่างกันมากขึ้นเองเมื่อใกล้เต็มหรือใกล้หมด และตอนเร่งแรง ให้ดูตอนจอดนิ่งที่ 30–80%</p>'
      : '<h2>แรงดันเซลล์</h2>';
    $('cellhead').innerHTML = head;
    if (list.length && v.cellCount && list.length < v.cellCount) {
      const miss = [];
      for (let i = 0; i < v.cellCount; i++) if (S.cells[i] === undefined) { const m = miss[miss.length - 1]; if (m && m[1] === i) m[1] = i + 1; else miss.push([i + 1, i + 1]); }
      $('cellhead').innerHTML += `<p>${ICON.warn.replace('<svg', '<svg width="18" height="18" style="vertical-align:-3px"')} ได้มา ${list.length} จาก ${v.cellCount} เซลล์ ยังขาดเซลล์ที่ ${miss.map(m => (m[0] === m[1] ? m[0] : `${m[0]}–${m[1]}`)).join(', ')} เพราะหัวอ่านส่งข้อมูลชุดยาวมาไม่ครบ</p>`;
    }
    const short = list.length > 0 && v.cellCount > list.length;
    $('tunebox').hidden = !(short || busy === 'tune' || tuneMsg);
    $('tune').hidden = tuneBlocked || !(short || busy === 'tune');
    $('tune').disabled = state !== 'on' || (busy && busy !== 'tune');
    $('tune').textContent = busy === 'tune' ? 'หยุดลอง' : 'ลองอ่านเซลล์ให้ครบ';
    $('tunestate').textContent = tuneMsg || 'ใช้เวลาราวครึ่งนาที ค่าอื่นจะหยุดอัปเดตระหว่างลอง ทำตอนจอดนิ่ง';
    // เซลล์สูงสุดที่รถแจ้งต้องตรงกับช่องเดียวกันในรายการ ถ้าไม่ตรงแปลว่าลำดับอาจเพี้ยน
    const top = v.cmaxNo && S.cells[v.cmaxNo - 1];
    if (car.id === 'geely-ex2' && top && v.cmax && Math.abs(top - v.cmax) > 0.03) $('cellhead').innerHTML += '<p class="note">เซลล์สูงสุดที่รถแจ้งไม่ตรงกับรายการด้านล่าง หมายเลขเซลล์อาจคลาดเคลื่อน</p>';
    let html = '';
    $('cellviews').hidden = !list.length;
    for (const b of $('cellviews').children) b.setAttribute('aria-pressed', b.dataset.view === cellView);
    if (list.length) {
      const vals = list.map(x => x[1]), avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      const hi = Math.max(...vals), lo = Math.min(...vals), scale = Math.max(S.step >= 20 ? 0.04 : 0.01, hi - avg, avg - lo);
      const mark = hi - lo > 0.0005 && S.step < 20;
      html = `<div class="key"><span>ต่ำกว่า</span><i></i><span>สูงกว่า</span><span>ค่าเฉลี่ย ${avg.toFixed(3)} V</span></div>
        ${S.step >= 20 ? '<p class="note">รถรุ่นนี้ส่งแรงดันรายเซลล์ละเอียดขั้นละ 20 mV ต่างกันหนึ่งขั้นจึงถือว่าปกติ ส่วนต่างที่แม่นกว่าดูจากค่าสูงสุด/ต่ำสุดด้านบน</p>' : ''}
        ${cellView !== 'map' ? cellRows(list, avg, scale, hi, lo, mark) : `<div class="grid">${list.map(([i, x]) => `<div class="cell${mark && isTop(i, x, hi) ? ' hi' : mark && isLow(i, x, lo) ? ' lo' : ''}" style="${tint(x - avg, scale)}"><span>${i + 1}${mark && isTop(i, x, hi) ? '<em>สูงสุด</em>' : mark && isLow(i, x, lo) ? '<em>ต่ำสุด</em>' : ''}</span><b>${x.toFixed(S.step >= 20 ? 2 : 3)}</b></div>`).join('')}</div>`}`;
    } else if (mods.length) {
      html = `<div class="grid mods">${mods.map(([i, m]) => `<div class="cell"><span>โมดูล ${i + 1}${m.tmax !== undefined ? `<em>${m.tmax.toFixed(0)} °C</em>` : ''}</span><b>${m.min ? m.min.toFixed(3) : '–'} – ${m.max ? m.max.toFixed(3) : '–'}</b></div>`).join('')}</div>`;
    }
    if (!list.length) html += `<p>${esc(state === 'off' ? 'เชื่อมต่อรถหรือเปิดโหมดจำลองเพื่อดูค่า' : car.cellNote || cellsPending())}</p>${car.cellNote ? '<p class="note">ถ้ารถคันนี้เปิดให้อ่าน เครื่องมือสแกนอาจหารหัสเจอ แล้วหน้านี้จะแสดงครบทุกเซลล์</p><div><button data-go="tools">สแกนหารหัสรายเซลล์</button></div>' : ''}`;
    // เขียนใหม่เฉพาะเมื่อเปลี่ยน ปุ่มจะได้ไม่หายระหว่างกด
    if (html !== cellHtml) $('cellgrid').innerHTML = cellHtml = html;
    $('tempgrid').innerHTML = S.temps.length
      ? `<h2>อุณหภูมิแต่ละจุดในแบต</h2><div class="grid">${S.temps.map((t, i) => `<div class="cell"><span>จุด ${i + 1}</span><b>${t.toFixed(0)} °C</b></div>`).join('')}</div>` : '';
  }
  function cellsPending() {
    const rec = Object.values(S.reads).find(x => x.r.cells);
    return rec && rec.fails > 0 ? `อ่านแรงดันรายเซลล์ไม่ได้: ${rec.error}` : 'กำลังอ่านแรงดันรายเซลล์…';
  }

  /* ---------- กราฟ ---------- */
  const CHARTS = [
    { title: 'กำลังไฟ', unit: 'kW', keys: ['kw'], digits: 1, zero: true },
    { title: 'ส่วนต่างแรงดันเซลล์', unit: 'mV', keys: ['delta'], digits: 0, zero: true },
    { title: 'อุณหภูมิแบต', unit: '°C', keys: ['tmax', 'tmin'], names: ['สูงสุด', 'ต่ำสุด'], digits: 1 },
    { title: 'ระดับแบต', unit: '%', keys: ['soc'], digits: 1 },
  ];
  let hover = null;
  function renderCharts() {
    $('csv').disabled = !history.length;
    $('trendnote').textContent = history.length ? `เก็บมาแล้ว ${span(Date.now() - history[0].t)} ข้อมูลจะหายเมื่อปิดหน้านี้` : 'กราฟจะเริ่มเมื่อเชื่อมต่อแล้ว';
    if (history.length < 2) { $('charts').innerHTML = ''; return; }
    const step = Math.ceil(history.length / 400);
    const rows = history.filter((_, i) => i % step === 0 || i === history.length - 1);
    const W = 460, H = 170, L = 44, R = 8, T = 10, B = 22;
    const t0 = rows[0].t, t1 = rows[rows.length - 1].t;
    const x = t => L + (t - t0) / Math.max(1, t1 - t0) * (W - L - R);
    $('charts').innerHTML = CHARTS.map((c, ci) => {
      const vals = rows.flatMap(r => c.keys.map(k => r[k])).filter(n => n !== undefined);
      if (!vals.length) return '';
      let lo = Math.min(...vals), hi = Math.max(...vals);
      if (c.zero) { lo = Math.min(0, lo); hi = Math.max(0, hi); }
      const minSpan = c.unit === 'mV' ? 20 : 4;
      if (hi - lo < minSpan) { const m = (hi + lo) / 2; lo = c.zero && lo === 0 ? 0 : m - minSpan / 2; hi = lo + minSpan; }
      const raw = (hi - lo) / 3, mag = 10 ** Math.floor(Math.log10(raw)), tick = [1, 2, 5, 10].map(n => n * mag).find(n => n >= raw);
      lo = Math.floor(lo / tick + 1e-9) * tick; hi = Math.ceil(hi / tick - 1e-9) * tick;
      const y = n => T + (hi - n) / (hi - lo) * (H - T - B);
      let grid = '';
      for (let n = lo; n <= hi + tick / 2; n += tick) grid += `<line x1="${L}" x2="${W - R}" y1="${y(n)}" y2="${y(n)}" stroke="var(--line)"/><text x="${L - 6}" y="${y(n) + 4}" text-anchor="end">${+n.toFixed(2)}</text>`;
      const lines = c.keys.map((k, i) => `<polyline fill="none" stroke="var(--s${i + 1})" stroke-width="2" stroke-linejoin="round" points="${rows.filter(r => r[k] !== undefined).map(r => `${x(r.t).toFixed(1)},${y(r[k]).toFixed(1)}`).join(' ')}"/>`).join('');
      const at = hover === null ? rows[rows.length - 1] : rows[Math.round(hover * (rows.length - 1))];
      const cross = hover === null ? '' : `<line x1="${x(at.t)}" x2="${x(at.t)}" y1="${T}" y2="${H - B}" stroke="var(--ink2)"/>` + c.keys.map((k, i) => (at[k] === undefined ? '' : `<circle cx="${x(at.t)}" cy="${y(at[k])}" r="4" fill="var(--s${i + 1})" stroke="var(--page)" stroke-width="2"/>`)).join('');
      const read = c.keys.map((k, i) => (at[k] === undefined ? '' : `${c.names ? c.names[i] + ' ' : ''}${at[k].toFixed(c.digits)} ${c.unit}`)).join('  ');
      return `<div class="chart" data-c="${ci}"><header><h2>${c.title}</h2><span class="readout">${new Date(at.t).toLocaleTimeString('th-TH')}  ${read}</span></header>
        ${c.names ? `<div class="legend">${c.names.map((n, i) => `<span><i style="background:var(--s${i + 1})"></i>${n}</span>`).join('')}</div>` : ''}
        <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${c.title} ล่าสุด ${read}">${grid}${lines}${cross}<text x="${L}" y="${H - 5}">${span(t1 - t0)}ก่อน</text><text x="${W - R}" y="${H - 5}" text-anchor="end">ล่าสุด</text></svg></div>`;
    }).join('');
  }
  function span(ms) {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s} วินาที` : s < 3600 ? `${Math.floor(s / 60)} นาที` : `${Math.floor(s / 3600)} ชม. ${Math.floor(s % 3600 / 60)} นาที`;
  }
  $('charts').addEventListener('pointermove', e => {
    const svg = e.target.closest('svg');
    if (!svg) return;
    const b = svg.getBoundingClientRect();
    hover = Math.min(1, Math.max(0, ((e.clientX - b.left) / b.width * 460 - 44) / (460 - 52)));
    renderCharts();
  });
  $('charts').addEventListener('pointerleave', () => { hover = null; renderCharts(); });

  function save(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  $('csv').onclick = () => {
    const rows = [['time', ...HISTORY.map(k => `${METRICS[k][0]}${METRICS[k][1] ? ` (${METRICS[k][1]})` : ''}`)]];
    for (const r of history) rows.push([new Date(r.t).toISOString(), ...HISTORY.map(k => (r[k] === undefined ? '' : +r[k].toFixed(3)))]);
    save(`${demo ? 'demo-' : ''}${car.id}-${stamp()}.csv`, '\ufeff' + rows.map(r => r.join(',')).join('\r\n'), 'text/csv');
  };
  $('logsave').onclick = () => save(`log-${car.id}-${stamp()}.txt`, `${car.name} / ${elm ? elm.version : ''}${demo ? ' / โหมดจำลอง' : ''}\n${logLines.join('\n')}`, 'text/plain');

  /* ---------- เครื่องมือ ---------- */
  function renderTools() {
    const ready = state === 'on' && !busy;
    $('detect').disabled = !ready;
    $('diag').disabled = !(ready || busy === 'diag');
    $('diag').textContent = busy === 'diag' ? 'หยุด' : 'เริ่มตรวจ';
    $('scan').disabled = !(ready || (busy && busy === 'scan'));
    $('scan').textContent = busy === 'scan' ? 'หยุด' : 'เริ่มสแกน';
    $('scansave').hidden = !scanRows.length;
    $('autobox').hidden = !car.auto;
    $('auto').disabled = !(ready || busy === 'auto');
    $('auto').textContent = busy === 'auto' ? 'หยุดและเก็บผล' : 'หารหัสอัตโนมัติ';
    const recs = Object.values(S.reads);
    $('support').innerHTML = !recs.length ? '<p class="note">จะแสดงเมื่อเชื่อมต่อแล้ว</p>'
      : `<table><thead><tr><th>ค่า</th><th>รหัส</th><th>ผล</th></tr></thead><tbody>${recs.map(x => `<tr><td>${esc(x.r.sig ? Object.keys(x.r.sig).map(k => METRICS[k][0]).join(', ') : x.r.temps ? 'อุณหภูมิรายจุด' : x.r.part ? `โมดูล ${x.r.mod + 1}` : 'แรงดันรายเซลล์' + (x.r.custom ? ' (ตั้งเอง)' : ''))}</td><td><code>${x.r.did}</code></td><td>${x.ok ? 'อ่านได้' : esc(x.error || 'กำลังอ่าน')}</td></tr>`).join('')}</tbody></table>`;
    const log = $('log'), stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    log.textContent = logLines.slice(-150).join('\n');
    if (stick) log.scrollTop = log.scrollHeight;
  }
  let diagStop = false;
  async function runDiag() {
    if (busy === 'diag') { diagStop = true; return; }
    if (state !== 'on' || busy) return;
    if ((S.v.speed || 0) > 1 && !demo) { $('diagout').innerHTML = '<p>รถกำลังวิ่งอยู่ จอดให้นิ่งก่อนตรวจ</p>'; return; }
    const id = session;
    busy = 'diag'; diagStop = false;
    render();
    try {
      const r = await diagnose(elm, m => { $('diagout').innerHTML = `<p>${esc(m)}</p>`; }, () => diagStop || id !== session);
      const [head, body] = verdict(r);
      const rows = r.ecus.map(e => `<tr><td><code>${e.tx}</code></td><td><code>${e.rx}</code></td><td>${(e.dids || []).join(', ') || '–'}</td></tr>`).join('');
      log('ผลตรวจ', JSON.stringify(r));
      $('diagout').innerHTML = `<p><b>${esc(head)}</b><br>${esc(body)}</p>
        <p class="note">สัญญาณที่ได้ยิน: ${Object.entries(r.heard).map(([p, n]) => `${NAMES[p]} ${n === null ? 'ฟังไม่ได้' : n + ' ข้อความ'}`).join(', ')}</p>
        ${rows ? `<table><thead><tr><th>ส่งไปที่</th><th>ตอบจาก</th><th>รหัสที่อ่านได้</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
        <button data-act="savelog">บันทึกไฟล์ log</button>`;
    } catch (e) {
      $('diagout').innerHTML = `<p>ตรวจไม่สำเร็จ: ${esc(e.message)}</p>`;
    }
    busy = false;
    for (const x of Object.values(S.reads)) x.fails = 0;
    render();
  }
  $('diag').onclick = runDiag;
  $('detect').onclick = async () => {
    if (state !== 'on' || busy) return;
    busy = 'detect';
    const id = session, hits = [], tried = new Set();
    render();
    for (const p of PROFILES) {
      const ecu = p.ecus[p.probe[0]], key = ecu.tx + p.probe[1];
      if (tried.has(key)) continue;
      tried.add(key);
      $('detectout').innerHTML = `<p>กำลังลอง ${esc(p.name)}…</p>`;
      try {
        const d = await elm.readDid(ecu, p.probe[1]);
        const r = p.reads.find(q => q.ecu === p.probe[0] && q.did === p.probe[1] && q.sig && q.sig.soc);
        const soc = r ? r.sig.soc(d) : p.id === 'byd' ? d[0] : null;
        hits.push([key, soc]);
      } catch (e) { /* ไม่ใช่รุ่นนี้ */ }
      if (id !== session) break;
    }
    busy = false;
    const list = PROFILES.filter(p => hits.some(h => h[0] === p.ecus[p.probe[0]].tx + p.probe[1]));
    $('detectout').innerHTML = list.length
      ? `<p>รถตอบชุดคำสั่งเหล่านี้ เลือกรุ่นที่ SOC ตรงกับหน้าจอรถ</p><div class="row">${list.map(p => { const soc = hits.find(h => h[0] === p.ecus[p.probe[0]].tx + p.probe[1])[1]; return `<button data-car="${p.id}">${esc(p.name)}${soc !== null ? ` (SOC ${soc.toFixed(1)}%)` : ''}</button>`; }).join('')}</div>`
      : '<p>รถไม่ตอบชุดคำสั่งใดเลย เช็กว่ารถอยู่ในสถานะ READY แล้วลองใหม่ บางรุ่นปิดกั้นช่อง OBD2 ไว้</p>';
    render();
  };
  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'ble') connect(new BleTransport());
    if (b.dataset.act === 'serial') connect(new SerialTransport());
    if (b.dataset.act === 'demo') startDemo();
    if (b.dataset.act === 'diag') { showTab('tools'); if (busy !== 'diag') runDiag(); }
    if (b.dataset.act === 'auto') { showTab('tools'); $('autobox').scrollIntoView(); if (busy !== 'auto') runAuto(); }
    if (b.dataset.act === 'savelog') $('logsave').click();
    if (b.dataset.go) showTab(b.dataset.go);
    if (b.dataset.car) { setCar(b.dataset.car); showTab('main'); }
    if (b.dataset.use) openCellDialog(b.dataset.use);
  });
  function startDemo() {
    if (!SIM_IDS.includes(car.id)) { setCar('xpeng-l03'); }
    connect(new SimTransport());
  }

  const HEX4 = /^[0-9A-F]{4}$/;
  $('scan').onclick = async () => {
    if (busy === 'scan') { scanStop = true; return; }
    if (state !== 'on' || busy) return;
    const from = $('scanfrom').value.trim().toUpperCase(), to = $('scanto').value.trim().toUpperCase();
    const a = parseInt(from, 16), b = parseInt(to, 16);
    if (!HEX4.test(from) || !HEX4.test(to) || b < a) { $('scanstate').textContent = 'รหัสต้องเป็นเลขฐานสิบหก 4 หลัก และรหัสแรกต้องไม่มากกว่ารหัสสุดท้าย เช่น 4800 ถึง 49FF'; return; }
    if ((S.v.speed || 0) > 1 && !demo) { $('scanstate').textContent = 'รถกำลังวิ่งอยู่ จอดให้นิ่งก่อนสแกน'; return; }
    const ecuKey = $('scanecu').value, id = session, t0 = Date.now();
    busy = 'scan'; scanStop = false; scanRows = [];
    render(); renderScan();
    let misses = 0, n = a, why = '';
    for (; n <= b && !scanStop && id === session; n++) {
      const did = n.toString(16).toUpperCase().padStart(4, '0');
      try {
        const d = await elm.readDid(car.ecus[ecuKey], did);
        scanRows.push({ ecu: ecuKey, did, d });
        misses = 0;
        renderScan();
      } catch (e) {
        misses = e.code === 'NRC' ? 0 : misses + 1;
        if (e.code === 'ADAPTER') { why = e.message; break; }
        if (misses >= 25 && !scanRows.length) { why = 'กล่องควบคุมนี้ไม่ตอบเลย หยุดสแกนแล้ว'; break; }
      }
      const done = n - a + 1, left = (Date.now() - t0) / done * (b - n);
      $('scanstate').textContent = `ถึงรหัส ${did} พบ ${scanRows.length} รหัส เหลือราว ${span(left)}`;
    }
    busy = false;
    $('scanstate').textContent = why || `${n > b ? 'สแกนครบแล้ว' : 'หยุดแล้ว'} พบ ${scanRows.length} รหัส`;
    render(); renderScan();
  };
  $('tune').onclick = async () => {
    if (busy === 'tune') { tuneStop = true; return; }
    const r = car.reads.find(x => x.long && x.cells);
    if (state !== 'on' || busy || tuneBlocked || !r) return;
    if ((S.v.speed || 0) > 1 && !demo) { tuneMsg = 'รถกำลังวิ่งอยู่ จอดให้นิ่งก่อน'; render(); return; }
    const id = session;
    busy = 'tune'; tuneStop = false; tuneMsg = 'กำลังเริ่ม…';
    render();
    try {
      // รอให้ค่าที่กำลังอ่านอยู่จบก่อน คำสั่งจะได้ไม่ปนกัน
      while (reading && id === session) await sleep(50);
      if (id === session) {
        const { result } = await elm.tuneLong(car.ecus[r.ecu], r.did, car.probe[1], () => tuneStop || id !== session, (n, all) => { tuneMsg = `กำลังลองวิธีที่ ${n} จาก ${all}`; render(); });
        if (id === session) {
          tuneBlocked = result === 'reset' || result === 'dead';
          tuneMsg = {
            full: 'ได้ข้อมูลครบแล้ว รายการเซลล์จะขึ้นครบในไม่กี่วินาที',
            partial: 'ลองครบทุกวิธีแล้ว หัวอ่านตัวนี้ส่งข้อมูลชุดยาวได้ไม่ครบ ต้องใช้หัวอ่านรุ่นอื่นถ้าต้องการครบทุกเซลล์',
            silent: 'รถไม่ตอบค่าหลัก จึงยังไม่ลอง เปิดรถไว้ที่ READY แล้วลองใหม่',
            stopped: 'หยุดลองแล้ว',
            reset: 'หัวอ่านหยุดตอบค่าหลักระหว่างลอง แอพรีเซ็ตให้แล้วและค่าหลักกลับมา จะไม่ลองต่อในรอบนี้',
            dead: 'หัวอ่านหยุดตอบระหว่างลองและรีเซ็ตแล้วยังไม่หาย ถอดหัวอ่านออก 10 วินาที เสียบใหม่ แล้วเชื่อมต่ออีกครั้ง',
          }[result];
        }
      }
    } catch (e) { if (id === session) tuneMsg = 'หยุดกลางทาง: ' + e.message; }
    busy = false;
    for (const x of Object.values(S.reads)) x.fails = 0;
    render();
  };
  let autoStop = false;
  async function runAuto() {
    if (busy === 'auto') { autoStop = true; return; }
    if (state !== 'on' || busy || !car.auto) return;
    if ((S.v.speed || 0) > 1 && !demo) { $('autostate').textContent = 'รถกำลังวิ่งอยู่ จอดให้นิ่งก่อน'; return; }
    const id = session, keyOf = rx => Object.keys(car.ecus).find(k => car.ecus[k].rx === rx);
    const say = m => { $('autostate').textContent = m; };
    busy = 'auto'; autoStop = false; scanRows = [];
    render(); renderScan();
    try {
      await explore(elm, Object.values(car.ecus).map(e => e.rx), car.auto, say, () => autoStop || id !== session, r => {
        if (id !== session) return;
        r.ecu = keyOf(r.rx);
        if (r.d) scanRows.push(r); else log('อ่านชุดยาวไม่ได้', `${r.rx} ${r.did} ${r.error}`);
        renderScan();
      });
      say(`${autoStop ? 'หยุดแล้ว' : 'สแกนครบแล้ว'} พบ ${scanRows.length} รหัส กดบันทึกผลด้านล่างก่อนปิดหน้านี้`);
    } catch (e) { say(`หยุดกลางทาง: ${e.message} พบแล้ว ${scanRows.length} รหัส`); }
    busy = false;
    for (const x of Object.values(S.reads)) x.fails = 0;
    render(); renderScan();
  }
  $('auto').onclick = runAuto;
  const toHex = d => d.map(x => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  function renderScan() {
    $('scanout').innerHTML = scanRows.length ? `<table><thead><tr><th>รหัส</th><th>ไบต์</th><th>ข้อมูล</th></tr></thead><tbody>${scanRows.map((r, i) => {
      const g = guessCells(r.d);
      return `<tr><td><code>${r.did}</code>${r.rx ? `<br><small>${r.rx}</small>` : ''}</td><td>${r.d.length}</td><td><code>${toHex(r.d.slice(0, 48))}${r.d.length > 48 ? ' …' : ''}</code>${g ? `<br>คล้ายแรงดัน ${g.count} เซลล์ ` : ''}${r.d.length >= 8 ? `<br><button data-use="${i}">ใช้เป็นแรงดันรายเซลล์</button>` : ''}</td></tr>`;
    }).join('')}</tbody></table>` : '';
    $('scansave').hidden = !scanRows.length;
  }
  $('scansave').onclick = () => save(`scan-${car.id}-${stamp()}.csv`, 'ecu,did,length,data,data_again\r\n' + scanRows.map(r => `${r.rx || car.ecus[r.ecu].tx},${r.did},${r.d.length},${toHex(r.d)},${r.d2 ? toHex(r.d2) : ''}`).join('\r\n'), 'text/csv');

  let picked = null;
  function openCellDialog(i) {
    picked = scanRows[i];
    const g = guessCells(picked.d) || { fmt: 'u16mv', offset: 0, count: Math.floor(picked.d.length / 2) };
    $('cd-did').textContent = picked.did;
    $('cd-fmt').value = g.fmt; $('cd-off').value = g.offset; $('cd-count').value = g.count;
    previewCells();
    $('celldialog').returnValue = '';
    $('celldialog').showModal();
  }
  const dialogCells = () => ({ ecu: picked.ecu, did: picked.did, fmt: $('cd-fmt').value, offset: Math.max(0, +$('cd-off').value || 0), count: Math.min(400, Math.max(1, +$('cd-count').value || 1)) });
  function previewCells() {
    const c = dialogCells(), v = decodeCells(picked.d, c.fmt, c.offset, c.count);
    $('cd-preview').textContent = `${v.every(okCell) ? '' : 'บางค่าไม่ใช่ช่วงแรงดันเซลล์ จะไม่ถูกนำมาแสดง: '}${v.map(x => x.toFixed(3)).join('  ')}`;
  }
  for (const id of ['cd-fmt', 'cd-off', 'cd-count']) $(id).addEventListener('input', previewCells);
  $('celldialog').addEventListener('close', () => {
    if ($('celldialog').returnValue !== 'ok') return;
    store.set('cells.' + car.id, dialogCells());
    restartPoll();
    showTab('cells');
  });

  /* ---------- ทั่วไป ---------- */
  function restartPoll() {
    if (state !== 'on') return;
    session++;
    const id = session, keep = scanRows;
    resetData(); scanRows = keep; renderScan();
    // รอให้คำสั่งที่ค้างอยู่ของรอบเดิมจบก่อน
    elm.cmd('ATI').catch(() => {}).then(() => { if (id === session) poll(id); });
  }

  function setCar(id) {
    car = PROFILES.find(p => p.id === id) || PROFILES[0];
    store.set('car', car.id);
    $('car').value = car.id;
    $('scanecu').innerHTML = Object.entries(car.ecus).map(([k, e]) => `<option value="${k}">${e.label} ${e.tx}</option>`).join('');
    $('scanecu').value = car.scan[0];
    $('scanfrom').value = car.scan[1]; $('scanto').value = car.scan[2];
    notice('');
    startKey = '';
    scanRows = [];
    if (state === 'on') restartPoll(); else resetData();
    render();
  }
  function showTab(name) {
    for (const b of document.querySelectorAll('.tabs button')) {
      const on = b.dataset.tab === name;
      b.setAttribute('aria-selected', on);
      $('tab-' + b.dataset.tab).hidden = !on;
    }
    render();
  }
  $('car').innerHTML = PROFILES.map(p => `<option value="${p.id}">${p.name}</option>`).join('');
  $('car').onchange = e => { scanStop = true; setCar(e.target.value); };
  $('cd-fmt').innerHTML = Object.entries(CELL_FORMATS).map(([k, f]) => `<option value="${k}">${f.label}</option>`).join('');
  document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) showTab(b.dataset.tab); });
  $('connect').onclick = () => {
    if (state !== 'off') { notice(''); disconnect(); return; }
    if (BleTransport.supported) connect(new BleTransport());
    else { showTab('main'); notice('เบราว์เซอร์นี้ต่อบลูทูธไม่ได้ ดูวิธีแก้ด้านล่าง หรือเปิดโหมดจำลองเพื่อดูหน้าตาแอพ'); }
  };
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && state === 'on') { try { wake = await navigator.wakeLock.request('screen'); } catch (e) { /* ไม่รองรับ */ } }
  });
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

  setCar(car.id);
})();
