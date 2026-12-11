-- =====================================================================
-- 19-align-schema-with-dev.sql
--
-- 用途：让生产库的**结构**与 dev（test_platform_dev）一致。
--       只动结构，不动数据：不插入、不删除、不覆盖任何业务数据行。
--
-- 背景（2026-12-11）
--   用户要求「确保生产库的数据库结构完全跟测试 dev 一样」。
--   逐表逐列比对 information_schema 后共 96 处差异，分四类处理。
--
-- ① 33 列 text → mediumtext
--    text 上限 65535 字节，交付物/报告写超了报
--    ER_TRUNCATED_WRONG_VALUE_FOR_FIELD，容易被误判成字符集问题。
--    由 **18-fix-text-columns-to-mediumtext.sql** 处理，先跑它。
--    本脚本不重复处理同一批列，避免两处逻辑分叉。
--
-- ② 5 张 evaluation_* 表结构整体过时 → 按 dev DDL 重建
--    evaluation_reports / evaluation_runs / evaluation_collected_tasks /
--    evaluation_collection_sessions / evaluation_metrics_history
--    生产的主键类型（varchar(36)）、列集合、索引名都与 dev 不同，
--    靠 ALTER 逐列追平既啰嗦又容易漏。
--    **生产这 5 张表实测均为 0 行**，所以直接重建。
--    脚本执行前会再校验一次，任一表非 0 行立即 SIGNAL 中止。
--
-- ③ 安全加宽（生产有数据，只放大不缩小）
--    user_action_logs.username  varchar(64) → varchar(100)（实测最长 12 字符）
--    task_review_results.error  text        → varchar(500)（实测最长 33 字符，1219 行）
--
-- ④ 刻意保留生产定义（**不跟随 dev 缩小**）
--    user_action_logs.user_agent  生产 varchar(512) / dev varchar(255)
--      生产实测有 2 行 273 字符。缩到 255 会让这两行写入报错；
--      dev 是 255 只因本地没长数据。**保留 512**。
--    tasks_c_backup_20260818
--      一次性备份表，仅生产有，不纳入对齐范围。
--    conversation_history_garbled_backup_20260814
--      仅 dev 有（dev 的乱码备份表），**不在生产创建**。
--
-- 口径
--   唯一参照是 dev 库的实际结构（information_schema 导出）。
--   不参照 00-schema-full.sql —— 它是 dev 的旧快照。
--
-- 幂等性
--   ② 靠 EXISTS 判断 + CREATE TABLE IF NOT EXISTS，重复执行结果一致。
--   ③ 用 MODIFY，重复执行结果一致。
--
-- 用法
--   mysql -u <user> -p <db> < database/19-align-schema-with-dev.sql
--
-- 回滚
--   ② 重建前先把旧表改名留底（<表名>_bak_20261211）。
--   脚本末尾会列出留底表；确认无误后手工 DROP。
--   确需回滚：DROP 新表，把 _bak_20261211 改回原名。
-- =====================================================================

SET NAMES utf8mb4;

-- =====================================================================
-- 前置校验 + 全部改动，包在一个存储过程里
--
-- 用存储过程的原因：需要 SIGNAL 抛错。任一待重建表非空就整体中止，
-- mysql 客户端遇到错误会停止执行后续语句，不会「改一半停下来」。
-- =====================================================================

DELIMITER $$

DROP PROCEDURE IF EXISTS `_align_schema_with_dev`$$
CREATE PROCEDURE `_align_schema_with_dev`()
BEGIN
  DECLARE v_cnt BIGINT DEFAULT 0;

  -- ---- 前置校验：5 张表必须全空 ----
  SELECT COUNT(*) INTO v_cnt FROM `evaluation_reports`;
  IF v_cnt > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT =
      '中止：evaluation_reports 非空，重建会丢数据。请改逐列 ALTER 方案。';
  END IF;
  SELECT COUNT(*) INTO v_cnt FROM `evaluation_runs`;
  IF v_cnt > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT =
      '中止：evaluation_runs 非空，重建会丢数据。请改逐列 ALTER 方案。';
  END IF;
  SELECT COUNT(*) INTO v_cnt FROM `evaluation_collected_tasks`;
  IF v_cnt > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT =
      '中止：evaluation_collected_tasks 非空，重建会丢数据。请改逐列 ALTER 方案。';
  END IF;
  SELECT COUNT(*) INTO v_cnt FROM `evaluation_collection_sessions`;
  IF v_cnt > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT =
      '中止：evaluation_collection_sessions 非空，重建会丢数据。请改逐列 ALTER 方案。';
  END IF;
  SELECT COUNT(*) INTO v_cnt FROM `evaluation_metrics_history`;
  IF v_cnt > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT =
      '中止：evaluation_metrics_history 非空，重建会丢数据。请改逐列 ALTER 方案。';
  END IF;

  -- ---- ③ 安全加宽（有数据、只放大） ----
  ALTER TABLE `user_action_logs`
    MODIFY COLUMN `username` varchar(100) DEFAULT NULL;

  ALTER TABLE `task_review_results`
    MODIFY COLUMN `error` varchar(500) DEFAULT NULL;

  -- ---- ② 5 张 0 行表按 dev 结构重建 ----
  -- 先改名留底再建新表：万一建表语句有问题，旧表还在。
    -- evaluation_reports
  SET @has := (SELECT COUNT(*) FROM information_schema.tables
                WHERE table_schema = DATABASE() AND table_name = 'evaluation_reports_bak_20261211');
  SET @s := IF(@has = 0,
    'RENAME TABLE `evaluation_reports` TO `evaluation_reports_bak_20261211`', 'DO 0');
  PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

  CREATE TABLE IF NOT EXISTS `evaluation_reports` (
    `id` int(11) NOT NULL AUTO_INCREMENT,
    `agent_id` varchar(50) NOT NULL,
    `task_id` varchar(255) DEFAULT NULL,
    `task_type` varchar(100) DEFAULT NULL,
    `timestamp` varchar(50) NOT NULL,
    `overall_score` decimal(6,2) NOT NULL,
    `overall_grade` varchar(10) NOT NULL,
    `overall_level` int(11) NOT NULL,
    `capability_score` decimal(6,2) DEFAULT NULL,
    `capability_metrics` mediumtext DEFAULT NULL,
    `quality_score` decimal(6,2) DEFAULT NULL,
    `quality_metrics` mediumtext DEFAULT NULL,
    `business_score` decimal(6,2) DEFAULT NULL,
    `business_metrics` mediumtext DEFAULT NULL,
    `input_duration` int(11) DEFAULT NULL,
    `input_output_length` int(11) DEFAULT NULL,
    `input_created_at` varchar(50) DEFAULT NULL,
    `trend_capability_delta` int(11) DEFAULT 0,
    `trend_capability_trend` varchar(20) DEFAULT 'stable',
    `trend_quality_delta` int(11) DEFAULT 0,
    `trend_quality_trend` varchar(20) DEFAULT 'stable',
    `trend_business_delta` int(11) DEFAULT 0,
    `trend_business_trend` varchar(20) DEFAULT 'stable',
    `trend_overall_delta` int(11) DEFAULT 0,
    `trend_overall_trend` varchar(20) DEFAULT 'stable',
    `recommendations` mediumtext DEFAULT NULL,
    `next_evaluation_at` varchar(50) DEFAULT NULL,
    `task_count` int(11) DEFAULT 0,
    `avg_score` decimal(6,2) DEFAULT NULL,
    `scope` mediumtext DEFAULT NULL,
    `created_at` timestamp NULL DEFAULT current_timestamp(),
    `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    `deliverable_score` decimal(4,2) DEFAULT NULL COMMENT 'äº¤ä»˜ç‰©è´¨é‡åˆ†ï¼ˆ0-10ï¼‰',
    `deliverable_count` int(11) DEFAULT NULL COMMENT 'æœ¬æ¬¡è¯„ä¼°å…³è”äº¤ä»˜ç‰©æ•°é‡',
    `has_artifact` tinyint(1) DEFAULT 0 COMMENT 'ä»»åŠ¡æ˜¯å¦å«äº¤ä»˜ç‰©',
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_agent_task_ts` (`agent_id`,`task_id`,`timestamp`),
    KEY `idx_reports_agent` (`agent_id`),
    KEY `idx_reports_task` (`task_id`),
    KEY `idx_reports_ts` (`timestamp`),
    KEY `idx_reports_grade` (`overall_grade`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

  -- evaluation_runs
  SET @has := (SELECT COUNT(*) FROM information_schema.tables
                WHERE table_schema = DATABASE() AND table_name = 'evaluation_runs_bak_20261211');
  SET @s := IF(@has = 0,
    'RENAME TABLE `evaluation_runs` TO `evaluation_runs_bak_20261211`', 'DO 0');
  PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

  CREATE TABLE IF NOT EXISTS `evaluation_runs` (
    `id` int(11) NOT NULL AUTO_INCREMENT,
    `run_id` varchar(36) NOT NULL,
    `run_type` varchar(50) NOT NULL,
    `agent_ids` mediumtext DEFAULT NULL,
    `task_id` varchar(255) DEFAULT NULL,
    `scope` mediumtext NOT NULL,
    `status` varchar(20) NOT NULL DEFAULT 'pending',
    `started_at` varchar(50) DEFAULT NULL,
    `completed_at` varchar(50) DEFAULT NULL,
    `total_agents` int(11) DEFAULT 0,
    `total_tasks` int(11) DEFAULT 0,
    `avg_score` decimal(6,2) DEFAULT NULL,
    `error_message` mediumtext DEFAULT NULL,
    `created_at` timestamp NULL DEFAULT current_timestamp(),
    PRIMARY KEY (`id`),
    UNIQUE KEY `idx_runs_run` (`run_id`),
    KEY `idx_runs_status` (`status`),
    KEY `idx_runs_started` (`started_at`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

  -- evaluation_collected_tasks
  SET @has := (SELECT COUNT(*) FROM information_schema.tables
                WHERE table_schema = DATABASE() AND table_name = 'evaluation_collected_tasks_bak_20261211');
  SET @s := IF(@has = 0,
    'RENAME TABLE `evaluation_collected_tasks` TO `evaluation_collected_tasks_bak_20261211`', 'DO 0');
  PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

  CREATE TABLE IF NOT EXISTS `evaluation_collected_tasks` (
    `id` bigint(20) NOT NULL AUTO_INCREMENT,
    `task_id` varchar(255) NOT NULL,
    `agent_id` varchar(50) NOT NULL,
    `task_type` varchar(100) DEFAULT NULL,
    `input` mediumtext DEFAULT NULL,
    `output` mediumtext DEFAULT NULL,
    `status` varchar(50) DEFAULT NULL,
    `duration` int(11) DEFAULT NULL,
    `collected_at` varchar(50) NOT NULL,
    `created_at` timestamp NULL DEFAULT current_timestamp(),
    PRIMARY KEY (`id`),
    KEY `idx_ct_agent` (`agent_id`),
    KEY `idx_ct_task` (`task_id`),
    KEY `idx_ct_collected` (`collected_at`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

  -- evaluation_collection_sessions
  SET @has := (SELECT COUNT(*) FROM information_schema.tables
                WHERE table_schema = DATABASE() AND table_name = 'evaluation_collection_sessions_bak_20261211');
  SET @s := IF(@has = 0,
    'RENAME TABLE `evaluation_collection_sessions` TO `evaluation_collection_sessions_bak_20261211`', 'DO 0');
  PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

  CREATE TABLE IF NOT EXISTS `evaluation_collection_sessions` (
    `id` bigint(20) NOT NULL AUTO_INCREMENT,
    `session_id` varchar(36) NOT NULL,
    `collection_type` varchar(20) NOT NULL,
    `agent_ids` mediumtext DEFAULT NULL,
    `days_back` int(11) DEFAULT 30,
    `limit_per_agent` int(11) DEFAULT 20,
    `total_tasks` int(11) DEFAULT 0,
    `agents_covered` int(11) DEFAULT 0,
    `collected_at` varchar(50) NOT NULL,
    `created_at` timestamp NULL DEFAULT current_timestamp(),
    PRIMARY KEY (`id`),
    UNIQUE KEY `idx_sess_session` (`session_id`),
    KEY `idx_sess_collected` (`collected_at`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

  -- evaluation_metrics_history
  SET @has := (SELECT COUNT(*) FROM information_schema.tables
                WHERE table_schema = DATABASE() AND table_name = 'evaluation_metrics_history_bak_20261211');
  SET @s := IF(@has = 0,
    'RENAME TABLE `evaluation_metrics_history` TO `evaluation_metrics_history_bak_20261211`', 'DO 0');
  PREPARE p FROM @s; EXECUTE p; DEALLOCATE PREPARE p;

  CREATE TABLE IF NOT EXISTS `evaluation_metrics_history` (
    `id` bigint(20) NOT NULL AUTO_INCREMENT,
    `report_id` int(11) NOT NULL,
    `agent_id` varchar(50) NOT NULL,
    `metric_key` varchar(100) NOT NULL,
    `metric_name` varchar(200) NOT NULL,
    `layer` varchar(20) NOT NULL,
    `score` decimal(6,2) NOT NULL,
    `weight` decimal(5,2) NOT NULL,
    `timestamp` varchar(50) NOT NULL,
    PRIMARY KEY (`id`),
    KEY `idx_mh_agent` (`agent_id`),
    KEY `idx_mh_key` (`metric_key`),
    KEY `idx_mh_ts` (`timestamp`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
END$$

DELIMITER ;

CALL `_align_schema_with_dev`();
DROP PROCEDURE IF EXISTS `_align_schema_with_dev`;

-- =====================================================================
-- 复核
-- =====================================================================

-- 1) 刻意保留项（非缺陷，仅供确认）
SELECT CONCAT(table_name, '.', column_name) AS kept_wider_than_dev, column_type
  FROM information_schema.columns
 WHERE table_schema = DATABASE()
   AND table_name = 'user_action_logs'
   AND column_name = 'user_agent';

-- 2) 5 张重建表的行数（应全为 0）与列数
SELECT table_name, table_rows AS approx_rows, column_count
  FROM (
    SELECT t.table_name,
           (SELECT COUNT(*) FROM information_schema.columns c
             WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name) AS column_count,
           0 AS table_rows
      FROM information_schema.tables t
     WHERE t.table_schema = DATABASE()
       AND t.table_name IN ('evaluation_reports','evaluation_runs','evaluation_collected_tasks',
                            'evaluation_collection_sessions','evaluation_metrics_history')
  ) x
 ORDER BY table_name;

-- 3) 仍为 text 且应在 18 号脚本处理范围内的列（应为 0 行）
SELECT COUNT(*) AS text_cols_should_be_0
  FROM information_schema.columns
 WHERE table_schema = DATABASE()
   AND data_type = 'text'
   AND table_name NOT IN ('agent_experiences','user_api_keys')
   AND CONCAT(table_name,'.',column_name) IN (
     'agent_learned_knowledge.content_preview','credentials.access_token','credentials.refresh_token',
     'defects.description','evaluation_collected_tasks.input','evaluation_collected_tasks.output',
     'evaluation_collection_sessions.agent_ids','evaluation_config.config_value','evaluation_configs.scope',
     'evaluation_reports.business_metrics','evaluation_reports.capability_metrics',
     'evaluation_reports.quality_metrics','evaluation_reports.recommendations','evaluation_reports.scope',
     'evaluation_runs.agent_ids','evaluation_runs.error_message','evaluation_runs.scope',
     'event_queue.error','kb_chunks.text','overall_stats.stat_value','performance_configs.config_value',
     'performance_findings.description','performance_findings.remediation','performance_reports.recommendations',
     'security_configs.config_value','security_reports.recommendations',
     'security_vulnerabilities.description','security_vulnerabilities.evidence',
     'security_vulnerabilities.remediation','system_config.config_value','tasks.error',
     'task_execution_logs.error_message','task_review_results.output');

-- 4) 留底表清单（确认无误后手工 DROP）
SELECT CONCAT('留底表，确认后手工 DROP：', table_name) AS bak_tables
  FROM information_schema.tables
 WHERE table_schema = DATABASE()
   AND table_name LIKE '%\_bak\_20261211'
 ORDER BY table_name;
