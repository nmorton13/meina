#!/usr/bin/env bash
# meina.sh — remote helper for the Meina Workers API.
# Workspace-scoped, agent-authenticated, idempotent writes.
#
# Requires:
#   MEINA_BASE   e.g. https://meina.frankagent.dev
#   MEINA_WS     workspace id, e.g. wsp_...
#   MEINA_TOKEN  agent credential token, e.g. meina_agent_...
#
# Credentials may also be stored in the XDG config file ~/.config/meina/meinarc
# (a plain shell snippet that exports the three MEINA_* variables). This helper
# sources it automatically, so an agent that has run setup once can rely on the
# file without re-exporting the variables in every shell.
set -euo pipefail

# --- Auto-load XDG credentials (silent; only applies when the file exists) ---
# Per-agent config convention: when MEINA_PROFILE is set (e.g. "codex"), the
# helper reads ~/.config/meina/<MEINA_PROFILE>/meinarc so each agent keeps its
# own credential without clobbering another's. When unset, it reads the shared
# ~/.config/meina/meinarc.
#
# Installs made before the rename used FRANK_PROFILE, FRANK_CLOUD_* variables
# and ~/.config/frank/[<profile>/]frankrc. Those are still read when the new
# ones are absent, so existing agents keep working without changes.
MEINA_PROFILE="${MEINA_PROFILE:-${FRANK_PROFILE:-}}"
_CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME:-}/.config}"
_MEINA_DIR="${_CONFIG_HOME}/meina"
_MEINA_RC="${_MEINA_DIR}/${MEINA_PROFILE:+${MEINA_PROFILE}/}meinarc"
_LEGACY_RC="${_CONFIG_HOME}/frank/${MEINA_PROFILE:+${MEINA_PROFILE}/}frankrc"
if [[ -f "$_MEINA_RC" ]]; then
  # shellcheck disable=SC1090
  . "$_MEINA_RC"
elif [[ -f "$_LEGACY_RC" ]]; then
  # shellcheck disable=SC1090
  . "$_LEGACY_RC"
fi
MEINA_BASE="${MEINA_BASE:-${FRANK_CLOUD_BASE:-}}"
MEINA_WS="${MEINA_WS:-${FRANK_CLOUD_WS:-}}"
MEINA_TOKEN="${MEINA_TOKEN:-${FRANK_CLOUD_TOKEN:-}}"
MEINA_IDEM_KEY="${MEINA_IDEM_KEY:-${FRANK_IDEM_KEY:-}}"

usage() {
  cat >&2 <<'USAGE'
Usage:
  meina.sh bootstrap [displayName] [timeZone] [agentLabel] [email]
  meina.sh redeem <setup-url>   # redeem a dashboard 'Add agent' setup link into meinarc
  meina.sh <note|status|active|todo|blocker|done|decision|session> <text> [project] [tag ...]
  meina.sh close <entry-id>
  meina.sh backup [outfile.json]   # full untruncated portable dump (default stdout)
  meina.sh list [--type TYPE] [--project PROJECT] [--status STATUS] [--limit N]
  meina.sh open
  meina.sh status-view
  meina.sh projects [--all] [--limit N] [--offset N]
  meina.sh history <project>
  meina.sh summary [today|yesterday|YYYY-MM-DD]
  meina.sh project rename <project> <new-name>
  meina.sh project merge <from-project> <to-project>
  meina.sh project archive <project>
  meina.sh project inactive <project>
  meina.sh remote-check
  meina.sh self-test
  meina.sh skill-update   # fetch the latest hosted skill + helper

For bootstrap and redeem: only MEINA_BASE is required.
For all other commands: MEINA_BASE, MEINA_WS, and MEINA_TOKEN must be set.
USAGE
}

# Refuse to send credentials, setup links, or fetch helper code over plain HTTP,
# where anyone on the network path could read or replace them. Plain http is
# allowed only for loopback (e.g. `wrangler dev`), which never leaves the machine.
# Userinfo ("http://127.0.0.1:80@evil.example") is rejected because curl would
# connect to the host after the "@". Whitespace, control characters and
# backslashes never appear in a real base or setup link, so they are refused
# rather than left to curl's URL parser.
require_secure_url() {
  local url="$1" what="$2"
  local loopback='^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/[^@]*)?$'
  if [[ "$url" != *[[:space:][:cntrl:]\\]* ]]; then
    [[ "$url" =~ ^https://. ]] && return 0
    [[ "$url" =~ $loopback ]] && return 0
  fi
  echo "meina: ${what} must use https:// (plain http is only allowed for localhost)" >&2
  exit 1
}

TYPE="${1:-}"
if [[ -z "$TYPE" ]]; then usage; exit 2; fi
shift

# Bootstrap command — needs only MEINA_BASE.
if [[ "$TYPE" == "bootstrap" ]]; then
  BASE="${MEINA_BASE:-}"
  if [[ -z "$BASE" ]]; then
    echo "MEINA_BASE must be set" >&2
    exit 1
  fi
  require_secure_url "$BASE" "MEINA_BASE"
  BASE="${BASE%/}"
  DISP="${1:-}"
  TIMEZ="${2:-UTC}"
  LABL="${3:-default-agent}"
  EMAIL="${4:-}"
  # This key protects replay of the one-time credential response. Keep it
  # unguessable and reuse it only when retrying this same bootstrap operation.
  IDEM_KEY="${MEINA_BOOTSTRAP_IDEM_KEY:-bootstrap-$(node -e 'process.stdout.write(crypto.randomUUID())')}"
  PAYLOAD="$(node - "$LABL" "$DISP" "$TIMEZ" "$EMAIL" <<'NODE'
const [, , agentLabel, displayName, timeZone, email] = process.argv;
const payload = { agentLabel };
if (displayName) payload.displayName = displayName;
if (timeZone !== "UTC") payload.timeZone = timeZone;
if (email) payload.email = email;
process.stdout.write(JSON.stringify(payload));
NODE
)"
  printf 'Bootstrap retry key: %s\n' "$IDEM_KEY" >&2
  if ! curl -fsS -X POST "${BASE}/v1/workspaces" \
    -H 'Content-Type: application/json' \
    -H "Idempotency-Key: ${IDEM_KEY}" \
    -d "${PAYLOAD}"; then
    echo "Bootstrap failed. This deployment may not allow public sign-up (meina.frankagent.dev does not)." >&2
    echo "Ask the owner for a setup link (dashboard: Agents -> Add agent), then run: meina.sh redeem \"<setup-url>\"" >&2
    exit 1
  fi
  printf '\n'
  exit 0
fi

# Redeem a dashboard 'Add agent' setup link into the XDG config file. The link
# is single-use and short-lived; the response returns the write credential once.
if [[ "$TYPE" == "redeem" ]]; then
  BASE="${MEINA_BASE:-}"
  if [[ -z "$BASE" ]]; then
    echo "MEINA_BASE must be set" >&2
    exit 1
  fi
  require_secure_url "$BASE" "MEINA_BASE"
  BASE="${BASE%/}"
  URL="${1:-}"
  if [[ -z "$URL" ]]; then
    echo "Usage: meina.sh redeem <setup-url>" >&2
    exit 2
  fi
  # The URL is either the full https://host/a/token or just the /a/token path.
  # A bare path is resolved against MEINA_BASE; either way the request
  # returns the write credential, so it must stay on HTTPS.
  case "$URL" in
    /*) SETUP_URL="${BASE}${URL}" ;;
    *) SETUP_URL="$URL" ;;
  esac
  require_secure_url "$SETUP_URL" "The setup link"
  # The credential is saved against MEINA_BASE, so the link must come from
  # that same deployment; a link to any other host could hand back a credential (and
  # meinarc contents) that the base never issued.
  case "$SETUP_URL" in
    "$BASE"/a/?*) ;;
    *)
      echo "meina: the setup link must be on MEINA_BASE (${BASE}/a/...)" >&2
      exit 1
      ;;
  esac
  RESPONSE="$(curl -fsS "$SETUP_URL" -H 'Accept: application/json')"
  WS="$(printf '%s' "$RESPONSE" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(String(d.workspaceId||""));')"
  TOKEN="$(printf '%s' "$RESPONSE" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(String(d.token||""));')"
  LABEL="$(printf '%s' "$RESPONSE" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(String(d.label||""));')"
  if [[ -z "$WS" || -z "$TOKEN" ]]; then
    echo "Redeem failed: setup link did not return a credential (it may already be used or expired)" >&2
    exit 1
  fi
  # These values end up in a sourced shell file and a directory name, so accept
  # only the shapes Meina issues (tokens issued before the rename start frank_agent_).
  if [[ ! "$WS" =~ ^wsp_[A-Za-z0-9-]+$ || ! "$TOKEN" =~ ^(meina|frank)_agent_[A-Za-z0-9_-]+$ ]] ||
     [[ -n "$LABEL" && ! "$LABEL" =~ ^[a-z0-9_-]+$ ]]; then
    echo "Redeem failed: setup link returned an unexpected credential format" >&2
    exit 1
  fi
  # The credential's profile is derived from its label (e.g. label "codex" ->
  # ~/.config/meina/codex/meinarc), so the human never has to set MEINA_PROFILE.
  # An explicit MEINA_PROFILE still overrides (useful for unusual layouts).
  PROFILE="${MEINA_PROFILE:-${LABEL}}"
  if [[ -z "$PROFILE" ]]; then
    echo "Redeem failed: no agent label in response to derive the profile from" >&2
    exit 1
  fi
  RC_DIR="${XDG_CONFIG_HOME:-${HOME:-}/.config}/meina/${PROFILE}"
  mkdir -p "$RC_DIR"
  umask 077
  printf 'export MEINA_BASE=%q\nexport MEINA_WS=%q\nexport MEINA_TOKEN=%q\n' \
    "$BASE" "$WS" "$TOKEN" > "$RC_DIR/meinarc"
  printf 'Redeemed. Wrote %s/meinarc (mode 600).\n' "$RC_DIR" >&2
  # Remind the agent to persist its identity for future runs.
  printf 'Set MEINA_PROFILE=%s in this agent'\''s own per-agent config (not a shared global shell file like ~/.zshrc) so future runs load its own credential.\n' "$PROFILE" >&2
  printf '%s\n' "$RESPONSE"
  exit 0
fi

# All other commands need the full env.
if [[ -z "${MEINA_BASE:-}" || -z "${MEINA_WS:-}" || -z "${MEINA_TOKEN:-}" ]]; then
  echo "MEINA_BASE, MEINA_WS, and MEINA_TOKEN must all be set" >&2
  exit 1
fi

# Every later command sends the bearer token or (skill-update) installs code from BASE.
require_secure_url "$MEINA_BASE" "MEINA_BASE"

BASE="${MEINA_BASE%/}"
WS="${MEINA_WS}"
TOKEN="${MEINA_TOKEN}"

# A fresh idempotency key per invocation. For retry-safe writes, set MEINA_IDEM_KEY.
IDEM_KEY="${MEINA_IDEM_KEY:-$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid 2>/dev/null || echo "key-$(date +%s)-$$")}"

urlencode() {
  node -e 'process.stdout.write(encodeURIComponent(process.argv[1] || ""))' "$1"
}

json_entry_payload() {
  local type="$1" text="$2" project="$3"
  shift 3
  local tags_json
  tags_json="$(printf '%s\n' "$@" | node -e 'const fs=require("fs"); const tags=fs.readFileSync(0,"utf8").split(/\n/).filter(Boolean); process.stdout.write(JSON.stringify(tags));')"
  node - "$type" "$text" "$project" "$tags_json" <<'NODE'
const [, , type, text, project, tagsJson] = process.argv;
process.stdout.write(JSON.stringify({
  type, text,
  project: project || undefined,
  tags: JSON.parse(tagsJson || '[]'),
  source: 'meina-skill'
}));
NODE
}

json_object_payload() {
  node - "$@" <<'NODE'
const args = process.argv.slice(2);
const obj = {};
for (let i = 0; i < args.length; i += 2) {
  const key = args[i];
  const value = args[i + 1];
  if (value !== undefined && value !== '') obj[key] = value;
}
process.stdout.write(JSON.stringify(obj));
NODE
}

api_get() {
  curl -fsS -H "Authorization: Bearer ${TOKEN}" "${BASE}/v1/workspaces/${WS}$1"
}

api_post() {
  local path="$1" payload="$2"
  printf '%s' "$payload" | curl -fsS \
    -H "Authorization: Bearer ${TOKEN}" \
    -H 'Content-Type: application/json' \
    -H "Idempotency-Key: ${IDEM_KEY}" \
    -d @- \
    "${BASE}/v1/workspaces/${WS}${path}"
}

# --- Skill self-update (pull-based, non-blocking) ---
# The installed skill can go stale. On writes, check the hosted skill version
# at most once per day (cached locally) and print a non-blocking notice to
# stderr if a newer version is available. The agent/human can then run
# `skill-update` to refresh. This never blocks or fails a write.
SKILL_VERSION="3.0.0"
SKILL_CACHE="${XDG_CONFIG_HOME:-${HOME:-}/.config}/meina/.skill-version"
SKILL_UPDATE_INTERVAL_SECONDS=86400  # 24h

# Resolve this helper's own directory (works whether invoked by path or via $PATH).
# The helper's real file. The install guide links it from ~/.local/bin, so
# symlinks are followed (by hand: `readlink -f` is missing on older macOS);
# otherwise skill-update would write into the link's directory.
_helper_path() {
  local self="$0" target
  if [[ "$self" != */* && ! -f "$self" ]]; then
    self="$(command -v "$self" 2>/dev/null || printf '%s' "$self")"
  fi
  while [[ -L "$self" ]]; do
    target="$(readlink "$self")"
    case "$target" in
      /*) self="$target" ;;
      *) self="$(dirname "$self")/$target" ;;
    esac
  done
  printf '%s\n' "$self"
}

# Fetch the hosted skill version string (e.g. "2.1.0") or empty on failure.
_hosted_skill_version() {
  curl -fsS --max-time 10 "${BASE}/skills/meina/SKILL.md" 2>/dev/null \
    | sed -n 's/^version:[[:space:]]*//p' | head -1
}

# Print a non-blocking update notice to stderr if the hosted skill is newer.
maybe_check_skill_update() {
  case "$TYPE" in
    bootstrap|remote-check|self-test|skill-update) return 0 ;;
  esac
  local now last
  now="$(date +%s)"
  last="$(cat "$SKILL_CACHE" 2>/dev/null || echo 0)"
  if (( now - last < SKILL_UPDATE_INTERVAL_SECONDS )); then return 0; fi
  printf '%s' "$now" > "$SKILL_CACHE" 2>/dev/null || true
  local hosted
  hosted="$(_hosted_skill_version)"
  [[ -n "$hosted" ]] || return 0
  if [[ "$hosted" != "$SKILL_VERSION" ]]; then
    printf 'meina: a newer skill version (%s) is available (installed %s).\n' "$hosted" "$SKILL_VERSION" >&2
    printf 'meina: run `meina.sh skill-update` to refresh, or ask your agent to update.\n' >&2
  fi
}

# Fetch the latest hosted skill + helper and overwrite the local copies.
skill_update() {
  local script_dir helper_path skill_root
  helper_path="$(_helper_path)"
  script_dir="$(dirname "$helper_path")"
  # The skill root is the directory that contains SKILL.md. When the helper
  # sits flat next to SKILL.md (hosted-copy / manual install) that is
  # `script_dir`; when it is in a `scripts/` subdir (skill-manager install,
  # e.g. ~/.hermes/skills/...) the root is the parent directory. Detect by
  # checking where SKILL.md actually lives so updates never land in scripts/.
  if [[ -f "$script_dir/SKILL.md" ]]; then
    skill_root="$script_dir"
  elif [[ -f "${script_dir%/*}/SKILL.md" ]]; then
    skill_root="${script_dir%/*}"
  else
    skill_root="$script_dir"
  fi
  local tmp_skill tmp_helper
  tmp_skill="$(mktemp)"
  tmp_helper="$(mktemp)"
  # Clean up temp files on exit. Use a fixed trap that doesn't reference
  # locals (which are unset by the time EXIT runs under `set -u`).
  trap 'rm -f "${MEINA_TMP_SKILL:-}" "${MEINA_TMP_HELPER:-}"' EXIT
  MEINA_TMP_SKILL="$tmp_skill"
  MEINA_TMP_HELPER="$tmp_helper"
  if ! curl -fsS --max-time 20 "${BASE}/skills/meina/SKILL.md" -o "$tmp_skill"; then
    echo "meina: failed to fetch hosted SKILL.md" >&2
    return 1
  fi
  if ! curl -fsS --max-time 20 "${BASE}/skills/meina/meina.sh" -o "$tmp_helper"; then
    echo "meina: failed to fetch hosted helper" >&2
    return 1
  fi
  if ! head -1 "$tmp_helper" | grep -q '^#!/usr/bin/env bash'; then
    echo "meina: refusing to install a helper that is not a bash script" >&2
    return 1
  fi
  cp "$tmp_skill" "$skill_root/SKILL.md"
  cp "$tmp_helper" "$helper_path"
  chmod +x "$helper_path"
  rm -f "$SKILL_CACHE"
  echo "meina: skill updated to $(sed -n 's/^version:[[:space:]]*//p' "$skill_root/SKILL.md" | head -1)"
}

if [[ "$TYPE" == "skill-update" ]]; then
  skill_update
  exit 0
fi

if [[ "$TYPE" == "remote-check" ]]; then
  curl -fsS "${BASE}/health" >/dev/null
  api_get "/open" >/dev/null
  printf 'meina [remote] check passed: %s (workspace %s)\n' "${BASE}" "${WS}"
  exit 0
fi

if [[ "$TYPE" == "self-test" ]]; then
  MARKER="meina-selftest-$(date +%s)-$$"
  TEXT="Meina self-test at $(date -u +%Y-%m-%dT%H:%M:%SZ) marker=${MARKER}"
  IDEM_KEY="selftest-${IDEM_KEY}" api_post "/entries" "$(json_entry_payload note "$TEXT" 'Meina Self Test' selftest)"
  RESP="$(api_get "/entries?project=$(urlencode 'Meina Self Test')&limit=5")"
  if printf '%s' "$RESP" | grep -q "$MARKER"; then
    printf 'meina [remote] self-test passed: marker %s verified\n' "$MARKER"
    exit 0
  fi
  echo "meina [remote] self-test FAILED: marker not found" >&2
  exit 1
fi

if [[ "$TYPE" == "list" ]]; then
  FILTERS=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --type|--project|--status|--limit)
        [[ -n "${2:-}" ]] || { usage; exit 2; }
        FILTERS+=("${1#--}=$(urlencode "$2")")
        shift 2 ;;
      *) usage; exit 2 ;;
    esac
  done
  QUERY=""
  if [[ ${#FILTERS[@]} -gt 0 ]]; then QUERY="?$(IFS='&'; echo "${FILTERS[*]}")"; fi
  api_get "/entries${QUERY}"
  printf '\n'
  exit 0
fi

if [[ "$TYPE" == "open" ]]; then
  api_get "/open"; printf '\n'; exit 0
fi

if [[ "$TYPE" == "status-view" ]]; then
  api_get "/status"; printf '\n'; exit 0
fi

if [[ "$TYPE" == "backup" ]]; then
  OUTFILE="${1:-}"
  # Full untruncated portable dump via the agent-scoped ?full=1 export path.
  if [[ -n "$OUTFILE" ]]; then
    curl -fsS -H "Authorization: Bearer ${TOKEN}" \
      "${BASE}/v1/workspaces/${WS}/export?full=1" -o "$OUTFILE"
    printf 'meina: wrote full backup to %s\n' "$OUTFILE" >&2
  else
    curl -fsS -H "Authorization: Bearer ${TOKEN}" \
      "${BASE}/v1/workspaces/${WS}/export?full=1"
    printf '\n'
  fi
  exit 0
fi

if [[ "$TYPE" == "projects" ]]; then
  FILTERS=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --all)
        FILTERS+=("all=true")
        shift
        ;;
      --limit|--offset)
        [[ -n "${2:-}" ]] || { usage; exit 2; }
        FILTERS+=("${1#--}=$(urlencode "$2")")
        shift 2
        ;;
      *) usage; exit 2 ;;
    esac
  done
  QUERY=""
  if [[ ${#FILTERS[@]} -gt 0 ]]; then QUERY="?$(IFS='&'; echo "${FILTERS[*]}")"; fi
  api_get "/projects${QUERY}"
  printf '\n'; exit 0
fi

if [[ "$TYPE" == "history" ]]; then
  PROJECT="${1:-}"
  [[ -n "$PROJECT" ]] || { usage; exit 2; }
  api_get "/projects/$(urlencode "$PROJECT")/entries"
  printf '\n'; exit 0
fi

if [[ "$TYPE" == "summary" ]]; then
  DATE="${1:-today}"
  api_get "/summary?date=$(urlencode "$DATE")"
  printf '\n'; exit 0
fi

if [[ "$TYPE" == "close" ]]; then
  ID="${1:-}"
  [[ -n "$ID" ]] || { usage; exit 2; }
  # Agents can now close loops with a workspace-scoped bearer token. The
  # helper sends the same Authorization header used for writes.
  curl -fsS -X PATCH \
    -H "Authorization: Bearer ${TOKEN}" \
    -H 'Accept: application/json' \
    "${BASE}/v1/workspaces/${WS}/entries/${ID}/close"
  printf '\n'
  exit 0
fi

if [[ "$TYPE" == "project" ]]; then
  SUB="${1:-}"
  [[ -n "$SUB" ]] || { usage; exit 2; }
  shift
  case "$SUB" in
    rename)
      PROJECT="${1:-}"; NAME="${2:-}"
      [[ -n "$PROJECT" && -n "$NAME" ]] || { usage; exit 2; }
      api_post "/projects/rename" "$(json_object_payload nameOrAlias "$PROJECT" newName "$NAME")"
      ;;
    merge)
      FROM="${1:-}"; TO="${2:-}"
      [[ -n "$FROM" && -n "$TO" ]] || { usage; exit 2; }
      api_post "/projects/merge" "$(json_object_payload fromNameOrAlias "$FROM" toNameOrAlias "$TO")"
      ;;
    archive)
      PROJECT="${1:-}"
      [[ -n "$PROJECT" ]] || { usage; exit 2; }
      api_post "/projects/archive" "$(json_object_payload nameOrAlias "$PROJECT")"
      ;;
    inactive)
      PROJECT="${1:-}"
      [[ -n "$PROJECT" ]] || { usage; exit 2; }
      api_post "/projects/inactive" "$(json_object_payload nameOrAlias "$PROJECT")"
      ;;
    *) usage; exit 2 ;;
  esac
  printf '\n'
  exit 0
fi

TEXT="${1:-}"
PROJECT="${2:-}"
if [[ $# -ge 2 ]]; then shift 2; else shift $#; fi

if [[ -z "$TEXT" ]]; then usage; exit 2; fi

case "$TYPE" in
  note|status|active|todo|blocker|done|decision|session) ;;
  *) usage; exit 2 ;;
esac

# Non-blocking daily skill-update notice (stderr only; never fails the write).
maybe_check_skill_update

api_post "/entries" "$(json_entry_payload "$TYPE" "$TEXT" "$PROJECT" "$@")"
printf '\n'
