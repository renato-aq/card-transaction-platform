#!/usr/bin/env bash
# Runs the Settlement Job once, on demand, for a given date (ADR 0015).
#
# The Job is derived from the deployed CronJob settlement-job, so it inherits its image, its
# namespace, the Secret with the hash suffix of the overlay's secretGenerator, the volume and the
# security context; only --date is appended to its arguments. Without a date the job settles its
# default day (yesterday, UTC). Waits until the Job completes or fails, shows its log and exits
# with 0 if it completed, or with a non-zero code (the job's own exit code when known) if it failed.
#
# Usage: k8s/settle.sh [yyyy-MM-dd]
#
# Environment:
#   KUBE_CONTEXT    kubectl context (default: the current context)
#   KUBE_NAMESPACE  namespace of the platform (default: card-platform)
#   SETTLE_TIMEOUT  seconds to wait for the Job before giving up (default: 1900, just above the
#                   activeDeadlineSeconds of the CronJob's Job template)
#
# Requires kubectl and jq.
set -euo pipefail

if [[ $# -gt 1 ]]; then
  echo "Usage: $(basename "$0") [yyyy-MM-dd]" >&2
  exit 2
fi

date_arg="${1:-}"
namespace="${KUBE_NAMESPACE:-card-platform}"
timeout="${SETTLE_TIMEOUT:-1900}"

kube=(kubectl --namespace "$namespace")
if [[ -n "${KUBE_CONTEXT:-}" ]]; then
  kube+=(--context "$KUBE_CONTEXT")
fi

for tool in kubectl jq; do
  if ! command -v "$tool" > /dev/null 2>&1; then
    echo "$tool is required but was not found." >&2
    exit 1
  fi
done

# The name given to `create job` is replaced by generateName, so the API server picks a unique
# name for every run. The owner reference to the CronJob is removed, so the CronJob controller
# does not adopt the Job (UnexpectedJob) and its history limits do not prune it: only the
# ttlSecondsAfterFinished of the template removes it. The date, when given, is passed as is: the
# job validates it.
job_name="$(
  "${kube[@]}" create job settlement-job-manual --from=cronjob/settlement-job --dry-run=client -o json \
    | jq --arg date "$date_arg" '
        del(.metadata.name, .metadata.ownerReferences)
        | .metadata.generateName = "settlement-job-manual-"
        | if $date != "" then
            .spec.template.spec.containers[0].args += ["--date", $date]
          else . end' \
    | "${kube[@]}" create -f - -o jsonpath='{.metadata.name}'
)"

date_label="${date_arg:-default, yesterday UTC}"
echo "Created Job ${job_name} in namespace ${namespace} (date: ${date_label})."

# Polls both terminal conditions, so a failed Job is seen at once instead of waiting for the
# timeout of a `kubectl wait --for=condition=complete`.
outcome=""
deadline=$((SECONDS + timeout))
while [[ -z "$outcome" ]]; do
  conditions="$("${kube[@]}" get job "$job_name" -o json \
    | jq -r '[.status.conditions[]? | select(.status == "True") | .type] | join(" ")')"
  case " $conditions " in
    *" Complete "*) outcome=Complete ;;
    *" Failed "*) outcome=Failed ;;
    *)
      if ((SECONDS >= deadline)); then
        outcome=Timeout
      else
        sleep 2
      fi
      ;;
  esac
done

# The log of every pod of the Job, oldest first (a retry leaves more than one).
pods="$("${kube[@]}" get pods --selector "job-name=${job_name}" \
  --sort-by=.metadata.creationTimestamp -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}')"
for pod in $pods; do
  echo "----- Log of pod ${pod} -----"
  "${kube[@]}" logs "$pod" || true
done
echo "-----"

case "$outcome" in
  Complete)
    echo "Job ${job_name} completed."
    exit 0
    ;;
  Failed)
    exit_code="$("${kube[@]}" get pods --selector "job-name=${job_name}" \
      --sort-by=.metadata.creationTimestamp -o json \
      | jq -r '[.items[].status.containerStatuses[]?.state.terminated.exitCode // empty] | last // empty')"
    if [[ -z "$exit_code" || "$exit_code" == "0" ]]; then
      exit_code=1
    fi
    echo "Job ${job_name} failed (exit code ${exit_code})." >&2
    exit "$exit_code"
    ;;
  *)
    echo "Job ${job_name} did not finish within ${timeout} seconds." >&2
    exit 1
    ;;
esac
