import { getMonthlyBudget } from "./expenses-budget.ts";
import {
  CATEGORIES,
  CATEGORY_CHART_COLORS,
  EXPENSES_PAGE_SIZE,
  MONTHLY_LIST_PAGE_SIZE,
  REPORT_NUMBER_FORMATTER,
  isDate,
  makeQuickReplyItems,
  taipeiDate,
} from "./shared.ts";
import type {
  Env,
  ExpenseMatch,
  LineFlexComponent,
  LineFlexMessage,
  LineReply,
} from "./shared.ts";

export const MONTHLY_LIST_QUERY_CATEGORY = "__monthly_list__";
export async function listRecentExpenses(userId: string, env: Env): Promise<LineReply> {
  const { results } = await env.DB.prepare(
    `SELECT id, amount, category, description, occurred_at
     FROM expenses WHERE user_id = ?
     ORDER BY occurred_at DESC, id DESC LIMIT 5`,
  )
    .bind(userId)
    .all<ExpenseMatch>();
  return [
    buildExpenseDetailsFlex({
      title: "最近消費明細",
      totalAmount: results.reduce((sum, row) => sum + row.amount, 0),
      totalCount: results.length,
      expenses: results,
      emptyMessage: "還沒有記帳紀錄。",
    }),
  ];
}

export async function getExpenseHistoryForItem(
  userId: string,
  description: string,
  env: Env,
): Promise<LineReply> {
  if (!description) return "請補充要查詢的品項，例如「我什麼時候買了咖啡？」。";
  if (description.length > 100) return "品項關鍵字太長，請縮短後再查詢。";
  const { results } = await env.DB.prepare(
    `SELECT id, amount, category, description, occurred_at
     FROM expenses
     WHERE user_id = ? AND instr(lower(description), lower(?)) > 0
     ORDER BY occurred_at DESC, id DESC LIMIT ?`,
  )
    .bind(userId, description, EXPENSES_PAGE_SIZE)
    .all<ExpenseMatch>();
  return [
    buildExpenseDetailsFlex({
      title: `品項包含「${description}」的消費明細`,
      totalAmount: results.reduce((sum, row) => sum + row.amount, 0),
      totalCount: results.length,
      expenses: results,
      emptyMessage: `找不到品項包含「${description}」的記帳紀錄。`,
    }),
  ];
}

interface ExpenseDetailsFlexOptions {
  title: string;
  totalAmount: number;
  totalCount: number;
  expenses: ExpenseMatch[];
  page?: number;
  totalPages?: number;
  budgetLine?: string;
  notice?: string;
  emptyMessage?: string;
  actions?: { label: string; text: string }[];
}

export function buildExpenseDetailsFlex(options: ExpenseDetailsFlexOptions): LineFlexMessage {
  const formatter = REPORT_NUMBER_FORMATTER;
  const contents: LineFlexComponent[] = [
    { type: "text", text: options.title, size: "lg", weight: "bold", wrap: true },
    {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      backgroundColor: "#eaf4f0",
      cornerRadius: "md",
      paddingAll: "md",
      contents: [
        {
          type: "text",
          text: `共 ${options.totalCount} 筆`,
          size: "sm",
          color: "#176b58",
          flex: 2,
        },
        {
          type: "text",
          text: `合計 NT$${formatter.format(options.totalAmount)}`,
          size: "md",
          weight: "bold",
          color: "#176b58",
          align: "end",
          flex: 3,
        },
      ],
    },
  ];
  if (options.notice) {
    contents.push({ type: "text", text: options.notice, size: "sm", color: "#64727d", wrap: true });
  }
  if (options.budgetLine) {
    contents.push({ type: "text", text: options.budgetLine, size: "sm", color: "#64727d" });
  }
  if (options.totalCount > 0 && options.page !== undefined && options.totalPages !== undefined) {
    contents.push({
      type: "text",
      text: `第 ${options.page} / ${options.totalPages} 頁`,
      size: "xs",
      color: "#64727d",
    });
  } else if (options.totalCount === 0 && options.emptyMessage) {
    contents.push({ type: "text", text: options.emptyMessage, size: "sm", color: "#64727d", wrap: true });
  }

  for (const [index, expense] of options.expenses.entries()) {
    contents.push(
      {
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        contents: [
          {
            type: "box",
            layout: "vertical",
            flex: 3,
            spacing: "xs",
            contents: [
              {
                type: "text",
                text: expense.occurred_at.slice(0, 10),
                size: "xs",
                color: "#64727d",
              },
              {
                type: "text",
                text: expense.category,
                size: "sm",
                weight: "bold",
                color:
                  CATEGORY_CHART_COLORS[
                    Math.max(
                      0,
                      CATEGORIES.indexOf(expense.category as (typeof CATEGORIES)[number]),
                    )
                  ],
              },
            ],
          },
          {
            type: "text",
            text: expense.description,
            size: "sm",
            weight: "bold",
            flex: 5,
            wrap: true,
          },
          {
            type: "text",
            text: `NT$${formatter.format(expense.amount)}`,
            size: "sm",
            weight: "bold",
            align: "end",
            flex: 3,
            wrap: true,
          },
        ],
      },
      ...(index < options.expenses.length - 1
        ? [{ type: "separator" as const, margin: "sm", color: "#edf1f3" }]
        : []),
    );
  }

  return {
    type: "flex",
    altText: `${options.title} ${options.totalCount} 筆，合計 NT$${formatter.format(options.totalAmount)}`,
    ...(options.actions && options.actions.length > 0
      ? { quickReply: { items: makeQuickReplyItems(options.actions) } }
      : {}),
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        paddingAll: "lg",
        contents,
      },
    },
  };
}

export async function getDateRangeSummary(
  userId: string,
  from: string,
  to: string,
  env: Env,
): Promise<string> {
  const result = await env.DB.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
     FROM expenses
     WHERE user_id = ? AND substr(occurred_at, 1, 10) BETWEEN ? AND ?`,
  )
    .bind(userId, from, to)
    .first<{ total: number; count: number }>();
  return `${from} 至 ${to} 支出共 NT$${result?.total ?? 0}，共 ${result?.count ?? 0} 筆。`;
}

export async function getExpenseSearchPage(
  userId: string,
  from: string,
  to: string,
  category: string | null,
  requestedPage: number,
  env: Env,
): Promise<LineReply> {
  // 日期區間與頁碼先驗證並限制範圍，再保存查詢狀態供上一頁／下一頁延續。
  if (!isDate(from) || !isDate(to) || from > to) {
    return "日期區間無效，請使用 YYYY-MM-DD，例如「查詢 2026-10-01 至 2026-10-31」。";
  }
  const categoryFilter = category ? " AND category = ?" : "";
  const bindings: (string | number)[] = [userId, from, to];
  if (category) bindings.push(category);
  const summary = await env.DB.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM expenses
     WHERE user_id = ? AND substr(occurred_at, 1, 10) BETWEEN ? AND ?${categoryFilter}`,
  )
    .bind(...bindings)
    .first<{ count: number; total: number }>();
  const totalCount = summary?.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / EXPENSES_PAGE_SIZE));
  const page = Math.max(0, Math.min(requestedPage, totalPages - 1));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO expense_query_sessions (user_id, start_date, end_date, category, page)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         start_date = excluded.start_date,
         end_date = excluded.end_date,
         category = excluded.category,
         page = excluded.page`,
    ).bind(userId, from, to, category, page),
    env.DB.prepare("DELETE FROM monthly_expense_list_sessions WHERE user_id = ?").bind(userId),
  ]);

  const { results } =
    totalCount === 0
      ? { results: [] as ExpenseMatch[] }
      : await env.DB.prepare(
          `SELECT id, amount, category, description, occurred_at
           FROM expenses
           WHERE user_id = ? AND substr(occurred_at, 1, 10) BETWEEN ? AND ?${categoryFilter}
           ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
          .bind(...bindings, EXPENSES_PAGE_SIZE, page * EXPENSES_PAGE_SIZE)
          .all<ExpenseMatch>();
  const actions: { label: string; text: string }[] = [];
  if (page > 0) actions.push({ label: "上一頁", text: "上一頁" });
  if (page + 1 < totalPages) actions.push({ label: "下一頁", text: "下一頁" });
  return [
    buildExpenseDetailsFlex({
      title: `${from} 至 ${to}（${category ?? "全部類別"}）支出明細`,
      totalAmount: summary?.total ?? 0,
      totalCount,
      expenses: results,
      page: page + 1,
      totalPages,
      emptyMessage: "這段日期區間沒有記帳紀錄。",
      actions,
    }),
  ];
}

export async function getMonthlyExpensesPage(
  userId: string,
  requestedPage: number,
  env: Env,
  requestedMonth: string = taipeiDate().slice(0, 7),
): Promise<LineReply> {
  // Flex 列表每頁顯示十筆；月份與頁碼使用既有的使用者專屬查詢狀態保存。
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(requestedMonth)) {
    return "月份格式無效，請使用「10月明細」或「2026年10月明細」。";
  }
  const month = requestedMonth;
  const [summary, budget] = await Promise.all([
    env.DB.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
       FROM expenses WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?`,
    )
      .bind(userId, month)
      .first<{ total: number; count: number }>(),
    getMonthlyBudget(userId, month, env),
  ]);
  const totalCount = summary?.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / MONTHLY_LIST_PAGE_SIZE));
  const page = Math.max(0, Math.min(requestedPage, totalPages - 1));
  const currentMonth = month === taipeiDate().slice(0, 7);
  if (currentMonth) {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO monthly_expense_list_sessions (user_id, page)
         VALUES (?, ?)
         ON CONFLICT(user_id) DO UPDATE SET page = excluded.page`,
      ).bind(userId, page),
      env.DB.prepare("DELETE FROM expense_query_sessions WHERE user_id = ?").bind(userId),
    ]);
  } else {
    const year = Number(month.slice(0, 4));
    const monthNumber = Number(month.slice(5, 7));
    const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO expense_query_sessions (user_id, start_date, end_date, category, page)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           start_date = excluded.start_date,
           end_date = excluded.end_date,
           category = excluded.category,
           page = excluded.page`,
      ).bind(
        userId,
        `${month}-01`,
        `${month}-${String(lastDay).padStart(2, "0")}`,
        MONTHLY_LIST_QUERY_CATEGORY,
        page,
      ),
      env.DB.prepare("DELETE FROM monthly_expense_list_sessions WHERE user_id = ?").bind(userId),
    ]);
  }
  const { results } = await env.DB.prepare(
    `SELECT id, amount, category, description, occurred_at
     FROM expenses
     WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?
     ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
  )
    .bind(userId, month, MONTHLY_LIST_PAGE_SIZE, page * MONTHLY_LIST_PAGE_SIZE)
    .all<ExpenseMatch>();
  const actions: { label: string; text: string }[] = [];
  if (page > 0) actions.push({ label: "上一頁", text: "上一頁" });
  if (page + 1 < totalPages) actions.push({ label: "下一頁", text: "下一頁" });
  const formatter = REPORT_NUMBER_FORMATTER;
  const budgetLine =
    budget === null
      ? `${month} 尚未設定預算`
      : `預算 NT$${formatter.format(budget)}（已用 ${Math.floor(
          ((summary?.total ?? 0) / budget) * 100,
        )}%）`;
  return [
    buildExpenseDetailsFlex({
      title: `${month} 記帳明細`,
      totalAmount: summary?.total ?? 0,
      totalCount,
      expenses: results,
      page: page + 1,
      totalPages,
      budgetLine,
      emptyMessage: "本月還沒有記帳紀錄。",
      actions,
    }),
  ];
}

export async function changeExpensePage(
  userId: string,
  direction: -1 | 1,
  env: Env,
): Promise<LineReply> {
  const monthlySession = await env.DB.prepare(
    "SELECT page FROM monthly_expense_list_sessions WHERE user_id = ?",
  )
    .bind(userId)
    .first<{ page: number }>();
  if (monthlySession) {
    return getMonthlyExpensesPage(userId, monthlySession.page + direction, env);
  }
  const session = await env.DB.prepare(
    `SELECT start_date, end_date, category, page
     FROM expense_query_sessions WHERE user_id = ?`,
  )
    .bind(userId)
    .first<{
      start_date: string;
      end_date: string;
      category: string | null;
      page: number;
    }>();
  if (!session) return "請先查詢日期區間，例如「查詢 2026-10-01 至 2026-10-31」。";
  if (session.category === MONTHLY_LIST_QUERY_CATEGORY) {
    return getMonthlyExpensesPage(
      userId,
      session.page + direction,
      env,
      session.start_date.slice(0, 7),
    );
  }
  return getExpenseSearchPage(
    userId,
    session.start_date,
    session.end_date,
    session.category,
    session.page + direction,
    env,
  );
}

export async function getCategoryChartReply(
  userId: string,
  env: Env,
  month: string = taipeiDate().slice(0, 7),
): Promise<LineReply> {
  const [categories, budget] = await Promise.all([
    getMonthlyCategoryAmounts(userId, month, env),
    getMonthlyBudget(userId, month, env),
  ]);
  const total = categories.reduce((sum, item) => sum + item.amount, 0);
  const maximum = Math.max(...categories.map((item) => item.amount), 1);
  const amountFormatter = REPORT_NUMBER_FORMATTER;
  const rows: LineFlexComponent[] = categories.flatMap((item, index) => {
    // 長條寬度以最高支出類別為 100%；零支出仍保留類別列供完整比較。
    const filled = item.amount === 0 ? 0 : Math.max(1, Math.round((item.amount / maximum) * 100));
    const remaining = Math.max(1, 100 - filled);
    const share = total === 0 ? 0 : (item.amount / total) * 100;
    return [
      {
        type: "box" as const,
        layout: "horizontal" as const,
        spacing: "sm",
        contents: [
          { type: "text" as const, text: item.category, size: "sm" as const, flex: 3 },
          {
            type: "text" as const,
            text: `NT$${amountFormatter.format(item.amount)} (${share.toFixed(1)}%)`,
            size: "sm" as const,
            align: "end" as const,
            flex: 4,
          },
        ],
      },
      {
        type: "box" as const,
        layout: "horizontal" as const,
        spacing: "none",
        contents: [
          {
            type: "box" as const,
            layout: "horizontal" as const,
            flex: filled,
            height: "8px",
            backgroundColor: CATEGORY_CHART_COLORS[index],
            cornerRadius: "4px",
            contents: [{ type: "text" as const, text: " ", size: "sm" as const }],
          },
          {
            type: "box" as const,
            layout: "horizontal" as const,
            flex: remaining,
            height: "8px",
            backgroundColor: "#edf1f3",
            cornerRadius: "4px",
            contents: [{ type: "text" as const, text: " ", size: "sm" as const }],
          },
        ],
      },
    ];
  });
  const budgetLine =
    budget === null
      ? `${month} 尚未設定預算`
      : `預算 NT$${amountFormatter.format(budget)}（已用 ${Math.floor((total / budget) * 100)}%）`;
  return [
    {
      type: "flex",
      altText: `${month} 類別支出長條圖，合計 NT$${amountFormatter.format(total)}`,
      contents: {
        type: "bubble",
        body: {
          type: "box",
          layout: "vertical",
          spacing: "md",
          paddingAll: "lg",
          contents: [
            { type: "text", text: `${month} 類別支出`, size: "lg", weight: "bold" },
            { type: "text", text: `合計 NT$${amountFormatter.format(total)}`, size: "md", weight: "bold" },
            { type: "text", text: budgetLine, size: "sm", color: "#64727d" },
            ...rows,
          ],
        },
      },
    },
  ];
}

export async function getMonthlyTotal(userId: string, env: Env): Promise<string> {
  const month = taipeiDate().slice(0, 7);
  return getMonthlySummary(userId, month, env);
}

export async function getMonthlySummary(userId: string, month: string, env: Env): Promise<string> {
  const result = await env.DB.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
     FROM expenses WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?`,
  )
    .bind(userId, month)
    .first<{ total: number; count: number }>();

  return `${month} 支出共 NT$${result?.total ?? 0}，共 ${result?.count ?? 0} 筆。`;
}

export async function getMonthlyCategoryAmounts(
  userId: string,
  month: string,
  env: Env,
): Promise<{ category: string; amount: number }[]> {
  // 查詢結果只包含有支出的類別；依固定類別清單補上 0，讓圖表順序穩定。
  const { results } = await env.DB.prepare(
    `SELECT category, SUM(amount) AS total
     FROM expenses WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?
     GROUP BY category`,
  )
    .bind(userId, month)
    .all<{ category: string; total: number }>();
  const totals = new Map(results.map((expense) => [expense.category, expense.total]));
  return CATEGORIES.map((category) => ({ category, amount: totals.get(category) ?? 0 }));
}
