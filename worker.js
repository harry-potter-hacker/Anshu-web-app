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

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function supabaseKey(env) {
  return env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || "";
}

function normalizeRole(val) {
  return String(val || "").trim().toLowerCase() === "admin" ? "admin" : "user";
}

async function fetchUserProfile(env, userId, email) {
  if (!env.SUPABASE_URL) return null;
  const apiKey = supabaseKey(env);
  if (!apiKey) return null;

  const base = env.SUPABASE_URL.replace(/\/+$/, "");
  const headers = {
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`,
  };

  for (const table of ["profiles", "users"]) {
    const query = userId
      ? `id=eq.${encodeURIComponent(userId)}`
      : `email=eq.${encodeURIComponent(String(email || "").toLowerCase())}`;
    const res = await fetch(`${base}/rest/v1/${table}?${query}&select=*&limit=1`, { headers });
    if (!res.ok) continue;
    const rows = await res.json().catch(() => []);
    if (Array.isArray(rows) && rows.length > 0) return rows[0];
  }
  return null;
}

async function verifySupabaseToken(token, env) {
  if (!token || !env.SUPABASE_URL) return null;
  const apiKey = supabaseKey(env);
  if (!apiKey) return null;

  const base = env.SUPABASE_URL.replace(/\/+$/, "");
  const res = await fetch(`${base}/auth/v1/user`, {
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: apiKey,
    },
  });
  if (!res.ok) return null;
  const user = await res.json().catch(() => null);
  if (!user?.id) return null;

  const profile = await fetchUserProfile(env, user.id, user.email);
  if (profile && profile.is_active === false) return null;

  const adminEnvEmail = String(env.ADMIN_EMAIL || "").trim().toLowerCase();
  const role = normalizeRole(
    profile?.role ||
      user.user_metadata?.role ||
      user.app_metadata?.role ||
      (adminEnvEmail && String(user.email || "").toLowerCase() === adminEnvEmail ? "admin" : "user")
  );

  return {
    id: user.id,
    email: String(user.email || "").toLowerCase(),
    role,
    profile,
  };
}

async function loadKeys(env) {
  if (env.STUDIO_KV) {
    const raw = await env.STUDIO_KV.get("fish_keys");
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      } catch {}
    }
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

async function triggerWorkflow(env, job) {
  if (!env.GITHUB_TOKEN) {
    return { ok: false, status: 0, error: "GITHUB_TOKEN missing" };
  }

  const repo = env.GITHUB_REPO || "harry-potter-hacker/Anshu-web-app";
  const workflow = env.GITHUB_WORKFLOW || "generate.yml";
  const ref = env.GITHUB_REF || "main";

  const res = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "audiostudio-worker",
      },
      body: JSON.stringify({
        ref,
        inputs: {
          job_id: String(job.id),
          episode_name: String(job.episode_name),
          voice: String(job.voice),
        },
      }),
    }
  );

  const errText = res.ok ? "" : await res.text().catch(() => "");
  return { ok: res.ok, status: res.status, error: errText };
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
  const text = String(message?.text || "").trim();

  if (chatId && env.TELEGRAM_BOT_TOKEN && text.startsWith("/start")) {
    const replyText = [
      "TEAM DORA AUDIO STUDIO",
      "",
      "Sign in to the portal with your account to create voice from a .txt file.",
      "",
      "Website: https://audiostudio.team-dora.workers.dev",
      "",
      `Your Telegram ID: ${chatId}`,
      "Share this ID with admin so your episodes can be delivered here.",
    ].join("\n");

    ctx.waitUntil(
      fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: replyText }),
      })
    );
  }

  return new Response("ok", { status: 200, headers: CORS_HEADERS });
}

async function handleLogin(request, env) {
  const body = await readJson(request);
  if (!body) return jsonResponse({ error: "Invalid JSON body" }, 400);

  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const requestedRole = normalizeRole(body.role);

  if (!email || !password) {
    return jsonResponse({ error: "Email and password are required" }, 400);
  }

  const base = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const apiKey = supabaseKey(env);
  if (!base || !apiKey) {
    return jsonResponse({ error: "SUPABASE_URL or Supabase key missing in Worker" }, 500);
  }

  const authRes = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: apiKey,
    },
    body: JSON.stringify({ email, password }),
  });

  const authData = await authRes.json().catch(() => ({}));
  if (!authRes.ok || !authData.access_token) {
    return jsonResponse(
      { error: authData.error_description || authData.msg || "Invalid email or password" },
      401
    );
  }

  const user = authData.user || {};
  const profile = await fetchUserProfile(env, user.id, email);
  if (profile && profile.is_active === false) {
    return jsonResponse({ error: "Account is inactive" }, 403);
  }

  const adminEnvEmail = String(env.ADMIN_EMAIL || "").trim().toLowerCase();
  const actualRole = normalizeRole(
    profile?.role ||
      user.user_metadata?.role ||
      user.app_metadata?.role ||
      (adminEnvEmail && email === adminEnvEmail ? "admin" : "user")
  );

  if (requestedRole === "admin" && actualRole !== "admin") {
    return jsonResponse({ error: "Admin access denied for this account" }, 403);
  }

  return jsonResponse({
    access_token: authData.access_token,
    role: actualRole,
    email,
    user_id: user.id || null,
  });
}

async function handleCreateUser(request, env) {
  const session = await verifySupabaseToken(getBearerToken(request), env);
  if (!session || session.role !== "admin") {
    return jsonResponse({ error: "Admin access required" }, 403);
  }

  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  const password = String(body?.password || "");
  const role = normalizeRole(body?.role);

  if (!email || password.length < 6) {
    return jsonResponse({ error: "Valid email and 6+ character password required" }, 400);
  }

  const base = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !serviceKey) {
    return jsonResponse({ error: "SUPABASE_SERVICE_ROLE_KEY missing in Worker" }, 500);
  }

  const res = await fetch(`${base}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
    },
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      user_metadata: { role },
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return jsonResponse({ error: data.msg || data.error_description || "Failed to create user" }, res.status);
  }

  return jsonResponse({ ok: true, id: data.id, email, role }, 201);
}

async function handleSetUserPassword(request, env) {
  const session = await verifySupabaseToken(getBearerToken(request), env);
  if (!session || session.role !== "admin") {
    return jsonResponse({ error: "Admin access required" }, 403);
  }

  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  const password = String(body?.password || "");

  if (!email || password.length < 6) {
    return jsonResponse({ error: "Valid email and 6+ character password required" }, 400);
  }

  const base = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !serviceKey) {
    return jsonResponse({ error: "SUPABASE_SERVICE_ROLE_KEY missing in Worker" }, 500);
  }

  const headers = {
    "Content-Type": "application/json",
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
  };

  const listRes = await fetch(`${base}/auth/v1/admin/users?page=1&per_page=1000`, { headers });
  const listData = await listRes.json().catch(() => ({}));
  const users = Array.isArray(listData?.users) ? listData.users : [];
  const target = users.find(u => String(u.email || "").toLowerCase() === email);
  if (!target?.id) {
    return jsonResponse({ error: "User not found in Supabase Auth" }, 404);
  }

  const updRes = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(target.id)}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ password }),
  });

  const updData = await updRes.json().catch(() => ({}));
  if (!updRes.ok) {
    return jsonResponse({ error: updData.msg || updData.error_description || "Password update failed" }, updRes.status);
  }

  return jsonResponse({ ok: true, email, id: target.id });
}

async function handleJobsPost(request, env, ctx) {
  const session = await verifySupabaseToken(getBearerToken(request), env);
  if (!session) return jsonResponse({ error: "Unauthorized" }, 401);

  const body = await readJson(request);
  const text = String(body?.text || "").trim();
  if (!text) return jsonResponse({ error: "Episode text is required" }, 400);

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
  const dispatch = await triggerWorkflow(env, job);
  if (!dispatch.ok) {
    job.log = `Queued (workflow trigger failed: ${dispatch.status || "no token"})`;
    ctx.waitUntil(saveJob(env, job));
  }

  return jsonResponse(
    {
      job_id: jobId,
      status: job.status,
      workflow_dispatched: dispatch.ok,
      workflow_status: dispatch.status,
      workflow_error: dispatch.error || undefined,
    },
    202
  );
}

async function handleJobsGet(request, env) {
  const session = await verifySupabaseToken(getBearerToken(request), env);
  if (!session) return jsonResponse({ error: "Unauthorized" }, 401);

  const url = new URL(request.url);
  const ids = String(url.searchParams.get("ids") || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);

  const jobs = [];
  for (const id of ids) {
    const job = await loadJob(env, id);
    if (job) jobs.push(job);
  }
  return jsonResponse({ jobs });
}

async function handleBulkKeys(request, env) {
  const session = await verifySupabaseToken(getBearerToken(request), env);
  if (!session || session.role !== "admin") {
    return jsonResponse({ error: "Admin access required" }, 403);
  }

  const body = await readJson(request);
  const rawLines = String(body?.keys_text || "")
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);

  if (!rawLines.length) return jsonResponse({ error: "No API keys provided" }, 400);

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
      label: `Key ...${secret.slice(-4)}`,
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
  const session = await verifySupabaseToken(getBearerToken(request), env);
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

async function handleListKeys(request, env) {
  const session = await verifySupabaseToken(getBearerToken(request), env);
  if (!session || session.role !== "admin") {
    return jsonResponse({ error: "Admin access required" }, 403);
  }
  const existing = await loadKeys(env);
  return jsonResponse({
    keys: existing.map(k => ({
      id: k.id,
      label: k.label,
      workers: k.workers,
      active: k.active,
      state: k.state,
    })),
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === "/api/telegram/webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env, ctx);
    }

    if (path === "/api/login" && request.method === "POST") {
      return handleLogin(request, env);
    }

    if (path === "/api/admin/users" && request.method === "POST") {
      return handleCreateUser(request, env);
    }

    if (path === "/api/admin/users/password" && request.method === "POST") {
      return handleSetUserPassword(request, env);
    }

    if (path === "/api/jobs" && request.method === "POST") {
      return handleJobsPost(request, env, ctx);
    }

    if (path === "/api/jobs" && request.method === "GET") {
      return handleJobsGet(request, env);
    }

    if (path === "/api/admin/keys" && request.method === "GET") {
      return handleListKeys(request, env);
    }

    if (path === "/api/admin/keys/bulk" && request.method === "POST") {
      return handleBulkKeys(request, env);
    }

    if (path === "/api/admin/keys/set-all-workers" && request.method === "POST") {
      return handleSetAllWorkers(request, env);
    }

    if (path.startsWith("/api/")) {
      return jsonResponse({ error: "Not Found" }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  },
};
