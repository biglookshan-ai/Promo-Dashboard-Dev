# Blazar 无效引用与 DNS 错误防护 · 2026-12-11

状态：本地修复、349项完整测试、36项隔离分支测试、Admin 2026-07 schema验证及候选镜像非root实际运行验证通过；未部署、未改正式排序或价格。

## 核实结果
- 05:21事件：GraphQL HTTP409，Cloudflare Error1001/DNS resolution error。它发生于边缘请求处理，当前只读Shopify查询已返回200；不能据此反推12月9日所有fetch failed的根因，也不能直接断言是商家DNS配置错误。
- Blazar（pin-74uh6qe）的15件排序商品均存在；不显示名单中的BLAZAR / Great Joy旧套装6927211888719返回null。正式metaobject的hidden_products已为空，旧本地引用使整份内容重新写入失败。
- 此外，当前本地清单相对正式metaobject已有7个位置不同：第一位正式为Viper三镜套装，本地保存为TALON三镜套装。同一批15件商品，成员不变。顺序差异见proposed-order.json。

## 已准备的修复
- 发布pin前核对Product引用，仅在发送副本过滤明确不存在的引用，保留本地产品/隐藏清单与历史；成功后显示缺失商品警告。查询失败、缺项或编号异常时不继续写入。
- 定时器对已有syncError的已批准pin重试完整内容，而不是仅切ACTIVE/DRAFT后清错误；内容失败不会再被后续状态切换掩盖。
- 明确识别Cloudflare DNS1001的HTTP409，只对读取进行有限重试，普通业务409和写入不盲重发。通知文案不包含动态ray编号，方便按原因去重；原始请求编号写运行日志。
- 保留昨天的结束还原修复、通知名称、价格计算、价格写前意图与核对保护。

## 发布前确认
发布会补发Blazar现在保存的7处位置差异，所以需要用户确认正式排序内容。当前运维访问又返回Unauthorized；现有凭证的本地exp字段尚未到期，未将其误报为已过期，需恢复平台访问后才能继续。

候选构建pin-reference-guard-20261211，基于当前线上collection-notification-20261210-v2覆盖4文件，代码文件0644、COPY归UID1000；在无网络隔离容器中完整导入、真实清单模拟与Cloudflare重试模拟已完成，才记录为就绪。无生产凭证或业务数据库进入镜像。

完整生产取样仅保存在私有备份目录；此处只保存脱敏验证与拟发布差异。

参考：
- https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1001/
- https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/metaobjectUpsert

## 重建来源
当前线上包含尚未合入main的Daily Highlights等功能。候选镜像保留其基线；public/schedule.js只增加一行缺失引用提示。重建时从manifest.baseImage提取原文件、确认baseFiles哈希，再用git apply --unidiff-zero应用public-warning.patch，核对manifest.files哈希，不要用旧HEAD的整份public脚本替换线上版本。其余三份服务器文件与修复分支一致。
