// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Siling",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(name: "SilingCore", targets: ["SilingCore"]),
        .executable(name: "Siling", targets: ["SilingApp"]),
    ],
    targets: [
        .target(
            name: "SilingCore",
            path: "Sources/SilingCore"
        ),
        .executableTarget(
            name: "SilingApp",
            dependencies: ["SilingCore"],
            path: "Sources/SilingApp",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("WebKit"),
                .linkedFramework("Carbon"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("AudioToolbox"),
                .linkedFramework("CoreImage"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("Vision"),
            ]
        ),
        .testTarget(
            name: "SilingCoreTests",
            dependencies: ["SilingCore"],
            path: "Tests/SilingCoreTests"
        ),
    ]
)
