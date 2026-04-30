import Foundation
import WebRTC
import AVFoundation

protocol WebRTCClientDelegate: AnyObject {
    func didGenerateCandidate(iceCandidate: RTCIceCandidate)
    func didIceConnectionStateChanged(iceConnectionState: RTCIceConnectionState)
    func didConnectWebRTC()
    func didDisconnectWebRTC()
    func onPeersConnectionStatusChange(connected: Bool)
    // KRİTİK: UNIFIED_PLAN modunda remote video track geldiğinde UI'yı bilgilendirir
    func didReceiveRemoteVideoTrack(videoTrack: RTCVideoTrack)
    // KRİTİK: DataChannel lifecycle — JVB'ye ReceiverVideoConstraints göndermek için
    func didDataChannelOpen()
    func didReceiveDataChannelMessage(message: String)
}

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
    // KRİTİK: Remote video track lifecycle yönetimi — renegotiation sırasında eski track'i düzgün kaldırmak için
    private var currentRemoteVideoTrack: RTCVideoTrack?
    
    // KRİTİK: DataChannel — JVB'ye ReceiverVideoConstraints göndermek için ZORUNLU
    private var dataChannel: RTCDataChannel?
    private var dcMessageQueue: [String] = []
    
    private var channels: (video: Bool, audio: Bool) = (false, false)
    private var useFrontCamera = true
    private var videoSource: RTCVideoSource?
    private var isSwitchingCamera = false
    
    weak var delegate: WebRTCClientDelegate?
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
    func setup(videoTrack: Bool, audioTrack: Bool, customFrameCapturer: Bool) {
        print("WebRTC Client Setup")
        self.channels.video = videoTrack
        self.channels.audio = audioTrack
        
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
        localRenderView?.frame = localView.frame
    }
    
    func setupRemoteViewFrame(frame: CGRect) {
        remoteView.frame = frame
        remoteRenderView?.frame = remoteView.frame
    }
    
    // MARK: - Connect / Disconnect
    func connect(onSuccess: @escaping (RTCSessionDescription) -> Void) {
        self.peerConnection = setupPeerConnection()
        self.peerConnection!.delegate = self
        
        if self.channels.video {
            self.peerConnection!.add(localVideoTrack, streamIds: ["stream0"])
        }
        if self.channels.audio {
            self.peerConnection!.add(localAudioTrack, streamIds: ["stream0"])
        }
        
        makeOffer(onSuccess: onSuccess)
    }
    
    func disconnect() {
        if self.peerConnection != nil {
            self.peerConnection!.close()
        }
    }
    
    // MARK: - Signaling Handling
    func receiveOffer(offerSDP: RTCSessionDescription, onCreateAnswer: @escaping (RTCSessionDescription) -> Void) {
        if self.peerConnection == nil {
            print("Offer received, creating peer connection")
            self.peerConnection = setupPeerConnection()
            self.peerConnection!.delegate = self
            
            if self.channels.video {
                self.peerConnection!.add(localVideoTrack, streamIds: ["stream-0"])
            }
            if self.channels.audio {
                self.peerConnection!.add(localAudioTrack, streamIds: ["stream-0"])
            }
            
            // KRİTİK: bridge-channel DataChannel oluştur (Jitsi standardı)
            // JVB bu kanal üzerinden ReceiverVideoConstraints bekler
            let dcConfig = RTCDataChannelConfiguration()
            if let dc = self.peerConnection!.dataChannel(forLabel: "bridge-channel", configuration: dcConfig) {
                self.dataChannel = dc
                self.setupDataChannel(dc)
                print("✅ Proaktif bridge-channel DataChannel oluşturuldu")
            } else {
                print("⚠️ bridge-channel DataChannel oluşturulamadı")
            }
        }
        
        self.peerConnection!.setRemoteDescription(offerSDP) { (err) in
            if let error = err {
                print("Failed to set remote offer SDP: \(error)")
                return
            }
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
        rtcConf.iceServers = [
            RTCIceServer(urlStrings: ["stun:stun.l.google.com:19302"]),
            RTCIceServer(
                urlStrings: ["turns:global.relay.metered.ca:443?transport=tcp"],
                username: "cbed5ed13e67a0e746979a5b",
                credential: "Cy6b78fOFK5r8GZ5"
            ),
            RTCIceServer(
                urlStrings: ["turn:global.relay.metered.ca:80?transport=tcp"],
                username: "cbed5ed13e67a0e746979a5b",
                credential: "Cy6b78fOFK5r8GZ5"
            ),
            RTCIceServer(
                urlStrings: ["turn:global.relay.metered.ca:80"],
                username: "cbed5ed13e67a0e746979a5b",
                credential: "Cy6b78fOFK5r8GZ5"
            )
        ]
        
        rtcConf.sdpSemantics = .unifiedPlan
        rtcConf.bundlePolicy = .maxBundle
        rtcConf.rtcpMuxPolicy = .require
        rtcConf.tcpCandidatePolicy = .enabled
        
        // DÜZELTME 1: .relay yerine .all yapıyoruz ki yerel ağda da çalışsın
        rtcConf.iceTransportPolicy = .all
        
        let mediaConstraints = RTCMediaConstraints(
            mandatoryConstraints: nil,
            optionalConstraints: ["DtlsSrtpKeyAgreement": "true"]
        )
        
        // KRİTİK: iOS Ses Konfigürasyonu (RTCAudioSession)
        // Loglardaki -50 hatasını önlemek ve sesi ahize yerine hoparlöre yönlendirmek için gereklidir.
        let audioSession = RTCAudioSession.sharedInstance()
        audioSession.lockForConfiguration()
        do {
            // Sesi hem oynatmak hem kaydetmek için, varsayılan olarak hoparlöre ve Bluetooth'a izin vererek ayarla
            try audioSession.setCategory(.playAndRecord,
                                         with: [.defaultToSpeaker, .allowBluetooth])
            
            // Görüntülü konuşma moduna al (Echo cancellation vs. için optimize eder)
            try audioSession.setMode(.videoChat)
            try audioSession.setActive(true)
            print("✅ iOS RTCAudioSession başarıyla yapılandırıldı (Speaker mode)")
        } catch {
            print("❌ WebRTC Audio Session ayarlanırken hata oluştu: \(error.localizedDescription)")
        }
        audioSession.unlockForConfiguration()
        
        // Factory'nin var olduğundan emin olalım
        guard let pc = self.peerConnectionFactory.peerConnection(
            with: rtcConf,
            constraints: mediaConstraints,
            delegate: self
        ) else {
            print("❌ HATA: PeerConnection oluşturulamadı. Konfigürasyonu kontrol et.")
            // fatalError kullanma, uygulamanın çökmesini engellemek için nil dön
            return nil
        }
        
        return pc
    }
    private func setupView() {
        // Local View
        localRenderView = RTCMTLVideoView()
        localRenderView!.delegate = self
        localRenderView!.videoContentMode = .scaleAspectFill // Tam ekran dolgusu
        localView = UIView()
        localView.addSubview(localRenderView!)
        
        // Remote View
        remoteRenderView = RTCMTLVideoView()
        remoteRenderView?.delegate = self
        remoteRenderView!.videoContentMode = .scaleAspectFill // Tam ekran dolgusu
        remoteView = UIView()
        remoteView.addSubview(remoteRenderView!)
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
            // Simulator Support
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
            self.delegate?.didConnectWebRTC()
        }
    }
    
    private func onDisConnected() {
        self.isConnected = false
        DispatchQueue.main.async {
            self.peerConnection?.close()
            self.peerConnection = nil
            self.remoteRenderView?.isHidden = true
            self.delegate?.didDisconnectWebRTC()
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
                self.delegate?.onPeersConnectionStatusChange(connected: true)
            }
        default:
            if self.isConnected && (newState == .disconnected || newState == .failed || newState == .closed) {
                self.onDisConnected()
                delegate?.onPeersConnectionStatusChange(connected: false)
            }
        }
        
        DispatchQueue.main.async {
            self.delegate?.didIceConnectionStateChanged(iceConnectionState: newState)
        }
    }
    
    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        self.delegate?.didGenerateCandidate(iceCandidate: candidate)
    }
    
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {
        print("Did add remote stream (Plan-B callback) — UNIFIED_PLAN modunda onTrack kullanılıyor")
        self.remoteStream = stream
        
        // KRİTİK: UNIFIED_PLAN modunda bu callback onTrack'tan ÖNCE tetiklenebilir.
        // Çift binding'i önlemek için burada DOĞRUDAN render view'a ekleme YAPMIYORUZ.
        // Remote video track yönetimi didAdd rtpReceiver (onTrack) üzerinden yapılacak.
        print("ℹ️ [didAdd stream] UNIFIED_PLAN: video track sink'e burada EKLENMİYOR, onTrack bekleniyor.")
        
        if let audioTrack = stream.audioTracks.first {
            print("Remote audio track found")
            audioTrack.source.volume = 10
        }
    }
    
    // KRİTİK: UNIFIED_PLAN modunda remote track'ler bu callback ile gelir
    // source-add renegotiation sonrası yeni video track'ler burada yakalanır
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams: [RTCMediaStream]) {
        let track = rtpReceiver.track
        print("onTrack (Unified Plan): kind=\(track?.kind ?? "nil"), id=\(track?.trackId ?? "nil"), enabled=\(track?.isEnabled ?? false)")
        
      if let videoTrack = track as? RTCVideoTrack {
    print("✅ Remote VIDEO track bulundu (id=\(videoTrack.trackId))")
    
    // ZORLAMA: Bazı Jitsi versiyonlarında track disabled gelebilir
    videoTrack.isEnabled = true 
    
    DispatchQueue.main.async {
        // RenderView'ın frame'ini kontrol et (Görüntünün oluşması için 0 olmamalı)
        if self.remoteRenderView?.frame == .zero {
            self.remoteRenderView?.frame = self.remoteView.bounds
        }
        
        if let oldTrack = self.currentRemoteVideoTrack, oldTrack != videoTrack {
            oldTrack.remove(self.remoteRenderView!)
        }
        
        self.currentRemoteVideoTrack = videoTrack
        videoTrack.add(self.remoteRenderView!)
        
        // MetalView'ın render yapması için görünür olduğundan emin ol
        self.remoteRenderView?.isHidden = false
        self.remoteView.bringSubviewToFront(self.remoteRenderView!)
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
        
        // bridge-channel ise kaydet ve observer ekle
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
    
    // 1. ClientHello gönder (JVB'nin ServerHello dönmesi ve kanalı doğrulaması için kritik)
    let clientHello = """
    {"colibriClass": "ClientHello"}
    """
    self.actuallySendDCMessage(clientHello)
    
    // 2. ReceiverVideoConstraints - JVB'ye "bana video gönder" diyoruz
    let simpleConstraints = """
    {"colibriClass": "ReceiverVideoConstraints", "lastN": 20, "defaultConstraints": {"maxHeight": 720}}
    """
    self.sendDataChannelMessage(simpleConstraints)
        // Bekleyen mesajları gönder
        for msg in dcMessageQueue {
            actuallySendDCMessage(msg)
        }
        dcMessageQueue.removeAll()
        
        // Delegate'e bildir
        DispatchQueue.main.async {
            self.delegate?.didDataChannelOpen()
        }
    }
    
    /// Gateway'den gelen mesajı DataChannel üzerinden JVB'ye iletir
    func sendDataChannelMessage(_ message: String) {
        if let dc = dataChannel, dc.readyState == .open {
            actuallySendDCMessage(message)
        } else {
            print("⚠️ DataChannel henüz açık değil, mesaj kuyruğa alındı")
            dcMessageQueue.append(message)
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
        
        // JSON bazlı JVB mesajlarını logla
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
        
        // Delegate'e bildir
        DispatchQueue.main.async {
            self.delegate?.didReceiveDataChannelMessage(message: msgStr)
        }
    }
}

// MARK: - RTCVideoViewDelegate
// MARK: - RTCVideoViewDelegate
extension WebRTCClient {
    func videoView(_ videoView: RTCVideoRenderer, didChangeVideoSize size: CGSize) {
        // Matematiksel hesaplamaları sildik! 
        // Sadece renderView'ın, parentView'ı tam kapladığından emin oluyoruz.
        
        if videoView.isEqual(localRenderView) {
            localRenderView?.frame = localView.bounds
        } else if videoView.isEqual(remoteRenderView!) {
            remoteRenderView?.frame = remoteView.bounds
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
                videoWidth: 640,
                videoHeight: 640 * 16 / 9,
                videoFps: 30
            )
            self.isSwitchingCamera = false
        }
    }
}
