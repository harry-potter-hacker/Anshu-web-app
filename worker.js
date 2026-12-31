const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Telegram-Bot-Api-Secret-Token",
};

const MEM_STORE = {
  keys: [],
  jobs: new Map(),
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function getBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function parseToken(token) {
  if (!token) return null;
  try {
    const decoded = atob(token);
    const parts = decoded.split(":");
    if (parts.length < 2) return null;
    const role = parts[0];
    const email = parts.slice(1, -1).join(":") || parts[1];
    if (role !== "admin" && role !== "user") return null;
    return { role, email };
  } catch {
    return null;
  }
}

function makeToken(role, email) {
  return btoa(`${role}:${email}:${Date.now()}`);
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function loadKeys(env) {
  if (env.STUDIO_KV) {
    const raw = await env.STUDIO_KV.get("fish_keys");
    if (raw) {
      try {
        return JSON.parse(raw);
      } catch {
        return [];
      }
    }
    return [];
  }
  return MEM_STORE.keys;
}

async function saveKeys(env, keys) {
  MEM_STORE.keys = keys;
  if (env.STUDIO_KV) {
    await env.STUDIO_KV.put("fish_keys", JSON.stringify(keys));
  }
}

async function loadJob(env, id) {
  if (env.STUDIO_KV) {
    const raw = await env.STUDIO_KV.get(`job:${id}`);
    return raw ? JSON.parse(raw) : null;
  }
  return MEM_STORE.jobs.get(id) || null;
}

async function saveJob(env, job) {
  MEM_STORE.jobs.set(job.id, job);
  if (env.STUDIO_KV) {
    await env.STUDIO_KV.put(`job:${job.id}`, JSON.stringify(job), { expirationTtl: 86400 });
  }
}

async function handleTelegramWebhook(request, env, ctx) {
  if (env.TELEGRAM_WEBHOOK_SECRET) {
    const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (headerSecret !== env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });
    }
  }

  const update = await readJson(request);
  const message = update?.message || update?.edited_message;
  const chatId = message?.chat?.id;
  const text = (message?.text || "").trim();

  if (chatId && env.TELEGRAM_BOT_TOKEN && text.startsWith("/start")) {
    const replyText = [
      "🎵 TEAM DORA AUDIO STUDIO",
      "",
      "Sign in to the portal with your account, to create a voice from .txt file.",
      "",
      "🌐 Website: https://audiostudio.team-dora.workers.dev",
      "",
      `Your Telegram ID: ${chatId}`,
      "Share this ID with admin so your episodes can be delivered here.",
    ].join("\n");

    ctx.waitUntil(
      fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: replyText,
        }),
      })
    );
  }

  return new Response("ok", { status: 200, headers: CORS_HEADERS });
}

async function handleLogin(request, env) {
  const body = await readJson(request);
  if (!body) {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const requestedRole = body.role === "admin" ? "admin" : "user";

  if (!email || !password) {
    return jsonResponse({ error: "Email and password are required" }, 400);
  }

  const adminEmail = String(env.ADMIN_EMAIL || "").trim().toLowerCase();
  const adminPassword = String(env.ADMIN_PASSWORD || "");

  if (requestedRole === "admin") {
    if (!adminEmail || !adminPassword) {
      return jsonResponse({ error: "Admin credentials not configured in Worker secrets" }, 500);
    }
    if (email !== adminEmail || password !== adminPassword) {
      return jsonResponse({ error: "Invalid admin credentials" }, 401);
    }
    return jsonResponse({
      access_token: makeToken("admin", email),
      role: "admin",
      email,
    });
  }

  const userEmail = String(env.USER_EMAIL || "").trim().toLowerCase();
  const userPassword = String(env.USER_PASSWORD || "");

  if (userEmail && userPassword) {
    if (email !== userEmail || password !== userPassword) {
      return jsonResponse({ error: "Invalid user credentials" }, 401);
    }
  }

  return jsonResponse({
    access_token: makeToken("user", email),
    role: "user",
    email,
  });
}

async function handleJobsPost(request, env) {
  const session = parseToken(getBearerToken(request));
  if (!session) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const body = await readJson(request);
  const text = String(body?.text || "").trim();
  if (!text) {
    return jsonResponse({ error: "Episode text is required" }, 400);
  }

  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const totalChunks = Math.max(1, Math.ceil(text.length / 500));
  const job = {
    id: jobId,
    owner: session.email,
    episode_name: String(body?.episode_name || "Episode.txt"),
    voice: String(body?.voice || "hindi_male"),
    status: "queued",
    progress: 0,
    completed_chunks: 0,
    total_chunks: totalChunks,
    log: "Queued for processing",
    created_at: new Date().toISOString(),
  };

  await saveJob(env, job);
  return jsonResponse({ job_id: jobId, status: job.status }, 202);
}

async function handleJobsGet(request, env) {
  const session = parseToken(getBearerToken(request));
  if (!session) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const url = new URL(request.url);
  const idsParam = String(url.searchParams.get("ids") || "");
  const ids = idsParam.split(",").map(s => s.trim()).filter(Boolean);

  const jobs = [];
  for (const id of ids) {
    const job = await loadJob(env, id);
    if (job) jobs.push(job);
  }
  return jsonResponse({ jobs });
}

async function handleBulkKeys(request, env) {
  const session = parseToken(getBearerToken(request));
  if (!session || session.role !== "admin") {
    return jsonResponse({ error: "Admin access required" }, 403);
  }

  const body = await readJson(request);
  const rawLines = String(body?.keys_text || "")
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);

  if (!rawLines.length) {
    return jsonResponse({ error: "No API keys provided" }, 400);
  }

  const workersPerKey = Math.max(1, Math.min(8, Number(body?.workers_per_key) || 2));
  const active = Boolean(body?.active ?? true);

  const existing = await loadKeys(env);
  const seen = new Set(existing.map(k => k.secret).filter(Boolean));
  let added = 0;
  let skippedDuplicates = 0;

  for (const secret of rawLines) {
    if (seen.has(secret)) {
      skippedDuplicates++;
      continue;
    }
    seen.add(secret);
    existing.push({
      id: `key_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: `Key · ...${secret.slice(-4)}`,
      secret,
      workers: workersPerKey,
      active,
      state: active ? "healthy" : "disabled",
    });
    added++;
  }

  await saveKeys(env, existing);
  return jsonResponse({
    ok: true,
    added,
    skipped_duplicates: skippedDuplicates,
    total_keys: existing.length,
  });
}

async function handleSetAllWorkers(request, env) {
  const session = parseToken(getBearerToken(request));
  if (!session || session.role !== "admin") {
    return jsonResponse({ error: "Admin access required" }, 403);
  }

  const body = await readJson(request);
  const workersPerKey = Math.max(1, Math.min(8, Number(body?.workers_per_key) || 2));

  const existing = await loadKeys(env);
  const updated = existing.map(k => ({ ...k, workers: workersPerKey }));
  await saveKeys(env, updated);

  return jsonResponse({
    ok: true,
    workers_per_key: workersPerKey,
    updated_count: updated.length,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/api/telegram/webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env, ctx);
    }

    if (url.pathname === "/api/login" && request.method === "POST") {
      return handleLogin(request, env);
    }

    if (url.pathname === "/api/jobs" && request.method === "POST") {
      return handleJobsPost(request, env);
    }

    if (url.pathname === "/api/jobs" && request.method === "GET") {
      return handleJobsGet(request, env);
    }

    if (url.pathname === "/api/admin/keys/bulk" && request.method === "POST") {
      return handleBulkKeys(request, env);
    }

    if (url.pathname === "/api/admin/keys/set-all-workers" && request.method === "POST") {
      return handleSetAllWorkers(request, env);
    }

    if (url.pathname.startsWith("/api/")) {
      return jsonResponse({ error: "Not Found" }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  },
};
