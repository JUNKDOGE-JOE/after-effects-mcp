# Install ae-mcp

This release uses the installed CEP panel as the MCP service. Install the ZXP,
open the panel in After Effects, then choose one of the two
supported client connections.

The CEP manifest targets After Effects 2023 through 2027 (23.0–27.9).
See the [release notes](https://github.com/JUNKDOGE-JOE/after-effects-mcp/releases/tag/v0.11.3)
for the combinations tested on real hardware. Before upgrading, close AE
and back up any manually deployed copy of the panel outside CEP scan paths.
Keep just one active copy and check any absolute stdio shim paths.

## 1. Install the After Effects assets

1. Follow the download links on the release page for the ZXP and the optional
   native plug-in — `AeMcpNative-v<version>-windows-x64.aex` on Windows,
   `AeMcpNative-v<version>-macos-arm64.plugin.zip` on macOS.
2. Install the ZXP with a supported ZXP installer. One ZXP serves both
   Windows and macOS. It bundles the OpenCode runtime for Windows (about
   60 MB); on macOS the panel uses an `opencode` found on PATH instead.
3. Only `ae_nativeExec` requires the native plug-in. To use it, close After
   Effects and install the binary for the selected host. Move any previous
   copy to a backup folder outside Adobe's plug-in scan paths first.

   On Windows, copy the file into the selected host with administrator
   rights:

   ```text
   <After Effects>\Support Files\Plug-ins\Extensions\AeMcpNative.aex
   ```

   On macOS, verify the ZIP's SHA-256 against its release checksum file.
   Extract it and place the entire `AeMcpNative.plugin` bundle in the
   per-user MediaCore directory below.

   ```text
   ~/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/ae-mcp/
   ```

   The macOS plug-in uses an ad-hoc signature and has no notarization.
   If macOS prevents loading it, the other 15 tools remain available.
4. Start After Effects and open **Window > Extensions > ae-mcp**.

The panel must remain open because it owns the local service at
`http://127.0.0.1:11488/mcp`. Verify release checksums before installing the
files you downloaded.

## 2. Claude Code

Claude Code connects directly to the panel URL:

```bash
claude mcp add --transport http ae http://127.0.0.1:11488/mcp
```

If the client was already running before the panel was installed, start a new
client session so it reloads its MCP configuration.

## 3. Stdio-only clients

Claude Desktop and other stdio-only clients use the published connector. It
requires system Node 18 or newer and forwards to the panel's `/mcp` endpoint:

```json
{
  "mcpServers": {
    "ae": {
      "command": "npx",
      "args": ["-y", "ae-mcp-jkdg"]
    }
  }
}
```

As an advanced alternative, run the dependency-free shim shipped inside the
installed extension. Point Node at that extension's `host/stdio-shim.js`:

```json
{
  "mcpServers": {
    "ae": {
      "command": "node",
      "args": ["<installed-extension>/host/stdio-shim.js"],
      "env": {
        "AE_MCP_HTTP_URL": "http://127.0.0.1:11488/mcp"
      }
    }
  }
}
```

Replace the placeholder with the installed extension's absolute directory.
Do not point a client at source files from an unrelated checkout. Both stdio
forms reach `http://127.0.0.1:11488/mcp`; the connector does not install the
After Effects extension itself.

## 4. Verify the 16-tool surface

Keep the panel open and call `ae_status` from a fresh client session. The host
must advertise all 16 tools.

| Area | Tools |
| --- | --- |
| Status | `ae_status` |
| ExtendScript and recovery | `ae_exec`, `ae_execRecover` |
| Read and visual verification | `ae_read`, `ae_previewFrame`, `ae_validateExpressions` |
| Project checkpoints | `ae_checkpoint`, `ae_revert` |
| Frozen native AEGP | `ae_nativeExec` |
| Tool Library and skills | `ae_toolSearch`, `ae_toolUse`, `ae_toolSave`, `ae_skillUse` |
| Instances and workspaces | `ae_instances`, `ae_workspace`, `ae_readJob` |

If the tool is unavailable, restart the client session after confirming that
the panel is visible. A closed panel, a different After Effects host, or a
stale client session can all make the endpoint appear unavailable.

Successful `ae_exec` and `ae_execRecover` calls capture rerunnable Tool Library
candidates. Repeated tasks can follow `ae_toolSearch` → `ae_toolUse` →
`ae_toolSave`; import/export and candidate management live on the panel's Tools
page. Persistent state defaults to `~/.ae-mcp` and can be relocated with
`AE_MCP_STATE_DIR`. See [Tool Library](TOOL_LIBRARY.md) for lifecycle, cleanup,
distribution, and developer details.

### Host PID and project ownership errors

`AE_HOST_PID_UNVERIFIED` means the panel could not identify its After Effects
process. Before starting its service, the open panel retries detection up to
three times with bounded waits. A running primary must still have a valid AE
PID before it can register. If all attempts fail, keep AE and the panel open;
use **Retry connection** in the Connection drawer to repeat detection in place.
Do not start another AE merely because this panel has not registered yet.
Closing the panel cancels further retries and does not reopen it automatically.
An external stdio client can keep its connector running and use `ae_instances`
to wait for registration, then bind and read back the project. An unavailable
panel endpoint cannot itself accept a retry command. If detection still fails,
retain the diagnostic error and report the AE version and installation path.

Closing a panel does not release a project while its AE process is still alive.
Older registry records may lack an AE PID and continue blocking the project with
`PROJECT_OCCUPIED`. Before recovering one, confirm that its AE instance has
exited and back up `instances/registry.json` under the configured state root.
Maintenance should close only the confirmed stale instance ID through the
existing `InstanceRegistry.unregister` operation. Do not clear the registry or
release a record merely because its CEP process exited.

## 5. Local development

Install the Node dependencies and build the panel:

```bash
(cd plugin/host && npm ci)
(cd plugin/panel && npm ci && npm run build)
```

Then deploy the development extension with the platform script:

```powershell
.\scripts\install-plugin-dev.ps1
```

```bash
./scripts/install-plugin-dev-macos.sh
```

The Adobe SDK is developer-supplied and must stay outside the repository. The
native input validator can be run before a native build:

```bash
node scripts/package/ae-sdk-input.mjs verify-input --platform macos-arm64
```
