package com.example.myapplication.webrtc

import android.util.Log
import com.example.myapplication.BuildConfig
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
            sdpSemantics = PeerConnection.SdpSemantics.PLAN_B
            iceCandidatePoolSize = 2
        }

        peerConnection = factory.createPeerConnection(rtcConfig, this)
            ?: throw IllegalStateException("PeerConnection creation failed")

        // NOT: DataChannel'ı negotiated=false bırakıyoruz.
        // JVB, SDP'deki m=application satırını görünce DataChannel'ı kendisi açacak
        // ve onDataChannel() callback'i tetiklenecek. Orada ReceiverVideoConstraints göndereceğiz.
        // negotiated=true, id=0 yaklaşımı JVB'nin beklediği id ile eşleşmiyordu.

        localStream.audioTracks.firstOrNull()
            ?.let { peerConnection.addTrack(it, listOf("ARDAMS")) }

        localStream.videoTracks.firstOrNull()
            ?.let { peerConnection.addTrack(it, listOf("ARDAMS")) }

        // KRİTİK: DataChannel'ı JVB'nin açmasını beklemek yerine kendimiz açıyoruz.
        // Label: "bridge-channel" (Jitsi standardı)
        val dcInit = DataChannel.Init()
        this.dataChannel = peerConnection.createDataChannel("bridge-channel", dcInit)
        setupDataChannel(this.dataChannel!!)
        Log.d(TAG, "Proaktif bridge-channel oluşturuldu.")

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
                Log.d(TAG, "DataChannel [${dc.label()}] message received (size: ${buffer.data.remaining()})")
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
        Log.d(TAG, "SDP set success!")
        val remoteDesc = peerConnection.remoteDescription
        
        // Eğer yeni set edilen SDP bir OFFER ise, artık Answer üretebiliriz (Async çözüm)
        if (remoteDesc != null && remoteDesc.type == SessionDescription.Type.OFFER) {
            Log.d(TAG, "Remote OFFER başarıyla set edildi, Answer oluşturuluyor...")
            // Local açıklama set edildikten SONRA bu tetiklenmemesi için 
            // sadece localDescription null ise veya baştan oluşturuluyorsa çağrılır ama
            // WebRTC'de createAnswer onSetSuccess içinde çağrılmalıdır.
            if (peerConnection.localDescription == null) {
                createAnswer()
            } else if (peerConnection.signalingState() == PeerConnection.SignalingState.HAVE_REMOTE_OFFER) {
                // Renegotiation (source-add) drumu
                createAnswer()
            }
        }

        if (remoteDesc != null && pendingIceCandidates.isNotEmpty()) {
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

    // PLAN-B geriye dönük uyumluluk (bazı durumlarda hala çağrılabilir)
    override fun onAddStream(stream: MediaStream) {
        val vCount = stream.videoTracks.size
        val aCount = stream.audioTracks.size
        Log.i(TAG, "📹 [onAddStream] REMOTE STREAM ALINDI! Video=$vCount, Audio=$aCount")
        
        if (vCount > 0) {
            Log.i(TAG, "✅ [onAddStream] İlk video track ID: ${stream.videoTracks[0].id()}")
        }
        listener.onAddRemoteStream(stream)
    }

    override fun onRemoveStream(stream: MediaStream) {
        listener.onRemoveRemoteStream()
    }

    // KRİTİK: UNIFIED_PLAN modunda remote track'ler onTrack ile gelir, onAddStream ÇAĞRILMAZ!
    override fun onTrack(transceiver: RtpTransceiver) {
        try {
            val track = transceiver.receiver?.track() ?: return
            val mid = transceiver.mid ?: "unknown"
            Log.i(TAG, "📹 [onTrack] ALINDI: kind=${track.kind()}, id=${track.id()}, mid=$mid")

            if (track.kind() == MediaStreamTrack.VIDEO_TRACK_KIND) {
                val videoTrack = track as VideoTrack
                Log.i(TAG, "✅ [onTrack] Remote VIDEO track bulundu, UI'ya iletiliyor...")
                // Unified Plan'de bazen UI'ın yenilenmesi için ana thread'de çağrılması gerekebilir
                listener.onAddRemoteVideoTrack(videoTrack)
            }
        } catch (e: Exception) {
            Log.e(TAG, "❌ onTrack işleme hatası", e)
        }
    }

    private val dcMessageQueue = mutableListOf<String>()

    private fun onBridgeChannelOpen() {
        Log.i(TAG, "📡 bridge-channel AÇILDI. Bekleyen mesajlar varsa gönderiliyor...")
        signalingHandler.notifyDataChannelOpen()

        // Bekleyen mesajları gönder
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