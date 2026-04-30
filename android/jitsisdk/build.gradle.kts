plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.example.jitsisdk"
    compileSdk = 36

    defaultConfig {
        minSdk = 24

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        consumerProguardFiles("consumer-rules.pro")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlin {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_1_8)
        }
    }
}

dependencies {
    // WebRTC — api() ile dışarıya açıyoruz çünkü VideoTrack, EglBase vb. app tarafından    // WebRTC
    api("io.github.webrtc-sdk:android:125.6422.01")
    
    // Socket.io
    api("io.socket:socket.io-client:2.1.0") {
        exclude(group = "org.json", module = "json")
    }

    // OkHttp (Sinyalizasyon ve Jitsi işlemleri için)
    api("com.squareup.okhttp3:okhttp:4.12.0")
    api("com.squareup.okhttp3:logging-interceptor:4.12.0")

    // Android
    implementation("androidx.core:core-ktx:1.17.0")
}
