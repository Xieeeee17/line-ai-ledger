# Git 分支與 GitHub 工作流程

以下指令適用於 Windows PowerShell，請先在專案根目錄開啟 PowerShell，或切換到專案路徑：

```powershell
Set-Location "C:\path\to\LineBot"
```

## 分支是什麼

- `main`：主要穩定分支。完成並確認的功能才合併到這裡。
- `origin/main`：GitHub 上 `main` 的遠端追蹤分支；執行 `git fetch` 或 `git pull` 後更新。
- `feat/...`：新增功能，例如 `feat/monthly-report`。
- `fix/...`：修正問題，例如 `fix/query-intent-matching`。
- `hotfix/...`：需要儘快修正的正式環境問題，例如 `hotfix/webhook-timeout`。
- `docs/...`：只修改文件，例如 `docs/git-workflow`。
- `refactor/...`：整理程式結構、不改變外部行為，例如 `refactor/expense-parser`。
- `test/...`：只新增或調整測試，例如 `test/monthly-summary`。
- `chore/...`：相依套件、工具或一般維護，例如 `chore/update-dependencies`。

分支名稱前綴是團隊慣例，Git 不會強制使用。每項工作開一條分支；不要直接在 `main` 上開發。`git branch` 顯示本機分支，`git branch -r` 顯示已抓取的遠端分支。

## 建立工作分支

先更新本機 `main`，再從它建立新分支：

```powershell
git switch main
git pull --ff-only origin main
git switch -c fix/你的修正名稱
```

例如：

```powershell
git switch -c fix/query-intent-matching
```

確認目前分支：

```powershell
git status --short --branch
git branch
```

## 完成功能並測試

完成程式碼後，先確認變更內容及格式，再執行測試：

```powershell
git status
git diff
git diff --check
npm.cmd test
npm.cmd run typecheck
```

如果測試或型別檢查失敗，先修正問題並重新執行檢查，不要提交未驗證的變更。若修改涉及其他檢查（例如前端腳本），也應執行該項檢查。

## 提交變更

只加入本次工作的檔案，避免把不相關或機密檔案一起提交：

```powershell
git add src/expenses.ts tests/worker.test.mjs
git status
git commit -m "fix: improve expense query intent matching"
```

`git add` 後用 `git status` 再確認一次。提交訊息可使用以下類型：

- `feat:` 新功能
- `fix:` 修正問題
- `docs:` 文件
- `refactor:` 重構
- `test:` 測試
- `chore:` 維護工作

提交只會建立本機 Git 記錄，尚未上傳 GitHub。

## 上傳工作分支到 GitHub

首次上傳該分支時使用 `-u` 建立追蹤關係：

```powershell
git push -u origin fix/query-intent-matching
```

之後若在同一分支新增提交，再上傳可使用：

```powershell
git push
```

## 合併到 main

### 方法 A：透過 GitHub Pull Request（建議）

1. 先依上節把工作分支推到 GitHub。
2. 在 GitHub 建立 Pull Request，設定 base 為 `main`、compare 為工作分支。
3. 檢查變更與檢查結果，確認後在 GitHub 合併 Pull Request。
4. 合併完成後更新本機 `main`：

```powershell
git switch main
git pull --ff-only origin main
```

### 方法 B：在本機快轉合併

適用於個人專案或允許直接更新 `main` 的情況。若 GitHub 對 `main` 有保護規則，請使用方法 A。

```powershell
git switch main
git pull --ff-only origin main
git merge --ff-only fix/query-intent-matching
git push origin main
```

`--ff-only` 只允許安全快轉；若合併失敗，不要改用強制推送。先查看 `git status` 與分支差異，再透過 Pull Request 整合或妥善處理分支落後問題。

推送前可確認 `main` 已包含該提交，且工作目錄乾淨：

```powershell
git status
git log -5 --oneline --decorate
```

## 刪除已合併的分支

刪除前先切離工作分支，並確認變更已合併到 GitHub 的 `main`：

```powershell
git switch main
git pull --ff-only origin main
```

刪除本機分支：

```powershell
git branch -d fix/query-intent-matching
```

如果工作分支也已推送到 GitHub，刪除遠端分支是可選的：

```powershell
git push origin --delete fix/query-intent-matching
```

刪除工作分支不會移除已合併到 `main` 的提交。一般使用 `-d`；只有在已確認變更確實已合併、且了解會移除該分支參照時，才考慮使用強制刪除選項。`main` 和 `origin/main` 不要當作工作分支刪除。

## 常用檢查

```powershell
git status --short --branch
git branch -vv
git log --oneline --decorate --graph --all -12
```

若 `git push` 被拒絕，或 `git pull --ff-only` 顯示分支分歧，先停止，不要使用 `git push --force`、`git reset --hard` 或直接覆蓋遠端歷史；先檢查本機與遠端提交，再選擇安全整合方式。
