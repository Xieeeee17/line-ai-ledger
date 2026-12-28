import {
  dashboardAuthError,
  deleteDashboardExpense,
  deleteUnansweredQuestion,
  exportExpensesCsv,
  exportUnansweredQuestions,
  getDashboardData,
  restoreLatestExpense,
  setupLineRichMenu,
} from "./dashboard.ts";
import { processEvents, verifySignature } from "./line.ts";
import { getLiffDashboardData, getLiffUserId } from "./liff.ts";
import type { Env, LineWebhookEvent } from "./shared.ts";

/**
 * Cloudflare Worker 的 HTTP 入口。
 * 儀表板與管理 API 先檢查 Basic Auth；LINE webhook 則先驗簽，再交由事件模組處理。
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 健康檢查只回傳服務狀態，不讀取或回傳任何使用者資料。
    if (request.method === "GET" && url.pathname === "/") {
      return Response.json({ status: "ok", service: "line-ai-ledger" });
    }

    // LIFF 首頁公開載入；敏感資料 API 另以 LINE ID token 驗證登入者。
    if (url.pathname === "/dashboard") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
      }
      // Workers Assets 預設會將 .html 重新導向到無副檔名路徑；用正規路徑取檔，
      // 否則回到 Worker 後會再次取 .html，造成重新導向循環。
      const asset = await env.ASSETS.fetch(new Request(new URL("/liff-dashboard", request.url), request));
      const headers = new Headers(asset.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
    }

    // 舊管理頁保留在獨立路徑，仍使用 Basic Auth；LIFF 使用者不會看到管理資料。
    if (
      url.pathname === "/admin" ||
      url.pathname === "/admin-dashboard" ||
      url.pathname === "/admin-dashboard.html" ||
      url.pathname === "/dashboard.html"
    ) {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) return authError;
      const asset = await env.ASSETS.fetch(new Request(new URL("/admin-dashboard", request.url), request));
      const headers = new Headers(asset.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
    }

    if (url.pathname === "/api/liff/dashboard") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
      }
      const userId = await getLiffUserId(request);
      if (typeof userId !== "string") return userId;
      return getLiffDashboardData(userId, env, url.searchParams);
    }

    if (url.pathname === "/api/dashboard") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) {
        return authError;
      }
      return getDashboardData(env, url.searchParams);
    }

    if (url.pathname === "/api/line-rich-menu/setup") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) {
        return authError;
      }
      return setupLineRichMenu(env, request.url);
    }

    if (url.pathname === "/api/expenses.csv") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) {
        return authError;
      }
      return exportExpensesCsv(env, url.searchParams);
    }

    if (
      url.pathname === "/api/unanswered-questions.csv" ||
      url.pathname === "/api/unanswered-questions.json"
    ) {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) {
        return authError;
      }
      return exportUnansweredQuestions(
        env,
        url.pathname.endsWith(".csv") ? "csv" : "json",
      );
    }

    const unansweredQuestionIdMatch = /^\/api\/unanswered-questions\/([^/]+)$/.exec(
      url.pathname,
    );
    if (unansweredQuestionIdMatch) {
      if (request.method !== "DELETE") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) {
        return authError;
      }
      return deleteUnansweredQuestion(unansweredQuestionIdMatch[1], env);
    }

    if (url.pathname === "/api/expenses/undo") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) {
        return authError;
      }
      return restoreLatestExpense(env.LINE_ALLOWED_USER_ID, env);
    }

    const expenseIdMatch = /^\/api\/expenses\/([^/]+)$/.exec(url.pathname);
    if (expenseIdMatch) {
      if (request.method !== "DELETE") {
        return new Response("Method not allowed", { status: 405 });
      }
      const authError = dashboardAuthError(request, env);
      if (authError) {
        return authError;
      }
      return deleteDashboardExpense(expenseIdMatch[1], env);
    }

    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }

    // LINE 簽章是依原始 body 計算；必須先驗簽，再解析 JSON，避免驗證不同內容。
    const rawBody = await request.text();
    const signature = request.headers.get("x-line-signature");
    if (!signature || !(await verifySignature(rawBody, signature, env.LINE_CHANNEL_SECRET))) {
      return new Response("Unauthorized", { status: 401 });
    }

    let payload: { events?: LineWebhookEvent[] };
    try {
      payload = JSON.parse(rawBody) as { events?: LineWebhookEvent[] };
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    const events = payload.events;
    if (!Array.isArray(events)) {
      return new Response("Invalid webhook payload", { status: 400 });
    }

    // 將事件處理交給 Workers 背景工作，讓 webhook 能及時回覆 LINE。
    ctx.waitUntil(
      processEvents(events, env).catch((error: unknown) => {
        console.error("LINE webhook event processing failed", error);
      }),
    );
    return new Response("OK");
  },
};
