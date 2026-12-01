-- 本机自动化执行（Runner）· 2026-12-01
--
-- 技术方案：《测试中台本机自动化执行技术方案》V1.2
--
-- 要解决的问题：中台部署在公网，待测网页只监听测试电脑的回环地址
-- （例如 http://127.0.0.1:5173）。服务器上的 Playwright 访问不到它。
-- 于是把「执行」搬到测试电脑：Runner 本机主动连中台领任务，浏览器在
-- 本机启动，结果与失败截图回传到同一条中台任务。
--
-- 四张表的分工：
--   local_runners       已配对的电脑（凭据只存 sha256，明文只在配对时返回一次）
--   local_pair_codes    一次性配对码（同样只存哈希，用过即作废）
--   local_runs          一次「本机运行」：原任务、设备、套件版本、租约和结论
--   local_run_evidence  证据文件登记（sha256 用于校验与去重）
--
-- ★ 租约时间为什么用 BIGINT 毫秒而不是 DATETIME
--
--   连接池 timezone 固定 '+08:00' 且 dateStrings=true。若在 SQL 里用
--   DATE_ADD(NOW(3), INTERVAL ? MICROSECOND)，参数位置在 INTERVAL 里
--   走预处理语句会报语法错；改用 JS 算 deadline 再写成字符串，又要
--   在「应用时区 / 数据库时区」之间来回换算。租约只比较先后、不参与
--   展示，直接存 unix 毫秒，比较交给 JS，零歧义。
--
-- ★ 为什么 tasks 的启动清理要单独处理
--
--   server.js 的 cleanupOrphanTasksOnStartup 会把重启后仍 pending/running
--   的任务直接判失败。本机运行是「等人来领」的合法等待态，不能跟着被判死，
--   否则中台一重启，用户刚点的那单就没了。清理逻辑已排除有有效租约的运行。

CREATE TABLE IF NOT EXISTS `local_runners` (
  `id` varchar(36) NOT NULL COMMENT '设备ID（UUID）',
  `user_id` varchar(36) NOT NULL COMMENT '归属用户',
  `name` varchar(100) NOT NULL COMMENT '设备名（Runner 首次配对时上报）',
  `platform` varchar(32) DEFAULT NULL COMMENT 'darwin / win32 / linux',
  `arch` varchar(32) DEFAULT NULL COMMENT 'arm64 / x64',
  `token_hash` char(64) NOT NULL COMMENT '机器凭据的 sha256（不存明文）',
  `token_prefix` varchar(16) NOT NULL COMMENT '凭据前缀，仅用于列表里辨认是哪一份',
  `status` enum('active','revoked') NOT NULL DEFAULT 'active',
  `capabilities` json DEFAULT NULL COMMENT '{suites:[{id,name,version}], browsers:[...]}',
  `runner_version` varchar(32) DEFAULT NULL,
  `last_seen_at` datetime DEFAULT NULL COMMENT '最近一次领取/续租时间',
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  `revoked_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_token_hash` (`token_hash`),
  KEY `idx_user_status` (`user_id`,`status`),
  KEY `idx_last_seen` (`last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='本机 Runner 设备';

CREATE TABLE IF NOT EXISTS `local_pair_codes` (
  `code_hash` char(64) NOT NULL COMMENT '配对码的 sha256（明文只在生成时回显一次）',
  `user_id` varchar(36) NOT NULL,
  `expires_at` datetime NOT NULL,
  `consumed_at` datetime DEFAULT NULL,
  `consumed_runner_id` varchar(36) DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`code_hash`),
  KEY `idx_user_created` (`user_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='一次性配对码';

CREATE TABLE IF NOT EXISTS `local_runs` (
  `id` varchar(36) NOT NULL COMMENT '运行ID',
  `task_id` varchar(36) NOT NULL COMMENT '原任务ID（结果回到这条任务）',
  `user_id` varchar(36) NOT NULL,
  `runner_id` varchar(36) NOT NULL,
  `suite_id` varchar(120) NOT NULL,
  `suite_version` varchar(64) NOT NULL,
  `request_id` varchar(64) NOT NULL COMMENT '客户端请求ID，同用户重发复用原任务',
  `status` enum('queued','claimed','running','completed','failed','interrupted') NOT NULL DEFAULT 'queued',
  `attempt` int(11) NOT NULL DEFAULT 0 COMMENT '领取次数（每次领取生成新的 attempt_id）',
  `attempt_id` varchar(36) DEFAULT NULL,
  `lease_token_hash` char(64) DEFAULT NULL COMMENT '租约令牌哈希，防止旧租约覆盖终态',
  `lease_expires_ms` bigint(20) DEFAULT NULL COMMENT '租约到期 unix 毫秒（见文件头说明）',
  `claimed_at` datetime DEFAULT NULL,
  `started_at` datetime DEFAULT NULL,
  `finished_at` datetime DEFAULT NULL,
  `verdict` enum('passed','failed','error','skipped') DEFAULT NULL COMMENT '断言结论（与任务状态分开）',
  `summary` json DEFAULT NULL COMMENT '{total,passed,failed,skipped,duration}',
  `utrm` longtext DEFAULT NULL COMMENT 'Runner 回传的 UTRM 原文',
  `result_digest` char(64) DEFAULT NULL COMMENT '结果摘要，用于重复回传幂等',
  `evidence_digest` char(64) DEFAULT NULL COMMENT '证据清单摘要（按文件名+sha256 排序后哈希）',
  `error` mediumtext DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_request` (`user_id`,`request_id`),
  KEY `idx_task` (`task_id`),
  KEY `idx_runner_status` (`runner_id`,`status`),
  KEY `idx_lease_sweep` (`status`,`lease_expires_ms`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='本机运行记录';

CREATE TABLE IF NOT EXISTS `local_run_evidence` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT,
  `run_id` varchar(36) NOT NULL,
  `task_id` varchar(36) NOT NULL,
  `kind` varchar(24) NOT NULL COMMENT 'log / screenshot / utrm / other',
  `file_name` varchar(255) NOT NULL,
  `content_type` varchar(120) DEFAULT NULL,
  `size` int(11) NOT NULL DEFAULT 0,
  `sha256` char(64) NOT NULL,
  `storage_path` varchar(500) NOT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_run_sha` (`run_id`,`sha256`),
  KEY `idx_task` (`task_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='本机运行证据文件';
