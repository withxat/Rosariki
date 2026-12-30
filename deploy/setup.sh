#!/bin/bash
# Run once in the deployment directory on the host: SSH keys for bot -> sandbox and a size-capped home for the sandbox.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
mkdir -p data home ssh/client ssh/server
[ -f ssh/client/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C rosariki-sandbox -f ssh/client/id_ed25519
[ -f ssh/server/host_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C sandbox-host -f ssh/server/host_ed25519
cp ssh/client/id_ed25519.pub ssh/server/authorized_keys
echo "sandbox $(cut -d' ' -f1,2 ssh/server/host_ed25519.pub)" > ssh/client/known_hosts
cat > ssh/client/config <<'C'
Host sandbox
  User root
  IdentityFile /etc/rosariki/ssh/id_ed25519
  UserKnownHostsFile /etc/rosariki/ssh/known_hosts
  StrictHostKeyChecking yes
  BatchMode yes
  ConnectTimeout 10
  LogLevel ERROR
C
chown -R 1000:1000 data ssh/client

if ! mountpoint -q home; then
  [ -f home.img ] || { truncate -s 512M home.img; mkfs.ext4 -q -m 0 home.img; }
  line="$PWD/home.img $PWD/home ext4 loop,nofail,nosuid,nodev 0 0"
  grep -qxF "$line" /etc/fstab || echo "$line" >> /etc/fstab
  mount home
fi
mkdir -p home/tmp
