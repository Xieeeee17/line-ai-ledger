import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";
import { replyToLine } from "../src/line.ts";

const USER_ID = "allowed-user";
const SECRET = "test-line-secret";

function messageText(message) {
  if (message.type === "text") return message.text;
  const collectText = (component) => {
    if (component.type === "text") return component.text;
    if (component.type === "box") return component.contents.map(collectText).join("\n");
    return "";
  };
  return message.contents.body.contents.map(collectText).join("\n");
}

function flexButtonActions(message) {
  const actions = [];
  const collectActions = (component) => {
    if (component.type === "button") actions.push(component.action);
    if (component.type === "box") component.contents.forEach(collectActions);
  };
  message.contents.footer?.contents.forEach(collectActions);
  return actions;
}

function isGeminiApiUrl(url) {
  try {
    const parsed = new URL(String(url));
    return (
      parsed.hostname === "generativelanguage.googleapis.com" ||
      (parsed.hostname === "gateway.ai.cloudflare.com" && parsed.pathname.includes("/google-ai-studio/"))
    );
  } catch {
    return false;
  }
}

test("Gemini API URL matching uses the exact hostname", () => {
  assert.equal(
    isGeminiApiUrl("https://generativelanguage.googleapis.com/v1beta/interactions"),
    true,
  );
  assert.equal(
    isGeminiApiUrl("https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite:generateContent"),
    true,
  );
  assert.equal(
    isGeminiApiUrl("https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1/models/model:generateContent"),
    true,
  );
  assert.equal(
    isGeminiApiUrl("https://generativelanguage.googleapis.com.evil.example/v1beta/interactions"),
    false,
  );
  assert.equal(
    isGeminiApiUrl("https://example.com/generativelanguage.googleapis.com"),
    false,
  );
  assert.equal(isGeminiApiUrl("not a url"), false);
});

test("Gemini requests use the configured AI Gateway URL", async () => {
  const database = new FakeDatabase();
  const originalFetch = globalThis.fetch;
  let gatewayUrl = null;
  let googleApiKey = null;
  let gatewayAuthorization = null;
  let gatewayBody = null;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      gatewayUrl = String(url);
      googleApiKey = options.headers["x-goog-api-key"];
      gatewayAuthorization = options.headers["cf-aig-authorization"];
      gatewayBody = JSON.parse(options.body);
      return makeModelResponse({ intent: "monthly_total" });
    }
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "這個月花多少", "event-ai-gateway");
    assert.equal(
      gatewayUrl,
      "https://gateway.ai.cloudflare.com/v1/e4b0ef5cca27049d5d815eb165af0193/default/google-ai-studio/v1/models/gemini-3.5-flash-lite:generateContent",
    );
    assert.equal(googleApiKey, "test-key");
    assert.equal(gatewayAuthorization, "Bearer test-gateway-token");
    assert.equal(gatewayBody.contents[0].parts[0].text, "這個月花多少");
    assert.equal(gatewayBody.systemInstruction.parts.length, 1);
    assert.match(gatewayBody.systemInstruction.parts[0].text, /若無法可靠判斷類別，輸出/);
    assert.match(gatewayBody.systemInstruction.parts[0].text, /購物、吃喝、交通、娛樂、生活、學習、醫療、投資、旅行/);
    assert.equal(gatewayBody.generationConfig.responseMimeType, "application/json");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini network timeouts stop after bounded retries and use fallback reply", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  let geminiRequests = 0;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      geminiRequests += 1;
      throw new DOMException("The operation was aborted due to timeout", "AbortError");
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "測試無法處理的訊息", "event-gemini-timeout");
    assert.equal(geminiRequests, 3);
    assert.equal(replies.length, 1);
    assert.match(
      JSON.stringify(replies[0]),
      /目前無法處理這則訊息|目前模型無法使用|指令格式/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("LINE replies normalize empty text and empty message arrays", async () => {
  const originalFetch = globalThis.fetch;
  const payloads = [];
  globalThis.fetch = async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await replyToLine("reply-empty-array", [], "test-token");
    await replyToLine("reply-empty-text", "   ", "test-token");
    assert.equal(payloads[0].messages.length, 1);
    assert.equal(payloads[0].messages[0].type, "flex");
    assert.match(messageText(payloads[0].messages[0]), /目前無法產生回覆/);
    assert.equal(payloads[1].messages.length, 1);
    assert.match(messageText(payloads[1].messages[0]), /目前無法產生回覆/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

class FakeStatement {
  constructor(database, query) {
    this.database = database;
    this.query = query.replace(/\s+/g, " ").trim();
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async first() {
    const query = this.query;
    if (query.includes("FROM bot_model_status")) {
      return this.database.modelStatus;
    }
    if (query.includes("FROM pending_expense_deletions JOIN expenses")) {
      const [userId] = this.values;
      const pendingId = this.database.pendingDeletions.get(userId);
      const expense = this.database.expenses.find(
        (item) => item.id === pendingId && item.user_id === userId,
      );
      return expense ? { ...expense, occurred_at: expense.occurred_at } : null;
    }
    if (query.includes("FROM pending_expense_edits")) {
      return this.database.pendingEdits.get(this.values[0]) ?? null;
    }
    if (query.includes("FROM pending_expense_edit_targets")) {
      const [userId] = this.values;
      const expenseId = this.database.pendingEditTargets.get(userId)?.expense_id;
      const expense = this.database.expenses.find(
        (item) => item.id === expenseId && item.user_id === userId,
      );
      if (!expense) return null;
      return {
        ...expense,
        created_at: this.database.pendingEditTargets.get(userId).created_at,
      };
    }
    if (query.includes("FROM pending_expenses")) {
      return this.database.pendingExpenses.get(this.values[0]) ?? null;
    }
    if (query.includes("FROM pending_expense_category_corrections")) {
      return this.database.pendingExpenseCategoryCorrections.get(this.values[0]) ?? null;
    }
    if (query.includes("FROM pending_expense_category_selections")) {
      return this.database.pendingExpenseCategorySelections.has(this.values[0])
        ? { user_id: this.values[0] }
        : null;
    }
    if (query.includes("FROM pending_expense_category_requests")) {
      return this.database.pendingExpenseCategoryRequests.get(this.values[0]) ?? null;
    }
    if (query.includes("FROM expense_category_learnings")) {
      const [userId, itemKey] = this.values;
      const category = this.database.expenseCategoryLearnings.get(`${userId}|${itemKey}`);
      return category ? { category } : null;
    }
    if (query.includes("FROM monthly_expense_list_sessions")) {
      return this.database.monthlyListSessions.get(this.values[0]) ?? null;
    }
    if (query.includes("FROM expense_query_sessions")) {
      return this.database.expenseQuerySessions.get(this.values[0]) ?? null;
    }
    if (query.includes("FROM quick_expense_sessions")) {
      return this.database.quickExpenseSessions.get(this.values[0]) ?? null;
    }
    if (query.includes("FROM unanswered_questions") && query.includes("COUNT(*)")) {
      const month = this.values[0];
      const questions = this.database.unansweredQuestions;
      return {
        count: query.includes("strftime('%Y-%m'")
          ? questions.filter((item) => item.created_at.slice(0, 7) === month).length
          : questions.length,
      };
    }
    if (query.includes("FROM gemini_usage")) {
      return {
        requests: 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
      };
    }
    if (query.includes("FROM line_rich_menu_config")) {
      return this.database.richMenuConfig;
    }
    if (
      query.includes("COUNT(*) AS count") &&
      query.includes("substr(occurred_at, 1, 10) BETWEEN ? AND ?")
    ) {
      const [userId, from, to] = this.values;
      const category = query.includes("AND category = ?") ? this.values[3] : null;
      const matchedExpenses = this.database.expenses.filter(
        (item) =>
          item.user_id === userId &&
          item.occurred_at.slice(0, 10) >= from &&
          item.occurred_at.slice(0, 10) <= to &&
          (category === null || item.category === category),
      );
      return {
        count: matchedExpenses.length,
        total: matchedExpenses.reduce((sum, item) => sum + item.amount, 0),
      };
    }
    if (query.includes("COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count")) {
      const [, month] = this.values;
      const expenses = this.database.expenses.filter(
        (item) => item.user_id === this.values[0] && item.occurred_at.slice(0, 7) === month,
      );
      return {
        total: expenses.reduce((sum, item) => sum + item.amount, 0),
        count: expenses.length,
      };
    }
    if (query.includes("COUNT(*) AS count FROM expenses")) {
      return { count: this.database.expenses.length };
    }
    if (query.includes("FROM monthly_budgets")) {
      const [userId, month] = this.values;
      return this.database.monthlyBudgets.get(`${userId}|${month}`) ?? null;
    }
    return null;
  }

  async all() {
    const query = this.query;
    if (query.includes("substr(occurred_at, 1, 10) BETWEEN ? AND ?")) {
      const [userId, from, to, limit, offset] = this.values;
      const results = this.database.expenses
        .filter(
          (item) =>
            item.user_id === userId &&
            item.occurred_at.slice(0, 10) >= from &&
            item.occurred_at.slice(0, 10) <= to,
        )
        .sort(
          (left, right) =>
            right.occurred_at.localeCompare(left.occurred_at) || right.id - left.id,
        )
        .slice(offset, offset + limit);
      return { results };
    }
    if (
      query.includes("ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?") &&
      query.includes("substr(occurred_at, 1, 7) = ?")
    ) {
      const [userId, month, limit, offset] = this.values;
      const results = this.database.expenses
        .filter(
          (item) =>
            item.user_id === userId && item.occurred_at.slice(0, 7) === month,
        )
        .sort((left, right) => right.occurred_at.localeCompare(left.occurred_at) || right.id - left.id)
        .slice(offset, offset + limit);
      return { results };
    }
    if (query.includes("SELECT id, question, created_at FROM unanswered_questions")) {
      const month = this.values[0];
      const questions = this.database.unansweredQuestions
        .filter(
          (item) =>
            !query.includes("strftime('%Y-%m'") ||
            item.created_at.slice(0, 7) === month,
        )
        .sort((left, right) =>
          query.includes("ORDER BY created_at ASC")
            ? left.id - right.id
            : right.id - left.id,
        );
      return {
        results: query.includes("LIMIT 20") ? questions.slice(0, 20) : questions,
      };
    }
    if (query.includes("SELECT category, SUM(amount) AS total FROM expenses")) {
      const [userId, month] = this.values;
      const totals = new Map();
      for (const expense of this.database.expenses) {
        if (expense.user_id === userId && expense.occurred_at.slice(0, 7) === month) {
          totals.set(expense.category, (totals.get(expense.category) ?? 0) + expense.amount);
        }
      }
      return {
        results: [...totals].map(([category, total]) => ({ category, total })),
      };
    }
    if (query.includes("FROM expenses WHERE user_id = ?")) {
      const [userId, ...filters] = this.values;
      let results = this.database.expenses.filter((item) => item.user_id === userId);
      let index = 0;
      if (query.includes("instr(lower(description)")) {
        const description = String(filters[index++]).toLowerCase();
        results = results.filter((item) => item.description.toLowerCase().includes(description));
      }
      if (query.includes("AND category = ?")) {
        const category = filters[index++];
        results = results.filter((item) => item.category === category);
      }
      if (query.includes("AND amount = ?")) {
        const amount = filters[index++];
        results = results.filter((item) => item.amount === amount);
      }
      if (query.includes("substr(occurred_at, 1, 10) = ?")) {
        const date = filters[index++];
        results = results.filter((item) => item.occurred_at.slice(0, 10) === date);
      }
      const limit = query.includes("LIMIT ?") ? Number(this.values.at(-1)) : 6;
      if (query.includes("ORDER BY occurred_at DESC, id DESC")) {
        results.sort(
          (left, right) =>
            right.occurred_at.localeCompare(left.occurred_at) || right.id - left.id,
        );
      }
      return { results: results.slice(0, limit) };
    }
    return { results: [] };
  }

  async run() {
    const query = this.query;
    const values = this.values;
    if (query.startsWith("INSERT OR IGNORE INTO processed_line_events")) {
      const eventId = values[0];
      if (this.database.processedEvents.has(eventId)) return { meta: { changes: 0 } };
      this.database.processedEvents.add(eventId);
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO pending_expense_edit_targets")) {
      this.database.pendingEditTargets.set(values[0], {
        expense_id: values[1],
        created_at: new Date().toISOString().replace("T", " ").slice(0, 19),
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("DELETE FROM pending_expense_edit_targets")) {
      const deleted = this.database.pendingEditTargets.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("INSERT INTO monthly_expense_list_sessions")) {
      this.database.monthlyListSessions.set(values[0], { page: values[1] });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("DELETE FROM monthly_expense_list_sessions")) {
      const deleted = this.database.monthlyListSessions.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("INSERT INTO expense_query_sessions")) {
      this.database.expenseQuerySessions.set(values[0], {
        start_date: values[1],
        end_date: values[2],
        category: values[3],
        page: values[4],
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("DELETE FROM expense_query_sessions")) {
      const deleted = this.database.expenseQuerySessions.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("INSERT INTO quick_expense_sessions")) {
      this.database.quickExpenseSessions.set(values[0], {
        step: values[1],
        amount: values[2],
        category: values[3],
        description: values[4],
        updated_at: new Date().toISOString().replace("T", " ").slice(0, 19),
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("DELETE FROM quick_expense_sessions")) {
      const deleted = this.database.quickExpenseSessions.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("DELETE FROM processed_line_events")) {
      this.database.processedEvents.delete(values[0]);
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO gemini_usage")) return { meta: { changes: 1 } };
    if (query.startsWith("DELETE FROM unanswered_questions")) {
      const index = this.database.unansweredQuestions.findIndex(
        (item) => item.id === values[0],
      );
      if (index < 0) return { meta: { changes: 0 } };
      this.database.unansweredQuestions.splice(index, 1);
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO unanswered_questions")) {
      const item = {
        id: this.database.unansweredQuestions.length + 1,
        question: values[0],
        created_at: `${currentTaipeiMonth()}-15 12:00:00`,
      };
      this.database.unansweredQuestions.push(item);
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO line_rich_menu_config")) {
      this.database.richMenuConfig = {
        rich_menu_id: values[0],
        image_uploaded: query.includes("VALUES (1, ?, 1)") ? 1 : 0,
      };
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("UPDATE line_rich_menu_config SET image_uploaded = 1")) {
      this.database.richMenuConfig.image_uploaded = 1;
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO expenses")) {
      this.database.expenses.push({
        id: this.database.expenses.length + 1,
        user_id: values[0],
        amount: values[1],
        category: values[2],
        description: values[3],
        occurred_at: values[4],
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO bot_model_status")) {
      this.database.modelStatus = {
        available: values[1],
        checked_at: new Date().toISOString().replace("T", " ").slice(0, 19),
      };
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO pending_expenses")) {
      this.database.pendingExpenses.set(values[0], {
        amount: values[1],
        category: values[2],
        description: values[3],
        occurred_at: values[4],
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("UPDATE pending_expenses SET category = ?")) {
      const pending = this.database.pendingExpenses.get(values[1]);
      if (pending) pending.category = values[0];
      return { meta: { changes: pending ? 1 : 0 } };
    }
    if (query.startsWith("DELETE FROM pending_expenses")) {
      const deleted = this.database.pendingExpenses.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("INSERT INTO pending_expense_category_corrections")) {
      this.database.pendingExpenseCategoryCorrections.set(values[0], {
        item_key: values[1],
        category: values[2],
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("DELETE FROM pending_expense_category_corrections")) {
      const deleted = this.database.pendingExpenseCategoryCorrections.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("INSERT INTO pending_expense_category_selections")) {
      this.database.pendingExpenseCategorySelections.add(values[0]);
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("DELETE FROM pending_expense_category_selections")) {
      const deleted = this.database.pendingExpenseCategorySelections.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("INSERT INTO pending_expense_category_requests")) {
      this.database.pendingExpenseCategoryRequests.set(values[0], {
        amount: values[1],
        description: values[2],
        occurred_at: values[3],
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("DELETE FROM pending_expense_category_requests")) {
      const deleted = this.database.pendingExpenseCategoryRequests.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    if (query.startsWith("INSERT INTO expense_category_learnings")) {
      this.database.expenseCategoryLearnings.set(`${values[0]}|${values[1]}`, values[2]);
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO pending_expense_deletions")) {
      this.database.pendingDeletions.set(values[0], values[1]);
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT INTO pending_expense_edits")) {
      this.database.pendingEdits.set(values[0], {
        expense_id: values[1],
        amount: values[2],
        category: values[3],
        description: values[4],
        occurred_at: values[5],
      });
      return { meta: { changes: 1 } };
    }
    if (query.startsWith("INSERT OR REPLACE INTO expense_undo")) {
      const expense = this.database.expenses.find(
        (item) => item.id === values[0] && item.user_id === values[1],
      );
      if (expense) this.database.undo.set(values[1], { ...expense });
      return { meta: { changes: expense ? 1 : 0 } };
    }
    if (query.startsWith("DELETE FROM expenses WHERE id = ? AND user_id = ? AND EXISTS")) {
      const [id, userId] = values;
      const index = this.database.expenses.findIndex(
        (item) => item.id === id && item.user_id === userId,
      );
      if (index >= 0) this.database.expenses.splice(index, 1);
      return { meta: { changes: index >= 0 ? 1 : 0 } };
    }
    if (query.startsWith("DELETE FROM pending_expense_deletions")) {
      const [userId, expenseId] = values;
      const existing = this.database.pendingDeletions.get(userId);
      if (expenseId === undefined || existing === expenseId) {
        this.database.pendingDeletions.delete(userId);
      }
      return { meta: { changes: existing === undefined ? 0 : 1 } };
    }
    if (query.startsWith("UPDATE expenses SET amount = ?")) {
      const [amount, category, description, occurredAt, id, userId] = values;
      const expense = this.database.expenses.find(
        (item) => item.id === id && item.user_id === userId,
      );
      if (expense) Object.assign(expense, { amount, category, description, occurred_at: occurredAt });
      return { meta: { changes: expense ? 1 : 0 } };
    }
    if (query.startsWith("DELETE FROM pending_expense_edits")) {
      const deleted = this.database.pendingEdits.delete(values[0]);
      return { meta: { changes: deleted ? 1 : 0 } };
    }
    return { meta: { changes: 0 } };
  }
}

class FakeDatabase {
  constructor() {
    this.processedEvents = new Set();
    this.pendingDeletions = new Map();
    this.pendingEdits = new Map();
    this.pendingEditTargets = new Map();
    this.pendingExpenses = new Map();
    this.pendingExpenseCategoryCorrections = new Map();
    this.pendingExpenseCategorySelections = new Set();
    this.pendingExpenseCategoryRequests = new Map();
    this.expenseCategoryLearnings = new Map();
    this.monthlyListSessions = new Map();
    this.expenseQuerySessions = new Map();
    this.monthlyBudgets = new Map();
    this.quickExpenseSessions = new Map();
    this.expenses = [];
    this.unansweredQuestions = [];
    this.undo = new Map();
    this.modelStatus = null;
    this.richMenuConfig = null;
  }

  prepare(query) {
    return new FakeStatement(this, query);
  }

  async batch(statements) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

function makeEnv(database) {
  return {
    DB: database,
    AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/e4b0ef5cca27049d5d815eb165af0193/default/google-ai-studio",
    CF_AIG_TOKEN: "test-gateway-token",
    GEMINI_API_KEY: "test-key",
    LINE_ALLOWED_USER_ID: USER_ID,
    LINE_CHANNEL_ACCESS_TOKEN: "test-access-token",
    LINE_CHANNEL_SECRET: SECRET,
    DASHBOARD_PASSWORD: "dashboard-password",
    ASSETS: {
      fetch: async () => new Response(new Uint8Array([1, 2, 3]), {
        headers: { "Content-Type": "image/png" },
      }),
    },
  };
}

function makeModelResponse(intent) {
  return Response.json({
    candidates: [{ content: { parts: [{ text: JSON.stringify(intent) }] } }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  });
}

async function sendWebhookEvent(database, event) {
  const body = JSON.stringify({ events: [event] });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
      ),
    ),
  );
  const tasks = [];
  const response = await worker.fetch(
    new Request("https://worker.test/webhook", {
      method: "POST",
      headers: { "x-line-signature": signature },
      body,
    }),
    makeEnv(database),
    { waitUntil: (task) => tasks.push(task) },
  );
  await Promise.all(tasks);
  return response;
}

async function sendWebhook(database, message, eventId, sourceUserId = USER_ID) {
  return sendWebhookEvent(database, {
    type: "message",
    webhookEventId: eventId,
    replyToken: `reply-${eventId}`,
    source: { userId: sourceUserId },
    message: { type: "text", text: message },
  });
}

async function sendDatePostback(database, date, eventId, sourceUserId = USER_ID) {
  return sendWebhookEvent(database, {
    type: "postback",
    webhookEventId: eventId,
    replyToken: `reply-${eventId}`,
    source: { userId: sourceUserId },
    postback: { data: "quick-expense-date", params: { date } },
  });
}

function currentTaipeiMonth() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  return `${parts.find((part) => part.type === "year").value}-${parts.find((part) => part.type === "month").value}`;
}

function currentTaipeiMonthDay(day) {
  const [year, month] = currentTaipeiMonth().split("-");
  return `${year}-${month}-${String(day).padStart(2, "0")}`;
}

function currentTaipeiDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  return `${parts.find((part) => part.type === "year").value}-${parts.find((part) => part.type === "month").value}-${parts.find((part) => part.type === "day").value}`;
}

test("duplicate LINE webhook events are processed only once", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({ intent: "monthly_total" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "這個月花多少", "event-duplicate");
    await sendWebhook(database, "這個月花多少", "event-duplicate");
    assert.equal(replies.length, 1);
    assert.equal(database.processedEvents.size, 1);

    await sendWebhook(database, "本月", "event-other-user", "another-user");
    assert.equal(replies.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manual commands work during model outages and model recovery is detected", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      if (JSON.parse(options.body).contents[0].parts[0].text.startsWith("指令記帳")) {
        return Response.json({ error: { message: "temporarily unavailable" } }, { status: 503 });
      }
      return makeModelResponse({ intent: "monthly_total" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "指令記帳 120 吃喝 午餐", "event-model-down");
    assert.equal(database.pendingExpenses.get(USER_ID).amount, 120);
    assert.ok(JSON.stringify(replies[0]).includes("切換至指令記帳模式"));
    assert.equal(database.modelStatus.available, 0);

    database.modelStatus.checked_at = new Date(Date.now() - 6 * 60 * 1000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19);
    await sendWebhook(database, "這個月花了多少", "event-model-recovered");
    assert.equal(database.modelStatus.available, 1);
    assert.ok(JSON.stringify(replies.at(-1)).includes("模型已恢復"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini 3.5 retries transient 499 and 503 responses before processing a message", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  let geminiRequests = 0;
  const geminiUrls = [];
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      geminiRequests += 1;
      geminiUrls.push(String(url));
      if (geminiRequests === 1) {
        return new Response("upstream request closed", {
          status: 499,
          headers: { "retry-after": "0" },
        });
      }
      if (geminiRequests === 2) {
        return new Response("temporarily unavailable", {
          status: 503,
          headers: { "retry-after": "0" },
        });
      }
      return makeModelResponse({ intent: "monthly_total" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "這個月花多少", "event-gemini-retry");
    assert.equal(geminiRequests, 3);
    assert.match(geminiUrls[0], /gemini-3\.5-flash-lite/);
    assert.match(geminiUrls[1], /gemini-3\.5-flash-lite/);
    assert.match(geminiUrls[2], /gemini-3\.5-flash-lite/);
    assert.equal(new Set(geminiUrls).size, 1);
    assert.doesNotMatch(geminiUrls.join("\n"), /gemini-3\.1-flash-lite/);
    assert.equal(replies.length, 1);
    assert.match(JSON.stringify(replies[0]), /支出共/);
    assert.equal(database.unansweredQuestions.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("deletion requires confirmation and only affects the matched user's expense", async () => {
  const database = new FakeDatabase();
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 120,
    category: "吃喝",
    description: "午餐",
    occurred_at: "2026-10-12T04:00:00.000Z",
  });
  database.expenses.push({
    id: 2,
    user_id: "another-user",
    amount: 500,
    category: "吃喝",
    description: "午餐",
    occurred_at: "2026-10-12T04:00:00.000Z",
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({
        intent: "delete_expense",
        description: "午餐",
        category: null,
        amount: null,
        date: null,
        latest: false,
      });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "刪除午餐", "event-delete-request");
    assert.equal(database.expenses.length, 2);
    assert.equal(database.pendingDeletions.get(USER_ID), 1);
    assert.ok(JSON.stringify(replies[0]).includes("確認刪除"));

    await sendWebhook(database, "確認刪除", "event-delete-confirmation");
    assert.deepEqual(database.expenses.map((expense) => expense.id), [2]);
    assert.equal(database.undo.get(USER_ID).id, 1);
    assert.equal(database.undo.get("another-user"), undefined);
    assert.ok(JSON.stringify(replies.at(-1)).includes("復原刪除"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("editing an expense is staged until the user confirms", async () => {
  const database = new FakeDatabase();
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 120,
    category: "吃喝",
    description: "午餐",
    occurred_at: "2026-10-12T04:00:00.000Z",
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({
        intent: "edit_expense",
        criteria: {
          description: "午餐",
          category: null,
          amount: null,
          date: null,
          latest: false,
        },
        changes: { amount: 150, category: null, description: null, date: null },
      });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "把午餐改成 150 元", "event-edit-request");
    assert.equal(database.expenses[0].amount, 120);
    assert.equal(database.pendingEdits.get(USER_ID).amount, 150);
    assert.ok(JSON.stringify(replies[0]).includes("確認修改"));

    await sendWebhook(database, "確認修改", "event-edit-confirm");
    assert.equal(database.expenses[0].amount, 150);
    assert.equal(database.pendingEdits.has(USER_ID), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("guided edit asks for the new amount before staging a confirmation", async () => {
  const database = new FakeDatabase();
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 40,
    category: "交通",
    description: "公車",
    occurred_at: `${currentTaipeiMonthDay(17)}T04:00:00.000Z`,
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({ intent: "unknown" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    const month = currentTaipeiMonth().split("-")[1];
    await sendWebhook(database, `編輯${month}/17公車記帳`, "event-edit-guided-start");
    assert.equal(database.expenses[0].amount, 40);
    assert.equal(database.pendingEditTargets.get(USER_ID).expense_id, 1);
    assert.ok(JSON.stringify(replies[0]).includes("請直接回覆新金額"));

    await sendWebhook(database, "改成 55 元", "event-edit-guided-amount");
    assert.equal(database.expenses[0].amount, 40);
    assert.equal(database.pendingEditTargets.has(USER_ID), false);
    assert.equal(database.pendingEdits.get(USER_ID).amount, 55);
    assert.ok(JSON.stringify(replies.at(-1)).includes("確認修改"));

    await sendWebhook(database, "確認修改", "event-edit-guided-confirm");
    assert.equal(database.expenses[0].amount, 55);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("guided edit rejects oversized and malformed amount follow-ups", async () => {
  const database = new FakeDatabase();
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 40,
    category: "交通",
    description: "公車",
    occurred_at: `${currentTaipeiMonthDay(17)}T04:00:00.000Z`,
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({ intent: "unknown" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "編輯公車記帳", "event-edit-malformed-start");
    await sendWebhook(database, `改成 ${"9".repeat(101)} 元`, "event-edit-malformed-amount");
    assert.equal(database.expenses[0].amount, 40);
    assert.equal(database.pendingEditTargets.has(USER_ID), true);
    assert.equal(database.pendingEdits.has(USER_ID), false);

    await sendWebhook(database, "改成 1,2 元", "event-edit-invalid-grouping");
    assert.equal(database.expenses[0].amount, 40);
    assert.equal(database.pendingEdits.has(USER_ID), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("monthly expense list is a paginated visual Flex message", async () => {
  const database = new FakeDatabase();
  database.monthlyBudgets.set(`${USER_ID}|${currentTaipeiMonth()}`, { amount: 10000 });
  for (let index = 1; index <= 12; index += 1) {
    database.expenses.push({
      id: index,
      user_id: USER_ID,
      amount: index * 100,
      category: index % 2 === 0 ? "交通" : "吃喝",
      description: `品項${index}`,
      occurred_at: `${currentTaipeiMonth()}-${String(index).padStart(2, "0")}T04:00:00.000Z`,
    });
  }
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({ intent: "monthly_list" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "列出本月記帳", "event-monthly-list");
    const firstPage = replies[0].messages[0];
    assert.equal(firstPage.type, "flex");
    assert.match(firstPage.altText, /合計/);
    const firstText = JSON.stringify(firstPage.contents);
    assert.match(firstText, /品項12/);
    assert.match(firstText, /品項3/);
    assert.doesNotMatch(firstText, /品項2/);
    assert.equal(firstText.match(/品項\d+/gu)?.length, 10);
    assert.match(firstText, /預算 NT\$10,000（已用 78%）/);
    assert.ok(flexButtonActions(firstPage).some((action) => action.text === "下一頁"));

    await sendWebhook(database, "下一頁", "event-monthly-list-next");
    const secondPage = replies.at(-1).messages[0];
    assert.equal(secondPage.type, "flex");
    const secondText = JSON.stringify(secondPage.contents);
    assert.match(secondText, /品項2/);
    assert.match(secondText, /品項1/);
    assert.doesNotMatch(secondText, /品項3/);
    assert.equal(secondText.match(/品項\d+/gu)?.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("LINE chart response is a labeled horizontal bar chart with amounts", async () => {
  const database = new FakeDatabase();
  database.monthlyBudgets.set(`${USER_ID}|${currentTaipeiMonth()}`, { amount: 3000 });
  database.expenses.push(
    {
      id: 1,
      user_id: USER_ID,
      amount: 1200,
      category: "吃喝",
      description: "午餐",
      occurred_at: `${currentTaipeiMonth()}-12T04:00:00.000Z`,
    },
    {
      id: 2,
      user_id: USER_ID,
      amount: 300,
      category: "交通",
      description: "捷運",
      occurred_at: `${currentTaipeiMonth()}-12T04:00:00.000Z`,
    },
  );
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({ intent: "category_summary" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "本月各類支出圖表", "event-chart");
    const chart = replies[0].messages[0];
    assert.equal(chart.type, "flex");
    assert.match(chart.altText, /長條圖/);
    const chartText = JSON.stringify(chart.contents);
    assert.match(chartText, /吃喝/);
    assert.match(chartText, /交通/);
    assert.match(chartText, /NT\$1,200/);
    assert.match(chartText, /NT\$300/);
    assert.match(chartText, /NT\$1,200 \(80\.0%\)/);
    assert.match(chartText, /NT\$300 \(20\.0%\)/);
    assert.match(chartText, /NT\$0 \(0\.0%\)/);
    assert.match(chartText, /預算 NT\$3,000（已用 50%）/);
    assert.doesNotMatch(chartText, /金額（X 軸）|NT\$600/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("category chart shows zero-percent shares when the month has no expenses", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) return makeModelResponse({ intent: "category_summary" });
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "本月各類支出圖表", "event-empty-chart");
    const chart = JSON.stringify(replies[0].messages[0].contents);
    assert.match(chart, /NT\$0 \(0\.0%\)/);
    assert.doesNotMatch(chart, /NaN|Infinity/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model date-range searches return the visual expense detail layout", async () => {
  const database = new FakeDatabase();
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 560,
    category: "生活",
    description: "水電費",
    occurred_at: "2025-06-15T04:00:00.000Z",
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({
        intent: "expense_search",
        startDate: "2025-01-01",
        endDate: "2025-12-31",
      });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "列出去年所有支出明細", "event-model-date-range-details");
    const details = replies[0].messages[0];
    assert.equal(details.type, "flex");
    assert.match(JSON.stringify(details.contents), /2025-01-01 至 2025-12-31/);
    assert.match(JSON.stringify(details.contents), /水電費/);
    assert.match(JSON.stringify(details.contents), /合計 NT\$560/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("purchase timing questions show matching expense history as a Flex list", async () => {
  const database = new FakeDatabase();
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 120,
    category: "吃喝",
    description: "咖啡",
    occurred_at: "2026-10-12T04:00:00.000Z",
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "我什麼時候購買了咖啡？", "event-purchase-timing");
    const history = replies[0].messages[0];
    assert.equal(history.type, "flex");
    assert.match(JSON.stringify(history.contents), /2026-10-12/);
    assert.match(JSON.stringify(history.contents), /吃喝/);
    assert.match(JSON.stringify(history.contents), /咖啡/);
    assert.match(JSON.stringify(history.contents), /NT\$120/);
    assert.equal(database.unansweredQuestions.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recent expense requests show a visual Flex detail list", async () => {
  const database = new FakeDatabase();
  database.expenses.push(
    {
      id: 1,
      user_id: USER_ID,
      amount: 80,
      category: "吃喝",
      description: "早餐",
      occurred_at: "2026-10-12T04:00:00.000Z",
    },
    {
      id: 2,
      user_id: USER_ID,
      amount: 40,
      category: "交通",
      description: "公車",
      occurred_at: "2026-10-13T04:00:00.000Z",
    },
  );
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) return makeModelResponse({ intent: "recent_expenses" });
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "最近買了什麼？", "event-recent-expense-list");
    const recent = replies[0].messages[0];
    assert.equal(recent.type, "flex");
    assert.match(JSON.stringify(recent.contents), /早餐/);
    assert.match(JSON.stringify(recent.contents), /公車/);
    assert.match(JSON.stringify(recent.contents), /合計 NT\$120/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model outage keeps month and purchase timing questions on local queries", async () => {
  const database = new FakeDatabase();
  database.modelStatus = {
    available: 0,
    checked_at: new Date().toISOString().replace("T", " ").slice(0, 19),
  };
  database.expenses.push(
    {
      id: 1,
      user_id: USER_ID,
      amount: 120,
      category: "生活",
      description: "機油",
      occurred_at: "2025-03-12T04:00:00.000Z",
    },
    {
      id: 2,
      user_id: USER_ID,
      amount: 40,
      category: "交通",
      description: "停車費",
      occurred_at: "2025-03-19T04:00:00.000Z",
    },
  );
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      throw new Error("Local query commands must not call Gemini.");
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "2025年3月明細", "event-outage-month-details");
    const monthDetails = replies.at(-1).messages[0];
    assert.equal(monthDetails.type, "flex");
    assert.match(JSON.stringify(monthDetails.contents), /機油/);
    assert.match(JSON.stringify(monthDetails.contents), /停車費/);

    await sendWebhook(database, "我什麼時候購買了什麼", "event-outage-purchase-list");
    const recent = replies.at(-1).messages[0];
    assert.equal(recent.type, "flex");
    assert.match(JSON.stringify(recent.contents), /機油/);
    assert.match(JSON.stringify(recent.contents), /停車費/);

    await sendWebhook(database, "我什麼時候換機油", "event-outage-oil-history");
    const oilHistory = replies.at(-1).messages[0];
    assert.equal(oilHistory.type, "flex");
    assert.match(JSON.stringify(oilHistory.contents), /2025-03-12/);
    assert.match(JSON.stringify(oilHistory.contents), /NT\$120/);

    await sendWebhook(database, "停車費什麼時候繳的", "event-outage-parking-history");
    const parkingHistory = replies.at(-1).messages[0];
    assert.equal(parkingHistory.type, "flex");
    assert.match(JSON.stringify(parkingHistory.contents), /2025-03-19/);
    assert.match(JSON.stringify(parkingHistory.contents), /NT\$40/);
    assert.equal(database.unansweredQuestions.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model outage parses clear expense keywords into the normal confirmation flow", async () => {
  const database = new FakeDatabase();
  database.modelStatus = {
    available: 0,
    checked_at: new Date().toISOString().replace("T", " ").slice(0, 19),
  };
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "晚餐200", "event-fallback-expense");
    assert.equal(database.pendingExpenses.get(USER_ID).amount, 200);
    assert.equal(database.pendingExpenses.get(USER_ID).category, "吃喝");
    assert.match(messageText(replies[0].messages[0]), /指令記帳模式/);
    const confirmation = replies[0].messages[1];
    assert.equal(confirmation.type, "text");
    assert.match(confirmation.text, /晚餐/);
    const quickReplyLabels = flexButtonActions(confirmation).map((action) => action.label);
    assert.deepEqual(quickReplyLabels, ["確認記帳", "取消", "更改類別"]);

    await sendWebhook(database, "取消", "event-fallback-expense-cancel");
    await sendWebhook(database, "不明品項 80", "event-fallback-category-selection");
    const categoryPrompt = replies.at(-1).messages[1];
    assert.match(categoryPrompt.text, /選擇類別/);
    assert.deepEqual(
      flexButtonActions(categoryPrompt).map((action) => action.label),
      ["購物", "吃喝", "交通", "娛樂", "生活", "學習", "醫療", "投資", "旅行", "取消"],
    );
    assert.equal(database.pendingExpenses.has(USER_ID), false);

    await sendWebhook(database, "購物", "event-fallback-category-selected");
    const selectedCategory = replies.at(-1).messages[0];
    assert.match(selectedCategory.text, /不明品項/);
    assert.match(selectedCategory.text, /購物/);
    assert.deepEqual(
      flexButtonActions(selectedCategory).map((action) => action.label),
      ["確認記帳", "取消", "更改類別"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("category corrections are learned only after confirmation and override future model guesses", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      const request = JSON.parse(options.body);
      const input = request.contents[0].parts[0].text;
      return makeModelResponse({
        intent: "expense",
        amount: input.includes("80") ? 80 : input.includes("公車") ? 45 : 120,
        category: "購物",
        description: input.includes("公車") ? "公車" : "拿鐵",
        date: currentTaipeiDate(),
      });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "拿鐵 120", "event-category-learning-first");
    const initialPreview = replies[0].messages[0];
    assert.match(initialPreview.text, /類別：購物/);
    assert.match(initialPreview.text, /品項：拿鐵/);
    assert.deepEqual(
      flexButtonActions(initialPreview).map((action) => action.label),
      ["確認記帳", "取消", "更改類別"],
    );

    await sendWebhook(database, "更改類別", "event-category-learning-options");
    assert.deepEqual(
      flexButtonActions(replies[1].messages[0])
        .map((action) => action.text)
        .slice(0, 9),
      ["購物", "吃喝", "交通", "娛樂", "生活", "學習", "醫療", "投資", "旅行"],
    );

    await sendWebhook(database, "吃喝", "event-category-learning-select");
    assert.equal(database.pendingExpenses.get(USER_ID).category, "吃喝");
    assert.equal(database.expenseCategoryLearnings.size, 0);
    assert.match(messageText(replies[2].messages[0]), /類別：吃喝/);
    assert.match(messageText(replies[2].messages[0]), /品項：拿鐵/);
    assert.deepEqual(
      flexButtonActions(replies[2].messages[0]).map((action) => action.label),
      ["確認記帳", "取消", "更改類別"],
    );

    await sendWebhook(database, "確認", "event-category-learning-confirm");
    assert.equal(database.expenses[0].category, "吃喝");
    assert.equal(database.expenseCategoryLearnings.get(`${USER_ID}|拿鐵`), "吃喝");

    await sendWebhook(database, "拿鐵 80", "event-category-learning-repeat");
    assert.equal(database.pendingExpenses.get(USER_ID).amount, 80);
    assert.equal(database.pendingExpenses.get(USER_ID).category, "吃喝");
    assert.match(messageText(replies[4].messages[0]), /類別：吃喝/);
    assert.match(messageText(replies[4].messages[0]), /品項：拿鐵/);

    await sendWebhook(database, "公車 45", "event-category-learning-cancel-start");
    await sendWebhook(database, "更改類別", "event-category-learning-cancel-options");
    await sendWebhook(database, "交通", "event-category-learning-cancel-select");
    await sendWebhook(database, "取消", "event-category-learning-cancel");
    assert.equal(database.expenseCategoryLearnings.has(`${USER_ID}|公車`), false);
    assert.equal(database.pendingExpenses.has(USER_ID), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unknown expense categories prompt choices for spaced and unspaced amount formats", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      const input = JSON.parse(options.body).contents[0].parts[0].text;
      if (input === "iPhone15") {
        return makeModelResponse({
          intent: "expense",
          amount: 15,
          category: "未分類",
          description: "iPhone",
          date: currentTaipeiDate(),
        });
      }
      return makeModelResponse({ intent: "unknown" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    const inputs = [
      { text: "手搖飲 120", description: "手搖飲", amount: 120 },
      { text: "便當     150", description: "便當", amount: 150 },
      { text: "捷運45", description: "捷運", amount: 45 },
      { text: "iPhone15", description: "iPhone", amount: 15 },
      { text: "80   雨傘", description: "雨傘", amount: 80 },
      { text: "NT$ 1,200 咖啡機", description: "咖啡機", amount: 1200 },
    ];
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index];
      await sendWebhook(database, input.text, `event-unknown-category-${index}`);
      const prompt = replies.at(-1).messages[0];
      assert.equal(
        prompt.text,
        "無法可靠判斷這筆記帳的類別，於下方選項選擇類別：",
      );
      assert.deepEqual(
        flexButtonActions(prompt).map((action) => action.label),
        ["購物", "吃喝", "交通", "娛樂", "生活", "學習", "醫療", "投資", "旅行", "取消"],
      );
      assert.equal(database.pendingExpenses.has(USER_ID), false);
      assert.deepEqual(database.pendingExpenseCategoryRequests.get(USER_ID), {
        amount: input.amount,
        description: input.description,
        occurred_at: `${currentTaipeiDate()}T04:00:00.000Z`,
      });

      await sendWebhook(database, "吃喝", `event-unknown-category-select-${index}`);
      const preview = replies.at(-1).messages[0];
      assert.ok(
        preview.text.includes(
          `類別：吃喝\n品項：${input.description}\n金額：NT$${input.amount}`,
        ),
      );
      assert.deepEqual(
        flexButtonActions(preview).map((action) => action.label),
        ["確認記帳", "取消", "更改類別"],
      );
      assert.equal(database.pendingExpenseCategoryRequests.has(USER_ID), false);
      assert.equal(database.pendingExpenses.get(USER_ID).description, input.description);

      if (index === 0) {
        await sendWebhook(database, "確認", "event-unknown-category-confirm");
        assert.equal(database.expenses[0].category, "吃喝");
        assert.equal(database.expenseCategoryLearnings.get(`${USER_ID}|手搖飲`), "吃喝");
      } else {
        await sendWebhook(database, "取消", `event-unknown-category-cancel-${index}`);
      }
    }

    assert.equal(database.expenses.length, 1);
    assert.equal(database.unansweredQuestions.length, 0);
    assert.equal(database.expenseCategoryLearnings.has(`${USER_ID}|捷運`), false);
    assert.equal(database.expenseCategoryLearnings.has(`${USER_ID}|雨傘`), false);
    assert.equal(database.expenseCategoryLearnings.has(`${USER_ID}|咖啡機`), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unknown questions are saved in D1 and shown in the authenticated dashboard", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      return makeModelResponse({ intent: "unknown" });
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "能不能幫我規劃一趟旅行", "event-unanswered-question");
    assert.equal(database.unansweredQuestions.length, 1);
    assert.equal(database.unansweredQuestions[0].question, "能不能幫我規劃一趟旅行");
    assert.equal(database.pendingExpenses.has(USER_ID), false);
    assert.match(messageText(replies[0].messages[0]), /尚未建立記帳/);
    assert.match(messageText(replies[0].messages[0]), /購物、吃喝、交通、娛樂、生活、學習、醫療、投資、旅行/);

    const dashboardResponse = await worker.fetch(
      new Request("https://worker.test/api/dashboard?page=1", {
        headers: {
          Authorization: `Basic ${btoa("admin:dashboard-password")}`,
        },
      }),
      makeEnv(database),
      { waitUntil: () => {} },
    );
    assert.equal(dashboardResponse.status, 200);
    const dashboard = await dashboardResponse.json();
    assert.equal(dashboard.unanswered.count, 1);
    assert.equal(dashboard.unanswered.recent[0].question, "能不能幫我規劃一趟旅行");

    for (let id = 2; id <= 22; id += 1) {
      database.unansweredQuestions.push({
        id,
        question: id === 2 ? '=HYPERLINK("https://example.test")' : `未處理問題${id}`,
        created_at: `${currentTaipeiMonth()}-16 12:00:00`,
      });
    }
    const authHeaders = {
      Authorization: `Basic ${btoa("admin:dashboard-password")}`,
    };
    const unauthenticatedExport = await worker.fetch(
      new Request("https://worker.test/api/unanswered-questions.json"),
      makeEnv(database),
      { waitUntil: () => {} },
    );
    assert.equal(unauthenticatedExport.status, 401);

    const jsonResponse = await worker.fetch(
      new Request("https://worker.test/api/unanswered-questions.json", {
        headers: authHeaders,
      }),
      makeEnv(database),
      { waitUntil: () => {} },
    );
    const exportedJson = await jsonResponse.json();
    assert.equal(exportedJson.count, 22);
    assert.equal(exportedJson.questions.length, 22);
    assert.equal(exportedJson.questions[0].question, "能不能幫我規劃一趟旅行");
    assert.equal(exportedJson.questions.at(-1).question, "未處理問題22");

    const csvResponse = await worker.fetch(
      new Request("https://worker.test/api/unanswered-questions.csv", {
        headers: authHeaders,
      }),
      makeEnv(database),
      { waitUntil: () => {} },
    );
    const exportedCsv = await csvResponse.text();
    assert.match(exportedCsv, /使用者問題/);
    assert.match(exportedCsv, /'=HYPERLINK/);
    assert.match(exportedCsv, /未處理問題22/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("dashboard lists all saved unanswered questions and deletes only an authorized selected item", async () => {
  const database = new FakeDatabase();
  database.unansweredQuestions.push(
    { id: 1, question: "目前月份問題", created_at: `${currentTaipeiMonth()}-15 12:00:00` },
    { id: 2, question: "較早月份問題", created_at: "2000-01-15 12:00:00" },
  );
  const env = makeEnv(database);
  const authHeaders = {
    Authorization: `Basic ${btoa("admin:dashboard-password")}`,
  };
  const unauthenticatedDelete = await worker.fetch(
    new Request("https://worker.test/api/unanswered-questions/1", {
      method: "DELETE",
    }),
    env,
    { waitUntil: () => {} },
  );
  assert.equal(unauthenticatedDelete.status, 401);

  const dashboardResponse = await worker.fetch(
    new Request("https://worker.test/api/dashboard?page=1", { headers: authHeaders }),
    env,
    { waitUntil: () => {} },
  );
  const dashboard = await dashboardResponse.json();
  assert.equal(dashboard.unanswered.count, 2);
  assert.deepEqual(
    dashboard.unanswered.recent.map((item) => item.question),
    ["較早月份問題", "目前月份問題"],
  );

  const invalidIdResponse = await worker.fetch(
    new Request("https://worker.test/api/unanswered-questions/01", {
      method: "DELETE",
      headers: authHeaders,
    }),
    env,
    { waitUntil: () => {} },
  );
  assert.equal(invalidIdResponse.status, 400);

  const deleteResponse = await worker.fetch(
    new Request("https://worker.test/api/unanswered-questions/1", {
      method: "DELETE",
      headers: authHeaders,
    }),
    env,
    { waitUntil: () => {} },
  );
  assert.equal(deleteResponse.status, 200);
  assert.deepEqual(database.unansweredQuestions.map((item) => item.id), [2]);

  const missingResponse = await worker.fetch(
    new Request("https://worker.test/api/unanswered-questions/1", {
      method: "DELETE",
      headers: authHeaders,
    }),
    env,
    { waitUntil: () => {} },
  );
  assert.equal(missingResponse.status, 404);
});

test("processing failures are recorded when the fallback reply is sent", async () => {
  const database = new FakeDatabase();
  const prepare = database.prepare.bind(database);
  database.prepare = (query) => {
    const statement = prepare(query);
    if (query.includes("FROM bot_model_status")) {
      statement.first = async () => {
        throw new Error("test database read failure");
      };
    }
    return statement;
  };
  const replies = [];
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  globalThis.fetch = async (_url, options) => {
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  console.error = () => {};
  try {
    await sendWebhook(database, "這筆訊息無法正常處理", "event-processing-failure");
    assert.equal(
      messageText(replies[0].messages[0]),
      "目前無法處理這則訊息，請稍後再試。",
    );
    assert.equal(database.unansweredQuestions[0].question, "這筆訊息無法正常處理");
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
});

test("function menu only shows report actions while quick entry still works directly", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "功能選單", "event-function-menu");
    const menuMessage = replies[0].messages[0];
    assert.deepEqual(
      flexButtonActions(menuMessage).map((action) => action.text),
      ["本月支出明細", "本月支出長條圖"],
    );

    await sendWebhook(database, "快速記帳", "event-quick-entry");
    assert.match(messageText(replies[1].messages[0]), /請輸入金額/);
    await sendWebhook(database, "250", "event-quick-entry-amount");
    assert.deepEqual(
      flexButtonActions(replies[2].messages[0])
        .map((action) => action.text)
        .filter((text) => text.startsWith("快速記帳類型:"))
        .map((text) => text.slice("快速記帳類型:".length)),
      ["購物", "吃喝", "交通", "娛樂", "生活", "學習", "醫療", "投資", "旅行"],
    );
    assert.ok(flexButtonActions(replies[2].messages[0]).some(
      (action) => action.text === "快速記帳類型:交通",
    ));
    await sendWebhook(database, "快速記帳類型:交通", "event-quick-entry-category");
    assert.match(messageText(replies[3].messages[0]), /請輸入品項/);
    await sendWebhook(database, "公車", "event-quick-entry-item");
    assert.ok(flexButtonActions(replies[4].messages[0]).some(
      (action) => action.type === "datetimepicker",
    ));
    await sendDatePostback(database, "2026-11-16", "event-quick-entry-date");
    assert.ok(flexButtonActions(replies[5].messages[0]).some(
      (action) => action.text === "確認",
    ));
    assert.equal(database.pendingExpenses.get(USER_ID).amount, 250);
    assert.equal(database.pendingExpenses.get(USER_ID).category, "交通");
    assert.equal(database.pendingExpenses.get(USER_ID).description, "公車");
    assert.equal(database.pendingExpenses.get(USER_ID).occurred_at, "2026-11-16T04:00:00.000Z");
    assert.equal(database.quickExpenseSessions.has(USER_ID), false);
    await sendWebhook(database, "確認", "event-quick-entry-confirm");
    assert.equal(database.expenses[0].amount, 250);
    assert.equal(database.expenses[0].occurred_at, "2026-11-16T04:00:00.000Z");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("greetings and unclear repair requests receive helpful replies without being logged as unanswered", async () => {
  const database = new FakeDatabase();
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "嗨", "event-greeting");
    await sendWebhook(database, "修理", "event-repair-clarification");
    await sendWebhook(database, "刪除所有記帳", "event-bulk-delete");
    await sendWebhook(database, "10月", "event-month-clarification");

    assert.match(messageText(replies[0].messages[0]), /你好/);
    assert.match(messageText(replies[1].messages[0]), /請補充品項與金額/);
    assert.match(messageText(replies[2].messages[0]), /不支援一次刪除所有記帳/);
    assert.match(messageText(replies[3].messages[0]), /10月統計/);
    assert.equal(database.expenses.length, 0);
    assert.equal(database.unansweredQuestions.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("month-specific summary, expense list, and chart use the requested month", async () => {
  const database = new FakeDatabase();
  const month = currentTaipeiMonth();
  const [yearText, monthText] = month.split("-");
  const monthNumber = Number(monthText);
  const previousMonth =
    monthNumber === 1
      ? `${Number(yearText) - 1}-12`
      : `${yearText}-${String(monthNumber - 1).padStart(2, "0")}`;
  const [previousYear, previousMonthNumberText] = previousMonth.split("-");
  const previousMonthNumber = Number(previousMonthNumberText);
  database.expenses.push(
    {
      id: 1,
      user_id: USER_ID,
      amount: 500,
      category: "生活",
      description: "水龍頭修理",
      occurred_at: `${previousMonth}-17T04:00:00.000Z`,
    },
    {
      id: 2,
      user_id: USER_ID,
      amount: 200,
      category: "吃喝",
      description: "本月午餐",
      occurred_at: `${month}-18T04:00:00.000Z`,
    },
  );
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      throw new Error("Month-specific local commands must not call Gemini.");
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(
      database,
      `${previousYear}年${previousMonthNumber}月統計`,
      "event-month-summary",
    );
    assert.ok(
      messageText(replies[0].messages[0]).includes(
        `${previousMonth} 支出共 NT$500，共 1 筆`,
      ),
    );

    await sendWebhook(
      database,
      `${previousYear}年${previousMonthNumber}月支出明細`,
      "event-month-expenses",
    );
    const historicalDetails = replies[1].messages[0];
    assert.equal(historicalDetails.type, "flex");
    assert.match(JSON.stringify(historicalDetails.contents), new RegExp(`${previousMonth}-17`));
    assert.match(JSON.stringify(historicalDetails.contents), /水龍頭修理/);
    assert.doesNotMatch(JSON.stringify(historicalDetails.contents), /本月午餐/);

    await sendWebhook(
      database,
      `${previousYear}年${previousMonthNumber}月圖表`,
      "event-month-chart",
    );
    assert.ok(replies[2].messages[0].altText.includes(previousMonth));
    assert.match(JSON.stringify(replies[2].messages[0].contents), /生活/);
    assert.ok(JSON.stringify(replies[2].messages[0].contents).includes("NT$500"));

    await sendWebhook(database, `${monthNumber}月支出明細`, "event-current-month-expenses");
    const currentDetails = JSON.stringify(replies[3].messages[0].contents);
    assert.match(currentDetails, /本月午餐/);
    assert.doesNotMatch(currentDetails, /水龍頭修理/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("historical month details use the visual list and keep the selected month when paging", async () => {
  const database = new FakeDatabase();
  const [yearText, monthText] = currentTaipeiMonth().split("-");
  const monthNumber = Number(monthText);
  const previousMonth =
    monthNumber === 1
      ? `${Number(yearText) - 1}-12`
      : `${yearText}-${String(monthNumber - 1).padStart(2, "0")}`;
  const [previousYear, previousMonthNumberText] = previousMonth.split("-");
  const previousMonthNumber = Number(previousMonthNumberText);
  for (let index = 1; index <= 11; index += 1) {
    database.expenses.push({
      id: index,
      user_id: USER_ID,
      amount: index * 10,
      category: "購物",
      description: `歷史品項${index}`,
      occurred_at: `${previousMonth}-${String(index).padStart(2, "0")}T04:00:00.000Z`,
    });
  }
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      throw new Error("Historical month details must not call Gemini.");
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(
      database,
      `${previousYear}年${previousMonthNumber}月明細`,
      "event-historical-month-page-one",
    );
    const firstPage = replies[0].messages[0];
    assert.equal(firstPage.type, "flex");
    const firstText = JSON.stringify(firstPage.contents);
    assert.match(firstText, new RegExp(`${previousMonth}-11`));
    assert.match(firstText, new RegExp(`${previousMonth}-02`));
    assert.doesNotMatch(firstText, new RegExp(`${previousMonth}-01`));
    assert.equal(firstText.match(/歷史品項\d+/gu)?.length, 10);
    assert.ok(flexButtonActions(firstPage).some((action) => action.text === "下一頁"));

    await sendWebhook(database, "下一頁", "event-historical-month-page-two");
    const secondPage = replies.at(-1).messages[0];
    assert.equal(secondPage.type, "flex");
    const secondText = JSON.stringify(secondPage.contents);
    assert.match(secondText, new RegExp(`${previousMonth}-01`));
    assert.match(secondText, /歷史品項1/);
    assert.doesNotMatch(secondText, /歷史品項11/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("yearly detail queries show a paginated visual list", async () => {
  const database = new FakeDatabase();
  for (let index = 1; index <= 11; index += 1) {
    const month = String(index).padStart(2, "0");
    database.expenses.push({
      id: index,
      user_id: USER_ID,
      amount: index * 100,
      category: "購物",
      description: `年度品項${index}`,
      occurred_at: `2025-${month}-10T04:00:00.000Z`,
    });
  }
  database.expenses.push({
    id: 12,
    user_id: USER_ID,
    amount: 999,
    category: "吃喝",
    description: "其他年度品項",
    occurred_at: "2024-12-31T04:00:00.000Z",
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      throw new Error("Yearly detail commands must be handled locally.");
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "查詢 2025 年的支出明細", "event-year-expense-details");
    const firstPage = replies[0].messages[0];
    assert.equal(firstPage.type, "flex");
    const firstText = JSON.stringify(firstPage.contents);
    assert.match(firstText, /2025-11-10/);
    assert.match(firstText, /年度品項2/);
    assert.doesNotMatch(firstText, /年度品項1"/);
    assert.doesNotMatch(firstText, /其他年度品項/);
    assert.match(firstText, /合計 NT\$6,600/);
    assert.ok(flexButtonActions(firstPage).some((action) => action.text === "下一頁"));

    await sendWebhook(database, "下一頁", "event-year-expense-details-next");
    const secondPage = replies.at(-1).messages[0];
    assert.equal(secondPage.type, "flex");
    const secondText = JSON.stringify(secondPage.contents);
    assert.match(secondText, /2025-01-10/);
    assert.match(secondText, /年度品項1/);
    assert.doesNotMatch(secondText, /年度品項2/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("previous week expenses are handled locally even when Gemini is unavailable", async () => {
  const database = new FakeDatabase();
  database.modelStatus = {
    available: 0,
    checked_at: new Date(Date.now() - 6 * 60 * 1000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19),
  };
  const today = new Date(`${currentTaipeiDate()}T00:00:00.000Z`);
  const mondayOffset = (today.getUTCDay() + 6) % 7;
  const thisWeekMonday = new Date(today);
  thisWeekMonday.setUTCDate(thisWeekMonday.getUTCDate() - mondayOffset);
  const previousMonday = new Date(thisWeekMonday);
  previousMonday.setUTCDate(previousMonday.getUTCDate() - 7);
  const previousWeekDate = previousMonday.toISOString().slice(0, 10);
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 280,
    category: "吃喝",
    description: "上週午餐",
    occurred_at: `${previousWeekDate}T04:00:00.000Z`,
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      throw new Error("A local relative-week command must not call Gemini.");
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "上週花費", "event-previous-week-expenses");
    const previousWeek = replies[0].messages[0];
    assert.equal(previousWeek.type, "flex");
    assert.match(JSON.stringify(previousWeek.contents), new RegExp(previousWeekDate));
    assert.match(JSON.stringify(previousWeek.contents), /上週午餐/);
    assert.equal(database.unansweredQuestions.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("bare month details are handled locally even when the model is marked unavailable", async () => {
  const database = new FakeDatabase();
  const year = currentTaipeiMonth().slice(0, 4);
  database.modelStatus = {
    available: 0,
    checked_at: new Date(Date.now() - 6 * 60 * 1000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19),
  };
  database.expenses.push({
    id: 1,
    user_id: USER_ID,
    amount: 350,
    category: "生活",
    description: "十月水電費",
    occurred_at: `${year}-10-08T04:00:00.000Z`,
  });
  const replies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (isGeminiApiUrl(url)) {
      throw new Error("A local month command must not call Gemini.");
    }
    replies.push(JSON.parse(options.body));
    return new Response(null, { status: 200 });
  };
  try {
    await sendWebhook(database, "10月明細", "event-october-short-details");
    assert.equal(replies[0].messages[0].type, "flex");
    assert.ok(JSON.stringify(replies[0].messages[0].contents).includes(`${year}-10-08`));
    assert.ok(JSON.stringify(replies[0].messages[0].contents).includes("十月水電費"));
    assert.equal(database.unansweredQuestions.length, 0);

    await sendWebhook(database, "10月記帳明細", "event-october-account-details");
    assert.equal(replies[1].messages[0].type, "flex");
    assert.ok(JSON.stringify(replies[1].messages[0].contents).includes(`${year}-10-08`));
    assert.ok(JSON.stringify(replies[1].messages[0].contents).includes("十月水電費"));
    assert.equal(database.unansweredQuestions.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("authenticated dashboard setup creates and links a LINE Rich Menu", async () => {
  const database = new FakeDatabase();
  const apiCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    apiCalls.push({ url: String(url), options });
    if (String(url) === "https://api.line.me/v2/bot/richmenu") {
      return Response.json({ richMenuId: "richmenu-test" });
    }
    return new Response(null, { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://worker.test/api/line-rich-menu/setup", {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa("admin:dashboard-password")}`,
        },
      }),
      makeEnv(database),
      { waitUntil: () => {} },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { configured: true });
    assert.equal(database.richMenuConfig.rich_menu_id, "richmenu-test");
    assert.equal(database.richMenuConfig.image_uploaded, 1);
    assert.equal(apiCalls.length, 3);
    const newMenu = JSON.parse(apiCalls[0].options.body);
    assert.deepEqual(newMenu.size, { width: 2500, height: 843 });
    assert.deepEqual(
      newMenu.areas.map((area) => area.action.text),
      ["本月支出明細", "本月支出長條圖"],
    );
    assert.ok(apiCalls.at(-1).url.includes(`/user/${USER_ID}/richmenu/richmenu-test`));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("authenticated dashboard setup replaces an existing four-action Rich Menu", async () => {
  const database = new FakeDatabase();
  database.richMenuConfig = { rich_menu_id: "richmenu-old", image_uploaded: 1 };
  const apiCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const requestUrl = String(url);
    apiCalls.push({ url: requestUrl, options });
    if (requestUrl.endsWith("/richmenu/richmenu-old") && !options.method) {
      return Response.json({
        size: { width: 2500, height: 1686 },
        areas: [
          { action: { type: "message", text: "快速記帳" } },
          { action: { type: "message", text: "修改記帳" } },
          { action: { type: "message", text: "本月支出明細" } },
          { action: { type: "message", text: "本月支出長條圖" } },
        ],
      });
    }
    if (requestUrl === "https://api.line.me/v2/bot/richmenu") {
      return Response.json({ richMenuId: "richmenu-new" });
    }
    return new Response(null, { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://worker.test/api/line-rich-menu/setup", {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa("admin:dashboard-password")}`,
        },
      }),
      makeEnv(database),
      { waitUntil: () => {} },
    );

    assert.equal(response.status, 200);
    assert.equal(database.richMenuConfig.rich_menu_id, "richmenu-new");
    assert.equal(database.richMenuConfig.image_uploaded, 1);
    assert.ok(
      apiCalls.some(
        (call) =>
          call.options.method === "DELETE" &&
          call.url.endsWith("/richmenu/richmenu-old"),
      ),
    );
    const createCall = apiCalls.find(
      (call) => call.url === "https://api.line.me/v2/bot/richmenu",
    );
    assert.deepEqual(
      JSON.parse(createCall.options.body).areas.map((area) => area.action.text),
      ["本月支出明細", "本月支出長條圖"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("authenticated dashboard setup reuses an existing two-action Rich Menu", async () => {
  const database = new FakeDatabase();
  database.richMenuConfig = { rich_menu_id: "richmenu-current", image_uploaded: 1 };
  const apiCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const requestUrl = String(url);
    apiCalls.push({ url: requestUrl, options });
    if (requestUrl.endsWith("/richmenu/richmenu-current") && !options.method) {
      return Response.json({
        size: { width: 2500, height: 843 },
        areas: [
          { action: { type: "message", text: "本月支出明細" } },
          { action: { type: "message", text: "本月支出長條圖" } },
        ],
      });
    }
    return new Response(null, { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://worker.test/api/line-rich-menu/setup", {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa("admin:dashboard-password")}`,
        },
      }),
      makeEnv(database),
      { waitUntil: () => {} },
    );

    assert.equal(response.status, 200);
    assert.equal(database.richMenuConfig.rich_menu_id, "richmenu-current");
    assert.equal(
      apiCalls.some((call) => call.url === "https://api.line.me/v2/bot/richmenu"),
      false,
    );
    assert.equal(
      apiCalls.some((call) => call.options.method === "DELETE"),
      false,
    );
    assert.ok(
      apiCalls.at(-1).url.endsWith(`/user/${USER_ID}/richmenu/richmenu-current`),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
