# Samepaste

Paste on one device, use it on all of them. Text, photos and files, between a Windows PC, Android and iPhone.

<img src="docs/pc.png" height="380" alt="The page on the PC"> <img src="docs/android.png" height="380" alt="The Android app"> <img src="docs/iphone.png" height="380" alt="The iPhone page in a phone-size browser window">

From left to right: the page on the PC, the Android app, and the iPhone page from the optional cloud, in a phone-size browser window. The items are made up.

- **PC**: a small server with a page in your browser. It keeps everything.
- **Android**: an app. It also shows up in the Share menu of other apps.
- **iPhone**: a web page you add to the Home Screen.

At home the PC and the phones talk over Wi-Fi, without an account. If you also want to sync when the PC is off or you are somewhere else, you can set up your own small cloud on the free plan of Cloudflare. That part is optional and needs a few commands.

## Install

Get both files from the [Releases page](https://github.com/takiahmed24/samepaste/releases/latest).

### Windows PC

1. Download `samepaste-<version>-windows.zip`. You do not need to install Node, it is inside.
2. Before you unzip it: right-click the zip, choose **Properties**, tick **Unblock** and press OK. Windows may warn about downloaded `.bat` files or block them. If there is no Unblock box, go on.
3. Unzip the whole folder and double-click `Samepaste.bat`. A window opens and stays open, and the page opens in your browser. Close the window to stop.
4. If Windows asks about the firewall, allow it for private networks. Without that, your phone cannot reach the PC.

To start it when you sign in to Windows, double-click `Start with Windows.bat`. This is optional. Run it again to turn it off.

Your items are in `%LOCALAPPDATA%\Samepaste`, not in the unzipped folder. To update, close Samepaste, unzip the new version and start that one. Your items stay.

### Android

Needs Android 7 or newer.

1. Download `samepaste-<version>.apk` on the phone and open it. Android asks you to allow installing apps from your browser.
2. On the PC page press **Devices**, then **Add a device**.
3. Open the app on the same Wi-Fi, pick your PC and type the 6 numbers.

If you have version 0.2.0: uninstall it first, then install the new one and add the phone again. This is needed once, because the app now has its own signing key. Open the old app in sync before you do this: anything it has not sent yet is lost.

### iPhone

1. On the PC page press **Devices**, then **Add a device**.
2. Scan the QR code with the camera. The page opens in Safari.
3. Tap Share, then **Add to Home Screen**.
4. Open Samepaste from the Home Screen and type the 6 numbers.

This way the iPhone syncs on the same Wi-Fi while the PC is on.

## Limits

- Wi-Fi traffic is plain HTTP. A stranger on your network cannot connect without a code, but could read what passes by. Use it on a network you trust.
- The phones sync while Samepaste is open, and catch up when you open it again. Nothing is copied to the clipboard by itself.
- Files over 25 MB skip the cloud. Android gets them from the PC on the same Wi-Fi.
- The PC side is made for Windows. There is no Mac or Linux download.

## Set up the cloud (optional)

You need your own free Cloudflare account, [Node](https://nodejs.org) 22.13 or newer, and the source code of this project (**Code**, then **Download ZIP**, or `git clone`).

Items are encrypted on the device (AES-256-GCM) before they go to the cloud. The key is made on the PC and handed to a new device through a one-time code, so the cloud never has a key that opens them.

Open PowerShell in the source folder. If you use the Windows download, first point the commands at its items. Keep the same PowerShell window for all steps:

```powershell
$env:SAMEPASTE_DATA = "$env:LOCALAPPDATA\Samepaste"
```

Skip that line if you run Samepaste from the source. Then:

```powershell
cd cloud
npm install
npx wrangler deploy
node ../server/cloud.mjs setup https://<address from the deploy>
node ../server/cloud.mjs sign-key | npx wrangler secret put SIGN_KEY
```

If PowerShell says that running scripts is disabled, write `npm.cmd` and `npx.cmd` instead of `npm` and `npx`.

Close Samepaste and start it again. **Add a device** now also shows a QR code that works from anywhere. A phone you added before has to be added once more with that code. On an iPhone this opens a new page, so add that one to the Home Screen too.

The keys are in `cloud.json`, next to your items. Keep that file private, and do not lose it: without it every device has to be added again.

## For developers

### Run the PC side from the source

Needs Node 22.13 or newer.

```
npm install
npm start
```

Or double-click `start.bat`. The page is at `http://localhost:4747`. Items are in `data/`, or in the folder that `SAMEPASTE_DATA` names.

### Make the Windows zip

```
npm run windows
```

This downloads Node, checks its checksum and writes `dist/samepaste-<version>-windows.zip`. Run it on Windows.

### Build the Android app

Needs Flutter.

```
cd app
flutter build apk --release
```

To let people join your cloud with the code alone, add `--dart-define=SAMEPASTE_CLOUD=https://<address of your cloud>`. Without it they use the QR code or the link.

To sign with your own key, make `app/android/key.properties`:

```
storeFile=C:/path/to/your.jks
storePassword=...
keyAlias=...
keyPassword=...
```

Without that file the debug key is used. An app signed with another key does not install over the one from the Releases page.

### Tests

```
npm test
cd cloud
npm install
npm test
cd ../app
flutter test
```

The page tests need Chrome.

After changing a file in `cloud/web`, run `npm run stamp` in `cloud/` before you deploy, so devices load the new page.

## License

[MIT](LICENSE)
