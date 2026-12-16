/**
 * md 交付物不显示「用作输入」（2026-12-16 用户要求）
 *
 * 用户截图：任务详情里的 md 交付物卡片带「预览 / 复制 / 用作输入 / 下载」，
 * 要求非工作流模式下 md 格式的交付不要「用作输入」按钮，并强调「注意改全面」。
 *
 * 排查发现三个调用方都通过 ArtifactCard 渲染，但 DashboardChatPanel 里
 * 还残留一套 2026-11-25 重构前的旧预览弹窗（含两个「用作输入」按钮），
 * 属于死代码但会让人误以为还有第二个入口 —— 一并删除。
 *
 * 工作流模式（UnifiedChatPanel / WorkflowView）已从前端屏蔽，因此
 * md 排除直接做在 ArtifactCard 的 canUseAsInput 判据里，所有界面一致。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..', '..');
const FE = path.join(ROOT, 'frontend', 'src');
const CARD = fs.readFileSync(path.join(FE, 'components', 'ArtifactCard.vue'), 'utf8');
const DASHBOARD = fs.readFileSync(path.join(FE, 'components', 'DashboardChatPanel.vue'), 'utf8');
const TASKS = fs.readFileSync(path.join(FE, 'views', 'TasksView.vue'), 'utf8');
const UNIFIED = fs.readFileSync(path.join(FE, 'components', 'UnifiedChatPanel.vue'), 'utf8');

let passed = 0;
let failed = 0;
function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  ❌ ${name} :: ${e.message}`);
  }
}

console.log('=== md 交付物不显示「用作输入」 单元测试 ===');

/** 只看生效代码，忽略注释 */
function realCode(src) {
  return src
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|<!--|\*|\/\*|\{?\/\*)/.test(l))
    .join('\n');
}

t('ArtifactCard 的 canUseAsInput 排除 md/markdown', () => {
  const idx = CARD.indexOf('const canUseAsInput = computed');
  assert.ok(idx > 0, '找不到 canUseAsInput');
  const line = CARD.slice(idx, idx + 200);
  assert.ok(/!isBinary\.value/.test(line), '仍应排除二进制');
  assert.ok(/!isMarkdownArtifact\.value/.test(line), 'canUseAsInput 未排除 md/markdown');
  const def = CARD.match(/const isMarkdownArtifact = computed\(\(\) => (\/[^\n]+\/)/);
  assert.ok(def, '找不到 isMarkdownArtifact 定义');
  const re = new RegExp(def[1].slice(1, -1));
  for (const f of ['交付物.md', '报告.markdown']) {
    assert.ok(re.test(f), `isMarkdownArtifact 应匹配 ${f}`);
  }
  for (const f of ['交付物.docx', '脚本.py', '数据.csv', '说明.txt']) {
    assert.ok(!re.test(f), `isMarkdownArtifact 不应匹配 ${f}`);
  }
});

t('md 的可见性：show 里有 useAsInput 时仍被 visible 拦下', () => {
  // 模拟 visible：show 包含 → 走 canUseAsInput；md 时 canUseAsInput=false
  const visibleStart = CARD.indexOf('function visible(');
  assert.ok(visibleStart > 0, '找不到 visible');
  const block = CARD.slice(visibleStart, visibleStart + 400);
  assert.ok(/action === 'useAsInput'\) return canUseAsInput\.value/.test(block),
    'visible 未使用 canUseAsInput');
});

t('非 md 文本（如 .py/.csv）仍保留「用作输入」能力（只排除 md）', () => {
  const idx = CARD.indexOf('const canUseAsInput = computed');
  const line = CARD.slice(idx, idx + 200);
  assert.ok(!/!isText/.test(line) && !/!isTextDoc/.test(line),
    '不要误伤所有文本格式，只排除 md');
});

t('DashboardChatPanel 的旧预览弹窗（含两个「用作输入」按钮）已删除', () => {
  const code = realCode(DASHBOARD);
  assert.ok(!/v-model="previewVisible"/.test(code), '仍有旧预览弹窗');
  assert.ok(!/function openPreview/.test(code), '仍保留 openPreview');
  assert.ok(!/function copyArtifactContent/.test(code), '仍保留 copyArtifactContent');
  assert.ok(!/function downloadArtifact/.test(code), '仍保留 downloadArtifact');
  // 按钮文案带 icon：只查 aria/按钮形态的「用作输入」，提示文案不算
  assert.ok(!/<MsIcon name="arrow_forward" \/>\s*用作输入/.test(code), '仍有旧「用作输入」按钮');
});

t('「用作输入」按钮模板只在 ArtifactCard 一处（改全面）', () => {
  for (const [name, src] of [['DashboardChatPanel', DASHBOARD], ['TasksView', TASKS], ['UnifiedChatPanel', UNIFIED]]) {
    const code = realCode(src);
    assert.ok(!/arrow_forward/.test(code), `${name} 生效代码里仍有用作输入图标`);
  }
  assert.ok(/<MsIcon name="arrow_forward" \/> 用作输入/.test(CARD), 'ArtifactCard 缺按钮模板');
});

t('判据只有一份：三个调用方都不自己定义 md 判据', () => {
  for (const [name, src] of [['DashboardChatPanel', DASHBOARD], ['TasksView', TASKS], ['UnifiedChatPanel', UNIFIED]]) {
    const code = realCode(src);
    assert.ok(!/const isMarkdown/.test(code), `${name} 自己定义了 isMarkdown 判据`);
    assert.ok(!/\.(md|markdown)\)?\$?\/\.test\(/.test(code), `${name} 自己写了 md 扩展名匹配`);
  }
});

t('DashboardChatPanel 预览相关的 import 与死函数已清理', () => {
  const code = realCode(DASHBOARD);
  assert.ok(!/from 'highlight\.js'/.test(code), '仍 import highlight.js');
  assert.ok(!/from 'marked'/.test(code), '仍 import marked');
  assert.ok(!/function formatFileSize/.test(code), '仍保留 formatFileSize');
  assert.ok(!/function revokePreviewObjectUrl/.test(code), '仍保留 revokePreviewObjectUrl');
});

t('UnifiedChatPanel（工作流）也走同一判据，无独立按钮', () => {
  const code = realCode(UNIFIED);
  assert.ok(/<ArtifactCard/.test(code), 'UnifiedChatPanel 未使用 ArtifactCard');
  assert.ok(!/v-model="previewVisible"/.test(code), '仍有独立预览弹窗');
});

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
