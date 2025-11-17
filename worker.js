export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === `/webhook/${env.TELEGRAM_TOKEN}`) {
      const sec = request.headers.get('x-telegram-bot-api-secret-token');
      if (env.SECRET && sec !== env.SECRET) return new Response('forbidden', { status: 403 });
      const update = await request.json();
      return handleUpdate(update, env);
    }

    if (request.method === 'POST' && url.pathname === '/cron/apply_fees') {
      await applyMonthlyFees(env);
      return new Response('ok');
    }

    return new Response('ok');
  },
};

async function handleUpdate(update, env) {
  const msg = update.message || update.edited_message;
  if (!msg) return new Response('ok');
  const chatId = msg.chat.id;
  const uid = msg.from.id;
  const text = msg.text || '';

  // 授权检查
  const auth = await checkAuth(env, uid);
  if (!auth.ok && !text.startsWith('/activate')) {
    return reply(env, chatId, auth.reason === 'expired'
      ? '⏰ 授权已过期，请发送 /activate <授权码>'
      : '🚫 你还未授权，已启动14天试用');
  }

  if (text.startsWith('/start')) {
    return reply(env, chatId, 'SIM Manager Bot\n命令示例:\n/add label|phone|ESIM|YYYY-MM-DD|10|USD|1');
  }

  if (text.startsWith('/activate')) {
    const code = text.split(' ')[1];
    if (!code) return reply(env, chatId, '用法: /activate <授权码>');
    return activateCode(env, chatId, uid, code);
  }

  if (text.startsWith('/add')) {
    const p = text.split(' ').slice(1).join(' ').trim();
    if (!p) return reply(env, chatId, '格式: /add label|phone|ESIM|YYYY-MM-DD|balance|USD|monthly_fee');
    try {
      const [label, phone, t, d, bal, cur, fee] = p.split('|').map(s=>s.trim());
      const id = await nextId(env, uid);
      const sim = {
        id,
        label, phone,
        sim_type: (t || 'ESIM').toUpperCase(),
        expiry: d,
        balance_cents: toCents(bal || '0'),
        currency: (cur || 'USD').toUpperCase(),
        monthly_fee_cents: toCents(fee || '0'),
        last_fee_applied: null
      };
      await env.SIMS_KV.put(`sim:${uid}:${id}`, JSON.stringify(sim));
      return reply(env, chatId, `✅ 新增 #${id} ${label}`);
    } catch {
      return reply(env, chatId, '参数错误');
    }
  }

  if (text.startsWith('/list')) {
    const sims = await listSims(env, uid);
    if (!sims.length) return reply(env, chatId, '暂无记录');
    const lines = sims.map(s => `#${s.id} • ${s.label} • ${s.phone} • Exp ${s.expiry} • ${fmtMoney(s.balance_cents, s.currency)}`);
    return reply(env, chatId, lines.join('\n'));
  }

  return new Response('ok');
}

// ==================== 授权逻辑 ====================

async function checkAuth(env, uid) {
  const now = new Date();
  let auth = await env.AUTH_KV.get(`auth:${uid}`, 'json');
  if (!auth) {
    const expiry = new Date(now.getTime() + 14 * 86400000).toISOString().slice(0,10);
    auth = { plan: 'trial', start: now.toISOString().slice(0,10), expiry };
    await env.AUTH_KV.put(`auth:${uid}`, JSON.stringify(auth));
    return { ok: true, auth };
  }
  if (auth.plan === 'permanent') return { ok: true, auth };
  if (auth.expiry && new Date(auth.expiry) > now) return { ok: true, auth };
  return { ok: false, reason: 'expired' };
}

async function activateCode(env, chatId, uid, code) {
  const c = await env.CODES_KV.get(`code:${code}`, 'json');
  if (!c) return reply(env, chatId, '❌ 无效授权码');
  if (c.used_by) return reply(env, chatId, '⚠️ 已被使用');

  const now = new Date();
  const expiry = c.type === 'permanent'
    ? null
    : new Date(now.getTime() + (c.days || 365)*86400000).toISOString().slice(0,10);
  const record = {
    plan: c.type === 'permanent' ? 'permanent' : 'timed',
    start: now.toISOString().slice(0,10),
    expiry, code
  };

  await env.AUTH_KV.put(`auth:${uid}`, JSON.stringify(record));
  c.used_by = uid;
  await env.CODES_KV.put(`code:${code}`, JSON.stringify(c));
  return reply(env, chatId, `✅ 授权成功：${record.plan === 'permanent' ? '永久' : `有效期至 ${record.expiry}`}`);
}

// ==================== SIM 存储逻辑 ====================

async function nextId(env, uid) {
  const key = `seq:${uid}`;
  const n = parseInt(await env.SIMS_KV.get(key) || '0');
  const nx = n + 1;
  await env.SIMS_KV.put(key, String(nx));
  return nx;
}

async function listSims(env, uid) {
  const list = await env.SIMS_KV.list({ prefix: `sim:${uid}:` });
  const out = [];
  for (const k of list.keys) {
    const v = await env.SIMS_KV.get(k.name);
    if (v) out.push(JSON.parse(v));
  }
  return out;
}

async function applyMonthlyFees(env) {
  const list = await env.SIMS_KV.list({ prefix: 'sim:' });
  const today = new Date();
  for (const k of list.keys) {
    const s = await env.SIMS_KV.get(k.name, 'json');
    if (!s || !s.monthly_fee_cents) continue;
    const last = s.last_fee_applied ? new Date(s.last_fee_applied) : null;
    const due = !last || (today - last) >= 30 * 86400000;
    if (due) {
      s.balance_cents -= s.monthly_fee_cents;
      s.last_fee_applied = today.toISOString().slice(0,10);
      await env.SIMS_KV.put(k.name, JSON.stringify(s));
    }
  }
}

// ==================== 通用函数 ====================

function toCents(a) { return Math.round(parseFloat(a)*100); }
function fmtMoney(c, cur) { return `${cur} ${(c/100).toFixed(2)}`; }
async function reply(env, chatId, text) {
  const url = `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`;
  const body = { chat_id: chatId, text, parse_mode: 'HTML' };
  await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return new Response('ok');
}
