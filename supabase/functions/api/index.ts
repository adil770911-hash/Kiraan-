const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
}; if (text.startsWith("/start")) {
  const webAppUrl = "https://kiraan.onrender.com";

  // 1) Сообщение с web_app-кнопкой — открывает Mini App
  await tgSend(chatId,
    `🦅 <b>КЫРАААН</b>\n\nНажмите кнопку ниже, чтобы открыть приложение:`,
    {
      inline_keyboard: [[
        { text: "🦅 Открыть КЫРАААН", web_app: { url: webAppUrl } }
      ]]
    }
  );

  // 2) Отдельно — кнопка «Поделиться номером»
  await tgSend(chatId,
    `📱 Чтобы подтвердить номер, нажмите «Поделиться номером».`,
    kb
  );
  return { ok: true };
}
