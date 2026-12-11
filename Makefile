# kubetriage Makefile
# Every kubectl call is pinned to $(KUBE_CONTEXT). The current kube context is never read or changed.

KUBE_CONTEXT     ?= docker-desktop
ALLOWED_CONTEXTS := docker-desktop kind-kubetriage
KUBECTL          := kubectl --context "$(KUBE_CONTEXT)" --request-timeout=20s
EVAL_LABEL       := app.kubernetes.io/part-of=kubetriage-eval
SCENARIO_DIRS    := $(sort $(dir $(wildcard eval/scenarios/*/manifest.yaml)))
KIND_CLUSTER     := kubetriage
EVAL_LLM         ?= real
IMAGE            ?= kubetriage:dev

.DEFAULT_GOAL := help

.PHONY: help guard-context cluster-check scenarios scenarios-down fixtures eval agent-eval test lint build kind-up image

help: ## Show targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-16s %s\n", $$1, $$2}'
	@echo "  KUBE_CONTEXT=$(KUBE_CONTEXT) (allowed: $(ALLOWED_CONTEXTS))"

guard-context:
	@case " $(ALLOWED_CONTEXTS) " in *" $(KUBE_CONTEXT) "*) ;; \
	  *) echo "refusing: KUBE_CONTEXT='$(KUBE_CONTEXT)' is not one of: $(ALLOWED_CONTEXTS)" >&2; exit 1;; esac

cluster-check: guard-context ## Fail unless $(KUBE_CONTEXT) is reachable and every node is Ready
	@kubectl config get-contexts "$(KUBE_CONTEXT)" >/dev/null 2>&1 || { \
	  echo "context '$(KUBE_CONTEXT)' not found. Enable Kubernetes in Docker Desktop (Settings > Kubernetes)." >&2; exit 1; }
	@nodes=$$($(KUBECTL) get nodes -o jsonpath='{range .items[*]}{.metadata.name}={.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}') || { \
	  echo "cannot reach the API server for '$(KUBE_CONTEXT)'. Is Docker Desktop running with Kubernetes enabled?" >&2; exit 1; }; \
	[ -n "$$nodes" ] || { echo "no nodes found in '$(KUBE_CONTEXT)'" >&2; exit 1; }; \
	notready=$$(echo "$$nodes" | grep -v '=True$$' || true); \
	if [ -n "$$notready" ]; then echo "nodes not Ready in '$(KUBE_CONTEXT)':" >&2; echo "$$notready" >&2; exit 1; fi; \
	echo "ok: $(KUBE_CONTEXT) reachable; nodes Ready: $$(echo $$nodes | tr '\n' ' ')"

scenarios: cluster-check ## Deploy every eval scenario (namespaces kt-*)
	@set -e; for d in $(SCENARIO_DIRS); do \
	  echo "==> $$d"; \
	  $(KUBECTL) apply -f "$$d/manifest.yaml"; \
	  if [ -f "$$d/manifest-v2.yaml" ]; then \
	    ns="kt-$$(basename $$d)"; \
	    for dep in $$($(KUBECTL) -n "$$ns" get deploy -o name); do \
	      $(KUBECTL) -n "$$ns" rollout status "$$dep" --timeout=180s; \
	    done; \
	    echo "    v1 healthy; applying manifest-v2.yaml"; \
	    $(KUBECTL) apply -f "$$d/manifest-v2.yaml"; \
	  fi; \
	done
	@echo "Scenarios deployed. Watch: kubectl --context $(KUBE_CONTEXT) get pods -A -l $(EVAL_LABEL) -w"

scenarios-down: guard-context ## Delete only kt-* namespaces labelled $(EVAL_LABEL)
	@ns=$$($(KUBECTL) get namespace -l $(EVAL_LABEL) -o name | grep '^namespace/kt-' || true); \
	other=$$($(KUBECTL) get namespace -l $(EVAL_LABEL) -o name | grep -v '^namespace/kt-' || true); \
	if [ -n "$$other" ]; then echo "not deleting (labelled but not kt-*):" $$other >&2; fi; \
	if [ -n "$$ns" ]; then $(KUBECTL) delete $$ns --ignore-not-found; else echo "no scenario namespaces"; fi

fixtures: cluster-check ## Save a redacted evidence bundle per scenario to test/fixtures/scenarios/
	KUBE_CONTEXT="$(KUBE_CONTEXT)" npx tsx eval/capture-fixtures.ts

agent-eval: cluster-check ## Run the LLM agent on scenarios 11 and 12 (costs money; SCENARIOS="11 12")
	KUBE_CONTEXT="$(KUBE_CONTEXT)" npx tsx eval/agent-run.ts $(SCENARIOS)

eval: cluster-check ## Triage every deployed scenario, write eval/results.md (EVAL_LLM=real|mock|off, SCENARIOS="01 12")
	KUBE_CONTEXT="$(KUBE_CONTEXT)" npx tsx eval/run.ts --llm "$(EVAL_LLM)" $(SCENARIOS)

test: ## Run unit tests
	npm test

lint: ## Run eslint
	npm run lint

build: ## Compile TypeScript to dist/
	npm run build

image: ## Build the container image (IMAGE=kubetriage:dev)
	docker build -t "$(IMAGE)" .

kind-up: ## CI only: create the kind cluster (requires KUBE_CONTEXT=kind-kubetriage)
	@[ "$(KUBE_CONTEXT)" = "kind-$(KIND_CLUSTER)" ] || { \
	  echo "kind-up is for CI. Run with KUBE_CONTEXT=kind-$(KIND_CLUSTER); locally use Docker Desktop." >&2; exit 1; }
	@if kind get clusters 2>/dev/null | grep -qx "$(KIND_CLUSTER)"; then echo "kind cluster $(KIND_CLUSTER) exists"; \
	else kind create cluster --name "$(KIND_CLUSTER)" --wait 120s; fi
