# Samepaste

Paste on one device, use it on all of them. Text, photos and files, between a Windows PC, Android and iPhone.

## How it works

- **PC**: a small Node server with a page at `http://localhost:4747`. It keeps everything.
- **Android**: a Flutter app. It also shows up in the Share menu of other apps.
- **iPhone**: a web page you add to the Home Screen.

At home the PC and the phones talk over Wi-Fi. When the PC is off, or you are somewhere else, they sync through a small Cloudflare Worker that fits the free plan. The PC catches up the next time it is on.

Items are encrypted on the device (AES-256-GCM) before they go to the Worker. The key is made on the PC and handed to a new device through a one-time code, so the Worker never has a key that opens them.

## Run it on the PC

Needs Node 22.13 or newer.

```
npm install
npm start
```

Or double-click `start.bat`. This is enough for syncing on the same Wi-Fi: open the page, press **Devices**, then **Add a device**.

## Set up the cloud (optional)

Needs a free Cloudflare account.

```
cd cloud
npm install
npx wrangler deploy
node ../server/cloud.mjs setup https://<address from the deploy>
node ../server/cloud.mjs sign-key | npx wrangler secret put SIGN_KEY
```

Restart the server. **Add a device** now also shows a code that works from anywhere.

After changing a file in `cloud/web`, run `npm run stamp` in `cloud/` before you deploy, so devices load the new page.

## Build the Android app

```
cd app
flutter build apk --release --dart-define=SAMEPASTE_CLOUD=https://<address of your cloud>
```

It is signed with the debug key. Add your own key if you want to publish it.

## Tests

```
npm test
cd cloud && npm test
cd app && flutter test
```

The page tests need Chrome.

## Limits

- Files over 25 MB skip the cloud. Android gets them from the PC on the same Wi-Fi.
- Wi-Fi traffic is plain HTTP. A stranger on your network cannot connect without a code, but could read what passes by.
- The phones sync while Samepaste is open, and catch up when you open it again.
- `data/cloud.json` holds the keys. Keep it private, and do not lose it: without it every device has to be added again.
