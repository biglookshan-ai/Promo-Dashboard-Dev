# Blazar 无效引用与 DNS 错误防护 · 2026-12-11

状态：用户确认后已部署，2026-12-11北京时间11:18完成验收。正式构建与镜像见deployment-manifest.json；验证见verification.json，准备阶段记录另存preparation-verification.json。

## 核实结果
- 05:21事件：GraphQL HTTP409，Cloudflare Error1001/DNS resolution error。它发生于边缘请求处理，当前只读Shopify查询已返回200；不能据此反推12月9日所有fetch failed的根因，也不能直接断言是商家DNS配置错误。
- Blazar（pin-74uh6qe）的15件排序商品均存在；不显示名单中的BLAZAR / Great Joy旧套装6927211888719返回null。正式metaobject的hidden_products已为空，旧本地引用使整份内容重新写入失败。
- 此外，当前本地清单相对正式metaobject已有7个位置不同：第一位正式为Viper三镜套装，本地保存为TALON三镜套装。同一批15件商品，成员不变。顺序差异见proposed-order.json。

## 已准备的修复
- 发布pin前核对Product引用，仅在发送副本过滤明确不存在的引用，保留本地产品/隐藏清单与历史；成功后显示缺失商品警告。查询失败、缺项或编号异常时不继续写入。
- 定时器对已有syncError的已批准pin重试完整内容，而不是仅切ACTIVE/DRAFT后清错误；内容失败不会再被后续状态切换掩盖。
- 明确识别Cloudflare DNS1001的HTTP409，只对读取进行有限重试，普通业务409和写入不盲重发。通知文案不包含动态ray编号，方便按原因去重；原始请求编号写运行日志。
- 保留昨天的结束还原修复、通知名称、价格计算、价格写前意图与核对保护。

## 授权与实际发布
用户已确认按保存清单补发布7处位置。随后找到新的CGP专用运维配置，核实同一广州命名空间后恢复访问，未修改凭证文件。原凭证的Unauthorized问题未被误报为过期。

正式Metaobject的15件产品与保存清单逐项一致，54件实际Collection成员与后台顺序保持一致。红色发布错误已清除，旧隐藏商品保留在本地清单并显示黄色提示；两轮定时执行成功且syncedAt不重复更新。发布前完整备份17数据文件逐项校验，发布后508变体现价/划线价与账本一致，无待补写/未确认意图/hold。未手改生产JSON；仅更新app镜像与APP_BUILD，单实例Recreate、持久卷、Secret引用和备份容器保留。

候选构建pin-reference-guard-20261211，基于当前线上collection-notification-20261210-v2覆盖4文件，代码文件0644、COPY归UID1000；在无网络隔离容器中完整导入、真实清单模拟与Cloudflare重试模拟已完成，才记录为就绪。无生产凭证或业务数据库进入镜像。

完整生产取样仅保存在私有备份目录；此处只保存脱敏验证与拟发布差异。

参考：
- https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1001/
- https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/metaobjectUpsert

## 重建来源
当前线上包含尚未合入main的Daily Highlights等功能。候选镜像保留其基线；public/schedule.js只增加一行缺失引用提示。重建时从manifest.baseImage提取原文件、确认baseFiles哈希，再用git apply --unidiff-zero应用public-warning.patch，核对manifest.files哈希，不要用旧HEAD的整份public脚本替换线上版本。其余三份服务器文件与修复分支一致。

首次40秒发布等待超时，随后只读核实新实例03:16:53UTC已ready、0重启；没有重复patch或回滚。Cloudflare防护是对明确1001故障增加容错和稳定诊断，不承诺上游DNS不再波动。
