'use strict';

/**
 * store.js —— 数据访问层
 * 纯 JSON 文本文件存储（原子写入）+ 内存在线会话。
 * server.js 不直接读写文件，全部经过这里。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const AVATAR_DIR = path.resolve(process.env.AVATAR_DIR || path.join(__dirname, 'avatars'));
const WHITELIST_FILE = path.join(DATA_DIR, 'whitelist.json');
const COMMANDS_FILE = path.join(DATA_DIR, 'commands.json');

/** 在线会话：15 秒没有心跳就视为下线（只存内存，进程重启即清空） */
const ONLINE_TTL_MS = 15000;
/** id_history 最多保留多少条历史改名记录 */
const ID_HISTORY_LIMIT = 50;

/** 内存缓存 */
let whitelistCache = [];
/** uid -> 记录 的索引：避免每次 /verify、/poll 都线性扫描整个白名单 */
let whitelistIndex = new Map();
let commandsCache = [];
const onlineSessions = new Map(); // uid(number) -> session

/** 存储层错误：带 HTTP 状态码与业务码，供 server.js 直接转成响应 */
class StoreError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'StoreError';
    this.status = status || 500;
    this.code = code || 'STORE_ERROR';
  }
}

function log() {
  console.log('[store]', ...arguments);
}

/** 原子写入：先写 .tmp，再 rename 覆盖，避免写一半被读到。
 *  小文件保持美化（方便肉眼查看），记录数 >= 500 时改用紧凑序列化：
 *  实测 1 万条时 stringify 8.75ms→6.62ms、落盘 10.6ms→9.2ms、文件 2.7MB→1.9MB。 */
const PRETTY_LIMIT = 500;
function writeJsonAtomic(file, payload) {
  const tmp = file + '.tmp';
  let count = 0;
  if (payload && Array.isArray(payload.whitelist)) count = payload.whitelist.length;
  else if (payload && Array.isArray(payload.commands)) count = payload.commands.length;
  const text = count >= PRETTY_LIMIT ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

/** 重建 uid 索引（载入或批量改动后调用） */
function rebuildWhitelistIndex() {
  whitelistIndex = new Map();
  for (let i = 0; i < whitelistCache.length; i += 1) {
    whitelistIndex.set(whitelistCache[i].uid, whitelistCache[i]);
  }
  return whitelistIndex.size;
}

/** 建目录（幂等） */
function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(AVATAR_DIR, { recursive: true });
}

/** 读 JSON，坏文件/不存在都回退到空结构，不抛错 */
function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    log('[warn] 读取失败，改用空结构：' + file + ' :: ' + err.message);
    return fallback;
  }
}

/** 把任意字符串收敛成安全文本（限长、去控制字符） */
function cleanText(value, max) {
  if (value === null || value === undefined) return '';
  const s = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** 当前时刻 + UTC+8 当天的 23:59:59.999（毫秒时间戳） */
function endOfTodayCST(nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const cst = new Date(now + 8 * 3600 * 1000);
  const endUtc = Date.UTC(
    cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate(),
    23, 59, 59, 999
  );
  return endUtc - 8 * 3600 * 1000;
}

/** 长期卡密没有指定到期时使用的默认值（2100-01-01T00:00:00Z） */
const DEFAULT_LONG_TERM_EXPIRES = 4102444800000;

/**
 * 把一条原始记录规整成标准白名单记录。
 * 类型判定遵循「卡密优先」：有非空卡密内容 → key，否则 email。
 */
function normalizeWhitelistRecord(raw, onChange) {
  const src = raw || {};
  const uid = Number(src.uid);
  const keyRaw = src.key_content !== undefined ? src.key_content : src.key;
  const keyContent = keyRaw === null || keyRaw === undefined ? '' : String(keyRaw).trim();
  const hasKey = keyContent.length > 0;

  let type = src.type === 'key' || src.type === 'email' ? src.type : null;
  if (!type) {
    type = hasKey ? 'key' : 'email';
    if (onChange) onChange(true);
  } else if (type === 'email' && hasKey) {
    log('[warn] 检测到 email 与 key 并存，按 key 处理 uid=' + uid);
    type = 'key';
    if (onChange) onChange(true);
  } else if (type === 'key' && !hasKey) {
    // 旧的坏数据：声明 key 却没有卡密内容，降级为 email 并回写
    log('[warn] type=key 但缺少卡密内容，降级为 email uid=' + uid);
    type = 'email';
    if (onChange) onChange(true);
  }

  const nameGuess = cleanText(src.current_id || src.id || src.username, 64) || null;
  const created = Number(src.created_at) || Date.now();
  const updated = Number(src.updated_at) || created;
  const expires = Number(src.expires_at);
  const history = Array.isArray(src.id_history) ? src.id_history.map(function (v) {
    return cleanText(v, 64);
  }).filter(Boolean) : [];

  return {
    uid: uid,
    current_id: nameGuess,
    last_seen_id: cleanText(src.last_seen_id, 64) || nameGuess,
    id_history: history,
    type: type,
    key_content: type === 'key' ? keyContent : null,
    expires_at: Number.isFinite(expires) && expires > 0
      ? expires
      : (type === 'email' ? endOfTodayCST() : DEFAULT_LONG_TERM_EXPIRES),
    created_at: created,
    updated_at: updated
  };
}

/** 读取白名单到内存（启动时调用一次即可；旧数据缺失 type 会自动补并回写） */
function loadWhitelist() {
  const parsed = readJsonSafe(WHITELIST_FILE, { whitelist: [] });
  const list = parsed && Array.isArray(parsed.whitelist) ? parsed.whitelist : [];
  let fixed = 0;
  whitelistCache = list
    .filter(function (r) { return r && Number.isFinite(Number(r.uid)); })
    .map(function (r) {
      return normalizeWhitelistRecord(r, function () { fixed += 1; });
    });
  if (fixed > 0) {
    log('启动修正 ' + fixed + ' 条记录（type 缺失/冲突），已回写');
  }
  rebuildWhitelistIndex();
  if (!fs.existsSync(WHITELIST_FILE) || fixed > 0) saveWhitelist();
  log('白名单载入 ' + whitelistCache.length + ' 条（uid 索引 ' + whitelistIndex.size + ' 条）');
  return whitelistCache;
}

/** 把内存中的白名单落盘（写失败不崩进程，保留内存数据） */
function saveWhitelist() {
  try {
    writeJsonAtomic(WHITELIST_FILE, { whitelist: whitelistCache });
    return true;
  } catch (err) {
    log('[error] 白名单落盘失败：' + err.message);
    return false;
  }
}

/** 读取指令队列到内存 */
function loadCommands() {
  const parsed = readJsonSafe(COMMANDS_FILE, { commands: [] });
  const list = parsed && Array.isArray(parsed.commands) ? parsed.commands : [];
  commandsCache = list.filter(function (c) { return c && c.cmd_id; });
  if (!fs.existsSync(COMMANDS_FILE)) saveCommands();
  log('指令队列载入 ' + commandsCache.length + ' 条');
  return commandsCache;
}

/** 把内存中的指令队列落盘 */
function saveCommands() {
  try {
    writeJsonAtomic(COMMANDS_FILE, { commands: commandsCache });
    return true;
  } catch (err) {
    log('[error] 指令队列落盘失败：' + err.message);
    return false;
  }
}

/** 按 uid 取白名单记录（走 uid 索引，O(1)） */
function getWhitelistByUid(uid) {
  const target = Number(uid);
  if (!Number.isFinite(target)) return null;
  return whitelistIndex.get(target) || null;
}

/** 按玩家名取白名单记录（大小写不敏感；仅用于查重/展示） */
function getWhitelistById(id) {
  const target = cleanText(id, 64).toLowerCase();
  if (!target) return null;
  for (let i = 0; i < whitelistCache.length; i += 1) {
    const rec = whitelistCache[i];
    const cur = rec.current_id ? rec.current_id.toLowerCase() : '';
    const last = rec.last_seen_id ? rec.last_seen_id.toLowerCase() : '';
    if (cur === target || last === target) return rec;
  }
  return null;
}

/** 新增或更新一条白名单（写入前校验「卡密优先」规则） */
function upsertWhitelist(input) {
  const src = input || {};
  const uid = Number(src.uid);
  if (!Number.isFinite(uid) || uid <= 0 || !Number.isSafeInteger(uid)) {
    throw new StoreError('uid 必须为正整数', 400, 'BAD_UID');
  }

  const keyRaw = src.key !== undefined ? src.key : src.key_content;
  const keyContent = keyRaw === null || keyRaw === undefined ? '' : String(keyRaw).trim();
  const hasKey = keyContent.length > 0;
  const declared = src.type === 'key' || src.type === 'email' ? src.type : null;

  let type;
  if (hasKey) {
    type = 'key'; // 有卡密一律按 key 处理，忽略 type=email 的声明
    if (declared === 'email') {
      log('[warn] 检测到 email 与 key 并存，按 key 处理 uid=' + uid);
    }
  } else {
    if (declared === 'key') {
      throw new StoreError('type=key 必须提供非空卡密内容', 400, 'KEY_CONTENT_REQUIRED');
    }
    type = 'email';
  }

  const now = Date.now();
  const existing = getWhitelistByUid(uid);
  const incomingName = cleanText(src.id !== undefined ? src.id : src.current_id, 64);

  const expiresRaw = Number(src.expiresAt !== undefined ? src.expiresAt : src.expires_at);
  let expiresAt;
  if (Number.isFinite(expiresRaw) && expiresRaw > 0) {
    expiresAt = expiresRaw;
  } else if (existing) {
    expiresAt = existing.expires_at;
    if (type === 'email' && expiresAt <= now) expiresAt = endOfTodayCST(now);
  } else {
    expiresAt = type === 'email' ? endOfTodayCST(now) : DEFAULT_LONG_TERM_EXPIRES;
  }

  const record = existing || {
    uid: uid,
    current_id: null,
    last_seen_id: null,
    id_history: [],
    type: type,
    key_content: null,
    expires_at: expiresAt,
    created_at: now,
    updated_at: now
  };

  if (incomingName) {
    if (!record.current_id) {
      record.current_id = incomingName;
      if (!record.last_seen_id) record.last_seen_id = incomingName;
    } else if (incomingName.toLowerCase() !== record.current_id.toLowerCase()) {
      // 名字变了：记进历史，但不覆盖 current_id（改名要管理员 confirm）
      pushIdHistory(record, incomingName);
      record.last_seen_id = incomingName;
    }
  }
  record.type = type;
  record.key_content = type === 'key' ? keyContent : null;
  record.expires_at = expiresAt;
  record.updated_at = now;

  if (!existing) {
    whitelistCache.push(record);
    whitelistIndex.set(record.uid, record);
  }
  if (!saveWhitelist()) {
    throw new StoreError('白名单写入磁盘失败，内存数据已保留', 500, 'SAVE_FAILED');
  }
  return record;
}

/** 把某个名字记进 id_history（去重 + 限长） */
function pushIdHistory(record, name) {
  const text = cleanText(name, 64);
  if (!text) return false;
  const list = Array.isArray(record.id_history) ? record.id_history : [];
  const exists = list.some(function (v) { return String(v).toLowerCase() === text.toLowerCase(); });
  if (!exists) list.push(text);
  record.id_history = list.slice(-ID_HISTORY_LIMIT);
  return !exists; // 只有真的新增了才算「有变化」，否则不写盘
}

/**
 * 记录一次「UID 命中但名字不同」的改名事件：
 * 更新 last_seen_id 与 id_history，默认不覆盖 current_id。
 */
function touchLastSeen(uid, id) {
  const rec = getWhitelistByUid(uid);
  const name = cleanText(id, 64);
  if (!rec || !name) return false;
  const lower = name.toLowerCase();
  const cur = rec.current_id ? rec.current_id.toLowerCase() : '';
  const last = rec.last_seen_id ? rec.last_seen_id.toLowerCase() : '';
  let changed = false;
  if (lower !== last) {
    if (rec.last_seen_id) pushIdHistory(rec, rec.last_seen_id);
    rec.last_seen_id = name;
    changed = true;
  }
  if (lower !== cur) {
    // 已经在 id_history 里就不再记、也不写盘（避免客户端反复发同一个错名时每次都重写整份文件）
    changed = pushIdHistory(rec, name) || changed;
  }
  if (changed) {
    rec.updated_at = Date.now();
    saveWhitelist();
  }
  return changed;
}

/**
 * 未命名记录（只有 UID、没有 ID）在玩家出现时自动补上主 ID。
 * 只在 current_id 为空时生效；补过之后就不再自动改（改名仍走 confirm-rename）。
 */
function adoptCurrentIdIfUnnamed(uid, id) {
  const rec = getWhitelistByUid(uid);
  const name = cleanText(id, 64);
  if (!rec || !name) return false;
  if (String(rec.current_id || "").trim() !== "") return false;
  rec.current_id = name;
  if (!rec.last_seen_id) rec.last_seen_id = name;
  rec.updated_at = Date.now();
  saveWhitelist();
  return true;
}

/** 管理员确认改名：把 last_seen_id 提升为 current_id */
function confirmRename(uid) {
  const rec = getWhitelistByUid(uid);
  if (!rec || !rec.last_seen_id) return null;
  if (rec.current_id && rec.last_seen_id.toLowerCase() === rec.current_id.toLowerCase()) return rec;
  if (rec.current_id) pushIdHistory(rec, rec.current_id);
  rec.current_id = rec.last_seen_id;
  rec.updated_at = Date.now();
  saveWhitelist();
  return rec;
}

/** 删除白名单（uid 主键） */
function deleteWhitelist(uid) {
  const target = Number(uid);
  const before = whitelistCache.length;
  whitelistCache = whitelistCache.filter(function (r) { return r.uid !== target; });
  const removed = before !== whitelistCache.length;
  if (removed) {
    whitelistIndex.delete(target);
    saveWhitelist();
  }
  return removed;
}

/** 全部白名单记录（返回浅拷贝，避免调用方改到内存对象） */
function listWhitelist(typeFilter) {
  const list = whitelistCache.filter(function (r) {
    if (!typeFilter) return true;
    return r.type === typeFilter;
  });
  return list.map(function (r) {
    return {
      uid: r.uid,
      current_id: r.current_id,
      last_seen_id: r.last_seen_id,
      id_history: r.id_history.slice(),
      type: r.type,
      key_content: r.type === 'key' ? r.key_content : null,
      expires_at: r.expires_at,
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  });
}

/** 新增一条下发指令 */
function addCommand(input) {
  const src = input || {};
  const targetUid = Number(src.target_uid !== undefined ? src.target_uid : src.targetUid);
  if (!Number.isFinite(targetUid) || targetUid <= 0 || !Number.isSafeInteger(targetUid)) {
    throw new StoreError('targetUid 必须为正整数', 400, 'BAD_TARGET_UID');
  }
  const allowedTypes = ['script', 'kick', 'notify'];
  const type = allowedTypes.indexOf(src.type) >= 0 ? src.type : 'script';
  const payload = typeof src.payload === 'string'
    ? src.payload
    : JSON.stringify(src.payload === undefined ? '' : src.payload);

  const record = {
    cmd_id: cleanText(src.cmd_id || src.cmdId, 80) || crypto.randomUUID(),
    target_uid: targetUid,
    type: type,
    payload: payload,
    created_at: Date.now(),
    delivered_at: null,
    acked_at: null
  };
  commandsCache.push(record);
  if (!saveCommands()) {
    throw new StoreError('指令写入磁盘失败，内存数据已保留', 500, 'SAVE_FAILED');
  }
  return record;
}

/** 取出该 uid 最早一条未下发指令（取出即写 delivered_at 并落盘） */
function takePendingCommand(uid) {
  const target = Number(uid);
  for (let i = 0; i < commandsCache.length; i += 1) {
    const cmd = commandsCache[i];
    if (cmd.target_uid === target && cmd.delivered_at === null) {
      cmd.delivered_at = Date.now();
      saveCommands();
      return cmd;
    }
  }
  return null;
}

/** 客户端确认指令已执行：写 acked_at（不存在也返回成功） */
function ackCommand(cmdId, uid) {
  const targetCmdId = cleanText(cmdId, 80);
  let hit = null;
  for (let i = 0; i < commandsCache.length; i += 1) {
    if (commandsCache[i].cmd_id === targetCmdId) { hit = commandsCache[i]; break; }
  }
  if (!hit) return false;
  if (Number(uid) === hit.target_uid || uid === undefined || uid === null || uid === '') {
    hit.acked_at = Date.now();
    saveCommands();
  }
  return true;
}

/** 指令列表（管理端用） */
function listCommands(limit) {
  const max = Number(limit) > 0 ? Number(limit) : 100;
  return commandsCache.slice(-max);
}

/** 心跳：写入/更新内存在线会话 */
function upsertOnline(session) {
  const src = session || {};
  const uid = Number(src.uid);
  if (!Number.isFinite(uid) || uid <= 0) return null;
  const record = {
    uid: uid,
    id: cleanText(src.id, 64),
    server_name: cleanText(src.serverName !== undefined ? src.serverName : src.server_name, 64),
    job_id: cleanText(src.jobId !== undefined ? src.jobId : src.job_id, 64),
    last_ping: Date.now(),
    avatar_url: '/avatar/' + uid
  };
  onlineSessions.set(uid, record);
  return record;
}

/** 清理超过 TTL 没心跳的会话，返回被清掉的数量 */
function cleanupExpiredOnline() {
  const now = Date.now();
  let removed = 0;
  onlineSessions.forEach(function (rec, uid) {
    if (now - rec.last_ping > ONLINE_TTL_MS) {
      onlineSessions.delete(uid);
      removed += 1;
    }
  });
  return removed;
}

/** 在线列表（按最近心跳排序） */
function getOnlineList() {
  cleanupExpiredOnline();
  const list = [];
  onlineSessions.forEach(function (rec) { list.push(rec); });
  return list.sort(function (a, b) { return b.last_ping - a.last_ping; });
}

/** 主动离线 */
function removeOnline(uid) {
  const target = Number(uid);
  const existed = onlineSessions.has(target);
  onlineSessions.delete(target);
  return existed;
}

/** 启动：建目录 + 载入两个 JSON 到内存 */
function init() {
  ensureDirs();
  loadWhitelist();
  loadCommands();
  return { DATA_DIR: DATA_DIR, AVATAR_DIR: AVATAR_DIR, WHITELIST_FILE: WHITELIST_FILE, COMMANDS_FILE: COMMANDS_FILE };
}

module.exports = {
  StoreError: StoreError,
  ONLINE_TTL_MS: ONLINE_TTL_MS,
  DATA_DIR: DATA_DIR,
  AVATAR_DIR: AVATAR_DIR,
  WHITELIST_FILE: WHITELIST_FILE,
  COMMANDS_FILE: COMMANDS_FILE,
  init: init,
  endOfTodayCST: endOfTodayCST,
  loadWhitelist: loadWhitelist,
  saveWhitelist: saveWhitelist,
  loadCommands: loadCommands,
  saveCommands: saveCommands,
  getWhitelistByUid: getWhitelistByUid,
  getWhitelistById: getWhitelistById,
  upsertWhitelist: upsertWhitelist,
  deleteWhitelist: deleteWhitelist,
  listWhitelist: listWhitelist,
  whitelistIndexSize: function () { return whitelistIndex.size; },
  touchLastSeen: touchLastSeen,
    adoptCurrentIdIfUnnamed: adoptCurrentIdIfUnnamed,
  confirmRename: confirmRename,
  addCommand: addCommand,
  takePendingCommand: takePendingCommand,
  ackCommand: ackCommand,
  listCommands: listCommands,
  upsertOnline: upsertOnline,
  getOnlineList: getOnlineList,
  removeOnline: removeOnline,
  cleanupExpiredOnline: cleanupExpiredOnline
};
