# Windows transport supervisor

The Windows x64 Node relay package includes `win32-x64/transport-supervisor.exe` and its SHA-256
manifest. The daemon checks the manifest before launching the helper. Keep both files under
`m0-publish/native/win32-x64` when packaging the Node relay. Verify the artifact SHA-256 against
the manifest from the accepted source commit when assembling the release.

From an x64 Visual Studio Developer PowerShell, run the following from `m0-publish`.

```powershell
./scripts/build-transport-supervisor.ps1
```

The reference build uses MSVC 14.44.35207 (Visual Studio 2022), Windows SDK 10.0.26100.0 and
the x64 host and target. The script uses reproducible output flags and links the runtime
statically. To verify reproducibility, build again with `-OutputDirectory` set to an empty
scratch directory and compare both executable hashes. Source is GPL-3.0-or-later under the
Companion [license](../../LICENSE).

End users need the packaged executable, Windows x64 with creation-time Job Object assignment,
Node.js and GitHub CLI. The supervisor runs as the current user. It needs no compiler, SDK,
administrator privileges or separately installed service. Failure to establish containment or
confirm job cleanup closes the transport. An unexpected supervisor exit also closes the
transport. The operating system kills the job on closure of its sole job handle, and the
supervisor monitors the controlling daemon with a process handle and the control pipe.

One-shot synchronous CLIs use a per-call timeout and request termination of the direct process
through Node. The synchronous path has no Job Object or process-tree confirmation and does not
provide the daemon heartbeat. Async non-Windows execution also has direct-child termination
only. The Windows tree guarantee applies to the supervised async path.
