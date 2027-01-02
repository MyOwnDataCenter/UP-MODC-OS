#!/usr/bin/env bash
# Builds the installer ISO: Up Linux with My Own Data Center already in it.
# Runs on Arch as root, with archiso and git installed. The repository's GitHub workflow does that.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
work=${WORK:-/tmp/up-modc-iso}
out=${OUT:-$root/release}
arch=$(uname -m)
name=up-modc-server
archiso=/usr/share/archiso
mkarchiso=mkarchiso
if [ "$arch" = aarch64 ]; then
	# iso/arm/prepare.sh put these there.
	name=up-modc-server-arm64
	archiso=/opt/archiso
	mkarchiso=/opt/archiso/archiso/mkarchiso
fi
[ -d "$archiso/configs/releng" ] || { echo "Install archiso first (pacman -S archiso)" >&2; exit 1; }
# shellcheck source=up.lock
. "$here/up.lock"

rm -rf "$work"
mkdir -p "$work" "$out"
P="$work/profile"
cp -r "$archiso/configs/releng" "$P"
modc_version=$(sed -n 's/^[[:space:]]*"version": "\([^"]*\)".*/\1/p' "$root/package.json" | head -1)

# --- Up, exactly as Joe publishes it. It keeps its git history so up-update works afterwards.
tree="$P/airootfs/usr/local/share/up-modc/up"
mkdir -p "$(dirname "$tree")"
git clone --quiet --branch "$UP_BRANCH" "$UP_REPO" "$tree"
git -C "$tree" merge-base --is-ancestor "$UP_COMMIT" "origin/$UP_BRANCH" || { echo "Up commit $UP_COMMIT is not on $UP_BRANCH" >&2; exit 1; }
git -C "$tree" reset --quiet --hard "$UP_COMMIT"
up_version=$(tr -d '[:space:]' <"$tree/version")
for f in install-unattended.sh bootstrap.sh setup.sh configs/scripts/state-utils.sh; do
	[ -f "$tree/$f" ] || { echo "Up no longer has $f, which this ISO needs" >&2; exit 1; }
done
grep -q 'migrations/\*\.sh' "$tree/setup.sh" || { echo "Up's setup.sh no longer runs migrations, which is where MODC is added" >&2; exit 1; }

# --- MODC rides along as one more step at the end of Up's setup.
install -Dm755 "$here/target/900-modc.sh" "$tree/migrations/900-modc.sh"
install -d "$tree/up-modc"
install -m755 "$here/target/first-start" "$here/target/welcome" "$tree/up-modc/"
install -m644 "$here/target/up-modc-setup.service" "$tree/up-modc/"
cp -r "$here/target/server" "$tree/up-modc/server"
printf '/migrations/900-modc.sh\n/up-modc/\n' >>"$tree/.git/info/exclude"
[ -z "$(git -C "$tree" status --porcelain)" ] || { echo "Up's files were changed:" >&2; git -C "$tree" status --short >&2; exit 1; }
git -c safe.directory='*' clone --quiet --depth 1 "file://$root" "$tree/up-modc/source"

# --- The live system
printf 'UP_MODC_UP_VERSION=%s\nUP_MODC_MODC_VERSION=%s\n' "$up_version" "$modc_version" >"$P/airootfs/usr/local/share/up-modc/versions"
install -Dm755 "$here/live/up-modc-install" "$P/airootfs/usr/local/bin/up-modc-install"
install -Dm755 "$here/live/installer" "$P/airootfs/usr/local/share/up-modc/installer"
cp -r "$here/live/fast" "$P/airootfs/usr/local/share/up-modc/fast"
install -Dm755 "$here/live/hand-over-password" "$P/airootfs/usr/local/bin/hand-over-password"
echo 'file_permissions["/usr/local/bin/up-modc-install"]="0:0:755"' >>"$P/profiledef.sh"
echo 'file_permissions["/usr/local/bin/hand-over-password"]="0:0:755"' >>"$P/profiledef.sh"
# mkarchiso gives every file mode 644 unless it is listed, so the scripts are listed.
(cd "$P/airootfs" && find usr/local/share/up-modc -type f -perm /111 -not -path '*/.git/*' -not -path '*/up-modc/source/*' -printf 'file_permissions["/%p"]="0:0:755"\n') >>"$P/profiledef.sh"
# Only what it takes to start and install. Most of it is in the systems too, and is then on the ISO once.
cat >"$P/packages.x86_64" <<'EOF'
amd-ucode
arch-install-scripts
base
cryptsetup
dosfstools
e2fsprogs
edk2-shell
efibootmgr
gptfdisk
intel-ucode
iwd
less
linux
linux-firmware
memtest86+
memtest86+-efi
mkinitcpio
mkinitcpio-archiso
nano
nvme-cli
openssh
parted
pciutils
python
qemu-guest-agent
squashfs-tools
sudo
syslinux
usbutils
wireless-regdb
zsh
EOF
packages="$P/packages.$arch"
if [ "$arch" = aarch64 ]; then
	# The same list, without what Arch Linux ARM does not have.
	while read -r pkg; do
		case "$pkg" in '' | '#'* | linux | syslinux | archinstall | *-ucode | memtest86* | edk2-shell | refind) continue ;; esac
		if pacman -Sp --print-format %n "$pkg" >/dev/null 2>&1; then echo "$pkg"; else echo "Not for ARM: $pkg" >&2; fi
	done <"$P/packages.x86_64" >"$packages"
	printf "%s\n" linux-aarch64 archlinuxarm-keyring >>"$packages"
	rm "$P/packages.x86_64"
	cp /etc/pacman.conf "$P/pacman.conf"
	rm -f "$P/airootfs/etc/pacman.d/hooks/uncomment-mirrors.hook"
	# The menu and mkarchiso look for the name Arch gives its kernel.
	install -Dm755 "$tree/configs/pacman/up-arm-kernel" "$P/airootfs/usr/local/lib/up/arm-kernel"
	echo 'file_permissions["/usr/local/lib/up/arm-kernel"]="0:0:755"' >>"$P/profiledef.sh"
	cp "$tree/configs/pacman/up-arm-kernel.hook" "$P/airootfs/etc/pacman.d/hooks/95-up-arm-kernel.hook"
	sed -i -e "s/^bootmodes=.*/bootmodes=('uefi.systemd-boot')/" -e "/^ *'uefi.systemd-boot')$/d" "$P/profiledef.sh"
	{
		echo 'arch="aarch64"'
		# Arch Linux ARM's kernel cannot read squashfs made with xz's extra filters for x86 and arm64 code.
		echo "airootfs_image_tool_options=('-comp' 'xz' '-b' '1M' '-Xdict-size' '1M')"
		# Show the start-up on the screen, not only on a serial port that a Mac's virtual machine may not have.
		echo 'kernel_params_aarch64="${kernel_params_aarch64:-} console=tty0"'
	} >>"$P/profiledef.sh"
	sed -i 's/ memdisk / /' "$P/airootfs/etc/mkinitcpio.conf.d/archiso.conf"
fi
for pkg in git; do grep -qx "$pkg" "$packages" || echo "$pkg" >>"$packages"; done
cat >>"$P/airootfs/root/.zlogin" <<'EOF'

if [[ $(tty) == /dev/tty1 && ! -e /tmp/up-modc-started ]]; then
	touch /tmp/up-modc-started
	/usr/local/bin/up-modc-install
fi
EOF

# --- Names
sed -i \
	-e 's/^iso_name=.*/iso_name="up-modc-server"/' \
	-e 's/^iso_label=.*/iso_label="UP_MODC_$(date --date="@${SOURCE_DATE_EPOCH:-$(date +%s)}" +%Y%m)"/' \
	-e 's|^iso_publisher=.*|iso_publisher="My Own Data Center <https://github.com/MyOwnDataCenter/UP-MODC-OS>"|' \
	-e 's/^iso_application=.*/iso_application="Up MODC Server installer"/' \
	"$P/profiledef.sh"
grep -rlE 'Arch Linux' "$P/efiboot" "$P/syslinux" "$P/grub" 2>/dev/null | while read -r f; do
	sed -i -e 's/Arch Linux install medium/Install Up MODC Server/g' -e 's/Arch Linux/Up MODC Server/g' "$f"
done

# The menu is for the few who need it. Everyone else waits for it.
sed -i 's/^timeout .*/timeout 3/' "$P/efiboot/loader/loader.conf"
sed -i 's/^TIMEOUT .*/TIMEOUT 30/' "$P"/syslinux/*.cfg
# Starting over the network would put every network driver in the start-up image, and that is on the ISO twice.
sed -i 's/ archiso_pxe_[a-z]*//g' "$P/airootfs/etc/mkinitcpio.conf.d/archiso.conf"

# --- The systems that are installed, complete, in the same image as the live one. Files that are in more than one
# of them are kept once.
conf="$work/pacman.conf"
cp "$P/pacman.conf" "$conf"
trust() { # KEY_FILE
	pacman-key --add "$1"
	pacman-key --lsign-key "$(gpg --show-keys --with-colons "$1" 2>/dev/null | awk -F: '/^fpr:/ { print $10; exit }')"
}
if [ "$arch" = x86_64 ]; then
	trust "$tree/configs/keys/xlibre-archlinux.asc"
	printf '\n[xlibre-stable]\nServer = https://packages.xlibre.net/arch/stable/$arch\nSigLevel = Required DatabaseOptional\n' >>"$conf"
fi
trust "$tree/configs/keys/up-pkgs.asc"
printf '\n[up-pkgs]\nServer = https://github.com/calledtoconstruct/up-pkgs/releases/download/$arch\nSigLevel = Required\n' >>"$conf"
export UP_MODC_SYSTEMS="$work/systems"
for edition in desktop server; do "$here/system/make-system.sh" "$edition" "$UP_MODC_SYSTEMS/$edition" "$tree" "$conf"; done
# The same kernel, so the same start-up image does for both, and is on the ISO once.
if cmp -s "$UP_MODC_SYSTEMS"/{desktop,server}/boot/vmlinuz-linux || [ "$arch" = aarch64 ]; then cp "$UP_MODC_SYSTEMS"/{desktop,server}/boot/initramfs-linux.img; fi
ls -l "$UP_MODC_SYSTEMS"/*/boot
# mkarchiso packs its folder with mksquashfs. The one in front of it puts the systems in that folder first.
PATH="$here/system/bin:$PATH" "$mkarchiso" -v -r -w "$work/build" -o "$work/out" "$P"
iso=$(ls "$work"/out/*.iso | head -1)
mv "$iso" "$out/$name.iso"
(cd "$out" && sha256sum "$name.iso" >"$name.iso.sha256")
printf 'Up Linux %s (%s)\nMODC %s (%s)\n' "$up_version" "$UP_COMMIT" "$modc_version" "$(git -c safe.directory='*' -C "$root" rev-parse HEAD)" | tee "$out/versions.txt"
ls -l "$out"
# GitHub's releases take files up to 2 GiB.
[ "$(stat -c %s "$out/$name.iso")" -lt 2147483648 ] || { echo "The ISO is too large to publish" >&2; exit 1; }
