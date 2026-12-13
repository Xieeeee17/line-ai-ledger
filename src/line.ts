import {
  handleMessage,
  handleQuickExpenseDatePostback,
  recordUnansweredQuestion,
} from "./expenses.ts";
import type {
  Env,
  LineFlexButtonComponent,
  LineFlexBoxComponent,
  LineFlexMessage,
  LineMessage,
  LineReply,
  LineTextMessage,
  LineWebhookEvent,
} from "./shared.ts";

/**
 * 依序處理 LINE 傳來的事件。序列執行可保留同一使用者對話狀態的更新順序；
 * 白名單檢查與事件去重則避免未授權或重送事件觸發資料操作。
 */
export async function processEvents(events: LineWebhookEvent[], env: Env): Promise<void> {
  for (const event of events) {
    const messageText =
      event.message?.type === "text" ? event.message.text?.trim() : undefined;
    const isQuickExpenseDatePostback = event.postback?.data === "quick-expense-date";
    if ((!messageText && !isQuickExpenseDatePostback) || !event.replyToken) {
      continue;
    }

    // 限定單一已設定的 LINE 使用者，其他來源不會進入記帳或資料查詢流程。
    const userId = event.source?.userId;
    if (!userId || userId !== env.LINE_ALLOWED_USER_ID) {
      continue;
    }

    const eventId = event.webhookEventId;
    if (eventId) {
      // 以資料表唯一鍵原子地「認領」事件；重送事件插入失敗時直接略過。
      const claim = await env.DB.prepare("INSERT OR IGNORE INTO processed_line_events (event_id) VALUES (?)")
        .bind(eventId)
        .run();
      if (claim.meta.changes === 0) {
        continue;
      }
    }

    try {
      const reply = messageText
        ? await handleMessage(messageText, userId, env)
        : await handleQuickExpenseDatePostback(event.postback?.params?.date, userId, env);
      if (reply !== null) {
        await replyToLine(event.replyToken, reply, env.LINE_CHANNEL_ACCESS_TOKEN);
      }
    } catch (error) {
      console.error("LINE message processing failed", error);
      try {
        // 業務處理失敗時送出固定訊息；若連回覆都失敗，刪除認領紀錄讓 LINE 重送時可重試。
        await replyToLine(
          event.replyToken,
          "目前無法處理這則訊息，請稍後再試。",
          env.LINE_CHANNEL_ACCESS_TOKEN,
        );
      } catch (replyError) {
        if (eventId) {
          await env.DB.prepare("DELETE FROM processed_line_events WHERE event_id = ?")
            .bind(eventId)
            .run();
        }
        throw replyError;
      }
      const unansweredText =
        messageText ?? `LINE 日期選擇操作：${event.postback?.params?.date ?? "未提供日期"}`;
      // 僅保存未能處理的原始問題與時間，供管理者檢視；不記錄一般聊天內容。
      await recordUnansweredQuestion(unansweredText, env);
    }
  }
}

export async function replyToLine(replyToken: string, reply: LineReply, accessToken: string): Promise<void> {
  const fallbackText = "目前無法產生回覆，請稍後再試。";
  let messages: LineMessage[];

  if (typeof reply === "string") {
    const text = reply.trim().slice(0, 5000);
    messages = [textMessageToFlex({ type: "text", text: text || fallbackText })];
  } else {
    const normalized: LineMessage[] = [];
    for (const message of reply) {
      if (message.type === "text") {
        const text = message.text.trim().slice(0, 5000);
        if (text) normalized.push(textMessageToFlex({ ...message, text }));
      } else {
        normalized.push(flexMessageWithFooterButtons(message));
      }
    }
    messages = normalized.length > 0
      ? normalized
      : [textMessageToFlex({ type: "text", text: fallbackText })];
  }

  const response = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ replyToken, messages }),
  });

  if (!response.ok) {
    console.error("LINE reply failed", response.status, await response.text());
    throw new Error(`LINE reply failed with status ${response.status}`);
  }
}

function textMessageToFlex(message: LineTextMessage): LineFlexMessage {
  const text = message.text || "目前無法產生回覆，請稍後再試。";
  return {
    type: "flex",
    altText: text.slice(0, 1500),
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        paddingAll: "lg",
        backgroundColor: "#ffffff",
        contents: [
          { type: "text", text: "Ledger", size: "xs", weight: "bold", color: "#176b58" },
          { type: "separator", margin: "sm", color: "#e4eee9" },
          { type: "text", text, size: "md", color: "#25332e", wrap: true },
        ],
      },
      ...(message.quickReply?.items.length
        ? { footer: quickReplyItemsToFooter(message.quickReply.items) }
        : {}),
    },
  };
}

function flexMessageWithFooterButtons(message: LineFlexMessage): LineFlexMessage {
  const items = message.quickReply?.items;
  if (!items?.length) return message;

  const buttonFooter = quickReplyItemsToFooter(items);
  const existingFooter = message.contents.footer;
  return {
    type: message.type,
    altText: message.altText,
    contents: {
      ...message.contents,
      footer: existingFooter
        ? { ...buttonFooter, contents: [existingFooter, ...buttonFooter.contents] }
        : buttonFooter,
    },
  };
}

function quickReplyItemsToFooter(
  items: NonNullable<LineTextMessage["quickReply"]>["items"],
): LineFlexBoxComponent {
  const rows: LineFlexBoxComponent[] = [];
  for (let index = 0; index < items.length;) {
    const first = items[index];
    const rowCapacity = first.action.label.length <= 2 ? 3 : first.action.label.length <= 4 ? 2 : 1;
    const maxLabelLength = rowCapacity === 3 ? 2 : 4;
    const rowItems = [first];
    while (rowItems.length < rowCapacity) {
      const next = items[index + rowItems.length];
      if (!next || next.action.label.length > maxLabelLength) break;
      rowItems.push(next);
    }
    const buttons: LineFlexButtonComponent[] = rowItems.map(({ action }) => {
      const emphasize = action.label === "確認" || action.label.startsWith("確認") || action.label === "存檔";
      return {
        type: "button",
        flex: 1,
        height: "sm",
        adjustMode: "shrink-to-fit",
        style: emphasize ? "primary" : "secondary",
        ...(emphasize ? { color: "#176b58" } : {}),
        action,
      };
    });
    rows.push({
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      contents: buttons,
    });
    index += rowItems.length;
  }

  return {
    type: "box",
    layout: "vertical",
    spacing: "sm",
    paddingAll: "md",
    backgroundColor: "#f7faf8",
    contents: [
      { type: "separator", color: "#e4eee9" },
      ...rows,
    ],
  };
}

export async function verifySignature(body: string, signature: string, secret: string): Promise<boolean> {
  // 以 LINE channel secret 對未解析的原始 body 計算 HMAC-SHA256。
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = btoa(String.fromCharCode(...new Uint8Array(digest)));
  if (signature.length !== expected.length) {
    return false;
  }

  // 逐字元累積差異，不在遇到第一個不同字元時提前返回。
  let difference = 0;
  for (let index = 0; index < signature.length; index += 1) {
    difference |= signature.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}
