# LINE AI 記帳機器人

個人使用的 LINE Messaging API webhook，部署於 Cloudflare Workers，並以 Cloudflare D1 保存記帳資料與暫存狀態。系統透過 Cloudflare AI Gateway 呼叫 Gemini API 的 `gemini-3.5-flash-lite` 模型解析自然語言消費描述；新增、編輯與刪除都先建立待確認項目，使用者確認後才變更正式資料。Gemini 不可用時改用經 AI Gateway 設定的 Cloudflare Workers AI；兩者都不可用才切換到本機指令模式，並定期探測模型是否恢復。

系統元件、訊息流程、路由、資料表與安全邊界請參閱 [Codegraph 文件](docs/codegraph.md)。
Git 分支、提交、合併與刪除流程請參閱 [Git 分支工作流程](docs/git-branch-workflow.md)。

## 功能

- 驗證 LINE webhook 原始內容的 HMAC-SHA256簽章，只處理 `LINE_ALLOWED_USER_ID`。
- 使用 webhook event ID 去重，序列處理事件，避免重送及並行操作造成重複記帳。
- 支援繁體中文自然語言新增、查詢、編輯、刪除與預算；模型輸出經金額、日期、類別及欄位驗證後才進入流程。
- 記帳分類為購物、吃喝、交通、娛樂、生活、學習、醫療、投資、旅行；模型能可靠判斷時會自動分類，無法判斷時會顯示分類按鈕讓使用者選擇。
- 支援快速記帳，依序輸入金額、類別、品項與日期；LINE 日期選擇器可直接選今天或指定日期。
- 新增、編輯與刪除先顯示預覽，收到「確認」或相應確認指令才寫入／更新／刪除。
- 記帳預覽提供「確認記帳／取消／更改類別」；使用者更正類別並確認記帳後，系統會記住該使用者的完整品項名稱與分類，下次遇到相同品項優先沿用。
- 支援最近消費、本月支出、本月清單、日期區間明細、指定月份明細／統計／圖表、依品項查詢消費日期及類別橫向長條圖。
- 日期區間明細與月份 Flex 清單每頁 10 筆，可用上一頁／下一頁瀏覽；明細及圖表會顯示預算與已使用比例。
- 可設定本月預算。支出達到 80% 與 100% 時各提醒一次；每筆提醒以 D1 狀態防止重複發送。
- 刪除後可於 5 分鐘內透過 LINE 或儀表板復原。
- 提供 HTTP Basic Auth 儀表板：本月支出／筆數／預算／類別圖表、AI 模型用量、日期篩選、分頁記帳及刪除復原。
- 儀表板可匯出符合日期範圍的全部記帳 CSV，以及本月未處理訊息 CSV／JSON。
- 儀表板可建立或更新 Rich Menu，並連結至允許的 LINE 使用者；常駐選單提供「本月支出明細」與「本月支出長條圖」。
- 模型無法使用時保留本機指令、確認、編輯、查詢等功能；自然格式的金額與品項會使用已學習分類或明確關鍵字建立草稿，仍無法判斷時提供分類按鈕。每 5 分鐘最多探測一次，恢復後通知並切回模型優先模式。
- 日期依台北時區解讀；金額與預算均使用新台幣整數，金額上限為 NT$1,000,000，月預算上限為 NT$100,000,000。

## 設定

需求：Node.js 22 或更新版本、npm、Cloudflare 帳號、LINE Developers Messaging API channel。

1. 安裝相依套件：

   ```sh
   npm install
   ```

2. 建立 D1 資料庫，複製設定範本，並將輸出的 database ID 填入本機 `wrangler.toml`：

   ```sh
   npx wrangler d1 create line-ai-ledger
   cp wrangler.toml.example wrangler.toml
   ```

   `wrangler.toml` 已加入 `.gitignore`，只保留在本機；請勿提交包含個人 D1 database ID 的設定檔。

3. 建立資料表（之後新增資料表時，可再次執行；不會刪除既有記帳資料）：

   ```sh
   npm run db:local
   npm run db:remote
   ```

4. 確認型別並先部署一次：

   ```sh
   npm run typecheck
   npm run deploy
   ```

5. 設定機密環境變數：

   ```sh
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put CF_AIG_TOKEN
   npx wrangler secret put LINE_CHANNEL_SECRET
   npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
   npx wrangler secret put LINE_ALLOWED_USER_ID
   npx wrangler secret put DASHBOARD_PASSWORD
   ```

   在 [Google AI Studio](https://aistudio.google.com/api-keys) 建立 Gemini API key。`LINE_ALLOWED_USER_ID` 是允許記帳的 LINE 使用者 ID。不要將 API key、channel secret 或 access token 寫入原始碼或提交到版本控制。

   Gemini 請求透過 `wrangler.toml` 的 `AI_GATEWAY_URL` 設定值經由 Cloudflare AI Gateway 傳送。格式應為：

   ```text
   https://gateway.ai.cloudflare.com/v1/<account_id>/<gateway_name>/google-ai-studio
   ```

   `CF_AIG_TOKEN` 是 Cloudflare AI Gateway 認證 Token；本 Worker 會透過 Gateway 呼叫 Google AI Studio，並同時傳送 Gemini API key。請勿以 Cloudflare Unified Billing 取代 Google API key。

   Workers AI 備援透過 `AI_GATEWAY_ID` 指定同一個 Gateway。預設名稱為 `default`；若使用其他名稱，請同步修改 `wrangler.toml`：

   ```text
   AI_GATEWAY_ID=default
   ```

   Workers AI 備援的請求會附加 `workers-ai` 與 `expense-parser` tags，方便在 AI Gateway Logs 篩選。

   儀表板使用 HTTP Basic Auth，登入名稱固定為 `admin`，密碼使用 `DASHBOARD_PASSWORD` 設定。請選擇長且獨特的密碼。只有完成驗證後，Worker 才會回傳儀表板或資料 API。

   本機開發時，將以下內容放在專案根目錄的 `.dev.vars`（此檔已加入 `.gitignore`），並填入自己的值：

   ```text
   AI_GATEWAY_ID=default
   AI_GATEWAY_URL=https://gateway.ai.cloudflare.com/v1/<account_id>/<gateway_name>/google-ai-studio
   GEMINI_API_KEY=your-gemini-api-key
   CF_AIG_TOKEN=your-cloudflare-ai-gateway-token
   LINE_CHANNEL_SECRET=your-line-channel-secret
   LINE_CHANNEL_ACCESS_TOKEN=your-line-channel-access-token
   LINE_ALLOWED_USER_ID=your-line-user-id
   DASHBOARD_PASSWORD=your-local-dashboard-password
   ```

Gemini API 免費方案有使用量與速率限制，並非不限量；方案和模型可用性可能變更。記帳訊息會經 Cloudflare AI Gateway 傳送至 Google Gemini API；Gateway 的請求記錄及內容保留依 Cloudflare 設定與方案而定，Google 免費方案條款也可能允許將提交內容用於改善產品。請依個人隱私需求決定使用方式。詳情請參閱 [Gemini API 定價與方案](https://ai.google.dev/gemini-api/docs/pricing)。本次功能沒有新增付費 API、圖表服務或付費依賴；Cloudflare、LINE、Gemini 各自的免費額度仍受其服務條款限制，請勿啟用會產生費用的方案或超額服務。

## 更新及部署到 Cloudflare

以下指令可直接在 Windows PowerShell 執行；先確認目前目錄是專案根目錄。尚未登入 Cloudflare 時先執行 `npx.cmd wrangler login`。

| 修改內容 | 要執行的指令 | 是否需要部署 Worker |
| --- | --- | --- |
| 只改 Worker 後端 `src/*.ts` 或前端 `public/*` | `npm.cmd test`、`npm.cmd run typecheck`，再執行 `npm.cmd run deploy` | 是；前端靜態檔案會隨 Worker 一起上傳 |
| 只改資料表結構或 `schema.sql` | `npm.cmd run db:remote` | 否；若同時改了程式碼，再執行 `npm.cmd run deploy` |
| 只改 D1 裡的資料內容（新增、修正或刪除資料列） | 用 `npx.cmd wrangler d1 execute line-ai-ledger --remote --command "SQL"` 執行 SQL | 否 |
| 同時改程式碼和資料表結構 | 依序執行 `npm.cmd test`、`npm.cmd run typecheck`、`npm.cmd run db:remote`、`npm.cmd run deploy` | 是 |
| 只改 `wrangler.toml` | `npm.cmd run deploy` | 是 |
| 只改 Cloudflare Secret | 執行 `npx.cmd wrangler secret put SECRET_NAME`，再依提示輸入值 | 不用另外執行；更新 Secret 時會套用新 Worker 版本 |
| 只改 `README.md`、`docs/*` 等文件 | 不用部署 | 否 |

例如，只修正一筆遠端記帳資料，可以執行：

```powershell
npx.cmd wrangler d1 execute line-ai-ledger --remote --command "SELECT id, category, description FROM expenses WHERE id = 123"
npx.cmd wrangler d1 execute line-ai-ledger --remote --command "UPDATE expenses SET category = '生活' WHERE id = 123"
```

請先用 `SELECT` 確認目標資料列，再執行 `UPDATE` 或 `DELETE`；這些資料指令會直接修改 Cloudflare 遠端 D1，且不會因 Worker 部署而自動還原。`npm.cmd run db:remote` 會執行整份 `schema.sql`，適用於新增資料表或套用已寫入該檔的遷移，不是修改任意記帳資料列的通用指令。若只修改本機 D1 資料，將上例的 `--remote` 改為 `--local`。

本機 D1 範例：`npx.cmd wrangler d1 execute line-ai-ledger --local --command "SELECT id, category FROM expenses LIMIT 10"`。

## 使用例子

- 記帳：`午餐 120` → 按「確認記帳」或「取消」。
- 本月列表：`列出本月記帳` → LINE 以圖卡顯示每頁 10 筆、各筆金額、本月合計及預算使用比例，可按上一頁／下一頁。
- 設定預算：`本月預算 15000`；查詢：`本月預算`。達到預算 80% 與 100% 時會分別提醒一次。
- 日期查詢：`查詢 2026-10-01 至 2026-10-31`、`上週明細` 或 `2025年明細` → 使用支出明細圖卡，可用「上一頁／下一頁」瀏覽。
- 指定月份查詢：`10月明細`、`10月統計` 或 `10月圖表`；月份明細沿用本月圖卡樣式並可分頁。
- 購買時間查詢：`我什麼時候買了咖啡？` → 以明細圖卡顯示品項相符的記帳日期；最近紀錄及其他明細列表也使用相同版面。
- 編輯：`把昨天午餐改成 150 元` → 檢視變更後按「確認修改」或「取消」。也可先說 `編輯上一筆記帳`，再依提示回覆 `改成 150 元`。
- 刪除：`刪除昨天的午餐` → 確認前不會刪除；刪除後可按「復原刪除」在 5 分鐘內還原。
- 圖表：`本月各類花多少？` → 回覆各類別金額、占當月支出比例、預算與已使用比例的橫向長條圖；占比顯示至小數點一位。圖表在 Worker 內以 LINE Flex Message 組成，不呼叫外部圖表服務。
- 模型故障時：可輸入 `晚餐 200` 建立一般確認草稿；已學習或明確關鍵字可分類，其他品項先選分類。也可輸入 `指令記帳 120 吃喝 午餐`；模型恢復後，機器人於探測成功時通知並自動回到模型優先模式。
- 功能選單：輸入 `功能選單`，或點聊天室常駐選單；選單提供「本月支出明細」與「本月支出長條圖」。快速記帳及修改記帳仍可直接在聊天室輸入指令，不再顯示於選單。
- 指令格式：輸入 `指令格式`；完整格式為 `指令記帳 金額 類型 品項 [YYYY-MM-DD]`，例如 `指令記帳 120 吃喝 午餐` 或 `指令記帳 45 交通 公車 2026-11-16`。送出後仍須按確認才會記帳。

每筆記帳都會先以文字顯示分類與金額，並提供「確認記帳」、「取消」、「更改類別」按鈕。若模型無法可靠判斷分類，會先顯示「無法可靠判斷這筆記帳的類別，於下方選項選擇類別：」及九個分類按鈕；選擇後進入一般記帳預覽。使用者也可在預覽按「更改類別」，再直接回覆分類名稱或點選快捷按鈕。只有確認記帳後才會保存記帳與學習結果。學習是依使用者分開、以完整品項名稱精確比對的 D1 規則，不會自行把規則套到相似品項；未確認或取消的更正不會被記住。執行 `npm.cmd run db:remote` 更新資料表時，舊「餐飲／居家／教育」會分別遷移為「吃喝／生活／學習」；舊「其他」無法自動推定，會保留原標籤，請從明細逐筆修改為新類別。

若日期區間明細超過一頁，直接按回覆中的分頁按鈕。儀表板的 CSV 會依所選日期區間匯出全部符合紀錄，而非只匯出目前頁面。

6. 在 LINE Developers Console 將 webhook URL 設為 `https://<worker 網域>/webhook`，啟用 webhook，並使用「Verify」確認連線。

部署完成後，前往 `https://<worker 網域>/dashboard`，以 `admin` 和 `DASHBOARD_PASSWORD` 登入。用量包含 Gemini 與 Workers AI 的成功請求；不包含歷史呼叫，也不是 Google 帳戶剩餘免費額度。記帳及用量查詢目前只限 `LINE_ALLOWED_USER_ID` 對應的單一使用者；多人各自登入與綁定 LINE ID 尚未實作。

無法理解或處理的訊息原文與時間會存放於 Cloudflare D1 的 `unanswered_questions`；一般成功處理的訊息及 Gemini 完整回覆不會保存。儀表板列出目前保存的總數及最新 20 筆，並可逐筆刪除；JSON／CSV 匯出僅包含台北時間的本月資料。新增問題時會清除前月份資料。快速記帳狀態存放於 `quick_expense_sessions`，閒置 15 分鐘後失效。Rich Menu 可在儀表板「LINE 聊天室功能選單」區按「設定常駐功能選單」建立並連結至允許的使用者；此操作使用既有 LINE Messaging API 憑證，不會建立新的付費服務。

本機開發可使用 `npm run db:local` 初始化本機 D1，再以 `npm run dev` 啟動 Worker。Gemini API key 和儀表板密碼透過 Cloudflare Worker secret 或本機 `.dev.vars` 提供。Windows PowerShell 若無法執行 `npm`/`npx`，請使用 `npm.cmd`/`npx.cmd`。

執行本機測試與型別檢查：

```sh
npm test
npm run typecheck
```

測試使用 Node.js 22 的內建測試執行器及記憶體假資料，不會呼叫真實 Gemini API、LINE 或遠端 D1。部署新版前，需先在目標 D1 套用 `schema.sql`；本機測試不會操作遠端資料庫或部署 Worker。

## License

This project is licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
