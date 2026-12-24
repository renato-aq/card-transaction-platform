#!/usr/bin/env bash
# End-to-end smoke of the platform deployed to Kubernetes (ADR 0015).
#
# Opens port-forwards to the ledger-api and authorization-api Services (on free local ports picked by
# kubectl) and, all in BRL:
#   1. purchase and settlement: opens a settlement and a merchant account in the Ledger and a card in
#      the Authorization, tops the card up from the settlement account, authorizes a purchase
#      (approved), repeats it with the same Idempotency-Key (identical answer), captures it (the
#      merchant's balance goes up by the amount) and runs k8s/settle.sh for today (UTC), whose
#      summary must report at least one detail;
#   2. fraud: on a second funded card, makes purchases until 5 are approved within a minute (the
#      velocity rule, ADR 0012) and polls GET /cards/{id} until the card is blocked, which proves the
#      round trip Authorization -> authorizations -> Fraud Worker -> fraud-signals -> Authorization.
# Every check prints what it verified; the script exits with a non-zero code at the first one that
# fails. The port-forwards are closed on exit, also on failure.
#
# A 503 ledger_unavailable is retried (ADR 0009 lets clients retry it, a purchase with the same
# Idempotency-Key), and so is a 409 concurrency_conflict of a top-up; the fraud step counts approved
# purchases, not requests.
#
# Usage: k8s/smoke.sh
#
# Environment:
#   KUBE_CONTEXT    kubectl context (default: the current context)
#   KUBE_NAMESPACE  namespace of the platform (default: card-platform)
#   FRAUD_TIMEOUT   seconds to wait for the second card to be blocked after its 5th approved purchase
#                   (default: 90, above the 45 s session timeout of a Kafka consumer, so a consumer
#                   group still rebalancing after a rollout does not fail the smoke)
#   SMOKE_ATTEMPTS  attempts of a request answered with a retryable error (default: 5)
#
# Requires kubectl, curl, jq and uuidgen.
set -euo pipefail

namespace="${KUBE_NAMESPACE:-card-platform}"
fraud_timeout="${FRAUD_TIMEOUT:-90}"
attempts="${SMOKE_ATTEMPTS:-5}"
currency=BRL
purchase_amount=10
script_dir="$(cd "$(dirname "$0")" && pwd)"

kube=(kubectl --namespace "$namespace")
if [[ -n "${KUBE_CONTEXT:-}" ]]; then
  kube+=(--context "$KUBE_CONTEXT")
fi

for tool in kubectl curl jq uuidgen; do
  if ! command -v "$tool" > /dev/null 2>&1; then
    echo "$tool is required but was not found." >&2
    exit 1
  fi
done

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/card-platform-smoke.XXXXXX")"
forward_pids=()

cleanup() {
  local pid
  for pid in ${forward_pids[@]+"${forward_pids[@]}"}; do
    kill "$pid" > /dev/null 2>&1 || true
    wait "$pid" > /dev/null 2>&1 || true
  done
  rm -rf "$work_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

ok() {
  echo "OK: $*"
}

# Milliseconds since the epoch (jq's `now` has sub-second precision, unlike date on macOS).
now_ms() {
  jq -n 'now * 1000 | floor'
}

# Seconds, with one decimal, from the millisecond timestamp $1 to the one in $2.
seconds_between() {
  jq -n --argjson from "$1" --argjson to "$2" '(($to - $from) / 100 | round) / 10'
}

# Forwards a local port picked by kubectl to port 80 of Service $1 and stores it in the variable
# named $2.
forward() {
  local service="$1" variable="$2" log="$work_dir/forward-$1.log" port="" waited=0
  # Created here, not by the backgrounded kubectl, so the first read below never finds it missing.
  : > "$log"
  "${kube[@]}" port-forward "service/$service" ":80" --address 127.0.0.1 > "$log" 2>&1 &
  forward_pids+=("$!")
  while [[ -z "$port" ]]; do
    port="$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9][0-9]*\) .*/\1/p' "$log" | head -n 1)"
    if [[ -z "$port" ]]; then
      if ((waited >= 100)) || ! kill -0 "${forward_pids[${#forward_pids[@]} - 1]}" 2> /dev/null; then
        cat "$log" >&2
        fail "could not port-forward to service/$service"
      fi
      sleep 0.1
      waited=$((waited + 1))
    fi
  done
  printf -v "$variable" '%s' "http://127.0.0.1:$port"
  echo "Forwarding service/$service to http://127.0.0.1:$port"
}

# Sends a request and sets http_status, http_body and http_location; a retryable error is repeated
# with the same request (same headers, so a purchase keeps its Idempotency-Key) up to $attempts times.
# Usage: request METHOD URL [BODY [HEADER...]]
request() {
  local method="$1" url="$2" body="${3:-}" attempt=1 code
  shift 2
  if [[ $# -gt 0 ]]; then shift; fi
  local args=(--silent --show-error --request "$method" --output "$work_dir/body"
    --dump-header "$work_dir/headers" --write-out '%{http_code}' --max-time 30)
  local header
  for header in "$@"; do
    args+=(--header "$header")
  done
  if [[ -n "$body" ]]; then
    args+=(--header 'Content-Type: application/json' --data "$body")
  fi

  while true; do
    http_status="$(curl "${args[@]}" "$url")" || fail "$method $url: curl could not complete the request"
    http_body="$(cat "$work_dir/body")"
    http_location="$(tr -d '\r' < "$work_dir/headers" | sed -n 's/^[Ll]ocation: *//p' | tail -n 1)"
    code="$(jq -r 'if type == "object" then .code // empty else empty end' <<< "$http_body" 2> /dev/null || true)"
    if [[ ("$http_status" == 503 && "$code" == ledger_unavailable)
      || ("$http_status" == 409 && "$code" == concurrency_conflict) ]] && ((attempt < attempts)); then
      echo "  ${method} ${url} answered ${http_status} ${code}; retrying (attempt $((attempt + 1)) of ${attempts})" >&2
      sleep "$attempt"
      attempt=$((attempt + 1))
      continue
    fi
    return 0
  done
}

# Fails unless the last request answered with status $1; $2 describes the call.
expect_status() {
  if [[ "$http_status" != "$1" ]]; then
    fail "$2 answered ${http_status} instead of $1: ${http_body}"
  fi
}

open_account() {
  request POST "$ledger/accounts" "$(jq -nc --arg type "$1" --arg currency "$currency" \
    '{type: $type, currency: $currency}')"
  expect_status 201 "POST /accounts ($1)"
  jq -r '.id' <<< "$http_body"
}

# Creates a card and sets card_id and card_account_id.
create_card() {
  request POST "$authorization/cards" "$(jq -nc --arg currency "$currency" '{currency: $currency}')"
  expect_status 201 "POST /cards"
  card_id="$(jq -r '.id' <<< "$http_body")"
  card_account_id="$(jq -r '.ledgerAccountId' <<< "$http_body")"
  [[ "$(jq -r '.status' <<< "$http_body")" == active ]] || fail "card ${card_id} was not created active: ${http_body}"
}

# Credits the card's Ledger account $1 with $2, debited from the settlement account.
top_up() {
  request POST "$ledger/transactions" "$(jq -nc --arg from "$settlement_id" --arg to "$1" \
    --argjson amount "$2" --arg currency "$currency" '{
      description: "Smoke top-up",
      currency: $currency,
      entries: [
        {accountId: $from, direction: "debit", amount: $amount},
        {accountId: $to, direction: "credit", amount: $amount}
      ]}')"
  expect_status 201 "POST /transactions (top-up of account $1)"
}

balance_of() {
  request GET "$ledger/accounts/$1/balance"
  expect_status 200 "GET /accounts/$1/balance"
  jq -r '.balance.amount' <<< "$http_body"
}

# Authorizes a purchase of $purchase_amount on card $1 with Idempotency-Key $2.
authorize() {
  request POST "$authorization/authorizations" "$(jq -nc --arg card "$1" --arg merchant "$merchant_id" \
    --argjson amount "$purchase_amount" --arg currency "$currency" \
    '{cardId: $card, merchantAccountId: $merchant, amount: $amount, currency: $currency}')" \
    "Idempotency-Key: $2"
  expect_status 201 "POST /authorizations (card $1)"
}

new_key() {
  uuidgen | tr '[:upper:]' '[:lower:]'
}

forward ledger-api ledger
forward authorization-api authorization

echo
echo "== Purchase and settlement =="

settlement_id="$(open_account settlement)"
ok "opened settlement account ${settlement_id}"
merchant_id="$(open_account merchant)"
ok "opened merchant account ${merchant_id}"
create_card
purchase_card_id="$card_id"
ok "created card ${purchase_card_id} (active, Ledger account ${card_account_id})"
top_up "$card_account_id" 100
ok "topped up card ${purchase_card_id} with 100 ${currency}"

merchant_before="$(balance_of "$merchant_id")"

key="$(new_key)"
authorize "$purchase_card_id" "$key"
first_body="$http_body"
first_location="$http_location"
authorization_id="$(jq -r '.id' <<< "$first_body")"
status="$(jq -r '.status' <<< "$first_body")"
[[ "$status" == approved ]] || fail "purchase on card ${purchase_card_id} was ${status}, not approved: ${first_body}"
ok "purchase ${authorization_id} of ${purchase_amount} ${currency} approved (201, Location ${first_location})"

authorize "$purchase_card_id" "$key"
[[ "$http_body" == "$first_body" ]] || fail "replay of Idempotency-Key ${key} answered a different body: ${http_body}"
[[ "$http_location" == "$first_location" ]] \
  || fail "replay of Idempotency-Key ${key} answered Location ${http_location}, not ${first_location}"
ok "replay with Idempotency-Key ${key} answered the same status (201), body and Location"

request POST "$authorization/authorizations/$authorization_id/capture"
expect_status 200 "POST /authorizations/${authorization_id}/capture"
[[ "$(jq -r '.status' <<< "$http_body")" == captured ]] \
  || fail "authorization ${authorization_id} is not captured after the capture: ${http_body}"
ok "captured authorization ${authorization_id}"

merchant_after="$(balance_of "$merchant_id")"
increase="$(jq -n --argjson before "$merchant_before" --argjson after "$merchant_after" '$after - $before')"
jq -e -n --argjson increase "$increase" --argjson amount "$purchase_amount" '$increase == $amount' > /dev/null \
  || fail "merchant balance went from ${merchant_before} to ${merchant_after}, not up by ${purchase_amount}"
ok "merchant balance went from ${merchant_before} to ${merchant_after} ${currency} (+${increase})"

today="$(date -u +%Y-%m-%d)"
echo "Running k8s/settle.sh ${today}"
settle_status=0
"$script_dir/settle.sh" "$today" 2>&1 | tee "$work_dir/settle.log" || settle_status=$?
((settle_status == 0)) || fail "k8s/settle.sh ${today} exited with ${settle_status}"
details="$(sed -n 's/.*Settlement file written: .* with \([0-9][0-9]*\) details totalling .*/\1/p' \
  "$work_dir/settle.log" | tail -n 1)"
[[ -n "$details" ]] || fail "the settlement log has no 'Settlement file written' summary"
((details >= 1)) || fail "the settlement file of ${today} has ${details} details, expected at least 1"
ok "settlement file of ${today} written with ${details} details"

echo
echo "== Fraud (velocity rule) =="

create_card
fraud_card_id="$card_id"
ok "created card ${fraud_card_id} (active, Ledger account ${card_account_id})"
top_up "$card_account_id" 100
ok "topped up card ${fraud_card_id} with 100 ${currency}"

approved=0
first_approved_at=""
while ((approved < 5)); do
  authorize "$fraud_card_id" "$(new_key)"
  status="$(jq -r '.status' <<< "$http_body")"
  [[ "$status" == approved ]] \
    || fail "purchase on card ${fraud_card_id} was ${status} after ${approved} approved: ${http_body}"
  approved=$((approved + 1))
  last_approved_at="$(now_ms)"
  first_approved_at="${first_approved_at:-$last_approved_at}"
  echo "  purchase ${approved} approved ($(jq -r '.id' <<< "$http_body"))"
done
span="$(seconds_between "$first_approved_at" "$last_approved_at")"
jq -e -n --argjson span "$span" '$span < 60' > /dev/null \
  || fail "the 5 approved purchases took ${span} s, not less than a minute"
ok "5 purchases approved on card ${fraud_card_id} within ${span} s"

echo "Waiting up to ${fraud_timeout} s for card ${fraud_card_id} to be blocked"
deadline_ms=$((last_approved_at + fraud_timeout * 1000))
while true; do
  request GET "$authorization/cards/$fraud_card_id"
  expect_status 200 "GET /cards/${fraud_card_id}"
  card_status="$(jq -r '.status' <<< "$http_body")"
  now="$(now_ms)"
  if [[ "$card_status" == blocked ]]; then
    ok "card ${fraud_card_id} is blocked $(seconds_between "$last_approved_at" "$now") s after its 5th approved purchase"
    break
  fi
  if ((now >= deadline_ms)); then
    fail "card ${fraud_card_id} is still ${card_status} ${fraud_timeout} s after its 5th approved purchase"
  fi
  sleep 0.5
done

echo
echo "Smoke passed."
