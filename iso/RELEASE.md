**This is a test version. Try it in a virtual machine or on a spare computer first. It erases the drive you choose.**

One ISO that installs [Up Linux](https://github.com/calledtoconstruct/up) with My Own Data Center on it: your own server, with an app store, virtual machines, files and remote desktop, in its own window and in any browser on your network.

### What you need
- A computer or virtual machine with an Intel or AMD processor (not an Apple M-series Mac)
- 4 GB of memory and a 40 GB drive or more
- Secure Boot turned off. It installs without the internet; an NVIDIA card gets its own driver only with it.

### Install it
1. Download **up-modc-server.iso** below.
2. Write it to a USB stick with [balenaEtcher](https://etcher.balena.io), or attach it to a virtual machine as its CD.
3. Start from it and answer a few questions: **Desktop** or **Server**, your user name, a password (8 characters or more), and where you are (type a few letters of your city). The name and password are also your My Own Data Center sign-in.
4. Choose **Erase the drive and install**. Encryption, another keyboard and the computer's name are under **More options**. It takes a minute or two.
5. When it says it is done, take the USB stick out and press Enter.
6. Desktop: sign in, and My Own Data Center opens by itself after a minute or so. Its status and address are in the top bar. Server: its screen shows the address to open.

In a virtual machine on another My Own Data Center, turn on **Own address on the network** when you create it. Otherwise it has the address of the computer it runs on.

### Tested, in virtual machines only
The guided install on UEFI and BIOS, signing in, remote desktop, apps from the App Store, a restart, an encrypted disk, and a server after a power cut. Not tested yet: real computers, Wi-Fi, virtual machines inside it, storage pools and Tailscale.

Known problem: `up-update` refuses to update until the newest commit in Up's own repository is signed.

### Tell us how it went
Open an [issue](https://github.com/MyOwnDataCenter/UP-MODC-OS/issues) with what you installed it on, what you did and what you saw. A photo of the screen helps.
