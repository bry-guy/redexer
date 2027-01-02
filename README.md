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
  on the allowlisted Kubernetes Deployment, StatefulSet, or DaemonSet using the pod's mounted ServiceAccount token.

- `k8s-clean-failed-jobs`: lists `batch/v1` Jobs in an allowlisted namespace (optional `labelSelector`) and deletes
  only non-active, non-succeeded failed Jobs older than `minAge` (default `1h`), up to `maxDelete` per call (default `20`),
  using `propagationPolicy=Background`.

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

- `ssh-probe`: synchronous read-only SSH probe for forced-command host diagnostics.
  ```yaml
  actions:
    diag-worker-0:
      op: ssh-probe
      host: 192.168.1.93
      user: labrat-ro
      probe: health
      timeout: 30s
      cooldown: 30s
  ```
  It connects as `labrat-ro` (`user`) with strict host-key checking and sends only the single zero-arg token `probe`
  (defaults to the action name), returning `{ host, probe, output }` synchronously in HTTP `200` (capped at 64 KB).
  The host must force a read-only dispatcher in `authorized_keys` with no `sudo`.

## Development

```bash
npm test
```
