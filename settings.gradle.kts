pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

rootProject.name = "process-manager"

include("modules:flow", "modules:engine", "modules:store", "modules:model", "apps:worker", "demo")
