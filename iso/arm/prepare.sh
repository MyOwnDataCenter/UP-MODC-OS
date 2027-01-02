#!/usr/bin/env bash
# Inside an Arch Linux ARM container, as root: the tools iso/build.sh needs.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/archiso.lock"
grep -q '^DisableSandbox' /etc/pacman.conf || sed -i '/^\[options\]/a DisableSandbox' /etc/pacman.conf
pacman-key --init
pacman-key --populate archlinuxarm
pacman -Syu --noconfirm --needed base-devel git arch-install-scripts squashfs-tools dosfstools mtools libisoburn grub e2fsprogs erofs-utils
git clone -q "$ARCHISO_REPO" /opt/archiso
git -C /opt/archiso reset -q --hard "$ARCHISO_COMMIT"
