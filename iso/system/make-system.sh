#!/usr/bin/env bash
# Puts a complete system in a folder, with every package Up and MODC need, so that installing is a copy.
# Up's own setup still runs on the copy and finds its packages there. Runs on Arch as root, from build.sh.
#   make-system.sh desktop|server FOLDER UP_TREE PACMAN_CONF
set -euo pipefail
edition=$1 dir=$2 up=$3 conf=$4
here=$(cd "$(dirname "$0")/.." && pwd)
arch=$(uname -m)
in_system() { arch-chroot "$dir" "$@"; }

# Up's own lists, so a package Joe adds is here with the next build.
lists=$(bash -c 'set -eu; . "$1/configs/scripts/package-groups.sh"; echo "$BOOTSTRAP_PACKAGES"; echo; echo "$ESSENTIAL_PACKAGES $SYSTEM_PACKAGES $SHELL_TOOLS $COSMETIC_PACKAGES $UP_PACKAGES"' _ "$up")
packages=$(head -n 1 <<<"$lists")
if [ "$edition" = desktop ]; then
	more=$(tail -n +2 <<<"$lists" | tr -d '\\')
	# As setup.sh does where XLibre has no packages.
	[ "$arch" = x86_64 ] || more=$(sed -e 's/xlibre-xserver/xorg-server/' -e 's/xlibre-input-libinput/xf86-input-libinput/' <<<"$more")
	# The drivers of every maker but NVIDIA, whose own are large and only needed with such a card.
	packages="$packages $more mesa vulkan-virtio cryptsetup openssh"
	[ "$arch" != x86_64 ] || packages="$packages vulkan-intel vulkan-radeon"
else
	packages="$packages $(sed -n '/^packages="/,/"$/p' "$here/target/server/setup.sh" | tr -d '"' | sed 's/^packages=//')"
fi
packages="$packages qemu-guest-agent"
[ "$arch" != x86_64 ] || packages="$packages intel-ucode amd-ucode"
mkdir -p "$dir"
# shellcheck disable=SC2086
pacstrap -C "$conf" -c -G "$dir" $packages

# MODC's own packages, asked of its installer, and the parts it gets from npm.
mkdir -p "$dir/etc/modc" "$dir/usr/local/share/up/bin"
if [ "$edition" = server ]; then echo server >"$dir/etc/modc/edition"; else touch "$dir/usr/local/share/up/bin/up-update"; fi
in_system useradd -m builder
git -c safe.directory='*' clone --quiet --depth 1 "file://$(cd "$here/.." && pwd)" "$dir/home/builder/source"
in_system chown -R builder:builder /home/builder/source
as_builder() { in_system runuser -u builder -- env -i LANG=C.UTF-8 HOME=/home/builder USER=builder LOGNAME=builder SHELL=/bin/bash PATH=/usr/local/bin:/usr/bin "$@"; }
need=$(as_builder bash /home/builder/source/install.sh --packages)
echo "MODC needs: ${need//$'\n'/ }"
# shellcheck disable=SC2086
[ -z "$need" ] || pacstrap -C "$conf" -c -G "$dir" $need
missing=$(as_builder bash /home/builder/source/install.sh --packages)
[ -z "$missing" ] || { echo "Still missing for MODC: $missing" >&2; exit 1; }
as_builder node /home/builder/source/scripts/deps.mjs
ready=$dir/usr/local/share/up-modc/ready
mkdir -p "$ready"
mv "$dir/home/builder/source/node_modules" "$ready/node_modules"
in_system userdel -r builder 2>/dev/null || true
rm -rf "$dir/home/builder" "$dir/etc/modc" "$dir/usr/local/share/up"

if [ "$edition" = desktop ]; then
	# What Up's setup would clone. It leaves both alone when they are there.
	git clone --quiet --depth 1 https://github.com/LazyVim/starter "$dir/etc/skel/.config/nvim"
	rm -rf "$dir/etc/skel/.config/nvim/.git"
	git clone --quiet --depth 1 https://github.com/calledtoconstruct/up-plugins "$dir/usr/local/share/up-plugins"
	# These bring older systems the packages that are in this one from the start.
	mkdir -p "$dir/var/lib/up/migrations"
	for done in 001-install-cliamp 004-install-upquick 005-desktop-extras 006-upgrade-defaults 007-night-light-clipboard 008-gpu-drivers; do
		[ ! -f "$up/migrations/$done.sh" ] || touch "$dir/var/lib/up/migrations/$done.done"
	done
fi

# The start-up image made here fits any computer, not the one that builds. The first kernel update makes one that
# fits that computer.
kernel=$(basename "$(ls -d "$dir"/usr/lib/modules/*/ | head -n 1)")
rm -f "$dir"/boot/initramfs*
in_system mkinitcpio -k "$kernel" -g /boot/initramfs-linux.img -S autodetect,kms
[ -s "$dir/boot/initramfs-linux.img" ]

# Nothing that should be each computer's own.
rm -rf "$dir"/etc/pacman.d/gnupg "$dir"/etc/ssh/ssh_host_* "$dir"/var/lib/systemd/random-seed "$dir"/var/cache/pacman/pkg/* "$dir"/var/log/* "$dir"/tmp/* "$dir"/root/.[a-z]* "$dir/etc/machine-id" "$dir/var/lib/dbus/machine-id"
mkdir -p "$dir/var/log/journal"
in_system pacman -Q >"$dir/usr/local/share/up-modc/ready/packages"
du -sh "$dir" | sed "s|$dir|The $edition system|"
