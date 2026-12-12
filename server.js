require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec } = require('child_process');
const express = require('express');
const { WebSocketServer } = require('ws');
const store = require('./store');
const { buildQrPdf } = require('./lib/qrpdf');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const TABLET_TOKEN = process.env.TABLET_TOKEN || '';
const TABLET_COUNT = parseInt(process.env.TABLET_COUNT || '10', 10);
// 같은 코드를 v1/v2/v3처럼 여러 개 독립 배포할 때, 화면에서 어느 버전인지
// 구분할 수 있도록 표시하는 이름 (예: "V1"). 비워두면 아무것도 표시하지 않는다.
const INSTANCE_NAME = process.env.INSTANCE_NAME || '';

// 절대 사라지면 안 되는 "영구 게스트 코드".
// Render 무료 서버는 잠들었다 깨거나(수면 모드) 재배포되면 디스크가 초기화되어
// UI로 만든 게스트 코드가 사라진다. 그래서 항상 유지돼야 하는 코드는 환경변수로 관리한다.
// 형식: "코드" 또는 "코드:bg"(배경 변경 허용)를 쉼표로 구분.
//   예) GUEST_CODES=246810,135790:bg
// 이 코드들은 만료되지 않고, UI에서 삭제해도 사라지지 않는다.
const permanentGuests = String(process.env.GUEST_CODES || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((entry) => {
    const [rawCode, flag] = entry.split(':');
    return { code: (rawCode || '').trim(), canBackground: (flag || '').trim().toLowerCase() === 'bg', permanent: true };
  })
  .filter((g) => /^\d{4,8}$/.test(g.code));

if (!ADMIN_PASSWORD || !TABLET_TOKEN) {
  console.error('ADMIN_PASSWORD / TABLET_TOKEN 이 설정되지 않았습니다. .env 파일을 확인하세요 (.env.example 참고).');
  process.exit(1);
}

const DATA_DIR = path.join(__dirname, 'data', 'signatures');
fs.mkdirSync(DATA_DIR, { recursive: true });

// 게스트(임시) 비밀번호: 관리자가 접속 기간을 정해 발급한다. 이 비번으로는
// 실시간 모니터링만 볼 수 있고, 다운로드/관리 기능은 관리자 전용이다.
const GUESTS_FILE = path.join(__dirname, 'data', 'guests.json');
const MAX_GUESTS = 5;
let guests = []; // [{ code, label, expiresAt }]
try {
  if (fs.existsSync(GUESTS_FILE)) {
    const arr = JSON.parse(fs.readFileSync(GUESTS_FILE, 'utf8'));
    if (Array.isArray(arr)) guests = arr;
  }
} catch {
  guests = [];
}
// 관리자가 "닫은"(비활성화한) 코드들. 관리자 비번을 제외한 어떤 코드든 여기 있으면
// 접속이 막힌다. 다시 "열면" 제거된다. 영구 저장소가 있으면 재시작에도 유지된다.
let disabledCodes = new Set();
// 접속 기록(메모리 캐시). 최신이 앞. [{ at, kind, label, event }]
let connLog = [];
const CONN_LOG_CAP = 500;
const connLogThrottle = new Map(); // label+event -> 마지막 기록 시각(잦은 재접속 로그 억제)

function pruneGuests() {
  const now = Date.now();
  const before = guests.length;
  guests = guests.filter((g) => g.expiresAt > now);
  if (guests.length !== before) persistGuests();
}
function saveGuests() {
  try {
    fs.writeFileSync(GUESTS_FILE, JSON.stringify(guests));
  } catch {
    // 디스크 저장 실패해도 메모리에는 남아있으므로 계속 동작한다.
  }
}
// 게스트 목록을 파일(폴백)과 영구 저장소(있으면) 양쪽에 저장한다.
function persistGuests() {
  saveGuests();
  if (store.enabled) store.setJSON('guests', guests);
}
function persistDisabled() {
  if (store.enabled) store.setJSON('disabled', [...disabledCodes]);
}
function isDisabled(code) {
  return disabledCodes.has(code);
}
// 접속 기록 한 건을 남긴다. 같은 내용이 짧은 시간에 반복되면(재접속) 건너뛴다.
function recordConn(kind, label, event) {
  const key = label + '|' + event;
  const now = Date.now();
  const last = connLogThrottle.get(key) || 0;
  if (now - last < 30000) return; // 30초 내 동일 기록은 생략
  connLogThrottle.set(key, now);
  const entry = { at: now, kind, label, event };
  connLog.unshift(entry);
  if (connLog.length > CONN_LOG_CAP) connLog.length = CONN_LOG_CAP;
  if (store.enabled) store.pushLog(entry, CONN_LOG_CAP);
}

// 영구 저장소가 설정돼 있으면, 시작 시 게스트/닫힌 코드/접속 기록을 복원한다.
if (store.enabled) {
  (async () => {
    const g = await store.getJSON('guests', null);
    if (Array.isArray(g)) guests = g;
    const d = await store.getJSON('disabled', null);
    if (Array.isArray(d)) disabledCodes = new Set(d);
    const log = await store.getLog(200);
    if (Array.isArray(log) && log.length) connLog = log;
    console.log('[store] 영구 저장소(Upstash) 연결됨 - 데이터 복원 완료');
  })().catch((e) => console.error('[store] 복원 실패:', e.message));
} else {
  console.log('[store] 영구 저장소 미설정 - 메모리/파일로 동작 (수면 시 접속기록·닫힘상태 초기화)');
}
function generateGuestCode() {
  // 입력하기 쉬운 6자리 숫자 코드. 관리자 비번/기존 게스트/영구 코드와 겹치지 않게 한다.
  for (let i = 0; i < 50; i++) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (code !== ADMIN_PASSWORD && !guests.some((g) => g.code === code) && !permanentGuests.some((g) => g.code === code)) return code;
  }
  return String(Date.now()).slice(-6);
}
// 모니터링을 볼 수 있는 비밀번호인지 (관리자 또는 영구/유효한 게스트). "닫힌" 코드는 제외.
function isValidViewer(password) {
  if (timingSafeEqual(password || '', ADMIN_PASSWORD)) return true;
  if (permanentGuests.some((g) => !isDisabled(g.code) && timingSafeEqual(password || '', g.code))) return true;
  pruneGuests();
  return guests.some((g) => !isDisabled(g.code) && timingSafeEqual(password || '', g.code));
}
// 배경 이미지를 바꿀 수 있는 비밀번호인지 (관리자 또는 "배경 변경 허용" 영구/게스트). "닫힌" 코드는 제외.
function isBackgroundEditor(password) {
  if (timingSafeEqual(password || '', ADMIN_PASSWORD)) return true;
  if (permanentGuests.some((g) => g.canBackground && !isDisabled(g.code) && timingSafeEqual(password || '', g.code))) return true;
  pruneGuests();
  return guests.some((g) => g.canBackground && !isDisabled(g.code) && timingSafeEqual(password || '', g.code));
}

// 태블릿 서명 화면에 깔리는 배경 이미지(브랜딩 프레임). 태블릿마다 서로 다른
// 배경을 둘 수 있도록 태블릿 번호별로 저장한다.
const BG_DIR = path.join(__dirname, 'data', 'backgrounds');
fs.mkdirSync(BG_DIR, { recursive: true });
const backgrounds = new Map(); // id -> { buffer, mime, version }

function bgBinPath(id) {
  return path.join(BG_DIR, `bg-${id}.bin`);
}
function bgMetaPath(id) {
  return path.join(BG_DIR, `bg-${id}.json`);
}

// 서버 재시작 후에도(디스크가 남아있다면) 각 태블릿 배경을 복원한다.
for (let id = 1; id <= 200; id++) {
  try {
    if (fs.existsSync(bgBinPath(id)) && fs.existsSync(bgMetaPath(id))) {
      const buffer = fs.readFileSync(bgBinPath(id));
      const meta = JSON.parse(fs.readFileSync(bgMetaPath(id), 'utf8'));
      backgrounds.set(id, { buffer, mime: meta.mime || 'image/png', version: meta.version || 1 });
    }
  } catch {
    // 개별 파일 손상은 무시하고 계속.
  }
}

function bgVersion(id) {
  const b = backgrounds.get(id);
  return b ? b.version : 0;
}
function hasBg(id) {
  return backgrounds.has(id);
}

function getLanIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}
const LAN_IP = getLanIp();

const app = express();
// 배경 이미지 업로드용. 이미지를 data URL(문자열)로 받으므로 넉넉한 상한을 둔다.
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (req, res) => {
  res.json({ tabletCount: TABLET_COUNT, instanceName: INSTANCE_NAME });
});

// 통합 대시보드(dashboard.html)에서 여러 버전의 접속 현황을 한 화면에 모으기 위한 API.
// 다른 버전(다른 도메인)에서도 조회할 수 있도록 CORS를 허용하고, 비밀번호로 보호한다.
app.get('/api/status', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  const onlineIds = [...tablets.keys()].sort((a, b) => a - b);
  res.set('Cache-Control', 'no-store');
  res.json({
    instanceName: INSTANCE_NAME,
    tabletCount: TABLET_COUNT,
    online: onlineIds.length,
    onlineIds,
    // 휴대폰 상태 페이지(status.html)용 상세. 기존 화면은 위의 값만 써도 그대로 동작한다.
    serverTime: Date.now(),
    viewers: monitors.size,
    tablets: tabletStatusList(),
  });
});

// 휴대폰↔서버 왕복 시간을 재는 용도. 아무 것도 담지 않는 짧은 응답이라 비밀번이 필요 없다.
app.get('/api/ping', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store');
  res.json({ t: Date.now() });
});

// "지금 측정" 버튼용. 모든 태블릿에 시각을 실은 ping 을 보내고
// 답이 돌아올 시간을 잠깐 기다렸다가 새 측정값을 돌려준다.
app.get('/api/ping-now', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  const sentAt = Date.now();
  tablets.forEach((t) => {
    try {
      if (t.ws.readyState === t.ws.OPEN) t.ws.ping(String(sentAt));
    } catch {}
  });
  setTimeout(() => {
    res.set('Cache-Control', 'no-store');
    res.json({
      instanceName: INSTANCE_NAME,
      tabletCount: TABLET_COUNT,
      online: tablets.size,
      onlineIds: [...tablets.keys()].sort((a, b) => a - b),
      serverTime: Date.now(),
      viewers: monitors.size,
      tablets: tabletStatusList(),
    });
  }, 1200);
});

// /links.html에서 태블릿/모니터 QR코드를 만들 때 사용.
// 브라우저가 실제로 접속한 주소(로컬 IP든, 클라우드 도메인이든)를 그대로 base로 사용해
// 로컬 네트워크 배포와 클라우드 배포 모두에서 올바른 QR코드가 만들어지도록 한다.
app.get('/api/host-info', (req, res) => {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const protocol = forwardedProto ? forwardedProto.split(',')[0].trim() : req.protocol;
  const host = req.get('host');
  res.json({ base: `${protocol}://${host}`, tabletCount: TABLET_COUNT, tabletToken: TABLET_TOKEN, instanceName: INSTANCE_NAME });
});

// 태블릿 연결 QR을 PDF 한 개로 내려준다. 태블릿 1대당 1페이지.
// 휴대폰에 넣어 다니면서 현장에서 바로 열어 태블릿으로 스캔하기 위한 것이다.
// QR 내용은 "지금 접속한 주소"를 기준으로 만들어지므로, 반드시 이 PC의
// 네트워크 주소(http://192.168...)로 접속한 상태에서 받아야 한다.
app.get('/api/qr-pdf', (req, res) => {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const protocol = forwardedProto ? forwardedProto.split(',')[0].trim() : req.protocol;
  const host = req.get('host');
  const base = `${protocol}://${host}`;
  try {
    const pdf = buildQrPdf({
      base,
      tabletToken: TABLET_TOKEN,
      tabletCount: TABLET_COUNT,
      instanceName: INSTANCE_NAME,
    });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="tablet-qr-${stamp}.pdf"`);
    res.end(pdf);
  } catch (e) {
    console.error('[QR PDF] 생성 실패:', e.message);
    res.status(500).json({ error: 'PDF를 만들지 못했습니다.' });
  }
});

const STAGE_DIR = path.join(__dirname, 'data', 'stages');
fs.mkdirSync(STAGE_DIR, { recursive: true });

// 크로마키 무대 화면을 통째로 찍어 저장한다.
// 배경 위에 서명 여러 개가 올라간 "최종 송출 화면 그대로"가 한 장으로 들어온다.
app.post('/api/stage-capture', (req, res) => {
  if (!isValidViewer(req.query.pw || '')) return res.status(401).json({ error: '비밀번호가 필요합니다.' });
  const dataUrl = String((req.body && req.body.dataUrl) || '');
  const match = dataUrl.match(/^data:image\/png;base64,(.+)$/);
  if (!match) return res.status(400).json({ error: 'png 이미지가 아닙니다.' });
  const buffer = Buffer.from(match[1], 'base64');
  if (buffer.length > 12 * 1024 * 1024) return res.status(413).json({ error: '이미지가 너무 큽니다(최대 12MB).' });
  const filename = `stage_${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
  try {
    fs.writeFileSync(path.join(STAGE_DIR, filename), buffer);
  } catch (e) {
    console.error('[무대 저장] 실패: ' + e.message);
    return res.status(500).json({ error: '저장하지 못했습니다.' });
  }
  res.json({ ok: true, filename });
});

const SIGNATURE_FILENAME_RE = /^tablet-(\d+)_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.png$/;

function checkAdminPw(req) {
  return timingSafeEqual(req.query.pw || '', ADMIN_PASSWORD);
}

function parseSignatureFilename(filename) {
  const m = filename.match(SIGNATURE_FILENAME_RE);
  if (!m) return { tabletId: null, timestamp: null };
  // 저장 시 콜론/마침표를 하이픈으로 바꿔둔 걸 다시 ISO 형식으로 복원한다.
  const [, tabletId, encoded] = m;
  const iso = encoded.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z');
  return { tabletId: parseInt(tabletId, 10), timestamp: iso };
}

// 관리자 페이지(admin.html) 전용: 저장된 서명 목록. 비밀번호(pw) 없이는 접근할 수 없다.
app.get('/api/signatures', (req, res) => {
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  const files = fs
    .readdirSync(DATA_DIR)
    .filter((f) => f.endsWith('.png'))
    .sort()
    .reverse()
    .slice(0, 300);
  res.json(files.map((filename) => ({ filename, ...parseSignatureFilename(filename) })));
});

// 저장된 서명 이미지 다운로드. 이 역시 비밀번호 없이는 접근할 수 없다.
app.get('/api/signature-file/:filename', (req, res) => {
  if (!checkAdminPw(req)) return res.status(401).send('unauthorized');
  const { filename } = req.params;
  if (!SIGNATURE_FILENAME_RE.test(filename)) return res.status(400).send('bad filename');
  const filePath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('not found');
  res.sendFile(filePath);
});

// 저장된 서명 이미지 1개 삭제. 관리자 전용. 파일명 형식이 아니면 거부해 경로 조작을 막는다.
app.delete('/api/signature-file/:filename', (req, res) => {
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  const { filename } = req.params;
  if (!SIGNATURE_FILENAME_RE.test(filename)) return res.status(400).json({ error: 'bad filename' });
  const filePath = path.join(DATA_DIR, filename);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    return res.status(500).json({ error: '삭제에 실패했습니다.' });
  }
  res.json({ ok: true, filename });
});

// 저장된 서명 전체 삭제. 관리자 전용.
app.delete('/api/signatures', (req, res) => {
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  let deleted = 0;
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (SIGNATURE_FILENAME_RE.test(f)) {
        fs.unlinkSync(path.join(DATA_DIR, f));
        deleted++;
      }
    }
  } catch {
    return res.status(500).json({ error: '삭제에 실패했습니다.' });
  }
  res.json({ ok: true, deleted });
});

function parseBgId(req) {
  const id = parseInt(req.query.id, 10);
  return Number.isInteger(id) && id >= 1 && id <= TABLET_COUNT ? id : null;
}

// 특정 태블릿의 배경 이미지. 태블릿이 표시해야 하므로 비밀번호 없이 접근 가능하다.
app.get('/api/background', (req, res) => {
  const id = parseBgId(req);
  const b = id ? backgrounds.get(id) : null;
  if (!b) return res.status(404).end();
  res.set('Content-Type', b.mime || 'image/png');
  res.set('Cache-Control', 'no-cache');
  res.send(b.buffer);
});

// 특정 태블릿 배경 정보(존재 여부/버전).
app.get('/api/background-info', (req, res) => {
  const id = parseBgId(req);
  res.json({ hasBackground: id ? hasBg(id) : false, version: id ? bgVersion(id) : 0 });
});

// 모든 태블릿의 배경 정보를 한번에 (관리자 화면에서 슬롯을 그릴 때 사용). 비밀번호 필요.
app.get('/api/backgrounds-info', (req, res) => {
  if (!isBackgroundEditor(req.query.pw || "")) return res.status(401).json({ error: 'unauthorized' });
  const list = [];
  for (let id = 1; id <= TABLET_COUNT; id++) {
    list.push({ id, hasBackground: hasBg(id), version: bgVersion(id) });
  }
  res.json({ tabletCount: TABLET_COUNT, backgrounds: list });
});

// 배경을 특정 태블릿에 반영하는 공통 처리. tablet 하나에 저장하고 그 태블릿에 알린다.
function setBackgroundForId(id, buffer, mime) {
  const version = bgVersion(id) + 1;
  backgrounds.set(id, { buffer, mime, version });
  try {
    fs.writeFileSync(bgBinPath(id), buffer);
    fs.writeFileSync(bgMetaPath(id), JSON.stringify({ mime, version }));
  } catch {
    // 디스크 저장 실패해도 메모리에는 남아있으므로 계속 서비스한다.
  }
  notifyTabletBackground(id);
}
function clearBackgroundForId(id) {
  backgrounds.delete(id);
  try {
    if (fs.existsSync(bgBinPath(id))) fs.unlinkSync(bgBinPath(id));
    if (fs.existsSync(bgMetaPath(id))) fs.unlinkSync(bgMetaPath(id));
  } catch {
    // 무시
  }
  notifyTabletBackground(id);
}

// 배경 업로드/교체. id=숫자면 그 태블릿, id=all이면 모든 태블릿에 같은 이미지를 적용. 비밀번호 필요.
app.post('/api/background', (req, res) => {
  if (!isBackgroundEditor(req.query.pw || "")) return res.status(401).json({ error: 'unauthorized' });
  const dataUrl = String((req.body && req.body.dataUrl) || '');
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/);
  if (!match) return res.status(400).json({ error: 'png/jpeg/webp/gif 이미지만 업로드할 수 있습니다.' });
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 12 * 1024 * 1024) return res.status(413).json({ error: '이미지가 너무 큽니다(최대 12MB).' });
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];

  if (req.query.id === 'all') {
    for (let id = 1; id <= TABLET_COUNT; id++) setBackgroundForId(id, buffer, mime);
    return res.json({ ok: true, applied: 'all' });
  }
  const id = parseBgId(req);
  if (!id) return res.status(400).json({ error: '잘못된 태블릿 번호입니다.' });
  setBackgroundForId(id, buffer, mime);
  res.json({ ok: true, id, version: bgVersion(id) });
});

// 배경 삭제. id=숫자 또는 id=all. 비밀번호 필요.
app.delete('/api/background', (req, res) => {
  if (!isBackgroundEditor(req.query.pw || "")) return res.status(401).json({ error: 'unauthorized' });
  if (req.query.id === 'all') {
    for (let id = 1; id <= TABLET_COUNT; id++) clearBackgroundForId(id);
    return res.json({ ok: true, applied: 'all' });
  }
  const id = parseBgId(req);
  if (!id) return res.status(400).json({ error: '잘못된 태블릿 번호입니다.' });
  clearBackgroundForId(id);
  res.json({ ok: true, id });
});

// 게스트 관리 API는 다른 버전(다른 도메인)의 관리자 페이지에서도 호출할 수 있어야
// 하므로(한 게스트를 V1/V2/V3에 동시 발급) CORS를 허용한다.
function guestCors(res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
}
app.options('/api/guests', (req, res) => {
  guestCors(res);
  res.status(204).end();
});

// 게스트 비밀번호 목록. 관리자 전용. 영구 코드(환경변수)도 함께 내려준다.
app.get('/api/guests', (req, res) => {
  guestCors(res);
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  pruneGuests();
  const now = Date.now();
  // 영구 코드: 만료·삭제되지 않으며 항상 유지된다(수면 모드/재배포에도 살아있음).
  const permanentList = permanentGuests.map((g) => ({
    code: g.code,
    label: '영구 코드',
    permanent: true,
    remainingMs: null,
    canBackground: !!g.canBackground,
    disabled: isDisabled(g.code),
  }));
  const dynamicList = guests
    .map((g) => ({ code: g.code, label: g.label || '', expiresAt: g.expiresAt, remainingMs: g.expiresAt - now, canBackground: !!g.canBackground, permanent: false, disabled: isDisabled(g.code) }))
    .sort((a, b) => a.expiresAt - b.expiresAt);
  res.json({
    max: MAX_GUESTS,
    guests: [...permanentList, ...dynamicList],
  });
});

// 게스트 비밀번호 발급. 관리자 전용. body: { label, durationHours, canBackground, code? }
// code를 지정하면 그 코드로 만든다(여러 버전에 같은 코드를 심을 때 사용). 이미 있으면 갱신.
app.post('/api/guests', (req, res) => {
  guestCors(res);
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  pruneGuests();
  const hours = parseFloat((req.body && req.body.durationHours) || 0);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 30) {
    return res.status(400).json({ error: '접속 기간이 올바르지 않습니다.' });
  }
  const label = String((req.body && req.body.label) || '').slice(0, 40);
  const canBackground = !!(req.body && req.body.canBackground);
  const expiresAt = Date.now() + hours * 3600 * 1000;
  const requestedCode = String((req.body && req.body.code) || '').trim();

  // 영구 코드(환경변수)와 겹치는 코드는 UI에서 만들 수 없다.
  if (permanentGuests.some((g) => g.code === requestedCode)) {
    return res.status(400).json({ error: '이미 고정(영구) 코드로 사용 중입니다.' });
  }

  // 지정된 코드가 이미 있으면(다른 버전에서 같은 코드를 다시 심는 경우) 내용만 갱신.
  if (requestedCode) {
    if (!/^\d{6}$/.test(requestedCode) || requestedCode === ADMIN_PASSWORD) {
      return res.status(400).json({ error: '잘못된 코드입니다.' });
    }
    const existing = guests.find((g) => g.code === requestedCode);
    if (existing) {
      existing.label = label;
      existing.expiresAt = expiresAt;
      existing.canBackground = canBackground;
      persistGuests();
      return res.json({ ok: true, code: requestedCode, label, expiresAt, canBackground, updated: true });
    }
  }

  // 새로 추가할 때만 개수 제한을 적용한다.
  if (guests.length >= MAX_GUESTS) {
    return res.status(400).json({ error: `게스트는 최대 ${MAX_GUESTS}개까지 발급할 수 있습니다. 기존 것을 삭제하세요.` });
  }
  const code = requestedCode || generateGuestCode();
  guests.push({ code, label, expiresAt, canBackground });
  persistGuests();
  res.json({ ok: true, code, label, expiresAt, canBackground });
});

// 게스트 비밀번호 삭제(회수). 관리자 전용.
app.delete('/api/guests', (req, res) => {
  guestCors(res);
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  const code = String(req.query.code || '');
  const before = guests.length;
  guests = guests.filter((g) => g.code !== code);
  if (guests.length !== before) persistGuests();
  // 닫힘 상태도 정리한다.
  if (disabledCodes.delete(code)) persistDisabled();
  res.json({ ok: true });
});

// 코드 열기/닫기(임시 비활성화). 관리자 전용. body: { code, disabled }
// 삭제하지 않고 잠시 접속만 막았다가 다시 열 수 있다. 영구 코드도 닫을 수 있다.
app.options('/api/guest-toggle', (req, res) => {
  guestCors(res);
  res.status(204).end();
});
app.post('/api/guest-toggle', (req, res) => {
  guestCors(res);
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  const code = String((req.body && req.body.code) || '');
  const disabled = !!(req.body && req.body.disabled);
  if (!code) return res.status(400).json({ error: '코드가 없습니다.' });
  if (disabled) disabledCodes.add(code);
  else disabledCodes.delete(code);
  persistDisabled();
  // 닫은 코드로 지금 보고 있는 모니터가 있다면, 다음 인증부터 막힌다(연결 자체는 유지).
  res.json({ ok: true, code, disabled });
});

// 접속 기록 조회. 관리자 전용. (다른 버전에서도 볼 수 있게 CORS 허용)
app.get('/api/conn-log', (req, res) => {
  guestCors(res);
  if (!checkAdminPw(req)) return res.status(401).json({ error: 'unauthorized' });
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, CONN_LOG_CAP);
  res.json({ persistent: store.enabled, instanceName: INSTANCE_NAME, log: connLog.slice(0, limit) });
});

const server = app.listen(PORT, () => {
  const linksUrl = `http://localhost:${PORT}/links.html`;
  console.log(`Tablet signature monitor${INSTANCE_NAME ? ` [${INSTANCE_NAME}]` : ''} listening on http://localhost:${PORT}`);
  console.log(`이 PC의 네트워크 주소: http://${LAN_IP}:${PORT}`);
  console.log(`태블릿용 QR코드 페이지: ${linksUrl}`);

  const openCmd =
    process.platform === 'win32' ? `start "" "${linksUrl}"` : process.platform === 'darwin' ? `open "${linksUrl}"` : `xdg-open "${linksUrl}"`;
  exec(openCmd, () => {});
});

const wss = new WebSocketServer({ server });

function timingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// tabletId -> { ws, connectedAt, aspect }
const tablets = new Map();
// Set of monitor sockets
const monitors = new Set();
// 태블릿 연결이 끊겼을 때 곧바로 "미접속"으로 바꾸지 않고 잠깐 기다리기 위한 유예 타이머.
// tabletId -> timeout. 홈 화면으로 잠깐 나갔다가 돌아오면(재접속) 취소되어 끊김이 보이지 않는다.
const tabletOfflineTimers = new Map();
// 정상 종료(새로고침 등) 시 재접속을 기다리는 유예 시간. 이 시간 안에 다시 접속하면 끊김이 안 보인다.
const TABLET_OFFLINE_GRACE_MS = 20000;

// 태블릿마다 실제 화면 비율이 다를 수 있어, 모니터링 화면이 그 비율을 그대로
// 따라가야 서명이 늘어나거나 찌그러지지 않는다. 비정상적인 값은 무시한다.
function sanitizeAspect(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) && n > 0.2 && n < 5 ? n : null;
}

// 태블릿 한 대의 핑(왕복 시간). 두 가지 방법으로 재고 더 믿을 만한 쪽을 쓴다.
//  - app : 태블릿이 직접 잴 값. 서명 점이 실제로 오가는 길을 재므로 가장 정확하다.
//  - wire: 서버가 보낸 하트비트 ping 에 브라우저가 자동으로 답한 시간.
// 중간 프로시가 제어프레임을 흘리면 wire 값이 안 들어오고, 태블릿이 예전
// 화면을 띄우고 있으면 app 값이 안 들어온다. 그래서 둘 중 있는 값을 쓴다.
const PING_STALE_MS = 45000; // 이보다 오래된 측정값은 못 믿으니 비운 것으로 본다
function pingOf(t) {
  const none = { ping: null, pingSource: null, pingAgeMs: null };
  if (!t) return none;
  const now = Date.now();
  if (Number.isFinite(t.rttApp) && now - (t.rttAppAt || 0) < PING_STALE_MS) {
    return { ping: t.rttApp, pingSource: 'app', pingAgeMs: now - t.rttAppAt };
  }
  const w = t.ws;
  if (w && Number.isFinite(w.rttWire) && now - (w.rttWireAt || 0) < PING_STALE_MS) {
    return { ping: w.rttWire, pingSource: 'wire', pingAgeMs: now - w.rttWireAt };
  }
  return none;
}

function tabletStatusList() {
  const list = [];
  const now = Date.now();
  for (let id = 1; id <= TABLET_COUNT; id++) {
    const t = tablets.get(id);
    const p = pingOf(t);
    list.push({
      id,
      online: !!t,
      aspect: t ? t.aspect : null,
      ping: p.ping,
      pingSource: p.pingSource,
      pingAgeMs: p.pingAgeMs,
      // 언제부터 붙어 있었는지 / 마지막으로 소식을 받은 게 몇 초 전인지
      upMs: t ? now - t.connectedAt : null,
      lastSeenMs: t && t.ws ? now - (t.ws.lastSeen || t.connectedAt) : null,
    });
  }
  return list;
}

// ───── 그리는 점을 모아서 한 번에 보내기 ─────
// 태블릿 한 대가 1초에 약 27번 점을 보낸다. 30대면 초당 800개가 넘고,
// 보는 화면(모니터·크로마키 편집)은 그 메시지를 전부 따로 해석해야 해서 화면이 끊긴다.
// 그래서 서버가 아주 짧게 모았다가 태블릿 전부의 점을 하나의 메시지로 묶어 보낸다.
// 점은 하나도 버리지 않고 순서도 그대로이며, 늘어나는 지연은 최대 이 간격만큼이다.
const STROKE_FLUSH_MS = 33; // 1초에 약 30번
const strokeBuffer = new Map(); // 태블릿 번호 -> 아직 안 보낸 점들
let strokeTimer = null;

function queueStroke(id, points) {
  if (!Array.isArray(points) || points.length === 0) return;
  let bucket = strokeBuffer.get(id);
  if (!bucket) {
    bucket = [];
    strokeBuffer.set(id, bucket);
  }
  for (const p of points) bucket.push(p);
  if (!strokeTimer) strokeTimer = setTimeout(flushStrokes, STROKE_FLUSH_MS);
}

// 지우기는 "지금까지 그린 걸 없던 일로" 하는 것이므로,
// 아직 안 보낸 점이 지우기 뒤에 도착해 유령 획이 남지 않도록 버린다.
function dropQueuedStrokes(id) {
  strokeBuffer.delete(id);
}

function flushStrokes() {
  strokeTimer = null;
  if (strokeBuffer.size === 0) return;
  const batch = [];
  for (const [id, points] of strokeBuffer) batch.push({ id, points });
  strokeBuffer.clear();
  broadcastToMonitors({ type: 'strokes', batch });
}

function broadcastToMonitors(payload) {
  const data = JSON.stringify(payload);
  for (const ws of monitors) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

// 배경 이미지 변경 등을 모든 태블릿에 실시간으로 알린다.
function broadcastToTablets(payload) {
  const data = JSON.stringify(payload);
  for (const t of tablets.values()) {
    if (t.ws.readyState === t.ws.OPEN) t.ws.send(data);
  }
}

// 특정 태블릿에게 배경이 바뀌었음을 알린다 (해당 태블릿만 다시 불러오도록).
function notifyTabletBackground(id) {
  const t = tablets.get(id);
  if (t && t.ws.readyState === t.ws.OPEN) {
    t.ws.send(JSON.stringify({ type: 'background', hasBackground: hasBg(id), version: bgVersion(id) }));
  }
}

function broadcastStatus() {
  broadcastToMonitors({ type: 'status', tablets: tabletStatusList() });
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.lastSeen = Date.now();
  ws.role = null;
  ws.tabletId = null;
  // 작은 서명 패킷이 지연 없이 즉시 전달되도록 Nagle 알고리즘을 끈다(지연 감소).
  try { ws._socket.setNoDelay(true); } catch {}

  ws.on('pong', (data) => {
    ws.isAlive = true;
    ws.lastSeen = Date.now();
    // 하트비트 ping 을 보낸 시각을 그대로 담아 보내므로, 돌아온 지금 시각과 빼면
    // 서버↔그 기기 사이의 왕복 시간(핑)이 나온다. 브라우저가 자동으로 답하므로
    // 태블릿 쪽 코드를 고치지 않아도 재질 수 있다.
    const sentAt = Number(data && data.toString());
    if (Number.isFinite(sentAt) && sentAt > 0) {
      const rtt = Date.now() - sentAt;
      if (rtt >= 0 && rtt < 60000) {
        ws.rttWire = rtt;
        ws.rttWireAt = Date.now();
      }
    }
  });

  ws.on('message', (raw) => {
    ws.lastSeen = Date.now();
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // 앱 레벨 하트비트: 태블릿이 보내는 ping에 pong으로 답한다. (프록시가 WS 제어프레임
    // pong을 흘려도 실제 메시지로 살아있음을 확인할 수 있어 오판 끊김을 막는다.)
    if (msg.type === 'ping') {
      // 태블릿이 직접 잴 핑(왕복 시간)을 함께 보내오면 기록해 둔다.
      // 관리자가 휴대폰(status.html)에서 태블릿별 핑을 볼 때 쓴다.
      // 중간 프로시가 제어프레임을 흘려도 이 값은 살아서 온다.
      if (ws.role === 'tablet' && ws.tabletId != null) {
        const t = tablets.get(ws.tabletId);
        const r = Number(msg.rtt);
        if (t && t.ws === ws && Number.isFinite(r) && r >= 0 && r < 60000) {
          t.rttApp = Math.round(r);
          t.rttAppAt = Date.now();
        }
      }
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch {}
      return;
    }

    if (msg.type === 'hello') {
      if (msg.role === 'monitor') {
        // 관리자 비번 또는 유효한 게스트 비번이면 모니터링을 볼 수 있다.
        if (!isValidViewer(msg.password || '')) {
          ws.send(JSON.stringify({ type: 'auth_error', message: '비밀번호가 올바르지 않습니다.' }));
          ws.close();
          return;
        }
        ws.role = 'monitor';
        monitors.add(ws);
        // 관리자가 아닌(게스트) 접속만 기록한다. 어떤 게스트 코드가 접속했는지 알 수 있게.
        if (!timingSafeEqual(msg.password || '', ADMIN_PASSWORD)) {
          recordConn('guest', `게스트 ${msg.password || ''}`, '접속');
        }
        // 이 비번으로 배경까지 편집할 수 있는지 알려줘, 모니터에 "배경 편집" 버튼을 띄울지 결정하게 한다.
        ws.send(JSON.stringify({ type: 'auth_ok', canBackground: isBackgroundEditor(msg.password || '') }));
        ws.send(JSON.stringify({ type: 'status', tablets: tabletStatusList() }));
        return;
      }

      if (msg.role === 'tablet') {
        const id = parseInt(msg.id, 10);
        if (!Number.isInteger(id) || id < 1 || id > TABLET_COUNT) {
          ws.send(JSON.stringify({ type: 'auth_error', message: '잘못된 태블릿 번호입니다.' }));
          ws.close();
          return;
        }
        if (!timingSafeEqual(msg.token || '', TABLET_TOKEN)) {
          ws.send(JSON.stringify({ type: 'auth_error', message: '토큰이 올바르지 않습니다.' }));
          ws.close();
          return;
        }
        // 이 태블릿이 잠깐 끊겼다 다시 들어온 것이라면, 미접속 처리 예정 타이머를 취소해
        // 모니터에 끊김이 보이지 않도록 한다.
        const pendingTimer = tabletOfflineTimers.get(id);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          tabletOfflineTimers.delete(id);
        }
        // 같은 id로 기존 연결이 있으면 종료 (한 태블릿에 하나의 연결만 허용)
        const existing = tablets.get(id);
        if (existing && existing.ws !== ws) {
          existing.ws.close();
        }
        ws.role = 'tablet';
        ws.tabletId = id;
        tablets.set(id, { ws, connectedAt: Date.now(), aspect: sanitizeAspect(msg.aspect) });
        ws.send(JSON.stringify({ type: 'auth_ok' }));
        // 접속 직후 이 태블릿의 배경 이미지 상태를 알려줘 바로 표시하게 한다.
        ws.send(JSON.stringify({ type: 'background', hasBackground: hasBg(id), version: bgVersion(id) }));
        broadcastStatus();
        recordConn('tablet', `태블릿 ${id}`, '접속');
        return;
      }
      return;
    }

    // 모니터(관리자/게스트)가 특정 태블릿의 "현재 그려지고 있는" 서명을 원격으로 지운다.
    // 다음 손님을 위해 화면을 비울 때 사용한다. 저장된 파일과는 무관하다.
    if (msg.type === 'remote_clear' && ws.role === 'monitor') {
      const target = parseInt(msg.id, 10);
      if (Number.isInteger(target) && target >= 1 && target <= TABLET_COUNT) {
        // 해당 태블릿에게 화면을 지우라고 알린다(태블릿이 접속해 있을 때).
        const t = tablets.get(target);
        if (t && t.ws.readyState === t.ws.OPEN) {
          t.ws.send(JSON.stringify({ type: 'remote_clear' }));
        }
        // 모든 모니터의 해당 칸도 즉시 비운다.
        dropQueuedStrokes(target);
        broadcastToMonitors({ type: 'clear', id: target });
      }
      return;
    }

    // 모니터(관리자/게스트)가 특정 태블릿에게 "지금 그려진 서명을 저장하라"고 시킨다.
    // 송출 화면을 보는 운영자가 태블릿을 만지지 않고 한 번에 저장시키기 위한 것이다.
    // 실제 저장은 태블릿이 PNG를 만들어 보내오면 서버가 파일로 기록한다.
    if (msg.type === 'remote_save' && ws.role === 'monitor') {
      const target = parseInt(msg.id, 10);
      if (Number.isInteger(target) && target >= 1 && target <= TABLET_COUNT) {
        const t = tablets.get(target);
        if (t && t.ws.readyState === t.ws.OPEN) {
          t.ws.send(JSON.stringify({ type: 'remote_save' }));
        }
      }
      return;
    }

    // 모니터(관리자/게스트)가 특정 태블릿의 접속을 강제로 끊는다.
    // 태블릿에게 "kicked"를 알려 자동 재연결하지 않게 하고, 즉시 미접속으로 처리한다.
    if (msg.type === 'kick' && ws.role === 'monitor') {
      const target = parseInt(msg.id, 10);
      if (Number.isInteger(target) && target >= 1 && target <= TABLET_COUNT) {
        const pending = tabletOfflineTimers.get(target);
        if (pending) {
          clearTimeout(pending);
          tabletOfflineTimers.delete(target);
        }
        const t = tablets.get(target);
        if (t) {
          if (t.ws.readyState === t.ws.OPEN) {
            t.ws.send(JSON.stringify({ type: 'kicked' }));
          }
          try {
            t.ws.close();
          } catch {
            // 이미 닫혔으면 무시
          }
          tablets.delete(target);
          broadcastStatus();
          recordConn('tablet', `태블릿 ${target}`, '강제 끊김');
        }
      }
      return;
    }

    // 태블릿에서 온 드로잉/저장 이벤트만 처리
    if (ws.role !== 'tablet' || ws.tabletId == null) return;
    const id = ws.tabletId;

    if (msg.type === 'aspect') {
      const current = tablets.get(id);
      if (current) {
        current.aspect = sanitizeAspect(msg.aspect);
        broadcastStatus();
      }
      return;
    }

    if (msg.type === 'stroke') {
      // { type: 'stroke', points: [{type:'start'|'point'|'end', x, y}, ...] }
      queueStroke(id, msg.points);
      return;
    }

    if (msg.type === 'clear') {
      dropQueuedStrokes(id);
      broadcastToMonitors({ type: 'clear', id });
      return;
    }

    if (msg.type === 'save') {
      const dataUrl = String(msg.dataUrl || '');
      const match = dataUrl.match(/^data:image\/png;base64,(.+)$/);
      if (!match) return;
      const buffer = Buffer.from(match[1], 'base64');
      // 10MB 상한선으로 비정상적으로 큰 업로드 방지
      if (buffer.length > 10 * 1024 * 1024) return;
      const now = new Date();
      const filename = `tablet-${id}_${now.toISOString().replace(/[:.]/g, '-')}.png`;
      fs.writeFileSync(path.join(DATA_DIR, filename), buffer);
      broadcastToMonitors({ type: 'saved', id, filename, timestamp: now.toISOString() });
      return;
    }
  });

  ws.on('close', () => {
    if (ws.role === 'tablet' && ws.tabletId != null) {
      const id = ws.tabletId;
      const current = tablets.get(id);
      if (current && current.ws === ws) {
        const markOffline = () => {
          tabletOfflineTimers.delete(id);
          const cur = tablets.get(id);
          if (cur && cur.ws === ws) {
            tablets.delete(id);
            broadcastStatus();
            recordConn('tablet', `태블릿 ${id}`, '끊김');
          }
        };
        if (ws.terminatedByHeartbeat) {
          // 응답(신호)이 끊겨 서버가 끊은 경우: 이미 충분히 기다렸으므로 바로 미접속 처리.
          markOffline();
        } else {
          // 정상 종료(새로고침/짧은 재접속 등): 잠깐 유예해 재접속이면 끊김이 안 보이게 한다.
          const timer = setTimeout(markOffline, TABLET_OFFLINE_GRACE_MS);
          tabletOfflineTimers.set(id, timer);
        }
      }
    }
    if (ws.role === 'monitor') {
      monitors.delete(ws);
    }
  });
});

// 연결 끊김 감지용 하트비트.
// 태블릿·모니터 모두 "마지막으로 응답(앱 ping/그리기/pong)을 받은 시각" 기준으로,
// 일정 시간 아무 소식이 없을 때만 끊는다. 일시적인 pong 유실로 멀쩡한 연결이
// 끊겨 화면이 깜빡이거나 끊기지 않도록 한 번의 누락으로는 종료하지 않는다.
const HEARTBEAT_INTERVAL = 10000;
const TABLET_DEAD_MS = 35000; // 태블릿: 이 시간 동안 응답이 없으면 끊긴 것으로 처리(모니터에 반영)
const VIEWER_DEAD_MS = 40000; // 모니터/뷰어: 이 시간 동안 응답이 없으면 정리(재연결은 클라이언트가 함)
const heartbeat = setInterval(() => {
  const now = Date.now();
  wss.clients.forEach((ws) => {
    const idle = now - (ws.lastSeen || 0);
    if (ws.role === 'tablet') {
      if (idle > TABLET_DEAD_MS) {
        ws.terminatedByHeartbeat = true;
        try { ws.terminate(); } catch {}
        return;
      }
    } else if (idle > VIEWER_DEAD_MS) {
      try { ws.terminate(); } catch {}
      return;
    }
    try {
      // 보내는 시각을 실어 보낸다. 돌아오는 pong 에 같은 값이 따라오므로
      // 그 차이로 기기별 핑을 재다.
      ws.ping(String(now));
    } catch {
      // 이미 죽은 소켓이면 곧 close 이벤트로 정리된다.
    }
  });
}, HEARTBEAT_INTERVAL);

wss.on('close', () => clearInterval(heartbeat));
