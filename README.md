# redexer

Tiny, zero-dependency HTTP lambda runtime for narrow, least-privilege operational actions.

Each `redexer` instance runs with its own narrow backing identity (e.g., a Kubernetes ServiceAccount
bound to a single Deployment `Role`), enforces scoped bearer authentication, per-action cooldowns,
and structured JSON audit logging to stdout. Any HTTP client (OpenShell sandboxes, workflows,
CronJobs, webhooks, `curl`) can invoke an allowed action via `POST /actions/<name>`.

## Endpoints

- `GET /healthz` — liveness/readiness check (unauthenticated).
- `GET /actions` — list actions permitted for the presented bearer token.
- `POST /actions/<name>` — execute `<name>` (request body ignored for built-in zero-body ops).

## Configuration

- `REDEXER_CONFIG` (default `/etc/redexer/actions.yaml`):
  ```yaml
  actions:
    restart-qbittorrent:
      op: k8s-rollout-restart
      namespace: acquisition
      deployment: qbittorrent
      cooldown: 15m
  ```
- `REDEXER_TOKENS_FILE` (default `/etc/redexer/tokens.json`):
  ```json
  {
    "labrat": {
      "sha256": "<64-hex-sha256-of-bearer-token>",
      "actions": ["restart-qbittorrent"]
    }
  }
  ```

## Built-in ops

- `k8s-rollout-restart`: patches only `spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"]`
  on the allowlisted Kubernetes Deployment or StatefulSet using the pod's mounted ServiceAccount token.

## Development

```bash
npm test
```
