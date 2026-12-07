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

# 確認目前狀態
git status

# 建立文件分支，保留目前未提交的修改
git switch -c docs/git-branch-workflow

# 檢查並提交文件
git diff --check
git add docs/git-branch-workflow.md README.md
git status
git commit -m "docs: add git branch workflow guide"

# 推送文件分支到 GitHub
git push -u origin docs/git-branch-workflow

# 快轉合併到 main，並推送更新到 GitHub
git switch main
git pull --ff-only origin main
git merge --ff-only docs/git-branch-workflow
git push origin main

# 確認 main 已更新後，刪除本機與 GitHub 上的文件分支
git branch -d docs/git-branch-workflow
git push origin --delete docs/git-branch-workflow
