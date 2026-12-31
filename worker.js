const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Telegram-Bot-Api-Secret-Token",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Telegram Webhook (fixes the earlier 404 on /api/telegram/webhook)
    if (url.pathname === "/api/telegram/webhook" && request.method === "POST") {
      const update = await request.json().catch(() => null);
      if (update?.message?.chat?.id && env.TELEGRAM_BOT_TOKEN) {
        const chatId = update.message.chat.id;
        const text = update.message.text || "";
        if (text.startsWith("/start")) {
          const reply =
            "TEAM DORA AUDIO STUDIO\n\n" +
            "Website: https://audiostudio.team-dora.workers.dev\n" +
            `Your Telegram ID: ${chatId}`;
          ctx.waitUntil(
            fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: chatId, text: reply }),
            })
          );
        }
      }
      return new Response("ok", { status: 200, headers: CORS_HEADERS });
    }

    // Existing API routes ko apne auth + DB/KV logic se jodo
    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Wire this route to your auth/DB handler" }, 501);
    }

    // Static assets (index.html)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  },
};
