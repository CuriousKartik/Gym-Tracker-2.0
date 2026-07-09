const STORAGE_KEY_PASS = 'gym-admin-pass';
const STORAGE_KEY_MEMBERS = 'gym-members';
const STORAGE_KEY_SETTINGS = 'gym-settings';

const AUTO_LOCK_MS = 5 * 60 * 1000; // 5 minutes idle
const BACKUP_REMIND_DAYS = 7;

let state = {
  screen: 'loading', // loading | setup | login | dashboard
  members: [],
  settings: { theme: 'dark', lastBackup: null },
  loginError: '',
  setupError: '',
  query: '',
  statusFilter: 'all',
  activeTab: 'roster', // roster | revenue | leaderboard
  modal: null, // null | {type:'add'} | {type:'edit', id} | {type:'renew', id} | {type:'scan'} | {type:'showqr', id} | {type:'profile', id}
  toast: '',
  scanError: ''
};

const PLAN_OPTIONS = [
  { label:'1 Month', days:30 },
  { label:'3 Months', days:90 },
  { label:'6 Months', days:180 },
  { label:'12 Months', days:365 },
  { label:'Custom (days)', days:null }
];

function fmtDate(iso){
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric' });
}
function todayISO(){
  return new Date().toISOString().slice(0,10);
}
function fmtTime(d){
  return d.toLocaleTimeString('en-IN', { hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:true });
}
function addDays(iso, days){
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() + Number(days));
  return d.toISOString().slice(0,10);
}
function daysBetween(fromISO, toISO){
  const a = new Date(fromISO + 'T00:00:00');
  const b = new Date(toISO + 'T00:00:00');
  return Math.round((b - a) / 86400000);
}
function computeStatus(member){
  const diff = daysBetween(todayISO(), member.expiryDate);
  if(diff < 0) return 'expired';
  if(diff <= 7) return 'expiring';
  return 'active';
}
function showToast(msg){
  state.toast = msg;
  render();
  setTimeout(()=>{ state.toast=''; render(); }, 2200);
}

async function loadPass(){
  try{
    return localStorage.getItem(STORAGE_KEY_PASS);
  }catch(e){ return null; }
}
async function savePass(pass){
  try{ localStorage.setItem(STORAGE_KEY_PASS, pass); }catch(e){}
}
/* ---------------- Member IDs (feature: unique member IDs) ---------------- */
function nextMemberCode(list){
  let max = 0;
  list.forEach(m=>{
    const match = /^GM-(\d+)$/.exec(m.memberCode || '');
    if(match) max = Math.max(max, Number(match[1]));
  });
  return `GM-${String(max+1).padStart(4,'0')}`;
}
// Backfills a human-readable, unique Member ID for any member that
// pre-dates this field (keeps existing internal `id` untouched so QR
// codes and check-in history already saved on devices keep working).
function ensureMemberCodes(list){
  let changed = false;
  const out = [];
  list.forEach(m=>{
    if(m.memberCode){ out.push(m); return; }
    changed = true;
    out.push({ ...m, memberCode: nextMemberCode(out) });
  });
  return { list: out, changed };
}
// Old builds stored one check-in per calendar day as a bare 'YYYY-MM-DD'
// string. New builds store full ISO timestamps so a check-in can expire
// after exactly 12 hours. This upgrades old entries in place, once.
function migrateCheckins(list){
  let changed = false;
  const out = list.map(m=>{
    const checkins = m.checkins || [];
    const upgraded = checkins.map(c=>{
      if(/^\d{4}-\d{2}-\d{2}$/.test(c)){
        changed = true;
        return `${c}T09:00:00.000Z`;
      }
      return c;
    });
    return checkins.length ? { ...m, checkins: upgraded } : m;
  });
  return { list: out, changed };
}
async function loadMembers(){
  try{
    const raw = localStorage.getItem(STORAGE_KEY_MEMBERS);
    let list = raw ? JSON.parse(raw) : [];
    const codeStep = ensureMemberCodes(list);
    const checkinStep = migrateCheckins(codeStep.list);
    list = checkinStep.list;
    if(codeStep.changed || checkinStep.changed){
      try{ localStorage.setItem(STORAGE_KEY_MEMBERS, JSON.stringify(list)); }catch(e){}
    }
    return list;
  }catch(e){ return []; }
}
async function saveMembers(list){
  state.members = list;
  try{
    localStorage.setItem(STORAGE_KEY_MEMBERS, JSON.stringify(list));
  }catch(e){
    showToast('Could not save — try again');
  }
}
async function loadSettings(){
  try{
    const raw = localStorage.getItem(STORAGE_KEY_SETTINGS);
    return raw ? { theme:'dark', lastBackup:null, ...JSON.parse(raw) } : { theme:'dark', lastBackup:null };
  }catch(e){ return { theme:'dark', lastBackup:null }; }
}
async function saveSettings(settings){
  state.settings = settings;
  try{
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(settings));
  }catch(e){}
}

/* ---------------- OS notifications (notification drawer) ---------------- */
let notifyPermissionAsked = false;
async function ensureNotifyPermission(){
  if(!('Notification' in window)) return false;
  if(Notification.permission === 'granted') return true;
  if(Notification.permission === 'denied') return false;
  if(notifyPermissionAsked) return Notification.permission === 'granted';
  notifyPermissionAsked = true;
  try{
    const perm = await Notification.requestPermission();
    return perm === 'granted';
  }catch(e){ return false; }
}
async function notify(title, body, tag){
  const ok = await ensureNotifyPermission();
  if(!ok) return;
  try{
    if(navigator.serviceWorker && navigator.serviceWorker.getRegistration){
      const reg = await navigator.serviceWorker.getRegistration();
      if(reg && reg.showNotification){
        reg.showNotification(title, { body, tag, icon:'icon-192.png', badge:'icon-192.png' });
        return;
      }
    }
    new Notification(title, { body, tag, icon:'icon-192.png' });
  }catch(e){ /* notifications not available on this device/browser — fail silently, toast already covers it */ }
}
// Once per dashboard session, nudge the admin about pending dues so it
// shows up in the OS notification drawer even if they don't open Revenue.
let pendingDuesNotified = false;
function notifyPendingDuesSummary(){
  if(pendingDuesNotified) return;
  const list = membersWithDue();
  if(list.length === 0) return;
  pendingDuesNotified = true;
  notify(
    `${list.length} payment${list.length>1?'s':''} pending`,
    `Total due: ₹${totalDue().toLocaleString('en-IN')} across ${list.length} member${list.length>1?'s':''}.`,
    'pending-dues-summary'
  );
}

/* ---------------- Fitness helpers ---------------- */
function computeBMI(weightKg, heightCm){
  if(!weightKg || !heightCm) return null;
  const h = heightCm / 100;
  const bmi = weightKg / (h*h);
  return Math.round(bmi * 10) / 10;
}
function bmiCategory(bmi){
  if(bmi === null) return '';
  if(bmi < 18.5) return 'Underweight';
  if(bmi < 25) return 'Normal';
  if(bmi < 30) return 'Overweight';
  return 'Obese';
}
function computeStreak(checkins){
  if(!checkins || checkins.length === 0) return 0;
  const dates = [...new Set(checkins.map(c => (c||'').slice(0,10)))].sort().reverse();
  let streak = 0;
  let cursor = todayISO();
  for(const d of dates){
    if(d === cursor){
      streak++;
      cursor = addDays(cursor, -1);
    } else {
      break;
    }
  }
  return streak;
}
const CHECKIN_EXPIRY_MS = 12 * 60 * 60 * 1000; // 12 hours

function lastCheckinTs(m){
  const c = m.checkins || [];
  return c.length ? c[c.length - 1] : null;
}
// A check-in is only "active" for 12 hours after it was scanned/marked —
// after that it automatically expires and the member shows as not
// checked in, even though the historical record is kept for attendance.
function hasActiveCheckin(m){
  const last = lastCheckinTs(m);
  if(!last) return false;
  return (Date.now() - new Date(last).getTime()) < CHECKIN_EXPIRY_MS;
}
function checkinExpiresLabel(m){
  const last = lastCheckinTs(m);
  if(!last) return '';
  const expiresAt = new Date(last).getTime() + CHECKIN_EXPIRY_MS;
  const diff = expiresAt - Date.now();
  if(diff <= 0) return 'Expired';
  const mins = Math.floor(diff/60000);
  const h = Math.floor(mins/60), mm = mins%60;
  return h > 0 ? `Expires in ${h}h ${mm}m` : `Expires in ${mm}m`;
}
// Backward-compatible alias used by streaks / attendance-history views,
// which still care about "did they attend on this calendar day" rather
// than the live 12h check-in window.
function hasCheckedInToday(m){
  return (m.checkins || []).some(c => (c || '').slice(0,10) === todayISO());
}
function timeLeftLabel(expiryDate){
  const now = new Date();
  const expiry = new Date(expiryDate + 'T23:59:59');
  const diffMs = expiry - now;
  if(diffMs <= 0){
    return 'EXPIRED';
  }
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if(days > 0) return `${days}d ${hours}h left`;
  if(hours > 0) return `${hours}h ${mins}m left`;
  return `${mins}m left`;
}

/* ---------------- Backup / Restore (feature 1) ---------------- */
async function exportBackup(){
  const payload = {
    app: 'ironline',
    version: 1,
    exportedAt: new Date().toISOString(),
    members: state.members,
    settings: state.settings
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type:'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `gymtrack-backup-${todayISO()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  const settings = { ...state.settings, lastBackup: new Date().toISOString() };
  await saveSettings(settings);
  showToast('Backup downloaded');
  render();
}

function importBackupFile(file){
  const reader = new FileReader();
  reader.onload = async (e) => {
    try{
      const data = JSON.parse(e.target.result);
      if(!data || !Array.isArray(data.members)) throw new Error('bad file');
      const count = data.members.length;
      if(!confirm(`Restore ${count} member${count===1?'':'s'} from this backup? This replaces your current roster.`)) return;
      await saveMembers(data.members);
      if(data.settings){
        await saveSettings({ ...state.settings, ...data.settings, lastBackup: new Date().toISOString() });
      }
      showToast('Backup restored');
      render();
    }catch(err){
      showToast('Could not read that backup file');
    }
  };
  reader.readAsText(file);
}

function daysSince(isoDateTime){
  if(!isoDateTime) return Infinity;
  return Math.floor((Date.now() - new Date(isoDateTime).getTime()) / 86400000);
}

/* ---------------- Revenue (feature 6, 7, 8) ---------------- */
function currentMonthKey(){
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
}
function paymentMonthKey(iso){
  return iso.slice(0,7);
}
function allPayments(){
  const out = [];
  state.members.forEach(m => {
    (m.payments || []).forEach(p => out.push({ ...p, memberName: m.name }));
  });
  return out;
}
function revenueThisMonth(){
  const mk = currentMonthKey();
  return allPayments().filter(p => paymentMonthKey(p.date) === mk).reduce((sum,p)=>sum+Number(p.amount||0),0);
}
function revenueByPlan(){
  const mk = currentMonthKey();
  const byPlan = {};
  allPayments().filter(p => paymentMonthKey(p.date) === mk).forEach(p => {
    const label = p.planLabel || 'Unspecified';
    byPlan[label] = (byPlan[label] || 0) + Number(p.amount||0);
  });
  return byPlan;
}
function totalDue(){
  return state.members.reduce((sum,m)=>sum + Number(m.amountDue||0), 0);
}
function membersWithDue(){
  return state.members.filter(m => Number(m.amountDue||0) > 0).sort((a,b)=>Number(b.amountDue)-Number(a.amountDue));
}
function currentYear(){
  return new Date().getFullYear();
}
function revenueThisYear(){
  const y = String(currentYear());
  return allPayments().filter(p => (p.date||'').slice(0,4) === y).reduce((sum,p)=>sum+Number(p.amount||0),0);
}
function revenueAllTime(){
  return allPayments().reduce((sum,p)=>sum+Number(p.amount||0),0);
}
function revenueByMonthThisYear(){
  const y = String(currentYear());
  const byMonth = {};
  allPayments().filter(p => (p.date||'').slice(0,4) === y).forEach(p => {
    const mk = paymentMonthKey(p.date);
    byMonth[mk] = (byMonth[mk] || 0) + Number(p.amount||0);
  });
  return byMonth;
}
function pendingPaymentsCount(){
  return state.members.filter(m => Number(m.amountDue||0) > 0).length;
}
// Renewals: memberships expiring within the next N days that still need
// a renewal payment collected.
function upcomingRenewals(days=30){
  return state.members
    .filter(m => { const d = daysBetween(todayISO(), m.expiryDate); return d >= 0 && d <= days; })
    .sort((a,b)=> a.expiryDate.localeCompare(b.expiryDate));
}
function exportMonthlyCSV(){
  const mk = currentMonthKey();
  const rows = [['Date','Member','Plan','Amount (INR)']];
  allPayments()
    .filter(p => paymentMonthKey(p.date) === mk)
    .sort((a,b)=>a.date.localeCompare(b.date))
    .forEach(p => rows.push([p.date, p.memberName, p.planLabel || '', p.amount]));
  const total = revenueThisMonth();
  rows.push([]);
  rows.push(['','','Total', total]);
  const csv = rows.map(r => r.map(cell => {
    const s = String(cell ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g,'""')}"` : s;
  }).join(',')).join('\n');
  const blob = new Blob([csv], { type:'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `gymtrack-revenue-${mk}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('Report exported');
}

/* ---------------- Leaderboard (feature 10) ---------------- */
function topStreaks(n=5){
  return state.members
    .map(m => ({ id:m.id, name:m.name, streak: computeStreak(m.checkins) }))
    .filter(m => m.streak > 0)
    .sort((a,b)=> b.streak - a.streak)
    .slice(0, n);
}

/* ---------------- Sound / haptic (feature 15) ---------------- */
let checkinAudio = null;
function playCheckinSound(){
  try{
    checkinAudio = checkinAudio || new Audio('success.mp3');
    checkinAudio.currentTime = 0;
    checkinAudio.play().catch(()=>{});
  }catch(e){ /* audio not available, ignore */ }
  if(navigator.vibrate){ try{ navigator.vibrate(60); }catch(e){} }
}

/* ---------------- Theme (feature 14) ---------------- */
function applyTheme(theme){
  document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
}
async function toggleTheme(){
  const next = state.settings.theme === 'light' ? 'dark' : 'light';
  const settings = { ...state.settings, theme: next };
  await saveSettings(settings);
  applyTheme(next);
  render();
}

/* ---------------- Auto-lock (feature 13) ---------------- */
let lastActivity = Date.now();
let autoLockTimer = null;
function registerActivity(){
  lastActivity = Date.now();
}
function startAutoLockWatch(){
  if(autoLockTimer) clearInterval(autoLockTimer);
  autoLockTimer = setInterval(()=>{
    if(state.screen === 'dashboard' && !state.modal && Date.now() - lastActivity > AUTO_LOCK_MS){
      state.screen = 'login';
      state.loginError = '';
      render();
      showToast('Desk locked due to inactivity');
    }
  }, 15000);
}
['click','keydown','touchstart','mousemove'].forEach(evt => {
  document.addEventListener(evt, registerActivity, { passive:true });
});

/* ---------------- QR check-in (feature 3) ---------------- */
let scanStream = null;
let scanRafId = null;
let scanActive = false; // true once camera init has been kicked off for the current modal session

function stopScan(){
  if(scanRafId){ cancelAnimationFrame(scanRafId); scanRafId = null; }
  if(scanStream){ scanStream.getTracks().forEach(t=>t.stop()); scanStream = null; }
  scanActive = false;
}

function setScanError(msg){
  state.scanError = msg;
  const el = document.getElementById('scan-error-text');
  if(el) el.textContent = msg;
}

// Re-attaches an already-running camera stream to whatever <video> element
// currently exists in the DOM. Needed because unrelated re-renders (e.g. a
// toast disappearing) rebuild the modal's HTML, orphaning the old <video>.
function attachStreamToVideo(){
  const video = document.getElementById('scan-video');
  if(video && scanStream){
    video.muted = true;
    video.playsInline = true;
    if(video.srcObject !== scanStream) video.srcObject = scanStream;
    video.play().catch(()=>{});
  }
}

function ensureScanRunning(){
  if(state.modal && state.modal.type === 'scan'){
    if(scanActive){
      attachStreamToVideo();
    } else {
      scanActive = true;
      startScan();
    }
  }
}

async function startScan(){
  setScanError('');
  if(typeof jsQR === 'undefined'){
    setScanError('Loading scanner…');
    render();
    const ok = window.__loadJsQR ? await window.__loadJsQR() : false;
    if(!ok || typeof jsQR === 'undefined'){
      setScanError('Scanner library failed to load. Check your connection and try again.');
      scanActive = false;
      render();
      return;
    }
    setScanError('');
  }
  const video = document.getElementById('scan-video');
  if(!video) return;
  if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
    setScanError('Camera not available. This needs HTTPS (or localhost) and a browser that supports camera access.');
    scanActive = false;
    return;
  }
  try{
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  }catch(e){
    if(e && e.name === 'NotAllowedError'){
      setScanError('Camera permission denied. Enable camera access for this app in your browser/system settings, then try again.');
    } else if(e && e.name === 'NotFoundError'){
      setScanError('No camera found on this device.');
    } else if(e && e.name === 'NotReadableError'){
      setScanError('Camera is busy or unavailable — close other apps using it and try again.');
    } else {
      setScanError('Camera access denied or unavailable. Check your browser/site camera permission.');
    }
    scanActive = false;
    render();
    return;
  }
  attachStreamToVideo();

  const tick = () => {
    if(!state.modal || state.modal.type !== 'scan'){ stopScan(); return; }
    const liveVideo = document.getElementById('scan-video');
    const liveCanvas = document.getElementById('scan-canvas');
    if(!liveVideo || !liveCanvas){
      // modal DOM not ready this frame — try again next frame
      scanRafId = requestAnimationFrame(tick);
      return;
    }
    if(liveVideo.srcObject !== scanStream){
      // DOM was rebuilt since last frame — reattach instead of restarting the camera
      attachStreamToVideo();
    }
    if(liveVideo.readyState === liveVideo.HAVE_ENOUGH_DATA){
      liveCanvas.width = liveVideo.videoWidth;
      liveCanvas.height = liveVideo.videoHeight;
      const ctx = liveCanvas.getContext('2d');
      ctx.drawImage(liveVideo, 0, 0, liveCanvas.width, liveCanvas.height);
      const imageData = ctx.getImageData(0, 0, liveCanvas.width, liveCanvas.height);
      const code = jsQR(imageData.data, imageData.width, imageData.height);
      if(code && code.data){
        handleScannedId(code.data);
        return;
      }
    }
    scanRafId = requestAnimationFrame(tick);
  };
  scanRafId = requestAnimationFrame(tick);
}

async function handleScannedId(scannedId){
  stopScan();
  const needle = (scannedId || '').trim();
  const m = state.members.find(x => x.id === needle || (x.memberCode||'').toLowerCase() === needle.toLowerCase());
  if(!m){
    state.modal = null;
    render();
    showToast('QR not recognized');
    return;
  }
  // Auto check-in on a successful scan (active for 12h), then surface the
  // member's full profile so the desk can see everything at a glance.
  const alreadyIn = hasActiveCheckin(m);
  if(!alreadyIn){
    const checkins = [...(m.checkins || []), new Date().toISOString()];
    const updated = state.members.map(x => x.id === m.id ? {...x, checkins} : x);
    await saveMembers(updated);
    playCheckinSound();
  }
  state.modal = { type:'profile', id: m.id, duplicateScan: alreadyIn };
  render();

  if(alreadyIn){
    const label = checkinExpiresLabel(m);
    showToast(`⚠ ${m.name} already checked in — ${label}`);
    notify('Duplicate check-in scan', `${m.name} (${m.memberCode||m.id}) is already checked in. ${label}.`, 'dup-checkin-'+m.id);
  } else {
    showToast(`${m.name} checked in`);
  }

  const due = Number(m.amountDue || 0);
  if(due > 0){
    notify('Payment pending', `${m.name} (${m.memberCode||m.id}) has ₹${due.toLocaleString('en-IN')} pending.`, 'due-'+m.id);
  }
}

function renderMemberQR(memberId){
  requestAnimationFrame(async ()=>{
    const el = document.getElementById('qr-canvas-holder');
    if(!el) return;
    el.innerHTML = '';
    if(typeof QRCode === 'undefined'){
      el.innerHTML = '<div class="gate-note">Loading QR library…</div>';
      const ok = window.__loadQRCode ? await window.__loadQRCode() : false;
      const el2 = document.getElementById('qr-canvas-holder');
      if(!el2) return; // modal closed while loading
      if(!ok || typeof QRCode === 'undefined'){
        el2.innerHTML = '<div class="gate-note">QR library failed to load — check your connection and try again.</div>';
        return;
      }
      el2.innerHTML = '';
      new QRCode(el2, { text: memberId, width:180, height:180, colorDark:'#1C1C1E', colorLight:'#F2F0EB' });
      return;
    }
    new QRCode(el, { text: memberId, width:180, height:180, colorDark:'#1C1C1E', colorLight:'#F2F0EB' });
  });
}

async function init(){
  state.settings = await loadSettings();
  applyTheme(state.settings.theme);
  const pass = await loadPass();
  if(!pass){
    state.screen = 'setup';
  } else {
    state.screen = 'login';
  }
  render();
  startAutoLockWatch();
}

async function enterDashboard(){
  state.members = await loadMembers();
  state.screen = 'dashboard';
  registerActivity();
  render();
  ensureNotifyPermission().then(ok => { if(ok) notifyPendingDuesSummary(); });
}

/* ---------------- Rendering ---------------- */

function render(){
  const app = document.getElementById('app');
  if(state.screen === 'loading'){
    app.innerHTML = `<div class="gate"></div>`;
  } else if(state.screen === 'setup'){
    app.innerHTML = renderSetup();
  } else if(state.screen === 'login'){
    app.innerHTML = renderLogin();
  } else if(state.screen === 'dashboard'){
    app.innerHTML = renderDashboard();
  }
  if(state.toast){
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = state.toast;
    document.body.appendChild(t);
  }
  attachHandlers();
  if(state.modal && state.modal.type === 'scan'){
    ensureScanRunning();
  }
  if(state.modal && state.modal.type === 'showqr'){
    renderMemberQR(state.modal.id);
  }
}

function renderSetup(){
  return `
  <div class="gate">
    <div class="card-scan">
      <div class="gate-eyebrow">GymTrack · First-time setup</div>
      <h1 class="gate-title display">Set Admin Key</h1>
      <form id="setup-form">
        <div class="field">
          <label for="setup-pass">Create a password</label>
          <input type="password" id="setup-pass" required minlength="4" autocomplete="new-password">
        </div>
        <div class="field">
          <label for="setup-pass2">Confirm password</label>
          <input type="password" id="setup-pass2" required minlength="4" autocomplete="new-password">
        </div>
        ${state.setupError ? `<div class="error-line">${state.setupError}</div>` : ''}
        <button type="submit" class="btn">Create & Enter Desk</button>
      </form>
      <div class="gate-note">This unlocks the admin desk on this device. One admin, kept simple — there's no recovery flow, so keep it somewhere safe.</div>
    </div>
  </div>`;
}

function renderLogin(){
  return `
  <div class="gate">
    <div class="card-scan">
      <div class="gate-eyebrow">GymTrack · Membership Desk</div>
      <h1 class="gate-title display">Admin Sign In</h1>
      <form id="login-form">
        <div class="field">
          <label for="login-pass">Password</label>
          <input type="password" id="login-pass" required autocomplete="current-password">
        </div>
        ${state.loginError ? `<div class="error-line">${state.loginError}</div>` : ''}
        <button type="submit" class="btn">Unlock Desk</button>
      </form>
    </div>
  </div>`;
}

function renderDashboard(){
  const members = state.members.map(m => ({...m, status: computeStatus(m)}));
  const expired = members.filter(m => m.status === 'expired');
  const expiring = members.filter(m => m.status === 'expiring');
  const active = members.filter(m => m.status === 'active');

  let visible = members;
  if(state.query.trim()){
    const q = state.query.trim().toLowerCase();
    visible = visible.filter(m => m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q));
  }
  if(state.statusFilter !== 'all'){
    visible = visible.filter(m => m.status === state.statusFilter);
  }
  visible = visible.slice().sort((a,b)=> a.expiryDate.localeCompare(b.expiryDate));

  const needsBackup = daysSince(state.settings.lastBackup) >= BACKUP_REMIND_DAYS;

  return `
  <div class="topbar">
    <div class="brand">
      <div class="brand-mark"></div>
      <div class="brand-name display">GymTrack Desk</div>
    </div>
    <div class="topbar-right">
      <div class="topbar-date mono" id="topbarClock" data-live-clock="1">${fmtDate(todayISO())} · ${fmtTime(new Date())}</div>
      <button class="icon-btn" data-action="toggle-theme" title="Toggle theme">${state.settings.theme === 'light' ? '🌙' : '☀️'}</button>
      <button class="btn-ghost" data-action="logout">Lock Desk</button>
    </div>
  </div>
  <main>
    ${expired.length > 0 ? `
    <div class="banner">
      <div>
        <div class="banner-title display" style="color:var(--orange)">⚠ ${expired.length} Membership${expired.length>1?'s':''} Expired — Access Blocked</div>
        <div class="banner-body">${expired.map(m=>m.name).join(', ')} — features locked until renewed.</div>
      </div>
    </div>` : ''}

    ${needsBackup ? `
    <div class="banner banner-info">
      <div style="flex:1;">
        <div class="banner-title display" style="color:var(--amber)">⤓ Back Up Your Roster</div>
        <div class="banner-body">${state.settings.lastBackup ? `Last backup was ${daysSince(state.settings.lastBackup)} days ago.` : 'You have never backed up.'} Your data lives only on this device.</div>
      </div>
      <button class="btn-ghost" data-action="export-backup" style="flex-shrink:0;">Back Up Now</button>
    </div>` : ''}

    <div class="stats-row">
      <div class="stat"><div class="stat-num mono">${members.length}</div><div class="stat-label">Total Members</div></div>
      <div class="stat active"><div class="stat-num mono">${active.length}</div><div class="stat-label">Active</div></div>
      <div class="stat expiring"><div class="stat-num mono">${expiring.length}</div><div class="stat-label">Expiring ≤7d</div></div>
      <div class="stat expired"><div class="stat-num mono">${expired.length}</div><div class="stat-label">Expired</div></div>
    </div>

    <div class="tabs">
      <button class="tab-btn ${state.activeTab==='roster'?'active':''}" data-action="tab" data-tab="roster">Roster</button>
      <button class="tab-btn ${state.activeTab==='revenue'?'active':''}" data-action="tab" data-tab="revenue">Revenue</button>
      <button class="tab-btn ${state.activeTab==='leaderboard'?'active':''}" data-action="tab" data-tab="leaderboard">Leaderboard</button>
    </div>

    ${state.activeTab === 'roster' ? renderRosterTab(visible) : ''}
    ${state.activeTab === 'revenue' ? renderRevenueTab() : ''}
    ${state.activeTab === 'leaderboard' ? renderLeaderboardTab() : ''}
  </main>
  ${state.modal ? renderModal() : ''}
  `;
}

function renderRosterTab(visible){
  return `
    <div class="toolbar">
      <input type="text" id="search-input" placeholder="Search by name or email…" value="${escapeAttr(state.query)}">
      <select id="status-filter">
        <option value="all" ${state.statusFilter==='all'?'selected':''}>All statuses</option>
        <option value="active" ${state.statusFilter==='active'?'selected':''}>Active</option>
        <option value="expiring" ${state.statusFilter==='expiring'?'selected':''}>Expiring soon</option>
        <option value="expired" ${state.statusFilter==='expired'?'selected':''}>Expired</option>
      </select>
      <button class="btn-ghost" data-action="open-scan">📷 Scan Check-In</button>
      <button class="btn-ghost" data-action="export-backup">⤓ Backup</button>
      <button class="btn-ghost" data-action="trigger-import">⤒ Restore</button>
      <input type="file" id="import-file-input" accept="application/json" style="display:none;">
      <button class="btn" data-action="open-add" style="width:auto;">+ Add Member</button>
    </div>

    <div class="roster">
      ${visible.length === 0 ? `
        <div class="empty-state">
          <div class="display">No members here</div>
          <div>Add a member to start tracking their membership.</div>
        </div>
      ` : visible.map(m => renderMemberCard(m)).join('')}
    </div>
  `;
}

function renderRevenueTab(){
  const total = revenueThisMonth();
  const yearTotal = revenueThisYear();
  const allTime = revenueAllTime();
  const byPlan = revenueByPlan();
  const byMonth = revenueByMonthThisYear();
  const due = membersWithDue();
  const dueTotal = totalDue();
  const pendingCount = pendingPaymentsCount();
  const renewals = upcomingRenewals(30);

  return `
    <div class="stats-row">
      <div class="stat active"><div class="stat-num mono">₹${total.toLocaleString('en-IN')}</div><div class="stat-label">Revenue This Month</div></div>
      <div class="stat active"><div class="stat-num mono">₹${yearTotal.toLocaleString('en-IN')}</div><div class="stat-label">Revenue This Year</div></div>
      <div class="stat expiring"><div class="stat-num mono">₹${dueTotal.toLocaleString('en-IN')}</div><div class="stat-label">Total Pending Due</div></div>
      <div class="stat expiring"><div class="stat-num mono">${pendingCount}</div><div class="stat-label">Members With Dues</div></div>
    </div>
    <div class="stats-row" style="grid-template-columns:1fr 1fr;">
      <div class="stat"><div class="stat-num mono">₹${allTime.toLocaleString('en-IN')}</div><div class="stat-label">All-Time Revenue</div></div>
      <div class="stat"><div class="stat-num mono">${renewals.length}</div><div class="stat-label">Renewals Due (30d)</div></div>
    </div>

    <div class="toolbar">
      <div style="flex:1; color:var(--muted); font-size:13px;">Monthly income, ${currentYear()}</div>
      <button class="btn-ghost" data-action="export-csv">⤓ Export Monthly Report (CSV)</button>
    </div>
    <div class="roster" style="margin-bottom:24px;">
      ${Object.keys(byMonth).length === 0 ? `
        <div class="empty-state"><div class="display">No payments yet this year</div></div>
      ` : Object.entries(byMonth).sort((a,b)=>a[0].localeCompare(b[0])).map(([mk, amt]) => `
        <div class="member-card">
          <div class="member-main">
            <div class="member-name">${new Date(mk+'-01T00:00:00').toLocaleDateString('en-IN',{month:'long',year:'numeric'})}</div>
          </div>
          <div class="mono-val" style="font-size:16px;">₹${amt.toLocaleString('en-IN')}</div>
        </div>
      `).join('')}
    </div>

    <div class="toolbar"><div style="flex:1; color:var(--muted); font-size:13px;">Breakdown by plan, this month</div></div>
    <div class="roster" style="margin-bottom:24px;">
      ${Object.keys(byPlan).length === 0 ? `
        <div class="empty-state"><div class="display">No payments yet this month</div></div>
      ` : Object.entries(byPlan).map(([label, amt]) => `
        <div class="member-card">
          <div class="member-main">
            <div class="member-name">${escapeHtml(label)}</div>
          </div>
          <div class="mono-val" style="font-size:16px;">₹${amt.toLocaleString('en-IN')}</div>
        </div>
      `).join('')}
    </div>

    <div class="toolbar"><div style="flex:1; color:var(--muted); font-size:13px;">Members with pending dues</div></div>
    <div class="roster" style="margin-bottom:24px;">
      ${due.length === 0 ? `
        <div class="empty-state"><div class="display">No pending dues</div><div>Everyone is paid up.</div></div>
      ` : due.map(m => `
        <div class="member-card">
          <div class="member-main">
            <div class="member-name">${escapeHtml(m.name)} <span class="member-id-tag mono">${escapeHtml(m.memberCode||'')}</span></div>
            <div class="member-email">${escapeHtml(m.email)}</div>
          </div>
          <div class="stamp expiring">₹${Number(m.amountDue).toLocaleString('en-IN')} Due</div>
          <div class="member-actions">
            <button class="icon-btn" data-action="mark-paid" data-id="${m.id}">Mark Paid</button>
          </div>
        </div>
      `).join('')}
    </div>

    <div class="toolbar"><div style="flex:1; color:var(--muted); font-size:13px;">Membership renewals due within 30 days</div></div>
    <div class="roster">
      ${renewals.length === 0 ? `
        <div class="empty-state"><div class="display">No renewals due soon</div></div>
      ` : renewals.map(m => `
        <div class="member-card">
          <div class="member-main">
            <div class="member-name">${escapeHtml(m.name)} <span class="member-id-tag mono">${escapeHtml(m.memberCode||'')}</span></div>
            <div class="member-email">Expires ${fmtDate(m.expiryDate)}</div>
          </div>
          <div class="member-actions">
            <button class="icon-btn" data-action="renew" data-id="${m.id}">Renew</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderLeaderboardTab(){
  const top = topStreaks(5);
  return `
    <div class="roster">
      ${top.length === 0 ? `
        <div class="empty-state"><div class="display">No streaks yet</div><div>Check-ins build up daily streaks — nobody has one going yet.</div></div>
      ` : top.map((m, i) => `
        <div class="member-card">
          <div class="member-main">
            <div class="member-name">${i===0?'🥇':i===1?'🥈':i===2?'🥉':`#${i+1}`} ${escapeHtml(m.name)}</div>
          </div>
          <div class="mono-val" style="font-size:16px;">🔥 ${m.streak}d streak</div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderMemberCard(m){
  const daysLeft = daysBetween(todayISO(), m.expiryDate);
  const stampLabel = m.status === 'expired' ? 'Expired' : m.status === 'expiring' ? 'Expiring' : 'Active';
  const daysText = m.status === 'expired' ? `${Math.abs(daysLeft)}d overdue` : `${daysLeft}d left`;
  const bmi = computeBMI(m.weight, m.height);
  const streak = computeStreak(m.checkins);
  const checkedIn = hasActiveCheckin(m);
  const due = Number(m.amountDue || 0);
  return `
  <div class="member-card">
    <div class="member-main">
      <div class="member-name">${escapeHtml(m.name)} <span class="member-id-tag mono">${escapeHtml(m.memberCode||'')}</span></div>
      <div class="member-email">${escapeHtml(m.email)}${m.phone ? ' · ' + escapeHtml(m.phone) : ''}</div>
      <div class="member-meta">
        <div class="meta-item">Fee <span class="mono-val">₹${Number(m.fee).toLocaleString('en-IN')}</span></div>
        <div class="meta-item">Joined <span class="mono-val">${fmtDate(m.startDate)}</span></div>
        <div class="meta-item">Expires <span class="mono-val">${fmtDate(m.expiryDate)}</span></div>
        <div class="meta-item"><span class="mono-val">${daysText}</span></div>
        <div class="meta-item">Timer <span class="mono-val timer-live" data-expiry="${m.expiryDate}">${timeLeftLabel(m.expiryDate)}</span></div>
        <div class="meta-item">Streak <span class="mono-val">🔥 ${streak}d</span></div>
        ${bmi !== null ? `<div class="meta-item">BMI <span class="mono-val">${bmi} (${bmiCategory(bmi)})</span></div>` : ''}
        ${due > 0 ? `<div class="meta-item">Due <span class="mono-val" style="color:var(--amber);">₹${due.toLocaleString('en-IN')}</span></div>` : ''}
      </div>
    </div>
    <div class="stamp ${m.status}">${stampLabel}</div>
    <div class="member-actions">
      <button class="icon-btn ${checkedIn?'checked-in':''}" data-action="checkin" data-id="${m.id}" ${checkedIn?'disabled':''} title="${checkedIn?checkinExpiresLabel(m):'Mark check-in (active for 12h)'}">${checkedIn?'✓ Checked In':'Check In'}</button>
      <button class="icon-btn" data-action="view-profile" data-id="${m.id}">Profile</button>
      <button class="icon-btn" data-action="showqr" data-id="${m.id}">QR</button>
      <button class="icon-btn" data-action="renew" data-id="${m.id}">Renew</button>
      <button class="icon-btn" data-action="edit" data-id="${m.id}">Edit</button>
      <button class="icon-btn danger" data-action="delete" data-id="${m.id}">Delete</button>
    </div>
  </div>`;
}

function renderModal(){
  if(state.modal.type === 'add' || state.modal.type === 'edit'){
    const editing = state.modal.type === 'edit';
    const m = editing ? state.members.find(x=>x.id===state.modal.id) : null;
    return `
    <div class="modal-backdrop" data-action="backdrop">
      <div class="modal">
        <h2 class="modal-title display">${editing?'Edit Member':'Add New Member'}</h2>
        ${editing ? `<div class="gate-note" style="margin-bottom:14px;">Member ID: <span class="mono-val mono">${escapeHtml(m.memberCode||'')}</span> (auto-assigned)</div>` : `<div class="gate-note" style="margin-bottom:14px;">A unique Member ID is assigned automatically when you save.</div>`}
        <form id="member-form">
          <div class="field">
            <label for="f-name">Full name</label>
            <input type="text" id="f-name" required value="${escapeAttr(m?m.name:'')}">
          </div>
          <div class="field">
            <label for="f-email">Email</label>
            <input type="email" id="f-email" required value="${escapeAttr(m?m.email:'')}">
          </div>
          <div class="field">
            <label for="f-phone">Phone</label>
            <input type="tel" id="f-phone" value="${escapeAttr(m && m.phone ? m.phone : '')}">
          </div>
          <div class="form-row-2">
            <div class="field">
              <label for="f-fee">Fee (₹)</label>
              <input type="number" id="f-fee" required min="0" step="1" value="${m?m.fee:''}">
            </div>
            <div class="field">
              <label for="f-start">Start date</label>
              <input type="date" id="f-start" required value="${m?m.startDate:todayISO()}">
            </div>
          </div>
          <div class="form-row-2">
            <div class="field">
              <label for="f-plan">Plan</label>
              <select id="f-plan">
                ${PLAN_OPTIONS.map((p,i)=>`<option value="${i}" ${editing && p.days===null ? '':''}>${p.label}</option>`).join('')}
              </select>
            </div>
            <div class="field" id="custom-days-field" style="display:none;">
              <label for="f-custom-days">Days</label>
              <input type="number" id="f-custom-days" min="1" value="30">
            </div>
          </div>
          <div class="form-row-2">
            <div class="field">
              <label for="f-height">Height (cm)</label>
              <input type="number" id="f-height" min="0" step="0.1" value="${m && m.height ? m.height : ''}">
            </div>
            <div class="field">
              <label for="f-weight">Weight (kg)</label>
              <input type="number" id="f-weight" min="0" step="0.1" value="${m && m.weight ? m.weight : ''}">
            </div>
          </div>
          <div class="field">
            <label for="f-due">Amount due / pending balance (₹)</label>
            <input type="number" id="f-due" min="0" step="1" value="${m && m.amountDue ? m.amountDue : 0}">
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-ghost" data-action="close-modal">Cancel</button>
            <button type="submit" class="btn">${editing?'Save Changes':'Add Member'}</button>
          </div>
        </form>
      </div>
    </div>`;
  }
  if(state.modal.type === 'renew'){
    const m = state.members.find(x=>x.id===state.modal.id);
    return `
    <div class="modal-backdrop" data-action="backdrop">
      <div class="modal">
        <h2 class="modal-title display">Renew — ${escapeHtml(m.name)}</h2>
        <div class="gate-note" style="margin-bottom:16px;">Current expiry: <span class="mono-val mono">${fmtDate(m.expiryDate)}</span></div>
        <form id="renew-form">
          <div class="field">
            <label for="r-plan">Extend by</label>
            <select id="r-plan">
              ${PLAN_OPTIONS.map((p,i)=>`<option value="${i}">${p.label}</option>`).join('')}
            </select>
          </div>
          <div class="field" id="renew-custom-field" style="display:none;">
            <label for="r-custom-days">Days</label>
            <input type="number" id="r-custom-days" min="1" value="30">
          </div>
          <div class="field">
            <label for="r-fee">New fee paid (₹)</label>
            <input type="number" id="r-fee" min="0" step="1" value="${m.fee}">
          </div>
          <div class="modal-actions">
            <button type="button" class="btn-ghost" data-action="close-modal">Cancel</button>
            <button type="submit" class="btn">Confirm Renewal</button>
          </div>
        </form>
      </div>
    </div>`;
  }
  if(state.modal.type === 'profile'){
    const m = state.members.find(x=>x.id===state.modal.id);
    if(!m){
      return `
      <div class="modal-backdrop" data-action="backdrop">
        <div class="modal">
          <h2 class="modal-title display">Member not found</h2>
          <div class="gate-note" style="margin-bottom:16px;">This member may have been removed.</div>
          <div class="modal-actions">
            <button type="button" class="btn-ghost" data-action="close-modal">Close</button>
          </div>
        </div>
      </div>`;
    }
    const status = computeStatus(m);
    const stampLabel = status === 'expired' ? 'Expired' : status === 'expiring' ? 'Expiring Soon' : 'Active';
    const due = Number(m.amountDue || 0);
    const paymentStatus = due > 0 ? `Pending — ₹${due.toLocaleString('en-IN')} due` : 'Paid up';
    const lastPlan = (m.payments && m.payments.length) ? m.payments[m.payments.length - 1].planLabel : 'N/A';
    const streak = computeStreak(m.checkins);
    const totalCheckins = (m.checkins || []).length;
    const lastCheckin = (m.checkins && m.checkins.length) ? [...m.checkins].sort().reverse()[0] : null;
    const checkedIn = hasActiveCheckin(m);
    const bmi = computeBMI(m.weight, m.height);
    return `
    <div class="modal-backdrop" data-action="backdrop">
      <div class="modal">
        <h2 class="modal-title display">${escapeHtml(m.name)}</h2>
        ${state.modal.duplicateScan ? `<div class="banner" style="margin-bottom:14px;"><div><div class="banner-title display" style="color:var(--orange)">⚠ Already Checked In</div><div class="banner-body">This QR was scanned again — ${escapeHtml(checkinExpiresLabel(m))}. No duplicate attendance was recorded.</div></div></div>` : ''}
        ${due > 0 ? `<div class="banner banner-info" style="margin-bottom:14px;"><div><div class="banner-title display" style="color:var(--amber)">₹ Payment Pending</div><div class="banner-body">₹${due.toLocaleString('en-IN')} due from ${escapeHtml(m.name)}.</div></div></div>` : ''}
        <div class="stamp ${status}" style="margin-bottom:16px;">${stampLabel}</div>
        <div class="member-meta" style="margin-bottom:16px;">
          <div class="meta-item">Member ID <span class="mono-val">${escapeHtml(m.memberCode || '—')}</span></div>
          <div class="meta-item">Email <span class="mono-val">${escapeHtml(m.email || '—')}</span></div>
          <div class="meta-item">Phone <span class="mono-val">${escapeHtml(m.phone || '—')}</span></div>
          <div class="meta-item">Plan <span class="mono-val">${escapeHtml(lastPlan)}</span></div>
          <div class="meta-item">Joined <span class="mono-val">${fmtDate(m.startDate)}</span></div>
          <div class="meta-item">Expires <span class="mono-val">${fmtDate(m.expiryDate)}</span></div>
          <div class="meta-item">Fee <span class="mono-val">₹${Number(m.fee).toLocaleString('en-IN')}</span></div>
          <div class="meta-item">Payment <span class="mono-val" style="${due>0?'color:var(--amber);':''}">${paymentStatus}</span></div>
          ${bmi !== null ? `<div class="meta-item">BMI <span class="mono-val">${bmi} (${bmiCategory(bmi)})</span></div>` : ''}
          <div class="meta-item">Streak <span class="mono-val">🔥 ${streak}d</span></div>
          <div class="meta-item">Total check-ins <span class="mono-val">${totalCheckins}</span></div>
          <div class="meta-item">Last check-in <span class="mono-val">${lastCheckin ? fmtDate(lastCheckin) : '—'}</span></div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-ghost" data-action="close-modal">Close</button>
          ${due > 0 ? `<button type="button" class="btn-ghost" data-action="mark-paid" data-id="${m.id}">Mark Paid</button>` : ''}
          <button type="button" class="btn ${checkedIn?'checked-in':''}" data-action="checkin" data-id="${m.id}" ${checkedIn?'disabled':''}>${checkedIn?`✓ ${checkinExpiresLabel(m)}`:'Check In Now (valid 12h)'}</button>
        </div>
      </div>
    </div>`;
  }
  if(state.modal.type === 'scan'){
    return `
    <div class="modal-backdrop" data-action="backdrop">
      <div class="modal">
        <h2 class="modal-title display">Scan to Check In</h2>
        <div class="gate-note" style="margin-bottom:12px;">Point the camera at a member's QR code.</div>
        <div class="error-line" id="scan-error-text">${state.scanError || ''}</div>
        <div class="scan-frame">
          <video id="scan-video" autoplay playsinline muted></video>
          <canvas id="scan-canvas" style="display:none;"></canvas>
        </div>
        <div class="gate-note" style="margin:14px 0 6px;">No camera handy? Verify by typing the Member ID instead.</div>
        <form id="manual-verify-form" style="display:flex; gap:8px;">
          <input type="text" id="manual-member-id" placeholder="e.g. GM-0001" style="flex:1; background:var(--charcoal); border:1px solid var(--hairline); color:var(--chalk); padding:10px 12px; border-radius:3px;">
          <button type="submit" class="btn-ghost" style="width:auto;">Verify</button>
        </form>
        <div class="modal-actions">
          <button type="button" class="btn-ghost" data-action="close-modal">Cancel</button>
        </div>
      </div>
    </div>`;
  }
  if(state.modal.type === 'showqr'){
    const m = state.members.find(x=>x.id===state.modal.id);
    return `
    <div class="modal-backdrop" data-action="backdrop">
      <div class="modal">
        <h2 class="modal-title display">${escapeHtml(m.name)}'s QR</h2>
        <div class="gate-note" style="margin-bottom:16px;">Print or screenshot this — scanning it verifies membership and checks this member in instantly (active for 12 hours).</div>
        <div id="qr-canvas-holder" class="qr-holder"></div>
        <div class="gate-note" style="margin-top:14px; text-align:center;">Member ID: <span class="mono-val mono">${escapeHtml(m.memberCode||'')}</span></div>
        <div class="modal-actions">
          <button type="button" class="btn-ghost" data-action="close-modal">Close</button>
        </div>
      </div>
    </div>`;
  }
  return '';
}

function escapeHtml(str){
  const d = document.createElement('div');
  d.textContent = str ?? '';
  return d.innerHTML;
}
function escapeAttr(str){
  return escapeHtml(str).replace(/"/g,'&quot;');
}

/* ---------------- Event handling ---------------- */

function attachHandlers(){
  const setupForm = document.getElementById('setup-form');
  if(setupForm){
    setupForm.addEventListener('submit', async (e)=>{
      e.preventDefault();
      const p1 = document.getElementById('setup-pass').value;
      const p2 = document.getElementById('setup-pass2').value;
      if(p1 !== p2){
        state.setupError = 'Passwords do not match.';
        render();
        return;
      }
      await savePass(p1);
      state.setupError = '';
      await enterDashboard();
    });
  }

  const loginForm = document.getElementById('login-form');
  if(loginForm){
    loginForm.addEventListener('submit', async (e)=>{
      e.preventDefault();
      const val = document.getElementById('login-pass').value;
      const stored = await loadPass();
      if(val === stored){
        state.loginError = '';
        await enterDashboard();
      } else {
        state.loginError = 'Incorrect password.';
        render();
      }
    });
  }

  document.querySelectorAll('[data-action]').forEach(el=>{
    el.addEventListener('click', async (e)=>{
      const action = el.getAttribute('data-action');
      const id = el.getAttribute('data-id');
      if(action === 'logout'){
        stopScan();
        state.screen = 'login';
        state.loginError = '';
        render();
      } else if(action === 'open-add'){
        state.modal = { type:'add' };
        render();
      } else if(action === 'edit'){
        state.modal = { type:'edit', id };
        render();
      } else if(action === 'renew'){
        state.modal = { type:'renew', id };
        render();
      } else if(action === 'checkin'){
        const m = state.members.find(x=>x.id===id);
        if(m && !hasActiveCheckin(m)){
          const checkins = [...(m.checkins || []), new Date().toISOString()];
          const updated = state.members.map(x => x.id===id ? {...x, checkins} : x);
          await saveMembers(updated);
          playCheckinSound();
          showToast(`${m.name} checked in`);
          const due = Number(m.amountDue || 0);
          if(due > 0){
            notify('Payment pending', `${m.name} (${m.memberCode||m.id}) has ₹${due.toLocaleString('en-IN')} pending.`, 'due-'+m.id);
          }
          render();
        } else if(m){
          const label = checkinExpiresLabel(m);
          showToast(`⚠ ${m.name} already checked in — ${label}`);
          notify('Duplicate check-in', `${m.name} (${m.memberCode||m.id}) is already checked in. ${label}.`, 'dup-checkin-'+m.id);
        }
      } else if(action === 'delete'){
        const m = state.members.find(x=>x.id===id);
        if(confirm(`Remove ${m.name} from the roster? This can't be undone.`)){
          const updated = state.members.filter(x=>x.id!==id);
          await saveMembers(updated);
          showToast('Member removed');
        }
      } else if(action === 'view-profile'){
        state.modal = { type:'profile', id };
        render();
      } else if(action === 'showqr'){
        state.modal = { type:'showqr', id };
        render();
      } else if(action === 'open-scan'){
        state.scanError = '';
        state.modal = { type:'scan' };
        render();
      } else if(action === 'mark-paid'){
        const m = state.members.find(x=>x.id===id);
        if(m){
          const updated = state.members.map(x => x.id===id ? {...x, amountDue:0} : x);
          await saveMembers(updated);
          showToast(`${m.name} marked as paid`);
          render();
        }
      } else if(action === 'export-backup'){
        await exportBackup();
      } else if(action === 'trigger-import'){
        const input = document.getElementById('import-file-input');
        if(input) input.click();
      } else if(action === 'export-csv'){
        exportMonthlyCSV();
      } else if(action === 'toggle-theme'){
        await toggleTheme();
      } else if(action === 'tab'){
        state.activeTab = el.getAttribute('data-tab');
        render();
      } else if(action === 'close-modal' || action === 'backdrop'){
        if(e.target === el){
          stopScan();
          state.modal = null;
          render();
        }
      }
    });
  });

  const manualVerifyForm = document.getElementById('manual-verify-form');
  if(manualVerifyForm){
    manualVerifyForm.addEventListener('submit', (e)=>{
      e.preventDefault();
      const val = document.getElementById('manual-member-id').value.trim();
      if(val) handleScannedId(val);
    });
  }

  const importInput = document.getElementById('import-file-input');
  if(importInput){
    importInput.addEventListener('change', (e)=>{
      const file = e.target.files[0];
      if(file) importBackupFile(file);
      importInput.value = '';
    });
  }

  const searchInput = document.getElementById('search-input');
  if(searchInput){
    searchInput.addEventListener('input', (e)=>{
      state.query = e.target.value;
      render();
      document.getElementById('search-input').focus();
      const v = document.getElementById('search-input');
      v.selectionStart = v.selectionEnd = v.value.length;
    });
  }
  const statusFilter = document.getElementById('status-filter');
  if(statusFilter){
    statusFilter.addEventListener('change', (e)=>{
      state.statusFilter = e.target.value;
      render();
    });
  }

  const planSelect = document.getElementById('f-plan');
  if(planSelect){
    const customField = document.getElementById('custom-days-field');
    const toggle = ()=>{
      const idx = Number(planSelect.value);
      customField.style.display = PLAN_OPTIONS[idx].days === null ? 'block' : 'none';
    };
    planSelect.addEventListener('change', toggle);
    toggle();
  }
  const renewPlanSelect = document.getElementById('r-plan');
  if(renewPlanSelect){
    const customField = document.getElementById('renew-custom-field');
    const toggle = ()=>{
      const idx = Number(renewPlanSelect.value);
      customField.style.display = PLAN_OPTIONS[idx].days === null ? 'block' : 'none';
    };
    renewPlanSelect.addEventListener('change', toggle);
    toggle();
  }

  const memberForm = document.getElementById('member-form');
  if(memberForm){
    memberForm.addEventListener('submit', async (e)=>{
      e.preventDefault();
      const name = document.getElementById('f-name').value.trim();
      const email = document.getElementById('f-email').value.trim();
      const phone = document.getElementById('f-phone').value.trim();
      const fee = Number(document.getElementById('f-fee').value);
      const startDate = document.getElementById('f-start').value;
      const planIdx = Number(document.getElementById('f-plan').value);
      const plan = PLAN_OPTIONS[planIdx];
      const days = plan.days === null ? Number(document.getElementById('f-custom-days').value) : plan.days;
      const expiryDate = addDays(startDate, days);
      const height = Number(document.getElementById('f-height').value) || null;
      const weight = Number(document.getElementById('f-weight').value) || null;
      const amountDue = Number(document.getElementById('f-due').value) || 0;

      if(state.modal.type === 'add'){
        const newMember = {
          id: 'm_' + Date.now() + '_' + Math.random().toString(36).slice(2,7),
          memberCode: nextMemberCode(state.members),
          name, email, phone, fee, startDate, expiryDate, height, weight, amountDue, checkins: [],
          payments: [{ date: todayISO(), amount: fee, planLabel: plan.label }]
        };
        await saveMembers([...state.members, newMember]);
        showToast('Member added');
      } else {
        const updated = state.members.map(x => x.id === state.modal.id ? {...x, name, email, phone, fee, startDate, expiryDate, height, weight, amountDue} : x);
        await saveMembers(updated);
        showToast('Changes saved');
      }
      state.modal = null;
      render();
    });
  }

  const renewForm = document.getElementById('renew-form');
  if(renewForm){
    renewForm.addEventListener('submit', async (e)=>{
      e.preventDefault();
      const id = state.modal.id;
      const m = state.members.find(x=>x.id===id);
      const planIdx = Number(document.getElementById('r-plan').value);
      const plan = PLAN_OPTIONS[planIdx];
      const days = plan.days === null ? Number(document.getElementById('r-custom-days').value) : plan.days;
      const fee = Number(document.getElementById('r-fee').value);
      const base = daysBetween(todayISO(), m.expiryDate) > 0 ? m.expiryDate : todayISO();
      const newExpiry = addDays(base, days);
      const payments = [...(m.payments || []), { date: todayISO(), amount: fee, planLabel: plan.label }];
      const updated = state.members.map(x => x.id === id ? {...x, expiryDate:newExpiry, fee, payments} : x);
      await saveMembers(updated);
      state.modal = null;
      showToast('Membership renewed');
      render();
    });
  }
}

setInterval(()=>{
  document.querySelectorAll('.timer-live').forEach(el=>{
    const expiry = el.getAttribute('data-expiry');
    if(expiry) el.textContent = timeLeftLabel(expiry);
  });
}, 30000);

// Live clock in the topbar — ticks every second, updated in place so it
// never causes a full re-render (keeps scroll position / open inputs intact).
setInterval(()=>{
  const el = document.getElementById('topbarClock');
  if(el) el.textContent = `${fmtDate(todayISO())} · ${fmtTime(new Date())}`;
}, 1000);

/* ---------------- Live sync between Admin + Member apps ----------------
   Both apps read/write the same localStorage keys on this device/browser.
   The native 'storage' event fires in every other open tab/window the
   instant one tab writes to localStorage, so the desk auto-refreshes if a
   member card is updated from another tab (e.g. two admin tabs open). */
window.addEventListener('storage', (e)=>{
  if(e.key === STORAGE_KEY_MEMBERS && state.screen === 'dashboard'){
    loadMembers().then(list => { state.members = list; render(); });
  }
});

init();
