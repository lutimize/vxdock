#!/usr/bin/env bash
# Installs a single-node virtax on THIS host, over SSH to itself, for trying and
# testing vxdock. It takes over the host's virtualization: use a machine you can
# throw away. Needs x86-64, /dev/kvm, kernel 6.17 or later, sudo without a password.
set -euo pipefail
releases=https://storage.googleapis.com/virtax-releases
pool=${POOL:-24GiB}
mkdir -p ~/virtax && cd ~/virtax
read -r card addr < <(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<NF;i++){if($i=="dev")d=$(i+1);if($i=="src")s=$(i+1)}} END{print d,s}')
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
grep -qsF "$(cat ~/.ssh/id_ed25519.pub)" ~/.ssh/authorized_keys || cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys
ssh-keyscan -H "$addr" >> ~/.ssh/known_hosts 2>/dev/null
curl -fsSLO "$releases/latest/virtax-install-linux-x86_64"
curl -fsSLO "$releases/latest/SHA256SUMS"
grep ' virtax-install-linux-x86_64$' SHA256SUMS | sha256sum -c
chmod +x virtax-install-linux-x86_64
[ -f cluster.toml ] || ./virtax-install-linux-x86_64 init --example single-node
sed -i -e "s/ubuntu@192\.0\.2\.10/$USER@$addr/" -e "s/192\.0\.2\.10/$addr/g" -e "s/^outside = .*/outside = \"$card\"/" -e "s/64GiB/$pool/" cluster.toml
./virtax-install-linux-x86_64 up cluster.toml
umask 077
printf 'export VIRTAX_API=%s\nexport VIRTAX_API_KEY=%s\n' "$addr" "$(cat .virtax-state/api-key)" > env
echo "ready: . ~/virtax/env"
