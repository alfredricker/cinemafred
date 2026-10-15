# Deploy

`scripts/deploy.sh` builds the standalone app, rsyncs it to `main-node`, applies any
pending Prisma migrations and restarts the `cinemafred` service.

```bash
./scripts/deploy.sh
```

Playback depends on the Nginx front end in `~/Projects/nix-server-cluster/main-node.nix`.
See [playback protection](docs/playback-protection.md) for the auth model and rollout checks.
