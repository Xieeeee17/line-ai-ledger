import { MAX_MONTHLY_BUDGET, taipeiDate } from "./shared.ts";
import type { Env } from "./shared.ts";

export async function getMonthlyBudget(userId: string, month: string, env: Env): Promise<number | null> {
  const result = await env.DB.prepare(
    "SELECT amount FROM monthly_budgets WHERE user_id = ? AND month = ?",
  )
    .bind(userId, month)
    .first<{ amount: number }>();
  return result?.amount ?? null;
}

export async function getBudgetSummary(userId: string, env: Env): Promise<string> {
  const month = taipeiDate().slice(0, 7);
  const [budget, total] = await Promise.all([
    getMonthlyBudget(userId, month, env),
    env.DB.prepare(
      "SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?",
    )
      .bind(userId, month)
      .first<{ total: number }>(),
  ]);
  if (budget === null) return `${month} 尚未設定預算。可輸入「預算 15000」設定。`;
  const spent = total?.total ?? 0;
  const percent = Math.floor((spent / budget) * 100);
  return `${month} 預算 NT$${budget}，已支出 NT$${spent}（${percent}%）。`;
}

export async function setMonthlyBudget(
  userId: string,
  amount: number,
  env: Env,
): Promise<string> {
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_MONTHLY_BUDGET) {
    return `預算需介於 NT$1 至 NT$${MAX_MONTHLY_BUDGET}。`;
  }
  const month = taipeiDate().slice(0, 7);
  await env.DB.prepare(
    `INSERT INTO monthly_budgets (user_id, month, amount)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id, month) DO UPDATE SET
       amount = excluded.amount,
       alert_80_sent = 0,
       alert_100_sent = 0`,
  )
    .bind(userId, month, amount)
    .run();
  const summary = await getBudgetSummary(userId, env);
  const alerts = await getBudgetAlerts(userId, month, env);
  return [summary, ...alerts].join("\n");
}

export async function getBudgetAlerts(userId: string, month: string, env: Env): Promise<string[]> {
  const [budget, expenses] = await Promise.all([
    getMonthlyBudget(userId, month, env),
    env.DB.prepare(
      "SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE user_id = ? AND substr(occurred_at, 1, 7) = ?",
    )
      .bind(userId, month)
      .first<{ total: number }>(),
  ]);
  if (budget === null) return [];
  const total = expenses?.total ?? 0;
  const alerts: string[] = [];
  // 透過條件式 UPDATE 搭配 alert flag，確保 80% 與 100% 門檻各只提醒一次。
  if (total * 100 >= budget * 80) {
    const result = await env.DB.prepare(
      `UPDATE monthly_budgets SET alert_80_sent = 1
       WHERE user_id = ? AND month = ? AND alert_80_sent = 0`,
    )
      .bind(userId, month)
      .run();
    if (result.meta.changes > 0) alerts.push(`提醒：本月支出已達預算 80%（NT$${total} / NT$${budget}）。`);
  }
  if (total >= budget) {
    const result = await env.DB.prepare(
      `UPDATE monthly_budgets SET alert_100_sent = 1
       WHERE user_id = ? AND month = ? AND alert_100_sent = 0`,
    )
      .bind(userId, month)
      .run();
    if (result.meta.changes > 0) alerts.push(`提醒：本月支出已達或超過預算（NT$${total} / NT$${budget}）。`);
  }
  return alerts;
}
