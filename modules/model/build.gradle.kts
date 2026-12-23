dependencies {
    api(project(":modules:engine"))
    api(platform("org.springframework.ai:spring-ai-bom:2.1.1"))
    api("org.springframework.ai:spring-ai-model")
    testImplementation("org.assertj:assertj-core")
}
