import { restoreExpense, getMonthlyCategoryAmounts } from "./expenses.ts";
import { CATEGORIES, EXPENSES_PAGE_SIZE, LIFF_URL } from "./shared.ts";
import { isDate, taipeiDate } from "./shared.ts";
import type { Env } from "./shared.ts";

const RICH_MENU_LAYOUT = {
  size: { width: 2500, height: 843 },
  selected: true,
  name: "個人記帳功能選單",
  chatBarText: "記帳功能",
  areas: [
    {
      bounds: { x: 0, y: 0, width: 833, height: 843 },
      action: { type: "message", text: "本月支出明細" },
    },
    {
      bounds: { x: 833, y: 0, width: 834, height: 843 },
      action: { type: "uri", label: "個人儀表板", uri: LIFF_URL },
    },
    {
      bounds: { x: 1667, y: 0, width: 833, height: 843 },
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
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) {
    return new Response("LINE rich menu configuration is incomplete", { status: 503 });
  }

  let replacementMenuId: string | null = null;
  let replacementActivated = false;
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
      // 首次設定或版型變更時建立新選單；先完成新選單再切換預設選單，避免留下空窗。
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

    // 設為預設選單，讓所有開啟官方帳號聊天室的用戶都看見相同入口。
    const activateResponse = await fetch(
      `https://api.line.me/v2/bot/user/all/richmenu/${encodeURIComponent(activeConfig.rich_menu_id)}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
      },
    );
    if (!activateResponse.ok) {
      const failure = await lineApiFailure(activateResponse, "Setting default LINE rich menu");
      if (replacementMenuId) {
        await deleteUnlinkedRichMenu(replacementMenuId, env.LINE_CHANNEL_ACCESS_TOKEN);
      }
      return failure;
    }
    replacementActivated = true;

    if (replacementMenuId) {
      await env.DB.prepare(
        `INSERT INTO line_rich_menu_config (id, rich_menu_id, image_uploaded)
         VALUES (1, ?, 1)
         ON CONFLICT(id) DO UPDATE SET
           rich_menu_id = excluded.rich_menu_id,
           image_uploaded = excluded.image_uploaded`,
      )
        .bind(replacementMenuId)
        .run();
    }

    // 舊版曾替管理者設定個人選單；解除後他也會改用新的全體預設選單。
    if (env.LINE_ALLOWED_USER_ID) {
      const unlinkResponse = await fetch(
        `https://api.line.me/v2/bot/user/${encodeURIComponent(env.LINE_ALLOWED_USER_ID)}/richmenu`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
        },
      );
      if (!unlinkResponse.ok && unlinkResponse.status !== 404) {
        return lineApiFailure(unlinkResponse, "Unlinking previous per-user LINE rich menu");
      }
    }

    if (replacementMenuId) {
      // 新選單已設為預設並寫入設定後，再移除舊資源。
      if (previousMenuId && previousMenuId !== replacementMenuId) {
        await deleteUnlinkedRichMenu(previousMenuId, env.LINE_CHANNEL_ACCESS_TOKEN);
      }
    }
    return Response.json(
      { configured: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (replacementMenuId && !replacementActivated) {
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
    if (typeof area !== "object" || area === null || !("action" in area) || !("bounds" in area)) {
      return false;
    }
    const expected = RICH_MENU_LAYOUT.areas[index];
    const bounds = area.bounds;
    if (
      typeof bounds !== "object" || bounds === null ||
      !("x" in bounds) || !("y" in bounds) || !("width" in bounds) || !("height" in bounds) ||
      bounds.x !== expected.bounds.x || bounds.y !== expected.bounds.y ||
      bounds.width !== expected.bounds.width || bounds.height !== expected.bounds.height
    ) {
      return false;
    }
    const action = area.action;
    if (typeof action !== "object" || action === null || !("type" in action)) return false;
    if (expected.action.type === "uri") {
      return action.type === "uri" && "uri" in action && action.uri === expected.action.uri;
    }
    return action.type === "message" && "text" in action && action.text === expected.action.text;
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
