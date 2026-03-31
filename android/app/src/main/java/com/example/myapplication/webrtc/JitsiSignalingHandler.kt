package com.example.myapplication.webrtc

import android.util.Log
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import java.util.UUID

/**
 * Jitsi Sunucusu ile XMPP(Jingle) protokolünü saf WebSocket üzerinden
 * konuşturmak için geliştirmeye başladığımız ilk sınıfımız.
 */
class JitsiSignalingHandler(private val jitsiDomain: String) {

    companion object {
        private const val TAG = "JitsiXMPP"
    }

    private var webSocket: WebSocket? = null
    private val client = OkHttpClient()

    // Jitsi websocket endpoint'i genelde /xmpp-websocket altındadır.
    private val wssUrl = "wss://$jitsiDomain/xmpp-websocket"

    fun connect() {
        Log.d(TAG, "Jitsi WebSocket sunucusuna bağlanılıyor: $wssUrl")

        val request = Request.Builder()
            .url(wssUrl)
            // Sec-WebSocket-Protocol XMPP metni içermek zorundadır.
            .addHeader("Sec-WebSocket-Protocol", "xmpp") 
            .build()

        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                Log.d(TAG, "Bağlantı BAŞARILI. Sıkışma (Handshake) mesajı gönderiliyor...")
                
                // Jitsi (Prosody) sunucusunun bizden beklediği ilk XML mesajı: <stream>
                val openStreamXml = """
                    <c2s:stream to="$jitsiDomain" 
                                xmlns:c2s="jabber:client" 
                                xmlns="urn:ietf:params:xml:ns:xmpp-framing" 
                                version="1.0" />
                """.trimIndent()

                Log.d(TAG, "-> GÖNDERİLEN: \n$openStreamXml")
                webSocket.send(openStreamXml)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                // Jitsi'den gelen XMPP(XML) cevaplarını loglayacağız!
                Log.d(TAG, "<- GELEN MESAJ (XMPP): \n$text")
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.e(TAG, "WebSocket HATASI", t)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                Log.d(TAG, "WebSocket KAPANDI. Kod: $code, Sebep: $reason")
            }
        })
    }

    fun disconnect() {
        Log.d(TAG, "Jitsi'den bağlantı kesiliyor...")
        val closeStreamXml = """<c2s:stream/>""" // XMPP standart kapatma
        webSocket?.send(closeStreamXml)
        webSocket?.close(1000, "User disconnected")
        webSocket = null
    }
}
