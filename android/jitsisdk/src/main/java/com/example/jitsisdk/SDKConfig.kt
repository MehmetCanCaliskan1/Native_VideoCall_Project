package com.example.jitsisdk

import org.webrtc.EglBase

/**
 * SDK yapılandırma nesnesi.
 *
 * @param serverUrl  Socket.IO sunucusunun adresi (ör. "https://xxx.ngrok-free.dev")
 * @param turnUri    Opsiyonel TURN sunucu URI'si
 * @param turnUsername Opsiyonel TURN kullanıcı adı
 * @param turnPassword Opsiyonel TURN şifresi
 * @param eglBase    Opsiyonel — App kendi EglBase'ini sağlayabilir; null ise SDK oluşturur
 */
data class SDKConfig(
    val serverUrl: String,
    val turnUri: String = "",
    val turnUsername: String = "",
    val turnPassword: String = "",
    val eglBase: EglBase? = null
)
