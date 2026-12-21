// swift-tools-version: 6.2
// Only for `swift test`: the logic that needs no window. The app and the
// terminal helper compile the same files through the Xcode project.
import PackageDescription

let package = Package(
    name: "SomoraCore",
    platforms: [.macOS(.v26)],
    targets: [
        .target(name: "SomoraCore", path: "Sources/Core"),
        .testTarget(name: "CoreTests", dependencies: ["SomoraCore"], path: "Tests/CoreTests"),
    ]
)
