-- Meamil 数据表结构（参考用）
-- Worker 在首次请求时会自动执行等价建表语句，正常部署无需手动执行本文件。

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS domains (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  domain       TEXT UNIQUE NOT NULL,
  status       INTEGER DEFAULT 1,
  created_at   TEXT,
  nameservers  TEXT,
  cf_zone_id   TEXT,
  active       INTEGER DEFAULT 0,
  route_status INTEGER DEFAULT 0,
  https_on     INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  address         TEXT UNIQUE NOT NULL,
  query_code      TEXT,
  status          INTEGER DEFAULT 1,
  created_at      TEXT,
  rule            INTEGER DEFAULT 0,      -- 历史遗留（原「规则邮箱」标识），代码不再读写
  rule_query_code TEXT                    -- 历史遗留（原「规则邮箱」查询码），代码不再读写
);

CREATE TABLE IF NOT EXISTS rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  sender     TEXT DEFAULT '',
  recipient  TEXT DEFAULT '',
  subject    TEXT DEFAULT '',
  body       TEXT DEFAULT '',
  match_type TEXT DEFAULT 'contains',
  status     INTEGER DEFAULT 1,
  created_at TEXT,
  search_scope INTEGER DEFAULT 5,
  show_count   INTEGER DEFAULT 1,
  show_mode    TEXT DEFAULT 'text',
  block_list   TEXT DEFAULT '[]',
  show_chars   INTEGER DEFAULT 500
);

CREATE TABLE IF NOT EXISTS mailbox_rules (
  mailbox_id INTEGER NOT NULL,
  rule_id    INTEGER NOT NULL,
  PRIMARY KEY (mailbox_id, rule_id)
);

-- 「转发设置」：邮箱 / Telegram 统一转发配置（全新建表，无迁移）
CREATE TABLE IF NOT EXISTS forwards (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,              -- email（邮箱转发）/ tg（Telegram 转发）
  target      TEXT NOT NULL,              -- 邮箱地址 / TG 标识（@用户名 或 数字 chat id）
  tg_type     TEXT DEFAULT '',            -- TG 类型：user（个人账号）/ group（群组）/ channel（频道）
  bot_ids     TEXT DEFAULT '[]',          -- TGBot id 数组 JSON（仅 TG，多选，引用 tg_bots.id）
  name        TEXT NOT NULL,              -- 规则名称
  sender      TEXT DEFAULT '',            -- 发件人匹配（关键字包含，| 分隔多关键词）
  recipient   TEXT DEFAULT '',            -- 收件人匹配
  subject     TEXT DEFAULT '',            -- 主题匹配
  body        TEXT DEFAULT '',            -- 正文匹配
  match_type  TEXT DEFAULT 'contains',    -- equal=全部匹配 / contains=任意匹配（条件内均为包含匹配）
  block_list  TEXT DEFAULT '[]',          -- 屏蔽清单组：[{start,end}] JSON（转发正文删段）
  show_chars  INTEGER DEFAULT 500,        -- 截断，显示字符数（转发正文截断上限）
  valid_days  INTEGER DEFAULT 0,          -- 有效时长（天），0 = 永久
  expires_at  TEXT,                       -- 到期时间（永久为 NULL；过期不再转发）
  status      INTEGER DEFAULT 1,          -- 运行状态：已启动/未启动
  fwd_count   INTEGER DEFAULT 0,          -- 转发数量（累计成功转发次数）
  created_at  TEXT
);

-- 「TGBot 设置」：支持配置多个 Bot（Token 仅存本表，接口只回掩码）
CREATE TABLE IF NOT EXISTS tg_bots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,               -- Bot 名称（唯一，转发配置多选引用）
  username   TEXT DEFAULT '',             -- Bot 用户名（getMe 自动带回）
  token      TEXT NOT NULL,               -- Bot Token
  status     INTEGER DEFAULT 1,
  created_at TEXT
);

-- 邮箱验证状态（添加邮箱转发前必须验证成功）：
--   code_hash/code_expires 本站 6 位验证码（哈希 + 10 分钟有效期）；
--   verified_at 非空 = 已验证（验证码或 Cloudflare 目标地址验证通过）
CREATE TABLE IF NOT EXISTS fwd_verify (
  email           TEXT PRIMARY KEY,
  code_hash       TEXT DEFAULT '',
  code_expires    TEXT,
  tries           INTEGER DEFAULT 0,
  verified_at     TEXT,
  cf_verified_at  TEXT
);

CREATE TABLE IF NOT EXISTS emails (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox     TEXT,
  from_name   TEXT,
  from_addr   TEXT,
  to_addr     TEXT,
  subject     TEXT,
  preview     TEXT,
  body_html   TEXT,
  body_text   TEXT,
  raw_src     TEXT,
  received_at TEXT
);

CREATE TABLE IF NOT EXISTS activity (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT,
  detail     TEXT,
  created_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_emails_to   ON emails (to_addr);
CREATE INDEX IF NOT EXISTS idx_emails_time ON emails (received_at);
CREATE INDEX IF NOT EXISTS idx_emails_from ON emails (from_addr);

-- settings 表初始数据（首次请求自动写入）：
--   username  = admin
--   password  = sha256('123456')
--   secret    = 随机生成（会话/令牌签名密钥）
--   mailTime  = original （原时间） / china （中国时区 UTC+8）
-- 其他 settings 键（按需写入）：
--   cf_api_token = Cloudflare API Token（域名管理页 CF 设置写入）
--   cf_account_id = Cloudflare 账号 ID（自动缓存 / 手动指定）
--   cf_worker_name = 邮件路由目标 Worker 名称（默认 meamil）
--   recvApi = 收码 API 功能开关（'0' 关 / '1' 开，关=全部收码路由 401）
--   apiKey = 收码 API 共用 key（5 种传法，fail-closed）
--   publicToken = /public/genToken 签发的动态令牌（单活）
--   tg_login_enabled / tg_login_bot / tg_login_bot_token = 「第三方账号登录」Telegram 登录（开关 / Bot 用户名 / Bot Token，授权登录对接后续）
--   ms_client_id / ms_client_secret / ms_refresh_token = 已随「微软邮箱设置（Graph API）」模块整体移除，
--              代码零引用，且 initDB 每次初始化都会 DELETE 这三个键，旧库凭据不会残留
-- mailboxes 表字段说明：
--   query_code 查询码（4-32 位字母/数字/_/-，全局唯一；空则自动生成 20 位）——唯一查询码，
--              访问 /查询码 统一走规则执行链查看（无关联规则时给出引导提示）
--   rule / rule_query_code 历史遗留列：原「规则邮箱」功能（含第二套查询码）已整体移除，
--              代码零引用，仅保留列结构兼容既有库；新逻辑只用 query_code
-- rules 表字段说明（「规则管理」）：
--   name       规则名称（必填，不可重名）
--   sender     发件人匹配（邮箱地址关键字）
--   recipient  收件人匹配（邮箱地址关键字）
--   subject    主题匹配（多关键词用 | 分隔）
--   body       正文匹配（多关键词用 | 分隔）
--   match_type 条件组合方式：equal（等值：填写的条件全部满足才通过）/ contains（包含：任一条件满足即通过）；
--                 条件内均为关键字包含匹配，正文多关键词用 | 分隔（该条件内任一命中）
--   status     启用状态（1/0，滑动开关）
--   search_scope 搜索范围：取最近 N 封收件参与匹配（默认 5，即前 5 封最新收件）
--   show_count   显示数量：展示最近 N 封（默认 1，即最新一封收邮件）；HTML/纯文本都适用
--   show_mode    显示方式：text（纯文本，默认）/ html
--   block_list   屏蔽清单：[{start,end}] JSON（开始/结尾文本组合，可多个）；只适用于纯文本显示
--   show_chars   显示字符数：纯文本截断上限（默认 500 个）；只适用于纯文本显示
-- mailbox_rules 表（邮箱 ↔ 规则绑定，可多选）：
--   「全部邮箱」的添加/编辑里多选关联规则，查询码页按绑定规则跑执行链；
--   删除邮箱/删除规则时同步清理绑定。
-- domains 表字段说明：
--   status       启用状态（1/0，域名活动后才能开启）
--   nameservers  Cloudflare 名称服务器（换行分隔，通常两条）
--   cf_zone_id   Cloudflare Zone ID
--   active       活动状态（1/0，域名已解析托管到 Cloudflare）
--   route_status 邮件路由开关（1/0，活动后才能启用）
