/**
 * 普通用户可自助修改姓名 / 密码（2026-12-10）
 *
 * 用户要求：「普通用户要可以修改自己的姓名、密码」。
 *
 * 缺陷现场：前端 ProfileView.vue 页面早就做好了（姓名 + 新密码 + 确认密码），
 * 但保存时打的是 `PUT /api/users/:id`，而该接口带 `requireAdmin` 中间件 ——
 * 普通用户点保存必然 403，功能等于不存在。
 *
 * 修法：
 *   · 后端新增 `PUT /api/auth/me`（只改自己，不要求管理员）；
 *   · 前端改调 authApi.updateProfile。
 *
 * 本文件锁住三件事：接口存在且权限正确、字段边界钉死、前端确实换了接口。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const API = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'api', 'index.ts'), 'utf8');
const PROFILE = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'views', 'ProfileView.vue'), 'utf8');

/** 取出某个路由处理函数的源码块（从 app.<method>( 到下一个 app. 之前） */
function routeBlock(decl) {
  const start = SERVER.indexOf(decl);
  assert.ok(start > 0, `找不到路由：${decl}`);
  const next = SERVER.indexOf('\napp.', start + decl.length);
  return SERVER.slice(start, next > 0 ? next : start + 4000);
}

test('PUT /api/auth/me 存在，且不带 requireAdmin（普通用户可用）', () => {
  const block = routeBlock("app.put('/api/auth/me'");
  assert.match(block, /authenticate/, '缺少 authenticate');
  assert.doesNotMatch(block, /requireAdmin/, '仍然要求管理员权限，普通用户会 403');
});

test('接口只改自己：从 token 取 id，不接受请求体里的 id/username/role', () => {
  const block = routeBlock("app.put('/api/auth/me'");
  assert.match(block, /userDAO\.updateUser\(req\.user\.id/, '不是用 token 里的 id 更新');
  assert.match(block, /body\.role !== undefined \|\| body\.id !== undefined \|\| body\.username !== undefined/,
    '没有拒绝越权字段');
  assert.match(block, /只能修改姓名与密码/, '没有给出越权字段的明确提示');
});

test('改密码必须校验当前密码（只有 token 不够）', () => {
  const block = routeBlock("app.put('/api/auth/me'");
  assert.match(block, /currentPassword/, '没读当前密码');
  assert.match(block, /verifyCredentials\(req\.user\.username/, '没有校验当前密码');
  assert.match(block, /当前密码不正确/, '没有给出密码错误提示');
  assert.match(block, /修改密码需要提供当前密码/, '没拒绝「只给新密码」的请求');
});

test('SSO 用户不能改本地密码（改了也不生效）', () => {
  const block = routeBlock("app.put('/api/auth/me'");
  assert.match(block, /keycloak/, '没有识别 SSO 账号');
  assert.match(block, /密码请在身份平台修改/, '没有给出 SSO 的说明');
  // /api/auth/me 要告诉前端能不能改，用于置灰输入框
  const meBlock = routeBlock("app.get('/api/auth/me'");
  assert.match(meBlock, /canChangePassword/, '/api/auth/me 没返回 canChangePassword');
});

test('姓名与密码的长度边界', () => {
  const block = routeBlock("app.put('/api/auth/me'");
  assert.match(block, /姓名不能为空/, '没拒绝空姓名');
  assert.match(block, /姓名长度为 2-20 个字符/, '姓名长度校验缺失（与前端规则不一致）');
  assert.match(block, /密码长度至少 6 位/, '密码下限缺失');
  assert.match(block, /密码长度不能超过 128 位/, '密码上限缺失（bcrypt 只取前 72 字节，需限长）');
});

test('改名后同步内存 Map（否则界面仍显示旧姓名）', () => {
  const block = routeBlock("app.put('/api/auth/me'");
  assert.match(block, /users\.has\(req\.user\.id\)/, '没有同步内存 Map');
  assert.match(block, /mapUser\.name = updates\.name/, '没有把新姓名写进 Map');
});

test('新接口不返回任何密码字段', () => {
  const block = routeBlock("app.put('/api/auth/me'");
  const resPart = block.slice(block.indexOf('res.json('));
  assert.doesNotMatch(resPart, /password(Hash)?\s*:/, '响应里出现了密码字段');
});

test('前端改调自助接口，不再打管理员接口', () => {
  assert.match(API, /updateProfile/, 'api 层没有 updateProfile');
  assert.match(API, /'\/api\/auth\/me'/, 'updateProfile 没打 /api/auth/me');
  assert.match(PROFILE, /authApi\.updateProfile/, 'ProfileView 没调 updateProfile');
  // 关键回归：不能再走 userApi.update（那是管理员接口）
  assert.doesNotMatch(PROFILE, /userApi\.update/, 'ProfileView 仍在调管理员接口 userApi.update');
});

test('前端传字段名与后端一致（newPassword / currentPassword）', () => {
  assert.match(PROFILE, /data\.newPassword = form\.password/, '前端没传 newPassword');
  assert.match(PROFILE, /data\.currentPassword = form\.currentPassword/, '前端没传 currentPassword');
  // 后端读的就是这两个名字
  const block = routeBlock("app.put('/api/auth/me'");
  assert.match(block, /body\.newPassword/, '后端没读 newPassword');
  assert.match(block, /body\.currentPassword/, '后端没读 currentPassword');
});

test('前端：要改密码时才要求填当前密码', () => {
  assert.match(PROFILE, /if \(form\.password && !value\)/, '校验逻辑没有和「是否要改密码」绑定');
  assert.match(PROFILE, /修改密码需要输入当前密码/, '没有给出当前密码必填提示');
});
