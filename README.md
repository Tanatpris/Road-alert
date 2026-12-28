# Road Alert — Smart GPS Speed Limit Alerter (PWA)

แอปเตือนความเร็วเกินกำหนดแบบ **Eyes-free & Glanceable** สำหรับใช้ขณะขับรถ ไม่มี build step (HTML/CSS/JS ล้วน)

## ฟีเจอร์ตาม UX Rules
| กฎ | การทำงาน |
|---|---|
| Dark mode | พื้นหลัง `#000` ตลอด, ตัวเลขความเร็วใหญ่สุดกลางจอ ใช้ `tabular-nums` |
| ป้ายลิมิต | วงกลมขอบแดง พื้นขาว ตัวเลขดำ เหมือนป้ายจริง (เทา + `?` เมื่อไม่มีข้อมูล) |
| Ambient color | ปกติ = ดำ/เขียวอ่อน · ใกล้ลิมิต (≤5 km/h) = กรอบอำพัน · เกิน = พื้นแดงเข้ม (ไม่กระพริบ) |
| Two-stage audio | ใกล้ลิมิต: chime เบาๆ 1 ครั้ง · เกิน: เสียงสองโทน + เสียงพูด (Web Speech, ภาษาไทย/อังกฤษ fallback) |
| Hysteresis & cooldown | เตือนซ้ำทุก 12 วิ ถ้ายังเกิน · รีเซ็ตเมื่อลดลงต่ำกว่าลิมิต ≥4 km/h · สีมี hysteresis 2 km/h กันกระพริบ |
| One-tap start | ปุ่ม "เริ่มขับขี่" = ขอ GPS + ปลดล็อกเสียง + Screen Wake Lock ในคลิกเดียว |
| Manual fallback | ปุ่ม `60 80 90 100 120 Auto` สูง 64px |
| GPS loss | ไม่มี fix เกิน 6 วิ → แสดง `--` และ "รอสัญญาณ GPS" (ไม่ค้างค่าเดิม) |
| Simulation | ปุ่มเล็กมุมขวาบน → slider 0–160 km/h |

**Auto limit** ดึง `maxspeed` จาก OpenStreetMap (Overpass API) ของถนนที่ใกล้ที่สุด (เลือกถนนที่ตรงกับทิศทางรถก่อน) ถ้าไม่มีแท็กจะ "ประมาณ" จากประเภทถนน · ลิมิตใหม่ต้องได้ค่าเดิม 2 ครั้งติดกันจึงจะเปลี่ยน (กันค่ากระโดดตรงทางแยก/สะพานลอย)

ค่าปรับแต่งทั้งหมดอยู่ที่ `CFG` บนสุดของ [app.js](app.js)

## รันบนเครื่อง
GPS, Wake Lock และ Service Worker ต้องใช้ **HTTPS หรือ localhost**

```bash
npx serve .          # หรือ
python -m http.server 8080
```
ทดสอบบนมือถือจริง: deploy ขึ้น GitHub Pages / Netlify / Vercel (static) แล้วเปิดผ่าน HTTPS → "Add to Home Screen"

## ทดสอบ logic
```bash
node test/logic.test.js
```
