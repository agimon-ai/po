# Offline AX reply comparison builds

From this directory, build matching debug helpers in separate scratch trees:

    swift build --scratch-path .build/ax-1s --build-tests
    swift test --scratch-path .build/ax-1s --skip-build
    swift build --scratch-path .build/ax-10ms --build-tests -Xswiftc -DPO_TEST_AX_10MS
    swift test --scratch-path .build/ax-10ms --skip-build -Xswiftc -DPO_TEST_AX_10MS

Append --show-bin-path to either build command to locate its po-computer-use-helper executable.
Only the second debug build changes the action timeout and its timeout classification.
Release builds always use one second. These commands neither launch a session nor post input.
