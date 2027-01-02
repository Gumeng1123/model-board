// 凭证同步导出服务（Credential Export）：
// 电脑面板生成一次性导出会话，手机 App 扫码后携带会话令牌拉取加密凭证包，
// 在手机端解密落盘。凭证仅在导出瞬间以 AES-256-GCM 密文形式经局域网传输，
// 密钥经 PBKDF2 从二维码令牌派生，服务端会话存储只保留密文。
// 安全模型：
//  - 一次性令牌 32B 随机（base64url），仅显示于二维码，不落盘（内存中直接参与密钥派生）
//  - 会话 TTL 120 秒；领取一次即作废（防重放）；可手动作废
//  - 明文凭证只在组装与两端解密瞬间存在于内存，不写任何文件
//  - /cred-challenge 无需认证（仅能证明令牌正确，才能拿到派生参数）；/cred-payload 需 Bearer 令牌
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const SESSION_TTL_MS = 120_000;
const OFFLINE_TTL_MS = 7 * 24 * 3600_000; // 离线密文有效期提示（7 天）
const PBKDF2_ITERS = 150_000;
const PLAT_KEYS = ['workbuddy', 'workbuddy-ai', 'qwenwork', 'doubao-work'];
const OFFLINE_VER = '2'; // v2 = 明文先 deflateRaw 再加密（密文体积约减半）

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** 从 PC auth-store 条目映射为手机端可导入的条目（豆包 PC 端 session 字段 → 手机端 auth）。 */
function mapEntry(platform, a) {
  const out = { key: a.key || '', uid: a.uid || '', label: a.label || '', plan: a.plan || '' };
  if (platform === 'doubao-work') {
    const s = a.session || {};
    out.auth = {
      cookieHeader: s.cookieHeader || '',
      userAgent: s.userAgent || '',
      appId: s.appId || '1044603',
    };
    if (!out.auth.cookieHeader) return null;
  } else {
    const src = a.auth || {};
    out.auth = {
      provider: platform,
      access: src.access || '',
      refresh: src.refresh || '',
      expires: Number(src.expires) || 0,
      domain: src.domain || '',
      enterpriseId: src.enterpriseId || '',
      uid: a.uid || '',
    };
    if (platform === 'qwenwork') {
      out.auth.deviceToken = src.deviceToken || src.access || '';
      out.auth.access = out.auth.deviceToken;
    }
    if (!out.auth.access) return null;
  }
  return out;
}

/** 收集当前 PC 端全部可导出凭证（authStore 四平台 + engine 上的 scnet/mass 单会话）。 */
function collectPayload(engine, authStore) {
  const accounts = {};
  let accCount = 0;
  for (const p of PLAT_KEYS) {
    const list = [];
    for (const a of authStore.list(p)) {
      accCount++;
      const m = mapEntry(p, a);
      if (m) list.push(m);
    }
    if (list.length) accounts[p] = list;
  }
  const scCookies = engine.scnetSession?.cookies || {};
  const scToken = scCookies.Token || scCookies.token || '';
  const scnet = scToken ? {
    token: scToken,
    jsessionid: scCookies.jsessionid || scCookies.JSESSIONID || '',
    userName: engine.scnetSession?.user?.userName || '',
    mobile: engine.scnetSession?.user?.mobile || '',
  } : null;
  const mass = engine.massSession?.cookie ? {
    cookie: engine.massSession.cookie,
    tenantId: engine.massSession.tenantId || '',
    loginName: engine.massSession.userInfo?.loginName || '',
  } : null;
  const total = accCount + (scnet ? 1 : 0) + (mass ? 1 : 0);
  return { accounts, scnet, mass, total };
}

export function createCredExporter({ engine, authStore, logHistory = () => {} }) {
  // 运行时唯一会话；内存中保存 { tokenHash, salt, ctB64, ivLen, exp, used, createdAt }
  let session = null;

  /**
   * 生成「离线密文」（自包含、不依赖电脑在线/同网）：
   * 把一次性令牌与加密包直接拼进同一段文本，手机端本地派生密钥并解密即可导入，
   * 不再访问电脑的 3458 端口。格式：MODELBOARD-OFFLINE|2|<tokenB64url>|<envelopeB64>
   * 明文 = deflateRaw(JSON payload)；envelope = salt[16] | iv[12] | tag[16] | ct；
   * 密钥 = PBKDF2-SHA256(token, salt, 150k, 32B)。
   * 安全性：密文等价于密码，泄露即可解密；建议用后即删，7 天后手机端拒绝导入。
   */
  function createOfflineBlob() {
    const { accounts, scnet, mass, total } = collectPayload(engine, authStore);
    if (total === 0) {
      return { ok: false, error: '电脑端暂无任何凭证，请先在电脑端登录后再导出' };
    }
    const now = Date.now();
    const payload = {
      v: 2,
      at: now,
      offline: true,
      counts: {
        accounts: Object.values(accounts).reduce((s, l) => s + l.length, 0),
        scnet: scnet ? 1 : 0,
        mass: mass ? 1 : 0,
      },
      accounts, scnet, mass,
    };
    const token = crypto.randomBytes(32).toString('base64url');
    const salt = crypto.randomBytes(16);
    const iv = crypto.createHmac('sha256', Buffer.concat([Buffer.from(token), Buffer.from('|'), salt]))
      .digest().subarray(0, 12);
    const key = crypto.pbkdf2Sync(Buffer.from(token), salt, PBKDF2_ITERS, 32, 'sha256');
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plain = zlib.deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = Buffer.concat([salt, iv, tag, ct]).toString('base64');
    const blob = ['MODELBOARD-OFFLINE', OFFLINE_VER, token, envelope].join('|');
    logHistory({
      type: 'cred-export', target: 'cred-export', provider: 'cred-export', providerLabel: '凭证同步',
      outcome: 'done', ok: true,
      message: `已生成离线同步密文（${payload.counts.accounts} 个账号 / SCNet ${payload.counts.scnet} / Mass ${payload.counts.mass}）`,
    });
    return {
      ok: true,
      blob,
      counts: payload.counts,
      generatedAt: now,
      expiresInMs: OFFLINE_TTL_MS,
    };
  }

  function sweep() {
    if (session && (session.used || Date.now() > session.exp)) session = null;
  }

  function hashToken(tokenB64u) {
    return crypto.createHash('sha256').update('MB-EXPORT-V1|' + String(tokenB64u || '')).digest('hex');
  }

  /**
   * 创建导出会话：
   * 1. 组装明文 payload（内存，瞬时）
   * 2. 生成一次性 token（32B）与 salt（16B），AES-GCM IV 由 HMAC-SHA256(token|salt) 派生（确定性，无需传输）
   * 3. 密钥 = PBKDF2-SHA256(token, salt, 150k, 32B)；密文 = AES-256-GCM(payloadJson, key, iv)
   * 4. 服务端仅保留 token 哈希、salt、密文；明文与 token 立即离开作用域
   */
  function createSession() {
    sweep();
    const { accounts, scnet, mass, total } = collectPayload(engine, authStore);
    if (total === 0) {
      return { ok: false, error: '电脑端暂无任何凭证，请先在电脑端登录后再同步' };
    }
    const payload = {
      v: 1,
      at: Date.now(),
      counts: {
        accounts: Object.values(accounts).reduce((s, l) => s + l.length, 0),
        scnet: scnet ? 1 : 0,
        mass: mass ? 1 : 0,
      },
      accounts, scnet, mass,
    };
    const token = crypto.randomBytes(32).toString('base64url');
    const salt = crypto.randomBytes(16);
    const iv = crypto.createHmac('sha256', Buffer.concat([Buffer.from(token), Buffer.from('|'), salt]))
      .digest().subarray(0, 12);
    const key = crypto.pbkdf2Sync(Buffer.from(token), salt, PBKDF2_ITERS, 32, 'sha256');
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = Buffer.concat([salt, iv, tag, ct]);
    session = {
      tokenHash: hashToken(token),
      saltB64: salt.toString('base64'),
      ctB64: envelope.toString('base64'),
      exp: Date.now() + SESSION_TTL_MS,
      used: false,
      createdAt: Date.now(),
    };
    logHistory({
      type: 'cred-export', target: 'cred-export', provider: 'cred-export', providerLabel: '凭证同步',
      outcome: 'done', ok: true,
      message: `已创建凭证导出会话（${payload.counts.accounts} 个账号 / SCNet ${payload.counts.scnet} / Mass ${payload.counts.mass}），2 分钟内有效`,
    });
    return {
      ok: true,
      token,                       // 仅此处返回一次，展示在二维码里，不落盘
      expiresInMs: SESSION_TTL_MS,
      counts: payload.counts,
    };
  }

  /** 手机端第一步：验证令牌并取派生参数（salt）。令牌错误一律返回相同错误，不区分未创建/已用/过期。 */
  function challenge(tokenB64u) {
    sweep();
    if (!session) return { ok: false, error: '导出会话不存在或已过期，请在电脑端重新生成二维码' };
    if (!tokenB64u || !timingSafeEqualStr(hashToken(String(tokenB64u)), session.tokenHash)) {
      return { ok: false, error: '导出令牌无效：请重新扫码' };
    }
    return { ok: true, salt: session.saltB64, iters: PBKDF2_ITERS, expiresInMs: Math.max(0, session.exp - Date.now()) };
  }

  /** 手机端第二步：Bearer 令牌 + challenge 得到的 salt 换密文包。成功后立即作废（一次性）。 */
  function payloadFor(tokenB64u) {
    sweep();
    if (!session) return { ok: false, error: '导出会话不存在或已过期，请在电脑端重新生成二维码' };
    if (!tokenB64u || !timingSafeEqualStr(hashToken(String(tokenB64u)), session.tokenHash)) {
      return { ok: false, error: '导出令牌无效：请重新扫码' };
    }
    const out = { ok: true, envelope: session.ctB64, iters: PBKDF2_ITERS };
    session.used = true; // 领取一次即作废，防止局域网内重放
    sweep();
    logHistory({
      type: 'cred-export', target: 'cred-export', provider: 'cred-export', providerLabel: '凭证同步',
      outcome: 'done', ok: true, message: '凭证包已被设备领取，会话已作废',
    });
    return out;
  }

  function revoke(reason) {
    if (session) {
      session = null;
      logHistory({
        type: 'cred-export', target: 'cred-export', provider: 'cred-export', providerLabel: '凭证同步',
        outcome: 'done', ok: true, message: reason || '已作废凭证导出会话',
      });
    }
    return { ok: true };
  }

  function status() {
    sweep();
    return {
      active: Boolean(session),
      expiresInMs: session ? Math.max(0, session.exp - Date.now()) : 0,
    };
  }

  // 定期清理过期会话（每 30s，unref 不阻止退出）
  const sweeper = setInterval(sweep, 30_000);
  if (sweeper.unref) sweeper.unref();

  return { createSession, createOfflineBlob, challenge, payloadFor, revoke, status };
}
