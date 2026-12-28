# EV Cell Monitor

เว็บแอพดูแรงดันเซลล์ อุณหภูมิ SOC SOH กระแส และกำลังไฟของรถไฟฟ้า ผ่านหัวอ่าน OBD2 บลูทูธ (ELM327)
เป็นไฟล์เว็บล้วน ไม่มีเซิร์ฟเวอร์ ไม่ส่งข้อมูลออกจากเครื่อง และอ่านค่าอย่างเดียว

## เปิดใช้

| อุปกรณ์ | วิธีเปิด |
| --- | --- |
| Android | Chrome ผ่านที่อยู่ `https://` |
| iPhone / iPad | แอพ Bluefy ผ่านที่อยู่ `https://` (Safari และ Chrome บน iOS ไม่มี Web Bluetooth) |
| Windows / Mac | Chrome หรือ Edge ผ่าน `https://` หรือ `http://localhost` |

ลองบนคอมเครื่องนี้: รัน `python -m http.server 8321 --bind 127.0.0.1` ในโฟลเดอร์นี้ แล้วเปิด http://localhost:8321
ใช้บนมือถือ: เปิด https://aomruk123.github.io/ev-cell-monitor/

## รถที่รองรับ

| รุ่น | รายเซลล์ | ที่มาของชุดคำสั่ง |
| --- | --- | --- |
| Geely EX2 | ยังไม่มี | รถจริงตอบแบบ 11 บิต 500k จาก 7EA/7EC/7EF แต่**ยังไม่รู้รหัสของแต่ละค่า** ลองใช้ของ Geometry C อยู่ |
| XPeng L03 | ครบทุกเซลล์ ละเอียด 20 mV | ใช้ของ G6 **ยังไม่ยืนยันกับ L03** |
| Geely EX5 | เฉพาะเซลล์สูงสุด/ต่ำสุด | ผู้ใช้ทดสอบแล้ว |
| XPeng G6 | ครบทุกเซลล์ ละเอียด 20 mV | ผู้ใช้ทดสอบแล้ว |
| BYD, MG | สูงสุด/ต่ำสุดรายโมดูล | OVMS |
| Hyundai Ioniq 5/6, Kia EV6 | ครบทุกเซลล์ ละเอียด 20 mV | WiCAN |
| ORA Good Cat, Aion V | ไม่มี | WiCAN |

## โครงสร้าง

- `js/elm.js` ช่องทางบลูทูธ คิวคำสั่ง ELM327 และประกอบเฟรม ISO-TP
- `js/profiles.js` ชุดคำสั่งและสูตรของแต่ละรุ่น เพิ่มรถใหม่ที่นี่
- `js/sim.js` หัวอ่านจำลอง
- `js/diag.js` ตรวจว่าหัวอ่านคุยกับรถได้ทางไหน
- `js/app.js` หน้าจอ
- `test/run.js` ข้อทดสอบ รันด้วย `node test/run.js`

## แหล่งอ้างอิง

- [geely-ex5-obd-mqtt-gateway](https://github.com/aciseau/geely-ex5-obd-mqtt-gateway) (MIT)
- [Battery-Emulator](https://github.com/dalathegreat/Battery-Emulator) สูตรอุณหภูมิของแพลตฟอร์ม SEA และรหัสของ Geometry C
- [xpcardata](https://github.com/stevelea/xpcardata/blob/main/docs/XPENG_G6_PIDs.md) ชุดคำสั่ง XPeng G6
- [WiCAN vehicle profiles](https://github.com/meatpiHQ/wican-fw/tree/main/vehicle_profiles)
- [OVMS3](https://github.com/openvehicles/Open-Vehicle-Monitoring-System-3)
- [smart #1 log](https://www.smart-emotion.de/forum/thread/2440-abrp-obd2-pids-commands/) ข้อความจริงที่ใช้ในข้อทดสอบ
