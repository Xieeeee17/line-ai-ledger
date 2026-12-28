import { getMonthlyCategoryAmounts } from "./expenses.ts";
import { EXPENSES_PAGE_SIZE, isDate, LIFF_ID, taipeiDate } from "./shared.ts";
import type { Env } from "./shared.ts";

// The LIFF ID's prefix is the LINE Login channel ID used by the ID token verifier.
const LIFF_CHANNEL_ID = LIFF_ID.split("-")[0];

export async function getLiffUserId(request: Request): Promise<string | Response> {
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  if (!match || match[1].length > 10000) {
    return new Response("LINE login required", {
      status: 401,
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    const body = new URLSearchParams({ id_token: match[1], client_id: LIFF_CHANNEL_ID });
    const response = await fetch("https://api.line.me/oauth2/v2.1/verify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return new Response("Invalid LINE login", {
        status: response.status === 400 ? 401 : 503,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const claims = await response.json() as { sub?: unknown; aud?: unknown };
    if (typeof claims.sub !== "string" || !claims.sub || claims.aud !== LIFF_CHANNEL_ID) {
      return new Response("Invalid LINE login", {
        status: 401,
        headers: { "Cache-Control": "no-store" },
      });
    }
    return claims.sub;
  } catch (error) {
    console.error("LINE ID token verification failed", error);
    return new Response("Unable to verify LINE login", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export async function getLiffDashboardData(
  userId: string,
  env: Env,
  searchParams: URLSearchParams,
): Promise<Response> {
  const month = taipeiDate().slice(0, 7);
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  const requestedPage = searchParams.get("page") ?? "1";
  if (
    (from !== null && !isDate(from)) ||
    (to !== null && !isDate(to)) ||
    (from !== null && to !== null && from > to) ||
    !/^[1-9]\d*$/.test(requestedPage) ||
    !Number.isSafeInteger(Number(requestedPage))
  ) {
    return new Response("Invalid date range or page", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }

  const dateFilter = [
    from === null ? "" : " AND substr(occurred_at, 1, 10) >= ?",
    to === null ? "" : " AND substr(occurred_at, 1, 10) <= ?",
  ].join("");
  const dateBindings = [from, to].filter((value): value is string => value !== null);
  try {
    const [monthly, byCategory, budget, count] = await Promise.all([
      env.DB.prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
         FROM expenses WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?`,
      ).bind(userId, month).first<{ total: number; count: number }>(),
      getMonthlyCategoryAmounts(userId, month, env),
      env.DB.prepare("SELECT amount FROM monthly_budgets WHERE user_id = ? AND month = ?")
        .bind(userId, month).first<{ amount: number }>(),
      env.DB.prepare(`SELECT COUNT(*) AS count FROM expenses WHERE user_id = ?${dateFilter}`)
        .bind(userId, ...dateBindings).first<{ count: number }>(),
    ]);
    const totalCount = count?.count ?? 0;
    const totalPages = Math.max(1, Math.ceil(totalCount / EXPENSES_PAGE_SIZE));
    const page = Math.min(Number(requestedPage), totalPages);
    const recent = await env.DB.prepare(
      `SELECT id, amount, category, description, occurred_at
       FROM expenses WHERE user_id = ?${dateFilter}
       ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).bind(userId, ...dateBindings, EXPENSES_PAGE_SIZE, (page - 1) * EXPENSES_PAGE_SIZE)
      .all<{
        id: number;
        amount: number;
        category: string;
        description: string;
        occurred_at: string;
      }>();

    return Response.json({
      month,
      expenses: {
        monthlyTotal: monthly?.total ?? 0,
        monthlyCount: monthly?.count ?? 0,
        byCategory,
        budget: budget?.amount ?? null,
        recent: recent.results.map((expense) => ({
          id: expense.id,
          amount: expense.amount,
          category: expense.category,
          description: expense.description,
          occurredAt: expense.occurred_at,
        })),
        page,
        pageSize: EXPENSES_PAGE_SIZE,
        totalCount,
        totalPages,
      },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("LIFF dashboard data request failed", error);
    return new Response("Unable to load dashboard data", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

