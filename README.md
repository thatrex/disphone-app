<h1>
    <a href="https://disphone.com">
        <img src="https://raw.githubusercontent.com/ThatRex/DisPhone.com/master/static/favicons/favicon-32.png" alt="DisPhone" width=24>
        DisPhone.com
    </a>
</h1>

A fun feature full phone right in your browser. Dial on desktop, mobile and in Discord voice chat.
[Find out more on the wiki!](http://wiki.disphone.com)

## Local setup

Use Node.js 24 or newer and pnpm. Run `pnpm install --frozen-lockfile` and
`pnpm dev`, then open the local HTTPS URL in a browser with microphone access
and [WebRTC encoded transforms](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpScriptTransform).

1. Under **Settings → Softphone**, enter the PBX server, username and password.
   The WebSocket defaults to `wss://<host>:8089/ws`. Use Expert Settings to change it.
2. Under **Settings → Discord Dialer**, enter the user ID to follow and the
   dialer bot's token. The bot needs permission to view, connect and speak in
   the voice channel. [Discord prohibits automating regular accounts](https://support.discord.com/hc/en-us/articles/115002192352).
3. Refresh, check that the profile says **Registered**, then enable the
   Discord Dialer button. A flashing button means waiting or connecting.
   Once it stays blue, dial the PBX extension.

The app saves profiles, including credentials, in this browser's local storage.
Settings exports also contain secrets. Keep them private. The app does not load
credentials from environment files into the client bundle.

Discord voice uses [DAVE](https://daveprotocol.com/) through the local
[libdave WebAssembly build](vendor/libdave/README.md). The browser decrypts
Discord audio before routing it to the PBX. DAVE covers only the Discord leg.

Run `pnpm test` for offline MLS, audio and voice gateway tests, `pnpm check`
for type checking and `pnpm build` for the production bundle.
