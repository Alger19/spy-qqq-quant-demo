#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "🚀 启动 SPY / QQQ 量化实时行情监控台..."

cleanup() {
  echo ""
  echo "🛑 正在停止前后端服务..."
  [[ -n "${BACK_PID:-}" ]] && kill "$BACK_PID" 2>/dev/null || true
  [[ -n "${FRONT_PID:-}" ]] && kill "$FRONT_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Start FastAPI backend
(
  cd "$ROOT_DIR/backend"
  exec .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
) &
BACK_PID=$!

# Start Vite frontend
(
  cd "$ROOT_DIR/frontend"
  exec npm run dev
) &
FRONT_PID=$!

echo "✅ 后端 API: http://127.0.0.1:8000 (Swagger: http://127.0.0.1:8000/docs)"
echo "✅ 前端页面: http://127.0.0.1:5173"
echo "按 Ctrl+C 停止所有服务"

wait
