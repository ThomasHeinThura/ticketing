# TaskDesk Helm chart

Experimental. Docker Compose is the supported deployment for the beta; see [Install and deploy](../../docs/guide/install-and-deploy.md).

- There is no backup or restore path for this chart. `scripts/backup-maintenance.sh` and `scripts/restore.sh` work on the Compose stack only.
- The optional bundled PostgreSQL uses `postgres:16-alpine` (`postgresql.image.tag` in `values.yaml`).
