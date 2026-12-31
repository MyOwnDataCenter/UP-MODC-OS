# Status

Updated December 30, 2026.

## Works

- **Intel and AMD ISO:** passed its virtual machine tests (UEFI, BIOS, and the one-line install on a computer that has
  Up). Public test release: [test-1.0.1C](https://github.com/MyOwnDataCenter/UP-MODC-OS/releases/tag/test-1.0.1C).
- **ARM ISO for a virtual machine on an Apple M-series Mac:** branch `arm64`. Passed all 31 checks in an emulated ARM
  machine ([run 52884594108](https://github.com/MyOwnDataCenter/UP-MODC-OS/actions/runs/52884594108)). Not released.

## Not tried yet

- A real computer, a real Mac, Wi-Fi, virtual machines inside MODC, storage pools, Tailscale.

## Waiting on Up (Joe)

- ARM packages in `up-pkgs`, and the changes in `iso/arm/up.patch` (branch `arm64`). Until then `up-update` does not work on ARM.
- Seven fixes, handed over as patches: a passwordless root helper for the login screen, a passphrase in a log, migrations
  that stop or are not logged, old update snapshots, updates that stop on a package error, the ISO builder on a non-Arch
  ISO, and changed shortcuts that i3 refused.

## Next

- Installing Linux apps from the web app, not only on the computer itself.
- Bring version 1.0.1D to the `arm64` branch, and build that ISO again.
