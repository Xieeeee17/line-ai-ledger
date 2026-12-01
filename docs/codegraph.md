# Codegraph：LINE AI 記帳機器人

本文描述目前程式的主要模組、HTTP 路由、訊息流程、資料表與安全邊界。Worker 入口是 [`src/index.ts`](../src/index.ts)，功能依領域拆分於下列模組。

## 程式模組

| 模組 | 職責 |
| --- | --- |
| [`src/index.ts`](../src/index.ts) | Worker HTTP 入口、路由與方法限制；處理健康檢查、儀表板、管理 API、LINE webhook。 |
| [`src/line.ts`](../src/line.ts) | LINE HMAC-SHA256簽章驗證、白名單、webhook event 去重、事件序列處理及 Reply API。 |
| [`src/expenses.ts`](../src/expenses.ts) | 記帳協調器；快速輸入、本機指令、Gemini 備援、查詢、預算、確認／編輯／刪除／復原。 |
| [`src/gemini.ts`](../src/gemini.ts) | 透過 Cloudflare AI Gateway 呼叫 Gemini；Gemini 不可用時經同一 Gateway 呼叫 Workers AI 備援；解析 JSON、逐欄驗證、記錄 token 用量及區分暫時性不可用。 |
| [`src/dashboard.ts`](../src/dashboard.ts) | HTTP Basic Auth、儀表板資料、日期篩選、CSV／JSON 匯出、刪除復原及 Rich Menu。 |
| [`src/shared.ts`](../src/shared.ts) | Environment 型別、LINE 型別、類別／上限／TTL、台北日期與共用格式器。 |
| [`public/dashboard.html`](../public/dashboard.html) | 靜態管理介面；顯示摘要、圖表、Gemini 用量、未處理訊息及記帳列表。 |

## 元件關係

```mermaid
flowchart LR
  User[LINE 使用者] -->|文字或 postback| Webhook["POST /webhook"]
  Webhook --> Signature[驗證 LINE簽章]
  Signature --> Allowlist[允許使用者檢查]
  Allowlist --> Dedup[D1 event 去重]
  Dedup --> Local[本機指令與快速記帳]
  Local -->|無法由本機處理且模型可用| Gateway[Cloudflare AI Gateway]
  Gateway --> Gemini[Google Gemini API]
  Gemini -->|失敗或逾時| WorkersAI[Cloudflare Workers AI]
  Gateway --> WorkersAI
  Gemini --> Validate[JSON 與業務欄位驗證]
  WorkersAI --> Validate
  Validate --> Pending[D1 待確認資料]
  Local --> Pending
  Pending -->|確認| Expense[D1 正式記帳]
  Expense --> Budget[預算門檻更新與提醒]
  Local -->|查詢／編輯／刪除| D1[(Cloudflare D1)]
  D1 --> LineReply[LINE Reply API]
  Local --> LineReply

  Browser[管理者瀏覽器] -->|HTTP Basic Auth| Dashboard["儀表板與 /api 路由"]
  Dashboard --> D1
  Dashboard -->|建立／連結| LineAdmin[LINE Messaging API]
  Dashboard --> Assets[public 靜態資產]
```

## HTTP 路由

| 方法 | 路徑 | 驗證／用途 |
| --- | --- | --- |
| `GET` | `/` | 健康檢查；只回傳服務狀態，不讀取資料。 |
| `GET` | `/dashboard`、`/dashboard.html` | 靜態儀表板；需 HTTP Basic Auth。 |
| `GET` | `/api/dashboard?page=1&from=YYYY-MM-DD&to=YYYY-MM-DD` | 儀表板摘要、分類、預算、Gemini 用量、未處理訊息及記帳分頁。 |
| `GET` | `/api/expenses.csv` | 匯出符合指定日期範圍的全部記帳；需 Basic Auth。 |
| `GET` | `/api/unanswered-questions.csv`、`/api/unanswered-questions.json` | 匯出台北時間本月的未處理訊息。 |
| `DELETE` | `/api/unanswered-questions/{id}` | 刪除指定未處理訊息。 |
| `DELETE` | `/api/expenses/{id}` | 刪除允許使用者的指定記帳並建立 5 分鐘復原快照。 |
| `POST` | `/api/expenses/undo` | 復原最新的有效記帳刪除快照。 |
| `POST` | `/api/line-rich-menu/setup` | 建立或更新兩個選項的 Rich Menu，並連結至允許的 LINE 使用者。 |
| `POST` | `/webhook` | 驗證 LINE簽章後，以背景工作序列處理 webhook events。 |

所有管理 API 回應使用 `Cache-Control: no-store`；儀表板 HTML 由 ASSETS binding 提供。

## LINE 訊息流程

1. Worker 接收原始 webhook body，使用 `LINE_CHANNEL_SECRET` 計算 HMAC-SHA256簽章後才解析 JSON。
2. 事件只接受文字訊息或指定的快速記帳日期 postback，且來源 `userId` 必須等於 `LINE_ALLOWED_USER_ID`。
3. 有 webhook event ID 時先以資料表唯一鍵認領；重送事件插入失敗即略過。
4. 同一批事件在 `processEvents` 中序列處理。快速記帳狀態與本機指令優先於 Gemini。
5. 自然語言文字先送到 Gemini `generateContent` REST API；Gemini 發生網路、逾時或暫時性服務錯誤時改用 Workers AI，同時在 AI Gateway 設定的 Gateway 產生各自的請求記錄。兩種回應都只當不可信資料處理，需通過 JSON schema、日期、金額、類別與欄位內容驗證。
6. 新增、編輯及刪除先寫入待確認資料或選定目標，不直接修改正式記帳；確認後才進行 D1 batch 更新。
7. 處理失敗時嘗試回覆固定訊息「目前無法處理這則訊息」，並只保存原始文字／postback 日期與時間到 `unanswered_questions`。完整聊天及 Gemini 回覆不會保存。
8. 若 LINE 回覆失敗，會刪除 event認領紀錄讓重送可再處理；若回覆成功，失敗問題仍會記錄供儀表板檢視。

## 模型備援與指令路由

- 已知本機指令（查詢、預算、選單、快速記帳、確認、取消、編輯、刪除、復原）不依賴 Gemini。
- Gemini 不可用時使用 `@cf/google/gemma-4-26b-a4b-it` Workers AI 備援；`env.AI.run` 的 `gateway.id` 與 `AI_GATEWAY_ID` 相同，Gateway 請求包含 `workers-ai` 與 `expense-parser` tags。
- 如果設定了不同的 Gateway 名稱，`AI_GATEWAY_ID` 必須與 `AI_GATEWAY_URL` 中的 `<gateway_name>` 一致。
- 模型狀態為不可用時，最多每 5 分鐘探測一次；探測成功會更新狀態並通知使用者已恢復。
- 無法使用模型時仍保留本機指令、快速記帳、待確認編輯及完整格式 `指令記帳 金額 類別 品項 [YYYY-MM-DD]`。
- 類別固定為：購物、吃喝、交通、娛樂、生活、學習、醫療、投資、旅行。模型能可靠判斷時自動分類，否則從支出原文擷取金額與品項，提示使用者選類別後建立待確認記帳；確認過的人工更正會按使用者及完整品項名稱儲存並優先套用。
- 日期使用台北時區；金額不接受小數且上限為 1,000,000，預算上限為 100,000,000。

## 主要功能對應

| 功能 | 主要實作 |
| --- | --- |
| 快速記帳與日期 postback | `handleQuickExpenseFlow`、`handleQuickExpenseDatePostback`、`quick_expense_sessions` |
| 本機指令 | `handleLocalCommand`、`runCommandFallback` |
| 自然語言解析與備援 | `parseMessage`、`callGeminiApi`、`handleParsedMessage` |
| 新增確認 | `savePendingExpense`、`confirmPendingExpense` |
| 編輯確認與引導 | `requestExpenseEdit`、`applyPendingEditAmountFollowUp`、`confirmPendingExpenseEdit` |
| 刪除確認與復原 | `confirmPendingExpenseDeletion`、`restoreExpense` |
| 本月／最近／區間／月份查詢 | `getMonthlySummary`、`listRecentExpenses`、`getExpenseSearchPage`、`getMonthlyExpensesPage` |
| 類別圖表 | `getCategoryChartReply`、`getMonthlyCategoryAmounts` |
| 預算與門檻提醒 | `setMonthlyBudget`、`getBudgetSummary`、`getBudgetAlerts` |
| 儀表板資料與匯出 | `getDashboardData`、`exportExpensesCsv`、`exportUnansweredQuestions` |
| 儀表板刪除／復原 | `deleteDashboardExpense`、`deleteUnansweredQuestion`、`restoreLatestExpense` |
| LINE Rich Menu | `setupLineRichMenu`、`getRichMenuStatusText` |

## D1 資料表

資料表由 [`schema.sql`](../schema.sql) 建立或補齊。

| 資料用途 | 資料表 |
| --- | --- |
| 正式記帳與待確認新增 | `expenses`、`pending_expenses` |
| 待刪除、待編輯與編輯目標 | `pending_expense_deletions`、`pending_expense_edits`、`pending_expense_edit_targets` |
| 刪除後復原快照 | `expense_undo` |
| webhook 去重與 Gemini 可用狀態 | `processed_line_events`、`bot_model_status` |
| 區間／本月查詢分頁狀態 | `expense_query_sessions`、`monthly_expense_list_sessions` |
| 快速記帳暫存 | `quick_expense_sessions` |
| 人工更正類別及待套用更正 | `expense_category_learnings`、`pending_expense_category_corrections`、`pending_expense_category_selections`、`pending_expense_category_requests` |
| 預算及門檻發送紀錄 | `monthly_budgets` |
| 成功 Gemini 回應的 token 用量 | `gemini_usage` |
| 無法處理解或處理的問題 | `unanswered_questions` |
| Rich Menu 設定 | `line_rich_menu_config` |

主要索引：

- `expenses(user_id, occurred_at DESC)`
- `gemini_usage(user_id, created_at DESC)`
- `unanswered_questions(created_at DESC)`

## 儀表板資料範圍

- 本月支出、筆數、預算與類別圖表只計算台北時間當月資料。
- 記帳分頁可接受 `from`／`to` 日期範圍；未提供時不套用日期限制。
- 記帳 CSV 匯出全部符合範圍的結果，不受目前頁碼限制。
- 未處理訊息只匯出台北時間本月資料；儀表板列表固定顯示最新 20 筆。
- 新增未處理問題時會刪除前月份資料；一般成功操作不寫入此表。

## 安全與隱私邊界

- API key、LINE channel secret／access token、允許的使用者 ID 與儀表板密碼只從 Worker secrets 或本機 `.dev.vars` 讀取；不得寫入程式碼或本文件。
- 公開版本只提供 `wrangler.toml.example` 範本；實際 `wrangler.toml`（含 D1 database ID）僅供本機使用並由 `.gitignore` 排除。
- LINE webhook 必須通過簽章驗證，且資料操作限定在 `LINE_ALLOWED_USER_ID`；儀表板及匯出 API 必須通過 Basic Auth。
- Gemini 使用無狀態 `generateContent` 請求並經 Cloudflare AI Gateway 傳送；Workers AI 備援透過 AI binding 的 `gateway` 選項連到指定 Gateway。D1 只保存模型名稱與 input／output／total token 數字，不保存提示或完整回覆。AI Gateway 的請求記錄及內容保留依 Cloudflare Gateway 設定與方案而定。
- `unanswered_questions` 會保存無法理解或處理的使用者原文供管理者檢視；該表在收到新問題時清除前月份資料。一般成功處理的訊息不會存入這張表。
- 匯出 CSV 時會跳脫欄位並防止公式注入；儀表板將使用者文字作為文字節點顯示，不當作 HTML 執行。

## 效能與維護重點

- 儀表板獨立統計查詢使用 `Promise.all` 平行執行；記帳分頁及匯出使用參數化 SQL。
- LINE events 序列處理，避免快速輸入、待確認、分類更正及復原狀態互相覆蓋。
- 台北日期、報表數字格式器與固定指令規則在模組載入時建立一次。
- 新增及刪除復原使用 D1 batch，讓正式記帳與狀態快照在同一批次完成。
- 新增或調整類別時需同步更新 `CATEGORIES`、`CATEGORY_CHART_COLORS`、Gemini system instruction 與手動格式 regex；舊「餐飲／居家／教育」標籤由 `schema.sql` 遷移，舊「其他」保留供人工重新分類。
