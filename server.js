'use strict';
// PulseAttend — Turnkey Biometric Attendance & Automated Alert Platform (v2: persistent JSON storage, editable roster + CSV import, editable shift rules)
// Zero-dependency Node.js server implementing the open ZKTeco / eSSL ADMS ("iclock") push protocol.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ORG_DEFAULT = 'PulseAttend Demo Workspace';
const PRODUCT = 'PulseAttend';
const ALERT_ROLE_DEFAULT = 'Management / HR Lead';
const TZ = 'Asia/Kolkata (IST, UTC+05:30)';

// ---------- Persistent storage ----------
function pickDataFile() {
  if (process.env.DATA_FILE) return process.env.DATA_FILE;
  try {
    if (fs.existsSync('/home')) {
      fs.accessSync('/home', fs.constants.W_OK);
      fs.mkdirSync('/home/data', { recursive: true });
      fs.accessSync('/home/data', fs.constants.W_OK);
      return '/home/data/pulseattend.json';
    }
  } catch (e) { /* fall through */ }
  return path.join(__dirname, 'data', 'pulseattend.json');
}
const DATA_FILE = pickDataFile();

const SAMPLE_STAFF = [
  { pin: '1001', name: 'Kavitha R. (Sample)', dept: 'Human Resources', role: 'HR Executive' },
  { pin: '1002', name: 'Anitha S. (Sample)', dept: 'Operations', role: 'Operations Lead' },
  { pin: '1003', name: 'Senthil K. (Sample)', dept: 'Finance', role: 'Accounts Executive' },
  { pin: '1004', name: 'Karthik M. (Sample)', dept: 'Engineering', role: 'Software Engineer' },
  { pin: '1005', name: 'Divya N. (Sample)', dept: 'Administration', role: 'Admin Coordinator' }
];
function defaultShift() { return { name: 'Morning Shift', start: '09:00', graceMinutes: 15, absentCheckAt: '09:45', orgName: ORG_DEFAULT, recipientName: ALERT_ROLE_DEFAULT, recipientWhatsApp: '', timezone: TZ }; }
function defaultChannels() { return { teamsWebhookUrl: '', waPhoneNumberId: '', waAccessToken: '', waRecipient: '' }; }
function freshState() { return { logs: [], notifications: [], absentChecks: [], seq: 0 }; }

let db = { staff: SAMPLE_STAFF.map(s => Object.assign({}, s)), shift: defaultShift(), channels: defaultChannels(), state: freshState() };
let loadedFromDisk = false;
try {
  if (fs.existsSync(DATA_FILE)) {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (Array.isArray(saved.staff)) db.staff = saved.staff;
    db.shift = Object.assign(defaultShift(), saved.shift || {});
    db.channels = Object.assign(defaultChannels(), saved.channels || {});
    db.state = Object.assign(freshState(), saved.state || {});
    loadedFromDisk = true;
  }
} catch (e) { console.error('Could not load ' + DATA_FILE + ': ' + e.message); }

let saveError = null;
function save() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DATA_FILE);
    saveError = null;
  } catch (e) { saveError = e.message; console.error('Save failed: ' + e.message); }
}
if (!loadedFromDisk) save();

const STAFF = () => db.staff;
const SHIFT = () => db.shift;
const CH = () => db.channels;
const ST = () => db.state;
let devices = {};

// ---------- helpers ----------
function todayIST() { return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); }
function minutesOf(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; }
function toHHMM(mins) { mins = ((mins % 1440) + 1440) % 1440; return String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0'); }
function fmt12(hhmmss) {
  const [h, m] = hhmmss.split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM'; const hh = ((h + 11) % 12) + 1;
  return String(hh).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ' ' + ap;
}
function validHM(v) { return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim()); }
function digits(v) { return String(v || '').replace(/\D/g, ''); }
function findStaff(pin) { return STAFF().find(s => s.pin === String(pin).trim()); }
const clean = v => (typeof v === 'string' ? v.trim() : (typeof v === 'number' ? String(v) : ''));

function classify(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  const diff = h * 60 + m - minutesOf(SHIFT().start);
  if (diff <= 0) return { status: 'On Time', lateBy: 0 };
  if (diff <= Number(SHIFT().graceMinutes)) return { status: 'Grace', lateBy: diff };
  return { status: 'Late', lateBy: diff };
}

// ---------- ADMS parsing ----------
function parseAttlog(body) {
  const out = [];
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = raw.split('\t').map(s => s.trim());
    let pin, ts, st, vf;
    if (parts.length >= 2) { [pin, ts, st, vf] = parts; }
    else { const m = line.match(/^(\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)\s*(\d*)\s*(\d*)/); if (!m) continue; [, pin, ts, st, vf] = m; }
    if (!/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(ts || '')) continue;
    if (ts.length === 16) ts += ':00';
    out.push({ pin, timestamp: ts, statusCode: st || '0', verifyCode: vf || '1', raw: raw.replace(/\r$/, '') });
  }
  return out;
}
const VERIFY = { '0': 'Password', '1': 'Fingerprint', '2': 'Card', '15': 'Face' };
const PUNCH = { '0': 'Check-In', '1': 'Check-Out', '2': 'Break-Out', '3': 'Break-In', '4': 'OT-In', '5': 'OT-Out' };

async function ingest(sn, body) {
  const recs = parseAttlog(body);
  const created = [];
  for (const r of recs) {
    const staff = findStaff(r.pin);
    const [date, time] = r.timestamp.split(/\s+/);
    const already = ST().logs.find(l => l.pin === r.pin && l.date === date && l.kind === 'punch');
    const cls = classify(time);
    const entry = {
      id: ++ST().seq, kind: 'punch', sn, pin: r.pin, name: staff ? staff.name : 'Unknown PIN ' + r.pin,
      dept: staff ? staff.dept : '—', date, time, time12: fmt12(time), status: cls.status, lateBy: cls.lateBy,
      punchType: PUNCH[r.statusCode] || ('Status ' + r.statusCode), verify: VERIFY[r.verifyCode] || ('Verify ' + r.verifyCode),
      raw: r.raw, firstPunchOfDay: !already, receivedAt: new Date().toISOString()
    };
    ST().logs.push(entry); created.push(entry);
    if (staff && !already && cls.status === 'Late') await notify(buildLateAlert(entry, staff));
  }
  save();
  return created;
}

// ---------- Notifications ----------
function buildLateAlert(e, staff) {
  const sh = SHIFT();
  const title = 'Late Arrival: ' + staff.name;
  const facts = [
    ['Employee', staff.name + ' (PIN ' + staff.pin + ')'], ['Department', staff.dept], ['Punch Time', e.time12 + ' IST, ' + e.date],
    ['Shift Start', fmt12(sh.start + ':00') + ' IST (+' + sh.graceMinutes + ' min grace)'], ['Late By', e.lateBy + ' minutes'],
    ['Device', e.sn + ' • ' + e.verify]
  ];
  const wa = '*' + ORG() + '*\n⏰ *Late Arrival Alert*\n\n' +
    'Employee: ' + staff.name + ' (PIN ' + staff.pin + ')\nDept: ' + staff.dept + '\nPunched in: ' + e.time12 + ' IST (' + e.date + ')\n' +
    'Shift start: ' + fmt12(sh.start + ':00') + ', grace ' + sh.graceMinutes + ' min\nLate by: *' + e.lateBy + ' min*\nDevice: ' + e.sn + '\n\n_Sandbox alert_';
  return { type: 'late', severity: 'warning', title, facts, whatsappText: wa, pin: staff.pin };
}
function buildAbsentAlert(absent, date, at) {
  const title = 'Absent Roll-Call (' + fmt12(at + ':00') + '): ' + absent.length + ' employees not punched in';
  const facts = absent.length ? absent.map(s => [s.name, s.dept + ' • PIN ' + s.pin]) : [['All staff', 'Punched in — no absentees']];
  const present = new Set(ST().logs.filter(l => l.kind === 'punch' && l.date === date).map(l => l.pin).filter(p => findStaff(p))).size;
  facts.push(['Summary', present + ' present / ' + absent.length + ' absent of ' + STAFF().length]);
  const wa = '*' + ORG() + '*\n🚨 *Absent Employees — ' + fmt12(at + ':00') + ' Roll-Call*\nDate: ' + date + '\n\n' +
    (absent.length ? absent.map((s, i) => (i + 1) + '. ' + s.name + ' — ' + s.dept).join('\n') : 'All staff have punched in ✅') +
    '\n\nPresent: ' + present + ' | Absent: ' + absent.length + ' | Total: ' + STAFF().length + '\n\n_Sandbox alert_';
  return { type: 'absent', severity: absent.length ? 'attention' : 'good', title, facts, whatsappText: wa };
}

// Standard Adaptive Card message envelope — accepted by both Teams Workflows (Power Automate) and classic Office 365 connectors.
function adaptiveCard(n) {
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null,
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
        body: [
          { type: 'TextBlock', text: ORG(), size: 'Small', weight: 'Bolder', color: 'Accent' },
          { type: 'TextBlock', text: n.title, size: 'Medium', weight: 'Bolder', wrap: true, color: n.severity === 'good' ? 'Good' : (n.severity === 'attention' ? 'Attention' : 'Warning') },
          { type: 'FactSet', facts: n.facts.map(([t, v]) => ({ title: t, value: v })) },
          { type: 'TextBlock', text: PRODUCT + ' • ZKTeco/eSSL ADMS push', size: 'Small', isSubtle: true, wrap: true }
        ]
      }
    }]
  };
}
function teamsKind(url) {
  if (!url) return null;
  if (/logic\.azure\.com|powerplatform\.com|powerautomate/i.test(url)) return 'Teams Workflow (Power Automate)';
  if (/webhook\.office\.com/i.test(url)) return 'Office 365 Connector (classic)';
  return 'Custom HTTPS webhook';
}

function postJson(urlStr, payload, headers) {
  return new Promise((resolve) => {
    let redirects = 0;
    const go = (url) => {
      try {
        const u = new URL(url);
        if (u.protocol !== 'https:') return resolve({ ok: false, status: 0, body: 'Only https URLs are allowed' });
        const data = Buffer.from(JSON.stringify(payload));
        const req = https.request({ method: 'POST', hostname: u.hostname, path: u.pathname + u.search, port: u.port || 443,
          headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': data.length }, headers || {}), timeout: 15000 }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 3) {
            redirects++; res.resume(); return go(new URL(res.headers.location, url).toString());
          }
          let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: b.slice(0, 400) }));
        });
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, body: 'timeout' }); });
        req.on('error', (e) => resolve({ ok: false, status: 0, body: e.message }));
        req.write(data); req.end();
      } catch (e) { resolve({ ok: false, status: 0, body: e.message }); }
    };
    go(urlStr);
  });
}

const ORG = () => SHIFT().orgName || ORG_DEFAULT;
function waTarget() { return digits(SHIFT().recipientWhatsApp) || digits(CH().waRecipient); }
function waLiveReady() { const c = CH(); return !!(c.waPhoneNumberId && c.waAccessToken && waTarget()); }

async function notify(n) {
  const st = ST();
  n.id = ++st.seq; n.createdAt = new Date().toISOString(); n.to = SHIFT().recipientName || ALERT_ROLE_DEFAULT;
  n.teamsCard = adaptiveCard(n);
  const target = waTarget();
  n.waTarget = target ? '•••' + target.slice(-4) : '';
  n.waLink = 'https://wa.me/' + target + '?text=' + encodeURIComponent(n.whatsappText);
  n.delivery = { teams: { mode: 'sandbox', detail: 'Logged payload (no webhook configured)' }, whatsapp: { mode: 'sandbox', detail: 'Logged payload (no Cloud API configured) — use Preview in WhatsApp' } };
  const jobs = [];
  if (CH().teamsWebhookUrl) {
    n.delivery.teams.kind = teamsKind(CH().teamsWebhookUrl);
    jobs.push(postJson(CH().teamsWebhookUrl, n.teamsCard).then(r => { n.delivery.teams = { mode: 'live', kind: teamsKind(CH().teamsWebhookUrl), ok: r.ok, status: r.status, detail: r.body }; }));
  }
  if (waLiveReady()) {
    const url = 'https://graph.facebook.com/v20.0/' + encodeURIComponent(CH().waPhoneNumberId) + '/messages';
    const payload = { messaging_product: 'whatsapp', to: waTarget(), type: 'text', text: { preview_url: false, body: n.whatsappText } };
    jobs.push(postJson(url, payload, { Authorization: 'Bearer ' + CH().waAccessToken }).then(r => { n.delivery.whatsapp = { mode: 'live', ok: r.ok, status: r.status, detail: r.body }; }));
  }
  await Promise.all(jobs);
  st.notifications.unshift(n);
  if (st.notifications.length > 200) st.notifications.length = 200;
  save();
  return n;
}

async function absentCheck(date, at) {
  date = date || todayIST(); at = at || SHIFT().absentCheckAt;
  const punched = new Set(ST().logs.filter(l => l.kind === 'punch' && l.date === date).map(l => l.pin));
  const absent = STAFF().filter(s => !punched.has(s.pin));
  for (const s of absent) {
    if (!ST().logs.find(l => l.kind === 'absent' && l.pin === s.pin && l.date === date))
      ST().logs.push({ id: ++ST().seq, kind: 'absent', sn: 'ROLL-CALL', pin: s.pin, name: s.name, dept: s.dept, date, time: at + ':00', time12: fmt12(at + ':00'), status: 'Absent', lateBy: null, raw: '(no ADMS punch received by ' + fmt12(at + ':00') + ')', receivedAt: new Date().toISOString() });
  }
  const n = await notify(buildAbsentAlert(absent, date, at));
  ST().absentChecks.push({ date, at, absent: absent.map(s => s.pin) });
  save();
  return { absent, notification: n };
}

// Simulate a device: build a real ADMS payload and POST it to our own /iclock/cdata endpoint over HTTP.
function selfPostAdms(sn, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/iclock/cdata?SN=' + encodeURIComponent(sn) + '&table=ATTLOG&Stamp=9999',
      headers: { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'iClock Proxy/1.09 (PulseAttend Simulator)' } }, (res) => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject); req.write(body); req.end();
  });
}
function admsLine(pin, date, time, status, verify) { return pin + '\t' + date + ' ' + time + '\t' + (status || '0') + '\t' + (verify || '1') + '\t0\t0\t0'; }

// ---------- CSV ----------
function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let q = false;
  text = String(text || '').replace(/^\uFEFF/, '');
  const delim = (text.split('\n')[0] || '').includes('\t') ? '\t' : ((text.split('\n')[0] || '').includes(';') && !(text.split('\n')[0] || '').includes(',') ? ';' : ',');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.map(r => r.map(x => x.trim())).filter(r => r.some(x => x !== ''));
}
function importCsv(text) {
  const rows = parseCsv(text);
  const res = { imported: 0, added: 0, updated: 0, skipped: [] };
  if (!rows.length) return res;
  let idx = { pin: 0, name: 1, dept: 2, role: 3 };
  const head = rows[0].map(h => h.toLowerCase().replace(/[^a-z]/g, ''));
  const hasHeader = head.some(h => ['pin', 'staffpin', 'staffid', 'userid', 'employeeid', 'id', 'name', 'staffname', 'department', 'dept'].includes(h));
  let start = 0;
  if (hasHeader) {
    start = 1;
    const find = (...keys) => head.findIndex(h => keys.includes(h));
    idx = { pin: find('pin', 'staffpin', 'staffid', 'userid', 'employeeid', 'id', 'enrollid', 'biometricid'), name: find('name', 'staffname', 'employeename', 'fullname'),
      dept: find('department', 'dept'), role: find('role', 'designation', 'position') };
    if (idx.pin < 0) idx.pin = 0; if (idx.name < 0) idx.name = 1;
  }
  for (let i = start; i < rows.length; i++) {
    const r = rows[i];
    const pin = clean(r[idx.pin]); const name = clean(r[idx.name]);
    if (!pin || !name) { res.skipped.push({ row: i + 1, reason: 'missing PIN or Name' }); continue; }
    const staff = { pin, name, dept: idx.dept >= 0 ? (clean(r[idx.dept]) || '—') : '—', role: idx.role >= 0 ? clean(r[idx.role]) : '' };
    const ex = findStaff(pin);
    if (ex) { Object.assign(ex, staff); res.updated++; } else { STAFF().push(staff); res.added++; }
    res.imported++;
  }
  save();
  return res;
}

// ---------- HTTP plumbing ----------
function send(res, code, body, type, extra) {
  const isObj = typeof body !== 'string';
  res.writeHead(code, Object.assign({ 'Content-Type': type || (isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8'), 'Cache-Control': 'no-store' }, extra || {}));
  res.end(isObj ? JSON.stringify(body, null, 2) : body);
}
function readBody(req) { return new Promise((resolve) => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e6) req.destroy(); }); req.on('end', () => resolve(b)); }); }
function json(b) { try { return b ? JSON.parse(b) : {}; } catch { return {}; } }
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.csv': 'text/csv' };
const mask = v => v ? '••••' + String(v).slice(-4) : '';

function publicState(host) {
  const c = CH();
  const isSample = STAFF().length === SAMPLE_STAFF.length && STAFF().every(s => SAMPLE_STAFF.some(x => x.pin === s.pin && x.name === s.name));
  return {
    sandbox: true, product: PRODUCT, organization: ORG(), notice: isSample ? 'Demo workspace — Example Demo Employees (sample names).' : 'Employee roster loaded (' + STAFF().length + ' employees).',
    protocol: 'ZKTeco / eSSL ADMS (iclock) push protocol',
    endpoints: { handshake: 'GET /iclock/cdata?SN=<serial>&options=all', push: 'POST /iclock/cdata?SN=<serial>&table=ATTLOG', poll: 'GET /iclock/getrequest?SN=<serial>', pushUrl: host ? 'https://' + host + '/iclock/cdata' : null },
    today: todayIST(), shift: SHIFT(), staffLabel: isSample ? 'Example Demo Employees' : 'Employee Roster', staff: STAFF(), isSampleRoster: isSample,
    channels: {
      teams: c.teamsWebhookUrl ? 'live' : 'sandbox', teamsKind: teamsKind(c.teamsWebhookUrl), teamsHost: c.teamsWebhookUrl ? (() => { try { return new URL(c.teamsWebhookUrl).hostname; } catch { return ''; } })() : '',
      whatsapp: waLiveReady() ? 'live' : 'sandbox', waRecipient: mask(waTarget()), recipientWhatsApp: SHIFT().recipientWhatsApp || '',
      waPhoneNumberId: c.waPhoneNumberId ? mask(c.waPhoneNumberId) : ''
    },
    storage: { file: DATA_FILE, persistent: !saveError, saveError },
    devices, logs: ST().logs, notifications: ST().notifications
  };
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  try {
    // ---- ADMS / iclock protocol ----
    if (p === '/iclock/cdata' && req.method === 'GET') {
      const sn = u.searchParams.get('SN') || 'UNKNOWN';
      devices[sn] = Object.assign(devices[sn] || {}, { sn, lastHandshake: new Date().toISOString(), ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress });
      return send(res, 200, 'GET OPTION FROM: ' + sn + '\nATTLOGStamp=0\nOPERLOGStamp=9999\nATTPHOTOStamp=None\nErrorDelay=30\nDelay=30\nTransTimes=00:00;14:05\nTransInterval=1\nTransFlag=TransData AttLog\tOpLog\tEnrollUser\nTimeZone=5.5\nRealtime=1\nEncrypt=None\nServerVer=2.4.1\n');
    }
    if (p === '/iclock/cdata' && req.method === 'POST') {
      const sn = u.searchParams.get('SN') || 'UNKNOWN'; const table = (u.searchParams.get('table') || '').toUpperCase();
      const body = await readBody(req);
      devices[sn] = Object.assign(devices[sn] || {}, { sn, lastPush: new Date().toISOString() });
      if (table === 'ATTLOG') { const c = await ingest(sn, body); return send(res, 200, 'OK: ' + c.length); }
      return send(res, 200, 'OK');
    }
    if ((p === '/iclock/getrequest' || p === '/iclock/devicecmd') && (req.method === 'GET' || req.method === 'POST')) {
      const sn = u.searchParams.get('SN'); if (sn) devices[sn] = Object.assign(devices[sn] || {}, { sn, lastPoll: new Date().toISOString() });
      return send(res, 200, 'OK');
    }
    // ---- REST API ----
    if (p === '/api/health') return send(res, 200, { ok: true, time: new Date().toISOString(), storage: DATA_FILE });
    if (p === '/api/state' && req.method === 'GET') return send(res, 200, publicState(host));
    if (p === '/api/reset' && req.method === 'POST') {
      db.state = freshState(); devices = {}; save();
      return send(res, 200, { ok: true, message: 'Attendance logs and notifications cleared. Staff roster, shift rules and channel settings kept.' });
    }
    // ---- staff roster ----
    if (p === '/api/staff' && req.method === 'GET') return send(res, 200, { staff: STAFF() });
    if (p === '/api/staff' && req.method === 'POST') {
      const b = json(await readBody(req));
      const pin = clean(b.pin); const name = clean(b.name);
      if (!pin || !name) return send(res, 400, { error: 'PIN and Name are required' });
      if (!/^[\w.-]{1,24}$/.test(pin)) return send(res, 400, { error: 'PIN must be 1-24 letters/digits' });
      const ex = findStaff(pin);
      const staff = { pin, name: name.slice(0, 80), dept: clean(b.dept || b.department).slice(0, 60) || '—', role: clean(b.role).slice(0, 60) };
      if (ex) Object.assign(ex, staff); else STAFF().push(staff);
      save();
      return send(res, 200, { ok: true, action: ex ? 'updated' : 'added', staff, total: STAFF().length });
    }
    if (p.startsWith('/api/staff/') && req.method === 'DELETE') {
      const pin = decodeURIComponent(p.slice('/api/staff/'.length));
      const before = STAFF().length;
      db.staff = STAFF().filter(s => s.pin !== pin);
      if (db.staff.length === before) return send(res, 404, { error: 'No staff with PIN ' + pin });
      save();
      return send(res, 200, { ok: true, removed: pin, total: STAFF().length });
    }
    if (p === '/api/staff/import-csv' && req.method === 'POST') {
      const raw = await readBody(req);
      let text = raw;
      if ((req.headers['content-type'] || '').includes('application/json')) { const b = json(raw); text = b.csv || b.text || ''; }
      const r = importCsv(text);
      return send(res, 200, Object.assign({ ok: true, total: STAFF().length }, r));
    }
    if (p === '/api/staff/restore-sample' && req.method === 'POST') {
      db.staff = SAMPLE_STAFF.map(s => Object.assign({}, s)); save();
      return send(res, 200, { ok: true, staff: STAFF() });
    }
    if (p === '/api/staff/sample.csv' && req.method === 'GET') {
      const csv = 'PIN,Name,Department,Role\n' + SAMPLE_STAFF.map(s => [s.pin, '"' + s.name + '"', '"' + s.dept + '"', '"' + s.role + '"'].join(',')).join('\n') + '\n';
      return send(res, 200, csv, 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="pulseattend-employees-sample.csv"' });
    }
    // ---- shift rules ----
    if (p === '/api/config/shift' && req.method === 'POST') {
      const b = json(await readBody(req));
      const sh = SHIFT(); const next = Object.assign({}, sh);
      if ('start' in b) { if (!validHM(clean(b.start))) return send(res, 400, { error: 'Shift start must be HH:MM (24h)' }); next.start = clean(b.start); }
      if ('absentCheckAt' in b) { if (!validHM(clean(b.absentCheckAt))) return send(res, 400, { error: 'Absent roll-call time must be HH:MM (24h)' }); next.absentCheckAt = clean(b.absentCheckAt); }
      if ('graceMinutes' in b) { const g = Number(b.graceMinutes); if (!Number.isFinite(g) || g < 0 || g > 240) return send(res, 400, { error: 'Grace minutes must be 0-240' }); next.graceMinutes = Math.round(g); }
      if ('orgName' in b) next.orgName = clean(b.orgName).slice(0, 100) || ORG_DEFAULT;
      if ('recipientName' in b) next.recipientName = clean(b.recipientName).slice(0, 80) || ALERT_ROLE_DEFAULT;
      if ('recipientWhatsApp' in b) {
        const w = clean(b.recipientWhatsApp);
        if (w && (digits(w).length < 8 || digits(w).length > 15)) return send(res, 400, { error: 'WhatsApp number must include country code, e.g. +91XXXXXXXXXX' });
        next.recipientWhatsApp = w ? '+' + digits(w) : '';
      }
      db.shift = next; save();
      return send(res, 200, { ok: true, shift: SHIFT() });
    }
    // ---- simulation ----
    if (p === '/api/simulate/punch' && req.method === 'POST') {
      const b = json(await readBody(req));
      if (!STAFF().length) return send(res, 400, { error: 'Roster is empty — add staff first' });
      const staff = findStaff(b.pin || STAFF()[0].pin); if (!staff) return send(res, 400, { error: 'Unknown staff PIN' });
      let time = String(b.time || '08:50'); if (/^\d{2}:\d{2}$/.test(time)) time += ':00';
      if (!/^\d{2}:\d{2}:\d{2}$/.test(time)) return send(res, 400, { error: 'time must be HH:MM' });
      const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : todayIST();
      const sn = b.sn || 'SIM-PULSE-01';
      const payload = admsLine(staff.pin, date, time, b.status, b.verify);
      const r = await selfPostAdms(sn, payload);
      return send(res, 200, { ok: true, adms: { request: 'POST /iclock/cdata?SN=' + sn + '&table=ATTLOG', body: payload, response: r.body }, log: ST().logs[ST().logs.length - 1] });
    }
    if (p === '/api/simulate/absent-check' && req.method === 'POST') {
      const b = json(await readBody(req));
      const r = await absentCheck(b.date, b.at);
      return send(res, 200, { ok: true, absent: r.absent, notification: r.notification });
    }
    if (p === '/api/simulate/timeline' && req.method === 'POST') {
      if (!STAFF().length) return send(res, 400, { error: 'Roster is empty — add staff first' });
      db.state = freshState();
      const date = todayIST(); const sn = 'SIM-PULSE-01';
      const start = minutesOf(SHIFT().start); const grace = Number(SHIFT().graceMinutes);
      const roster = STAFF();
      // Offsets relative to shift start: on-time, on-time, within grace, late, late; staff with no entry stay absent.
      const plan = [
        { off: -12, sec: 12, label: 'On-time punch' },
        { off: -12, sec: 40, label: 'On-time punch' },
        { off: Math.max(1, Math.min(5, grace)), sec: 27, label: 'Within ' + grace + '-min grace' },
        { off: grace + 7, sec: 3, label: 'Late punch (+' + (grace + 7) + ' min)' },
        { off: grace + 19, sec: 51, label: 'Late punch (+' + (grace + 19) + ' min)' }
      ];
      const punches = [];
      if (roster.length >= 5) {
        [0, 1, 2, 3, 4].forEach((pi, i) => { if (i === 1) return; punches.push(Object.assign({ staff: roster[pi] }, plan[i])); }); // roster[1] never punches -> absent
      } else {
        roster.forEach((s, i) => punches.push(Object.assign({ staff: s }, plan[Math.min(i, plan.length - 1)])));
      }
      const timeline = [];
      for (const s of punches) {
        const at = toHHMM(start + s.off) + ':' + String(s.sec).padStart(2, '0');
        const body = admsLine(s.staff.pin, date, at, '0', '1');
        const r = await selfPostAdms(sn, body);
        timeline.push({ time: fmt12(at), event: s.label, staff: s.staff.name, adms: body, response: r.body });
      }
      const a = await absentCheck(date, SHIFT().absentCheckAt);
      timeline.push({ time: fmt12(SHIFT().absentCheckAt + ':00'), event: 'Absent roll-call check', staff: a.absent.map(x => x.name).join(', ') || 'none', response: 'Summary sent to ' + (SHIFT().recipientName || ALERT_ROLE_DEFAULT) });
      return send(res, 200, { ok: true, date, timeline, notifications: ST().notifications.length, logs: ST().logs.length });
    }
    // ---- channels ----
    if (p === '/api/config/channels' && req.method === 'POST') {
      const b = json(await readBody(req));
      const c = CH();
      if ('teamsWebhookUrl' in b) { const t = clean(b.teamsWebhookUrl); if (t && !/^https:\/\//i.test(t)) return send(res, 400, { error: 'Teams webhook must be an https URL' }); c.teamsWebhookUrl = t; }
      if ('waPhoneNumberId' in b) c.waPhoneNumberId = clean(b.waPhoneNumberId);
      if ('waAccessToken' in b && clean(b.waAccessToken) !== '') c.waAccessToken = clean(b.waAccessToken);
      if (b.clearWaToken) c.waAccessToken = '';
      if ('waRecipient' in b) c.waRecipient = clean(b.waRecipient);
      if ('recipientWhatsApp' in b) { const w = clean(b.recipientWhatsApp); SHIFT().recipientWhatsApp = w ? '+' + digits(w) : ''; }
      save();
      let test = null;
      if (b.sendTest) {
        test = await notify({ type: 'test', severity: 'good', title: 'Test alert — PulseAttend connected',
          facts: [['Channel check', 'Teams + WhatsApp'], ['Sent at', new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST']],
          whatsappText: '*' + ORG() + '*\n✅ Test alert from PulseAttend.\nIf you can read this, delivery works.' });
      }
      return send(res, 200, { ok: true, channels: publicState(host).channels, test: test ? test.delivery : null });
    }
    // ---- static ----
    if (req.method === 'GET') {
      const f = p === '/' ? 'index.html' : p.slice(1);
      const full = path.normalize(path.join(PUBLIC_DIR, f));
      if (full.startsWith(PUBLIC_DIR) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
        return fs.createReadStream(full).pipe(res);
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
});

server.listen(PORT, () => console.log('PulseAttend listening on ' + PORT + ' (storage: ' + DATA_FILE + ')'));
