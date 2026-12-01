import { restoreExpense, getMonthlyCategoryAmounts } from "./expenses.ts";
import { CATEGORIES, CATEGORY_CHART_COLORS, EXPENSES_PAGE_SIZE } from "./shared.ts";
import { isDate, taipeiDate } from "./shared.ts";
import type { Env } from "./shared.ts";

const RICH_MENU_LAYOUT = {
  size: { width: 2500, height: 843 },
  selected: true,
  name: "個人記帳功能選單",
  chatBarText: "記帳功能",
  areas: [
    {
      bounds: { x: 0, y: 0, width: 1250, height: 843 },
      action: { type: "message", text: "本月支出明細" },
    },
    {
      bounds: { x: 1250, y: 0, width: 1250, height: 843 },
      action: { type: "message", text: "本月支出長條圖" },
    },
  ],
} as const;

/**
 * 儀表板後端功能：提供 Basic Auth 檢查、統計與匯出 API、記帳刪除／復原，
 * 並負責設定 LINE Rich Menu。路由入口會在呼叫本模組前統一執行登入驗證。
 */
export function dashboardAuthError(request: Request, env: Env): Response | null {
  // 未設定密碼時採 fail-closed：不提供儀表板，而不是預設允許登入。
  if (!env.DASHBOARD_PASSWORD) {
    return new Response("Dashboard password is not configured", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (isDashboardAuthorized(request, env.DASHBOARD_PASSWORD)) {
    return null;
  }
  return new Response("Authentication required", {
    status: 401,
    headers: {
      "Cache-Control": "no-store",
      "WWW-Authenticate": 'Basic realm="LineBot dashboard", charset="UTF-8"',
    },
  });
}

export async function setupLineRichMenu(env: Env, requestUrl: string): Promise<Response> {
  // 設定流程可重複執行：先檢查既有選單版型，只有版型過期時才建立替代選單。
  if (!env.LINE_CHANNEL_ACCESS_TOKEN || !env.LINE_ALLOWED_USER_ID) {
    return new Response("LINE rich menu configuration is incomplete", { status: 503 });
  }

  let replacementMenuId: string | null = null;
  let replacementLinked = false;
  let previousMenuId: string | null = null;
  try {
    let config = await env.DB.prepare(
      "SELECT rich_menu_id, image_uploaded FROM line_rich_menu_config WHERE id = 1",
    ).first<{ rich_menu_id: string; image_uploaded: number }>();

    previousMenuId = config?.rich_menu_id ?? null;
    let needsReplacement = !config;
    if (config) {
      // LINE Rich Menu 建立後不能直接改按鈕配置；讀取遠端版型判斷是否仍含已移除的功能。
      const currentResponse = await fetch(
        `https://api.line.me/v2/bot/richmenu/${encodeURIComponent(config.rich_menu_id)}`,
        { headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` } },
      );
      if (currentResponse.status === 404) {
        needsReplacement = true;
      } else if (!currentResponse.ok) {
        return lineApiFailure(currentResponse, "Reading LINE rich menu");
      } else {
        needsReplacement = !hasCurrentRichMenuLayout(await currentResponse.json());
      }
    }

    if (needsReplacement) {
      // 首次設定或版型變更時建立新選單；先完成新選單再切換使用者，避免留下空窗。
      const createResponse = await fetch("https://api.line.me/v2/bot/richmenu", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(RICH_MENU_LAYOUT),
      });
      if (!createResponse.ok) {
        return lineApiFailure(createResponse, "Creating LINE rich menu");
      }
      const created: unknown = await createResponse.json();
      if (
        typeof created !== "object" ||
        created === null ||
        !("richMenuId" in created) ||
        typeof created.richMenuId !== "string" ||
        !created.richMenuId
      ) {
        console.error("LINE rich menu creation returned no richMenuId");
        return new Response("LINE returned an invalid rich menu response", { status: 502 });
      }
      replacementMenuId = created.richMenuId;
      config = { rich_menu_id: replacementMenuId, image_uploaded: 0 };
    }

    if (!config) {
      throw new Error("Rich menu configuration is unavailable after setup.");
    }
    const activeConfig = config;

    if (activeConfig.image_uploaded === 0) {
      // 圖片只在尚未上傳時傳送，成功後才更新旗標，失敗時可安全重試。
      const imageResponse = await env.ASSETS.fetch(
        new Request(new URL("/rich-menu.png", requestUrl)),
      );
      if (!imageResponse.ok) {
        console.error("LINE rich menu image asset is unavailable", imageResponse.status);
        if (replacementMenuId) {
          await deleteUnlinkedRichMenu(replacementMenuId, env.LINE_CHANNEL_ACCESS_TOKEN);
        }
        return new Response("Rich menu image asset is unavailable", { status: 500 });
      }
      const uploadResponse = await fetch(
        `https://api-data.line.me/v2/bot/richmenu/${encodeURIComponent(activeConfig.rich_menu_id)}/content`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
            "Content-Type": "image/png",
          },
          body: await imageResponse.arrayBuffer(),
        },
      );
      if (!uploadResponse.ok) {
        const failure = await lineApiFailure(uploadResponse, "Uploading LINE rich menu image");
        if (replacementMenuId) {
          await deleteUnlinkedRichMenu(replacementMenuId, env.LINE_CHANNEL_ACCESS_TOKEN);
        }
        return failure;
      }
      if (!replacementMenuId) {
        await env.DB.prepare(
          "UPDATE line_rich_menu_config SET image_uploaded = 1 WHERE id = 1",
        ).run();
      }
    }

    // 將選單綁定到設定中的單一允許使用者，而非廣播或其他帳號。
    const linkResponse = await fetch(
      `https://api.line.me/v2/bot/user/${encodeURIComponent(env.LINE_ALLOWED_USER_ID)}/richmenu/${encodeURIComponent(activeConfig.rich_menu_id)}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
      },
    );
    if (!linkResponse.ok) {
      const failure = await lineApiFailure(linkResponse, "Linking LINE rich menu to the allowed user");
      if (replacementMenuId) {
        await deleteUnlinkedRichMenu(replacementMenuId, env.LINE_CHANNEL_ACCESS_TOKEN);
      }
      return failure;
    }
    if (replacementMenuId) {
      replacementLinked = true;
      await env.DB.prepare(
        `INSERT INTO line_rich_menu_config (id, rich_menu_id, image_uploaded)
         VALUES (1, ?, 1)
         ON CONFLICT(id) DO UPDATE SET
           rich_menu_id = excluded.rich_menu_id,
           image_uploaded = excluded.image_uploaded`,
      )
        .bind(replacementMenuId)
        .run();

      // 新選單已連結並寫入設定後，再移除舊資源；刪除失敗不影響目前可用選單。
      if (previousMenuId && previousMenuId !== replacementMenuId) {
        await deleteUnlinkedRichMenu(previousMenuId, env.LINE_CHANNEL_ACCESS_TOKEN);
      }
    }
    return Response.json(
      { configured: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (replacementMenuId && !replacementLinked) {
      await deleteUnlinkedRichMenu(replacementMenuId, env.LINE_CHANNEL_ACCESS_TOKEN);
    }
    console.error("LINE rich menu setup failed", error);
    return new Response("Unable to configure LINE rich menu", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

function hasCurrentRichMenuLayout(value: unknown): boolean {
  if (typeof value !== "object" || value === null || !("size" in value) || !("areas" in value)) {
    return false;
  }
  const menu = value as { size?: { width?: unknown; height?: unknown }; areas?: unknown };
  if (
    menu.size?.width !== RICH_MENU_LAYOUT.size.width ||
    menu.size?.height !== RICH_MENU_LAYOUT.size.height ||
    !Array.isArray(menu.areas) ||
    menu.areas.length !== RICH_MENU_LAYOUT.areas.length
  ) {
    return false;
  }

  return menu.areas.every((area, index) => {
    if (typeof area !== "object" || area === null || !("action" in area)) {
      return false;
    }
    const action = area.action;
    return (
      typeof action === "object" &&
      action !== null &&
      "type" in action &&
      action.type === "message" &&
      "text" in action &&
      action.text === RICH_MENU_LAYOUT.areas[index].action.text
    );
  });
}

async function deleteUnlinkedRichMenu(richMenuId: string, accessToken: string): Promise<void> {
  try {
    const response = await fetch(
      `https://api.line.me/v2/bot/richmenu/${encodeURIComponent(richMenuId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    if (!response.ok && response.status !== 404) {
      console.error("Deleting unused LINE rich menu failed", response.status);
    }
  } catch (error) {
    console.error("Deleting unused LINE rich menu failed", error);
  }
}

async function lineApiFailure(response: Response, operation: string): Promise<Response> {
  // 詳細錯誤留在伺服器日誌，對呼叫端只回傳通用訊息，避免洩露上游回應內容。
  const details = (await response.text()).slice(0, 500);
  console.error(`${operation} failed`, response.status, details);
  return new Response("LINE rich menu setup failed", {
    status: 502,
    headers: { "Cache-Control": "no-store" },
  });
}

function isDashboardAuthorized(request: Request, password: string): boolean {
  const authorization = request.headers.get("authorization");
  if (!authorization) {
    return false;
  }

  const [scheme, encoded, extra] = authorization.trim().split(/\s+/);
  if (scheme.toLowerCase() !== "basic" || !encoded || extra) {
    return false;
  }

  let credentials: string;
  try {
    // Basic Auth 的 Base64 不是加密；部署時必須透過 HTTPS 傳輸。
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    credentials = new TextDecoder().decode(bytes);
  } catch {
    return false;
  }

  const separator = credentials.indexOf(":");
  return (
    separator > 0 &&
    credentials.slice(0, separator) === "admin" &&
    constantTimeEqual(credentials.slice(separator + 1), password)
  );
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * 組合儀表板單次載入所需的統計與分頁資料。
 * 獨立統計查詢平行執行以縮短等待時間，所有記帳查詢都限定在允許的 LINE 使用者。
 */
export async function getDashboardData(env: Env, searchParams: URLSearchParams): Promise<Response> {
  const userId = env.LINE_ALLOWED_USER_ID;
  const month = taipeiDate().slice(0, 7);
  const dateRange = parseDateRange(searchParams);
  const requestedPage = searchParams.get("page") ?? "1";
  if (
    !dateRange ||
    !/^[1-9]\d*$/.test(requestedPage) ||
    !Number.isSafeInteger(Number(requestedPage))
  ) {
    return new Response("Invalid date range or page", { status: 400 });
  }
  const page = Number(requestedPage);
  let dateFilter = "";
  const dateBindings: string[] = [];
  if (dateRange.from) {
    dateFilter += " AND substr(occurred_at, 1, 10) >= ?";
    dateBindings.push(dateRange.from);
  }
  if (dateRange.to) {
    dateFilter += " AND substr(occurred_at, 1, 10) <= ?";
    dateBindings.push(dateRange.to);
  }

  try {
    // 各區塊查詢彼此獨立，平行讀取；日期篩選只影響記帳筆數與分頁清單。
    const [
      monthlyExpenses,
      categoryAmounts,
      expenseCount,
      monthlyUsage,
      budget,
      unansweredCount,
      unansweredQuestions,
      richMenu,
    ] = await Promise.all([
      env.DB.prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
         FROM expenses WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?`,
      )
        .bind(userId, month)
        .first<{ total: number; count: number }>(),
      getMonthlyCategoryAmounts(userId, month, env),
      env.DB.prepare(
        `SELECT COUNT(*) AS count FROM expenses WHERE user_id = ?${dateFilter}`,
      )
        .bind(userId, ...dateBindings)
        .first<{ count: number }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS requests,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(total_tokens), 0) AS total_tokens
         FROM gemini_usage
         WHERE user_id = ? AND strftime('%Y-%m', datetime(created_at, '+8 hours')) = ?`,
      )
        .bind(userId, month)
        .first<{
          requests: number;
          input_tokens: number;
          output_tokens: number;
          total_tokens: number;
        }>(),
      env.DB.prepare("SELECT amount FROM monthly_budgets WHERE user_id = ? AND month = ?")
        .bind(userId, month)
        .first<{ amount: number }>(),
      env.DB.prepare(
        "SELECT COUNT(*) AS count FROM unanswered_questions",
      )
        .first<{ count: number }>(),
      env.DB.prepare(
        `SELECT id, question, created_at FROM unanswered_questions
         ORDER BY id DESC LIMIT 20`,
      )
        .all<{ id: number; question: string; created_at: string }>(),
      env.DB.prepare("SELECT rich_menu_id FROM line_rich_menu_config WHERE id = 1")
        .first<{ rich_menu_id: string }>(),
    ]);
    const totalPages = Math.max(1, Math.ceil((expenseCount?.count ?? 0) / EXPENSES_PAGE_SIZE));
    const currentPage = Math.min(page, totalPages);
    const recentExpenses = await env.DB.prepare(
      `SELECT id, amount, category, description, occurred_at
       FROM expenses WHERE user_id = ?${dateFilter}
       ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
      .bind(userId, ...dateBindings, EXPENSES_PAGE_SIZE, (currentPage - 1) * EXPENSES_PAGE_SIZE)
      .all<{
        id: number;
        amount: number;
        category: string;
        description: string;
        occurred_at: string;
      }>();

    return Response.json(
      {
        month,
        dateRange,
        expenses: {
          monthlyTotal: monthlyExpenses?.total ?? 0,
          monthlyCount: monthlyExpenses?.count ?? 0,
          byCategory: categoryAmounts,
          budget: budget?.amount ?? null,
          recent: recentExpenses.results.map((expense) => ({
            id: expense.id,
            amount: expense.amount,
            category: expense.category,
            description: expense.description,
            occurredAt: expense.occurred_at,
          })),
          page: currentPage,
          pageSize: EXPENSES_PAGE_SIZE,
          totalCount: expenseCount?.count ?? 0,
          totalPages,
        },
        gemini: {
          monthlyRequests: monthlyUsage?.requests ?? 0,
          monthlyInputTokens: monthlyUsage?.input_tokens ?? 0,
          monthlyOutputTokens: monthlyUsage?.output_tokens ?? 0,
          monthlyTotalTokens: monthlyUsage?.total_tokens ?? 0,
        },
        unanswered: {
          count: unansweredCount?.count ?? 0,
          recent: unansweredQuestions.results.map((item) => ({
            id: item.id,
            question: item.question,
            createdAt: item.created_at,
          })),
        },
        lineRichMenuConfigured: Boolean(richMenu?.rich_menu_id),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("Dashboard data request failed", error);
    return new Response("Unable to load dashboard data", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

function parseDateRange(
  searchParams: URLSearchParams,
): { from: string | null; to: string | null } | null {
  // 起訖日期可各自省略；若格式錯誤或起日大於迄日，拒絕整個查詢。
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  if (
    (from !== null && !isDate(from)) ||
    (to !== null && !isDate(to)) ||
    (from !== null && to !== null && from > to)
  ) {
    return null;
  }
  return { from, to };
}

function csvCell(value: string): string {
  // CSV 公式注入防護：危險起始字元前加單引號，再依 CSV 規則跳脫雙引號。
  const safeValue = /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safeValue.replace(/"/g, '""')}"`;
}

export async function exportExpensesCsv(env: Env, searchParams: URLSearchParams): Promise<Response> {
  // 匯出範圍與儀表板日期篩選一致；欄位使用參數化查詢，不把使用者輸入拼入 SQL。
  const dateRange = parseDateRange(searchParams);
  if (!dateRange) {
    return new Response("Invalid date range", { status: 400 });
  }

  const conditions = ["user_id = ?"];
  const bindings: string[] = [env.LINE_ALLOWED_USER_ID];
  if (dateRange.from) {
    conditions.push("substr(occurred_at, 1, 10) >= ?");
    bindings.push(dateRange.from);
  }
  if (dateRange.to) {
    conditions.push("substr(occurred_at, 1, 10) <= ?");
    bindings.push(dateRange.to);
  }

  try {
    const { results } = await env.DB.prepare(
      `SELECT occurred_at, category, description, amount
       FROM expenses WHERE ${conditions.join(" AND ")}
       ORDER BY occurred_at DESC, id DESC`,
    )
      .bind(...bindings)
      .all<{ occurred_at: string; category: string; description: string; amount: number }>();
    const rows = [
      ["日期", "類型", "品項", "金額"].map(csvCell).join(","),
      ...results.map((expense) =>
        [
          expense.occurred_at.slice(0, 10),
          expense.category,
          expense.description,
          String(expense.amount),
        ]
          .map(csvCell)
          .join(","),
      ),
    ];
    return new Response(`\uFEFF${rows.join("\r\n")}`, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": 'attachment; filename="linebot-expenses.csv"',
        "Content-Type": "text/csv; charset=utf-8",
      },
    });
  } catch (error) {
    console.error("Expense CSV export failed", error);
    return new Response("Unable to export expenses", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export async function exportUnansweredQuestions(
  env: Env,
  format: "csv" | "json",
): Promise<Response> {
  // 問題原文屬使用者內容，只匯出本月資料且回應禁止快取。
  const month = taipeiDate().slice(0, 7);
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, question, created_at FROM unanswered_questions
       WHERE strftime('%Y-%m', datetime(created_at, '+8 hours')) = ?
       ORDER BY created_at ASC, id ASC`,
    )
      .bind(month)
      .all<{ id: number; question: string; created_at: string }>();
    const filename = `linebot-unanswered-questions-${month}.${format}`;
    if (format === "json") {
      return new Response(
        JSON.stringify({
          month,
          count: results.length,
          questions: results.map((item) => ({
            id: item.id,
            createdAt: item.created_at,
            question: item.question,
          })),
        }),
        {
          headers: {
            "Cache-Control": "no-store",
            "Content-Disposition": `attachment; filename="${filename}"`,
            "Content-Type": "application/json; charset=utf-8",
          },
        },
      );
    }

    const rows = [
      ["編號", "時間", "使用者問題"].map(csvCell).join(","),
      ...results.map((item) =>
        [String(item.id), item.created_at, item.question].map(csvCell).join(","),
      ),
    ];
    return new Response(`\uFEFF${rows.join("\r\n")}`, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Type": "text/csv; charset=utf-8",
      },
    });
  } catch (error) {
    console.error(`Unanswered question ${format.toUpperCase()} export failed`, error);
    return new Response("Unable to export unanswered questions", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

async function getChatChartImage(token: string | null, env: Env): Promise<Response> {
  // 圖片端點只接受短效加密 token；無效、過期或格式錯誤一律回 404。
  if (!token || token.length > 1024) {
    return new Response("Not found", { status: 404 });
  }

  let payload: unknown;
  try {
    const plaintext = await decryptChartToken(token, env.LINE_CHANNEL_SECRET);
    payload = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return new Response("Not found", { status: 404 });
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("expiresAt" in payload) ||
    typeof payload.expiresAt !== "number" ||
    payload.expiresAt < Math.floor(Date.now() / 1000) ||
    !("amounts" in payload) ||
    !Array.isArray(payload.amounts) ||
    payload.amounts.length !== CATEGORIES.length ||
    payload.amounts.some(
      (amount) => typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0,
    )
  ) {
    return new Response("Not found", { status: 404 });
  }

  try {
    const image = await renderPieChartPng(payload.amounts);
    return new Response(copyArrayBuffer(image), {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "image/png",
      },
    });
  } catch (error) {
    console.error("Chat chart image generation failed", error);
    return new Response("Unable to generate chart image", { status: 500 });
  }
}

async function createChartToken(amounts: number[], secret: string): Promise<string> {
  // 將圖表資料與 15 分鐘到期時間加密，避免在 URL 明文暴露各類金額。
  const key = await getChartEncryptionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = new TextEncoder().encode(
    JSON.stringify({ expiresAt: Math.floor(Date.now() / 1000) + 15 * 60, amounts }),
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: copyArrayBuffer(iv) },
      key,
      copyArrayBuffer(payload),
    ),
  );
  return `${encodeBase64Url(iv)}.${encodeBase64Url(ciphertext)}`;
}

async function decryptChartToken(token: string, secret: string): Promise<Uint8Array> {
  // token 格式為 base64url(IV).base64url(ciphertext)；AES-GCM 驗證密文完整性。
  const [encodedIv, encodedCiphertext, extra] = token.split(".");
  if (!encodedIv || !encodedCiphertext || extra) {
    throw new Error("Invalid chart token");
  }
  const key = await getChartEncryptionKey(secret);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: copyArrayBuffer(decodeBase64Url(encodedIv)) },
    key,
    copyArrayBuffer(decodeBase64Url(encodedCiphertext)),
  );
  return new Uint8Array(plaintext);
}

async function getChartEncryptionKey(secret: string): Promise<CryptoKey> {
  // 由 Worker secret 衍生固定長度 AES 金鑰，不將原始 secret 當作加密金鑰直接使用。
  const keyMaterial = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function copyArrayBuffer(value: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(value.byteLength);
  new Uint8Array(buffer).set(value);
  return buffer;
}

async function renderPieChartPng(amounts: number[]): Promise<Uint8Array> {
  // 在 Worker 內直接建立 RGB 像素與 PNG chunk，不依賴外部圖表服務或套件。
  const width = 640;
  const height = 640;
  const center = width / 2;
  const radius = 290;
  const total = amounts.reduce((sum, amount) => sum + amount, 0);
  const sectors: {
    endAngle: number;
    middleAngle: number;
    color: [number, number, number];
    label: number;
  }[] = [];
  let accumulated = 0;
  if (total > 0) {
    amounts.forEach((amount, index) => {
      if (amount === 0) {
        return;
      }
      const startAngle = accumulated;
      accumulated += (amount / total) * Math.PI * 2;
      const hex = CATEGORY_CHART_COLORS[index].slice(1);
      sectors.push({
        endAngle: accumulated,
        middleAngle: (startAngle + accumulated) / 2,
        color: [
          Number.parseInt(hex.slice(0, 2), 16),
          Number.parseInt(hex.slice(2, 4), 16),
          Number.parseInt(hex.slice(4, 6), 16),
        ],
        label: index + 1,
      });
    });
  }

  // PNG 的每列像素前需放一個 filter byte；此處使用 0（None）且每像素為 RGB 三 bytes。
  const rowLength = width * 3 + 1;
  const scanlines = new Uint8Array(rowLength * height);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * rowLength;
    for (let x = 0; x < width; x += 1) {
      const dx = x + 0.5 - center;
      const dy = y + 0.5 - center;
      const distanceSquared = dx * dx + dy * dy;
      let color: [number, number, number] = [255, 255, 255];
      if (distanceSquared <= radius * radius) {
        color = [232, 237, 240];
        if (sectors.length > 0) {
          const angle = (Math.atan2(dx, -dy) + Math.PI * 2) % (Math.PI * 2);
          const sector = sectors.find((candidate) => angle < candidate.endAngle) ?? sectors.at(-1);
          if (sector) {
            color = sector.color;
          }
        }
      }
      const pixelOffset = rowOffset + 1 + x * 3;
      scanlines[pixelOffset] = color[0];
      scanlines[pixelOffset + 1] = color[1];
      scanlines[pixelOffset + 2] = color[2];
    }
  }

  for (const sector of sectors) {
    const labelRadius = radius * 0.58;
    drawBitmapNumber(
      scanlines,
      width,
      height,
      center + Math.sin(sector.middleAngle) * labelRadius,
      center - Math.cos(sector.middleAngle) * labelRadius,
      String(sector.label),
      8,
    );
  }

  const compressed = new Uint8Array(
    await new Response(
      new Blob([scanlines]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 8;
  header[9] = 2;
  return concatenateBytes([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    createPngChunk("IHDR", header),
    createPngChunk("IDAT", compressed),
    createPngChunk("IEND", new Uint8Array()),
  ]);
}

function drawBitmapNumber(
  scanlines: Uint8Array,
  width: number,
  height: number,
  centerX: number,
  centerY: number,
  value: string,
  scale: number,
): void {
  // 使用小型點陣字型在圓餅圖扇區上標示類別序號，避免引入字型檔或繪圖相依套件。
  const glyphs: Record<string, string[]> = {
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
    "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  };
  const labelWidth = (value.length * 6 - 1) * scale;
  const startX = Math.round(centerX - labelWidth / 2);
  const startY = Math.round(centerY - (7 * scale) / 2);
  const rowLength = width * 3 + 1;

  for (let index = 0; index < value.length; index += 1) {
    const glyph = glyphs[value[index]];
    if (!glyph) {
      continue;
    }
    for (let row = 0; row < glyph.length; row += 1) {
      for (let column = 0; column < glyph[row].length; column += 1) {
        if (glyph[row][column] !== "1") {
          continue;
        }
        const x = startX + (index * 6 + column) * scale;
        const y = startY + row * scale;
        fillPixelBlock(scanlines, width, height, rowLength, x - 2, y - 2, scale + 4, scale + 4, [
          25, 33, 43,
        ]);
        fillPixelBlock(scanlines, width, height, rowLength, x, y, scale, scale, [255, 255, 255]);
      }
    }
  }
}

function fillPixelBlock(
  scanlines: Uint8Array,
  width: number,
  height: number,
  rowLength: number,
  x: number,
  y: number,
  blockWidth: number,
  blockHeight: number,
  color: [number, number, number],
): void {
  // 把矩形範圍裁切到圖片邊界內，避免標籤靠近邊緣時寫入無效像素位置。
  for (let row = Math.max(0, y); row < Math.min(height, y + blockHeight); row += 1) {
    for (let column = Math.max(0, x); column < Math.min(width, x + blockWidth); column += 1) {
      const offset = row * rowLength + 1 + column * 3;
      scanlines[offset] = color[0];
      scanlines[offset + 1] = color[1];
      scanlines[offset + 2] = color[2];
    }
  }
}

function createPngChunk(type: string, data: Uint8Array): Uint8Array {
  // PNG chunk 由長度、區塊類型、資料與 CRC32 校驗碼組成。
  const typeBytes = new TextEncoder().encode(type);
  const crcInput = concatenateBytes([typeBytes, data]);
  const chunk = new Uint8Array(data.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(crcInput));
  return chunk;
}

function concatenateBytes(chunks: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function crc32(value: Uint8Array): number {
  // 依 PNG 規格逐位元計算 CRC32，讓輸出的區塊可被圖片檢視器驗證。
  let crc = 0xffffffff;
  for (const byte of value) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export async function deleteDashboardExpense(expenseId: string, env: Env): Promise<Response> {
  // 驗證 ID 格式與安全整數範圍；後續查詢仍以允許的 user_id 限定刪除範圍。
  if (!/^[1-9]\d*$/.test(expenseId)) {
    return new Response("Invalid expense ID", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }

  const id = Number(expenseId);
  if (!Number.isSafeInteger(id)) {
    return new Response("Invalid expense ID", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    // 同一批次先保存復原快照，再刪除原記帳；任一操作失敗不留下半完成狀態。
    const [, deletion] = await env.DB.batch([
      env.DB.prepare(
        `INSERT OR REPLACE INTO expense_undo
          (user_id, expense_id, amount, category, description, occurred_at, created_at)
         SELECT user_id, id, amount, category, description, occurred_at, datetime('now')
         FROM expenses WHERE id = ? AND user_id = ?`,
      ).bind(id, env.LINE_ALLOWED_USER_ID),
      env.DB.prepare("DELETE FROM expenses WHERE id = ? AND user_id = ?").bind(
        id,
        env.LINE_ALLOWED_USER_ID,
      ),
    ]);
    if (deletion.meta.changes === 0) {
      return new Response("Expense not found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    }
    return Response.json({ deleted: true, undoMinutes: 5 }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Dashboard expense deletion failed", error);
    return new Response("Unable to delete expense", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export async function deleteUnansweredQuestion(questionId: string, env: Env): Promise<Response> {
  // 只接受正整數 ID；路由另要求通過儀表板驗證後才會呼叫此刪除操作。
  if (!/^[1-9]\d*$/.test(questionId) || !Number.isSafeInteger(Number(questionId))) {
    return new Response("Invalid unanswered question ID", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    const result = await env.DB.prepare(
      "DELETE FROM unanswered_questions WHERE id = ?",
    )
      .bind(Number(questionId))
      .run();
    if (result.meta.changes === 0) {
      return new Response("Unanswered question not found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    }
    return Response.json(
      { deleted: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("Dashboard unanswered question deletion failed", error);
    return new Response("Unable to delete unanswered question", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export async function restoreLatestExpense(userId: string, env: Env): Promise<Response> {
  // 共用記帳模組的五分鐘復原邏輯，並將結果轉成儀表板 API 狀態碼。
  try {
    const restored = await restoreExpense(userId, env);
    if (!restored) {
      return new Response("No restorable expense found", {
        status: 410,
        headers: { "Cache-Control": "no-store" },
      });
    }
    return Response.json({ restored: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Expense restoration failed", error);
    return new Response("Unable to restore expense", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}
