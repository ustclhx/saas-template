<!-- 由 pnpm growth:provision --apply 生成，请勿手工修改；见 docs/runbooks/growth-provision.md。 -->
# saas-template 增长数据源

生成时间：2026-12-27T18:38:57.209Z

## staging

站点：`https://staging-app.ezarouter.cc`

| 数据源 | 标识 |
|---|---|
| 管理员 MCP | `端点` → `https://staging-app.ezarouter.cc/api/admin/mcp`<br>`钥匙串` → `growth-admin-mcp-saas-template-staging` |
| Plausible | `实例` → `https://stats.ganjiday.com`<br>`web-staging.saas-jobs.workers.dev` → `saas-template-staging`<br>`staging-app.ezarouter.cc` → `saas-template-staging` |
| pvuv | — |
| Google Search Console | — |
| Bing Webmaster | — |

## 步骤状态

| 步骤 | 状态 |
|---|---|
| admin-token | 已就绪 |
| plausible | 已就绪 |
| pvuv | 不适用 |
| cloudflare-dns | 不适用 |
| gsc | 不适用 |
| bing | 不适用 |
| indexnow | 不适用 |

## 机器可读

增长官按下面的 JSON 取数；内容只有标识，不含密钥。

<!-- growth-sources:json -->
```json
{
  "project": "saas-template",
  "generatedAt": "2026-12-27T18:38:57.209Z",
  "template": null,
  "environments": {
    "staging": {
      "appUrl": "https://staging-app.ezarouter.cc",
      "adminMcp": {
        "endpoint": "https://staging-app.ezarouter.cc/api/admin/mcp",
        "keychain": "growth-admin-mcp-saas-template-staging",
        "scopes": [
          "admin:read"
        ]
      },
      "plausible": {
        "host": "https://stats.ganjiday.com",
        "sites": {
          "web-staging.saas-jobs.workers.dev": "saas-template-staging",
          "staging-app.ezarouter.cc": "saas-template-staging"
        }
      }
    }
  },
  "steps": {
    "admin-token": "ok",
    "plausible": "ok",
    "pvuv": "n/a",
    "cloudflare-dns": "n/a",
    "gsc": "n/a",
    "bing": "n/a",
    "indexnow": "n/a"
  }
}
```
<!-- /growth-sources:json -->
