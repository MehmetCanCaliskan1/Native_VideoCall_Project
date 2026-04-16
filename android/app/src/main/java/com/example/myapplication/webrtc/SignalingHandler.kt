package com.example.myapplication.webrtc

import android.util.Log
import io.socket.client.Socket
import io.socket.emitter.Emitter
import org.json.JSONObject
import org.webrtc.IceCandidate
import org.webrtc.SessionDescription
class SignalingHandler(
    private val socket: Socket,
    private val roomId: String,
    private val username: String,
    private val onPeerCreated: () -> WebRtcPeer,
    private val getPeer: () -> WebRtcPeer?,
    private val listener: RtcListener
) {

    companion object {
        private const val TAG = "PeerConnectionClient"
    }
    var remoteTargetId: String? = null

    fun setupListeners() {
        socket.on(Socket.EVENT_CONNECT, onConnect)
        
        // HEARTBEAT: Socket bağlantısının canlı olup olmadığını her 5 saniyede bir logla
        val timer = java.util.Timer()
        timer.schedule(object : java.util.TimerTask() {
            override fun run() {
                if (socket.connected()) {
                    Log.i(TAG, "💓 HEARTBEAT: Socket hala BAĞLI (id: ${socket.id()})")
                } else {
                    Log.e(TAG, "💔 HEARTBEAT: Socket BAĞLI DEĞİL!")
                }
            }
        }, 5000, 5000)
        socket.on("webrtc-offer", onOffer)
        socket.on("webrtc-answer", onAnswer)
        socket.on("webrtc-ice", onIceCandidate)
        socket.on("room-joined", onRoomJoined)
        socket.on("send-via-datachannel", onDataChannelRelay)
        socket.on(Socket.EVENT_DISCONNECT, onDisconnect)
    }

    private val onDataChannelRelay = Emitter.Listener { args ->
        try {
            val data = args[0] as JSONObject
            val message = data.getString("message")
            Log.d(TAG, "📡 Gateway'den 'send-via-datachannel' ALINDI. JVB'ye iletiliyor...")
            getPeer()?.sendMessage(message)
        } catch (e: Exception) {
            Log.e(TAG, "❌ DataChannel relay hatası", e)
        }
    }

    private val onConnect = Emitter.Listener {
        Log.e(TAG, "🔴🔴 CRITICAL: Socket CONNECTED (SignalingHandler) 🔴🔴")
        socket.emit("join-room", JSONObject().apply {
            put("roomId", roomId)
            put("username", username)
        })
    }

    private val onRoomJoined = Emitter.Listener { args ->
        try {
            val data = args[0] as JSONObject

            val isHost = data.optBoolean("isHost", false)
            val status = data.optString("status", "")

            Log.i(TAG, "🟢 Odaya katılındı! Status: $status, Host mu: $isHost")

            listener.onRoleDataReceived(isHost)

            if (status == "approved" && !isHost) {
                val users = data.optJSONArray("users")
                if (users != null) {
                    for (i in 0 until users.length()) {
                        val user = users.getJSONObject(i)
                        if (user.optBoolean("isHost")) {
                            remoteTargetId = user.getString("socketId")
                            break
                        }
                    }
                }

                Log.i(TAG, "📡 Misafir onaylandı, Jicofo'dan WebRTC Offer bekleniyor...")
                // peer.createOffer() CALISTIRMIYORUZ, CUNKU JITSI OFFER YOLLAR.
                getPeer() ?: onPeerCreated()
            }
        } catch (e: Exception) {
            Log.e(TAG, "onRoomJoined işlenirken hata oluştu", e)
        }
    }

    private val onDisconnect = Emitter.Listener {
        Log.d(TAG, "Socket disconnected")
    }

    // --- OFFER
    private val onOffer = Emitter.Listener { args ->
        Log.i(TAG, "📹 Webrtc Offer ALINDI. SDP parsing başlatılıyor...")
        try {
            val data = args[0] as JSONObject
            if (data.has("from")) {
                remoteTargetId = data.getString("from")
                Log.d(TAG, "Offer kimden geldi: $remoteTargetId")
            }

            val isRenegotiation = data.optBoolean("isRenegotiation", false)
            if (isRenegotiation) {
                Log.d(TAG, "🔄 Renegotiation Offer alındı (source-add/remove)")
            }

            val offerJson = data.getJSONObject("offer")
            val sdpString = offerJson.getString("sdp")

            val peer = getPeer() ?: onPeerCreated()
            val sdp = SessionDescription(SessionDescription.Type.OFFER, sdpString)

            // Asenkron SDP yükleme. Başarılı olursa WebRtcPeer içindeki onSetSuccess
            // otomatik olarak createAnswer() çağıracaktır.
            Log.i(TAG, "✅ Remote Description SET ediliyor (Unified Plan)...")
            peer.setRemoteDescription(sdp)
        } catch (e: Exception) {
            Log.e(TAG, "Offer işlenirken hata", e)
        }
    }

    // ANSWER ALMA
    private val onAnswer = Emitter.Listener { args ->
        Log.i(TAG, "📥 Webrtc Answer ALINDI (Jicofo'dan)")
        try {
            val data = args[0] as JSONObject
            val answerJson = data.getJSONObject("answer")
            val sdpString = answerJson.getString("sdp")

            val sdp = SessionDescription(SessionDescription.Type.ANSWER, sdpString)
            getPeer()?.setRemoteDescription(sdp)
        } catch (e: Exception) {
            Log.e(TAG, "Answer işlenirken hata", e)
        }
    }

    // ICE CANDIDATE
    private val onIceCandidate = Emitter.Listener { args ->
        try {
            val data = args[0] as JSONObject
            val candidateJson = data.getJSONObject("candidate")

            val candidate = IceCandidate(
                candidateJson.getString("sdpMid"),
                candidateJson.getInt("sdpMLineIndex"),
                candidateJson.getString("candidate")
            )

            getPeer()?.addIceCandidate(candidate)
        } catch (e: Exception) {
            Log.e(TAG, "ICE Candidate işlenirken hata", e)
        }
    }


    fun sendOffer(sdp: SessionDescription) {
        if (remoteTargetId == null) {
            Log.e(TAG, "HATA: Hedef ID (remoteTargetId) null! Offer gönderilemiyor.")
            return
        }
        val payload = JSONObject()
        val offerJson = JSONObject()

        offerJson.put("type", "offer")
        offerJson.put("sdp", sdp.description)

        payload.put("to", remoteTargetId)
        payload.put("offer", offerJson)

        Log.i(TAG, "📤 Offer GÖNDERİLİYOR -> Hedef: $remoteTargetId")
        socket.emit("webrtc-offer", payload)
    }

    fun sendAnswer(remoteTargetId: String, sdp: SessionDescription) {
        System.out.println("🔴🔴 System.out: Answer GÖNDERİLİYOR -> $remoteTargetId")
        Log.e(TAG, "🔴 FULL SDP ANSWER: \n${sdp.description}")
        val answerJson = JSONObject()

        answerJson.put("type", "answer")
        answerJson.put("sdp", sdp.description)

        val payload = JSONObject()
        payload.put("to", remoteTargetId)
        payload.put("answer", answerJson)

        Log.i(TAG, "📤 Answer GÖNDERİLİYOR -> Hedef: $remoteTargetId")
        socket.emit("webrtc-answer", payload)
    }

    fun sendIceCandidate(candidate: IceCandidate) {
        if (remoteTargetId == null) return
        val payload = JSONObject()
        val candidateJson = JSONObject()

        candidateJson.put("sdpMid", candidate.sdpMid)
        candidateJson.put("sdpMLineIndex", candidate.sdpMLineIndex)
        candidateJson.put("candidate", candidate.sdp)

        payload.put("to", remoteTargetId)
        payload.put("candidate", candidateJson)

        socket.emit("webrtc-ice", payload)
    }

    fun notifyDataChannelOpen() {
        Log.d(TAG, "📡 Gateway'e DataChannel açıldı bilgisi gönderiliyor...")
        socket.emit("datachannel-open", JSONObject())
    }

    fun disconnect() {
        socket.disconnect()
    }
}