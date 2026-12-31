import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

// --- ENV: читаем и опечатку, и правильное имя. || — пустая строка тоже считается отсутствующей ---
const SUPABASE_URL =
  Deno.env.get("PROJEC_URL") ||
  Deno.env.get("PROJECT_URL") ||
  Deno.env.get("SUPABASE_URL") || "";

const SERVICE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
  Deno.env.get("SUPABESE_SERVICE_ROLE_KEY") || "";

const BOT_TOKEN = Deno.env.get("BOT_TOKEN") || "";
const TG_WEBHOOK_SECRET = Deno.env.get("TG_WEBHOOK_SECRET") || "";

if (!SUPABASE_URL || !SERVICE_KEY || !BOT_TOKEN) {
  throw new Error("Missing env: PROJECT_URL / SUPABASE_SERVICE_ROLE_KEY / BOT_TOKEN");
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const AUTH_MAX_AGE = 86400;
const CODE_TTL_SEC = 60;
const PAGE_LIMIT = 100;
const CATALOG_LIMIT = 500;

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

const enc = new TextEncoder();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

async function hmac(keyBytes: Uint8Array, dataBytes: Uint8Array) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBytes));
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyInitData(initData: string) {
  if (!initData) return { ok: false, reason: "initData отсутствует" };
  if (!BOT_TOKEN) return { ok: false, reason: "BOT_TOKEN не задан" };

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return { ok: false, reason: "hash отсутствует" };

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate) return { ok: false, reason: "auth_date отсутствует" };
  if (Math.floor(Date.now() / 1000) - authDate > AUTH_MAX_AGE) {
    return { ok: false, reason: "initData просрочен" };
  }

  params.delete("hash");
  const keys = [...params.keys()].sort();
  const check = keys.map((k) => `${k}=${params.get(k)}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), enc.encode(BOT_TOKEN));
  const calc = hex(await hmac(secret, enc.encode(check)));

  if (!timingSafeEqual(calc.toLowerCase(), hash.toLowerCase())) {
    return { ok: false, reason: "подпись initData не совпала" };
  }

  let user: Record<string, any> = {};
  try { user = JSON.parse(params.get("user") || "{}"); } catch (_) {}
  return { ok: true, user };
}

async function getUserPhone(tgId: number) {
  const { data } = await supabase.from("users").select("phone, phone_verified_by_bot").eq("tg_id", tgId).maybeSingle();
  return data || null;
}

async function verifiedUser(body: Record<string, any>) {
  const v = await verifyInitData(String(body?.initData || ""));
  if (!v.ok) return { verified: false, reason: v.reason, tgId: null, phone: null, phoneVerified: false, username: null, firstName: null };

  const tgU = v.user || {};
  const tgId = Number(tgU.id || 0) || null;
  const username = tgU.username || null;
  const firstName = tgU.first_name || "Клиент";
  let phone: string | null = null;
  let phoneVerified = false;

  if (tgId) {
    const data = await getUserPhone(tgId);
    if (data?.phone && data?.phone_verified_by_bot) {
      phone = data.phone;
      phoneVerified = true;
    }
  }
  return { verified: true, tgId, phone, phoneVerified, username, firstName };
}

async function isBanned(tgId: number | null, phone: string | null) {
  if (tgId) {
    const { data } = await supabase.from("banned_users").select("tg_id").eq("tg_id", tgId).maybeSingle();
    if (data) return true;
  }
  if (phone) {
    const { data } = await supabase.from("banned_users").select("phone").eq("phone", phone).maybeSingle();
    if (data) return true;
  }
  return false;
}

async function log(tgId: number | null, phone: string | null, username: string | null, action: string, req: Request) {
  try {
    await supabase.from("access_logs").insert({
      tg_id: tgId, phone, username, action,
      ip: req.headers.get("x-forwarded-for") || "",
      user_agent: req.headers.get("user-agent") || "",
      created_at: new Date().toISOString(),
    });
  } catch (_) {}
}

const BOARDS: Record<string, string> = { workers: "workers", pool: "pool_chat", taxi: "intercity_taxi", ads: "board_ad" };
const ALLOWED_SERVICES = new Set(Object.values(BOARDS));

async function insertOrder(row: Record<string, any>) {
  let res = await supabase.from("orders").insert(row).select("*").single();
  let degraded = false;
  if (res.error && /column .* does not exist/i.test(res.error.message)) {
    console.warn("insertOrder fallback, schema mismatch:", res.error.message);
    degraded = true;
    const minimal = {
      service_id: row.service_id, address: row.address,
      variant_id: row.variant_id ?? null, status: row.status ?? "NEW",
      client_phone: row.client_phone ?? null,
      client_tg_id: row.client_tg_id ?? null,
      created_at: row.created_at ?? new Date().toISOString(),
    };
    res = await supabase.from("orders").insert(minimal).select("*").single();
  }
  return { res, degraded };
}

function normalizePhone(raw: string): string | null {
  let phone = String(raw || "").replace(/\D/g, "");
  phone = phone.replace(/^00/, "");
  if (phone.startsWith("996")) phone = "+" + phone;
  else if (phone.length === 9) phone = "+996" + phone;
  else if (phone.length === 10 && phone.startsWith("0")) phone = "+996" + phone.slice(1);
  else if (!phone.startsWith("+")) phone = "+" + phone;
  if (!/^\+\d{10,15}$/.test(phone)) return null;
  return phone;
}

async function tgSend(chatId: number, text: string, replyMarkup?: any) {
  if (!BOT_TOKEN) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", reply_markup: replyMarkup }),
    });
    if (!r.ok) console.warn("tgSend failed:", r.status, await r.text());
  } catch (e) {
    console.warn("tgSend error:", e);
  }
}

async function handleUpdate(update: any, req: Request) {
  const msg = update?.message;
  if (!msg) return { ok: true };
  const chatId = msg.chat?.id;
  const tgId = msg.from?.id;
  const text = String(msg.text || "");
  const username = msg.from?.username || null;
  const firstName = msg.from?.first_name || "Клиент";
  if (!chatId || !tgId) return { ok: true };

  if (msg.contact?.phone_number) {
    const phone = normalizePhone(msg.contact.phone_number);
    if (!phone) {
      await tgSend(chatId, `❌ Не удалось распознать номер. Попробуйте ещё раз.`);
      return { ok: false, error: "bad phone" };
    }

    await supabase.from("users").upsert(
      { tg_id: tgId, username, first_name: firstName, phone, phone_verified_by_bot: true, updated_at: new Date().toISOString() },
      { onConflict: "tg_id" },
    );
    await supabase.from("phone_verifications").update({ verified: true }).eq("tg_id", tgId);
    await log(tgId, phone, username, "phone_verified_by_bot", req);
    await tgSend(chatId, `✅ Номер <b>${phone}</b> подтверждён!\n\nВернитесь в Mini App и нажмите «Проверить доступ».`);
    return { ok: true };
  }

  const kb = { keyboard: [[{ text: "📱 Поделиться номером", request_contact: true }]], resize_keyboard: true, one_time_keyboard: true };

  if (text.startsWith("/start")) {
    await tgSend(chatId, `🦅 Добро пожаловать в КЫРАААН!\n\nНажмите кнопку ниже, чтобы подтвердить номер и открыть приложение:`, kb);
    return { ok: true };
  }

  await tgSend(chatId, `Нажмите «📱 Поделиться номером», чтобы подтвердить доступ к КЫРАААН.`, kb);
  return { ok: true };
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    const url = new URL(req.url);
    const seg = url.pathname.split("/").filter(Boolean).pop() || "";

    let body: Record<string, any> = {};
    if (req.method !== "GET") {
      const txt = await req.text();
      if (txt) { try { body = JSON.parse(txt); } catch (_) { body = {}; } }
    } else {
      body = Object.fromEntries(url.searchParams.entries());
    }

    if (seg === "webhook" || seg === "telegram") {
      const got = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!TG_WEBHOOK_SECRET || got !== TG_WEBHOOK_SECRET) {
        return json({ ok: false, error: "bad webhook secret" }, 401);
      }
      return json(await handleUpdate(body, req));
    }
    if (body.message) return json(await handleUpdate(body, req));

    let action = String(body.action || "").trim();
    if (!action || action === "api") action = seg;
    if (!action || action === "api") {
      return json({ ok: true, service: "KIRAAN API", routes: ["orders-create","orders-my","orders-complete","orders-delete","board-list","catalog-list","auth-telegram","request-phone-verification","phone-status","check-access","webhook"] });
    }

    const u = await verifiedUser(body);
    const PUBLIC = new Set(["request-phone-verification", "check-access", "auth-telegram"]);
    if (!u.verified && !PUBLIC.has(action)) return json({ ok: false, error: "Не подтверждён вход через Telegram (" + u.reason + ")" }, 401);
    if (u.verified && await isBanned(u.tgId, u.phone)) {
      await log(u.tgId, u.phone, u.username, `banned:${action}`, req);
      return json({ ok: false, error: "Доступ заблокирован. Обратитесь в поддержку." }, 403);
    }

    if (action === "catalog-list") {
      try {
        const { data, error } = await supabase.from("catalog").select("*").limit(CATALOG_LIMIT);
        if (!error && Array.isArray(data)) return json({ ok: true, sections: data });
      } catch (_) {}
      return json({ ok: true, sections: [] });
    }

    if (action === "orders-create") {
      const serviceId = String(body.service_id || "");
      if (!ALLOWED_SERVICES.has(serviceId)) return json({ ok: false, error: "bad service_id" }, 400);
      const address = String(body.address ?? "").slice(0, 500);
      const row: Record<string, any> = {
        service_id: serviceId,
        hunter: null,
        address,
        variant_id: body.variant_id ? String(body.variant_id).slice(0, 100) : null,
        status: "NEW",
        client_phone: u.phone,
        client_tg_id: u.tgId,
        created_at: new Date().toISOString(),
      };
      if (body.departure_at) row.departure_at = body.departure_at;
      const { res, degraded } = await insertOrder(row);
      if (res.error) return json({ ok: false, error: `DB insert error: ${res.error.message}` }, 500);
      return json({ ok: true, id: res.data?.id ?? null, order: res.data ?? row, ...(degraded ? { warning: "degraded insert" } : {}) });
    }

    if (action === "orders-my") {
      const limit = Math.min(Number(body.limit) || 50, 100);
      let q = supabase.from("orders").select("*").order("created_at", { ascending: false }).limit(limit);
      if (u.tgId) q = q.eq("client_tg_id", u.tgId);
      else if (u.phone && u.phoneVerified) q = q.eq("client_phone", u.phone);
      else return json({ ok: true, orders: [] });
      const { data, error } = await q;
      if (error) return json({ ok: true, orders: [], warning: error.message });
      return json({ ok: true, orders: data || [] });
    }

    if (action === "orders-complete") {
      if (!body.order_id) return json({ ok: false, error: "order_id required" }, 400);
      if (!u.tgId) return json({ ok: false, error: "unauthorized" }, 401);
      const { data: existing } = await supabase.from("orders").select("id, status").eq("id", body.order_id).eq("client_tg_id", u.tgId).maybeSingle();
      if (!existing) return json({ ok: false, error: "order not found" }, 404);
      if (existing.status === "DONE") return json({ ok: false, error: "already done" }, 409);
      const { data, error } = await supabase.from("orders")
        .update({ status: "DONE", completed_at: new Date().toISOString() })
        .eq("id", body.order_id)
        .eq("client_tg_id", u.tgId)
        .select("*").single();
      if (error) return json({ ok: false, error: error.message }, 500);
      return json({ ok: true, order: data });
    }

    if (action === "orders-delete") {
      if (!body.order_id) return json({ ok: false, error: "order_id required" }, 400);
      if (!u.tgId) return json({ ok: false, error: "unauthorized" }, 401);
      const { data: existing } = await supabase.from("orders").select("id, status").eq("id", body.order_id).eq("client_tg_id", u.tgId).maybeSingle();
      if (!existing) return json({ ok: false, error: "order not found" }, 404);
      if (existing.status !== "NEW") return json({ ok: false, error: "cannot delete non-NEW order" }, 409);
      const { error } = await supabase.from("orders").delete().eq("id", body.order_id).eq("client_tg_id", u.tgId);
      if (error) return json({ ok: false, error: error.message }, 500);
      return json({ ok: true });
    }

    if (action === "board-list") {
      const board = String(body.board || "");
      const serviceId = BOARDS[board] || "";
      if (!serviceId) return json({ ok: true, items: [] });
      const offset = Math.max(Number(body.offset) || 0, 0);
      const limit = Math.min(Number(body.limit) || PAGE_LIMIT, PAGE_LIMIT);
      let q = supabase.from("orders").select("id, service_id, address, variant_id, status, hunter, departure_at, created_at, completed_at").eq("service_id", serviceId)
        .order("created_at", { ascending: false }).range(offset, offset + limit - 1);
      if (board === "ads" && body.filter) q = q.eq("variant_id", body.filter);
      const { data, error } = await q;
      if (error) return json({ ok: true, items: [], warning: error.message });
      return json({ ok: true, items: data || [], offset, limit });
    }

    if (action === "auth-telegram") {
      if (!u.verified || !u.tgId) return json({ ok: true, phone: null, verified: false });
      if (await isBanned(u.tgId, u.phone)) return json({ ok: false, error: "Доступ заблокирован" }, 403);
      const data = await getUserPhone(u.tgId);
      return json({ ok: true, phone: data?.phone || null, verified: !!(data?.phone && data?.phone_verified_by_bot) });
    }

    if (action === "request-phone-verification") {
      if (!u.verified || !u.tgId) return json({ ok: false, error: "Откройте через Telegram" }, 401);
      const { data: last } = await supabase.from("phone_verifications").select("created_at").eq("tg_id", u.tgId).maybeSingle();
      if (last?.created_at) {
        const age = (Date.now() - new Date(last.created_at).getTime()) / 1000;
        if (age < CODE_TTL_SEC) return json({ ok: false, error: "Подождите минуту перед повторным запросом" }, 429);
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
      if (!u.verified || !u.tgId) return json({ ok: true, phone_verified_by_bot: false });
      const data = await getUserPhone(u.tgId);
      const ok = !!(data?.phone && data?.phone_verified_by_bot);
      return json({ ok: true, phone_verified_by_bot: ok, phone: ok ? data.phone : null });
    }

    if (action === "check-access") {
      if (!u.verified || !u.tgId) return json({ ok: false, needs_phone: true, error: "Не подтверждён Telegram" }, 401);
      if (await isBanned(u.tgId, u.phone)) return json({ ok: false, error: "Доступ заблокирован" }, 403);
      const data = await getUserPhone(u.tgId);
      const hasPhone = !!(data?.phone && data?.phone_verified_by_bot);
      return json({ ok: true, active: hasPhone, plan: "free", user_id: u.tgId, phone: hasPhone ? data.phone : null, needs_phone: !hasPhone, needs_subscribe: false });
    }

    return json({ ok: false, error: `Unknown action: ${action}` }, 404);
  } catch (e) {
    console.error("Fatal API error:", e);
    return json({ ok: false, error: "Internal error" }, 500);
  }
});
