-- =====================================================================
-- 18-fix-text-columns-to-mediumtext.sql
--
-- 用途：把「规范要求 mediumtext、存量库仍是 text」的列统一改过来。
--
-- 为什么需要这个脚本（2026-12-11）
--   MySQL 的 `text` 上限 65535 字节。交付物/报告/日志写超了会直接报
--   ER_TRUNCATED_WRONG_VALUE_FOR_FIELD 或 ER_DATA_TOO_LONG，任务失败且
--   错误信息指向编码，极易误判成「字符集问题」而不是「列容量不足」。
--   00-schema-full.sql（开发库导出）里这些列早已是 mediumtext，
--   但存量库没有跟着演进；01-schema-incremental.sql 又是 2026-07-30
--   自动生成的旧快照，其中有 7 处仍写 text，反而会把人带回旧类型。
--
-- 口径（重要）
--   唯一事实源是 `00-schema-full.sql` + 本机 dev 库的实际结构。
--   本脚本处理的 33 列，判定条件是**两条同时成立**：
--     ① 00-schema-full.sql 定义为 mediumtext
--     ② dev 库（test_platform_dev）实际就是 mediumtext
--   生产实测这 33 列仍为 text，故需修正。
--
-- 刻意不动（避免把「设计如此」改成「看起来更大」）
--   · agent_experiences.guidance / .samples    —— 12 号脚本建表即 text
--   · user_api_keys.api_key_enc                —— 11 号脚本建表即 text（密文定长）
--   · evaluation_runs.result_summary           —— 00 全量脚本无此列（运行期 ALTER 产物）
--   · task_review_results.error                —— 同上
--   · tasks_c_backup_20260818.*                —— 一次性备份表，无长期写入
--
-- 幂等性
--   全部用「仅当当前类型为 text 时才 MODIFY」。已经是 mediumtext 的列
--   不会被再次改写，因此可以在任何库上重复执行。
--   判断方式：查 information_schema，用动态 SQL 拼出需要执行的 MODIFY。
--   这样不依赖 MySQL 版本是否支持 ADD COLUMN IF NOT EXISTS 之类的语法。
--
-- 用法
--   mysql -u <user> -p <db> < database/18-fix-text-columns-to-mediumtext.sql
--   执行完会打印实际改动的列；0 行表示已全部达标。
--
-- 回滚
--   本脚本只放大容量、不改语义，正常无需回滚。
--   确需回退时把对应列 MODIFY 回 text；前提是当前数据都 ≤ 65535 字节，
--   否则会因截断风险被 MySQL 拒绝——这也正是当初要扩容的原因。
-- =====================================================================

SET NAMES utf8mb4;

-- ---------------------------------------------------------------------
-- 待修列清单
--
-- 用临时表承载清单，好处是：清单可读、可审计，执行逻辑只有一段。
-- ---------------------------------------------------------------------
DROP TEMPORARY TABLE IF EXISTS `_text_cols_to_widen`;
CREATE TEMPORARY TABLE `_text_cols_to_widen` (
  `table_name`  varchar(64)  NOT NULL,
  `column_name` varchar(64)  NOT NULL,
  `not_null`    tinyint(1)   NOT NULL DEFAULT 0,
  PRIMARY KEY (`table_name`, `column_name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO `_text_cols_to_widen` (`table_name`, `column_name`, `not_null`) VALUES
  ('agent_learned_knowledge',        'content_preview',      0),
  ('credentials',                    'access_token',         0),
  ('credentials',                    'refresh_token',        0),
  ('defects',                        'description',          0),
  ('evaluation_collected_tasks',     'input',                0),
  ('evaluation_collected_tasks',     'output',               0),
  ('evaluation_collection_sessions', 'agent_ids',            0),
  ('evaluation_config',              'config_value',         0),
  ('evaluation_configs',             'scope',                1),
  ('evaluation_reports',             'business_metrics',     0),
  ('evaluation_reports',             'capability_metrics',   0),
  ('evaluation_reports',             'quality_metrics',      0),
  ('evaluation_reports',             'recommendations',      0),
  ('evaluation_reports',             'scope',                0),
  ('evaluation_runs',                'agent_ids',            0),
  ('evaluation_runs',                'error_message',        0),
  ('evaluation_runs',                'scope',                1),
  ('event_queue',                    'error',                0),
  ('kb_chunks',                      'text',                 1),
  ('overall_stats',                  'stat_value',           0),
  ('performance_configs',            'config_value',         0),
  ('performance_findings',           'description',          0),
  ('performance_findings',           'remediation',          0),
  ('performance_reports',            'recommendations',      0),
  ('security_configs',               'config_value',         0),
  ('security_reports',               'recommendations',      0),
  ('security_vulnerabilities',       'description',          0),
  ('security_vulnerabilities',       'evidence',             0),
  ('security_vulnerabilities',       'remediation',          0),
  ('system_config',                  'config_value',         0),
  ('tasks',                          'error',                0),
  ('task_execution_logs',            'error_message',        0),
  ('task_review_results',            'output',               0);

-- ---------------------------------------------------------------------
-- 计算「确实还是 text」的列
--
-- 只挑 data_type='text'。已经是 mediumtext / longtext 的跳过，
-- 保证重复执行安全，也避免把 longtext 误缩成 mediumtext。
-- 表或列不存在的记录也会被排除（INNER JOIN），
-- 这样在只建了一部分表的库上执行不会报错。
-- ---------------------------------------------------------------------
DROP TEMPORARY TABLE IF EXISTS `_text_cols_pending`;
CREATE TEMPORARY TABLE `_text_cols_pending` (
  `table_name`  varchar(64) NOT NULL,
  `column_name` varchar(64) NOT NULL,
  `not_null`    tinyint(1)  NOT NULL,
  PRIMARY KEY (`table_name`, `column_name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO `_text_cols_pending` (`table_name`, `column_name`, `not_null`)
SELECT w.`table_name`, w.`column_name`, w.`not_null`
  FROM `_text_cols_to_widen` w
  JOIN information_schema.`COLUMNS` c
    ON c.`TABLE_SCHEMA` = DATABASE()
   AND c.`TABLE_NAME`   = w.`table_name`
   AND c.`COLUMN_NAME`  = w.`column_name`
 WHERE c.`DATA_TYPE` = 'text';

-- ---------------------------------------------------------------------
-- 生成并执行 MODIFY
--
-- 逐列拼语句再 PREPARE 执行（MySQL 不支持在 ALTER 里用变量表示列名）。
-- 保留 NOT NULL / NULL 语义，不带 COMMENT：
--   00-schema-full.sql 里的 COMMENT 是从 latin1 库导出的乱码，
--   照抄会把乱码写进生产列注释，宁可留空也不传播。
-- ---------------------------------------------------------------------
SET SESSION group_concat_max_len = 1024 * 1024;

SELECT CONCAT('待扩容列数：', COUNT(*)) AS `before`
  FROM `_text_cols_pending`;

SET @ddl = (
  SELECT GROUP_CONCAT(
           CONCAT(
             'ALTER TABLE `', `table_name`, '` ',
             'MODIFY COLUMN `', `column_name`, '` mediumtext ',
             IF(`not_null` = 1, 'NOT NULL', 'NULL DEFAULT NULL'),
             ';'
           )
           ORDER BY `table_name`, `column_name`
           SEPARATOR '\n'
         )
    FROM `_text_cols_pending`
);

-- 没有待修列时 @ddl 为 NULL，不执行
SET @ddl = IFNULL(@ddl, 'DO 0');
SELECT IF(@ddl = 'DO 0', '已是目标类型，无需改动', @ddl) AS `ddl_preview`;

PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------------------------------------------------------------------
-- 复核：把仍然小于 mediumtext 的列打出来（应为 0 行）
-- ---------------------------------------------------------------------
SELECT COUNT(*) AS `remaining_text_columns_should_be_0`
  FROM `_text_cols_to_widen` w
  JOIN information_schema.`COLUMNS` c
    ON c.`TABLE_SCHEMA` = DATABASE()
   AND c.`TABLE_NAME`   = w.`table_name`
   AND c.`COLUMN_NAME`  = w.`column_name`
 WHERE c.`DATA_TYPE` = 'text';

DROP TEMPORARY TABLE IF EXISTS `_text_cols_pending`;
DROP TEMPORARY TABLE IF EXISTS `_text_cols_to_widen`;
