# Deploying to the VPS

A deploy is triggered by pushing a tag that starts with `v`. GitHub Actions builds the Docker
image, pushes it to GHCR (`ghcr.io/randelldb/process-manager`) and then restarts the app on the
VPS over SSH. The VPS only needs `~/process-manager/docker-compose.yml` and a `.env`; the
source code never has to be on the VPS.

## One-time setup

### 1. Deploy key

Generate a dedicated key pair (without passphrase) and add the public key to the VPS:

```sh
ssh-keygen -t ed25519 -f pm-deploy -C "github-actions-deploy"
ssh-copy-id -i pm-deploy.pub <user>@<vps>
```

### 2. Repository secrets (Settings → Secrets and variables → Actions)

| Secret        | Value                                                        |
| ------------- | ------------------------------------------------------------ |
| `VPS_HOST`   | VPS hostname or IP address                                   |
| `VPS_USER`   | SSH user on the VPS                                           |
| `VPS_SSH_KEY`| Contents of the private key file `pm-deploy`                 |
| `VPS_PORT`   | SSH port, optional (default 22)                               |
| `GHCR_USER`  | GitHub username, only needed for a private GHCR package       |
| `GHCR_TOKEN` | Classic PAT with `read:packages`, only needed for private    |

The GHCR package is created as private on the first push. Either make it public
(Packages → process-manager → Package settings → Change visibility) or set
`GHCR_USER`/`GHCR_TOKEN` so the VPS can pull it.

### 3. Prepare the VPS

```sh
mkdir -p ~/process-manager
# create ~/process-manager/.env based on .env.example
# at minimum: ADMIN_PASSWORD, SESSION_SECRET, MASTER_KEY
```

## Deploy

```sh
git tag v0.1.0
git push origin v0.1.0
```

Follow the run in the Actions tab. The workflow pulls the new image, restarts the app and waits
until `/api/health` responds. If the health check fails, the container logs are printed in the
run output and the job fails. Old images are pruned after a successful deploy.
