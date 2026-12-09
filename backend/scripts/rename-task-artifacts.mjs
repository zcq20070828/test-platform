#!/usr/bin/env node
/**
 * 一次性脚本：把某个任务的交付物重命名，并同步数据库记录（2026-12-09）
 *
 * 背景：生产任务 ce23ef92 的交付物名里带了一段模型自加的解释
 *   「…活动（取自输入文档标题与文件名，原样引用；原文「活动名称」字段为空，
 *     活动ID为_NationalTokenPK_全网算力大作战）V1.0.0需求分析报告.xlsx」
 * 代码侧已修（main 487d474），只影响新任务；这个任务的三个文件需要回改。
 *
 * 改三处，缺一不可：
 *   1) 磁盘文件名（backend/output/<taskId>/ 下）
 *   2) tasks.artifacts JSON 里的 name 与 path（下载/预览/详情都读它）
 *   3) task_output_files.file_path（版本历史）
 *
 * 用法：
 *   # 干跑（默认，只打印将改什么）
 *   node backend/scripts/rename-task-artifacts.mjs --task <taskId>
 *
 *   # 落盘执行（先自动备份到 --backup-dir）
 *   node backend/scripts/rename-task-artifacts.mjs --task <taskId> --apply \
 *     --backup-dir /root/prod_backup_20261209_102922
 *
 *   # 回滚（用 apply 时生成的备份文件）
 *   node backend/scripts/rename-task-artifacts.mjs --rollback <backup.json>
 *
 * 注意：
 *   · 只处理「括号补充含解释性措辞或超过 40 字」的括号段，与 server.js 的
 *     stripProjectNameExplanation 保持同一判据；合法短补充（活动ID 等）不动。
 *   · 改名在同一目录内 rename，原子操作；DB 更新在事务里，失败则把文件改回去。
 *   · 生产进程内存里可能缓存了该任务对象，执行后需要 pm2 restart 才能看到新名字。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// 数据库模块按「运行目录」解析，而不是按脚本位置：
// 脚本常放在备份目录里执行（生产 /root/prod_backup_*），
// 相对 ../database/db.js 会解析到 /root/database 而失败。
// 用法约定：cd <部署目录>/backend && node /path/to/rename-task-artifacts.mjs ...
// 可用 RENAME_DB_MODULE 显式覆盖。
const dbModulePath = process.env.RENAME_DB_MODULE
  || path.resolve(process.cwd(), 'database', 'db.js');
if (!fs.existsSync(dbModulePath)) {
  console.error(`找不到数据库模块：${dbModulePath}`);
  console.error('请在 <部署目录>/backend 下执行，或用 RENAME_DB_MODULE 指定路径');
  process.exit(2);
}
const { pool, query } = await import(pathToFileURL(dbModulePath).href);

const PAREN_EXPLAIN_MARK = /来源|出处|取自|原样引用|原文|未提供|未填写|为空|说明|依据|备注|推断|待确认|未作归纳|输入文档|附件名/;

function stripExplanation(name) {
  const raw = String(name || '');
  const ext = path.extname(raw);
  const stem = ext ? raw.slice(0, -ext.length) : raw;
  const cleaned = stem.replace(/[（(]([^（）()]*)[)）]/g, (whole, inner) => {
    const innerText = String(inner || '').trim();
    if (!innerText) return '';
    return (PAREN_EXPLAIN_MARK.test(innerText) || innerText.length > 40) ? '' : whole;
  }).replace(/\s{2,}/g, ' ').trim();
  return cleaned + ext;
}

function parseArgs(argv) {
  const args = { apply: false, task: null, backupDir: null, rollback: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--task') args.task = argv[++i];
    else if (a === '--backup-dir') args.backupDir = argv[++i];
    else if (a === '--rollback') args.rollback = argv[++i];
    else { console.error(`未知参数：${a}`); process.exit(2); }
  }
  return args;
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return []; }
  }
  return [];
}

async function buildPlan(taskId) {
  const rows = await query('SELECT id, artifacts FROM tasks WHERE id=?', [taskId]);
  if (!rows.length) throw new Error(`任务不存在：${taskId}`);
  const artifacts = asArray(rows[0].artifacts);
  if (!artifacts.length) throw new Error(`任务 ${taskId} 没有 artifacts`);

  const plan = [];
  for (const art of artifacts) {
    const oldName = String(art?.name || '');
    const oldPath = String(art?.path || '');
    if (!oldName || !oldPath) continue;
    const newName = stripExplanation(oldName);
    if (newName === oldName) continue;
    const newPath = path.join(path.dirname(oldPath), newName);
    plan.push({
      id: art.id,
      oldName,
      newName,
      oldPath,
      newPath,
      oldExists: fs.existsSync(oldPath),
      newExists: fs.existsSync(newPath),
    });
  }

  // task_output_files 里指向这些旧路径的行
  const outRows = [];
  for (const p of plan) {
    const related = await query(
      'SELECT id, file_path FROM task_output_files WHERE task_id=? AND file_path=?',
      [taskId, p.oldPath],
    );
    for (const r of related) outRows.push({ id: r.id, from: r.file_path, to: p.newPath });
  }
  return { artifacts, plan, outRows };
}

function printPlan(taskId, { plan, outRows }, apply) {
  console.log(`任务 ${taskId}：${plan.length} 个文件需要改名${apply ? '（即将执行）' : '（干跑，不改动）'}`);
  for (const p of plan) {
    console.log(`\n  ${p.id}`);
    console.log(`    旧: ${p.oldName}`);
    console.log(`    新: ${p.newName}`);
    console.log(`    盘: ${p.oldExists ? '存在' : '缺失！'}${p.newExists ? ' / 目标已存在，将跳过' : ''}`);
  }
  console.log(`\ntask_output_files 受影响行：${outRows.length}`);
}

async function applyPlan(taskId, { artifacts, plan, outRows }, backupDir) {
  const eligible = plan.filter((p) => p.oldExists && !p.newExists);
  const skipped = plan.filter((p) => !p.oldExists || p.newExists);
  if (skipped.length) {
    console.log(`\n⚠️  ${skipped.length} 个文件跳过（源缺失或目标已存在）：`);
    for (const s of skipped) console.log(`   - ${s.id}: ${s.oldName}`);
  }
  if (!eligible.length) {
    console.log('\n没有可执行的文件，退出。');
    return { renamed: 0 };
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(backupDir, `rename-task-${taskId}-${stamp}.json`);
  const backup = {
    taskId,
    createdAt: new Date().toISOString(),
    artifactsBefore: artifacts,
    outputFilesBefore: outRows,
    renames: eligible.map((p) => ({ from: p.oldPath, to: p.newPath })),
  };
  fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2), 'utf8');
  console.log(`\n备份已写入：${backupFile}`);

  // 1) 先改磁盘（同目录 rename，原子）
  const done = [];
  try {
    for (const p of eligible) {
      fs.renameSync(p.oldPath, p.newPath);
      done.push(p);
      console.log(`  ✅ 改名 ${p.oldName} → ${p.newName}`);
    }
  } catch (e) {
    console.error(`\n❌ 文件改名失败，回滚已改的文件：${e.message}`);
    for (const p of done.reverse()) {
      try { fs.renameSync(p.newPath, p.oldPath); } catch (_) { /* 尽力而为 */ }
    }
    throw e;
  }

  // 2) 再改 DB（事务）；失败则把文件改回去
  const nextArtifacts = artifacts.map((art) => {
    const hit = eligible.find((p) => p.id === art.id);
    if (!hit) return art;
    return { ...art, name: hit.newName, path: hit.newPath };
  });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const p of eligible) {
      for (const r of outRows) {
        if (r.from !== p.oldPath) continue;
        await conn.execute('UPDATE task_output_files SET file_path=? WHERE id=?', [p.newPath, r.id]);
      }
    }
    await conn.execute('UPDATE tasks SET artifacts=? WHERE id=?', [JSON.stringify(nextArtifacts), taskId]);
    await conn.commit();
    console.log('\n  ✅ DB 已更新（tasks.artifacts + task_output_files）');
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error(`\n❌ DB 更新失败，回滚磁盘改名：${e.message}`);
    for (const p of eligible) {
      try { if (fs.existsSync(p.newPath)) fs.renameSync(p.newPath, p.oldPath); } catch (_) { /* 尽力而为 */ }
    }
    throw e;
  } finally {
    conn.release();
  }

  return { renamed: eligible.length, backupFile };
}

async function verify(taskId, plan) {
  const rows = await query('SELECT artifacts FROM tasks WHERE id=?', [taskId]);
  const after = asArray(rows[0].artifacts);
  console.log('\n=== 验证 ===');
  for (const art of after) {
    const exists = art.path ? fs.existsSync(art.path) : false;
    console.log(`  ${exists ? '✅' : '❌'} ${art.name}  (${exists ? '文件存在' : '文件缺失'})`);
  }
  const leftovers = plan.filter((p) => fs.existsSync(p.oldPath));
  if (leftovers.length) {
    console.log(`  ⚠️  仍有 ${leftovers.length} 个旧文件在盘上（可能被其他行引用）：`);
    for (const l of leftovers) console.log(`     - ${l.oldPath}`);
  }
}

async function rollback(backupFile) {
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  const { taskId, artifactsBefore, outputFilesBefore, renames } = backup;
  if (!taskId || !Array.isArray(artifactsBefore)) throw new Error('备份文件格式不对');

  // 文件改回
  for (const r of renames) {
    if (fs.existsSync(r.to) && !fs.existsSync(r.from)) {
      fs.renameSync(r.to, r.from);
      console.log(`  ↩️  ${r.to} → ${r.from}`);
    } else {
      console.log(`  ⚠️  跳过（源或目标状态不符）：${r.from}`);
    }
  }
  // DB 改回
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const row of outputFilesBefore || []) {
      await conn.execute('UPDATE task_output_files SET file_path=? WHERE id=?', [row.from, row.id]);
    }
    await conn.execute('UPDATE tasks SET artifacts=? WHERE id=?', [JSON.stringify(artifactsBefore), taskId]);
    await conn.commit();
    console.log('  ✅ DB 已还原');
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.rollback) {
    console.log(`=== 回滚：${args.rollback} ===`);
    await rollback(args.rollback);
    console.log('\n回滚完成。生产请 pm2 restart test-platform 让内存任务对象重新加载。');
    return;
  }
  if (!args.task) {
    console.error('必须指定 --task <taskId> 或 --rollback <backup.json>');
    process.exit(2);
  }

  const plan = await buildPlan(args.task);
  printPlan(args.task, plan, args.apply);

  if (!args.apply) {
    console.log('\n干跑结束。确认无误后加 --apply 执行（会自动备份）。');
    return;
  }
  const backupDir = args.backupDir || path.join(process.cwd(), 'backup-rename');
  const result = await applyPlan(args.task, plan, backupDir);
  await verify(args.task, plan.plan);
  console.log(`\n完成：改名 ${result.renamed} 个文件。`);
  console.log('生产进程内存里可能仍缓存旧任务对象，需要 pm2 restart test-platform 后前端才看到新名字。');
}

main()
  .catch((e) => { console.error(`\n失败：${e.message}`); process.exitCode = 1; })
  .finally(() => pool.end().catch(() => {}));
