plugins {
    kotlin("plugin.spring")
    application
}

dependencies {
    implementation(project(":apps:worker"))
    implementation("org.springframework.boot:spring-boot-starter")
}

application { mainClass = "processmanager.demo.DemoKt" }

tasks.named<JavaExec>("run") { workingDir = rootDir }
