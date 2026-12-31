hereimport { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

// ---------- ENV (с явной проверкой) ----------
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const BOT_TOKEN    = Deno.env.get("BOT_TOKEN");

if (!SUPABASE_URL) throw new Error("Secret SUPABASE_URL is not set");
if (!SERVICE_KEY)  throw new Error("Secret SUPABASE_SERVICE_ROLE_KEY is not set");
if (!BOT_TOKEN)    throw new Error("Secret BOT_TOKEN is not set");

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false },
});

// ---------- CORS ----------
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// ---------- Telegram initData verify ----------
const enc = new TextEncoder();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

async function hmac(keyBytes: Uint8Array, dataBytes: Uint8Array) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBytes));
}

async function verifyInitData(initData: string) {
  if (!initData) return { ok: false, reason: "initData отсутствует" };

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return { ok: false, reason: "hash отсутствует" };

  params.delete("hash");
  const keys = [...params.keys()].sort();
  const check = keys.map((k) => `${k}=${params.get(k)}`).join("\n");

  const secret = await hmac(enc.encode("WebAppData"), enc.encode(BOT_TOKEN));
  const calc = hex(await hmac(secret, enc.encode(check)));

  if (calc !== hash) return { ok: false, reason: "подпись initData не совпала" };

  const authDate = Number(params.get("auth_date") || 0);
  if (authDate && Math.floor(Date.now() / 1000) - authDate > 86400) {
    return { ok: false, reason: "initData просрочен" };
  }

  let user: Record<string, any> = {};
  try { user = JSON.parse(params.get("user") || "{}"); } catch (_) {}
  return { ok: true, user };
}

async function verifiedUser(body: Record<string, any>) {
  const v = await verifyInitData(String(body?.initData || ""));
  if (!v.ok) {
    return { verified: false, reason: v.reason, tgId: null, phone: null, username: null, firstName: null };
  }

  const tgU = v.user || {};
  const tgId = Number(tgU.id || 0) || null;
  const username = tgU.username || null;
  const firstName = tgU.first_name || "Клиент";
  let phone: string | null = null;

  if (tgId) {
    const { data } = await supabase
      .from("users")
      .select("phone, phone_verified_by_bot")
      .eq("tg_id", tgId)
      .maybeSingle();
    if (data?.phone && data?.phone_verified_by_bot) phone = data.phone;
  }
  return { verified: true, tgId, phone, username, firstName };
}

// ---------- Ban check ----------
async function isBanned(tgId: number | null, phone: string | null) {
  if (tgId) {
    const { data } = await supabase
      .from("banned_users").select("tg_id").eq("tg_id", tgId).maybeSingle();
    if (data) return true;
  }
  if (phone && phone.trim() !== "") {
    const { data } = await supabase
      .from("banned_users").select("phone").eq("phone", phone.trim()).maybeSingle();
    if (data) return true;
  }
  return false;
}

// ---------- Access log (реальный req прокидывается) ----------
async function log(
  tgId: number | null,
  phone: string | null,
  username: string | null,
  action: string,
  req: Request | null,
) {
  try {
    await supabase.from("access_logs").insert({
      tg_id: tgId,
      phone,
      username,
      action,
      ip: req?.headers.get("x-forwarded-for") || "",
      user_agent: req?.headers.get("user-agent") || "",
      created_at: new Date().toISOString(),
    });
  } catch (_) {}
}

// ---------- Order insert с фолбэком ----------
const BOARD_MAP: Record<string, string> = {
  workers: "workers",
  pool: "pool_chat",
  taxi: "intercity_taxi",
  ads: "board_ad",
};

async function insertOrder(row: Record<string, any>) {
  let res = await supabase.from("orders").insert(row).select("*").single();
  if (res.error && /column .* does not exist/i.test(res.error.message)) {
    const minimal = {
      service_id: row.service_id,
      address: row.address,
      variant_id: row.variant_id ?? null,
      status: row.status ?? "NEW",
      created_at: row.created_at ?? new Date().toISOString(),
    };
    res = await supabase.from("orders").insert(minimal).select("*").single();
  }
  return res;
}

// ---------- Telegram send ----------
async function tgSend(chatId: number, text: string, replyMarkup?: any) {
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      }),
    });
  } catch (_) {}
}

// ---------- Telegram webhook handler ----------
async function handleUpdate(update: any, req: Request) {
  const msg = update?.message;
  if (!msg) return { ok: true };
  const chatId = msg.chat?.id;
  const tgId = msg.from?.id;
  const text = String(msg.text || "");
  const username = msg.from?.username || null;
  const firstName = msg.from?.first_name || "Клиент";
  if (!chatId || !tgId) return { ok: true };

  // Пользователь поделился контактом
  if (msg.contact?.phone_number) {
    let phone = String(msg.contact.phone_number || "").replace(/\D/g, "");
    if (phone.startsWith("996")) phone = "+" + phone;
    else if (phone.length === 9) phone = "+996" + phone;
    else if (!phone.startsWith("+")) phone = "+" + phone;

    await supabase.from("users").upsert(
      {
        tg_id: tgId,
        username,
        first_name: firstName,
        phone,
        phone_verified_by_bot: true,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "tg_id" },
    );

    await supabase.from("phone_verifications").update({ verified: true }).eq("tg_id", tgId);

    // Реальный req прокидывается — IP/UA попадут в лог
    await log(tgId, phone, username, "phone_verified_by_bot", req);

    await tgSend(
      chatId,
      `✅ Номер <b>${phone}</b> подтверждён!\n\nВернитесь в Mini App и нажмите «Проверить доступ».`,
    );
    return { ok: true };
  }

  const kb = {
    keyboard: [[{ text: "📱 Поделиться номером", request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  };

  if (text.startsWith("/start")) {
    await tgSend(
      chatId,
      `🦅 Добро пожаловать в КЫРАААН!\n\nНажмите кнопку ниже, чтобы подтвердить номер и открыть приложение:`,
      kb,
    );
    return { ok: true };
  }

  await tgSend(
    chatId,
    `Нажмите «📱 Поделиться номером», чтобы подтвердить доступ к КЫРАААН.`,
    kb,
  );
  return { ok: true };
}

// ---------- СЕРВЕР ----------
serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    const url = new URL(req.url);
    const seg = url.pathname.split("/").filter(Boolean).pop() || "";

    let body: Record<string, any> = {};
    if (req.method !== "GET") {
      const txt = await req.text();
      if (txt) {
        try { body = JSON.parse(txt); } catch (_) { body = {}; }
      }
    } else {
      body = Object.fromEntries(url.searchParams.entries());
    }

    // Telegram webhook (update приходит напрямую)
    if (body.message || body.callback_query || body.edited_message) {
      return json(await handleUpdate(body, req));
    }
    if (seg === "webhook" || seg === "telegram") {
      return json(await handleUpdate(body, req));
    }

    // Роутинг action
    let action = String(body.action || "").trim();
    if (!action || action === "api") action = seg;
    if (!action || action === "api") {
      return json({
        ok: true,
        service: "KIRAAN API",
        routes: [
          "orders-create",
          "orders-my",
          "orders-complete",
          "orders-delete",
          "board-list",
          "catalog-list",
          "auth-telegram",
          "request-phone-verification",
          "phone-status",
          "check-access",
          "webhook",
        ],
      });
    }

    // Проверка пользователя
    const u = await verifiedUser(body);
    const PUBLIC = new Set(["request-phone-verification", "check-access", "auth-telegram"]);
    if (!u.verified && !PUBLIC.has(action)) {
      return json(
        { ok: false, error: "Не подтверждён вход через Telegram (" + u.reason + ")" },
        401,
      );
    }

    if (u.verified && (await isBanned(u.tgId, u.phone))) {
      await log(u.tgId, u.phone, u.username, `banned:${action}`, req);
      return json({ ok: false, error: "Доступ заблокирован. Обратитесь в поддержку." }, 403);
    }

    // ---------- ROUTES ----------

    if (action === "catalog-list") {
      try {
        const { data, error } = await supabase.from("catalog").select("*").limit(500);
        if (!error && Array.isArray(data)) return json({ ok: true, sections: data });
      } catch (_) {}
      return json({ ok: true, sections: [] });
    }

    if (action === "orders-create") {
      const row: Record<string, any> = {
        service_id: body.service_id || "unknown",
        hunter: body.hunter ?? null,
        address: body.address ?? "",
        variant_id: body.variant_id ?? null,
        status: "NEW",
        client_phone: u.phone,
        client_tg_id: u.tgId,
        created_at: new Date().toISOString(),
      };
      if (body.departure_at) row.departure_at = body.departure_at;

      const { data, error } = await insertOrder(row);
      if (error) return json({ ok: false, error: `DB insert error: ${error.message}` }, 500);
      return json({ ok: true, id: data?.id ?? null, order: data ?? row });
    }

    if (action === "orders-my") {
      const limit = Math.min(Number(body.limit) || 50, 100);
      let q = supabase
        .from("orders").select("*")
        .order("created_at", { ascending: false })
        .limit(limit);
      if (u.tgId) q = q.eq("client_tg_id", u.tgId);
      else if (u.phone) q = q.eq("client_phone", u.phone);
      else return json({ ok: true, orders: [] });

      const { data, error } = await q;
      if (error) return json({ ok: true, orders: [], warning: error.message });
      return json({ ok: true, orders: data || [] });
    }

    if (action === "orders-complete") {
      if (!body.order_id) return json({ ok: false, error: "order_id required" }, 400);

      // Пробуем по tgId
      let res = await supabase
        .from("orders")
        .update({ status: "DONE", completed_at: new Date().toISOString() })
        .eq("id", body.order_id)
        .eq("client_tg_id", u.tgId)
        .select("*").single();

      // Фолбэк по phone (легаси-заказы без client_tg_id)
      if (res.error && u.phone) {
        res = await supabase
          .from("orders")
          .update({ status: "DONE", completed_at: new Date().toISOString() })
          .eq("id", body.order_id)
          .eq("client_phone", u.phone)
          .select("*").single();
      }

      if (res.error) return json({ ok: false, error: res.error.message }, 500);
      return json({ ok: true, order: res.data });
    }

    if (action === "orders-delete") {
      if (!body.order_id) return json({ ok: false, error: "order_id required" }, 400);

      let res = await supabase
        .from("orders").delete()
        .eq("id", body.order_id)
        .eq("client_tg_id", u.tgId);

      // Фолбэк по phone
      if ((!res.error) && u.phone) {
        // Проверим: если по tgId ничего не удалилось — пробуем по phone
        const { data: check } = await supabase
          .from("orders").select("id").eq("id", body.order_id).maybeSingle();
        if (check) {
          res = await supabase
            .from("orders").delete()
            .eq("id", body.order_id)
            .eq("client_phone", u.phone);
        }
      }

      if (res.error) return json({ ok: false, error: res.error.message }, 500);
      return json({ ok: true });
    }

    if (action === "board-list") {
      const board = String(body.board || "");
      const serviceId = BOARD_MAP[board] || board;
      if (!serviceId) return json({ ok: true, items: [] });

      let q = supabase
        .from("orders")
        .select("id, service_id, address, variant_id, status, hunter, departure_at, created_at, completed_at")
        .eq("service_id", serviceId)
        .order("created_at", { ascending: false })
        .limit(100);

      if (serviceId === "board_ad" && body.filter) {
        q = q.eq("variant_id", body.filter);
      }

      const { data, error } = await q;
      if (error) return json({ ok: true, items: [], warning: error.message });
      return json({ ok: true, items: data || [] });
    }

    if (action === "auth-telegram") {
      if (!u.verified || !u.tgId) {
        return json({ ok: true, phone: null, verified: false });
      }
      const { data } = await supabase
        .from("users").select("phone, phone_verified_by_bot, is_banned")
        .eq("tg_id", u.tgId).maybeSingle();
      if (data?.is_banned) return json({ ok: false, error: "Доступ заблокирован" }, 403);
      return json({
        ok: true,
        phone: data?.phone || null,
        verified: !!(data?.phone && data?.phone_verified_by_bot),
      });
    }

    if (action === "request-phone-verification") {
      if (!u.verified || !u.tgId) {
        return json({ ok: false, error: "Откройте через Telegram" }, 401);
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      await supabase.from("phone_verifications").upsert(
        { tg_id: u.tgId, code, created_at: new Date().toISOString(), verified: false },
        { onConflict: "tg_id" },
      );
      await tgSend(u.tgId, `🔐 Ваш код для КЫРАААН: <b>${code}</b>\n\nНикому не передавайте его.`);
      return json({ ok: true });
    }

    if (action === "phone-status") {
      if (!u.verified || !u.tgId) {
        return json({ ok: true, phone_verified_by_bot: false });
      }
      const { data } = await supabase
        .from("users").select("phone, phone_verified_by_bot")
        .eq("tg_id", u.tgId).maybeSingle();
      const ok = !!(data?.phone && data?.phone_verified_by_bot);
      return json({ ok: true, phone_verified_by_bot: ok, phone: ok ? data.phone : null });
    }

    // check-access: возвращает 200 даже при неподтверждённом юзере (Mini App не должен ловить 401)
    if (action === "check-access") {
      if (!u.verified || !u.tgId) {
        return json({
          ok: true,
          active: false,
          plan: "free",
          user_id: null,
          phone: null,
          needs_phone: true,
          needs_subscribe: false,
          reason: u.reason || "Не подтверждён Telegram",
        });
      }
      if (await isBanned(u.tgId, u.phone)) {
        return json({ ok: false, error: "Доступ заблокирован" }, 403);
      }
      const { data } = await supabase
        .from("users").select("phone, phone_verified_by_bot")
        .eq("tg_id", u.tgId).maybeSingle();
      const hasPhone = !!(data?.phone && data?.phone_verified_by_bot);
      return json({
        ok: true,
        active: hasPhone,
        plan: "free",
        user_id: u.tgId,
        phone: hasPhone ? data.phone : null,
        needs_phone: !hasPhone,
        needs_subscribe: false,
      });
    }

    return json({ ok: false, error: `Unknown action: ${action}` }, 404);
  } catch (e) {
    console.error("Fatal API error:", e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      500,
    );
  }
});
