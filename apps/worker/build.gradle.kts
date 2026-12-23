plugins {
    kotlin("plugin.spring")
    id("org.springframework.boot")
}

dependencies {
    api(project(":modules:store"))
    api("org.springframework.boot:spring-boot-starter-jdbc")
    implementation("org.springframework.boot:spring-boot-starter-flyway")
    runtimeOnly("org.flywaydb:flyway-database-postgresql")
    runtimeOnly("org.postgresql:postgresql")
    testImplementation("org.springframework.boot:spring-boot-starter-test")
    testImplementation("org.flywaydb:flyway-core")
    testImplementation("org.postgresql:postgresql")
    testImplementation("tools.jackson.core:jackson-databind")
    testImplementation("org.testcontainers:testcontainers-postgresql")
}
