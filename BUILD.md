# Build and verification

Build the engine with CMake and Visual Studio 2022 for Win32 Release. For public engine source, use the [OpenXcom Companion engine repository](https://github.com/NoReturns/OpenXcom-Companion-Engine). In the source archive, the engine tree is at source/engine. Use the same Windows build dependency set listed in source/RC10-build-receipt.json. Place the Win32 libraries under deps/lib/Win32 in the engine tree. The release archive contains source and headers. Original X-COM data is supplied separately.

Create empty bin/UFO and bin/TFTD directories in the engine source tree for CMake's resource copy step. Configure with the Visual Studio 17 2022 generator, Win32 platform, CMAKE_POLICY_VERSION_MINIMUM=3.5 and OPENXCOM_VERSION_STRING=.rc10. Build the openxcom target in Release. The build receipt and source inventory document the packaged engine inputs.

For Companion tests, use Node.js 22 or later. From m0-publish, run npm ci and npm test. The package lock pins the JavaScript dependency. Set OPENXCOM_TEST_DATA_DIR in the test process for native harnesses that require original game data. Guided launch and medikit smoke also accept a data-directory argument. Use an isolated test user directory and disposable data.
