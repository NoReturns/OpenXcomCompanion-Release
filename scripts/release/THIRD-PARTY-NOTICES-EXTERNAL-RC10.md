# Third-party notices for RC10 external-DLL distribution

This release archive and its public source archive contain no native DLLs or
Win32 import libraries. During installation, the installer downloads a pinned
archive directly from the official OpenXcom GitHub repository and extracts
only the DLLs that match the RC10 build receipt. Those DLLs are not included
in the Companion release archives. The inherited DLL source-access questions
recorded in the RC09 release audit remain unresolved; this notice does not
claim that their historical corresponding source has been identified.

The included Node `yaml` package is version 2.7.0 under the ISC license.
Its license is in `licenses/yaml-LICENSE`.

OpenXcom and Companion source and GPLv3 license texts are included. The
original X-COM game data is supplied separately by the player and is not
included in either archive.
