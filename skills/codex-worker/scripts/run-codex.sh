#!/usr/bin/env bash
set -euo pipefail

SPEC_FILE=""
SUMMARY_FILE=""
WORK_DIR="$(pwd)"
SANDBOX="workspace-write"
MODEL=""
REASONING_EFFORT=""
RESUME_LAST=0
SKIP_GIT_CHECK=0
IMAGES=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --spec-file)        SPEC_FILE="$2"; shift 2 ;;
    --summary-file)     SUMMARY_FILE="$2"; shift 2 ;;
    --work-dir)         WORK_DIR="$2"; shift 2 ;;
    --sandbox)          SANDBOX="$2"; shift 2 ;;
    --model)            MODEL="$2"; shift 2 ;;
    --reasoning-effort) REASONING_EFFORT="$2"; shift 2 ;;
    --resume-last)      RESUME_LAST=1; shift ;;
    --skip-git-check)   SKIP_GIT_CHECK=1; shift ;;
    --image)            IMAGES+=("$2"); shift 2 ;;
    *)
      echo "[CODEX-WORKER] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$SPEC_FILE" || -z "$SUMMARY_FILE" ]]; then
  echo "[CODEX-WORKER] --spec-file and --summary-file are required." >&2
  exit 2
fi

if command -v codex >/dev/null 2>&1; then
  CODEX_BIN="$(command -v codex)"
elif [[ -x "$HOME/.codex/packages/standalone/current/bin/codex" ]]; then
  CODEX_BIN="$HOME/.codex/packages/standalone/current/bin/codex"
else
  echo "[CODEX-WORKER] Could not locate codex executable in PATH." >&2
  exit 127
fi

if [[ ! -d "$WORK_DIR" ]]; then
  echo "[CODEX-WORKER] Work directory does not exist: $WORK_DIR" >&2
  exit 2
fi
if [[ ! -s "$SPEC_FILE" ]]; then
  echo "[CODEX-WORKER] Spec file missing or empty: $SPEC_FILE" >&2
  exit 2
fi

# Resolve launcher-relative paths before Codex changes to the work directory.
[[ "$WORK_DIR" == /* ]] || WORK_DIR="$PWD/$WORK_DIR"
[[ "$SPEC_FILE" == /* ]] || SPEC_FILE="$PWD/$SPEC_FILE"
[[ "$SUMMARY_FILE" == /* ]] || SUMMARY_FILE="$PWD/$SUMMARY_FILE"
SUMMARY_DIR="${SUMMARY_FILE%/*}"
SUMMARY_DIR="${SUMMARY_DIR:-/}"
SUMMARY_STEM="${SUMMARY_FILE##*/}"
SUMMARY_STEM="${SUMMARY_STEM%.*}"
TASK_ID="${SUMMARY_STEM%-summary}"
if [[ -z "$TASK_ID" ]]; then
  SPEC_STEM="${SPEC_FILE##*/}"
  SPEC_STEM="${SPEC_STEM%.*}"
  TASK_ID="${SPEC_STEM%-spec}"
fi
LOG_FILE="${SUMMARY_DIR%/}/$TASK_ID-run.log"
META_FILE="${SUMMARY_DIR%/}/$TASK_ID.meta.json"
CODEX_HOME_DIR="${CODEX_HOME:-$HOME/.codex}"
GLOBAL_RUNS_DIR="$CODEX_HOME_DIR/codex-monitor/runs"

mkdir -p -- "$SUMMARY_DIR" "$GLOBAL_RUNS_DIR"
rm -f -- "$SUMMARY_FILE" "$LOG_FILE"

if [[ -d "$WORK_DIR/.git" && -f "$WORK_DIR/.git/info/exclude" ]]; then
  if ! grep -qxF ".codex-tasks/" "$WORK_DIR/.git/info/exclude"; then
    printf "\n# Antigravity codex-worker task artifacts\n.codex-tasks/\n" >> "$WORK_DIR/.git/info/exclude"
  fi
fi

ARGS=("exec" "--cd" "$WORK_DIR" "--sandbox" "$SANDBOX" "--color" "never")
if [[ "$RESUME_LAST" -eq 1 ]]; then
  ARGS+=("resume" "--last")
fi
if [[ "$SKIP_GIT_CHECK" -eq 1 ]]; then
  ARGS+=("--skip-git-repo-check")
fi
if [[ -n "$MODEL" ]]; then
  ARGS+=("--model" "$MODEL")
fi
if [[ -n "$REASONING_EFFORT" ]]; then
  ARGS+=("-c" "model_reasoning_effort=\"$REASONING_EFFORT\"")
fi
# Bash 3.2 treats an empty array as unset under nounset.
for img in ${IMAGES[@]+"${IMAGES[@]}"}; do
  ARGS+=("--image" "$img")
done
ARGS+=("--output-last-message" "$SUMMARY_FILE" "-")

run_clock() {
  local stamp
  if stamp="$(date -u '+%Y-%m-%dT%H:%M:%S.%3NZ %s%3N' 2>/dev/null)" &&
    [[ "$stamp" =~ \.[0-9]{3}Z\ [0-9]+$ ]]; then
    printf '%s\n' "$stamp"
  elif command -v python3 >/dev/null 2>&1 && python3 -c '
from datetime import datetime, timezone
now = datetime.now(timezone.utc)
stamp = now.isoformat(timespec="milliseconds").replace("+00:00", "Z")
print(stamp, int(now.timestamp() * 1000))
' 2>/dev/null; then
    return 0
  elif command -v perl >/dev/null 2>&1 && perl -MTime::HiRes=time -MPOSIX=strftime -e '
my $now = time();
printf "%s.%03dZ %d\n", strftime("%Y-%m-%dT%H:%M:%S", gmtime($now)),
    int($now * 1000) % 1000, int($now * 1000);
' 2>/dev/null; then
    return 0
  else
    # BSD date has no subsecond format. Keep the schema even on minimal hosts.
    date -u '+%Y-%m-%dT%H:%M:%S.000Z %s000'
  fi
}

json_string() {
  local LC_ALL=C value="$1" control escaped
  local control_range=$'[\x01-\x1f]'
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  while [[ "$value" =~ $control_range ]]; do
    control="${BASH_REMATCH[0]}"
    printf -v escaped '\\u%04x' "'$control"
    value="${value//"$control"/"$escaped"}"
  done
  printf '"%s"' "$value"
}

json_object() {
  # Each field is a name, its encoding (string or JSON literal), and its value.
  if command -v python3 >/dev/null 2>&1 && python3 - "$@" 2>/dev/null <<'PY'
import json
import sys

fields = iter(sys.argv[1:])
data = {
    key: value if encoding == "string" else json.loads(value)
    for key, encoding, value in zip(fields, fields, fields)
}
print(json.dumps(data, indent=2))
PY
  then
    return 0
  fi

  local field encoding value
  printf '{\n'
  while (( $# > 0 )); do
    field="$1"
    encoding="$2"
    value="$3"
    shift 3
    if [[ "$encoding" == string ]]; then
      value="$(json_string "$value")"
    fi
    printf '  "%s": %s' "$field" "$value"
    if (( $# > 0 )); then
      printf ','
    fi
    printf '\n'
  done
  printf '}\n'
}

trim_whitespace() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

json_string_or_null() {
  if [[ -n "$1" ]]; then
    json_string "$1"
  else
    printf 'null'
  fi
}

lookup_antigravity_title() {
  local conversation_id="$1" address csrf_token response request_body python
  address="$(trim_whitespace "${ANTIGRAVITY_LS_ADDRESS:-}")"
  csrf_token="$(trim_whitespace "${ANTIGRAVITY_CSRF_TOKEN:-}")"
  [[ -n "$conversation_id" && -n "$address" && -n "$csrf_token" ]] || return 0

  request_body="{\"conversationId\":$(json_string "$conversation_id")}"
  if ! response="$(printf '%s' "$request_body" | curl -q -fsS --max-time 1 --noproxy '*' --request POST \
    --header 'Content-Type: application/json' \
    --header 'Connect-Protocol-Version: 1' \
    --header "x-antigravity-csrf-token: $csrf_token" \
    --data-binary @- \
    -- "http://$address/product.v1.ConversationService/GetConversation" 2>/dev/null)"; then
    return 0
  fi

  # Keep Python optional, as in the run metadata writer.
  for python in python3 python; do
    if command -v "$python" >/dev/null 2>&1 && printf '%s' "$response" | "$python" -c '
import json
import sys

def read_path(value, path):
    for key in path.split("."):
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    return value

response = json.loads(sys.stdin.buffer.read().decode("utf-8"))
for path in (
    "conversation.annotations.title",
    "annotations.title",
    "conversation.title",
    "title",
    "conversation.state.summary",
    "state.summary",
):
    value = read_path(response, path)
    if isinstance(value, str):
        title = " ".join(value.replace("\0", "").split())
        if title:
            sys.stdout.buffer.write(title[:160].rstrip().encode("utf-8"))
            break
' 2>/dev/null; then
      return 0
    fi
  done
  return 0
}

write_run_metadata() {
  local status="$1" exit_code="$2" finished_at="$3" duration_ms="$4"
  local finished_encoding=string resume_last=false payload destination temp_file failed=0
  [[ "$finished_at" != null ]] || finished_encoding=json
  [[ "$RESUME_LAST" -eq 0 ]] || resume_last=true

  payload="$(json_object \
    runId string "$RUN_ID" \
    taskId string "$TASK_ID" \
    sessionId json "$SESSION_ID_JSON" \
    workDir string "$WORK_DIR" \
    specFile string "$SPEC_FILE" \
    summaryFile string "$SUMMARY_FILE" \
    logFile string "$LOG_FILE" \
    metaFile string "$META_FILE" \
    antigravityConversationId json "$CONVERSATION_ID_JSON" \
    antigravityProjectId json "$PROJECT_ID_JSON" \
    antigravityConversationTitle json "$CONVERSATION_TITLE_JSON" \
    sandbox string "$SANDBOX" \
    model string "$MODEL" \
    reasoningEffort string "$REASONING_EFFORT" \
    resumeLast json "$resume_last" \
    pid json "$$" \
    status string "$status" \
    exitCode json "$exit_code" \
    startedAt string "$STARTED_AT" \
    finishedAt "$finished_encoding" "$finished_at" \
    durationMs json "$duration_ms")" || return 1

  for destination in "$META_FILE" "$GLOBAL_META_FILE"; do
    # Publish complete JSON in one rename so monitor reads never see a partial write.
    if [[ -d "$destination" ]] ||
      ! temp_file="$(mktemp -- "${destination%/*}/.codex-run.XXXXXXXX")"; then
      failed=1
      continue
    fi
    if ! printf '%s\n' "$payload" > "$temp_file" || ! mv -f -- "$temp_file" "$destination"; then
      rm -f -- "$temp_file"
      failed=1
    fi
  done
  return "$failed"
}

prune_global_runs() (
  export LC_ALL=C
  shopt -s nullglob
  local files=("$GLOBAL_RUNS_DIR"/*.json) file payload excess
  local finished_pattern='(^|[,{[:space:]])"status"[[:space:]]*:[[:space:]]*"(completed|failed)"[[:space:]]*[,}]'
  local running_pattern='(^|[,{[:space:]])"status"[[:space:]]*:[[:space:]]*"running"[[:space:]]*[,}]'
  [[ "${files[0]+set}" ]] || return 0
  excess=$(( ${#files[@]} - 100 ))
  for file in "${files[@]}"; do
    (( excess > 0 )) || break
    # Glob order is oldest run first because filenames begin with the UTC start timestamp.
    if [[ ! -f "$file" ]]; then
      excess=$(( excess - 1 ))
    elif payload="$(< "$file")" 2>/dev/null &&
      [[ "$payload" =~ $finished_pattern && ! "$payload" =~ $running_pattern ]]; then
      rm -f -- "$file" || return 1
      excess=$(( excess - 1 ))
    fi
  done
)

finish_run() {
  local exit_code="$1" status=failed clock finished_at finished_ms duration_ms detected_sid
  trap - EXIT
  if [[ "$exit_code" -eq 0 ]]; then
    status=completed
  fi
  if [[ -z "$SESSION_ID" && -f "$LOG_FILE" ]]; then
    detected_sid="$(sed -n -E '1,200s/^[Ss][Ee][Ss][Ss][Ii][Oo][Nn] [Ii][Dd]:[[:space:]]*([0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}).*/\1/p' "$LOG_FILE" | head -n 1 || true)"
    if [[ -n "$detected_sid" ]]; then
      SESSION_ID="$detected_sid"
      SESSION_ID_JSON="$(json_string "$SESSION_ID")"
    fi
  fi
  if clock="$(run_clock)"; then
    IFS=' ' read -r finished_at finished_ms <<< "$clock"
    duration_ms=$(( finished_ms - STARTED_MS ))
    if (( duration_ms < 0 )); then
      duration_ms=0
    fi
  else
    finished_at="$STARTED_AT"
    duration_ms=0
  fi
  if ! write_run_metadata "$status" "$exit_code" "$finished_at" "$duration_ms"; then
    printf '%s\n' '[CODEX-WORKER] Warning: Could not finalize run metadata.' >&2
  fi
  if ! prune_global_runs; then
    printf '%s\n' '[CODEX-WORKER] Warning: Could not prune the global run index.' >&2
  fi
  exit "$exit_code"
}

CONVERSATION_ID="$(trim_whitespace "${ANTIGRAVITY_CONVERSATION_ID:-}")"
PROJECT_ID="$(trim_whitespace "${ANTIGRAVITY_PROJECT_ID:-}")"
CONVERSATION_TITLE="$(lookup_antigravity_title "$CONVERSATION_ID")"
CONVERSATION_ID_JSON="$(json_string_or_null "$CONVERSATION_ID")"
PROJECT_ID_JSON="$(json_string_or_null "$PROJECT_ID")"
CONVERSATION_TITLE_JSON="$(json_string_or_null "$CONVERSATION_TITLE")"
SESSION_ID=""
SESSION_ID_JSON="null"

CLOCK="$(run_clock)"
IFS=' ' read -r STARTED_AT STARTED_MS <<< "$CLOCK"
SAFE_TASK_ID="${TASK_ID//[^abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-]/_}"
RUN_ID="${STARTED_AT//[-:.]/}-$$-$SAFE_TASK_ID"
GLOBAL_META_FILE="$GLOBAL_RUNS_DIR/$RUN_ID.json"
EXIT_CODE=""

trap 'finish_run "${EXIT_CODE:-$?}"' EXIT
write_run_metadata running null null null

SEPARATOR="------------------------------------------------------------"
printf '%s\n' \
  "[CODEX-WORKER] Binary  : $CODEX_BIN" \
  "[CODEX-WORKER] WorkDir : $WORK_DIR" \
  "[CODEX-WORKER] Sandbox : $SANDBOX | ResumeLast: $RESUME_LAST | Model: ${MODEL:-(default)} | Effort: ${REASONING_EFFORT:-(default)}" \
  "[CODEX-WORKER] Spec    : $SPEC_FILE" \
  "[CODEX-WORKER] Summary : $SUMMARY_FILE" \
  "[CODEX-WORKER] RunId   : $RUN_ID" \
  "[CODEX-WORKER] Log     : $LOG_FILE" \
  "$SEPARATOR" | tee -a "$LOG_FILE"

set +e
(
  cd -- "$WORK_DIR" || exit
  "$CODEX_BIN" "${ARGS[@]}" < "$SPEC_FILE"
) 2>&1 | {
  live_sid=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    printf '%s\n' "$line"
    printf '%s\n' "$line" >> "$LOG_FILE"
    if [[ -z "$live_sid" && "$line" =~ ^[Ss][Ee][Ss][Ss][Ii][Oo][Nn][[:space:]][Ii][Dd]:[[:space:]]*([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})([[:space:]]|$) ]]; then
      live_sid="${BASH_REMATCH[1]}"
      SESSION_ID="$live_sid"
      SESSION_ID_JSON="$(json_string "$live_sid")"
      write_run_metadata running null null null || true
    fi
  done
}
EXIT_CODE="${PIPESTATUS[0]}"
set -e

printf '%s\n' "$SEPARATOR" | tee -a "$LOG_FILE"
if [[ "$EXIT_CODE" -ne 0 ]]; then
  printf '%s\n' "[CODEX-WORKER] Codex exited with non-zero code: $EXIT_CODE" | tee -a "$LOG_FILE" >&2
elif [[ ! -f "$SUMMARY_FILE" ]]; then
  printf '%s\n' "[CODEX-WORKER] Warning: Codex exited 0, but summary file was not created at: $SUMMARY_FILE" | tee -a "$LOG_FILE" >&2
else
  printf '%s\n' "[CODEX-WORKER] Completed successfully. Final summary saved to: $SUMMARY_FILE" | tee -a "$LOG_FILE"
fi
exit "$EXIT_CODE"
