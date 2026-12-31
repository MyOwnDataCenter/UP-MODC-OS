# Status

Updated December 30, 2026.

## Works

- **Intel and AMD ISO:** passed its virtual machine tests (UEFI, BIOS, and the one-line install on a computer that has
  Up). Public test release: [test-1.0.1C](https://github.com/MyOwnDataCenter/UP-MODC-OS/releases/tag/test-1.0.1C).
- **On Up Linux:** Get Apps (Arch, Flathub, AUR, AppImage and downloaded files), keyboard mode and mouse mode. Tested in
  a virtual machine.
- **ARM ISO for a virtual machine on an Apple M-series Mac:** branch `arm64`. Passed all 31 checks in an emulated ARM
  machine ([run 52884594108](https://github.com/MyOwnDataCenter/UP-MODC-OS/actions/runs/52884594108)). Not released.

## Not tried yet

- A real computer, a real Mac, Wi-Fi, virtual machines inside MODC, storage pools, Tailscale.

## Waiting on Up (Joe)

- ARM packages in `up-pkgs`, and the changes in `iso/arm/up.patch` (branch `arm64`). Until then `up-update` does not work on ARM.
- Seven small fixes, handed over as patches that apply to Up 0.6.9: a passphrase in a log, migrations, old update
  snapshots, updates that stop on a package error, the ISO builder on a non-Arch ISO, changed shortcuts that i3 refused,
  and the missing `glxinfo` that left windows half painted in a virtual machine.

## Next

- Up 0.6.9 (December 31) in the ISO. It deletes the password file that MODC's account is made from, so
  `iso/target/900-modc.sh` has to change first. The ISO stays on 0.6.8 until then; `up-update` brings 0.6.9.
- Installing Linux apps from the web app, not only on the computer itself.
- Bring version 1.0.1D to the `arm64` branch, and build that ISO again.
