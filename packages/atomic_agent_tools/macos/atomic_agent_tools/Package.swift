// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "atomic_agent_tools",
  platforms: [
    .macOS("10.15")
  ],
  products: [
    .library(name: "atomic-agent-tools", targets: ["atomic_agent_tools"])
  ],
  dependencies: [],
  targets: [
    .target(name: "atomic_agent_tools", dependencies: [])
  ]
)
