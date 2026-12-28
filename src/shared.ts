/** 跨模組共用的 Worker 綁定型別；敏感值由 Cloudflare Secrets 或本機 vars 提供。 */
export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  DASHBOARD_PASSWORD: string;
  AI: Ai;
  AI_GATEWAY_ID: string;
  AI_GATEWAY_URL: string;
  CF_AIG_TOKEN: string;
  GEMINI_API_KEY: string;
  LINE_ALLOWED_USER_ID: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  LINE_CHANNEL_SECRET: string;
}

export interface LineWebhookEvent {
  type?: string;
  replyToken?: string;
  webhookEventId?: string;
  source?: { userId?: string };
  message?: { type?: string; text?: string };
  postback?: { data?: string; params?: { date?: string } };
}

/** 快速記帳逐步收集資料時保存的狀態；過期後會清除並要求使用者重新開始。 */
export interface QuickExpenseSession {
  step: "amount" | "category" | "description" | "date";
  amount: number | null;
  category: string | null;
  description: string | null;
  updated_at: string;
}

export interface Expense {
  amount: number;
  category: string;
  description: string;
  occurredAt: string;
}

/** 刪除／編輯記帳時用來定位原紀錄的條件；latest 表示只取最新一筆。 */
export interface ExpenseDeletionCriteria {
  description?: string;
  category?: string;
  amount?: number;
  date?: string;
  latest: boolean;
}

export interface GeminiUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface LineQuickReplyItem {
  type: "action";
  action:
    | { type: "message"; label: string; text: string }
    | { type: "uri"; label: string; uri: string }
    | {
        type: "datetimepicker";
        label: string;
        data: string;
        mode: "date";
        initial?: string;
      };
}

export interface LineTextMessage {
  type: "text";
  text: string;
  quickReply?: { items: LineQuickReplyItem[] };
}

export interface LineFlexTextComponent {
  type: "text";
  text: string;
  size?: "xs" | "sm" | "md" | "lg";
  weight?: "regular" | "bold";
  color?: string;
  align?: "start" | "center" | "end";
  flex?: number;
  wrap?: boolean;
}

export interface LineFlexBoxComponent {
  type: "box";
  layout: "vertical" | "horizontal";
  spacing?: string;
  paddingAll?: string;
  flex?: number;
  height?: string;
  backgroundColor?: string;
  cornerRadius?: string;
  contents: LineFlexComponent[];
}

export interface LineFlexSeparatorComponent {
  type: "separator";
  margin?: string;
  color?: string;
}

export interface LineFlexButtonComponent {
  type: "button";
  action:
    | { type: "message"; label: string; text: string }
    | { type: "uri"; label: string; uri: string }
    | {
        type: "datetimepicker";
        label: string;
        data: string;
        mode: "date";
        initial?: string;
      };
  style?: "primary" | "secondary" | "link";
  color?: string;
  height?: "sm" | "md";
  adjustMode?: "shrink-to-fit";
  flex?: number;
}

export type LineFlexComponent =
  | LineFlexTextComponent
  | LineFlexBoxComponent
  | LineFlexSeparatorComponent
  | LineFlexButtonComponent;

export interface LineFlexMessage {
  type: "flex";
  altText: string;
  quickReply?: { items: LineQuickReplyItem[] };
  contents: {
    type: "bubble";
    body: LineFlexBoxComponent;
    footer?: LineFlexBoxComponent;
  };
}

export type LineMessage = LineTextMessage | LineFlexMessage;
export type LineReply = string | LineMessage[];

export type ParsedMessage =
  | { intent: "recent_expenses" }
  | { intent: "monthly_total" }
  | { intent: "monthly_list" }
  | { intent: "category_summary" }
  | { intent: "expense_search"; startDate: string; endDate: string; category?: string }
  | { intent: "budget_query" }
  | { intent: "budget_set"; amount: number }
  | { intent: "delete_expense"; criteria: ExpenseDeletionCriteria }
  | { intent: "edit_expense"; criteria: ExpenseDeletionCriteria; changes?: ExpenseEditChanges }
  | { intent: "help" }
  | { intent: "expense"; expense: Expense }
  | { intent: "unknown" };

export interface ExpenseEditChanges {
  amount?: number;
  category?: string;
  description?: string;
  date?: string;
}

// 類別順序同時用於 LINE 圖表配色，新增類別時要同步確認顏色陣列。
export const CATEGORIES = [
  "購物",
  "吃喝",
  "交通",
  "娛樂",
  "生活",
  "學習",
  "醫療",
  "投資",
  "旅行",
] as const;

export const CATEGORY_CHART_COLORS = [
  "#e29c3d",
  "#176b58",
  "#3384a5",
  "#d45d5d",
  "#9a6ac1",
  "#d17b45",
  "#70a64b",
  "#5c6bc0",
  "#7b8794",
];

// 業務輸入上限：金額以新台幣整數計，月預算上限避免異常值污染統計。
export const MAX_AMOUNT = 1_000_000;
export const MAX_MONTHLY_BUDGET = 100_000_000;
export const GEMINI_MODEL = "gemini-3.5-flash-lite";
export const WORKERS_AI_FALLBACK_MODEL = "@cf/google/gemma-4-26b-a4b-it";
export const EXPENSES_PAGE_SIZE = 10;
export const MONTHLY_LIST_PAGE_SIZE = 10;
export const PENDING_EDIT_TARGET_MINUTES = 10;
export const QUICK_EXPENSE_SESSION_TTL_MS = 15 * 60 * 1000;
// 共用格式器與固定指令規則在模組載入時建立一次，避免每則訊息重複配置。
const TAIPEI_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export const REPORT_NUMBER_FORMATTER = new Intl.NumberFormat("zh-TW");
export const MANUAL_EXPENSE_PATTERN = new RegExp(
  `^指令記帳\\s+(\\d{1,9})\\s+(${CATEGORIES.join("|")})\\s+(.+?)(?:\\s+(\\d{4}-\\d{2}-\\d{2}))?$`,
  "u",
);
export const LIFF_ID = "2013180256-gmoD3KCw";
export const LIFF_URL = `https://liff.line.me/${LIFF_ID}`;
export type QuickReplyAction =
  | { label: string; text: string }
  | { label: string; uri: string };
export const FUNCTION_MENU_ACTIONS = [
  { label: "開啟記帳儀表板", uri: LIFF_URL },
  { label: "本月支出明細", text: "本月支出明細" },
  { label: "本月支出長條圖", text: "本月支出長條圖" },
];

export function taipeiDate(): string {
  // 用明確的台北時區產生 YYYY-MM-DD，不依賴 Worker 執行環境的預設時區。
  const parts = TAIPEI_DATE_FORMATTER.formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((value) => value.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export interface ExpenseMatch {
  id: number;
  amount: number;
  category: string;
  description: string;
  occurred_at: string;
}

export function makeQuickReplyItems(actions: QuickReplyAction[]): LineQuickReplyItem[] {
  return actions.map((action) => ({
    type: "action",
    action: "text" in action
      ? { type: "message", label: action.label, text: action.text }
      : { type: "uri", label: action.label, uri: action.uri },
  }));
}

export function isDate(value: string): boolean {
  // 先檢查格式，再 round-trip 驗證日曆日期，拒絕 2026-02-31 這類不存在日期。
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
