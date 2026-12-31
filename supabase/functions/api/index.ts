// supabase/functions/api/index.ts - FINAL
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
function json(data: any, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
function getProjUrl() {
  return Deno.env.get("PROJEC_URL") || Deno.env.get("PROJECT_URL") || "https://icmzhozwjrwjxwhwbjlt.supabase.co";
}
function getServiceKey() {
  return Deno.env.get("SUPABESE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SERVICE_ROLE_KEY") || "";
}
function getBotToken() { return Deno.env.get("BOT_TOKEN") || ""; }

async function verifyInitData(initData: string) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const checkString = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}=${v}`).join("\n");
  const token = getBotToken();
  if (!token) return null;
  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, enc.encode(token));
  const dataKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", dataKey, enc.encode(checkString));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex !== hash) return null;
  try { return JSON.parse(params.get("user") || "{}"); } catch { return null; }
}

async function tgSend(chatId: number, text: string, replyMarkup?: any) {
  const token = getBotToken();
  if (!token) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", reply_markup: replyMarkup }),
    });
  } catch (_) {}
}

async function handleUpdate(update: any) {
  const msg = update?.message;
  if (!msg) return;
  const chatId = msg.chat?.id;
  const tgId = msg.from?.id;
  const text = String(msg.text || "");
  const username = msg.from?.username || null;
  const firstName = msg.from?.first_name || "Клиент";
  if (!chatId || !tgId) return;
  const supabase = createClient(getProjUrl(), getServiceKey(), { auth: { persistSession: false } });

  if (msg.contact?.phone_number) {
    let phone = String(msg.contact.phone_number || "").replace(/\D/g, "");
    if (phone.startsWith("996")) phone = "+" + phone;
    else if (phone.length === 9) phone = "+996" + phone;
    else if (!phone.startsWith("+")) phone = "+" + phone;
    await supabase.from("users").upsert(
      { tg_id: tgId, username, first_name: firstName, phone, phone_verified_by_bot: true, updated_at: new Date().toISOString() },
      { onConflict: "tg_id" },
    );
    await tgSend(chatId, `✅ Номер <b>${phone}</b> подтверждён!\n\nВернитесь в Mini App и нажмите «Проверить доступ».`);
    return;
  }

  const kb = { keyboard: [[{ text: "📱 Поделиться номером", request_contact: true }]], resize_keyboard: true, one_time_keyboard: true };
  if (text.startsWith("/start")) {
    await tgSend(chatId, `🦅 Добро пожаловать в КЫРАААН!\n\nНажмите кнопку ниже, чтобы подтвердить номер и открыть приложение:`, kb);
    return;
  }
  await tgSend(chatId, `Нажмите «📱 Поделиться номером», чтобы подтвердить доступ к КЫРАААН.`, kb);
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean);
  let name = parts[parts.length - 1] || "";
  if (name === "api") name = "webhook";

  if (name === "webhook") {
    try { const update = await req.json(); await handleUpdate(update); }
    catch (e) { console.error("webhook error:", e); }
    return json({ ok: true });
  }

  let payload: any = {};
  if (req.method === "POST") { try { payload = await req.json(); } catch { payload = {}; } }
  const tgUser = await verifyInitData(payload.initData || "");
  const supabase = createClient(getProjUrl(), getServiceKey(), { auth: { persistSession: false } });
  const tgId = tgUser?.id ? String(tgUser.id) : String(payload?.user?.tg_id || "");
  const username = tgUser?.username || payload?.user?.username || "";

  try {
    if (name === "check-access") {
      if (!tgUser) return json({ ok: true, active: false, needs_phone: true, phone: null });
      try {
        const { data } = await supabase.from("users").select("phone, phone_verified_by_bot, is_blocked").eq("tg_id", Number(tgId) || 0).maybeSingle();
        if (data) {
          if (data.is_blocked) return json({ ok: false, active: false, needs_phone: false, phone: data.phone || null });
          if (!data.phone_verified_by_bot) return json({ ok: true, active: true, needs_phone: true, phone: data.phone || null });
          return json({ ok: true, active: true, needs_phone: false, phone: data.phone || null });
        }
        return json({ ok: true, active: true, needs_phone: true, phone: null });
      } catch { return json({ ok: true, active: true, needs_phone: true, phone: null }); }
    }
    if (name === "request-phone-verification") return json({ ok: true });
    if (name === "phone-status") {
      try {
        const { data } = await supabase.from("users").select("phone_verified_by_bot, phone").eq("tg_id", Number(tgId) || 0).maybeSingle();
        return json({ ok: true, phone_verified_by_bot: !!data?.phone_verified_by_bot, phone: data?.phone || null });
      } catch { return json({ ok: true, phone_verified_by_bot: false }); }
    }
    if (name === "catalog-list") return json({ ok: true, sections: [] });
    if (name === "board-list") {
      const board = payload.board || "pool";
      const serviceId = board === "pool" ? "pool_chat" : board === "taxi" ? "intercity_taxi" : board === "workers" ? "workers" : "board_ad";
      try {
        const { data, error } = await supabase.from("orders").select("*").eq("service_id", serviceId).order("created_at", { ascending: false }).limit(50);
        if (error) throw error;
        const items = (data || []).map((o: any) => ({ id: o.id, service_id: o.service_id, variant_id: o.variant_id, address: o.address, hunter: o.hunter, client_phone: o.client_phone, client_tg_id: o.client_tg_id, created_at: o.created_at }));
        return json({ ok: true, items });
      } catch { return json({ ok: true, items: [] }); }
    }
    if (name === "orders-create") {
      const { error, data } = await supabase.from("orders").insert({
        service_id: payload.service_id, variant_id: payload.variant_id || "standard",
        address: payload.address || "", hunter: payload.hunter || "HUNTER_01",
        client_tg_id: Number(tgId) || null, client_username: username,
        client_phone: payload.client_phone || payload?.user?.phone || null,
        status: "NEW", departure_at: payload.departure_at || null,
      }).select().single();
      if (error) { console.log("orders-create error", error); return json({ ok: true, id: "local_" + Date.now(), offline: true }); }
      return json({ ok: true, id: data.id });
    }
    if (name === "orders-my") {
      try {
        const { data } = await supabase.from("orders").select("*").eq("client_tg_id", Number(tgId) || 0).order("created_at", { ascending: false }).limit(50);
        return json({ ok: true, orders: data || [] });
      } catch { return json({ ok: true, orders: [] }); }
    }
    if (name === "orders-complete") { try { await supabase.from("orders").update({ status: "DONE" }).eq("id", payload.order_id); } catch {} return json({ ok: true }); }
    if (name === "orders-delete") { try { await supabase.from("orders").delete().eq("id", payload.order_id); } catch {} return json({ ok: true }); }
    return json({ error: "Unknown endpoint: " + name }, 404);
  } catch (e: any) { console.log("api error", e); return json({ error: e?.message || "Server error" }, 500); }
});
