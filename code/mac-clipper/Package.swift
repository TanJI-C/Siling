// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "LibraryQuickClip",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(name: "QuickClipCore", targets: ["QuickClipCore"]),
        .executable(name: "LibraryQuickClip", targets: ["QuickClipApp"]),
    ],
    targets: [
        .target(
            name: "QuickClipCore",
            path: "Sources/QuickClipCore"
        ),
        .executableTarget(
            name: "QuickClipApp",
            dependencies: ["QuickClipCore"],
            path: "Sources/QuickClipApp",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("WebKit"),
                .linkedFramework("Carbon"),
                .linkedFramework("ApplicationServices"),
            ]
        ),
        .testTarget(
            name: "QuickClipCoreTests",
            dependencies: ["QuickClipCore"],
            path: "Tests/QuickClipCoreTests"
        ),
    ]
)
