/**
 * 流式 chunk 合并回归（2026-12-09）
 *
 * 用户实测「没有输出实时信息」，甚至停在某一行不再动。
 *
 * 实测任务 27f33982（原始 SSE 抓包，45 秒窗口）：
 *   · 7663 个 agent_stream_chunk 帧，合计 19.45MB
 *   · 其中 2391 个是 tool_call，每个都带「截至当前的完整 arguments」
 *     （p90 10KB、p99 16KB、最大 16.8KB）
 *   · 后端在发完第一批后自己也卡住：下一个流的 agent_stream_start 晚发 29 秒
 *
 * 浏览器 EventSource 是单线程解析：每帧 JSON.parse + 重渲染一个 16KB 的工具块，
 * 主线程被占满 → 界面「停住」；服务端也被反复 JSON 序列化拖慢。
 *
 * 修复：后端按 150ms 合并（thinking/content 累积文本，tool_call 只发最新快照），
 * 前端把 tool_call 也并入同一缓冲，避免逐帧解析渲染。
 *
 * 另有一个独立缺陷：模型流静默期间后端不发任何事件（实测静默后 20 分钟才被
 * 空闲看门狗掐断），用户无法区分「在长考」和「已经死了」。现在每 2 分钟补一条
 * 可见的 task_progress 心跳。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const serverSrc = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const storeSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'stores', 'main.ts'), 'utf8');

test('后端：thinking delta 进合并缓冲，不再逐帧 cb', () => {
  assert.match(serverSrc, /pendingThinking \+= thinkingText/);
  const bad = /cb\(\{[^}]*chunkType: 'thinking', chunkText: thinkingText/;
  assert.equal(bad.test(serverSrc), false, 'thinking 仍有逐帧发送');
});

test('后端：content delta 进合并缓冲，不再逐帧 cb', () => {
  assert.match(serverSrc, /pendingContent \+= delta\.content/);
  const bad = /cb\(\{[^}]*chunkType: 'content', chunkText: delta\.content/;
  assert.equal(bad.test(serverSrc), false, 'content 仍有逐帧发送');
});

test('后端：tool_call 只登记最新快照（替换语义）', () => {
  assert.match(serverSrc, /pendingToolSnapshots\.set\(idx, JSON\.stringify\(/);
  const bad = /cb\(\{[^}]*chunkType: 'tool_call', chunkText: JSON\.stringify/;
  assert.equal(bad.test(serverSrc), false, 'tool_call 仍有逐帧发送');
});

test('后端：flush 定时器走 AGENT_STREAM_FLUSH_MS，默认 150ms', () => {
  assert.match(serverSrc, /AGENT_STREAM_FLUSH_MS/);
  assert.match(serverSrc, /setTimeout\(flushStreamChunks, STREAM_FLUSH_MS\)/);
  // 同一快照不重复发（避免尾部空转）
  assert.match(serverSrc, /sentToolSnapshots\.get\(toolIdx\) === snapshot/);
});

test('后端：flush 顺序 thinking → tool_call → content', () => {
  const body = serverSrc.slice(
    serverSrc.indexOf('const flushStreamChunks = () => {'),
    serverSrc.indexOf('const scheduleStreamFlush = () => {'),
  );
  assert.ok(body.length > 0, '找不到 flushStreamChunks 实现');
  const iThink = body.indexOf("chunkType: 'thinking'");
  const iTool = body.indexOf("chunkType: 'tool_call'");
  const iContent = body.indexOf("chunkType: 'content'");
  assert.ok(iThink >= 0 && iTool >= 0 && iContent >= 0, 'flush 缺少某类 chunk');
  assert.ok(iThink < iTool && iTool < iContent, `flush 顺序错误: ${iThink}/${iTool}/${iContent}`);
});

test('后端：agent_stream_end 之前必须 flush 尾部缓冲', () => {
  const iFlush = serverSrc.indexOf('flushStreamChunks();\n\n        const endPayload');
  assert.ok(iFlush > 0, 'end 前没有 flushStreamChunks()');
});

test('后端：flush 定时器在 catch 里被清理（提到函数作用域）', () => {
  // 必须声明在 for(attempt) 级，catch 才看得到
  const decl = serverSrc.indexOf('let streamFlushTimer = null;');
  const catchCleanup = serverSrc.indexOf('clearTimeout(streamFlushTimer);');
  assert.ok(decl > 0 && catchCleanup > decl, 'streamFlushTimer 未在 catch 清理');
});

test('后端：静默期每 2 分钟发可见心跳，且先于空闲掐断', () => {
  assert.match(serverSrc, /lastSilenceNoticeMin/);
  assert.match(serverSrc, /仍在处理中：已 \$\{idleMin\} 分钟没有新输出/);
  const body = serverSrc.slice(
    serverSrc.indexOf('streamHeartbeatInterval = setInterval('),
    serverSrc.indexOf('}, 30000); // 每 30 秒检查一次'),
  );
  const iNotice = body.indexOf('lastSilenceNoticeMin');
  const iAbort = body.indexOf('streamIdleTimeoutMs)');
  assert.ok(iNotice > 0 && iAbort > iNotice, '心跳必须在掐断判断之前');
  // 心跳走 cb，确保带 taskId/userId（wrapWf 统一补）
  assert.match(body, /cb\(\{\s*type: 'task_progress'/);
});

test('前端：tool_call 不再逐帧解析渲染', () => {
  const handler = storeSrc.slice(
    storeSrc.indexOf("case 'agent_stream_chunk':"),
    storeSrc.indexOf("case 'agent_stream_end':"),
  );
  assert.match(handler, /scheduleStreamUpdate\(target\.id, 'tool_call'/);
  assert.equal(/JSON\.parse\(chunkText\)/.test(handler), false, 'handler 里仍在逐帧 JSON.parse');
});

test('前端：缓冲支持 tool_call 最新快照，flush 时替换同名工具步骤', () => {
  assert.match(storeSrc, /toolCall: \{ text: string; ts: string \} \| null/);
  assert.match(storeSrc, /buf\.toolCall = \{ text: chunkText, ts: ts \|\| new Date\(\)\.toISOString\(\) \}/);
  assert.match(storeSrc, /function applyToolCallChunk/);
  assert.match(storeSrc, /lastToolStep\.content = displayArgs/);
});
