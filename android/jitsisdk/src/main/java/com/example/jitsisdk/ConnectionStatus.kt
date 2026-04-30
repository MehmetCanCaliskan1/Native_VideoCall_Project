package com.example.jitsisdk

/**
 * SDK bağlantı durumu.
 * App tarafı bu enum ile kullanıcıya durum bilgisi gösterebilir.
 */
enum class ConnectionStatus {
    CONNECTING,
    CONNECTED,
    DISCONNECTED,
    FAILED,
    RECONNECTING
}
