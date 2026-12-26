# redexer

Tiny, zero-dependency HTTP lambda runtime for narrow, least-privilege operational actions.

Each `redexer` instance runs with its own narrow backing identity (e.g., a Kubernetes ServiceAccount
bound to a single Deployment `Role`), enforces scoped bearer authentication, per-action cooldowns,
and structured JSON audit logging to stdout. Any HTTP client (OpenShell sandboxes, workflows,
CronJobs, webhooks, `curl`) can invoke an allowed action via `POST /actions/<name>`.

## Endpoints

- `GET /healthz` — liveness/readiness check (unauthenticated).
- `GET /actions` — list actions permitted for the presented bearer token.
- `POST /actions/<name>` — execute `<name>`. The body is ignored. `ssh-action` answers `202` with a run, because it can
  take minutes.
- `POST /actions/<name>/plan` — what `<name>` would change (`ssh-action` only).
- `GET /runs/<id>` — a run's status and output, for the caller that started it.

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

- `ssh-action`: asks a host to run an action that is installed there.
  ```yaml
  actions:
    mount-bulk:
      op: ssh-action
      host: 192.168.1.53
      cooldown: 5m
  ```
  It connects as `infra-actions` (`user`) and sends only `<name> plan` or `<name> apply` (`remoteName` replaces the
  name). The host must force the command in `authorized_keys` and decide what the name means, so this service can start
  the actions installed there and nothing else. The key is read from `REDEXER_SSH_KEY` (default
  `/etc/redexer/ssh/id_ed25519`), and the host's key must be in `REDEXER_SSH_KNOWN_HOSTS` (default `/etc/redexer/known_hosts`).

  Runs live in memory. On a restart the server waits for actions that are running, so give the pod a long enough
  `terminationGracePeriodSeconds`.

## Development

```bash
npm test
```
