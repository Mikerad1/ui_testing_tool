# UMB Desktop

UMB Desktop uses Tauri 2 and the existing Angular Studio. It starts the same Node MCP runtime used by the CLI and supports Windows x64 and Linux x64.

## Install and use

Download `umb-desktop-windows-x64.exe` or `umb-desktop-linux-x64.AppImage` from the [release page](https://github.com/Mikerad1/ui_testing_tool/releases/latest). Linux users may need to make the AppImage executable before opening it.

~~~sh
chmod +x umb-desktop-linux-x64.AppImage
./umb-desktop-linux-x64.AppImage
~~~

On first launch, open an existing project configuration or shared instance manifest, or create a project in a folder. Studio opens automatically without an app login. Playwright downloads the configured browser on first use. On Linux, the launcher can request installation of Playwright system dependencies with administrator approval. AppImage execution may require FUSE and the system WebKitGTK runtime.

Studio's dedicated operator browser starts with a fresh context. In **Record a browser flow**, an operator can opt in to remembering the normal site session for the selected project on this computer. Studio keeps that Chromium profile in a private app-data directory keyed to that project. Sign in and complete MFA in the Studio browser as usual. Only site sessions the site permits to persist can survive a restart; temporary server sessions and session-only cookies may be lost when Chromium closes. Studio does not extend expiry or use the regular browser profile or saved browser account. Site expiry and MFA policies continue to apply. This does not store or fill passwords, or share state with other projects or agent/MCP browser sessions. **Forget saved session** closes the dedicated browser and removes its saved profile. The setting is off by default.

Use **Desktop tools** in Studio to copy HTTP or stdio MCP settings, start a Playwright endpoint, watch knowledge, run CLI operations, and check for updates. The copied HTTP settings contain a bearer token. Keep them private. Stdio settings launch the installed desktop executable and connect to its running project; open the same project in Desktop first. Multiple agents may connect at once. Closing Desktop stops its MCP service and disconnects agents. Exclusive maintenance commands ask before temporarily stopping the service.

Project files, credentials, memory, and artifacts remain in their configured locations. Application authentication configured by a project still applies. If no MCP token is supplied in the project environment, Desktop generates one and stores it unencrypted in the user's application-data directory with user-restricted file permissions where supported. Protect that directory and the copied settings. Updates are checked against GitHub Releases and installed only after you choose **Install update**. Linux updates require write access to the AppImage file.

## Build from source

Install Node.js 20+, Rust, and the [Tauri system prerequisites](https://v2.tauri.app/start/prerequisites/). Windows needs the Microsoft C++ build tools and WebView2. Linux needs WebKitGTK 4.1 and the distribution's Tauri build packages.

~~~sh
npm ci
npm ci --prefix studio
npm run desktop:dev
~~~

Release packaging runs on the matching Windows or Linux x64 host. Build the private Node runtime and memory sidecar as described in [the release workflow](../.github/workflows/release.yml), then pass their extracted directories to the packaging command.

~~~sh
npm run desktop:package -- --platform linux --node-runtime /path/to/node-runtime --memory-sidecar /path/to/memory-sidecar --output /path/to/output
~~~

Use `--platform windows` on Windows. The command builds Studio, stages the production runtime, invokes Tauri, and writes the installer or AppImage and its SHA-256 checksum.
