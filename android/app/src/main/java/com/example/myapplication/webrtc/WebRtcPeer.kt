package com.example.myapplication.webrtc

import android.util.Log
import com.example.myapplication.BuildConfig
import org.json.JSONObject
import org.webrtc.*
import org.webrtc.RtpTransceiver

class WebRtcPeer(
    factory: PeerConnectionFactory,
    localStream: MediaStream,
    private val pcConstraints: MediaConstraints,
    private val listener: RtcListener,
    private val signalingHandler: SignalingHandler
) : SdpObserver, PeerConnection.Observer {

    val peerConnection: PeerConnection
    private val pendingIceCandidates = mutableListOf<IceCandidate>()
    private var dataChannel: DataChannel? = null
    // KRİTİK: Remote video track lifecycle yönetimi — renegotiation'da eski track'i sink'ten kaldırmak için
    private var currentRemoteVideoTrack: VideoTrack? = null
    // Çift createAnswer() çağrısını engelle
    private var isCreatingAnswer = false

    companion object {
        private const val TAG = "PeerConnectionClient"
    }

    init {
        val rtcConfig = PeerConnection.RTCConfiguration(mutableListOf()).apply {
            iceServers.add(
                PeerConnection.IceServer
                    .builder("stun:stun.l.google.com:19302")
                    .createIceServer()
            )

            if (BuildConfig.TURN_URI.isNotEmpty()) {
               iceServers.add(
                    PeerConnection.IceServer.builder(BuildConfig.TURN_URI)
                        .setUsername(BuildConfig.TURN_USERNAME)
                        .setPassword(BuildConfig.TURN_PASSWORD)
                        .createIceServer()
                )
           }
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            iceCandidatePoolSize = 0
        }

        peerConnection = factory.createPeerConnection(rtcConfig, this)
            ?: throw IllegalStateException("PeerConnection creation failed")

        // Local track'leri ekle
        localStream.audioTracks.firstOrNull()
            ?.let { peerConnection.addTrack(it, listOf("ARDAMS")) }

        localStream.videoTracks.firstOrNull()
            ?.let { peerConnection.addTrack(it, listOf("ARDAMS")) }

        // KRİTİK: DataChannel'ı JVB'nin açmasını beklemek yerine kendimiz açıyoruz.
        // Label: "bridge-channel" (Jitsi standardı)
        val dcInit = DataChannel.Init().apply {
            id = 0
            negotiated = false
        }
        this.dataChannel = peerConnection.createDataChannel("bridge-channel", dcInit)
        setupDataChannel(this.dataChannel!!)
        Log.d(TAG, "Proaktif bridge-channel oluşturuldu (ID: 0).")

        listener.onStatusChanged("CONNECTING")
    }

    private fun setupDataChannel(dc: DataChannel) {
        dc.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {
                Log.d(TAG, "DataChannel [${dc.label()}] state: ${dc.state()}")
                if (dc.state() == DataChannel.State.OPEN) {
                    onBridgeChannelOpen()
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                val size = buffer.data.remaining()
                try {
                    val bytes = ByteArray(size)
                    buffer.data.get(bytes)
                    val msgStr = String(bytes, Charsets.UTF_8)
                    
                    // JSON parse et ve önemli mesajları logla
                    try {
                        val json = JSONObject(msgStr)
                        val colibriClass = json.optString("colibriClass", "")
                        when (colibriClass) {
                            "EndpointConnectivityStatusChangeEvent" -> {
                                val endpoint = json.optString("endpoint", "?")
                                val active = json.optBoolean("active", false)
                                Log.i(TAG, "📡 JVB Endpoint status: $endpoint active=$active")
                            }
                            "DominantSpeakerEndpointChangeEvent" -> {
                                Log.d(TAG, "📡 JVB DominantSpeaker değişti: ${json.optString("dominantSpeakerEndpoint")}")
                            }
                            "ServerHello" -> {
                                Log.i(TAG, "📡 JVB ServerHello alındı — bridge-channel tamamen aktif!")
                            }
                            "SenderSourceConstraints" -> {
                                Log.d(TAG, "📡 JVB SenderSourceConstraints: $msgStr")
                            }
                            "ForwardedSources" -> {
                                Log.i(TAG, "📡 JVB ForwardedSources: $msgStr")
                            }
                            else -> {
                                Log.d(TAG, "📡 JVB DataChannel mesajı ($colibriClass): ${msgStr.take(200)}")
                            }
                        }
                    } catch (e: Exception) {
                        Log.d(TAG, "DataChannel [${dc.label()}] text mesaj (non-JSON, size=$size): ${msgStr.take(100)}")
                    }
                } catch (e: Exception) {
                    Log.d(TAG, "DataChannel [${dc.label()}] binary mesaj (size=$size)")
                }
            }
        })
    }







    fun createOffer() {
        peerConnection.createOffer(this, pcConstraints)
    }

    fun createAnswer() {
        peerConnection.createAnswer(this, pcConstraints)
    }

    fun setRemoteDescription(sdp: SessionDescription) {
        peerConnection.setRemoteDescription(this, sdp)
    }

    fun addIceCandidate(candidate: IceCandidate) {
        if (peerConnection.remoteDescription != null) {
            peerConnection.addIceCandidate(candidate)
        } else {
            pendingIceCandidates.add(candidate)
        }
    }

    fun addTrack(track: MediaStreamTrack) {
        peerConnection.addTrack(track, listOf("ARDAMS"))
    }

    fun removeTrack(sender: RtpSender) {
        peerConnection.removeTrack(sender)
    }

    fun getSenders(): List<RtpSender> = peerConnection.senders

    private var isDisposed = false

    fun dispose() {
        if (isDisposed) return
        isDisposed = true
        
        // Önce close sonra dispose
        try {
            dataChannel?.dispose()
            peerConnection.close()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to close peer connection", e)
        }
        
        try {
            peerConnection.dispose()
        } catch (e: Exception) {}
    }

    override fun onCreateSuccess(sdp: SessionDescription) {
        peerConnection.setLocalDescription(this, sdp)

        when (sdp.type) {
            SessionDescription.Type.OFFER ->
                signalingHandler.sendOffer(sdp)

            SessionDescription.Type.ANSWER ->
                signalingHandler.sendAnswer(signalingHandler.remoteTargetId ?: "jitsi-server", sdp)

            else -> Unit
        }
    }

    override fun onSetSuccess() {
        Log.d(TAG, "SDP set success! signalingState=${peerConnection.signalingState()}")
        val remoteDesc = peerConnection.remoteDescription
        
        // KRİTİK: onSetSuccess hem setRemoteDescription hem setLocalDescription için çağrılır.
        // Answer oluşturma yalnızca HAVE_REMOTE_OFFER state'inde ve henüz createAnswer çağrılmadıysa yapılmalı.
        if (peerConnection.signalingState() == PeerConnection.SignalingState.HAVE_REMOTE_OFFER && !isCreatingAnswer) {
            Log.d(TAG, "Remote OFFER başarıyla set edildi, Answer oluşturuluyor...")
            isCreatingAnswer = true
            createAnswer()
        } else if (peerConnection.signalingState() == PeerConnection.SignalingState.STABLE && isCreatingAnswer) {
            // setLocalDescription(answer) tamamlandı — flag'i sıfırla
            Log.d(TAG, "Answer set edildi, sinyal STABLE durumda. isCreatingAnswer sıfırlanıyor.")
            isCreatingAnswer = false

            // KRİTİK: Transceiver direction kontrolü (Unified Plan)
            // Bazı durumlarda JVB'den gelen media line'lar RECVONLY olarak kalabilir.
            // Bunları SENDRECV veya RECVONLY (eğer biz gönderemiyorsak) olarak doğrulamalıyiz.
            peerConnection.transceivers.forEach { t ->
                val mid = t.mid ?: "unknown"
                Log.d(TAG, "Transceiver [$mid] direction: ${t.direction}, current: ${t.currentDirection}")
            }
        }

        if (remoteDesc != null && pendingIceCandidates.isNotEmpty()) {
            Log.d(TAG, "Sıraya alınan ${pendingIceCandidates.size} ICE candidate ekleniyor...")
            pendingIceCandidates.forEach { peerConnection.addIceCandidate(it) }
            pendingIceCandidates.clear()
        }
    }

    override fun onCreateFailure(error: String) {
        Log.e(TAG, "SDP create failure: $error")
    }

    override fun onSetFailure(error: String) {
        Log.e(TAG, "SDP set failure: $error")
    }

    override fun onSignalingChange(state: PeerConnection.SignalingState) {}

    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
        Log.d(TAG, "onIceConnectionChange: $state")

        when (state) {
            // HEM CONNECTED HEM DE COMPLETED DURUMLARINI KONTROL ETME KISMI
            PeerConnection.IceConnectionState.CONNECTED,
            PeerConnection.IceConnectionState.COMPLETED -> {
                listener.onStatusChanged("CONNECTED")
                listener.onPeersConnectionStatusChange(true)
            }

            PeerConnection.IceConnectionState.DISCONNECTED -> {
                listener.onStatusChanged("DISCONNECTED")
                listener.onPeersConnectionStatusChange(false)
            }

            PeerConnection.IceConnectionState.FAILED,
            PeerConnection.IceConnectionState.CLOSED -> {
                listener.onStatusChanged("FAILED")
                listener.onRemoveRemoteStream()
                listener.onPeersConnectionStatusChange(false)

                dispose() // Bağlantı koptuysa temizle
            }

            else -> Unit
        }
    }

    override fun onIceCandidate(candidate: IceCandidate) {
        signalingHandler.sendIceCandidate(candidate)
    }

    override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) {
        peerConnection.removeIceCandidates(candidates)
    }

    // PLAN-B geriye dönük uyumluluk — UNIFIED_PLAN modunda da tetiklenebilir!
    // Çift bağlamayı önlemek için burada track ekleme YAPMIYORUZ.
    // Remote track'ler yalnızca onTrack callback'i üzerinden işlenir.
    override fun onAddStream(stream: MediaStream) {
        val vCount = stream.videoTracks.size
        val aCount = stream.audioTracks.size
        Log.i(TAG, "📹 [onAddStream] REMOTE STREAM ALINDI! Video=$vCount, Audio=$aCount")
        Log.i(TAG, "ℹ️ [onAddStream] UNIFIED_PLAN modunda onTrack kullanılıyor, burada sink eklenmeyecek.")
        // KRİTİK: listener.onAddRemoteStream ÇAĞRILMIYOR — çift binding sorununu önler
        // Remote video yalnızca onTrack() callback'i üzerinden UI'ya bağlanır
    }

    override fun onRemoveStream(stream: MediaStream) {
        listener.onRemoveRemoteStream()
    }

    // KRİTİK: UNIFIED_PLAN modunda remote track'ler SADECE onTrack ile gelir!
    override fun onTrack(transceiver: RtpTransceiver) {
        try {
            val track = transceiver.receiver?.track() ?: run {
                Log.w(TAG, "⚠️ [onTrack] receiver.track() null döndü!")
                return
            }
            val mid = transceiver.mid ?: "unknown"
            val direction = transceiver.direction
            Log.i(TAG, "📹 [onTrack] ALINDI: kind=${track.kind()}, id=${track.id()}, mid=$mid, direction=$direction, enabled=${track.enabled()}")

            // Track'in enabled olduğundan emin ol
            track.setEnabled(true)

            when (track.kind()) {
                MediaStreamTrack.VIDEO_TRACK_KIND -> {
                    val videoTrack = track as VideoTrack
                    Log.i(TAG, "✅ [onTrack] Remote VIDEO track bulundu (id=${videoTrack.id()}, mid=$mid). Enabled=${videoTrack.enabled()}, State=${videoTrack.state()}")

                    // KRİTİK: Eski remote video track'i kaldır, yenisini kaydet
                    val oldTrack = currentRemoteVideoTrack
                    if (oldTrack != null && oldTrack != videoTrack) {
                        Log.i(TAG, "🔄 [onTrack] Eski remote video track kaldırılıyor (id=${oldTrack.id()})")
                        // Eski track'in sink'i RoomActivity tarafından kaldırılacak
                    }
                    currentRemoteVideoTrack = videoTrack
                    listener.onAddRemoteVideoTrack(videoTrack)
                }
                MediaStreamTrack.AUDIO_TRACK_KIND -> {
                    Log.i(TAG, "🔊 [onTrack] Remote AUDIO track bulundu (id=${track.id()}, mid=$mid). Audio otomatik çalacak.")
                    // Audio track otomatik olarak çalar, ekstra işlem gerekmez
                }
                else -> {
                    Log.w(TAG, "⚠️ [onTrack] Bilinmeyen track tipi: ${track.kind()}, mid=$mid")
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "❌ onTrack işleme hatası", e)
        }
    }

    private val dcMessageQueue = mutableListOf<String>()

    private fun onBridgeChannelOpen() {
        Log.i(TAG, "📡 bridge-channel AÇILDI. ClientHello ve bekleyen mesajlar gönderiliyor...")
        
        // 1. ClientHello gönder (JVB'nin ServerHello dönmesi ve kanalı doğrulaması için kritik)
        try {
            val hello = JSONObject().apply {
                put("colibriClass", "ClientHello")
            }
            actuallySendMessage(hello.toString())
        } catch (e: Exception) {
            Log.e(TAG, "ClientHello oluşturma hatası", e)
        }

        signalingHandler.notifyDataChannelOpen()

        // Bekleyen mesajları (ReceiverVideoConstraints vb.) gönder
        synchronized(dcMessageQueue) {
            val iterator = dcMessageQueue.iterator()
            while (iterator.hasNext()) {
                val msg = iterator.next()
                if (actuallySendMessage(msg)) {
                    iterator.remove()
                }
            }
        }
    }

    fun sendMessage(message: String) {
        val dc = dataChannel
        if (dc != null && dc.state() == DataChannel.State.OPEN) {
            actuallySendMessage(message)
        } else {
            Log.w(TAG, "DataChannel HENÜZ AÇIK DEĞİL (Durum: ${dc?.state()}). Mesaj kuyruğa alındı.")
            synchronized(dcMessageQueue) {
                dcMessageQueue.add(message)
            }
        }
    }

    private fun actuallySendMessage(message: String): Boolean {
        val dc = dataChannel
        if (dc == null || dc.state() != DataChannel.State.OPEN) return false
        
        return try {
            val buffer = DataChannel.Buffer(java.nio.ByteBuffer.wrap(message.toByteArray()), false)
            val success = dc.send(buffer)
            if (success) {
                Log.d(TAG, "SUCCESS: DataChannel üzerinden mesaj JVB'ye iletildi: ${message.take(100)}...")
            } else {
                Log.e(TAG, "FAILURE: DataChannel.send(buffer) false döndü!")
            }
            success
        } catch (e: Exception) {
            Log.e(TAG, "DataChannel gönderme istisnası", e)
            false
        }
    }

    override fun onIceConnectionReceivingChange(receiving: Boolean) {}
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}
    override fun onRenegotiationNeeded() {}
    override fun onDataChannel(dataChannel: DataChannel) {
        val label = dataChannel.label()
        Log.d(TAG, "JVB tarafından DataChannel açıldı: $label")
        
        // Eğer biz zaten açtıysak ve bu yeni bir kanalsa, eskisi kalsın veya güncelleyelim
        if (this.dataChannel == null || label == "bridge-channel") {
            this.dataChannel = dataChannel
            setupDataChannel(dataChannel)
            
            if (dataChannel.state() == DataChannel.State.OPEN) {
                onBridgeChannelOpen()
            }
        }
    }
}