import os
import re
import json
import time
import uuid
import secrets
import sqlite3
import threading
import queue
import datetime
import urllib.request
from flask import Flask, request, jsonify, session, send_from_directory, Response, abort
from werkzeug.security import generate_password_hash, check_password_hash
from werkzeug.utils import secure_filename

app = Flask(__name__, static_folder='static', static_url_path='/static')
app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY', 'chat-room-2b7e91c4a6f038d517')

DB = os.environ.get('DB_PATH', '/app/data/chat.db')
UPLOAD_DIR = os.environ.get('UPLOAD_DIR', '/app/data/uploads')
PORT = int(os.environ.get('PORT', '8081'))
TLS_CERT = os.environ.get('TLS_CERT', '')
TLS_KEY = os.environ.get('TLS_KEY', '')
SSL_CONTEXT = (TLS_CERT, TLS_KEY) if TLS_CERT and TLS_KEY else None
app.config['MAX_CONTENT_LENGTH'] = 1 * 1024 * 1024 * 1024  # 单文件上限 1G

@app.after_request
def no_cache_static(resp):
    if request.path.startswith('/static/') or request.path == '/':
        resp.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
    return resp

db_lock = threading.Lock()
clients = {}         # name -> [queue.Queue]  每个 SSE 连接一个队列
online = {}          # name -> {kind, ts, gone}  gone: 连接断开时间戳(宽限中)，None=有连接

# 留存与配额策略
ONLINE_LIMIT = 10                          # 同时在线会话上限，超出踢最早
ONLINE_GRACE = 45                         # 断开后仍显示在线的宽限秒数（抗 iOS 挂起/重连抖动）
RETENTION_TEXT_DAYS = 10                   # 文字消息留存天数
RETENTION_MEDIA_DAYS = 3                   # 多媒体（图片/语音/文件）留存天数
QUOTA_BYTES = 10 * 1024 * 1024 * 1024      # 上传目录总配额 10G

USER_RE = re.compile(r'^[A-Za-z0-9_\u4e00-\u9fa5]{3,20}$')

ALLOWED_IMG = {'image/jpeg', 'image/png', 'image/gif', 'image/webp'}
ALLOWED_AUDIO = {'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/mp4'}
ALLOWED_FILE = {'application/pdf', 'text/plain', 'application/zip',
                'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}


def db():
    conn = sqlite3.connect(DB, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    c = db()
    c.executescript(
        """
        CREATE TABLE IF NOT EXISTS users(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          pass_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room TEXT NOT NULL,
          msg_type TEXT NOT NULL DEFAULT 'text',
          sender_kind TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          target TEXT,
          content TEXT NOT NULL,
          meta TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS groups(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          creator TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS group_members(
          group_id INTEGER NOT NULL,
          username TEXT NOT NULL,
          PRIMARY KEY (group_id, username)
        );
        """
    )
    # 旧库迁移：补新列
    cols = [r['name'] for r in c.execute('PRAGMA table_info(messages)')]
    if 'msg_type' not in cols:
        c.execute('ALTER TABLE messages ADD COLUMN msg_type TEXT NOT NULL DEFAULT "text"')
    if 'meta' not in cols:
        c.execute('ALTER TABLE messages ADD COLUMN meta TEXT')
    c.commit()
    c.close()


def _parse_ts(s):
    try:
        return datetime.datetime.strptime(s, '%Y-%m-%d %H:%M:%S')
    except Exception:
        return datetime.datetime.now()


def _remove_media_file(meta):
    try:
        m = json.loads(meta) if isinstance(meta, str) else meta
        fname = os.path.basename((m or {}).get('url', ''))
        if fname:
            fpath = os.path.join(UPLOAD_DIR, fname)
            if os.path.exists(fpath):
                os.remove(fpath)
    except Exception:
        pass


def _delete_message(c, row):
    if row['meta']:
        _remove_media_file(row['meta'])
    c.execute('DELETE FROM messages WHERE id=?', (row['id'],))


def _uploads_size():
    total = 0
    if not os.path.isdir(UPLOAD_DIR):
        return 0
    for f in os.listdir(UPLOAD_DIR):
        p = os.path.join(UPLOAD_DIR, f)
        if os.path.isfile(p):
            total += os.path.getsize(p)
    return total


def cleanup_once():
    now = datetime.datetime.now()
    c = db()
    rows = c.execute('SELECT id, meta, created_at FROM messages').fetchall()
    for r in rows:
        age = (now - _parse_ts(r['created_at'])).days
        is_media = bool(r['meta'])
        if (is_media and age > RETENTION_MEDIA_DAYS) or (not is_media and age > RETENTION_TEXT_DAYS):
            _delete_message(c, r)
    c.commit()
    c.close()

    # 配额：超 10G 从最早多媒体开始删；删完仍超则清空上传目录
    if _uploads_size() <= QUOTA_BYTES:
        return
    c = db()
    rows = c.execute(
        "SELECT id, meta, created_at FROM messages "
        "WHERE meta IS NOT NULL AND meta != '' ORDER BY created_at ASC"
    ).fetchall()
    for r in rows:
        if _uploads_size() <= QUOTA_BYTES:
            break
        _delete_message(c, r)
    c.commit()
    c.close()
    if _uploads_size() > QUOTA_BYTES:
        for f in os.listdir(UPLOAD_DIR):
            p = os.path.join(UPLOAD_DIR, f)
            if os.path.isfile(p):
                os.remove(p)


def cleanup_loop():
    while True:
        try:
            cleanup_once()
        except Exception as e:
            print('cleanup error:', e)
        time.sleep(3600)


def has_conn(name):
    return bool(clients.get(name))


def is_online(name):
    if has_conn(name):
        return True
    meta = online.get(name)
    # 宽限窗口内：连接刚断开、尚未重连，仍视为在线
    if meta and meta.get('gone') and time.time() - meta['gone'] < ONLINE_GRACE:
        return True
    return False


def sweep_offline():
    # 移除宽限已超时且无连接的记录
    now = time.time()
    for n in list(online.keys()):
        if not has_conn(n):
            g = online[n].get('gone')
            if g is None or now - g >= ONLINE_GRACE:
                online.pop(n, None)


def register_online(name, kind):
    online[name] = {'kind': kind, 'ts': time.time(), 'gone': None}
    if len(online) > ONLINE_LIMIT:
        oldest = sorted(online.items(), key=lambda kv: kv[1]['ts'])[0][0]
        clients.pop(oldest, None)
        online.pop(oldest, None)


def now():
    return time.strftime('%Y-%m-%d %H:%M:%S')


def pm_room(a, b):
    return 'pm:' + '__'.join(sorted([a, b]))


def current_identity():
    if session.get('kind') == 'user':
        return {'kind': 'user', 'name': session['username']}
    if session.get('kind') == 'guest':
        return {'kind': 'guest', 'name': session['guest_name']}
    return None


def is_group_member(group_id, username):
    c = db()
    row = c.execute('SELECT 1 FROM group_members WHERE group_id=? AND username=?',
                    (group_id, username)).fetchone()
    c.close()
    return row is not None


def can_access_room(room, name):
    if room == 'public':
        return True
    if room.startswith('pm:'):
        return name in room[3:].split('__')
    if room.startswith('g:'):
        return is_group_member(int(room[2:]), name)
    return False


def push_to(name, payload):
    for q in clients.get(name, []):
        try:
            q.put_nowait(payload)
        except queue.Full:
            pass


def broadcast_users():
    payload = {'kind': 'users'}
    for qs in clients.values():
        for q in qs:
            try: q.put_nowait(payload)
            except queue.Full: pass


def broadcast(msg):
    room = msg['room']
    if room == 'public':
        for qs in clients.values():
            for q in qs:
                try: q.put_nowait(msg)
                except queue.Full: pass
    elif room.startswith('pm:'):
        for m in room[3:].split('__'):
            push_to(m, msg)
    elif room.startswith('g:'):
        gid = int(room[2:])
        c = db()
        members = [r['username'] for r in c.execute('SELECT username FROM group_members WHERE group_id=?', (gid,))]
        c.close()
        for m in members:
            push_to(m, msg)


# ---------------- 认证 ----------------
@app.route('/health')
def health():
    return jsonify({'ok': True})


@app.route('/api/register', methods=['POST'])
def register():
    d = request.get_json(silent=True) or {}
    u = str(d.get('username', '')).strip()
    p = str(d.get('password', ''))
    if not USER_RE.match(u):
        return jsonify(ok=False, error='用户名需 3-20 位字母/数字/中文/下划线'), 400
    if len(p) < 6:
        return jsonify(ok=False, error='密码至少 6 位'), 400
    with db_lock:
        c = db()
        if c.execute('SELECT id FROM users WHERE username=?', (u,)).fetchone():
            c.close(); return jsonify(ok=False, error='用户名已被占用'), 409
        c.execute('INSERT INTO users(username, pass_hash, created_at) VALUES(?,?,?)',
                  (u, generate_password_hash(p), now()))
        c.commit(); c.close()
    session.clear(); session['kind'] = 'user'; session['username'] = u
    return jsonify(ok=True, name=u, kind='user')


@app.route('/api/login', methods=['POST'])
def login():
    d = request.get_json(silent=True) or {}
    u = str(d.get('username', '')).strip(); p = str(d.get('password', ''))
    c = db()
    row = c.execute('SELECT * FROM users WHERE username=?', (u,)).fetchone()
    c.close()
    if not row or not check_password_hash(row['pass_hash'], p):
        return jsonify(ok=False, error='用户名或密码错误'), 401
    session.clear(); session['kind'] = 'user'; session['username'] = u
    return jsonify(ok=True, name=u, kind='user')


@app.route('/api/guest', methods=['POST'])
def guest():
    d = request.get_json(silent=True) or {}
    name = str(d.get('name', '')).strip()
    if not USER_RE.match(name):
        return jsonify(ok=False, error='昵称需 3-20 位字母/数字/中文/下划线'), 400
    session.clear(); session['kind'] = 'guest'; session['guest_name'] = name
    return jsonify(ok=True, name=name, kind='guest')


@app.route('/api/logout', methods=['POST'])
def logout():
    session.clear(); return jsonify(ok=True)


@app.route('/api/me')
def me():
    return jsonify(ok=True, ident=current_identity())


@app.route('/api/users')
def users():
    ident = current_identity()
    c = db()
    registered = [r['username'] for r in c.execute('SELECT username FROM users ORDER BY username')]
    c.close()
    sweep_offline()
    online_names = [n for n in online if is_online(n)]
    names = sorted(set(registered + online_names))
    out = []
    for n in names:
        if ident and n == ident['name']:
            continue
        out.append({'name': n, 'online': is_online(n),
                    'kind': 'user' if n in registered else 'guest'})
    return jsonify(ok=True, users=out)


# ---------------- 群聊 ----------------
@app.route('/api/groups', methods=['GET'])
def list_groups():
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    c = db()
    rows = c.execute('''
        SELECT g.id, g.name, g.creator, g.created_at,
               (SELECT GROUP_CONCAT(username) FROM group_members WHERE group_id=g.id) AS members
        FROM groups g
        JOIN group_members gm ON gm.group_id=g.id
        WHERE gm.username=?
        ORDER BY g.id
    ''', (ident['name'],)).fetchall()
    c.close()
    out = [{'id': r['id'], 'name': r['name'], 'creator': r['creator'],
            'members': (r['members'] or '').split(',')} for r in rows]
    return jsonify(ok=True, groups=out)


@app.route('/api/groups', methods=['POST'])
def create_group():
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    d = request.get_json(silent=True) or {}
    name = str(d.get('name', '')).strip()
    if not (2 <= len(name) <= 20):
        return jsonify(ok=False, error='群名需 2-20 字'), 400
    with db_lock:
        c = db()
        cur = c.execute('INSERT INTO groups(name, creator, created_at) VALUES(?,?,?)',
                        (name, ident['name'], now()))
        gid = cur.lastrowid
        c.execute('INSERT OR IGNORE INTO group_members(group_id, username) VALUES(?,?)',
                  (gid, ident['name']))
        c.commit(); c.close()
    return jsonify(ok=True, id=gid, name=name)


@app.route('/api/groups/<int:gid>/join', methods=['POST'])
def join_group(gid):
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    c = db()
    if not c.execute('SELECT 1 FROM groups WHERE id=?', (gid,)).fetchone():
        c.close(); return jsonify(ok=False, error='群不存在'), 404
    c.execute('INSERT OR IGNORE INTO group_members(group_id, username) VALUES(?,?)',
              (gid, ident['name']))
    c.commit(); c.close()
    return jsonify(ok=True)


@app.route('/api/groups/<int:gid>/members', methods=['POST'])
def add_member(gid):
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    if not is_group_member(gid, ident['name']):
        return jsonify(ok=False, error='只有群成员可以拉人'), 403
    d = request.get_json(silent=True) or {}
    target = str(d.get('name', '')).strip()
    if not USER_RE.match(target):
        return jsonify(ok=False, error='用户名无效'), 400
    if target == ident['name']:
        return jsonify(ok=False, error='不能拉自己'), 400
    c = db()
    exists_group = c.execute('SELECT 1 FROM groups WHERE id=?', (gid,)).fetchone()
    registered = [r['username'] for r in c.execute('SELECT username FROM users')]
    c.close()
    if not exists_group:
        return jsonify(ok=False, error='群不存在'), 404
    if target not in registered and target not in online:
        return jsonify(ok=False, error='用户不存在或不在线'), 404
    if is_group_member(gid, target):
        return jsonify(ok=True, added=False, message='对方已在群内', name=target)
    with db_lock:
        c = db()
        c.execute('INSERT OR IGNORE INTO group_members(group_id, username) VALUES(?,?)',
                  (gid, target))
        c.commit(); c.close()
    push_to(target, {'kind': 'users'})
    return jsonify(ok=True, added=True, name=target)


# ---------------- 消息 / 历史 ----------------
@app.route('/api/history')
def history():
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    room = request.args.get('room', 'public')
    if not can_access_room(room, ident['name']):
        return jsonify(ok=False, error='无权查看该会话'), 403
    c = db()
    rows = c.execute('SELECT * FROM messages WHERE room=? ORDER BY id DESC LIMIT 200', (room,)).fetchall()
    c.close()
    rows = list(reversed(rows))
    out = []
    for r in rows:
        m = dict(r)
        try: m['meta'] = json.loads(r['meta']) if r['meta'] else None
        except Exception: m['meta'] = None
        out.append(m)
    return jsonify(ok=True, messages=out)


@app.route('/api/messages', methods=['POST'])
def send():
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    d = request.get_json(silent=True) or {}
    content = str(d.get('content', '')).strip()
    msg_type = str(d.get('msg_type', 'text'))
    if msg_type not in ('text', 'image', 'file', 'audio'):
        msg_type = 'text'
    meta = d.get('meta') or None
    room = str(d.get('room', 'public'))
    target = str(d.get('target', '') or '')

    if room == 'pm':
        if not target:
            return jsonify(ok=False, error='缺少私聊对象'), 400
        room = pm_room(ident['name'], target)
    elif room.startswith('g:'):
        if not is_group_member(int(room[2:]), ident['name']):
            return jsonify(ok=False, error='不在该群中'), 403

    if msg_type == 'text' and not content:
        return jsonify(ok=False, error='内容为空'), 400
    if len(content) > 500:
        return jsonify(ok=False, error='消息过长（≤500 字）'), 400

    msg = {
        'kind': 'message',
        'room': room,
        'msg_type': msg_type,
        'sender_kind': ident['kind'],
        'sender_name': ident['name'],
        'target': target or None,
        'content': content,
        'meta': meta,
        'ts': now(),
    }
    with db_lock:
        c = db()
        cur = c.execute(
            'INSERT INTO messages(room, msg_type, sender_kind, sender_name, target, content, meta, created_at) VALUES(?,?,?,?,?,?,?,?)',
            (room, msg_type, ident['kind'], ident['name'], target or None,
             content, json.dumps(meta, ensure_ascii=False) if meta else None, msg['ts']))
        msg['id'] = cur.lastrowid
        c.commit(); c.close()
    broadcast(msg)
    return jsonify(ok=True, message=msg)


# ---------------- 上传 ----------------
@app.route('/api/upload', methods=['POST'])
def upload():
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    kind = str(request.form.get('kind', 'file'))
    f = request.files.get('file')
    if not f or not f.filename:
        return jsonify(ok=False, error='未收到文件'), 400
    mime = f.mimetype or ''
    if kind == 'image' and mime not in ALLOWED_IMG:
        return jsonify(ok=False, error='仅支持 jpg/png/gif/webp 图片'), 400
    if kind == 'audio' and mime not in ALLOWED_AUDIO:
        return jsonify(ok=False, error='仅支持 webm/ogg/mp3/wav 音频'), 400
    if kind == 'file' and mime not in ALLOWED_FILE:
        return jsonify(ok=False, error='文件类型不允许'), 400

    ext = os.path.splitext(secure_filename(f.filename))[1].lower()
    fname = secrets.token_hex(10) + ext
    f.save(os.path.join(UPLOAD_DIR, fname))
    size = os.path.getsize(os.path.join(UPLOAD_DIR, fname))
    return jsonify(ok=True, meta={
        'url': '/uploads/' + fname,
        'name': secure_filename(f.filename),
        'size': size,
        'mime': mime,
    })


@app.route('/uploads/<fname>')
def uploaded(fname):
    return send_from_directory(UPLOAD_DIR, fname)


# ---------------- WebRTC 信令 ----------------
@app.route('/api/diag', methods=['POST'])
def diag_report():
    ident = current_identity()
    d = request.get_json(silent=True) or {}
    stage = str(d.get('stage', ''))[:40]
    state = str(d.get('state', ''))[:40]
    detail = str(d.get('detail', ''))[:200]
    who = ident['name'] if ident else 'anon'
    print(f"[rtc] {who} {stage} state={state} {detail}", flush=True)
    return jsonify(ok=True)


@app.route('/api/signal', methods=['POST'])
def signal():
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    d = request.get_json(silent=True) or {}
    to = str(d.get('to', '')).strip()
    data = d.get('data')
    if not to or data is None:
        return jsonify(ok=False, error='缺少信令目标'), 400
    kind = (data or {}).get('kind', '?')
    online = bool(clients.get(to))
    print(f"[signal] {ident['name']} -> {to} : {kind} receiver_online={online}", flush=True)
    push_to(to, {'kind': 'signal', 'from': ident['name'], 'data': data})
    return jsonify(ok=True)


@app.route('/api/group-signal', methods=['POST'])
def group_signal():
    ident = current_identity()
    if not ident:
        return jsonify(ok=False, error='未登录'), 401
    d = request.get_json(silent=True) or {}
    room = str(d.get('room', '')).strip()
    data = d.get('data')
    if not room.startswith('g:') or data is None:
        return jsonify(ok=False, error='缺少群信令'), 400
    try:
        gid = int(room[2:])
    except ValueError:
        return jsonify(ok=False, error='群号无效'), 400
    if not is_group_member(gid, ident['name']):
        return jsonify(ok=False, error='不在该群中'), 403
    c = db()
    members = [r['username'] for r in c.execute(
        'SELECT username FROM group_members WHERE group_id=?', (gid,))]
    c.close()
    kind = (data or {}).get('kind', '?')
    print(f"[group-signal] {ident['name']} -> {room} : {kind} members={len(members)}", flush=True)
    for m in members:
        if m != ident['name']:
            push_to(m, {'kind': 'group-signal', 'from': ident['name'], 'data': data})
    return jsonify(ok=True)


# ---------------- 连通 ping ----------------
@app.route('/api/ping')
def ping():
    return jsonify(ok=True, ts=int(time.time() * 1000))


# ---------------- 外网探测 ----------------
@app.route('/api/netcheck')
def netcheck():
    targets = [
        {'id': 'baidu', 'name': '百度', 'url': 'https://www.baidu.com'},
        {'id': 'bing', 'name': 'Bing', 'url': 'https://www.bing.com'},
        {'id': 'google', 'name': 'Google', 'url': 'https://www.google.com'},
        {'id': 'cf', 'name': 'Cloudflare 1.1.1.1', 'url': 'https://1.1.1.1'},
    ]
    results = []
    for t in targets:
        t0 = time.time()
        try:
            req = urllib.request.Request(t['url'], headers={'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(req, timeout=6) as resp:
                results.append({'id': t['id'], 'name': t['name'], 'ok': True,
                                'code': resp.status, 'latencyMs': round((time.time() - t0) * 1000)})
        except Exception as e:
            results.append({'id': t['id'], 'name': t['name'], 'ok': False,
                            'code': None, 'latencyMs': None, 'error': type(e).__name__})
    # 出口 IP（best-effort）
    exit_ip = None
    try:
        with urllib.request.urlopen('https://ifconfig.me', timeout=6) as r:
            exit_ip = r.read().decode().strip()
    except Exception:
        exit_ip = None
    return jsonify(ok=True, exitIp=exit_ip, results=results)


# ---------------- SSE ----------------
@app.route('/api/stream')
def stream():
    ident = current_identity()
    if not ident:
        return Response('unauthorized', status=401)
    q = queue.Queue()
    clients.setdefault(ident['name'], []).append(q)
    register_online(ident['name'], ident['kind'])
    broadcast_users()

    def gen():
        try:
            yield 'data: {"type":"ready"}\n\n'
            while True:
                try:
                    payload = q.get(timeout=15)
                    yield 'data: ' + json.dumps(payload, ensure_ascii=False) + '\n\n'
                except queue.Empty:
                    yield ': ping\n\n'
        finally:
            lst = clients.get(ident['name'])
            if lst and q in lst:
                lst.remove(q)
            if not has_conn(ident['name']):
                # 无剩余连接：进入离线宽限，不立即删除，避免重连间隙误判离线
                if ident['name'] in online:
                    online[ident['name']]['gone'] = time.time()
            broadcast_users()

    return Response(gen(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@app.route('/')
def index():
    return send_from_directory('static', 'index.html')


@app.route('/ca.crt')
def ca_cert():
    return send_from_directory('/app/ssl', 'ca.crt',
                               mimetype='application/x-x509-ca-cert')


def print_banner():
    bar = '█' * 56
    print(flush=True)
    print(bar, flush=True)
    print('  ██╗      █████╗ ███╗   ██╗      ██████╗██╗  ██╗ █████╗ ██████╗', flush=True)
    print('  ██║     ██╔══██╗████╗  ██║     ██╔════╝██║  ██║██╔══██╗██╔══██╗', flush=True)
    print('  ██║     ███████║██╔██╗ ██║     ██║     ███████║███████║██║  ██║', flush=True)
    print('  ██║     ██╔══██║██║╚██╗██║     ██║     ██╔══██║██╔══██║██║  ██║', flush=True)
    print('  ███████╗██║  ██║██║ ╚████║     ╚██████╗██║  ██║██║  ██║██████╔╝', flush=True)
    print('  自研即时通讯套件 · 自研 WebRTC 信令 / 打洞 / 中继 · 私聊群聊 · 语音通话', flush=True)
    print('  —— 自研方案，遥遥领先 ——', flush=True)
    print('  开源可审计，分发时请保留开源声明（GPL）', flush=True)
    print(bar, flush=True)
    print(flush=True)


print_banner()
init_db()
threading.Thread(target=cleanup_loop, daemon=True).start()

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=PORT, threaded=True, debug=False, ssl_context=SSL_CONTEXT)
