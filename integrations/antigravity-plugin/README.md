<!-- 檔案用途：說明 AGY PR Review Loop Antigravity 外掛的安裝與參數化用法；所在層：integrations/antigravity-plugin；主要關聯：plugin.json、SKILL.md、workflows/agy-pr-review-loop.py。 -->
# AGY PR Review Loop（Antigravity Plugin）

## ELI5：這個外掛怎麼用？

把「開獨立小房間請沒看過開發過程的 AI 挑毛病 → 只修真正會影響正確性的問題 → 最多修三輪停損 → 等全部自動檢查過關才鎖版本合併」這整套好習慣，做成**所有專案共用的一個外掛**。裝進本機一次，不管在 `dance-stamp`、`family-health-note` 還是新專案，只要專案根目錄有一份薄薄的 `reviewlatch.json`，外掛就會自動照著那個專案的規則跑。

## 安裝方式（macOS / Linux）

```sh
mkdir -p ~/.gemini/config/plugins/agy-pr-review-loop
cp -R integrations/antigravity-plugin/* ~/.gemini/config/plugins/agy-pr-review-loop/
```

## 技術架構與專案設定

- 本外掛**不綁任何專案名稱、預設分支或醫療／媒體詞彙**，所有專案規則均由工作區的 `AGENTS.md` 與 `reviewlatch.json` 決定。
- 預設透過專案根目錄的 `bun run pr:status` / `pr:threads` / `pr:merge` / `agy:review-post`（或直接指向 `vendor/reviewlatch/src/cli.ts`）執行所有 GitHub 讀取與顯式寫入。
- 嚴格遵循 `reviewlatch` 安全不變量：所有寫入預設 dry-run，合併必須帶 `--execute --expect-head <40-char SHA>`，絕不在獨立審查內文夾帶 `@codex`。
