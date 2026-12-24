#!/usr/bin/env bash
set -euo pipefail

TITLE=""
MODEL="pro"
TAGS="handoff"
PROMPT=""
PROJECT_ID="${ANTIGRAVITY_PROJECT_ID:-}"
ENVIRONMENT_ID=""

usage() {
  cat <<'EOF'
Usage: create-handoff-conversation.sh [options]

Options:
  --title <text>          Conversation title (recommended, e.g. "[接力] Phase 2")
  --model <model>         Model tier ("pro", "flash", "flash_lite") or model ID (default: "pro")
  --tags <csv>            Comma-separated tags (default: "handoff")
  --prompt <text>         Optional initial prompt. Omit to create an empty, idle conversation.
  --project-id <id>       Override projectId (defaults to $ANTIGRAVITY_PROJECT_ID)
  --environment-id <id>   Optional environmentId (requires projectId)
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --title)
      TITLE="${2:?Missing value for --title}"
      shift 2
      ;;
    --model)
      MODEL="${2:?Missing value for --model}"
      shift 2
      ;;
    --tags)
      TAGS="${2:?Missing value for --tags}"
      shift 2
      ;;
    --prompt)
      PROMPT="${2:?Missing value for --prompt}"
      shift 2
      ;;
    --project-id)
      PROJECT_ID="${2:?Missing value for --project-id}"
      shift 2
      ;;
    --environment-id)
      ENVIRONMENT_ID="${2:?Missing value for --environment-id}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${ANTIGRAVITY_LS_ADDRESS:-}" || -z "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  echo "Error: ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN must be set in the environment." >&2
  exit 1
fi

PAYLOAD="$(
  TITLE="$TITLE" \
  MODEL="$MODEL" \
  TAGS="$TAGS" \
  PROMPT="$PROMPT" \
  PROJECT_ID="$PROJECT_ID" \
  ENVIRONMENT_ID="$ENVIRONMENT_ID" \
  python3 - <<'PY'
import json, os

body = {}
if os.environ.get("PROJECT_ID"):
    body["projectId"] = os.environ["PROJECT_ID"]
    if os.environ.get("ENVIRONMENT_ID"):
        body["environmentId"] = os.environ["ENVIRONMENT_ID"]
if os.environ.get("TITLE"):
    body["title"] = os.environ["TITLE"]
if os.environ.get("MODEL"):
    body["model"] = os.environ["MODEL"]

tags = [t.strip() for t in os.environ.get("TAGS", "").split(",") if t.strip()]
if tags:
    body["tags"] = tags

prompt = os.environ.get("PROMPT", "")
if prompt:
    body["prompt"] = [{"text": prompt}]

print(json.dumps(body, ensure_ascii=False))
PY
)"

HTTP_RESPONSE_FILE="$(mktemp)"
trap 'rm -f "$HTTP_RESPONSE_FILE"' EXIT

HTTP_CODE="$(
  curl -sS -o "$HTTP_RESPONSE_FILE" -w "%{http_code}" -X POST \
    "http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/CreateConversation" \
    -H "Content-Type: application/json" \
    -H "Connect-Protocol-Version: 1" \
    -H "x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d "$PAYLOAD"
)"

if [[ "$HTTP_CODE" -lt 200 || "$HTTP_CODE" -ge 300 ]]; then
  echo "CreateConversation failed with HTTP ${HTTP_CODE}:" >&2
  cat "$HTTP_RESPONSE_FILE" >&2
  exit 1
fi

RESPONSE_JSON="$(cat "$HTTP_RESPONSE_FILE")" \
MODEL="$MODEL" \
HAS_PROMPT="$([[ -n "$PROMPT" ]] && echo "yes" || echo "no")" \
python3 - <<'PY'
import json, os, sys

raw = os.environ.get("RESPONSE_JSON", "")
try:
    data = json.loads(raw)
except Exception as exc:
    print(f"Failed to parse JSON response: {exc}\nRaw: {raw}", file=sys.stderr)
    sys.exit(1)

conv = data.get("conversation", {})
conv_id = conv.get("id", "")
ann = conv.get("annotations", {})
meta = conv.get("metadata", {})
state = conv.get("state", {})

print("CREATED_CONVERSATION")
print(f"  id:         {conv_id}")
print(f"  title:      {ann.get('title') or state.get('summary') or '(untitled)'}")
print(f"  projectId:  {meta.get('projectId') or '(none)'}")
print(f"  model:      {os.environ.get('MODEL')}")
print(f"  runState:   {state.get('runState') or '(unknown)'}")
print(f"  autoStart:  {os.environ.get('HAS_PROMPT')}")
PY
