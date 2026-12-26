// JVM check of the generated Kotlin API against a host build of the Rust
// crate: `gradle test` in this folder. Android apps use the same bindings with
// libraries from cargo-ndk (see ../README.md).
import org.gradle.api.tasks.Exec

plugins {
    kotlin("jvm") version "2.2.21"
}

repositories { mavenCentral() }

val rustDir = projectDir.resolve("../rust")
val rustTarget = layout.buildDirectory.dir("cargo")
val bindingsOut = layout.buildDirectory.dir("generated/uniffi")
val hostLib = rustTarget.map { it.file("debug/" + System.mapLibraryName("atomic_kotlin")).asFile }

val buildRust by tasks.registering(Exec::class) {
    workingDir = rustDir
    environment("CARGO_TARGET_DIR", rustTarget.get().asFile.absolutePath)
    commandLine("cargo", "build", "--lib")
}

val generateBindings by tasks.registering(Exec::class) {
    dependsOn(buildRust)
    workingDir = rustDir
    environment("CARGO_TARGET_DIR", rustTarget.get().asFile.absolutePath)
    commandLine(
        "cargo", "run", "--features", "uniffi/cli", "--bin", "uniffi-bindgen", "--",
        "generate", "--library", hostLib.get().absolutePath, "--language", "kotlin", "--no-format",
        "--out-dir", bindingsOut.get().asFile.absolutePath,
    )
}

sourceSets["main"].kotlin.srcDir(bindingsOut)
tasks.named("compileKotlin") { dependsOn(generateBindings) }

dependencies {
    implementation("net.java.dev.jna:jna:5.17.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
    testImplementation(kotlin("test"))
}


tasks.test {
    useJUnitPlatform()
    systemProperty("jna.library.path", hostLib.get().parentFile.absolutePath)
}
