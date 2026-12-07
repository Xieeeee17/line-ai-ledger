import {
  CATEGORIES,
  GEMINI_FALLBACK_MODEL,
  GEMINI_MODEL,
  MAX_AMOUNT,
  MAX_MONTHLY_BUDGET,
  WORKERS_AI_FALLBACK_MODEL,
} from "./shared.ts";
import { isDate, taipeiDate } from "./shared.ts";
import type {
  Env,
  Expense,
  ExpenseDeletionCriteria,
  ExpenseEditChanges,
  GeminiUsage,
  ParsedMessage,
} from "./shared.ts";

/** 將可重試的 Gemini 網路／服務錯誤與程式本身錯誤區分，供上層切換備援模式。 */
export class GeminiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiUnavailableError";
  }
}

/**
 * 將使用者文字交給 Gemini 分類，再把回傳 JSON 當作不可信資料逐欄驗證。
 * 只有通過型別、範圍、日期與類別檢查的結果才會交給記帳業務流程。
 */
export async function parseMessage(text: string, userId: string, env: Env): Promise<ParsedMessage> {
  const today = taipeiDate();
  // 明確要求固定 JSON schema 與台北日期語意；模型輸出仍須由下方程式驗證。
  const systemInstruction = [
    "你是台灣個人記帳助理。判斷使用者是在記錄支出、查詢、設定預算、刪除或修改記帳、詢問使用方式，還是其他內容。",
    "查詢最近消費明細（例如「最近買了什麼？」）輸出 {\"intent\":\"recent_expenses\"}，代表查詢最近 5 筆。",
    "查詢本月支出合計（例如「這個月花了多少？」）輸出 {\"intent\":\"monthly_total\"}。",
    "查詢本月記帳列表（例如「列出本月記帳」、「本月花了哪些錢？」）輸出 {\"intent\":\"monthly_list\"}。",
    "查詢某段日期範圍的記帳（例如「查 2026 年 10 月的消費」）輸出 {\"intent\":\"expense_search\",\"startDate\":\"YYYY-MM-DD\",\"endDate\":\"YYYY-MM-DD\",\"category\":類別或null}；查詢某年明細時，startDate 設為該年 01-01，endDate 設為該年 12-31。",
    "查詢類別支出圖表（例如「本月各類花多少？」）輸出 {\"intent\":\"category_summary\"}。",
    "詢問預算輸出 {\"intent\":\"budget_query\"}；設定預算輸出 {\"intent\":\"budget_set\",\"amount\":正整數}。",
    "刪除記帳輸出 JSON：{\"intent\":\"delete_expense\",\"description\":品項關鍵字或null,\"category\":類別或null,\"amount\":金額或null,\"date\":\"YYYY-MM-DD\"或null,\"latest\":布林值}。",
    "修改記帳輸出 JSON：{\"intent\":\"edit_expense\",\"criteria\":{\"description\":品項關鍵字或null,\"category\":類別或null,\"amount\":金額或null,\"date\":\"YYYY-MM-DD\"或null,\"latest\":布林值},\"changes\":{\"amount\":新金額或null,\"category\":新類別或null,\"description\":新品項或null,\"date\":\"YYYY-MM-DD\"或null}}。",
    "如果使用者只要求編輯某筆紀錄、但尚未提供新值（例如「編輯上一筆記帳」或「編輯 11/17 公車記帳」），仍輸出 edit_expense，changes 中所有欄位設為 null，讓助理接著詢問新金額；不可回覆 unknown，也不可猜新值。日期如 11/17 未寫年份時，使用目前年份。",
    "如果使用者在編輯引導中只回覆新金額（例如「改成 150 元」），輸出 edit_expense，criteria 使用 latest=true，changes.amount 設為 150。",
    "詢問如何使用或如何記帳（例如「我要怎麼記帳？」）輸出 {\"intent\":\"help\"}。",
    "類別定義：購物為非餐飲的一般商品；吃喝為餐點、飲料與外送；交通為大眾運輸、計程車、燃料與停車；娛樂為電影、遊戲與活動；生活為居住、水電與日常生活服務；學習為學費、課程與學習用品；醫療為看診、藥品與保健；投資為股票、基金等投資款；旅行為旅遊交通、住宿與行程支出。",
    `只要訊息是在記錄支出且有可辨識的品項與金額，就必須識別品項與金額。能可靠判斷類別時，輸出 expense 並從 ${CATEGORIES.join("、")} 中選一類；若無法可靠判斷類別，輸出 {"intent":"unknown"}，由助理請使用者選類別，不可猜測。`,
    `記錄一筆明確支出時，只輸出 JSON：{"intent":"expense","amount":整數,"category":"${CATEGORIES.join("|")}","description":"簡短品項","date":"YYYY-MM-DD"}。`,
    `指令格式「指令記帳 金額 類別 品項 [YYYY-MM-DD]」也視為支出，例如「指令記帳 120 吃喝 午餐」。類別只能是 ${CATEGORIES.join("、")}。`,
    `今天是 ${today}（台北時間）。未提日期時使用今天。`,
    "刪除/修改條件中的相對日期請換算成 YYYY-MM-DD；只有明確要求最近一筆才將 latest 設為 true。金額以新台幣整數表示；類別只能從提供的類別選。不能猜測缺失條件或修改值。收入或非支出且不屬於其他支援意圖的內容輸出 {\"intent\":\"unknown\"}。",
    "只輸出 JSON。查詢、預算、刪除、修改或詢問用法不可當作新增支出。",
  ].join(" ");

  let result: unknown;
  let responseModel = GEMINI_MODEL;
  try {
    const apiResult = await callGeminiApi(
      env.GEMINI_API_KEY,
      systemInstruction,
      text,
      env.AI_GATEWAY_URL,
      env.CF_AIG_TOKEN,
    );
    responseModel = apiResult.model;
    if (!apiResult.response.ok) {
      const errorMessage = await getGeminiErrorMessage(apiResult.response);
      throw new GeminiUnavailableError(
        `Gemini API request failed with status ${apiResult.response.status}: ${errorMessage}`,
      );
    }
    result = await apiResult.response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Network request failed";
    console.warn("Gemini unavailable; trying Cloudflare Workers AI fallback", message);
    try {
      const fallback = await env.AI.run(
        WORKERS_AI_FALLBACK_MODEL,
        {
          messages: [
            { role: "system", content: systemInstruction },
            { role: "user", content: text },
          ],
          response_format: { type: "json_object" },
          temperature: 0,
          max_tokens: 512,
        },
        {
          gateway: {
            id: env.AI_GATEWAY_ID,
          },
          tags: ["workers-ai", "expense-parser"],
          signal: AbortSignal.timeout(10_000),
        },
      );
      const fallbackText = fallback.choices[0]?.message.content;
      if (typeof fallbackText !== "string" || !fallbackText.trim()) {
        throw new Error("Workers AI returned an empty response");
      }
      responseModel = WORKERS_AI_FALLBACK_MODEL;
      result = {
        candidates: [{ content: { parts: [{ text: fallbackText }] } }],
        usageMetadata: {
          promptTokenCount: fallback.usage?.prompt_tokens ?? 0,
          candidatesTokenCount: fallback.usage?.completion_tokens ?? 0,
          totalTokenCount: fallback.usage?.total_tokens ?? 0,
        },
      };
    } catch (fallbackError) {
      const fallbackMessage =
        fallbackError instanceof Error ? fallbackError.message : "Workers AI request failed";
      console.error("Cloudflare Workers AI fallback failed", fallbackMessage);
      throw new GeminiUnavailableError(
        `Gemini and Cloudflare Workers AI are unavailable: ${fallbackMessage}`,
      );
    }
  }
  // 用量只記錄數字，不保存完整提示、回覆或聊天內容。
  const usage = getGeminiUsage(result);
  await env.DB.prepare(
    `INSERT INTO gemini_usage
      (user_id, model, input_tokens, output_tokens, total_tokens)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(userId, responseModel, usage.inputTokens, usage.outputTokens, usage.totalTokens)
    .run();

  const responseText = getGeminiResponse(result);
  if (!responseText) {
    return { intent: "unknown" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    // 模型可能未遵守 JSON 格式；無法解析時視為 unknown，不採用猜測結果。
    return { intent: "unknown" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { intent: "unknown" };
  }

  const value = parsed as Record<string, unknown>;
  if (
    value.intent === "recent_expenses" ||
    value.intent === "monthly_total" ||
    value.intent === "monthly_list" ||
    value.intent === "category_summary" ||
    value.intent === "budget_query" ||
    value.intent === "help"
  ) {
    return { intent: value.intent };
  }
  if (value.intent === "budget_set") {
    if (
      typeof value.amount !== "number" ||
      !Number.isSafeInteger(value.amount) ||
      value.amount < 1 ||
      value.amount > MAX_MONTHLY_BUDGET
    ) {
      return { intent: "unknown" };
    }
    return { intent: "budget_set", amount: value.amount };
  }
  if (value.intent === "expense_search") {
    const category =
      typeof value.category === "string" && CATEGORIES.includes(value.category as (typeof CATEGORIES)[number])
        ? value.category
        : undefined;
    if (
      typeof value.startDate !== "string" ||
      !isDate(value.startDate) ||
      typeof value.endDate !== "string" ||
      !isDate(value.endDate) ||
      value.startDate > value.endDate ||
      (value.category !== undefined &&
        value.category !== null &&
        (typeof value.category !== "string" ||
          !CATEGORIES.includes(value.category as (typeof CATEGORIES)[number])))
    ) {
      return { intent: "unknown" };
    }
    return {
      intent: "expense_search",
      startDate: value.startDate,
      endDate: value.endDate,
      ...(category ? { category } : {}),
    };
  }
  if (value.intent === "delete_expense") {
    const criteria = parseDeletionCriteria(value);
    if (!criteria) return { intent: "unknown" };
    return {
      intent: "delete_expense",
      criteria,
    };
  }
  if (value.intent === "edit_expense") {
    const criteria =
      typeof value.criteria === "object" && value.criteria !== null
        ? parseDeletionCriteria(value.criteria as Record<string, unknown>)
        : null;
    const changes = parseEditChanges(value.changes);
    if (!criteria || (hasEditChangeValues(value.changes) && !changes)) {
      return { intent: "unknown" };
    }
    return {
      intent: "edit_expense",
      criteria,
      ...(changes ? { changes } : {}),
    };
  }
  if (value.intent !== "expense") {
    return { intent: "unknown" };
  }

  if (
    typeof value.amount !== "number" ||
    !Number.isSafeInteger(value.amount) ||
    value.amount < 1 ||
    value.amount > MAX_AMOUNT ||
    typeof value.category !== "string" ||
    !CATEGORIES.includes(value.category as (typeof CATEGORIES)[number]) ||
    typeof value.description !== "string" ||
    !value.description.trim() ||
    value.description.length > 100 ||
    typeof value.date !== "string" ||
    !isDate(value.date)
  ) {
    return { intent: "unknown" };
  }

  // 台北當地日期以中午轉成 UTC，避免 UTC 日期邊界造成前後一天偏移。
  return {
    intent: "expense",
    expense: {
      amount: value.amount,
      category: value.category,
      description: value.description.trim(),
      occurredAt: new Date(`${value.date}T12:00:00+08:00`).toISOString(),
    },
  };
}

function parseDeletionCriteria(value: Record<string, unknown>): ExpenseDeletionCriteria | null {
  // 模型提供的定位條件逐項驗證；任一欄位不合法就整筆拒絕。
  const description = typeof value.description === "string" ? value.description.trim() : "";
  const category = typeof value.category === "string" ? value.category : undefined;
  const amount = typeof value.amount === "number" ? value.amount : undefined;
  const date = typeof value.date === "string" ? value.date : undefined;
  if (
    (value.description !== undefined &&
      value.description !== null &&
      (typeof value.description !== "string" || !description || description.length > 100)) ||
    (value.category !== undefined &&
      value.category !== null &&
      (typeof value.category !== "string" ||
        !CATEGORIES.includes(value.category as (typeof CATEGORIES)[number]))) ||
    (value.amount !== undefined &&
      value.amount !== null &&
      (typeof value.amount !== "number" ||
        !Number.isSafeInteger(value.amount) ||
        value.amount < 1 ||
        value.amount > MAX_AMOUNT)) ||
    (value.date !== undefined &&
      value.date !== null &&
      (typeof value.date !== "string" || !isDate(value.date))) ||
    (value.latest !== undefined && typeof value.latest !== "boolean")
  ) {
    return null;
  }
  return {
    ...(description ? { description } : {}),
    ...(category ? { category } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(date ? { date } : {}),
    latest: value.latest === true,
  };
}

function parseEditChanges(value: unknown): ExpenseEditChanges | null {
  if (typeof value !== "object" || value === null) return null;
  const changes = value as Record<string, unknown>;
  const amount = typeof changes.amount === "number" ? changes.amount : undefined;
  const category = typeof changes.category === "string" ? changes.category : undefined;
  const description =
    typeof changes.description === "string" ? changes.description.trim() : undefined;
  const date = typeof changes.date === "string" ? changes.date : undefined;
  if (
    (changes.amount !== undefined &&
      changes.amount !== null &&
      (typeof changes.amount !== "number" ||
        !Number.isSafeInteger(changes.amount) ||
        changes.amount < 1 ||
        changes.amount > MAX_AMOUNT)) ||
    (changes.category !== undefined &&
      changes.category !== null &&
      (typeof changes.category !== "string" ||
        !CATEGORIES.includes(changes.category as (typeof CATEGORIES)[number]))) ||
    (changes.description !== undefined &&
      changes.description !== null &&
      (typeof changes.description !== "string" ||
        !description ||
        description.length > 100)) ||
    (changes.date !== undefined &&
      changes.date !== null &&
      (typeof changes.date !== "string" || !isDate(changes.date)))
  ) {
    return null;
  }
  // 至少要有一個實際變更欄位，避免產生空白修改草稿。
  if (
    amount === undefined &&
    category === undefined &&
    description === undefined &&
    date === undefined
  ) {
    return null;
  }
  return {
    ...(amount !== undefined ? { amount } : {}),
    ...(category ? { category } : {}),
    ...(description ? { description } : {}),
    ...(date ? { date } : {}),
  };
}

function hasEditChangeValues(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const changes = value as Record<string, unknown>;
  return ["amount", "category", "description", "date"].some(
    (key) => changes[key] !== undefined && changes[key] !== null,
  );
}

async function getGeminiErrorMessage(response: Response): Promise<string> {
  const body = await response.text();
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const error = parsed.error;
      if (typeof error === "object" && error !== null && "message" in error) {
        const code = "code" in error && typeof error.code === "string" ? `${error.code}: ` : "";
        if (typeof error.message === "string") {
          return `${code}${error.message}`.slice(0, 500);
        }
      }
    }
  } catch {
    return body.slice(0, 500) || "No error details returned";
  }

  return body.slice(0, 500) || "No error details returned";
}

async function callGeminiApi(
  apiKey: string,
  systemInstruction: string,
  input: string,
  gatewayUrl: string,
  gatewayToken: string,
): Promise<{ response: Response; model: string }> {
  const maxRetries = 2;
  const requestTimeoutMs = 5_000;
  const overallTimeoutMs = 12_000;
  const startedAt = Date.now();
  const normalizedGatewayUrl = gatewayUrl.trim().replace(/\/+$/, "");
  const normalizedGatewayToken = gatewayToken.trim();
  if (!normalizedGatewayUrl || !normalizedGatewayToken) {
    throw new Error("AI Gateway URL and authentication token are required");
  }

  for (const model of [GEMINI_MODEL, GEMINI_FALLBACK_MODEL]) {
    const modelPath = `/v1/models/${encodeURIComponent(model)}:generateContent`;
    const endpoint = `${normalizedGatewayUrl}${modelPath}`;

    for (let attempt = 0; ; attempt += 1) {
      const remainingMs = overallTimeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw new DOMException("Gemini API request exceeded the overall timeout", "AbortError");
      }

      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
            "cf-aig-authorization": `Bearer ${normalizedGatewayToken}`,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ role: "user", parts: [{ text: input }] }],
            generationConfig: {
              responseMimeType: "application/json",
              thinkingConfig: { thinkingLevel: "low" },
            },
          }),
          signal: AbortSignal.timeout(Math.min(requestTimeoutMs, remainingMs)),
        });
      } catch (error) {
        if (attempt >= maxRetries) {
          throw error;
        }

        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= overallTimeoutMs) {
          throw new DOMException("Gemini API request exceeded the overall timeout", "AbortError");
        }

        console.warn(
          "Gemini API network request failed; retrying",
          error instanceof Error ? error.name : "UnknownError",
          attempt + 1,
        );
        const retryDelay = getGeminiRetryDelay(null, attempt);
        if (elapsedMs + retryDelay >= overallTimeoutMs) {
          throw new DOMException("Gemini API request exceeded the overall timeout", "AbortError");
        }
        await delay(retryDelay);
        continue;
      }

      if (
        model === GEMINI_MODEL &&
        response.status === 503
      ) {
        console.warn("Primary Gemini model returned 503; switching to Gemini 3.5 Flash Lite");
        break;
      }

      const retryable =
        response.status === 408 ||
        response.status === 425 ||
        response.status === 429 ||
        response.status === 499 ||
        response.status >= 500;
      if (!retryable || attempt >= maxRetries) {
        return { response, model };
      }

      console.warn(
        "Gemini API returned a transient status; retrying",
        response.status,
        attempt + 1,
      );
      const elapsedMs = Date.now() - startedAt;
      const retryDelay = getGeminiRetryDelay(response, attempt);
      if (elapsedMs + retryDelay >= overallTimeoutMs) {
        throw new DOMException("Gemini API request exceeded the overall timeout", "AbortError");
      }
      await delay(retryDelay);
    }
  }

  throw new GeminiUnavailableError("All configured Gemini models are unavailable");
}

function getGeminiRetryDelay(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const retryAt = Number.isFinite(seconds)
      ? Date.now() + seconds * 1000
      : Date.parse(retryAfter);
    if (Number.isFinite(retryAt)) {
      return Math.min(2500, Math.max(0, retryAt - Date.now()));
    }
  }
  return Math.min(2000, 500 * 2 ** attempt) + Math.floor(Math.random() * 201);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getGeminiUsage(result: unknown): GeminiUsage {
  // 外部 API 回應視為 unknown；欄位缺失或型別不符時以 0 計，不影響主流程。
  if (typeof result !== "object" || result === null || !("usageMetadata" in result)) {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  }
  const usage = result.usageMetadata;
  if (typeof usage !== "object" || usage === null) {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  }

  const inputTokens = getTokenCount("promptTokenCount" in usage ? usage.promptTokenCount : 0);
  const outputTokens = getTokenCount("candidatesTokenCount" in usage ? usage.candidatesTokenCount : 0);
  const totalTokens = getTokenCount("totalTokenCount" in usage ? usage.totalTokenCount : 0);
  return {
    inputTokens,
    outputTokens,
    totalTokens: totalTokens || inputTokens + outputTokens,
  };
}

function getTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function getGeminiResponse(result: unknown): string | null {
  // 只採用第一個候選回覆中的文字內容。
  if (typeof result !== "object" || result === null || !("candidates" in result)) {
    return null;
  }

  const candidates = result.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }

  const candidate = candidates[0];
  if (typeof candidate !== "object" || candidate === null || !("content" in candidate)) {
    return null;
  }

  const content = candidate.content;
  if (typeof content !== "object" || content === null || !("parts" in content) || !Array.isArray(content.parts)) {
    return null;
  }

  const parts: unknown[] = content.parts;
  const text = parts
    .filter(
      (part: unknown): part is { text: string } =>
        typeof part === "object" &&
        part !== null &&
        "text" in part &&
        typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("")
    .trim();
  return text || null;
}
