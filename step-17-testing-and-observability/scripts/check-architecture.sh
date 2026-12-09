#!/usr/bin/env bash
# Architecture check: enforces the rules in ARCHITECTURE.md by searching src/ and widgets/.
#
# For each rule it searches for the risky thing and fails, naming the rule, file and line, when it
# appears outside the files that rule allows. It also fails (never passes) if a folder is missing or
# a search itself errors, so a broken check can't look green.
#
# What it cannot catch: dynamic import(), re-exports through another module, names built by string
# joining, a company set by something other than set_config, and logic errors inside the allowed
# files (the cross-tenant suite and the data matrix cover those). See ARCHITECTURE.md.
set -u
cd "$(dirname "$0")/.."

failed=0
for dir in src widgets; do
  if [ ! -d "$dir" ]; then echo "FAIL: folder $dir/ is missing"; exit 2; fi
done

# check RULE "description" "allowed files (space separated, or empty)" "extended regex" folders...
check() {
  local rule="$1" what="$2" allowed="$3" pattern="$4"; shift 4
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' "$pattern" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then echo "FAIL: $rule: the search itself failed: $out"; exit 2; fi
  [ "$status" -eq 1 ] && return 0 # nothing found
  while IFS= read -r hit; do
    local file="${hit%%:*}" ok=0
    for a in $allowed; do [ "$file" = "$a" ] && ok=1; done
    # Lines that are only comments don't break a rule.
    local code="${hit#*:*:}"
    if [[ "$code" =~ ^[[:space:]]*(//|\*|/\*) ]]; then ok=1; fi
    if [ "$ok" -eq 0 ]; then
      echo "FAIL $rule ($what): ${hit%%:*}:$(echo "$hit" | cut -d: -f2): $(echo "$code" | sed -E 's/^[[:space:]]+//' | cut -c1-120)"
      failed=1
    fi
  done <<< "$out"
}

check A1 "only the connection module imports the database driver" "src/postgres.ts" \
  "from [\"'](pg|postgres|@neondatabase/serverless)[\"']|require\\([\"']pg[\"']\\)" src widgets
check A2 "only the entry points get a database connection" "src/index.ts src/report-workflow.ts src/postgres.ts" \
  "from [\"']\\./postgres(\\.ts)?[\"']" src widgets
check A3 "only forTenant opens a transaction and sets the company" "src/orders.ts" \
  "[\"'\`](BEGIN|START TRANSACTION)[\"'\`;]|set_config\\(" src widgets
check A4 "only the tenant helpers build company-prefixed names" "src/tenant-keys.ts" \
  "\`org:" src widgets
check A5 "only per-user state turns a name into a Durable Object" "src/user-state.ts" \
  "idFromName\\(|getByName\\(" src widgets
check A6 "only auth, sign-in and confirmation code read secrets" "src/auth.ts src/pages.ts src/server.ts" \
  "env\\.[A-Z_]*(SECRET|_KEY)\\b" src widgets
check A7 "no tool takes a company or user as input" "" \
  "\\b(orgId|userId|org_id|user_id)[\"']?[[:space:]]*:[[:space:]]*z\\." src
check A8 "widgets never import server code or the database" "" \
  "from [\"'](\\.\\./src/|\\.\\./\\.\\./src/|pg[\"'])" widgets

if [ "$failed" -ne 0 ]; then
  echo "Architecture check FAILED. Fix the code, or change the rule in ARCHITECTURE.md first, in its own commit."
  exit 1
fi
echo "Architecture check passed: rules A1 to A8 hold in src/ and widgets/."
