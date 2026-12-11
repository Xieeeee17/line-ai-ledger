# Git 分支與 GitHub 工作流程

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

# 確認目前工作目錄與暫存區狀態（查看有哪些已修改或未追蹤的檔案）
git status

# 從目前所在分支建立並切換到新的文件分支，未提交的修改會一併帶過來
git switch -c docs/git-branch-workflow

# 檢查變更內容是否有空白字元問題（例如行尾多餘空白或衝突標記）
git diff --check

# 將指定的說明文件與 README 加入暫存區（準備提交）
git add docs/git-branch-workflow.md README.md
git add //將上次修改全部加入暫存區（準備提交）

# 再次確認暫存區狀態，確保只加入了預期的檔案
git status

# 將暫存區的變更正式提交到目前分支（docs/git-branch-workflow）
git commit -m "docs: add git branch workflow guide"

# 將本機的文件分支推送到遠端 GitHub，並建立上游追蹤（-u）關聯
# ※ 請將「分支(EX:docs/git-branch-workflow)」替換為實際分支名稱，例如：git push -u origin docs/git-branch-workflow
git push -u origin 分支(EX:docs/git-branch-workflow)

# 切換回 main 主分支
git switch main

# 僅在「快轉（fast-forward）」可行時拉取遠端 main 的最新變更，避免產生多餘的合併提交
git pull --ff-only origin main

# 將文件分支的變更以快轉方式合併進 main（前提是 main 自切出後沒有分歧提交，否則會失敗）
git merge --ff-only 分支(EX:docs/git-branch-workflow)

# 將合併後的 main 分支推送到 GitHub
git push origin main

# 確認 main 已成功更新後，刪除本機已合併的文件分支（-d 會檢查是否已合併，較安全）
git branch -d 分支(EX:docs/git-branch-workflow)

# 刪除遠端 GitHub 上對應的文件分支，保持遠端分支整潔
git push origin --delete 分支(EX:docs/git-branch-workflow)
