#!/bin/bash
# Finds out which of Up's and MODC's packages Arch Linux ARM has, and builds the ones it lacks.
set -uo pipefail
sed -i 's/^#\?DisableSandbox.*//; /^\[options\]/a DisableSandbox' /etc/pacman.conf
pacman-key --init >/dev/null 2>&1; pacman-key --populate archlinuxarm >/dev/null 2>&1
pacman -Syu --noconfirm --needed base-devel git >/tmp/up.log 2>&1 || tail -20 /tmp/up.log
echo "RESULT pacman $(pacman -Q pacman) kernel $(pacman -Si linux-aarch64 | awk '/^Version/{print $3}') node $(pacman -Si nodejs | awk '/^Version/{print $3}')"
. /w/iso/up.lock
git clone -q "$UP_REPO" /tmp/up; git -C /tmp/up reset -q --hard "$UP_COMMIT"
git clone -q --depth 1 https://github.com/calledtoconstruct/up-pkgs.git /tmp/up-pkgs
export UP_ROOT=/tmp/up
cd /tmp/up
UP_ALL=$(bash -c 'source configs/scripts/package-groups.sh >/dev/null 2>&1; echo $BOOTSTRAP_PACKAGES $ESSENTIAL_PACKAGES $SYSTEM_PACKAGES $SHELL_TOOLS $COSMETIC_PACKAGES')
MODC="nodejs npm git openssl bubblewrap x11vnc python-gobject webkit2gtk-4.1 qemu-base qemu-system-aarch64 edk2-aarch64 qemu-hw-display-virtio-gpu qemu-hw-display-virtio-gpu-pci libvirt passt libisoburn podman docker-compose btrfs-progs smartmontools ndctl hdparm samba rsync openssh tmux"
ISO="archiso mkinitcpio-archiso arch-install-scripts squashfs-tools erofs-utils grub efibootmgr dosfstools mtools gptfdisk parted reflector"
for set in UP_ALL MODC ISO; do
	miss=""
	for p in ${!set}; do pacman -Sp --print-format '%n' "$p" >/dev/null 2>&1 || miss="$miss $p"; done
	echo "RESULT missing from $set:${miss:- nothing}"
done
curl -sS -o /tmp/x.db -w 'RESULT xlibre aarch64 repo: %{http_code}\n' https://packages.xlibre.net/arch/stable/aarch64/xlibre-stable.db
[ -s /tmp/x.db ] && bsdtar tf /tmp/x.db 2>/dev/null | grep '/$' | tr '\n' ' ' | cut -c1-900
echo
useradd -m b; echo 'b ALL=(ALL) NOPASSWD: ALL' >/etc/sudoers.d/b
sed -i "s/^arch=('x86_64')/arch=('x86_64' 'aarch64')/" /tmp/up-pkgs/pkgbuilds/*/PKGBUILD
chown -R b /tmp/up-pkgs
for d in /tmp/up-pkgs/pkgbuilds/*; do
	n=$(basename "$d")
	if (cd "$d" && runuser -u b -- makepkg -sfC --noconfirm >"/tmp/$n.log" 2>&1); then echo "RESULT built $n: $(ls "$d"/*.pkg.tar* | xargs -n1 basename | tr '\n' ' ')"; else echo "RESULT FAILED $n"; tail -25 "/tmp/$n.log"; fi
done
