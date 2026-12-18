'use strict';

/**
 * migrate.js —— 旧 GitHub whitelist.json 迁移到 data/whitelist.json
 * 幂等：按 uid 去重，已存在的跳过。可单独跑：node migrate.js
 */

const fs = require('fs');
const path = require('path');

const store = require('./store');

/** 迁移源文件：项目根目录的 whitelist.json（不是 data/ 下的那个） */
const SOURCE_FILE = path.join(__dirname, 'whitelist.json');

/**
 * 把旧格式的 expires 解析成毫秒时间戳，一律按 UTC+8 理解：
 * - "2026-01-01 23:59:59" → 该时刻 +08:00
 * - "2026-06-01"（只有日期） → 当天 23:59:59 +08:00
 * - 数字 → 原样当毫秒时间戳
 */
function parseExpiresCST(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (!text) return null;

  const full = text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{1,2}):?(\d{1,2})?/);
  if (full) {
    return Date.UTC(
      Number(full[1]), Number(full[2]) - 1, Number(full[3]),
      Number(full[4]) - 8, Number(full[5]), Number(full[6] || 0), 999
    );
  }
  const dateOnly = text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (dateOnly) {
    return Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 23 - 8, 59, 59, 999);
  }
  const numeric = Number(text);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

/**
 * 执行一次迁移。返回 { imported, keyCount, emailCount, skipped, missingSource }
 * 幂等：重复执行不会重复导入。
 */
function run() {
  const stats = { imported: 0, keyCount: 0, emailCount: 0, skipped: 0, missingSource: false };

  if (!fs.existsSync(SOURCE_FILE)) {
    stats.missingSource = true;
    console.log('[migrate] 未找到 ' + path.basename(SOURCE_FILE) + '，跳过迁移（这是正常的，可把 whitelist.example.json 复制成 whitelist.json 再迁移）');
    return stats;
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(SOURCE_FILE, 'utf8'));
  } catch (err) {
    console.log('[migrate] 源文件 JSON 解析失败，跳过迁移：' + err.message);
    stats.missingSource = true;
    return stats;
  }

  const list = parsed && Array.isArray(parsed.whitelist) ? parsed.whitelist : [];
  console.log('[migrate] 源文件共 ' + list.length + ' 条记录');

  list.forEach(function (raw) {
    const src = raw || {};
    const uid = Number(src.uid);
    const expiresAt = parseExpiresCST(src.expires !== undefined ? src.expires : src.expires_at);

    // 缺 uid 或缺 expires 的记录直接跳过
    if (!Number.isFinite(uid) || uid <= 0 || !Number.isSafeInteger(uid) || !expiresAt) {
      stats.skipped += 1;
      console.log('[migrate] 跳过（缺少 uid 或 expires）:', JSON.stringify(src).slice(0, 120));
      return;
    }
    // 已存在则跳过（按 uid 去重）
    if (store.getWhitelistByUid(uid)) {
      stats.skipped += 1;
      console.log('[migrate] 跳过（uid 已存在）:', uid);
      return;
    }

    const keyRaw = src.key !== undefined ? src.key : src.key_content;
    const keyContent = keyRaw === undefined || keyRaw === null ? '' : String(keyRaw).trim();
    const hasKey = keyContent.length > 0;

    // 「卡密优先」：同时出现 type=email 与非空卡密 → 按 key 处理并 warn
    if (hasKey && src.type === 'email') {
      console.log('[warn] 检测到 email 与 key 并存，按 key 处理 uid=' + uid);
    }
    if (!hasKey && src.type === 'key') {
      console.log('[warn] 声明 key 但没有卡密内容，按 email 处理 uid=' + uid);
    }

    try {
      const record = store.upsertWhitelist({
        uid: uid,
        id: src.username !== undefined ? src.username : src.id,
        type: hasKey ? 'key' : 'email',
        key: hasKey ? keyContent : '',
        expiresAt: expiresAt
      });
      stats.imported += 1;
      if (record.type === 'key') stats.keyCount += 1;
      else stats.emailCount += 1; // 只有完全没有任何卡密内容的才计入邮箱
    } catch (err) {
      stats.skipped += 1;
      console.log('[migrate] 导入失败已跳过 uid=' + uid + ' :: ' + err.message);
    }
  });

  console.log('[migrate] 导入成功 ' + stats.imported + ' 条（卡密 ' + stats.keyCount + ' / 邮箱 ' + stats.emailCount + '），跳过 ' + stats.skipped + ' 条');
  return stats;
}

module.exports = { run: run, parseExpiresCST: parseExpiresCST, SOURCE_FILE: SOURCE_FILE };

// 直接 node migrate.js 时：先把 store 载入，再执行迁移
if (require.main === module) {
  store.init();
  run();
}
