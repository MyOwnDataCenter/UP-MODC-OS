#!/usr/bin/env bash
# Inside an Arch Linux ARM container, as root: the tools iso/build.sh needs, and Joe's packages for ARM.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/archiso.lock"
grep -q '^DisableSandbox' /etc/pacman.conf || sed -i '/^\[options\]/a DisableSandbox' /etc/pacman.conf
pacman-key --init
pacman-key --populate archlinuxarm
pacman -Syu --noconfirm --needed base-devel git arch-install-scripts squashfs-tools dosfstools mtools libisoburn grub e2fsprogs erofs-utils
git clone -q "$ARCHISO_REPO" /opt/archiso
git -C /opt/archiso reset -q --hard "$ARCHISO_COMMIT"

# Joe publishes x86_64 packages only. These are his recipes, built for ARM.
git clone -q --depth 1 https://github.com/calledtoconstruct/up-pkgs.git /tmp/up-pkgs
sed -i "s/^arch=('x86_64')/arch=('x86_64' 'aarch64')/" /tmp/up-pkgs/pkgbuilds/*/PKGBUILD
id builder >/dev/null 2>&1 || useradd -m builder
echo 'builder ALL=(ALL) NOPASSWD: ALL' >/etc/sudoers.d/builder
chown -R builder /tmp/up-pkgs
mkdir -p /opt/up-pkgs
for dir in /tmp/up-pkgs/pkgbuilds/*/; do
	(cd "$dir" && runuser -u builder -- env PKGEXT=.pkg.tar.zst makepkg -sfC --noconfirm)
	find "$dir" -maxdepth 1 -name '*.pkg.tar.zst' ! -name '*-debug-*' -exec cp {} /opt/up-pkgs/ \;
done
repo-add /opt/up-pkgs/up-pkgs.db.tar.gz /opt/up-pkgs/*.pkg.tar.zst
ls -l /opt/up-pkgs
