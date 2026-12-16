# promo-manager — CineGearPro 促销活动管理（嵌入式）

## 发货信息中心独立登录

[员工入口](https://sdx-cgp-dzvz8efs.sealosgzg.site/team) 只借用 Promo 的 Lark 授权和成员身份。src/dispatch-auth.js 在原登录路由之前处理专用请求，使用已登记的 Lark 回调，其他登录继续原流程。只认可本企业中按 open_id 匹配且已启用的成员，不通过姓名、邮件或测试模式授权。独立登录不会添加成员。

货期后台通过一次性授权码及校验值换取独立会话。每次查询成员时重新核对状态和管理员权限。会话只保存在当前实例的内存中，12 小时后或 Promo 重启后须重新登录。多实例前须改用共享会话存储。修改域名时同步核对货期后台的固定地址。回归检查用 `node --test test/dispatch-auth.test.js`。

嵌入式 Shopify admin app，用于可视化管理促销/活动数据模型：
1. **数据盘点**（已实现）— 扫描 `product_activity_event` / `promotion_info` metaobject 与产品 metafield，核对迁移前的一致性问题。
2. 数据模型重整 + 迁移（下一步）
3. 同步引擎：活动 metaobject → 反向写回产品 metafield（规划中）
4. Dashboard 时间轴总览 + 批量挂载产品（规划中）

认证 = **App Bridge session token + OAuth token exchange**（无重定向 OAuth），复用 `search-panel-dev` 的成熟骨架。

## Partner app 配置（Promo Dashboard Dev）
- **embedded: true**，Use legacy install flow: **false**（managed install）
- **App URL**: `https://<railway-url>`（先部署再回填，别留 example.com）
- **Scopes**: `read_products, read_metaobjects, read_metaobject_definitions, read_themes`
  + 排期系统(阶段 1a 起):`write_metaobject_definitions, write_metaobjects, write_files`
  + 首页 Banner 备用 Slide 同步进主题编辑器(2026-11-02):`write_themes`(只改首页模板里 Banner 轮播那一个 section 的 slide)
- **Distribution → Custom distribution** → cinegearpro 店铺 → install。

## 部署（Railway）
1. push 到 GitHub → Railway → Deploy from GitHub → 本仓库。
2. 加一个 **Volume** 挂到 `/data`（换 token 后跨部署留存）。
3. **Variables**：
   - `SHOPIFY_API_KEY` = Client ID
   - `SHOPIFY_API_SECRET` = Client secret
   - `SHOPIFY_API_VERSION` = `2026-04`
   - `DATA_DIR` = `/data`
4. 把 Partner app 的 **App URL** 设成 Railway 地址。
5. 从 **Shopify 后台 → Apps → Promo Dashboard Dev** 打开（在后台内加载，App Bridge
   发 session token，服务端自动换 Admin API token）。直接开 Railway URL 会提示
   “请从 Shopify 后台打开”，属正常。

## CLI 盘点（可选，用固定 token，不经过 app）
```bash
npm install
SHOPIFY_SHOP=cinegearpro.myshopify.com \
SHOPIFY_ADMIN_TOKEN=shpat_xxx \
npm run inventory
# → out/inventory-report.md + out/inventory-raw.json
```
token 需要 `read_products, read_metaobjects, read_metaobject_definitions`。
注意 `shpat_`（Admin API access token）不是 `shpss_`（API secret key）。

## 本地跑服务端
```bash
npm install
cp .env.example .env    # 填 API key/secret
npm start               # 仍需从 Shopify 后台打开才能拿到 session token
```
