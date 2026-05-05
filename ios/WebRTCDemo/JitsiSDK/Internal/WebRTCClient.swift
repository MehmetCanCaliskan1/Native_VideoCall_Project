import Foundation
import WebRTC
import AVFoundation

/// WebRTC PeerConnection, Video Capturer ve DataChannel yöneticisi.
/// Bu sınıf SDK'nın iç mekanizmasıdır; dışarıya NativeVideoCallSDK üzerinden açılır.
class WebRTCClient: NSObject, RTCPeerConnectionDelegate, RTCVideoViewDelegate {
    
    // MARK: - Properties
    private var peerConnectionFactory: RTCPeerConnectionFactory!
    private var peerConnection: RTCPeerConnection?
    private var videoCapturer: RTCVideoCapturer!
    private var localVideoTrack: RTCVideoTrack!
    private var localAudioTrack: RTCAudioTrack!
    
    private var localRenderView: RTCMTLVideoView?
    private var localView: UIView!
    private var remoteRenderView: RTCMTLVideoView?
    private var remoteView: UIView!
    private var remoteStream: RTCMediaStream?
    
    // KRİTİK: Remote video track lifecycle yönetimi
    private var currentRemoteVideoTrack: RTCVideoTrack?
    
    // KRİTİK: DataChannel — JVB'ye ReceiverVideoConstraints göndermek için ZORUNLU
    private var dataChannel: RTCDataChannel?
    // KRİTİK: Mesaj kuyruğu — özellikle ReceiverVideoConstraints için sadece en güncel olanı tutmalıyız.
    private var dcMessageQueue: [String: String] = [:]
    
    private var channels: (video: Bool, audio: Bool) = (false, false)
    private var useFrontCamera = true
    private var videoSource: RTCVideoSource?
    private var isSwitchingCamera = false
    
    // SDK konfigürasyonu
    private var sdkConfig: SDKConfig?
    
    /// SDK delegate — olaylar buraya bildirilir
    weak var sdkDelegate: NativeVideoCallDelegate?
    
    /// ICE candidate callback — SignalingManager'a gönderilir
    var onIceCandidate: ((RTCIceCandidate) -> Void)?
    /// DataChannel açıldığında bildir
    var onDataChannelOpen: (() -> Void)?
    
    public private(set) var isConnected: Bool = false
    
    // MARK: - Init & Deinit
    override init() {
        super.init()
        print("WebRTC Client initialize")
    }
    
    deinit {
        print("WebRTC Client Deinit")
        self.peerConnectionFactory = nil
        self.peerConnection = nil
    }
    
    // MARK: - View Accessors
    func localVideoView() -> UIView {
        return localView
    }
    
    func remoteVideoView() -> UIView {
        return remoteView
    }
    
    // MARK: - Setup
    func setup(videoTrack: Bool, audioTrack: Bool, customFrameCapturer: Bool, config: SDKConfig? = nil) {
        print("WebRTC Client Setup")
        self.channels.video = videoTrack
        self.channels.audio = audioTrack
        self.sdkConfig = config
        
        // 1. KRİTİK: PeerConnectionFactory'den ÖNCE Ses Oturumunu Yapılandır
        let audioSession = RTCAudioSession.sharedInstance()
        audioSession.lockForConfiguration()
        do {
            try audioSession.setCategory(.playAndRecord, with: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
            try audioSession.setMode(.videoChat)
            try audioSession.setActive(true)
            print("✅ WebRTC: Audio Session Factory öncesi başarıyla hazırlandı")
        } catch {
            print("❌ WebRTC: Audio Session hazırlık hatası: \(error)")
        }
        audioSession.unlockForConfiguration()
        
        // 2. Fabrikayı Oluştur
        let videoEncoderFactory = RTCDefaultVideoEncoderFactory()
        let videoDecoderFactory = RTCDefaultVideoDecoderFactory()
        
        self.peerConnectionFactory = RTCPeerConnectionFactory(
            encoderFactory: videoEncoderFactory,
            decoderFactory: videoDecoderFactory
        )
        
        setupView()
        setupLocalTracks()
        
        if self.channels.video {
            startCaptureLocalVideo(
                cameraPositon: .front,
                videoWidth: 640,
                videoHeight: 640 * 16 / 9,
                videoFps: 30
            )
            self.localVideoTrack?.add(self.localRenderView!)
        }
    }
    
    func setupLocalViewFrame(frame: CGRect) {
        localView.frame = frame
        localRenderView?.frame = localView.bounds // bounds kullanılmalı
    }
    
    func setupRemoteViewFrame(frame: CGRect) {
        remoteView.frame = frame
        remoteRenderView?.frame = remoteView.bounds // bounds kullanılmalı
    }
    
    // MARK: - Connect / Disconnect
    func connect(onSuccess: @escaping (RTCSessionDescription) -> Void) {
        self.peerConnection = setupPeerConnection()
        self.peerConnection!.delegate = self
        
        if self.channels.video {
            self.peerConnection!.add(localVideoTrack, streamIds: [])
        }
        if self.channels.audio {
            self.peerConnection!.add(localAudioTrack, streamIds: [])
        }
        
        makeOffer(onSuccess: onSuccess)
    }
    
    func disconnect() {
        if self.peerConnection != nil {
            self.peerConnection!.close()
        }
    }
    
    // MARK: - Signaling Handling
    
    /// Jitsi'den gelen Offer'ı işler (Renegotiation dahil)
    func receiveOffer(offerSDP: RTCSessionDescription, onCreateAnswer: @escaping (RTCSessionDescription) -> Void) {
        if self.peerConnection == nil {
            print("Offer received, creating peer connection")
            self.peerConnection = setupPeerConnection()
            self.peerConnection!.delegate = self
            
            if self.channels.video {
                self.peerConnection!.add(localVideoTrack, streamIds: [])
            }
            if self.channels.audio {
                self.peerConnection!.add(localAudioTrack, streamIds: [])
            }
            
            // KRİTİK: bridge-channel DataChannel oluştur (Jitsi standardı)
            let dcConfig = RTCDataChannelConfiguration()
            if let dc = self.peerConnection!.dataChannel(forLabel: "bridge-channel", configuration: dcConfig) {
                self.dataChannel = dc
                self.setupDataChannel(dc)
                print("✅ Proaktif bridge-channel DataChannel oluşturuldu")
            } else {
                print("⚠️ bridge-channel DataChannel oluşturulamadı")
            }
        } else {
            // KRİTİK ÇÖZÜM: Jitsi Renegotiation gönderdiğinde SSRC hatasını önlemek için 
            // Transceiver yönlerini sıfırlıyoruz.
            for transceiver in self.peerConnection!.transceivers {
                if transceiver.direction == .sendOnly || transceiver.direction == .inactive {
                    print("🔄 Renegotiation sırasında Transceiver yönü sendRecv olarak güncelleniyor.")
                    transceiver.setDirection(.sendRecv, error: nil)
                }
            }
        }
        
        self.peerConnection!.setRemoteDescription(offerSDP) { (err) in
            if let error = err {
                print("❌ Failed to set remote offer SDP: \(error.localizedDescription)")
                // Jitsi SDP uyumsuzluğu çok ciddiyse burada özel bir munging stratejisi gerekebilir.
                return
            }
            print("✅ Remote Offer başarıyla set edildi. Answer üretiliyor...")
            self.makeAnswer(onCreateAnswer: onCreateAnswer)
        }
    }
    
    func receiveAnswer(answerSDP: RTCSessionDescription) {
        self.peerConnection!.setRemoteDescription(answerSDP) { (err) in
            if let error = err {
                print("Failed to set remote answer SDP: \(error)")
                return
            }
        }
    }
    
    func receiveCandidate(candidate: RTCIceCandidate) {
        self.peerConnection?.add(candidate) { err in
            if let error = err {
                print("Failed to set ice candidate: \(error.localizedDescription)")
            }
        }
    }
    
    // MARK: - Private Setup Methods
    private func setupPeerConnection() -> RTCPeerConnection? {
        let rtcConf = RTCConfiguration()
        
        // Varsayılan ICE sunucuları
        var iceServers: [RTCIceServer] = [
            RTCIceServer(urlStrings: ["stun:stun.l.google.com:19302"])
        ]
        
        // Config'den gelen TURN sunucularını ekle
        if let config = sdkConfig {
            for turn in config.turnServers {
                if turn.username.isEmpty {
                    iceServers.append(RTCIceServer(urlStrings: turn.urls))
                } else {
                    iceServers.append(RTCIceServer(
                        urlStrings: turn.urls,
                        username: turn.username,
                        credential: turn.credential
                    ))
                }
            }
        }
        
        rtcConf.iceServers = iceServers
        rtcConf.sdpSemantics = .unifiedPlan
        rtcConf.bundlePolicy = .maxBundle
        rtcConf.rtcpMuxPolicy = .require
        rtcConf.tcpCandidatePolicy = .enabled
        rtcConf.iceTransportPolicy = .all
        
        let mediaConstraints = RTCMediaConstraints(
            mandatoryConstraints: nil,
            optionalConstraints: ["DtlsSrtpKeyAgreement": "true"]
        )
        
        guard let pc = self.peerConnectionFactory.peerConnection(
            with: rtcConf,
            constraints: mediaConstraints,
            delegate: self
        ) else {
            print("❌ HATA: PeerConnection oluşturulamadı.")
            return nil
        }
        
        return pc
    }
    
    private func setupView() {
        // Remote View
        self.remoteRenderView = RTCMTLVideoView()
        remoteRenderView?.delegate = self
        remoteRenderView!.videoContentMode = .scaleAspectFill
        remoteRenderView!.autoresizingMask = [.flexibleWidth, .flexibleHeight] // Boyutlandırma için eklendi
        remoteView = UIView()
        remoteView.addSubview(remoteRenderView!)
        
        // Local View
        self.localRenderView = RTCMTLVideoView()
        localRenderView!.delegate = self
        localRenderView!.videoContentMode = .scaleAspectFill
        localRenderView!.autoresizingMask = [.flexibleWidth, .flexibleHeight] // Boyutlandırma için eklendi
        localView = UIView()
        localView.addSubview(localRenderView!)
    }
    
    private func setupLocalTracks() {
        if self.channels.video {
            self.localVideoTrack = createVideoTrack()
        }
        if self.channels.audio {
            self.localAudioTrack = createAudioTrack()
        }
    }
    
    private func createAudioTrack() -> RTCAudioTrack {
        let audioConstrains = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let audioSource = self.peerConnectionFactory.audioSource(with: audioConstrains)
        let audioTrack = self.peerConnectionFactory.audioTrack(with: audioSource, trackId: "audio0")
        return audioTrack
    }
    
    private func createVideoTrack() -> RTCVideoTrack {
        let source = self.peerConnectionFactory.videoSource()
        self.videoSource = source
        
        #if targetEnvironment(simulator)
            print("Running on simulator: Using File Capturer")
            self.videoCapturer = RTCFileVideoCapturer(delegate: source)
        #else
            print("Running on device: Using Camera Capturer")
            self.videoCapturer = RTCCameraVideoCapturer(delegate: source)
        #endif
        
        return self.peerConnectionFactory.videoTrack(with: source, trackId: "video0")
    }
    
    private func startCaptureLocalVideo(cameraPositon: AVCaptureDevice.Position, videoWidth: Int, videoHeight: Int?, videoFps: Int) {
        if let capturer = self.videoCapturer as? RTCCameraVideoCapturer {
            var targetDevice: AVCaptureDevice?
            var targetFormat: AVCaptureDevice.Format?
            
            let devices = RTCCameraVideoCapturer.captureDevices()
            devices.forEach { (device) in
                if device.position == cameraPositon {
                    targetDevice = device
                }
            }
            
            guard let device = targetDevice else { return }
            
            let formats = RTCCameraVideoCapturer.supportedFormats(for: device)
            formats.forEach { (format) in
                for _ in format.videoSupportedFrameRateRanges {
                    let description = format.formatDescription as CMFormatDescription
                    let dimensions = CMVideoFormatDescriptionGetDimensions(description)
                    
                    if dimensions.width == videoWidth && dimensions.height == videoHeight ?? 0 {
                        targetFormat = format
                    } else if dimensions.width == videoWidth {
                        targetFormat = format
                    }
                }
            }
            
            if let format = targetFormat {
                capturer.startCapture(with: device, format: format, fps: videoFps)
            }
            
        } else if let capturer = self.videoCapturer as? RTCFileVideoCapturer {
            if Bundle.main.path(forResource: "sample", ofType: "mp4") != nil {
                capturer.startCapturing(fromFileNamed: "sample.mp4") { err in
                    print(err as Any)
                }
            } else {
                print("Simulator video file (sample.mp4) not found in bundle.")
            }
        }
    }
    
    // MARK: - Signaling Helpers
    private func makeOffer(onSuccess: @escaping (RTCSessionDescription) -> Void) {
        self.peerConnection?.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { (sdp, err) in
            if let error = err {
                print("Error making offer: \(error)")
                return
            }
            
            if let offerSDP = sdp {
                self.peerConnection!.setLocalDescription(offerSDP, completionHandler: { (err) in
                    if let error = err {
                        print("Error setting local offer: \(error)")
                        return
                    }
                    onSuccess(offerSDP)
                })
            }
        }
    }
    
    private func makeAnswer(onCreateAnswer: @escaping (RTCSessionDescription) -> Void) {
        self.peerConnection!.answer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { (answerSessionDescription, err) in
            if let error = err {
                print("Error making answer: \(error)")
                return
            }
            
            if let answerSDP = answerSessionDescription {
                self.peerConnection!.setLocalDescription(answerSDP, completionHandler: { (err) in
                    if let error = err {
                        print("Error setting local answer: \(error)")
                        return
                    }
                    onCreateAnswer(answerSDP)
                })
            }
        }
    }
    
    // MARK: - Connection State Handlers
    private func onConnected() {
        self.isConnected = true
        DispatchQueue.main.async {
            self.remoteRenderView?.isHidden = false
            self.sdkDelegate?.didChangeConnectionStatus(.connected)
        }
    }
    
    private func onDisConnected() {
        self.isConnected = false
        DispatchQueue.main.async {
            self.peerConnection?.close()
            self.peerConnection = nil
            self.remoteRenderView?.isHidden = true
            self.sdkDelegate?.didChangeConnectionStatus(.disconnected)
        }
    }
}

// MARK: - RTCPeerConnectionDelegate
extension WebRTCClient {
    
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        switch newState {
        case .connected, .completed:
            if !self.isConnected {
                self.onConnected()
                self.sdkDelegate?.didChangePeerConnectionStatus(connected: true)
            }
        default:
            if self.isConnected && (newState == .disconnected || newState == .failed || newState == .closed) {
                self.onDisConnected()
                sdkDelegate?.didChangePeerConnectionStatus(connected: false)
            }
        }
        
        DispatchQueue.main.async {
            self.sdkDelegate?.didChangeIceConnectionState(newState)
        }
    }
    
    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        self.onIceCandidate?(candidate)
    }
    
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {
        print("Did add remote stream (Plan-B callback) — UNIFIED_PLAN modunda onTrack kullanılıyor")
        self.remoteStream = stream
        print("ℹ️ [didAdd stream] UNIFIED_PLAN: video track sink'e burada EKLENMİYOR, onTrack bekleniyor.")
        
        if let audioTrack = stream.audioTracks.first {
            print("Remote audio track found")
            audioTrack.source.volume = 10
        }
    }
    
    // KRİTİK: UNIFIED_PLAN modunda remote track'ler bu callback ile gelir
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams: [RTCMediaStream]) {
        let track = rtpReceiver.track
        print("onTrack (Unified Plan): kind=\(track?.kind ?? "nil"), id=\(track?.trackId ?? "nil"), enabled=\(track?.isEnabled ?? false)")
        
        if let videoTrack = track as? RTCVideoTrack {
            print("✅ Remote VIDEO track bulundu (id=\(videoTrack.trackId))")
            videoTrack.isEnabled = true
            
            DispatchQueue.main.async {
                // Güvenlik amaçlı: Frame sıfırsa bir başlangıç değeri ver
                if self.remoteRenderView?.frame == .zero {
                    print("⚠️ remoteRenderView frame .zero! Ebeveyn bounds ile güncelleniyor.")
                    self.remoteRenderView?.frame = self.remoteView.bounds
                }
                
                if let oldTrack = self.currentRemoteVideoTrack, oldTrack != videoTrack {
                    oldTrack.remove(self.remoteRenderView!)
                }
                
                self.currentRemoteVideoTrack = videoTrack
                videoTrack.add(self.remoteRenderView!)
                
                self.remoteRenderView?.isHidden = false
                self.remoteView.bringSubviewToFront(self.remoteRenderView!)
                
                print("📹 Video Track RTCMTLVideoView'a eklendi ve görünür yapıldı.")
                
                // SDK Delegate'e bildir
                self.sdkDelegate?.didReceiveRemoteVideoTrack(videoTrack)
            }
        }
        
        if let audioTrack = track as? RTCAudioTrack {
            print("✅ Remote AUDIO track bulundu (onTrack)")
            audioTrack.source.volume = 10
        }
    }
    
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {
        print("Did remove remote stream")
    }
    
    func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    
    func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        let label = dataChannel.label;
        print("📡 JVB tarafından DataChannel açıldı: \(label)")
        
        if self.dataChannel == nil || label == "bridge-channel" {
            self.dataChannel = dataChannel
            self.setupDataChannel(dataChannel)
            
            if dataChannel.readyState == .open {
                self.onBridgeChannelOpen()
            }
        }
    }
    
    // MARK: - DataChannel Support
    private func setupDataChannel(_ dc: RTCDataChannel) {
        dc.delegate = self
    }
    
    private func onBridgeChannelOpen() {
        print("📡 bridge-channel AÇILDI! JVB'ye istek gönderiliyor...")
        
        let clientHello = """
        {"colibriClass": "ClientHello"}
        """
        self.actuallySendDCMessage(clientHello)
        
        let simpleConstraints = """
        {"colibriClass": "ReceiverVideoConstraints", "lastN": 20, "defaultConstraints": {"maxHeight": 720}}
        """
        self.sendDataChannelMessage(simpleConstraints)
        
        for (_, msg) in dcMessageQueue {
            actuallySendDCMessage(msg)
        }
        dcMessageQueue.removeAll()
        
        // Delegate'e bildir
        DispatchQueue.main.async {
            self.onDataChannelOpen?()
            self.sdkDelegate?.didDataChannelOpen()
        }
    }
    
    /// Gateway'den gelen mesajı DataChannel üzerinden JVB'ye iletir
    func sendDataChannelMessage(_ message: String) {
        if let dc = dataChannel, dc.readyState == .open {
            actuallySendDCMessage(message)
        } else {
            print("⚠️ DataChannel henüz açık değil, mesaj kuyruğa alındı")
            
            // Eğer mesaj bir Colibri mesajıysa (JSON), tipine göre overwrite et
            if let data = message.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let colibriClass = json["colibriClass"] as? String {
                dcMessageQueue[colibriClass] = message
            } else {
                dcMessageQueue[UUID().uuidString] = message
            }
        }
    }
    
    private func actuallySendDCMessage(_ message: String) {
        guard let dc = dataChannel, dc.readyState == .open else { return }
        if let data = message.data(using: .utf8) {
            let buffer = RTCDataBuffer(data: data, isBinary: false)
            let success = dc.sendData(buffer)
            if success {
                print("✅ DataChannel → JVB mesaj gönderildi: \(message.prefix(100))")
            } else {
                print("❌ DataChannel mesaj gönderilemedi")
            }
        }
    }
}

// MARK: - RTCDataChannelDelegate
extension WebRTCClient: RTCDataChannelDelegate {
    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        print("📡 DataChannel [\(dataChannel.label)] state: \(dataChannel.readyState.rawValue)")
        if dataChannel.readyState == .open {
            onBridgeChannelOpen()
        }
    }
    
    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard let msgStr = String(data: buffer.data, encoding: .utf8) else { return }
        
        if let jsonData = msgStr.data(using: .utf8),
           let json = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
           let colibriClass = json["colibriClass"] as? String {
            switch colibriClass {
            case "ServerHello":
                print("📡 JVB ServerHello alındı — bridge-channel tamamen aktif!")
            case "EndpointConnectivityStatusChangeEvent":
                let endpoint = json["endpoint"] as? String ?? "?"
                let active = json["active"] as? Bool ?? false
                print("📡 JVB Endpoint \(endpoint): active=\(active)")
            case "ForwardedSources":
                print("📡 JVB ForwardedSources: \(msgStr.prefix(200))")
            case "SenderSourceConstraints":
                print("📡 JVB SenderSourceConstraints: \(msgStr.prefix(150))")
            default:
                print("📡 JVB DataChannel mesajı (\(colibriClass)): \(msgStr.prefix(100))")
            }
        } else {
            print("📡 DataChannel mesaj: \(msgStr.prefix(100))")
        }
        
        DispatchQueue.main.async {
            self.remoteRenderView?.frame = CGRect(x: 0, y: 0, width: UIScreen.main.bounds.width, height: UIScreen.main.bounds.height)
            self.sdkDelegate?.didReceiveDataChannelMessage(msgStr)
        }
    }
}

// MARK: - RTCVideoViewDelegate
extension WebRTCClient {
    func videoView(_ videoView: RTCVideoRenderer, didChangeVideoSize size: CGSize) {
        DispatchQueue.main.async {
            if videoView.isEqual(self.localRenderView) {
                self.localRenderView?.frame = self.localView.bounds
            } else if videoView.isEqual(self.remoteRenderView!) {
                self.remoteRenderView?.frame = self.remoteView.bounds
            }
        }
    }
}

// MARK: - Public Control Methods
extension WebRTCClient {
    func toggleVideo(enable: Bool) {
        localVideoTrack.isEnabled = enable
    }
    
    func toggleAudio(enable: Bool) {
        localAudioTrack.isEnabled = enable
    }
    
    func switchCamera() {
        guard !isSwitchingCamera else { return }
        guard let capturer = self.videoCapturer as? RTCCameraVideoCapturer else { return }
        
        isSwitchingCamera = true
        capturer.stopCapture { [weak self] in
            guard let self = self else { return }
            self.useFrontCamera.toggle()
            let newPosition: AVCaptureDevice.Position = self.useFrontCamera ? .front : .back
            
            self.startCaptureLocalVideo(
                cameraPositon: newPosition,
                videoWidth: 720,
                videoHeight: 1280,
                videoFps: 30
            )
            self.isSwitchingCamera = false
        }
    }
}