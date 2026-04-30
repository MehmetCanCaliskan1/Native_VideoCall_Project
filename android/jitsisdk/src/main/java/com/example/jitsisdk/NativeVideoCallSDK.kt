package com.example.jitsisdk

import android.content.Context
import android.hardware.camera2.*
import android.util.Log
import com.example.jitsisdk.internal.RtcListener
import com.example.jitsisdk.internal.SignalingHandler
import com.example.jitsisdk.internal.WebRtcPeer
import io.socket.client.IO
import io.socket.client.Socket
import org.webrtc.*
import java.net.URISyntaxException

/**
 * NativeVideoCallSDK — Ana public SDK facade.
 *
 * Kullanım:
 * ```kotlin
 * val config = SDKConfig(serverUrl = "https://example.com")
 * val sdk = NativeVideoCallSDK(context, config)
 * sdk.joinRoom("123456", "UserName", delegate)
 * ```
 */
class NativeVideoCallSDK(
    private val context: Context,
    private val config: SDKConfig
) {
    companion object {
        private const val TAG = "NativeVideoCallSDK"
    }

    // WebRTC core
    private var factory: PeerConnectionFactory? = null
    private val pcConstraints = MediaConstraints()

    private var localStream: MediaStream? = null
    private var videoCapturer: VideoCapturer? = null
    private var videoSource: VideoSource? = null
    private var audioSource: AudioSource? = null
    private var surfaceTextureHelper: SurfaceTextureHelper? = null

    // EglBase — app verebilir veya SDK oluşturur
    private val eglBase: EglBase = config.eglBase ?: EglBase.create()
    private val ownsEglBase = config.eglBase == null

    // Signaling
    private lateinit var socket: Socket
    private lateinit var signalingHandler: SignalingHandler
    private var peer: WebRtcPeer? = null

    // Delegate
    private var delegate: NativeVideoCallDelegate? = null

    // State
    var useFrontCamera = true
        private set

    /**
     * SDK'nın kullandığı EglBase context'ini döndürür.
     * App tarafında SurfaceViewRenderer.init() için kullanılır.
     */
    val eglBaseContext: EglBase.Context
        get() = eglBase.eglBaseContext

    // --- Internal RtcListener bridge ---
    private val internalListener = object : RtcListener {
        override fun onStatusChanged(newStatus: String) {
            val status = when (newStatus) {
                "CONNECTING" -> ConnectionStatus.CONNECTING
                "CONNECTED" -> ConnectionStatus.CONNECTED
                "DISCONNECTED" -> ConnectionStatus.DISCONNECTED
                "FAILED" -> ConnectionStatus.FAILED
                else -> ConnectionStatus.DISCONNECTED
            }
            delegate?.onConnectionStatusChanged(status)
        }

        override fun onAddLocalStream(localStream: MediaStream) {
            delegate?.onLocalStreamReady(localStream)
        }

        override fun onRemoveLocalStream(localStream: MediaStream) {
            // App tarafında gerekirse handle edilir
        }

        override fun onAddRemoteStream(remoteStream: MediaStream) {
            // UNIFIED_PLAN: onTrack üzerinden işlenir
        }

        override fun onAddRemoteVideoTrack(videoTrack: VideoTrack) {
            delegate?.onRemoteVideoTrackReceived(videoTrack)
        }

        override fun onRemoveRemoteStream() {
            delegate?.onRemoteStreamRemoved()
        }

        override fun onPeersConnectionStatusChange(success: Boolean) {
            delegate?.onPeerConnectionStatusChanged(success)
        }
    }

    // ===================== PUBLIC API =====================

    /**
     * Odaya katılır ve WebRTC bağlantısını başlatır.
     *
     * @param roomId    Oda kimliği
     * @param username  Kullanıcı adı
     * @param delegate  Olay bildirim callback'leri
     */
    fun joinRoom(roomId: String, username: String, delegate: NativeVideoCallDelegate) {
        Log.d(TAG, "🚀 SDK: joinRoom çağrıldı! (Room: $roomId, User: $username)")
        this.delegate = delegate

        initWebRtc()
        initSignaling(config.serverUrl, roomId, username)
        startCameraCapture()
    }

    /**
     * Kamerayı ön/arka arasında değiştirir.
     */
    fun switchCamera() {
        (videoCapturer as? CameraVideoCapturer)?.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
            override fun onCameraSwitchDone(isFront: Boolean) {
                useFrontCamera = isFront
                Log.d(TAG, "Camera switch done. isFront: $isFront")
            }

            override fun onCameraSwitchError(error: String?) {
                Log.e(TAG, "Camera switch error: $error")
            }
        })
    }

    /**
     * Ses açma/kapatma.
     */
    fun toggleAudio(enable: Boolean) {
        localStream?.audioTracks?.firstOrNull()?.setEnabled(enable)
    }

    /**
     * Video açma/kapatma.
     */
    fun toggleVideo(enable: Boolean) {
        localStream?.videoTracks?.firstOrNull()?.setEnabled(enable)
    }

    /**
     * Flaş açma/kapatma (sadece arka kamerada çalışır).
     *
     * @return true ise başarılı
     */
    fun toggleFlash(isEnable: Boolean): Boolean {
        Log.d(TAG, "toggleFlash triggered. Requested: $isEnable")

        val cameraVideoCapturer = videoCapturer as? CameraVideoCapturer
        if (cameraVideoCapturer == null) {
            Log.e(TAG, "Error: videoCapturer is null or not a CameraVideoCapturer")
            return false
        }

        try {
            var currentClass: Class<*>? = videoCapturer!!.javaClass
            var sessionField: java.lang.reflect.Field? = null

            while (currentClass != null) {
                try {
                    sessionField = currentClass.getDeclaredField("currentSession")
                    break
                } catch (e: NoSuchFieldException) {
                    currentClass = currentClass.superclass
                }
            }

            if (sessionField == null) {
                Log.e(TAG, "Error: 'currentSession' field not found in capturer")
                return false
            }

            sessionField.isAccessible = true
            val currentSession = sessionField.get(videoCapturer) ?: return false

            val sessionClass = currentSession.javaClass
            val fields = sessionClass.declaredFields
            fields.forEach { it.isAccessible = true }

            if (sessionClass.name.contains("Camera1Session")) {
                val cameraField = fields.find { it.type.name.contains("android.hardware.Camera") }
                if (cameraField != null) {
                    val camera = cameraField.get(currentSession) as android.hardware.Camera
                    val params = camera.parameters
                    val supportedFlashModes = params.supportedFlashModes
                    if (supportedFlashModes != null && supportedFlashModes.contains(android.hardware.Camera.Parameters.FLASH_MODE_TORCH)) {
                        params.flashMode = if (isEnable) android.hardware.Camera.Parameters.FLASH_MODE_TORCH else android.hardware.Camera.Parameters.FLASH_MODE_OFF
                        camera.parameters = params
                        return true
                    } else {
                        Log.w(TAG, "Flash mode TORCH not supported on this camera")
                    }
                }
            } else if (sessionClass.name.contains("Camera2Session")) {
                val captureSessionField = fields.find { it.type == CameraCaptureSession::class.java }
                if (captureSessionField == null) {
                    Log.e(TAG, "Camera2Session: captureSession field not found")
                    return false
                }

                val captureSession = captureSessionField.get(currentSession) as CameraCaptureSession
                var builder: CaptureRequest.Builder? = null
                var callback: CameraCaptureSession.CaptureCallback? = null

                val builderField = fields.find { it.type == CaptureRequest.Builder::class.java }
                    ?: fields.find { it.name == "captureRequestBuilder" || it.name == "captureRequest" || it.name == "builder" }

                if (builderField != null) {
                    builder = builderField.get(currentSession) as? CaptureRequest.Builder
                    val callbackField = fields.find { it.type.name.contains("CaptureCallback") }
                    callback = callbackField?.get(currentSession) as? CameraCaptureSession.CaptureCallback
                }

                if (builder == null) {
                    val cameraDeviceField = fields.find { it.type == CameraDevice::class.java }
                    val surfaceField = fields.find { it.type == android.view.Surface::class.java }

                    if (cameraDeviceField != null && surfaceField != null) {
                        val cameraDevice = cameraDeviceField.get(currentSession) as CameraDevice
                        val surface = surfaceField.get(currentSession) as android.view.Surface
                        builder = cameraDevice.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
                        builder.addTarget(surface)

                        try {
                            val formatField = fields.find { it.name == "captureFormat" }
                            val fpsUnitFactorField = fields.find { it.name == "fpsUnitFactor" }
                            if (formatField != null && fpsUnitFactorField != null) {
                                val format = formatField.get(currentSession)
                                val fpsUnitFactor = fpsUnitFactorField.get(currentSession) as Int
                                val framerate = format!!.javaClass.getDeclaredField("framerate").let {
                                    it.isAccessible = true
                                    it.get(format)
                                }
                                val minFps = framerate!!.javaClass.getDeclaredField("min").let {
                                    it.isAccessible = true
                                    it.get(framerate)
                                } as Int
                                val maxFps = framerate.javaClass.getDeclaredField("max").let {
                                    it.isAccessible = true
                                    it.get(framerate)
                                } as Int
                                builder.set(
                                    CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE,
                                    android.util.Range(minFps / fpsUnitFactor, maxFps / fpsUnitFactor)
                                )
                            }
                        } catch (e: Exception) {
                            Log.w(TAG, "Failed to restore FPS settings: ${e.message}")
                        }
                    }
                }

                if (builder != null) {
                    builder.set(
                        CaptureRequest.FLASH_MODE,
                        if (isEnable) CameraMetadata.FLASH_MODE_TORCH
                        else CameraMetadata.FLASH_MODE_OFF
                    )

                    captureSession.setRepeatingRequest(builder.build(), callback, null)
                    return true
                } else {
                    Log.e(TAG, "Could not find or create a CaptureRequest.Builder")
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "toggleFlash reflection error", e)
        }

        return false
    }

    /**
     * Kamerayı yeniden başlatır (arka plandan dönüş senaryosu).
     */
    fun restartCamera() {
        startCameraCapture()
    }

    /**
     * Bağlantıyı sonlandırır ve tüm kaynakları temizler.
     */
    fun disconnect() {
        signalingHandler.disconnect()

        videoCapturer?.stopCaptureSafely()
        videoCapturer?.dispose()

        surfaceTextureHelper?.dispose()
        videoSource?.dispose()
        audioSource?.dispose()

        peer?.dispose()
        factory?.dispose()

        socket.disconnect()

        if (ownsEglBase) {
            eglBase.release()
        }

        delegate = null
    }

    // ===================== INTERNAL =====================

    private fun initWebRtc() {
        val initializationOptions = PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
            .setEnableInternalTracer(true)
            .setFieldTrials("WebRTC-H264HighProfile/Enabled/")
            .createInitializationOptions()

        PeerConnectionFactory.initialize(initializationOptions)

        val videoEncoderFactory = DefaultVideoEncoderFactory(eglBase.eglBaseContext, true, true)
        val videoDecoderFactory = DefaultVideoDecoderFactory(eglBase.eglBaseContext)

        factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(videoEncoderFactory)
            .setVideoDecoderFactory(videoDecoderFactory)
            .createPeerConnectionFactory()

        pcConstraints.mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true"))
        pcConstraints.mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "true"))
    }

    private fun initSignaling(host: String, roomId: String, username: String) {
        try {
            socket = IO.socket(host)
        } catch (e: URISyntaxException) {
            Log.e(TAG, "Socket URL Error: $host", e)
            throw RuntimeException(e)
        }

        signalingHandler = SignalingHandler(
            socket = socket,
            roomId = roomId,
            username = username,
            onPeerCreated = { createPeer() },
            getPeer = { peer },
            listener = internalListener
        )

        signalingHandler.setupListeners()

        socket.on(Socket.EVENT_CONNECT) {
            Log.d(TAG, "Socket: CONNECTED to server")
        }

        socket.on(Socket.EVENT_CONNECT_ERROR) { args ->
            Log.e(TAG, "Socket: CONNECTION ERROR: ${args[0]}")
        }

        socket.on("user-disconnected") {
            internalListener.onRemoveRemoteStream()
        }

        socket.connect()
    }

    private fun createPeer(): WebRtcPeer {
        peer = WebRtcPeer(
            factory = factory!!,
            localStream = localStream!!,
            pcConstraints = pcConstraints,
            listener = internalListener,
            signalingHandler = signalingHandler,
            turnUri = config.turnUri,
            turnUsername = config.turnUsername,
            turnPassword = config.turnPassword
        )
        return peer!!
    }

    private fun startCameraCapture() {
        localStream = factory!!.createLocalMediaStream("LOCAL_STREAM")

        videoCapturer = createCameraCapturer()
        videoSource = factory!!.createVideoSource(false)

        surfaceTextureHelper =
            SurfaceTextureHelper.create("CameraThread", eglBase.eglBaseContext)

        videoCapturer!!.initialize(
            surfaceTextureHelper,
            context,
            videoSource!!.capturerObserver
        )

        videoCapturer!!.startCapture(1280, 720, 30)

        val videoTrack = factory!!.createVideoTrack("LOCAL_VIDEO", videoSource)
        audioSource = factory!!.createAudioSource(MediaConstraints())
        val audioTrack = factory!!.createAudioTrack("LOCAL_AUDIO", audioSource)

        localStream!!.addTrack(videoTrack)
        localStream!!.addTrack(audioTrack)

        internalListener.onAddLocalStream(localStream!!)
    }

    private fun createCameraCapturer(): VideoCapturer {
        val enumerator: CameraEnumerator =
            if (Camera2Enumerator.isSupported(context)) {
                Camera2Enumerator(context)
            } else {
                Camera1Enumerator(true)
            }

        for (device in enumerator.deviceNames) {
            if (enumerator.isFrontFacing(device) == useFrontCamera) {
                enumerator.createCapturer(device, null)?.let {
                    return it
                }
            }
        }

        throw RuntimeException("No camera found")
    }
}

private fun VideoCapturer.stopCaptureSafely() {
    try {
        stopCapture()
    } catch (e: Exception) {
        Log.e("NativeVideoCallSDK", "stopCapture error", e)
    }
}
