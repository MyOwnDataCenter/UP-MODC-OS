#!/usr/bin/env bash
# Builds the installer ISO: Up Linux with My Own Data Center already in it.
# Runs on Arch as root, with archiso and git installed. The repository's GitHub workflow does that.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
work=${WORK:-/tmp/up-modc-iso}
out=${OUT:-$root/release}
[ -d /usr/share/archiso/configs/releng ] || { echo "Install archiso first (pacman -S archiso)" >&2; exit 1; }
# shellcheck source=up.lock
. "$here/up.lock"

rm -rf "$work"
mkdir -p "$work" "$out"
P="$work/profile"
cp -r /usr/share/archiso/configs/releng "$P"
modc_version=$(sed -n 's/^[[:space:]]*"version": "\([^"]*\)".*/\1/p' "$root/package.json" | head -1)

# --- Up, exactly as Joe publishes it. It keeps its git history so up-update works afterwards.
tree="$P/airootfs/usr/local/share/up-modc/up"
mkdir -p "$(dirname "$tree")"
git clone --quiet --branch "$UP_BRANCH" "$UP_REPO" "$tree"
git -C "$tree" merge-base --is-ancestor "$UP_COMMIT" "origin/$UP_BRANCH" || { echo "Up commit $UP_COMMIT is not on $UP_BRANCH" >&2; exit 1; }
git -C "$tree" reset --quiet --hard "$UP_COMMIT"
up_version=$(tr -d '[:space:]' <"$tree/version")
for f in install.sh install-unattended.sh bootstrap.sh setup.sh configs/scripts/state-utils.sh; do
	[ -f "$tree/$f" ] || { echo "Up no longer has $f, which this ISO needs" >&2; exit 1; }
done
grep -q 'migrations/\*\.sh' "$tree/setup.sh" || { echo "Up's setup.sh no longer runs migrations, which is where MODC is added" >&2; exit 1; }

# Up 0.6.9 installs an encrypted disk that never starts. Until Up has this fix, the installer here has it.
# 900-modc.sh puts Joe's own files back when the install is done, so up-update goes on as usual.
if ! grep -q 'sd-encrypt' "$tree/configs/scripts/disk-encrypt.sh"; then
	git -C "$tree" -c user.name=MODC -c user.email=modc@localhost am --quiet "$here/up-encrypted-disk.patch"
fi

# --- MODC rides along as one more step at the end of Up's setup.
install -Dm755 "$here/target/900-modc.sh" "$tree/migrations/900-modc.sh"
install -d "$tree/up-modc"
install -m755 "$here/target/first-start" "$here/target/welcome" "$tree/up-modc/"
install -m644 "$here/target/up-modc-setup.service" "$tree/up-modc/"
cp -r "$here/target/server" "$tree/up-modc/server"
# The server edition changes a few words in Up's installer when it starts. Better to find out here that they moved.
cp -r "$tree" "$work/try-server"
"$work/try-server/up-modc/server/prepare-installer" "$work/try-server" server
rm -rf "$work/try-server"
printf '/migrations/900-modc.sh\n/up-modc/\n' >>"$tree/.git/info/exclude"
[ -z "$(git -C "$tree" status --porcelain)" ] || { echo "Up's files were changed:" >&2; git -C "$tree" status --short >&2; exit 1; }
git -c safe.directory='*' clone --quiet --depth 1 "file://$root" "$tree/up-modc/source"
printf '%s\n' "$UP_COMMIT" >"$tree/up-modc/up-commit"

# --- The live system
printf 'UP_MODC_UP_VERSION=%s\nUP_MODC_MODC_VERSION=%s\n' "$up_version" "$modc_version" >"$P/airootfs/usr/local/share/up-modc/versions"
install -Dm755 "$here/live/up-modc-install" "$P/airootfs/usr/local/bin/up-modc-install"
install -Dm755 "$here/live/hand-over-password" "$P/airootfs/usr/local/bin/hand-over-password"
echo 'file_permissions["/usr/local/bin/up-modc-install"]="0:0:755"' >>"$P/profiledef.sh"
echo 'file_permissions["/usr/local/bin/hand-over-password"]="0:0:755"' >>"$P/profiledef.sh"
# mkarchiso gives every file mode 644 unless it is listed, so the scripts are listed.
(cd "$P/airootfs" && find usr/local/share/up-modc -type f -perm /111 -not -path '*/.git/*' -not -path '*/up-modc/source/*' -printf 'file_permissions["/%p"]="0:0:755"\n') >>"$P/profiledef.sh"
for pkg in git gptfdisk tmux; do grep -qx "$pkg" "$P/packages.x86_64" || echo "$pkg" >>"$P/packages.x86_64"; done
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

mkarchiso -v -r -w "$work/build" -o "$work/out" "$P"
iso=$(ls "$work"/out/*.iso | head -1)
mv "$iso" "$out/up-modc-server.iso"
(cd "$out" && sha256sum up-modc-server.iso >up-modc-server.iso.sha256)
printf 'Up Linux %s (%s)\nMODC %s (%s)\n' "$up_version" "$UP_COMMIT" "$modc_version" "$(git -c safe.directory='*' -C "$root" rev-parse HEAD)" | tee "$out/versions.txt"
ls -lh "$out"
