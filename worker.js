// ふたり基地 v1 - API worker
// 秘密（APP_PASSCODE / AMANE_TOKEN）はコードに書かず、Cloudflareの
// Settings > Variables and Secrets に登録すること。

const POCKETS = ["bank", "cash", "paypay"];
const KINDS = ["single", "routine", "long"];

let schemaReady = null;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function todayJST() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
}

// ルーティンの「今日」は朝5時切り替え（深夜0〜5時は前日扱い）
function routineDayJST() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" })
    .format(new Date(Date.now() - 5 * 60 * 60 * 1000));
}

function nowISO() {
  return new Date().toISOString();
}

function uid() {
  return crypto.randomUUID();
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      const stmts = [
        `CREATE TABLE IF NOT EXISTS todos (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, memo TEXT DEFAULT '',
          tag TEXT DEFAULT '', kind TEXT DEFAULT 'single', due TEXT DEFAULT '',
          repeat_rule TEXT DEFAULT '', parent_id TEXT DEFAULT '',
          done INTEGER DEFAULT 0, last_done_date TEXT DEFAULT '',
          created_by TEXT DEFAULT '', created_at TEXT, updated_at TEXT, deleted_at TEXT DEFAULT ''
        )`,
        `CREATE TABLE IF NOT EXISTS wallet_tx (
          id TEXT PRIMARY KEY, type TEXT NOT NULL, pocket TEXT NOT NULL,
          to_pocket TEXT DEFAULT '', amount INTEGER NOT NULL,
          category TEXT DEFAULT '', memo TEXT DEFAULT '',
          created_by TEXT DEFAULT '', created_at TEXT, deleted_at TEXT DEFAULT ''
        )`,
        `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
        `CREATE TABLE IF NOT EXISTS routine_log (
          todo_id TEXT, day TEXT, status TEXT, PRIMARY KEY (todo_id, day)
        )`,
        `CREATE TABLE IF NOT EXISTS activity (
          id TEXT PRIMARY KEY, actor TEXT, action TEXT, detail TEXT, created_at TEXT
        )`,
      ];
      for (const sql of stmts) await env.DB.prepare(sql).run();
    })();
  }
  return schemaReady;
}

async function logActivity(env, actor, action, detail) {
  await env.DB.prepare(
    "INSERT INTO activity (id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(uid(), actor, action, detail, nowISO()).run();
}

async function authRole(request, env) {
  const header = request.headers.get("authorization") || "";
  const token = header.replace(/^Bearer\s+/i, "");
  if (!token || !env.AMANE_TOKEN || !env.APP_PASSCODE) return null;
  if (token === env.AMANE_TOKEN) return "amane";
  const userToken = await sha256Hex(`yugo:${env.APP_PASSCODE}:${env.AMANE_TOKEN}`);
  if (token === userToken) return "yugo";
  return null;
}

function cleanText(v, max = 200) {
  return String(v ?? "").trim().slice(0, max);
}

function validAmount(v, allowNegative = false) {
  const n = Number(v);
  if (!Number.isInteger(n)) return null;
  if (allowNegative ? n === 0 || Math.abs(n) > 10000000 : n <= 0 || n > 10000000) return null;
  return n;
}

async function getState(env) {
  const today = todayJST();
  const rDay = routineDayJST();
  const logs = (await env.DB.prepare("SELECT todo_id, day, status FROM routine_log").all()).results;
  const logMap = {};
  for (const l of logs) (logMap[l.todo_id] ||= {})[l.day] = l.status;
  const shiftDay = (d, n) => {
    const dt = new Date(d + "T12:00:00Z");
    dt.setUTCDate(dt.getUTCDate() + n);
    return dt.toISOString().slice(0, 10);
  };
  const streakOf = (id) => {
    const days = logMap[id] || {};
    let cur = days[rDay] ? rDay : shiftDay(rDay, -1);
    let n = 0;
    while (days[cur]) { n++; cur = shiftDay(cur, -1); }
    return n;
  };
  const todos = (await env.DB.prepare(
    "SELECT * FROM todos WHERE deleted_at = '' ORDER BY created_at ASC"
  ).all()).results.map((t) => ({
    ...t,
    done: t.kind === "routine" ? t.last_done_date === rDay : !!t.done,
    streak: t.kind === "routine" ? streakOf(t.id) : 0,
    excused_today: t.kind === "routine" && (logMap[t.id] || {})[rDay] === "excused",
  }));
  const txs = (await env.DB.prepare(
    "SELECT * FROM wallet_tx WHERE deleted_at = '' ORDER BY created_at DESC LIMIT 200"
  ).all()).results;
  const balances = { bank: 0, cash: 0, paypay: 0 };
  const allTx = (await env.DB.prepare(
    "SELECT type, pocket, to_pocket, amount FROM wallet_tx WHERE deleted_at = ''"
  ).all()).results;
  for (const tx of allTx) {
    if (tx.type === "in" || tx.type === "adjust") balances[tx.pocket] += tx.amount;
    else if (tx.type === "out") balances[tx.pocket] -= tx.amount;
    else if (tx.type === "transfer") {
      balances[tx.pocket] -= tx.amount;
      balances[tx.to_pocket] += tx.amount;
    }
  }
  const reservedRow = await env.DB.prepare(
    "SELECT value FROM settings WHERE key = 'reserved'"
  ).first();
  const activity = (await env.DB.prepare(
    "SELECT * FROM activity ORDER BY created_at DESC LIMIT 30"
  ).all()).results;
  return {
    today,
    todos,
    wallet: { balances, reserved: Number(reservedRow?.value || 0), transactions: txs },
    activity,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response("not found", { status: 404 });
    }
    if (!env.DB) return json({ error: "D1 binding (DB) が未設定だよ" }, 500);
    if (!env.APP_PASSCODE || !env.AMANE_TOKEN) {
      return json({ error: "APP_PASSCODE / AMANE_TOKEN が未設定だよ" }, 500);
    }
    await ensureSchema(env);

    if (url.pathname === "/api/login" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (String(body.passcode || "") !== env.APP_PASSCODE) {
        return json({ error: "合言葉が違うよ" }, 401);
      }
      const token = await sha256Hex(`yugo:${env.APP_PASSCODE}:${env.AMANE_TOKEN}`);
      return json({ token, role: "yugo" });
    }

    const role = await authRole(request, env);
    if (!role) return json({ error: "ログインが必要だよ" }, 401);

    try {
      if (url.pathname === "/api/state" && request.method === "GET") {
        return json(await getState(env));
      }

      if (url.pathname === "/api/todos" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        const title = cleanText(b.title, 120);
        if (!title) return json({ error: "タイトルが空だよ" }, 400);
        const kind = KINDS.includes(b.kind) ? b.kind : "single";
        const id = uid();
        const t = nowISO();
        await env.DB.prepare(
          `INSERT INTO todos (id, title, memo, tag, kind, due, repeat_rule, parent_id, done, last_done_date, created_by, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, '')`
        ).bind(
          id, title, cleanText(b.memo), cleanText(b.tag, 30), kind,
          cleanText(b.due, 10), cleanText(b.repeat_rule, 20), cleanText(b.parent_id, 60),
          role, t, t
        ).run();
        await logActivity(env, role, "todo_add", title);
        return json(await getState(env));
      }

      const todoMatch = url.pathname.match(/^\/api\/todos\/([\w-]+)$/);
      if (todoMatch && request.method === "PATCH") {
        const id = todoMatch[1];
        const row = await env.DB.prepare("SELECT * FROM todos WHERE id = ? AND deleted_at = ''").bind(id).first();
        if (!row) return json({ error: "見つからないよ" }, 404);
        const b = await request.json().catch(() => ({}));
        const title = b.title !== undefined ? cleanText(b.title, 120) || row.title : row.title;
        const memo = b.memo !== undefined ? cleanText(b.memo) : row.memo;
        const due = b.due !== undefined ? cleanText(b.due, 10) : row.due;
        const tag = b.tag !== undefined ? cleanText(b.tag, 30) : row.tag;
        let done = row.done;
        let lastDone = row.last_done_date;
        if (b.done !== undefined) {
          if (row.kind === "routine") lastDone = b.done ? routineDayJST() : "";
          else done = b.done ? 1 : 0;
        }
        await env.DB.prepare(
          "UPDATE todos SET title = ?, memo = ?, due = ?, tag = ?, done = ?, last_done_date = ?, updated_at = ? WHERE id = ?"
        ).bind(title, memo, due, tag, done, lastDone, nowISO(), id).run();
        if (row.kind === "routine" && b.done !== undefined) {
          if (b.done) {
            await env.DB.prepare(
              "INSERT INTO routine_log (todo_id, day, status) VALUES (?, ?, 'done') ON CONFLICT(todo_id, day) DO UPDATE SET status = 'done'"
            ).bind(id, routineDayJST()).run();
          } else {
            await env.DB.prepare("DELETE FROM routine_log WHERE todo_id = ? AND day = ? AND status = 'done'")
              .bind(id, routineDayJST()).run();
          }
        }
        if (row.kind === "routine" && b.excuse !== undefined) {
          const day = /^\d{4}-\d{2}-\d{2}$/.test(b.day || "") ? b.day : routineDayJST();
          if (b.excuse) {
            await env.DB.prepare(
              "INSERT INTO routine_log (todo_id, day, status) VALUES (?, ?, 'excused') ON CONFLICT(todo_id, day) DO UPDATE SET status = 'excused'"
            ).bind(id, day).run();
            await logActivity(env, role, "todo_excuse", `${row.title}（${day} 天音免除）`);
          } else {
            await env.DB.prepare("DELETE FROM routine_log WHERE todo_id = ? AND day = ? AND status = 'excused'")
              .bind(id, day).run();
          }
        }
        if (b.done !== undefined) {
          await logActivity(env, role, b.done ? "todo_done" : "todo_undone", row.title);
        }
        return json(await getState(env));
      }
      if (todoMatch && request.method === "DELETE") {
        const id = todoMatch[1];
        const row = await env.DB.prepare("SELECT * FROM todos WHERE id = ? AND deleted_at = ''").bind(id).first();
        if (!row) return json({ error: "見つからないよ" }, 404);
        await env.DB.prepare("UPDATE todos SET deleted_at = ? WHERE id = ? OR parent_id = ?")
          .bind(nowISO(), id, id).run();
        await logActivity(env, role, "todo_delete", row.title);
        return json(await getState(env));
      }

      if (url.pathname === "/api/wallet/tx" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        const type = ["in", "out", "transfer", "adjust"].includes(b.type) ? b.type : null;
        const pocket = POCKETS.includes(b.pocket) ? b.pocket : null;
        const toPocket = POCKETS.includes(b.to_pocket) ? b.to_pocket : "";
        const amount = validAmount(b.amount, type === "adjust");
        if (!type || !pocket || amount === null) return json({ error: "金額かポケットが不正だよ" }, 400);
        if (type === "transfer" && (!toPocket || toPocket === pocket)) {
          return json({ error: "移動先が不正だよ" }, 400);
        }
        const id = uid();
        await env.DB.prepare(
          `INSERT INTO wallet_tx (id, type, pocket, to_pocket, amount, category, memo, created_by, created_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')`
        ).bind(
          id, type, pocket, type === "transfer" ? toPocket : "", amount,
          cleanText(b.category, 30), cleanText(b.memo, 120), role, nowISO()
        ).run();
        const label = { in: "入金", out: "支出", transfer: "移動", adjust: "残高調整" }[type];
        await logActivity(env, role, "wallet_" + type, `${label} ${Math.abs(amount).toLocaleString()}円 ${cleanText(b.memo, 40)}`);
        return json(await getState(env));
      }

      const txMatch = url.pathname.match(/^\/api\/wallet\/tx\/([\w-]+)$/);
      if (txMatch && request.method === "DELETE") {
        const row = await env.DB.prepare("SELECT * FROM wallet_tx WHERE id = ? AND deleted_at = ''").bind(txMatch[1]).first();
        if (!row) return json({ error: "見つからないよ" }, 404);
        await env.DB.prepare("UPDATE wallet_tx SET deleted_at = ? WHERE id = ?").bind(nowISO(), txMatch[1]).run();
        await logActivity(env, role, "wallet_delete", `${row.amount.toLocaleString()}円 ${row.memo || ""}`);
        return json(await getState(env));
      }

      if (url.pathname === "/api/wallet/reserve" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        const amount = Number(b.amount);
        if (!Number.isInteger(amount) || amount < 0 || amount > 10000000) {
          return json({ error: "金額が不正だよ" }, 400);
        }
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('reserved', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).bind(String(amount)).run();
        await logActivity(env, role, "wallet_reserve", `取っておく分 ${amount.toLocaleString()}円`);
        return json(await getState(env));
      }

      return json({ error: "そのAPIはないよ" }, 404);
    } catch (e) {
      return json({ error: "サーバーでエラーだよ: " + (e?.message || e) }, 500);
    }
  },
};
