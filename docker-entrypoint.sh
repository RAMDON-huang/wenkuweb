#!/bin/sh
set -e

DATA_PATH="${DATA_DIR:-/app/data}"
SEED_FLAG="${SEED_DATA:-0}"

# 首次启动时按 SEED_DATA 决定是否将镜像内置的 12 本轻量示例书种入数据卷（已有 library.json 时不覆盖）。
if [ ! -f "${DATA_PATH}/library.json" ]; then
  if [ "${SEED_FLAG}" = "1" ]; then
    mkdir -p "${DATA_PATH}"
    if [ ! -f "/app/samples/index.json" ] || [ ! -f "/app/tools/seed.mjs" ]; then
      echo "[wenkuweb] ERROR: SEED_DATA=1 初始化失败（/app/samples/index.json 或 /app/tools/seed.mjs 缺失）。" >&2
      exit 1
    fi
    if ! DATA_DIR="${DATA_PATH}" node /app/tools/seed.mjs; then
      echo "[wenkuweb] ERROR: SEED_DATA=1 执行 node /app/tools/seed.mjs 写入 ${DATA_PATH} 失败。" >&2
      exit 1
    fi
    if [ ! -f "${DATA_PATH}/library.json" ]; then
      echo "[wenkuweb] ERROR: SEED_DATA=1 初始化完成后未找到 ${DATA_PATH}/library.json。" >&2
      exit 1
    fi
    echo "[wenkuweb] SEED_DATA=1：首次启动已写入 12 本内置示例书（发现页可见，书架默认空）。"
  else
    echo "[wenkuweb] 空库启动：当前未写入示例书，如需预置 12 本内置示例书，请设 SEED_DATA=1 后首次启动。"
  fi
fi

exec "$@"
