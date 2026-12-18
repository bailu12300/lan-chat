const $ = (id) => document.getElementById(id);

let me = null;
let activeRoom = 'public';
let activePeer = null;
let evtSource = null;
let streamRetry = 0;
let streamTimer = null;
let pollTimer = null;
let groups = [];
let onlineUsers = [];

// WebRTC / 录音
let pc = null, localStream = null, incomingDesc = null, incomingPeer = null;
let disconnectTimer = null;
let mediaRecorder = null, recChunks = [];

const EMOJIS = ['😀','😁','😂','🤣','😊','😍','😘','😎','🤔','😅','😢','😡','👍','👎','❤️','🔥','🎉','✨','💡','✅','❌','☕','🍺','🚀','🐱','🐶','👋','🙏','🆗','❗'];

/* ---------------- 工具 ---------------- */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatSize(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function pmRoom(a, b) { return 'pm:' + [a, b].sort().join('__'); }
function localKey(room) { return 'chat_' + room; }
function loadLocal(room) {
  try { return JSON.parse(localStorage.getItem(localKey(room)) || '[]'); } catch { return []; }
}
function saveLocal(room, m) {
  try {
    const arr = loadLocal(room).slice(-199);
    arr.push(m);
    localStorage.setItem(localKey(room), JSON.stringify(arr));
  } catch {}
}

/* ---------------- 认证 ---------------- */
const tabs = document.querySelectorAll('.tabs button');
let authMode = 'login';

tabs.forEach((b) => b.onclick = () => {
  tabs.forEach((x) => x.classList.remove('active'));
  b.classList.add('active');
  authMode = b.dataset.tab;
  $('passField').classList.toggle('hidden', authMode === 'guest');
  $('guestField').classList.toggle('hidden', authMode !== 'guest');
  $('authBtn').textContent = authMode === 'register' ? '注册并进入' : authMode === 'guest' ? '游客进入' : '登录';
  $('authErr').textContent = '';
});

$('authForm').onsubmit = async (e) => {
  e.preventDefault();
  $('authErr').textContent = '';
  const username = $('username').value.trim();
  const password = $('password').value;
  let url, body;
  if (authMode === 'guest') {
    url = '/api/guest'; body = { name: $('guestName').value.trim() };
  } else if (authMode === 'register') {
    url = '/api/register'; body = { username, password };
  } else {
    url = '/api/login'; body = { username, password };
  }
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) { $('authErr').textContent = j.error || '失败'; return; }
  me = { name: j.name, kind: j.kind };
  enterChat();
};

$('logoutBtn').onclick = async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.reload();
};

/* ---------------- 进入聊天 ---------------- */
async function enterChat() {
  $('authView').classList.add('hidden');
  $('chatView').classList.remove('hidden');
  $('meName').textContent = me.name;
  $('meTag').textContent = me.kind === 'guest' ? '游客' : '已注册';
  connectStream();
  await refreshGroups();
  await refreshUsers();
  pollTimer = setInterval(() => { refreshUsers(); }, 8000);
  startPing();
  diagEnvironment();
  switchRoom('public', '公共大厅', null);
}

/* ---------------- 到服务器 ping（3 秒一轮） ---------------- */
let pingTimer = null;

async function pingOnce() {
  const t0 = Date.now();
  try {
    const r = await fetch('/api/ping', { cache: 'no-store' });
    const j = await r.json();
    setPing(j.ok ? Date.now() - t0 : 0, j.ok);
  } catch {
    setPing(0, false);
  }
}

function setPing(rtt, ok) {
  const dot = $('pingDot'), text = $('pingText');
  dot.className = 'ping-dot ' + (ok ? 'on' : 'off');
  text.textContent = ok ? rtt + ' ms' : '超时';
}

function startPing() {
  pingOnce();
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = setInterval(pingOnce, 3000);
}

async function refreshUsers() {
  const r = await fetch('/api/users');
  const j = await r.json();
  if (!j.ok) return;
  onlineUsers = j.users;
  renderUsers(j.users);
}

async function refreshGroups() {
  const r = await fetch('/api/groups');
  const j = await r.json();
  if (j.ok) groups = j.groups; else groups = [];
  renderGroups();
}

function renderUsers(users) {
  const box = $('userList');
  box.innerHTML = '';
  users.forEach((u) => {
    const d = document.createElement('div');
    d.className = 'user';
    d.innerHTML = `<span class="dot ${u.online ? 'on' : ''}"></span>
      <span class="uname">${esc(u.name)}</span>
      <span class="tag">${u.kind === 'guest' ? '游客' : '用户'}</span>
      <button class="call-mini" title="语音通话">📞</button>`;
    d.onclick = () => switchRoom(pmRoom(me.name, u.name), u.name, u.name);
    d.querySelector('.call-mini').onclick = (e) => { e.stopPropagation(); startCall(u.name); };
    box.appendChild(d);
  });
}

function renderGroups() {
  const box = $('groupList');
  box.innerHTML = '';
  groups.forEach((g) => {
    const d = document.createElement('div');
    d.className = 'group-item' + (activeRoom === 'g:' + g.id ? ' active' : '');
    d.innerHTML = `👥 ${esc(g.name)}<div class="sub">${(g.members || []).length} 人</div>`;
    d.onclick = () => switchRoom('g:' + g.id, g.name, null);
    box.appendChild(d);
  });
}

function currentGroup() { return groups.find(g => 'g:' + g.id === activeRoom); }

function renderInvite() {
  const box = $('inviteList');
  const g = currentGroup();
  box.innerHTML = '';
  if (!g) { box.innerHTML = '<div class="invite-empty">当前不是群聊</div>'; return; }
  const members = g.members || [];
  const candidates = onlineUsers.filter(u => u.name !== me.name && !members.includes(u.name));
  if (!candidates.length) { box.innerHTML = '<div class="invite-empty">暂无可拉的在线用户</div>'; return; }
  candidates.forEach(u => {
    const d = document.createElement('div');
    d.className = 'invite-item';
    const tag = u.kind === 'guest' ? '游客' : '用户';
    d.innerHTML = `<span class="iname">${esc(u.name)}</span><span class="tag">${tag}</span><button class="mini-btn">拉入</button>`;
    d.querySelector('.mini-btn').onclick = async () => {
      const r = await fetch(`/api/groups/${g.id}/members`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: u.name })
      });
      const j = await r.json();
      if (!j.ok) { alert(j.error); return; }
      await refreshGroups();
      d.remove();
      if (!box.children.length) box.innerHTML = '<div class="invite-empty">暂无可拉的在线用户</div>';
    };
    box.appendChild(d);
  });
}

$('inviteBtn').onclick = () => { renderInvite(); $('inviteModal').classList.remove('hidden'); };
$('inviteClose').onclick = () => $('inviteModal').classList.add('hidden');

/* ---------------- 侧栏折叠 ---------------- */
const chatView = $('chatView');
const isMobile = () => window.matchMedia('(max-width: 760px)').matches;

function applySidebar(hidden) {
  chatView.classList.toggle('side-hidden', hidden);
  try { localStorage.setItem('sidebarHidden', hidden ? '1' : '0'); } catch {}
}
$('sidebarToggle').onclick = () => applySidebar(!chatView.classList.contains('side-hidden'));
(function initSidebar() {
  const stored = localStorage.getItem('sidebarHidden');
  const startHidden = stored === null ? isMobile() : stored === '1';
  applySidebar(startHidden);
})();

/* ---------------- 房间切换 ---------------- */
function switchRoom(room, label, peer) {
  activeRoom = room;
  activePeer = peer;
  document.querySelectorAll('.room-item').forEach((x) => x.classList.toggle('active', x.dataset.room === room));
  renderGroups();
  $('chatHead').textContent = label;
  const isGroup = peer === null && activeRoom.startsWith('g:');
  $('callBtn').hidden = !peer;
  $('inviteBtn').hidden = !isGroup;
  $('confBtn').hidden = !isGroup;
  loadRoom(room);
  if (isMobile()) applySidebar(true);
}

document.querySelectorAll('.room-item').forEach((el) => {
  el.onclick = () => switchRoom(el.dataset.room, '公共大厅', null);
});

$('addGroupBtn').onclick = async () => {
  const name = prompt('输入群名（2-20 字）');
  if (!name) return;
  const r = await fetch('/api/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim() }) });
  const j = await r.json();
  if (!j.ok) { alert(j.error); return; }
  await refreshGroups();
  switchRoom('g:' + j.id, j.name, null);
};

// 输入群号加入（邀请制简化版）
$('groupList').ondblclick = async (e) => {
  const gid = prompt('输入要加入的群号：');
  if (!gid) return;
  const r = await fetch(`/api/groups/${gid}/join`, { method: 'POST' });
  const j = await r.json();
  if (!j.ok) { alert(j.error); return; }
  await refreshGroups();
};

/* ---------------- 历史 / 渲染 ---------------- */
async function loadRoom(room) {
  const r = await fetch('/api/history?room=' + encodeURIComponent(room));
  const j = await r.json();
  let msgs = j.ok ? j.messages : [];
  if (!msgs.length) msgs = loadLocal(room);
  renderMessages(msgs);
}

function renderMessages(list) {
  const box = $('messages');
  box.innerHTML = '';
  list.forEach((m) => appendMsg(m, false));
  box.scrollTop = box.scrollHeight;
}

function bodyHTML(m) {
  if (m.msg_type === 'image' && m.meta) {
    return `<img src="${esc(m.meta.url)}" alt="${esc(m.meta.name || '图片')}" loading="lazy"
      onclick="window.open('${esc(m.meta.url)}','_blank')">
      <a class="dl-link" href="${esc(m.meta.url)}" download="${esc(m.meta.name || '图片')}">⬇ 下载</a>`;
  }
  if (m.msg_type === 'file' && m.meta) {
    return `<div class="file-card">
      <span class="ficon">📄</span>
      <div><div class="fname">${esc(m.meta.name)}</div><div class="fsize">${formatSize(m.meta.size)}</div></div>
      <a class="dl-link" href="${esc(m.meta.url)}" target="_blank" download="${esc(m.meta.name)}">下载</a></div>`;
  }
  if (m.msg_type === 'audio' && m.meta) {
    return `<audio class="voice" controls src="${esc(m.meta.url)}"></audio>
      <a class="dl-link" href="${esc(m.meta.url)}" download="${esc(m.meta.name || '语音')}">⬇ 下载</a>`;
  }
  return esc(m.content);
}

function appendMsg(m, save = true) {
  const box = $('messages');
  const mine = m.sender_name === me.name;
  const row = document.createElement('div');
  row.className = 'msg ' + (mine ? 'mine' : 'theirs');
  const tag = m.sender_kind === 'guest' ? ' <span class="tag">游客</span>' : '';
  row.innerHTML = `<div class="meta">${mine ? '我' : esc(m.sender_name)}${tag} · ${esc(m.ts || m.created_at || '')}</div>
    <div class="bubble">${bodyHTML(m)}</div>`;
  box.appendChild(row);
  box.scrollTop = box.scrollHeight;
  if (save) saveLocal(m.room || activeRoom, m);
}

/* ---------------- SSE ---------------- */
function connectStream() {
  if (evtSource) { try { evtSource.close(); } catch {} }
  if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
  evtSource = new EventSource('/api/stream');
  evtSource.onopen = () => { streamRetry = 0; };
  evtSource.onmessage = (ev) => {
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type === 'ready') return;
    if (d.kind === 'message') {
      const m = d.message || d;
      if (m.room === activeRoom) appendMsg(m);
    } else if (d.kind === 'users') {
      refreshUsers(); refreshGroups();
    } else if (d.kind === 'signal') {
      handleSignal(d.from, d.data);
    } else if (d.kind === 'group-signal') {
      handleConfSignal(d.from, d.data);
    }
  };
  evtSource.onerror = () => {
    // 浏览器原生会自动重连；若已关闭(CLOSED)则退避主动重建，兜底 iOS/弱网
    if (evtSource && evtSource.readyState === EventSource.CLOSED) {
      streamRetry = Math.min(streamRetry + 1, 6);
      const wait = Math.min(1000 * 2 ** streamRetry, 15000);
      streamTimer = setTimeout(connectStream, wait);
    }
  };
}

function ensureStream() {
  if (!evtSource || evtSource.readyState === EventSource.CLOSED) {
    connectStream();
  }
}

// 回到前台 / 网络恢复时重建连接并刷新在线列表
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { ensureStream(); refreshUsers(); }
});
window.addEventListener('online', () => { ensureStream(); refreshUsers(); });

/* ---------------- 发送 ---------------- */
function sendPayload(extra) {
  const p = { ...extra };
  if (activeRoom.startsWith('pm:')) { p.room = 'pm'; p.target = activePeer; }
  else { p.room = activeRoom; }
  return p;
}

$('composer').onsubmit = async (e) => {
  e.preventDefault();
  const input = $('input');
  const content = input.value.trim();
  if (!content) return;
  const r = await fetch('/api/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sendPayload({ msg_type: 'text', content }))
  });
  const j = await r.json();
  if (!j.ok) { alert(j.error); return; }
  input.value = '';
};

async function uploadFile(file, kind) {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('kind', kind);
  const r = await fetch('/api/upload', { method: 'POST', body: fd });
  const j = await r.json();
  if (!j.ok) { alert(j.error); return null; }
  return j.meta;
}

async function sendUploaded(meta, type, content = '') {
  const r = await fetch('/api/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sendPayload({ msg_type: type, meta, content }))
  });
  const j = await r.json();
  if (!j.ok) alert(j.error);
}

$('imgBtn').onclick = () => $('imgFile').click();
$('docFile').accept = '.pdf,.txt,.zip,.xls,.xlsx,.doc,.docx';
$('fileBtn').onclick = () => $('docFile').click();

$('imgFile').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const meta = await uploadFile(f, 'image');
  if (meta) await sendUploaded(meta, 'image');
  e.target.value = '';
};

$('docFile').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const meta = await uploadFile(f, 'file');
  if (meta) await sendUploaded(meta, 'file');
  e.target.value = '';
};

/* ---------------- 表情 ---------------- */
$('emojiBtn').onclick = (e) => {
  e.stopPropagation();
  const panel = $('emojiPanel');
  panel.classList.toggle('hidden');
  if (panel.classList.contains('hidden')) return;
  panel.innerHTML = '';
  EMOJIS.forEach((em) => {
    const s = document.createElement('span');
    s.textContent = em;
    s.onclick = () => { $('input').value += em; $('input').focus(); panel.classList.add('hidden'); };
    panel.appendChild(s);
  });
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('#emojiPanel') && !e.target.closest('#emojiBtn')) $('emojiPanel').classList.add('hidden');
});

/* ---------------- 录音 ---------------- */
$('recBtn').onclick = async () => {
  if (mediaRecorder && mediaRecorder.state === 'recording') { mediaRecorder.stop(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    alert('当前浏览器不支持麦克风（HTTP 局域网需浏览器放行或改用 HTTPS）'); return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mediaRecorder = new MediaRecorder(stream);
    recChunks = [];
    mediaRecorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      const type = mediaRecorder.mimeType || 'audio/webm';
      const blob = new Blob(recChunks, { type });
      const ext = type.includes('ogg') ? 'ogg' : type.includes('mpeg') ? 'mp3' : 'webm';
      const meta = await uploadFile(new File([blob], 'voice.' + ext, { type }), 'audio');
      if (meta) await sendUploaded(meta, 'audio', '语音');
      stream.getTracks().forEach((t) => t.stop());
      $('recBtn').classList.remove('recording');
    };
    mediaRecorder.start();
    $('recBtn').classList.add('recording');
  } catch (err) {
    alert('麦克风不可用：' + err.message);
  }
};

/* ---------------- WebRTC 通话 ---------------- */
let callTimer = null;
const diagLines = [];

function diag(msg, bad = false) {
  const el = $('callDiag');
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  diagLines.push(`${t} ${msg}`);
  if (diagLines.length > 30) diagLines.shift();
  if (el) el.innerHTML = diagLines.map((x) => `<div${bad ? ' class="bad"' : ''}>${esc(x)}</div>`).join('');
}

function renderEnv() {
  const el = $('envState');
  if (!el) return;
  const secure = window.isSecureContext;
  const md = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  if (secure && md) {
    el.className = 'env-state ok';
    el.textContent = '✓ 麦克风可用（安全上下文）';
  } else {
    el.className = 'env-state bad';
    el.textContent = '✗ 麦克风被浏览器禁用：需先安装并信任站点根证书 ca.crt';
  }
}

async function diagEnvironment() {
  renderEnv();
  diag('安全上下文 isSecureContext=' + window.isSecureContext);
  diag('mediaDevices=' + !!navigator.mediaDevices + ' getUserMedia=' + !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia));
  if (!window.isSecureContext) diag('⚠ 非安全上下文：浏览器禁用麦克风（需信任站点根证书）', true);
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const p = await navigator.permissions.query({ name: 'microphone' });
      diag('麦克风权限=' + p.state);
    }
  } catch { diag('麦克风权限=未知（浏览器不支持查询）'); }
}

function signal(to, data) {
  diag('发送信令 ' + (data && data.kind) + ' → ' + to);
  fetch('/api/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, data }) });
}

function showCall(peer, status, incoming = false) {
  $('callModal').classList.remove('hidden');
  $('callName').textContent = peer;
  $('callStatus').textContent = status;
  $('acceptBtn').hidden = !incoming;
}
function hideCall() { $('callModal').classList.add('hidden'); }

function clearCallTimer() { if (callTimer) { clearTimeout(callTimer); callTimer = null; } }

function micReady() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    diag('✗ mediaDevices 不可用（非安全上下文或浏览器不支持）', true);
    alert('当前浏览器不支持麦克风：需 HTTPS 访问并信任站点证书'); return false;
  }
  if (!window.isSecureContext) {
    diag('✗ 页面非安全上下文，麦克风被禁用', true);
    alert('页面不是安全上下文，麦克风被禁用；请用 https:// 访问并把根证书导入信任库'); return false;
  }
  diag('麦克风环境检查通过');
  return true;
}

let pendingCandidates = [];

// 补发在远端描述就绪前积压的 ICE 候选（修复首通第一批候选丢失）
function flushPending() {
  if (!pc) return;
  pendingCandidates.forEach((c) => pc.addIceCandidate(c).catch(() => {}));
  pendingCandidates = [];
}

// 等待本地 ICE 候选收集完成（带超时兜底，避免弱网一直等）
function waitGatheringComplete(pc, timeoutMs = 1200) {
  return new Promise((resolve) => {
    if (!pc || pc.iceGatheringState === 'complete') return resolve();
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(); } }, timeoutMs);
    pc.addEventListener('icegatheringstatechange', () => {
      if (!done && pc.iceGatheringState === 'complete') {
        done = true; clearTimeout(timer); resolve();
      }
    });
  });
}

const AUDIO_CONSTRAINTS = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

const ICE_SERVERS = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'turn:192.238.234.85:3478', username: 'chat', credential: 'ChatTurn2026x' },
  { urls: 'turn:192.238.234.85:3478?transport=tcp', username: 'chat', credential: 'ChatTurn2026x' },
];

function reportDiag(stage, state, detail) {
  fetch('/api/diag', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage, state, detail: detail || '' }) }).catch(() => {});
}

// 从 ontrack 回调取远端流：优先 e.streams，兜底用 e.track 重建 MediaStream
function trackStream(e) {
  if (e.streams && e.streams[0]) return e.streams[0];
  return e.track ? new MediaStream([e.track]) : new MediaStream();
}

// 把远端流挂到 audio 元素并在可播放时重试自动播放（规避自动播放策略拦截）
function attachAudio(el, stream) {
  if (!el) return;
  el.srcObject = stream || null;
  el.autoplay = true;
  el.muted = false;
  const tryPlay = () => { if (el.srcObject) el.play().catch(() => {}); };
  el.onloadedmetadata = tryPlay;
  el.oncanplay = tryPlay;
  tryPlay();
}

function connLabel(state) {
  return ({
    'new': '等待连接', connecting: '连接中…', connected: '通话中',
    disconnected: '连接断开', failed: '连接失败', closed: '已挂断',
  })[state] || state;
}

async function setupPeer(peer) {
  diag('创建 RTCPeerConnection → ' + peer);
  pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  reportDiag('iceCfg', String(ICE_SERVERS.length), 'turns=' + ICE_SERVERS.filter(s => String(s.urls).startsWith('turn')).length);
  diag('请求麦克风权限…');
  localStream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
  diag('本地音频轨道=' + localStream.getAudioTracks().length);
  reportDiag('gum', localStream.getAudioTracks().length ? 'ok' : 'none', 'tracks=' + localStream.getAudioTracks().length);
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  let candCount = 0;
  pc.onicegatheringstatechange = () => reportDiag('gather', pc.iceGatheringState, 'cands=' + candCount);
  pc.onicecandidateerror = (e) => {
    reportDiag('candErr', String(e.errorCode || ''), `${e.address || ''}:${e.port || ''} ${e.url || ''}`);
  };
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      candCount++;
      const type = (e.candidate.candidate.match(/typ (\w+)/) || [])[1] || '?';
      reportDiag('cand', type, 'n=' + candCount);
      signal(peer, { kind: 'candidate', candidate: e.candidate });
    }
  };
  pc.ontrack = (e) => {
    diag('收到远端音频轨道');
    const st = trackStream(e);
    reportDiag('ontrack', 'remote', 'audioTracks=' + st.getAudioTracks().length);
    attachAudio($('remoteAudio'), st);
    const au = $('remoteAudio');
    if (au && au.srcObject && au.srcObject.getAudioTracks().length) {
      showCall(peer, '已收到对方音频 · 通话中');
    }
  };
  pc.onconnectionstatechange = () => {
    if (!pc) return;
    const st = pc.connectionState;
    diag('连接状态=' + st);
    reportDiag('conn', st);
    if (st === 'connected') {
      clearCallTimer();
      if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
      showCall(peer, '通话中…');
    } else if (st === 'closed' || st === 'failed') {
      diag('连接结束，清理本地通话');
      closePc(); hideCall();
    } else if (st === 'disconnected') {
      disconnectTimer = setTimeout(() => {
        if (pc && pc.connectionState === 'disconnected') { diag('连接超时未恢复，清理'); closePc(); hideCall(); }
      }, 3000);
    }
  };
  pc.oniceconnectionstatechange = () => {
    diag('ICE 状态=' + (pc && pc.iceConnectionState));
    reportDiag('ice', pc && pc.iceConnectionState);
    if (pc && pc.iceConnectionState === 'failed') showCall(peer, 'ICE 连接失败（NAT 穿透受限）');
  };
  flushPending();
}

async function startCall(peer) {
  if (pc) { alert('已有通话进行中'); return; }
  if (!micReady()) return;
  showCall(peer, '呼叫中，等待接听…');
  clearCallTimer();
  callTimer = setTimeout(() => {
    if (pc && pc.connectionState !== 'connected') { showCall(peer, '无人接听，已取消'); hangup(); }
  }, 30000);
  try {
    await setupPeer(peer);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitGatheringComplete(pc);
    signal(peer, { kind: 'offer', sdp: pc.localDescription });
  } catch (err) {
    diag('✗ 采集/协商失败：' + err.name + ' · ' + err.message, true);
    alert('麦克风不可用：' + err.name + ' · ' + err.message); closePc(); hideCall();
  }
}

$('callBtn').onclick = () => { if (activePeer) startCall(activePeer); };

$('acceptBtn').onclick = async () => {
  if (incomingConf) { await acceptConf(); return; }
  if (!incomingPeer) return;
  if (!micReady()) return;
  try {
    await setupPeer(incomingPeer);
    await pc.setRemoteDescription(incomingDesc);
    const ans = await pc.createAnswer();
    await pc.setLocalDescription(ans);
    await waitGatheringComplete(pc);
    signal(incomingPeer, { kind: 'answer', sdp: pc.localDescription });
    clearCallTimer();
    showCall(incomingPeer, '通话中…');
  } catch (err) {
    diag('✗ 接听失败：' + err.name + ' · ' + err.message, true);
    alert('接听失败：' + err.name + ' · ' + err.message); hangup();
  }
};

$('hangupBtn').onclick = () => { hangup(); closeConf(); };

function hangup() {
  const peer = incomingPeer || activePeer;
  if (peer) signal(peer, { kind: 'hangup' });
  closePc(); hideCall();
}

function closePc() {
  clearCallTimer();
  if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
  if (localStream) localStream.getTracks().forEach((t) => t.stop());
  if (pc) {
    try {
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.close();
    } catch {}
  }
  pc = null; localStream = null; incomingDesc = null; incomingPeer = null;
  pendingCandidates = [];
  const au = $('remoteAudio'); if (au) { au.srcObject = null; }
}

async function handleSignal(from, data) {
  if (!data) return;
  diag('收到信令 ' + data.kind + ' ← ' + from);
  switch (data.kind) {
    case 'offer':
      if (pc) closePc();
      incomingPeer = from; incomingDesc = data.sdp;
      showCall(from, '来电…', true);
      break;
    case 'answer':
      clearCallTimer();
      try { await pc.setRemoteDescription(data.sdp); } catch {}
      flushPending();
      showCall(activePeer || from, '通话中…');
      break;
    case 'candidate':
      if (pc && pc.remoteDescription) {
        pc.addIceCandidate(data.candidate).catch(() => {});
      } else {
        pendingCandidates.push(data.candidate);
      }
      break;
    case 'hangup':
      closePc(); hideCall();
      break;
  }
}

/* ---------------- 群多人语音会议（mesh 直连） ---------------- */
const CONF_ICE = ICE_SERVERS;
let confPeers = new Map();    // name -> { pc, audio }
let confLocal = null;
let confGroup = null;
let confPending = new Map();  // name -> [candidate]
let incomingConf = null;
let pendingConfOffer = null;

function confSignal(data) {
  if (!confGroup) return;
  fetch('/api/group-signal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room: confGroup, data })
  });
}

function confSetupPeer(peer, isCaller, offerSdp) {
  const pc = new RTCPeerConnection({ iceServers: CONF_ICE });
  confPeers.set(peer, { pc, audio: null });
  if (confLocal) confLocal.getTracks().forEach((t) => pc.addTrack(t, confLocal));
  pc.onicecandidate = (e) => { if (e.candidate) confSignal({ kind: 'group-candidate', peer, candidate: e.candidate }); };
  pc.ontrack = (e) => {
    const entry = confPeers.get(peer);
    if (!entry) return;
    if (!entry.audio) {
      const au = document.createElement('audio');
      au.autoplay = true;
      $('confAudios').appendChild(au);
      entry.audio = au;
    }
    attachAudio(entry.audio, trackStream(e));
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') confDropPeer(peer);
  };
  (confPending.get(peer) || []).forEach((c) => pc.addIceCandidate(c).catch(() => {}));
  confPending.delete(peer);
  (async () => {
    if (isCaller) {
      const o = await pc.createOffer();
      await pc.setLocalDescription(o);
      await waitGatheringComplete(pc);
      confSignal({ kind: 'group-call', peer, sdp: pc.localDescription });
    } else if (offerSdp) {
      await pc.setRemoteDescription(offerSdp);
      const a = await pc.createAnswer();
      await pc.setLocalDescription(a);
      await waitGatheringComplete(pc);
      confSignal({ kind: 'group-answer', peer, sdp: pc.localDescription });
    }
  })();
}

async function startConf() {
  if (confPeers.size) { alert('已在群通话中'); return; }
  if (!micReady()) return;
  const g = currentGroup();
  if (!g) { alert('当前不是群聊'); return; }
  confGroup = 'g:' + g.id;
  try {
    confLocal = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
  } catch (err) { alert('麦克风不可用：' + err.message); return; }
  showCall(g.name, '群通话呼叫中…', false);
  const members = (g.members || []).filter((n) => n !== me.name);
  members.forEach((m) => confSetupPeer(m, true));
}

async function acceptConf() {
  if (!incomingConf) return;
  if (!micReady()) return;
  const g = currentGroup();
  confGroup = g ? 'g:' + g.id : null;
  try {
    confLocal = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
  } catch (err) { alert('麦克风不可用：' + err.message); return; }
  confSetupPeer(incomingConf, false, pendingConfOffer);
  incomingConf = null; pendingConfOffer = null;
  showCall(confGroup || '群通话', '群通话中…', false);
}

function confDropPeer(peer) {
  const entry = confPeers.get(peer);
  if (entry) {
    try { entry.pc.close(); } catch {}
    if (entry.audio) entry.audio.remove();
    confPeers.delete(peer);
  }
  if (!confPeers.size) closeConf();
}

function closeConf(notify = true) {
  if (notify && confGroup) {
    confPeers.forEach((_entry, name) => confSignal({ kind: 'group-hangup', peer: name }));
  }
  confPeers.forEach((entry) => { try { entry.pc.close(); } catch {} if (entry.audio) entry.audio.remove(); });
  confPeers.clear();
  if (confLocal) { confLocal.getTracks().forEach((t) => t.stop()); confLocal = null; }
  confPending.clear();
  confGroup = null; incomingConf = null; pendingConfOffer = null;
  hideCall();
}

async function handleConfSignal(from, data) {
  if (!data) return;
  diag('群信令 ' + data.kind + ' ← ' + from);
  switch (data.kind) {
    case 'group-call':
      incomingConf = from; pendingConfOffer = data.sdp;
      showCall(from, '邀请你加入群通话', true);
      break;
    case 'group-answer': {
      const entry = confPeers.get(from);
      if (entry) {
        try { await entry.pc.setRemoteDescription(data.sdp); } catch {}
        (confPending.get(from) || []).forEach((c) => entry.pc.addIceCandidate(c).catch(() => {}));
        confPending.delete(from);
      }
      showCall(confGroup || '群通话', '群通话中…', false);
      break;
    }
    case 'group-candidate': {
      const entry = confPeers.get(from);
      if (entry && entry.pc.remoteDescription) entry.pc.addIceCandidate(data.candidate).catch(() => {});
      else { if (!confPending.has(from)) confPending.set(from, []); confPending.get(from).push(data.candidate); }
      break;
    }
    case 'group-hangup':
      confDropPeer(from);
      break;
  }
}

$('confBtn').onclick = startConf;

/* ---------------- 外网探测 ---------------- */
$('netBtn').onclick = async () => {
  $('netModal').classList.remove('hidden');
  $('netBody').textContent = '检测中…';
  const r = await fetch('/api/netcheck');
  const j = await r.json();
  if (!j.ok) { $('netBody').textContent = '探测失败'; return; }
  let html = '';
  j.results.forEach((x) => {
    const cls = x.ok ? 'ok' : 'bad';
    const detail = x.ok ? `${x.code} · ${x.latencyMs}ms` : (x.error || '不可达');
    html += `<div class="net-row"><span>${esc(x.name)}</span><span class="${cls}">${x.ok ? '✓ 可达' : '✕ 不可达'} · ${esc(detail)}</span></div>`;
  });
  html += `<div class="net-ip">出口 IP：${esc(j.exitIp || '未获取到')}</div>`;
  $('netBody').innerHTML = html;
};
$('netClose').onclick = () => $('netModal').classList.add('hidden');

/* ---------------- 启动：恢复会话 ---------------- */
renderEnv();
(async () => {
  const r = await fetch('/api/me');
  const j = await r.json();
  if (j.ok && j.ident) { me = { name: j.ident.name, kind: j.ident.kind }; enterChat(); }
})();
