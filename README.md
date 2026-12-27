# Meamil - 域名邮箱管理

基于 **Cloudflare Workers + D1 + Static Assets** 的域名邮箱（临时/自建域名邮箱）管理后台：`worker.js` 只写接口，管理界面由 Cloudflare 静态资源直接提供（更快、不消耗 Worker 请求额度）。

- 📊 **数据仪表盘**：收件数量 / 邮箱数量 / 今日收件 / 域名数量 / 运行概况（近 7 日趋势）/ 最近活动
- 📮 **全部邮箱**：工具栏 + 表头 + 数据行三段式表格，支持搜索（邮箱地址 / 查询码 / 规则名称）、状态筛选、排序、批量删除、状态开关、编辑、批量添加、**🎲 随机生成**（多选域名 + 域名分配开关（均匀轮流/随机分配） + 生成数量 + 邮箱前缀位数范围 + 前缀字符类型：混合/字母/数字/前字母+数字/前数字+字母，批量随机生成邮箱并自动配 20 位唯一查询码，查询码支持前缀补齐），**添加 / 批量添加 / 随机生成三个弹窗内均可多选关联规则**（查询页按规则执行链展示，随机生成时勾选的规则绑定到本批每个邮箱）；列表有「规则名称」列，查询码页统一走规则执行链
- 🌐 **域名管理**：三段式表格（工具栏 + 表头 + 数据行），支持**批量添加托管域名**、搜索、状态筛选、**CF 设置（添加 API Token）**、刷新同步、批量删除、**⚠清除CF域名**（批量彻底删除选中域名在 Cloudflare 上的 Zone，自定义弹窗双重确认，需 Token 具备 Zone:Delete 权限）；CF 设置里**令牌类型可选「用户令牌」/「账户令牌」**（单选切换，选中后展出对应填写框：用户令牌只需填 Token；账户令牌额外填账户 ID），并自动按 `cfat_` 前缀识别已存令牌的类型；**已存 Token / 账户 ID / Worker 名称打开弹窗即回显**；对接 Cloudflare API：**自动加入免费计划**、**自动获取已分配的名称服务器**（上下两条显示）、活动状态（解析托管是否完成）、启用状态 / 邮件路由开关（域名活动后才能开启）；开启邮件路由时**自动把 catch-all 规则改为「发送到 Worker」并启用**（同步时自动修复）；域名托管**活动成功后自动开启 Cloudflare「始终使用 HTTPS」**（首次生效后打标不重复处理，开启失败下次同步自动重试；Token 需额外具备 Zone → Zone Settings → Edit 权限）
- ✉ **全部邮件**：筛选工具栏 + 表头 + 数据行三段式表格（复选框 / 邮件 / 收件时间 / 操作），支持搜索（发件人 / 主题 / 邮箱 / 域名）、**收件时间排序**（点表头切换升/降序，服务端排序，翻页后排序依然正确）、全选、**行内删除** / 批量删除、**邮件清除**（条件批量清除）、刷新、正文查看
- ⚙ **系统设置**：修改登录用户名 / 密码、邮件时间（原时间 / 中国时区）、登录验证码开关、**第三方账号登录（Telegram 登录滑动开关 + Bot 用户名/Token 配置）**、通配域名、邮件保留期、**收码 API 设置模块（共用 key + 功能开关）**、**收码规则卡片（key 接码入口显示规则，无名称、只取最新一条；匹配条件弹窗设置，显示设置在卡片上改动即存）**
- 🔌 **收码 API（注册机 / 自动化对接）**：后台一键开启 **30 条收码路由**（4 种收码方言 / 5 种 api_key 传法 / 单点最深 5 重路径别名），外加 **key 全库明文检索与批量删除通道**（含 **mymail-api 兼容删除 `GET /api/test/delete`，用法保持不变**）；全部路由共用一把 key，鉴权 fail-closed，详见下文「收码 API」章节
- 🔒 **密码 / 密钥掩码 + 回显**：Cloudflare API Token（用户/账户令牌）**打开弹窗即回填已存值**，默认星号掩码、右侧眼睛图标一点就看全（**无二次确认**）；保存后不清空，下次打开依旧回显。登录密码 / 新密码仍为星号掩码 + 眼睛图标，但**不回显**（存的是 SHA-256 哈希，单向不可逆）。敏感字段自动套用，新增字段写 `type="password"` 或 `data-secret` 即可；**查询码保持明文**，便于直接核对与复制分享。

所有配置（用户名、密码、域名、时区等）全部保存在 D1 数据库中，数据表在首次请求时**自动创建**。

## 部署（Cloudflare 控制台，浏览器操作）

### 方式 A：连接 Git 仓库部署（推荐，全自动 ✅）

1. Cloudflare 控制台 → Workers 和 Pages → 创建 → **导入存储库 (Import a repository)**，选择 `xzek/meamil`。
2. 保持默认设置直接部署。

就这么简单：`wrangler.toml` 中已声明 D1 绑定（变量名 `db`，数据库名 `meamil`），部署时 Cloudflare 会**自动创建 D1 数据库并完成绑定**（官方 Automatic provisioning 功能）；构建命令会自动执行生成静态资源（`public/`），数据表和初始配置（admin/123456 等）由 Worker 在首次请求时**自动创建写入**。

### 方式 B：命令行部署（wrangler）

```bash
npm install                   # 安装构建依赖（esbuild）
npm run build                 # 生成静态资源 public/（wrangler deploy 时也会自动执行）
npx wrangler d1 create meamil # 自动建库部署可跳过此步；手动建库则把 database_id 填入 wrangler.toml
npx wrangler deploy
```

> 小技巧：`wrangler.toml` 中的 `addresses` 字段可让 wrangler 部署时自动接管 Email Routing 规则（见文件内注释）。

> ⚠️ 管理界面已改为 **Static Assets** 静态资源（需构建产物 `public/`），不再支持「控制台编辑器粘贴代码」部署，请使用以上两种方式之一。

### 通用步骤：配置 Email Routing（收信）
   你的域名 → Email Routing → 路由规则 → 创建规则：
   - 操作 (Action)：**发送到 Worker (Send to a Worker)**
   - 目标 Worker：`meamil`
   - 收件人匹配：`*@your-domain.com`（全部地址）

   > 首次使用需在 Email Routing 页面启用并按提示添加 MX/TXT 记录。

**登录后台**
   访问 `https://meamil.<你的子域>.workers.dev/`（即 admin.html 页面），默认账号：**admin / 123456**（登录后请在「系统设置」中修改）。登录页为「用户名 / 密码」表单（各带文字标签），可选图片验证码由「登录安全」开关控制；开启「第三方账号登录」后右下角显示 Telegram 登录入口。

## 使用流程

1. 「系统设置」→ 添加你要收信的**域名**（如 `example.com`）。
2. 「全部邮箱」→ 添加邮箱（如 `hi@example.com`），状态开关控制是否收信；添加/编辑时**多选关联规则**（查询页按规则执行链展示）；每行「查询码」列可点击直达查询页，旁边 📋 图标可复制「邮箱---https://域名/查询码」格式文本。
3. 向该邮箱发信，邮件自动落库到 D1，在「全部邮件」中查看。
4. 「邮件清除」支持按 **发件人 / 主题 / 发件人邮箱 / 收件人邮箱 / 日期范围** + **等值 / 包含** 匹配方式批量清除邮件。

> **通配自动建号**：已添加域名下**任意地址**（如 `abc@example.com`）来信即自动收下——邮件进入「全部邮件」，同时该地址**自动加入「全部邮箱」**（启用状态），无需提前手动创建；手动添加也依然可用。停用过的邮箱不再收信。
>
> **查询码免登录查信（规则执行链）**：每个邮箱一个查询码（添加时自动生成，可在编辑里自定义），访问 `https://<worker域名>/查询码` 免登录查看，**统一走规则执行链**渲染。旧查看方式（历史列表 / `?m=邮件ID` 指定邮件 / 显示封数）已整体移除；显示样式沿用旧版（纯文本 = usms「时间戳 | 正文」整页、HTML = 主题头 + 80vh 整页打印），不显示规则名。
>
> **规则执行链**：在「全部邮箱」的「＋添加邮箱」弹窗和列表「编辑」里**多选关联规则**；列表有「规则名称」列，已关联的规则以**带框按钮**展示（可多个），点击即跳到「规则管理」并**锚定定位**到对应规则。查询码页按该邮箱**绑定的每条启用规则**（按添加顺序）依次执行：**启用状态（停用 = 整条链不跑）→ 搜索范围（只看最近 X 封收件，默认 5）→ 匹配判定（等值 = 填写的发件人/收件人/主题/正文条件全部满足才通过；包含 = 任一条件满足即通过；条件内均为关键字包含匹配，发件人/收件人/主题/正文多关键词 | 为或）→ 显示数量（命中里取最新 Y 封，默认 1）→ 显示方式（HTML/纯文本，默认纯文本）→ 屏蔽清单（仅纯文本：删 开始文本→结尾文本 整段，可多组）→ 显示字符数（仅纯文本：最后截断，默认 500）**，结果按老版显示样式渲染（不显示规则名；纯文本结果整页就是 usms 纯文本页，含 HTML 块才用居中打印页）；未关联规则的邮箱提示「暂无关联规则」，未绑定的规则不参与展示。

## 项目结构

```
meamil/
├── worker.js      # 接口层：/api/*、收信处理、查询页（/<查询码>，规则执行链）
├── src/           # 管理界面源码（index.html 模板 + admin.css + admin.js + _headers）
├── build.mjs      # 构建脚本：esbuild 压缩 + 内容哈希文件名 → 输出 public/
├── public/        # 构建产物（静态资源，边缘直接提供，可提交入库）
├── package.json   # 构建依赖（esbuild）
├── wrangler.toml  # 部署配置（Static Assets + D1 绑定）
├── schema.sql     # 数据表结构（参考，自动建表）
└── README.md
```

## 收码 API（注册机 / 自动化对接）

后台「系统设置 → 收码 API」模块可开启 **30 条收码路由**，供注册机 / 自动化脚本（any-auto-register、turb-gpt-free-register、Tavily 注册机、cloudflare_temp_email 适配器等）把本服务当收码后端，自动建址、取码、清箱。**全部路由共用一把 key**（后台配置，字母+数字 1-128 位长度完全自定义（如 888），首次开启自动生成 48 位随机 key），支持 **5 种传法**：

| # | 传法 |
|---|------|
| 1 | `Authorization: Bearer <key>` |
| 2 | `x-admin-auth: <key>` |
| 3 | `x-api-key: <key>` |
| 4 | `?key=<key>` |
| 5 | `?api_key=<key>` |

鉴权一律 fail-closed：**开关未开 / key 未配置 / 不匹配 → 401**（常数时间比较，防时序侧信道）。

### 4 种收码方言（30 条路由 = 15 + 4 + 3 + 7 + 1，单点最深 5 重路径别名）

**方言 1 · cloudflare_temp_email 兼容**（15 条：无前缀、`/api`、`/admin` 三套路径别名）

| 路由（× 3 套前缀别名） | 说明 |
|---|---|
| `POST /new_address` | 建地址 → `{address, email, jwt, token, address_id}`；`name` 传完整邮箱时自动拆域名；域名缺省取首个启用域名 |
| `GET /mails?address=&limit=&offset=` | 收码列表 → `{results:[…], count}`（行内含 `raw`/`text`/`html[]`，`limit`≤50） |
| `GET /mails/:id` | 单封详情（**5 重路径别名**：`/mails/:id`、`/api/mails/:id`、`/admin/mails/:id`、`/parsed_mail/:id`、`/api/parsed_mail/:id`） |
| `GET /settings` | `{address, send_balance}`（注册机探测用） |
| `GET /parsed_mails` | `/mails` 别名 |

鉴权二选一：`Authorization: Bearer <地址令牌>`（`new_address` 签发的**标准 HS256 JWT**（claims：`address`/`email`），30 天有效，此时无需 `?address=`）或 key + `?address=`。

**方言 2 · messages**（4 条，mail.tm / Tavily 风格）

- `GET /messages?address=&limit=`（+ `/api/messages`）：默认最新 3 封，`limit` 1~10；**内容协商**——带 `Authorization` 头时返回 `{messages:[...]}`，否则裸数组
- `DELETE /messages?address=`（+ `/api/messages`）：清空该地址全部邮件 → `{success:true}`

> 邮件行内 `created_at` 统一为 `YYYY-MM-DD HH:mm:ss`（UTC），与 mymail-api 返回格式完全一致（方言 1/2/4 的邮件行同格式）。无主题邮件的 `subject`、纯文本邮件的 `html` 也与 mymail-api 逐方言一致：cf 兼容/parsed → `""` / `[]`（messages 及查询码直取 → `null` / `null`）。

**方言 3 · public 令牌**（3 条，`{code, message, data}` 信封）

- `POST /public/genToken`：管理员账号密码 → 动态令牌（存 D1，单活；新令牌使旧令牌失效）
- `POST /public/emailList`：条件明文检索（动态令牌或共用 key）；`toEmail/sendEmail/sendName/subject/content` + `num/size/timeSort`，值含 `%` 按原样、否则自动前后模糊
- `POST /public/addUser`：批量建邮箱 `{list:[{email}]}`（域名须已在「域名管理」登记）

**方言 4 · 直取**（1 条）

- `GET /telegram/getEmail/:token`：
  - token 为 **邮件深链令牌**（标准 HS256 JWT，claims：`emailId`，`/search` 结果自带，长期有效、邮件删除即失效）→ 渲染 HTML / 纯文本（`Cache-Control: immutable`）
  - token 为 **邮箱查询码**（20 位）→ JSON 直取该邮箱最近 20 封

### 根路径查看页

- `GET /<根路径带收码凭据>`：查看页，原「全部接码」mymail-api 风格显示已整体移除。
- **默认显示**（未设置规则）：最新 **15 封**纯文本，每封一行 `日期时间 | 发件地址 -> 收件地址 | 正文`（HTML 自动清理压成单行，条目间空行分隔，时间随「邮件时间」设置），**text/plain 原样输出**（不套样式页，字体与字体大小保持原样）。
- 设置了收码规则 → 按规则显示（见下）。
- key 错误或收码 API 未开启返回 `{"code":401,"message":"暗号错误，无权访问"}`（fail-closed）。
- 不带凭据访问 `/` 仍是管理后台（登录页）。
- 需要 `wrangler.toml` 中 `[assets] run_worker_first = ["/"]`（本仓库已配置：根路径请求先过 Worker，其余静态资源仍由边缘免费直出）。

**收码显示规则（可选，仅影响查看页）**：「系统设置 → 收码规则」卡片**只设一条规则**（取最新一条），**无名称字段**（单条规则无需标识，原名称 / `&rule=名称` 深链已一并移除）。弹窗只管**匹配条件**：发件人 / 收件人 / 主题 / 正文 / 匹配方式 / 屏蔽清单 / 显示字符数；**显示设置**（搜索范围 / 显示数量 / 显示方式）直接在卡片上改，**改动即保存**（只存这三个字段，其余字段自动沿用原值）。**无启用开关，设置了就生效**。一条规则即可覆盖多条件：**发件人 / 收件人 / 主题 / 正文都支持多关键词（用 `|` 分隔，条件内任一命中）**，屏蔽清单可设多个组合：

- 设置后：查看页按规则显示最新匹配邮件（搜索范围取**全库**最近 X 封收件，不限邮箱；与查询码页同一套规则链）；
- 纯文本显示格式：`日期时间 | 发件地址 -> 收件地址 | 正文`（条目间空行分隔；屏蔽清单 / 显示字符数仅纯文本生效），**text/plain 原样输出**（不套样式页，字体与字体大小保持原样）；HTML 显示与查询码页同款沙箱 iframe 整页打印；
- **未设置规则时显示默认视图**（最新 15 封纯文本，此时卡片上的显示设置不生效），其余收码 API 功能一律不变；
- 原 `&rule=规则名称` 深链**已随「名称」字段下线**：带上该参数会被忽略，一律取最新一条规则。

### key 全库明文检索与批量删除通道（7 条）

- `GET /search`（+ `/api`、`/admin` 别名）：`q` 全字段明文模糊（收发地址 / 发件人 / 主题 / 预览 / 正文），或定向 `toEmail/sendEmail/sendName/subject/content` + `startTime/endTime`，`num/size/timeSort` 翻页排序，返回 `{count, results}`，每封附深链（标准 HS256 JWT，claims：`emailId`）
- `DELETE /batchDelete`（+ `/api`、`/admin` 别名）：`ids`（数组或逗号分隔）或同款检索条件批量删除 → `{count}`；**无任何条件直接 400**（防误删全库）
- `GET /api/test/delete`：**mymail-api 兼容删除（用法保持不变）**：`sendEmail`（发件人多个，逗号分隔）、`toEmail`（收件人多个，逗号分隔）、`startTime`/`endTime`（纯日期含当天 / 带时间原样），条件可任意组合（AND）；地址**精确匹配**（大小写不敏感）；无任何条件直接 400（防误删全库），返回 `{code,message,data:{count}}`

```bash
# 例子（key 五种传法任选）
curl -X POST 'https://mail.example.com/new_address' -H 'x-admin-auth: <key>' -d '{"name":"auto123"}'
curl 'https://mail.example.com/mails?address=auto123@example.com&key=<key>'
curl 'https://mail.example.com/search?q=123456&key=<key>'
curl -X DELETE 'https://mail.example.com/batchDelete' -H 'x-admin-auth: <key>' -d '{"q":"123456"}'
```

> 路由测试：`npm test`（静态审计 30 条路由 / 方言分组 / 别名深度 / 5 种传法 + node:sqlite 冒烟全部方言）。
>
> 查询码保留字已扩充（`mails` / `messages` / `settings` / `new_address` / `parsed_mails` / `parsed_mail` / `search` / `batchdelete`），这些词不能作为查询码，避免与收码路由冲突。

## 说明

- **D1 绑定**：变量名固定为 `db`，数据库名 `meamil`。
- **自动建表**：`settings / domains / mailboxes / emails / activity` 首次请求自动创建。
- **查询码**：`mailboxes.query_code`，格式 4-32 位字母/数字/_/-、**全局唯一**；不填时自动生成 **20 位大写字母+数字**唯一码。「随机生成」支持设置查询码前缀（≤20 位），自动随机补齐到 20 位。访问 `/查询码` **统一走规则执行链**。（`rule_query_code` / `rule` 为历史遗留列，代码不再读写。）
- **规则表**（`rules`）：`name`（必填唯一）/ `sender` / `recipient` / `subject` / `body`（发件人/收件人为邮箱地址关键字、主题/正文为对应文本关键字，多关键词 | 分隔）/ `match_type`（equal 等值 = 条件全部满足才通过 / contains 包含 = 任一条件满足即通过，条件内均关键字包含）/ `status` + 显示设置 `search_scope`（搜索范围，默认 5）/ `show_count`（显示数量，默认 1）/ `show_mode`（text/html，默认 text）/ `block_list`（屏蔽清单 `[{start,end}]` JSON，仅纯文本）/ `show_chars`（显示字符数，默认 500，仅纯文本）。字段只被查询码页的规则执行链消费（见上文）。规则**导出 / 批量导入**统一 12 列：`名称|发件人|收件人|主题|正文|匹配方式|启用状态|搜索范围|显示数量|显示方式|屏蔽清单|显示字符数`（主题在正文前，空字段导出为 `-`）。
- **规则绑定**（`mailbox_rules`，可多选）：邮箱 ↔ 规则关联，在「全部邮箱」的添加/编辑里维护；查询码页只跑绑定的规则。删除邮箱/删除规则时同步清理。
- **第三方账号登录**：「系统设置 → 第三方账号登录」卡片配置 Telegram 登录（滑动开关 + Bot 用户名/Token，存 `settings` 键 `tg_login_enabled`/`tg_login_bot`/`tg_login_bot_token`，Token 仅返回掩码）。开启后登录页右下角「其他账号登录」显示 Telegram 入口、关闭则隐藏；**实际 Telegram 授权登录对接为后续步骤**（当前只保存配置与开关，不发起外部调用）。
- **静态资源与缓存**：管理界面（HTML 壳 + CSS + JS）由 Cloudflare Static Assets 直接提供，不消耗 Worker 请求额度；CSS/JS 采用**内容哈希文件名 + 一年 `immutable` 长缓存**（重复打开零请求），HTML 壳 `no-cache` 保证部署后立即生效。
- **安全**：密码以 SHA-256 哈希存入 D1；会话使用 HMAC 签名 Cookie（密钥随机生成存 D1）；邮件正文在沙箱 iframe 中渲染，禁止脚本执行。
- **收码 API**：地址令牌 / 邮件深链令牌均为**标准 HS256 JWT**（claims 与 mymail-api 一致：`address`/`email`、`emailId`；签名密钥复用会话 secret，外部 JWT 库可解码校验）；共用 key 常数时间比较，fail-closed；`GET /api/settings` 不带 key 凭据时仍归后台会话接口，不会被收码路由抢走。
- **时区**：「邮件时间」设置为「中国时区」时，列表时间按 UTC+8 显示；「原时间」按 UTC 显示。
