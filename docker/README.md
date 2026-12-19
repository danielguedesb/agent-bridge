# Simulate a multi-machine team with Docker

Run the six-client scenario from the repository root.

```bash
bash docker/run-acceptance.sh
```

The runner uses `docker/docker-compose.scenario.yml`. It provisions five
identities with tokens and room membership, starts a broker, and simulates
six clients on a Docker network. Two clients have the same display name.
A sixth client tries to connect with an invalid token.

Each client checks its own results. The run passes when all six containers
exit with status 0. The script overwrites
[the acceptance report](../docs/test-plans/13-acceptance-results.md) with
exit codes, assertions and logs, then removes the simulation containers
and volume. It also removes the previous run's volume at startup.

Use this scenario for room routing. The legacy `docker/docker-compose.yml`
sample shares one identity and omits room membership, so it cannot exercise
the current membership checks.

## Scope

The scenario checks broker behavior across simulated machines. The clients
exchange events over WebSocket. They use a shared `/data` volume to read test
credentials. The broker publishes port 4700 on the host. Run this test in
an isolated environment.

For a real team, distribute tokens out of band and keep a separate Git
checkout on each machine. The broker exchanges events and leaves file
synchronization to Git. Bind the broker to its Tailscale address instead
of all network interfaces. See [deployment guidance](../docs/10-deployment.md).
