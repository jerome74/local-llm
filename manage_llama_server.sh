#!/bin/bash
# Gestisce llama-server. Config di default: config.yaml accanto a questo script.
BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_FILE="${LLAMA_CONFIG:-$BASE_DIR/config.yaml}"
CONFLICT_MODE=0

case "${1:-}" in
    --config|-c)
        CONFIG_FILE="$2"; shift 2 ;;
esac
case "${1:-}" in
    --no-force|-n)
        CONFLICT_MODE=1; shift ;;
esac

DEFAULT_CONFIG="$BASE_DIR/config.yaml"
[ -f "$CONFIG_FILE" ] || CONFIG_FILE="$DEFAULT_CONFIG"

# ---- YAML parser (minimal: imposta variabili CONFIG_*) ----
declare -A CFG
while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(echo "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [ -z "$line" ] && continue
    case "$line" in *:*) ;; *) continue ;; esac
    key="$(echo "$line" | cut -d: -f1 | tr -d '[:space:]')"
    val="$(echo "$line" | cut -d: -f2- | sed -e 's/^[[:space:]]*//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
    CFG["$key"]="$val"
done < "$CONFIG_FILE"

SERVER_BIN="${CFG[bin]:-$HOME/llama.cpp-vulkan/build-vulkan/bin/llama-server}"
MODEL_PATH="${CFG[model]:-$HOME/models/FrogNano-4B-2609-Q4_K_M.gguf}"
ALIAS="${CFG[alias]:-$(basename "$MODEL_PATH" .gguf)}"
HOST="${CFG[host]:-127.0.0.1}"
PORT="${CFG[port]:-8081}"
THREADS="${CFG[threads]:-6}"
THREADS_BATCH="${CFG[threads_batch]:-$THREADS}"
NGL="${CFG[ngl]:-99}"
CTX="${CFG[ctx]:-32768}"
BATCH="${CFG[batch]:-2048}"
UBATCH="${CFG[ubatch]:-256}"
FA="${CFG[flash_attn]:-on}"
CTK="${CFG[ctk]:-q8_0}"
CTV="${CFG[ctv]:-q8_0}"
PARALLEL="${CFG[parallel]:-1}"
EXTRA="${CFG[extra]:-}"
METRICS="${CFG[metrics]:-true}"

LOG_FILE="$BASE_DIR/llama-server.log"
PID_FILE="$BASE_DIR/server.pid"

ARGS="-m $MODEL_PATH --alias $ALIAS --host $HOST --port $PORT -t $THREADS -tb $THREADS_BATCH -ngl $NGL -c $CTX -b $BATCH -ub $UBATCH -fa $FA -ctk $CTK -ctv $CTV --parallel $PARALLEL"
[ "$METRICS" = "true" ] && ARGS="$ARGS --metrics"
[ -n "$EXTRA" ] && ARGS="$ARGS $EXTRA"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

running_pid() {
    pgrep -f "llama-server.*llama-server.*--port $PORT|llama-server.*$MODEL_PATH" 2>/dev/null | head -1
}

check_status() {
    if [ -n "$(running_pid)" ]; then
        echo -e "${GREEN}✓ Server is RUNNING${NC}"
        echo "PID: $(running_pid)"
        return 0
    else
        echo -e "${RED}✗ Server is NOT running${NC}"
        return 1
    fi
}

start_server() {
    if [ "$CONFLICT_MODE" = "0" ] && [ -n "$(running_pid)" ]; then
        echo -e "${YELLOW}Server already running!${NC}"
        return 1
    fi
    if [ "$CONFLICT_MODE" = "0" ]; then
        echo -e "${GREEN}Starting llama-server...${NC}"
    fi
    mkdir -p "$(dirname "$LOG_FILE")"
    nohup "$SERVER_BIN" $ARGS >> "$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
    sleep 2
    if check_status; then
        echo -e "${GREEN}✓ Server started successfully (PID: $(cat $PID_FILE))${NC}"
        return 0
    else
        echo -e "${RED}✗ Failed to start server${NC}"
        return 1
    fi
}

stop_server() {
    PID="$(cat "$PID_FILE" 2>/dev/null)"
    [ -z "$PID" ] && PID="$(running_pid)"
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
        kill -TERM "$PID" 2>/dev/null; sleep 2
        kill -0 "$PID" 2>/dev/null && { kill -9 "$PID" 2>/dev/null; sleep 1; }
        rm -f "$PID_FILE"
        echo -e "${GREEN}✓ Server stopped${NC}"
        return 0
    else
        echo -e "${RED}✗ No running server found${NC}"; return 1
    fi
}

force_stop() {
    PID="$(cat "$PID_FILE" 2>/dev/null)"
    [ -z "$PID" ] && PID="$(running_pid)"
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
        kill -9 "$PID" 2>/dev/null; sleep 1; rm -f "$PID_FILE"
        echo -e "${GREEN}✓ Server force stopped${NC}"; return 0
    else
        echo -e "${RED}✗ No running server found${NC}"; return 1
    fi
}

show_logs() {
    echo -e "${GREEN}=== Last 50 lines of log ===${NC}"
    [ -f "$LOG_FILE" ] && tail -50 "$LOG_FILE" || echo "No log file found"
    echo "=========================="
}

restart_server() {
    stop_server
    start_server
}

case "${1:-}" in
    start)        start_server ;;
    stop)         stop_server ;;
    force-stop)   force_stop ;;
    status)       check_status ;;
    logs)         show_logs ;;
    restart)      restart_server ;;
    print-cmd)    echo "$SERVER_BIN $ARGS" ;;
    *) echo "Usage: $0 [--config FILE] {start|stop|force-stop|status|logs|restart|print-cmd}"; exit 1 ;;
esac
