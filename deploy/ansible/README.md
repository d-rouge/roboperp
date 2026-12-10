# Deploying the VPS with Ansible

Minimal, dependency-free playbook: `ansible-core` only, no collections. It
provisions one host and deploys the two images published by the Containers
workflow. It does not build images and does not store secrets in the repository.

## What it does

1. Installs `docker.io` and `docker-compose-v2`, keeps Docker enabled.
2. Adds the deploy user to the `docker` group.
3. Creates `/opt/roboperp` with `compose.yaml` and three environment files at
   mode `0600` (the controller and bot files are written with `no_log`).
4. Options: opens 22/80/443 with `ufw` when `manage_firewall: true`.
5. `docker compose pull` then `docker compose up -d --remove-orphans`.
6. Waits for `https://$CONTROLLER_HOST/api/health` from the controller machine,
   so a failed certificate or firewall change fails the run instead of passing
   silently.

## What it does not do

- Provision the server itself (provider console or OpenTofu).
- Build the images; they come from `ghcr.io`.
- Configure MongoDB Atlas. Keep its IP allowlist open for the VPS address.
- Manage the DNS record.

## Prerequisites

- `ansible-core` on the machine you run it from (`brew install ansible`).
- SSH key access to the host with sudo.
- The DNS record pointing at the host and ports 80/443 reachable.
- Images pulled from GHCR: public packages need nothing, private ones need
  `docker login ghcr.io` on the host once.

## Usage

```bash
cd deploy/ansible
cp inventory.ini.example inventory.ini          # host address and user
cp group_vars/all.yml.example group_vars/all.yml # values and secrets

ansible-playbook playbook.yml --syntax-check
ansible-playbook playbook.yml --check --diff     # dry run
ansible-playbook playbook.yml
```

`inventory.ini` and `group_vars/all.yml` are git-ignored. To keep the secrets
out of the working tree entirely, pass them at run time instead:

```bash
ansible-playbook playbook.yml -e @~/roboperp-secrets.yml
```

## Updating

Re-run the playbook. `docker compose pull` fetches the new image and
`up -d` recreates only the containers whose configuration changed. To pin a
release, set `controller_image` / `bot_image` to a `vX.Y.Z` or `sha-<commit>`
tag in `group_vars/all.yml`.

## Manual equivalent

If you prefer to do it by hand, this is the whole task. Run it on the VPS:

```bash
# 1. Docker Engine and the Compose plugin
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2
sudo usermod -aG docker "$USER" && newgrp docker

# 2. Same layout Compose expects
sudo mkdir -p /opt/roboperp/controller/api /opt/roboperp/sampleBot
sudo chown -R "$USER" /opt/roboperp

# 3. Copy compose.yaml and the three environment files from your machine
#    (run these from the repository root, with `vps` in ~/.ssh/config)
scp compose.yaml        vps:/opt/roboperp/compose.yaml
scp .env                vps:/opt/roboperp/.env
scp controller/api/.env vps:/opt/roboperp/controller/api/.env
scp sampleBot/.env      vps:/opt/roboperp/sampleBot/.env
ssh vps 'chmod 600 /opt/roboperp/.env /opt/roboperp/controller/api/.env /opt/roboperp/sampleBot/.env'

# 4. Deploy and verify
ssh vps 'cd /opt/roboperp && docker compose pull && docker compose up -d'
curl -sI https://controller.example.xyz/api/health
```

Choosing between the two:

| | Manual | Playbook |
| --- | --- | --- |
| First install | four commands, five minutes | the same work, done once in `group_vars` |
| Image update | `pull` + `up -d` by hand | one command |
| Secrets | copied through the shell or `scp` history | written with `0600` and `no_log` |
| Server state | only in your head | described in the playbook |
| Cost | no extra files | about 110 lines to maintain |

For a test deployment that stays up and receives updates, the real gain is not
the first install: it is that the admin password and the agent key never pass
through a shell, and that an update is a single command.

## Verification after a deploy

```bash
ssh deploy@vps 'docker compose -f /opt/roboperp/compose.yaml ps'
curl -sI https://controller.example.xyz/api/health
```

Then sign in with the configured administrator account. The bot starts paused:
press Play only after checking the network and the account in the dashboard.
