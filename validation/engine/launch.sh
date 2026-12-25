#!/bin/sh
set -eu
net='user,id=engine,restrict=on,ipv6=off,hostfwd=tcp:127.0.0.1:2375-:2375'
for port in $(seq 52000 52063); do
  net="$net,hostfwd=tcp:127.0.0.1:$port-:$port"
done
exec qemu-system-x86_64 -accel kvm -cpu host -smp 4 -m 4096 -nodefaults \
  -display none -no-reboot -monitor none -serial stdio \
  -netdev "$net" -device virtio-net-pci,netdev=engine \
  -kernel /kernel -initrd /guest.cpio.zst -append 'console=ttyS0 quiet panic=1'
