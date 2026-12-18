'use strict';

/**
 * server.js —— HTTP 服务（Express）
 * 客户端接口（/verify /poll /leave /ack /status）全部无鉴权；
 * 管理接口（/admin/*）统一校验请求头 x-admin-token。
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
require('dotenv').config();

const store = require('./store');
const migrate = require('./migrate');

// ===== 配置：端口优先级 APP_PORT → PORT → 8000（禁止写死）=====
const PORT = Number(process.env.APP_PORT || process.env.PORT || 8000);
const PORT_SOURCE = process.env.APP_PORT ? 'APP_PORT' : (process.env.PORT ? 'PORT' : '默认值');

const DATA_DIR = store.DATA_DIR;
const AVATAR_DIR = store.AVATAR_DIR;

/** 可选限流：单 IP 每分钟上限，0 = 关闭（默认关闭，避免 Roblox 同机房 IP 被误伤） */
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 0);

const MAX_NAME = 64;   // id / serverName / jobId 长度上限
const MAX_URL = 512;   // avatarUrl 长度上限
const MAX_PAYLOAD = 65535;

const HAS_ENV_ADMIN_TOKEN = Boolean(process.env.ADMIN_TOKEN && String(process.env.ADMIN_TOKEN).trim());
const ADMIN_TOKEN = HAS_ENV_ADMIN_TOKEN
  ? String(process.env.ADMIN_TOKEN).trim()
  : crypto.randomBytes(32).toString('hex');

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '256kb' }));

// ===== 日志中间件：只记管理接口与出错请求，不刷 /poll 心跳 =====
app.use(function (req, res, next) {
  const started = Date.now();
  res.on('finish', function () {
    if (req.path.indexOf('/admin') === 0 || res.statusCode >= 400) {
      console.log('[http] ' + req.method + ' ' + req.originalUrl + ' -> ' + res.statusCode + ' (' + (Date.now() - started) + 'ms)');
    }
  });
  next();
});

// ===== 小工具 =====
/** uid 必须是正整数，否则返回 null */
function toUid(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

/** 收敛文本：去控制字符、去首尾空白、限长 */
function cleanText(value, max) {
  if (value === null || value === undefined) return '';
  const s = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** 统一错误响应（不泄露堆栈） */
function fail(res, status, code) {
  return res.status(status).json({ code: status, error: code });
}

// ===== 可选内存限流（默认关闭）=====
const rateHits = new Map();
function rateLimit(req, res, next) {
  if (!RATE_LIMIT_MAX) return next();
  const now = Date.now();
  const key = String(req.ip || 'unknown') + ' ' + req.path;
  let entry = rateHits.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + 60000 };
    rateHits.set(key, entry);
  }
  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX) {
    console.log('[warn] 触发限流 ip=' + (req.ip || 'unknown') + ' path=' + req.path);
    return fail(res, 429, 'too_many_requests');
  }
  return next();
}

// ===== 头像异步下载（Node 18 内置 fetch，失败静默）=====
/** 只认真正的图片：PNG / JPEG / GIF / WebP 的魔数，其它（例如 CDN 返回的错误页）一律不存 */
function isImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  const b = buf;
  const png = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  const jpg = b[0] === 0xff && b[1] === 0xd8;
  const gif = b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46;
  const webp = b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
  return png || jpg || gif || webp;
}

/** 每个 uid 多久才允许去 Roblox 查一次头像（毫秒），避免每次心跳都打对方接口 */
const AVATAR_LOOKUP_COOLDOWN_MS = 10 * 60 * 1000;
const avatarLookupAt = new Map();

/**
 * 用 Roblox 公开缩略图接口按 UID 换头像地址（不需要任何 key）。
 * 客户端没带 avatarUrl 时用这条路，保证头像不依赖脚本上报。
 */
async function resolveRobloxAvatarUrl(uid) {
  const api = 'https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' +
    encodeURIComponent(uid) + '&size=420x420&format=Png&isCircular=false';
  try {
    const resp = await fetch(api, { redirect: 'follow' });
    if (!resp.ok) {
      console.log('[avatar] 查 Roblox 缩略图失败 uid=' + uid + ' status=' + resp.status);
      return null;
    }
    const body = await resp.json();
    const row = (body && Array.isArray(body.data) && body.data[0]) || null;
    if (!row || row.state !== 'Completed' || !row.imageUrl) {
      console.log('[avatar] Roblox 还没生成好 uid=' + uid + ' state=' + (row && row.state));
      return null;
    }
    return row.imageUrl;
  } catch (err) {
    console.log('[avatar] 查 Roblox 缩略图异常 uid=' + uid + ' :: ' + err.message);
    return null;
  }
}

/** 头像缺失时，由服务端自己按 uid 去取一次（带冷却） */
function ensureAvatarByUid(uid) {
  const file = path.join(AVATAR_DIR, uid + '.png');
  if (fs.existsSync(file)) return;
  const now = Date.now();
  const last = avatarLookupAt.get(uid) || 0;
  if (now - last < AVATAR_LOOKUP_COOLDOWN_MS) return;
  avatarLookupAt.set(uid, now);
  resolveRobloxAvatarUrl(uid).then(function (url) {
    if (url) downloadAvatarAsync(uid, url);
  });
}

async function downloadAvatarAsync(uid, url) {
  try {
    const target = path.join(AVATAR_DIR, uid + '.png');
    if (fs.existsSync(target)) {
      // 已有缓存：正常图片就跳过；坏缓存（上次抓到错误页/空文件）删掉重下
      const head = fs.readFileSync(target).subarray(0, 12);
      if (isImageBuffer(head)) return;
      fs.unlinkSync(target);
      console.log('[avatar] 旧缓存不是图片，已删除重下 uid=' + uid);
    }
    const resp = await fetch(url, { redirect: 'follow' });
    if (!resp.ok) {
      console.log('[avatar] 下载失败 uid=' + uid + ' status=' + resp.status);
      return;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (!buf.length || buf.length > 5 * 1024 * 1024) {
      console.log('[avatar] 体积异常已忽略 uid=' + uid + ' bytes=' + buf.length);
      return;
    }
    if (!isImageBuffer(buf)) {
      console.log('[avatar] 返回的不是图片，已忽略 uid=' + uid + ' bytes=' + buf.length);
      return;
    }
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target); // 原子落地
    console.log('[avatar] 已缓存 uid=' + uid + ' bytes=' + buf.length);
  } catch (err) {
    console.log('[avatar] 下载异常（已忽略）uid=' + uid + ' :: ' + err.message);
  }
}

// ============================================================
// 客户端接口（无 token、无签名）
// ============================================================

/**
 * POST /verify —— 白名单裁决
 * A 完全命中放行 / B 仅命中 UID（改名）放行 / C 均未命中踢出 / D 仅命中 ID 踢出（提示同 C）/ 过期踢出
 */
app.post('/verify', rateLimit, function (req, res) {
  const body = req.body || {};
  const uid = toUid(body.uid);
  const id = cleanText(body.id, MAX_NAME);
  const avatarUrl = cleanText(body.avatarUrl, MAX_URL);

  if (uid === null) {
    console.log('[verify] 参数错误 uid=' + JSON.stringify(body.uid));
    return res.status(400).json({ allow: false, reason: 'bad_request', uid: 0, id: id });
  }

  const record = store.getWhitelistByUid(uid);
  if (!record) {
    // 情况 C 与 D：仅命中 ID 也一律踢出，提示与 C 完全一致（不泄露该 ID 是否在库里）
    console.log('[verify] 踢出 no_whitelist uid=' + uid + ' id=' + id);
    return res.json({ allow: false, reason: 'no_whitelist', uid: uid, id: id });
  }

  const now = Date.now();
  if (now > Number(record.expires_at)) {
    console.log('[verify] 踢出 expired uid=' + uid + ' id=' + id + ' expires_at=' + record.expires_at);
    return res.json({ allow: false, reason: 'expired', uid: uid, id: id });
  }

  let idUpdated = false;

  // 只有 UID 没有 ID 的白名单：玩家这次提交了名字，就自动补成主 ID
  if (id && store.adoptCurrentIdIfUnnamed(uid, id)) {
    console.log('[verify] 未命名记录已自动补上主 ID uid=' + uid + ' id=' + id);
    idUpdated = true;
  }

  if (id) {
    const current = String(record.current_id || '').toLowerCase();
    if (current === '' || current !== id.toLowerCase()) {
      // 情况 B：仅命中 UID（改名）→ 记 last_seen_id 与 id_history，默认不覆盖 current_id
      idUpdated = store.touchLastSeen(uid, id);
      console.log('[verify] uid 命中但名字不同 uid=' + uid + ' current_id=' + (record.current_id || '') + ' seen_id=' + id);
    }
  }

  const payload = {
    allow: true,
    uid: uid,
    id: id,
    type: record.type,
    expiresAt: record.expires_at,
    key: record.type === 'key' ? record.key_content : null, // email 类型必须为 null
    idUpdated: idUpdated
  };
  console.log('[verify] 放行 uid=' + uid + ' id=' + id + ' type=' + record.type);
  res.json(payload);

  if (avatarUrl) {
    // 不 await，不阻塞响应；是否需要下载交给 downloadAvatarAsync 判断：
    // 已缓存正常图片就跳过，坏缓存（上次抓到错误页/空文件）会被删掉重下
    downloadAvatarAsync(uid, avatarUrl);
  } else {
    // 客户端没带 avatarUrl：服务端自己按 UID 去 Roblox 取（带 10 分钟冷却）
    ensureAvatarByUid(uid);
  }
});

/**
 * GET /poll —— 心跳 + 拉取指令
 * 每次请求刷新在线会话（15 秒没心跳自动下线，清理任务每 5 秒跑一次）
 */
app.get('/poll', rateLimit, function (req, res) {
  const uid = toUid(req.query.uid);
  if (uid === null) {
    console.log('[poll] 参数错误 uid=' + JSON.stringify(req.query.uid));
    return fail(res, 400, 'bad_uid');
  }
  const id = cleanText(req.query.id, MAX_NAME);
  const session = store.upsertOnline({
    uid: uid,
    id: id,
    serverName: req.query.serverName,
    jobId: req.query.jobId
  });

  // 未命名记录兜底：心跳里也允许补一次主 ID
  if (id && store.adoptCurrentIdIfUnnamed(uid, id)) {
    console.log('[poll] 未命名记录已自动补上主 ID uid=' + uid + ' id=' + id);
  }
  // 头像兜底：没有缓存就按 UID 去 Roblox 取一次（内部有冷却，不会每次心跳都打对方）
  ensureAvatarByUid(uid);

  const cmd = store.takePendingCommand(uid); // 取出即写 delivered_at，避免重复下发

  return res.json({
    code: 200,
    data: {
      online: store.getOnlineList().map(function (r) { return { uid: r.uid, id: r.id }; }),
      command: cmd ? { cmdId: cmd.cmd_id, type: cmd.type, payload: cmd.payload } : null,
      self: session ? { uid: session.uid, id: session.id, serverName: session.server_name, jobId: session.job_id } : null
    }
  });
});

/** GET /leave —— 主动离线 */
app.get('/leave', function (req, res) {
  const uid = toUid(req.query.uid);
  if (uid === null) return fail(res, 400, 'bad_uid');
  const existed = store.removeOnline(uid);
  console.log('[leave] uid=' + uid + ' existed=' + existed);
  return res.json({ code: 200 });
});

/** GET /ack —— 指令执行确认（不存在的 cmdId 也返回 200） */
app.get('/ack', function (req, res) {
  const cmdId = cleanText(req.query.cmdId, 80);
  const uid = toUid(req.query.uid);
  if (cmdId) store.ackCommand(cmdId, uid === null ? undefined : uid);
  return res.json({ code: 200 });
});

/** GET /status —— 自定义健康检查（平台占用 /health，客户端与文档都以 /status 为准） */
function healthPayload() {
  return { ok: true, time: Date.now() };
}
app.get('/status', function (req, res) { res.json(healthPayload()); });
app.get('/health', function (req, res) { res.json(healthPayload()); });

/** GET / —— 一句索引，方便浏览器直接打开看服务活着 */
app.get('/', function (req, res) {
  res.json({
    service: 'ws-relay-server',
    version: '3.0.0',
    status: '/status',
    client: ['POST /verify', 'GET /poll', 'GET /leave', 'GET /ack'],
    admin: ['GET /admin/online', 'GET /admin/players', 'POST /admin/command', 'POST /admin/whitelist', 'DELETE /admin/whitelist/:uid', 'POST /admin/confirm-rename/:uid', 'GET /avatar/:uid']
  });
});

// ============================================================
// 管理接口（统一 x-admin-token 鉴权）
// ============================================================
function adminAuth(req, res, next) {
  const token = cleanText(req.get('x-admin-token'), 256);
  if (!token || token !== ADMIN_TOKEN) {
    console.log('[warn] 管理接口鉴权失败 ' + req.method + ' ' + req.path);
    return fail(res, 401, 'unauthorized');
  }
  return next();
}

/** 在线玩家列表 */
app.get('/admin/online', adminAuth, function (req, res) {
  res.json({ code: 200, data: store.getOnlineList() });
});

/** 白名单全部记录，支持 ?type=key|email 筛选 */
app.get('/admin/players', adminAuth, function (req, res) {
  const type = req.query.type === undefined ? '' : String(req.query.type).trim();
  if (type && type !== 'key' && type !== 'email') return fail(res, 400, 'bad_type');
  res.json({ code: 200, data: store.listWhitelist(type || null) });
});

/** 下发指令 { targetUid, type: script|kick|notify, payload } */
app.post('/admin/command', adminAuth, function (req, res) {
  const body = req.body || {};
  const targetUid = toUid(body.targetUid !== undefined ? body.targetUid : body.target_uid);
  if (targetUid === null) return fail(res, 400, 'bad_target_uid');
  const type = String(body.type || 'script').trim();
  if (type !== 'script' && type !== 'kick' && type !== 'notify') return fail(res, 400, 'bad_command_type');
  const payload = typeof body.payload === 'string' ? body.payload : JSON.stringify(body.payload === undefined ? '' : body.payload);
  if (payload.length > MAX_PAYLOAD) return fail(res, 400, 'payload_too_long');

  try {
    const cmd = store.addCommand({ target_uid: targetUid, type: type, payload: payload });
    console.log('[admin] 下发指令 cmd_id=' + cmd.cmd_id + ' target_uid=' + targetUid + ' type=' + type);
    return res.json({ code: 200, data: { cmdId: cmd.cmd_id, targetUid: cmd.target_uid, type: cmd.type, createdAt: cmd.created_at } });
  } catch (err) {
    console.log('[error] 下发指令失败：' + err.message);
    return fail(res, err.status || 500, err.code || 'internal_error');
  }
});

/** 新增/更新白名单（有卡密优先：key 非空 → type=key；key 为空 → type=email） */
app.post('/admin/whitelist', adminAuth, function (req, res) {
  const body = req.body || {};
  try {
    const record = store.upsertWhitelist({
      uid: body.uid,
      id: body.id,
      type: body.type,
      key: body.key !== undefined ? body.key : body.key_content,
      expiresAt: body.expiresAt !== undefined ? body.expiresAt : body.expires_at
    });
    console.log('[admin] 写入白名单 uid=' + record.uid + ' type=' + record.type + ' expires_at=' + record.expires_at);
    return res.json({ code: 200, data: record });
  } catch (err) {
    console.log('[error] 写入白名单失败 uid=' + JSON.stringify(body.uid) + ' :: ' + err.message);
    return fail(res, err.status || 500, err.code || 'internal_error');
  }
});

/** 删除白名单 */
app.delete('/admin/whitelist/:uid', adminAuth, function (req, res) {
  const uid = toUid(req.params.uid);
  if (uid === null) return fail(res, 400, 'bad_uid');
  const removed = store.deleteWhitelist(uid);
  console.log('[admin] 删除白名单 uid=' + uid + ' removed=' + removed);
  if (!removed) return fail(res, 404, 'not_found');
  return res.json({ code: 200, data: { uid: uid, removed: true } });
});

/** 确认改名：last_seen_id 提升为 current_id */
app.post('/admin/confirm-rename/:uid', adminAuth, function (req, res) {
  const uid = toUid(req.params.uid);
  if (uid === null) return fail(res, 400, 'bad_uid');
  const record = store.confirmRename(uid);
  if (!record) return fail(res, 404, 'not_found');
  console.log('[admin] 确认改名 uid=' + uid + ' current_id=' + record.current_id);
  return res.json({ code: 200, data: record });
});

/** 管理端：清掉某个 uid 的头像缓存（下次放行时会重新抓） */
app.delete('/admin/avatar/:uid', adminAuth, function (req, res) {
  const uid = toUid(req.params.uid);
  if (uid === null) return fail(res, 400, 'bad_uid');
  const file = path.join(AVATAR_DIR, uid + '.png');
  const existed = fs.existsSync(file);
  if (existed) {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      console.log('[error] 删除头像失败 uid=' + uid + ' :: ' + err.message);
      return fail(res, 500, 'delete_failed');
    }
  }
  console.log('[admin] 清除头像 uid=' + uid + ' existed=' + existed);
  return res.json({ code: 200, data: { uid: uid, removed: existed } });
});

/** 头像静态返回 */
app.get('/avatar/:uid', function (req, res) {
  const uid = toUid(req.params.uid);
  if (uid === null) return fail(res, 400, 'bad_uid');
  const file = path.join(AVATAR_DIR, uid + '.png');
  if (!fs.existsSync(file)) {
    // 明确告诉客户端「现在还没有」不要缓存住，否则后来有图了客户端还拿旧结果
    res.set('Cache-Control', 'no-store');
    return fail(res, 404, 'avatar_not_found');
  }
  res.set('Cache-Control', 'public, max-age=60');
  return res.sendFile(file);
});

// ===== 404 与统一错误处理（不泄露堆栈）=====
app.use(function (req, res) {
  fail(res, 404, 'not_found');
});

app.use(function (err, req, res, next) { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.parse.failed') return fail(res, 400, 'bad_json');
  console.log('[error] 未捕获异常：' + (err && err.stack ? err.stack.split('\n')[0] : String(err)));
  return fail(res, 500, 'internal_error');
});

// ============================================================
// 启动
// ============================================================
function start() {
  store.init();               // 建目录 + 载入两个 JSON 到内存
  migrate.run();              // 启动自动迁移一次（幂等；没有 whitelist.json 就跳过）

  // 每 5 秒清理 15 秒无心跳的在线会话
  setInterval(function () {
    const removed = store.cleanupExpiredOnline();
    if (removed > 0) console.log('[online] 清理过期会话 ' + removed + ' 个');
    if (rateHits.size > 5000) rateHits.clear();
  }, 5000);

  app.listen(PORT, function () {
    console.log('==============================');
    console.log(' ws-relay-server v3.0.0 已启动');
    console.log(' 监听端口   : ' + PORT + '（来源：' + PORT_SOURCE + '）');
    console.log(' DATA_DIR   : ' + DATA_DIR);
    console.log(' AVATAR_DIR : ' + AVATAR_DIR);
    console.log(' ADMIN_TOKEN: ' + (HAS_ENV_ADMIN_TOKEN ? '已由环境变量注入' : '未注入（本次使用临时随机令牌，重启后会变）'));
    console.log(' 限流       : ' + (RATE_LIMIT_MAX ? RATE_LIMIT_MAX + ' 次/分钟/IP' : '关闭'));
    console.log(' 健康检查   : GET /status');
    console.log('==============================');
  });
}

start();

module.exports = { app: app, start: start };
