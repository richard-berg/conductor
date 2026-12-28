#!/bin/sh
# PID 1 of the disposable guest. No disks or shared folders.
set -eu
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root
# runc needs a root mount that permits pivot_root. The kernel's initial
# ramfs cannot be pivoted, so hand off to a private tmpfs first.
if [ "$#" = 0 ]; then
  mkdir /guest
  mount -t tmpfs tmpfs /guest
  for path in /*; do
    if [ "$path" != /guest ]; then cp -a "$path" /guest/; fi
  done
  exec switch_root /guest /init ready
fi
mount -t devtmpfs devtmpfs /dev
mkdir -p /dev/pts /dev/shm /run /sys /proc
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t cgroup2 cgroup2 /sys/fs/cgroup
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /dev/shm
mount -t tmpfs tmpfs /run
mount -t tmpfs tmpfs /var
for module in virtio_pci virtio_net bridge veth br_netfilter nf_nat nf_tables overlay; do
  modprobe "$module" || true
done
ip link set lo up
ip link set eth0 up
ip addr add 10.0.2.15/24 dev eth0
echo '52000 52063' > /proc/sys/net/ipv4/ip_local_port_range
echo 1 > /proc/sys/net/ipv4/ip_forward
containerd --log-level error &
until ctr version >/dev/null 2>&1; do sleep 0.1; done
ctr -n moby images import --local --snapshotter overlayfs --digests --base-name docker.io/library/postgres --platform linux/amd64 /postgres.tar
ctr -n moby images import --local --snapshotter overlayfs --digests --base-name docker.io/dxflrs/garage --platform linux/amd64 /garage.tar
dockerd --containerd=/run/containerd/containerd.sock --storage-driver=overlayfs --log-level warn &
until docker info >/dev/null 2>&1; do sleep 0.2; done
docker image ls --digests
echo 'Conductor engine ready'
# Docker exec can close its input before the command produces any output.
# Keep the response open up to the launcher's 50-minute lifetime.
exec socat -t3000 TCP-LISTEN:2375,bind=10.0.2.15,reuseaddr,fork UNIX-CONNECT:/var/run/docker.sock
