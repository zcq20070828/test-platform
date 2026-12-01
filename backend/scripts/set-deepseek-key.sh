#!/usr/bin/env bash
# ============================================================================
# set-deepseek-key.sh — 安全写入 AI API Key / 端点 / 模型到 backend/.env
#
# 用法：
#   ./backend/scripts/set-deepseek-key.sh            # 交互式写入 Key（及可选端点/模型）
#   ./backend/scripts/set-deepseek-key.sh --check    # 只校验当前 Key 是否可用
#
# 设计要点：
#   1. 交互式读取（不回显），避免 Key 出现在 shell history / 聊天记录 / ps 输出里；
#   2. 原子写入（临时文件 + mv），失败不会留下半截 .env；
#   3. 写前调一次 ${DEEPSEEK_BASE_URL}/models 做真实连通校验；
#   4. 文件权限强制 600；
#   5. 不打印 Key 本身，只打印首3+末4位。
#
# 支持第三方 OpenAI 兼容中转：先设 DEEPSEEK_BASE_URL（到域名层，如
# https://xxx.com/v1），脚本会用它校验并一起落盘。
# 环境变量 ENV_FILE 可覆盖目标文件（供测试用）。
# ============================================================================
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/backend/.env}"

c_ok()   { printf '\033[0;32m✅ %s\033[0m\n' "$1"; }
c_warn() { printf '\033[0;33m⚠️  %s\033[0m\n' "$1"; }
c_err()  { printf '\033[0;31m❌ %s\033[0m\n' "$1"; }
c_dim()  { printf '\033[0;90m   %s\033[0m\n' "$1"; }

read_env_value() {
  # $1 = 变量名
  [ -f "$ENV_FILE" ] || { echo ""; return; }
  grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"' \r' || true
}

read_key_from_env_file() { read_env_value DEEPSEEK_API_KEY; }

mask_key() {
  local k="$1"
  if [ ${#k} -le 7 ]; then echo "***"; else echo "${k:0:3}***${k: -4}"; fi
}

# 端点：环境变量 > .env > 官方默认；统一去掉末尾斜杠
BASE_URL="${DEEPSEEK_BASE_URL:-$(read_env_value DEEPSEEK_BASE_URL)}"
BASE_URL="${BASE_URL:-https://api.deepseek.com}"
BASE_URL="${BASE_URL%/}"
MODELS_URL="$BASE_URL/models"

verify_key() {
  # $1 = key；只输出 HTTP 状态码，不输出 Key。
  local key="$1" code
  code="$(curl -s -o /dev/null -w '%{http_code}' --noproxy '*' --max-time 20 \
    "$MODELS_URL" -H "Authorization: Bearer $key" 2>/dev/null || echo "000")"
  echo "$code"
}

explain_code() {
  case "$1" in
    200) c_ok "Key 有效（HTTP 200）" ;;
    401|403) c_err "Key 无效或无权限（HTTP $1）" ; return 1 ;;
    404) c_err "端点不带 /models（HTTP 404）——检查 DEEPSEEK_BASE_URL 是否填到了域名层" ; return 1 ;;
    402) c_warn "Key 可识别但余额不足（HTTP 402）" ; return 1 ;;
    000) c_err "无法连接 ${MODELS_URL}（网络/代理问题）" ; return 1 ;;
    *)   c_warn "HTTP $1" ; return 1 ;;
  esac
}

# ---------- --check 模式 ----------
if [ "${1:-}" = "--check" ]; then
  CUR="$(read_key_from_env_file)"
  if [ -z "$CUR" ]; then c_err "$ENV_FILE 里没有 DEEPSEEK_API_KEY"; exit 1; fi
  echo "端点: $BASE_URL"
  echo "当前 Key: $(mask_key "$CUR")"
  explain_code "$(verify_key "$CUR")"
  exit $?
fi

# ---------- 写入模式 ----------
[ -f "$ENV_FILE" ] || { c_err "找不到 $ENV_FILE"; exit 1; }

OLD="$(read_key_from_env_file)"
OLD_BASE="$(read_env_value DEEPSEEK_BASE_URL)"
if [ -n "$OLD" ]; then
  echo "当前 Key: $(mask_key "$OLD")"
  if [ "$(verify_key "$OLD")" = "200" ]; then
    c_warn "旧 Key 仍有效（HTTP 200）——写入新 Key 后请务必去控制台吊销它"
  fi
else
  c_warn "当前 .env 未配置 DEEPSEEK_API_KEY"
fi
echo "当前端点: ${OLD_BASE:-https://api.deepseek.com（默认）}"
echo "校验端点: $MODELS_URL"
echo

printf '请粘贴新的 API Key（输入不回显，粘贴后按回车）: '
read -rs NEW_KEY
echo
NEW_KEY="$(printf '%s' "$NEW_KEY" | tr -d ' \t\r\n"'"'")"

if [ -z "$NEW_KEY" ]; then c_err "未输入内容"; exit 1; fi
if [ ${#NEW_KEY} -lt 12 ]; then
  c_err "长度过短（${#NEW_KEY}），看起来不像完整 Key"; exit 1
fi
if [ "$NEW_KEY" = "$OLD" ] && [ "$BASE_URL" = "${OLD_BASE%/}" ]; then
  c_warn "Key 与端点均未变化，未做改动"; exit 0
fi

echo "正在校验新 Key（${MODELS_URL}）..."
CODE="$(verify_key "$NEW_KEY")"
case "$CODE" in
  200) c_ok "新 Key 校验通过（HTTP 200）" ;;
  402) c_warn "新 Key 可识别但余额不足（HTTP 402），仍会写入，请充值后使用" ;;
  404) c_err "端点不带 /models（HTTP 404），未写入。请把 DEEPSEEK_BASE_URL 设成域名层（如 https://xxx.com/v1）后重试"; exit 1 ;;
  000) c_err "无法连接 ${MODELS_URL}，未写入。请检查网络或代理"; exit 1 ;;
  *)   c_err "校验失败（HTTP ${CODE}），未写入"; exit 1 ;;
esac

# ---------- 原子写入：Key + 端点（端点始终落盘，避免环境变量丢失后回落到官方） ----------
TMP="$(mktemp "${ENV_FILE}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
awk -v key="$NEW_KEY" -v base="$BASE_URL" '
  /^DEEPSEEK_API_KEY=/ && !doneKey  { print "DEEPSEEK_API_KEY=" key;  doneKey=1;  next }
  /^DEEPSEEK_BASE_URL=/ && !doneBase { print "DEEPSEEK_BASE_URL=" base; doneBase=1; next }
  { print }
  END {
    if (!doneKey)  print "\nDEEPSEEK_API_KEY=" key
    if (!doneBase) print "DEEPSEEK_BASE_URL=" base
  }
' "$ENV_FILE" > "$TMP"
chmod 600 "$TMP"
mv "$TMP" "$ENV_FILE"
trap - EXIT
chmod 600 "$ENV_FILE"

c_ok "已写入 ${ENV_FILE}（权限 600）"
echo "   新 Key: $(mask_key "$NEW_KEY")"
echo "   端点:   $BASE_URL"

# ---------- 后置校验：确认文件里确实是新值 ----------
if [ "$(read_key_from_env_file)" = "$NEW_KEY" ] && [ "$(read_env_value DEEPSEEK_BASE_URL)" = "$BASE_URL" ]; then
  c_ok "落盘校验通过"
else
  c_err "落盘校验失败：文件中的值与写入值不一致"
  exit 1
fi

echo
echo "下一步："
echo "  1) 重启后端让配置生效：  ./start-dev.sh restart"
echo "  2) 去控制台吊销旧 Key$( [ -n "$OLD" ] && echo "（$(mask_key "$OLD")）" )"
CUR_MODEL="$(read_env_value DEEPSEEK_MODEL)"
echo "  3) 重启后确认日志： [Deepseek] API Key: $(mask_key "$NEW_KEY") / Model: ${CUR_MODEL:-deepseek-v4-pro}"
echo
echo "提示：如果对方给的模型名不是 deepseek-v4-pro，重启前在 backend/.env 里补一行"
echo "      DEEPSEEK_MODEL=<对方模型名>（或启动时 DEEPSEEK_MODEL=xxx ./start-dev.sh restart）"
