import Foundation
import WebRTC

/// NativeVideoCallSDK — Ana public SDK facade.
///
/// Kullanım:
/// ```swift
/// let config = SDKConfig(serverUrl: "https://example.com")
/// let sdk = NativeVideoCallSDK(config: config)
/// sdk.joinRoom(roomId: "123456", username: "User", delegate: self)
/// ```
public class NativeVideoCallSDK {
    
    // MARK: - Properties
    private let config: SDKConfig
    private var webRTCClient: WebRTCClient?
    private var signalingManager: SignalingManager?
    private weak var delegate: NativeVideoCallDelegate?
    
    // State
    private var roomId: String = ""
    private var username: String = ""
    public private(set) var isCurrentUserHost: Bool = false
    
    // MARK: - Init
    
    /// SDK'yı yapılandır.
    /// - Parameter config: Sunucu URL'si ve TURN sunucu bilgilerini içeren yapılandırma
    public init(config: SDKConfig) {
        self.config = config
    }
    
    // MARK: - Public API
    
    /// Odaya katılır ve WebRTC bağlantısını başlatır.
    ///
    /// - Parameters:
    ///   - roomId: Oda kimliği
    ///   - username: Kullanıcı adı
    ///   - delegate: Olay bildirim callback'leri
    public func joinRoom(roomId: String, username: String, delegate: NativeVideoCallDelegate) {
        print("🚀 SDK: joinRoom çağrıldı! (Room: \(roomId), User: \(username))")
        self.roomId = roomId
        self.username = username
        self.delegate = delegate
        
        // 1. WebRTC Client oluştur ve yapılandır
        let client = WebRTCClient()
        client.sdkDelegate = delegate
        client.setup(videoTrack: true, audioTrack: true, customFrameCapturer: false, config: config)
        self.webRTCClient = client
        
        // View'ları delegate'e bildir
        delegate.didReceiveLocalVideoView(client.localVideoView())
        delegate.didReceiveRemoteVideoView(client.remoteVideoView())
        
        // 2. Signaling Manager oluştur
        let signaling = SignalingManager(config: config)
        self.signalingManager = signaling
        
        // WebRTC → Signaling bağlantıları
        client.onIceCandidate = { [weak self] candidate in
            guard let self = self, let targetId = self.signalingManager?.targetSocketId else { return }
            self.signalingManager?.sendCandidate(iceCandidate: candidate, to: targetId)
        }
        
        client.onDataChannelOpen = { [weak self] in
            self?.signalingManager?.emitDataChannelOpen()
        }
        
        // Signaling → WebRTC bağlantıları
        signaling.onRoomJoined = { [weak self] isHost, users in
            guard let self = self else { return }
            self.isCurrentUserHost = isHost
            
            DispatchQueue.main.async {
                self.delegate?.didChangeConnectionStatus(.connecting)
            }
            
            // Eğer biz Host değilsek, Offer'ı biz başlatırız
            if !isHost, self.signalingManager?.targetSocketId != nil {
                self.webRTCClient?.connect(onSuccess: { [weak self] offerSDP in
                    guard let self = self, let targetId = self.signalingManager?.targetSocketId else { return }
                    self.signalingManager?.sendSDP(sessionDescription: offerSDP, to: targetId)
                })
            }
        }
        
        signaling.onOfferReceived = { [weak self] sdp, fromId, isRenegotiation in
            guard let self = self else { return }
            let offerSDP = RTCSessionDescription(type: .offer, sdp: sdp)
            self.webRTCClient?.receiveOffer(offerSDP: offerSDP, onCreateAnswer: { [weak self] answerSDP in
                guard let self = self else { return }
                self.signalingManager?.sendSDP(sessionDescription: answerSDP, to: fromId)
            })
        }
        
        signaling.onAnswerReceived = { [weak self] sdp in
            let answerSDP = RTCSessionDescription(type: .answer, sdp: sdp)
            self?.webRTCClient?.receiveAnswer(answerSDP: answerSDP)
        }
        
        signaling.onIceCandidateReceived = { [weak self] candidateSdp, sdpMLineIndex, sdpMid in
            self?.webRTCClient?.receiveCandidate(
                candidate: RTCIceCandidate(
                    sdp: candidateSdp,
                    sdpMLineIndex: sdpMLineIndex,
                    sdpMid: sdpMid
                )
            )
        }
        
        signaling.onUserDisconnected = { [weak self] leaverName in
            self?.delegate?.didRemoveRemoteStream()
        }
        
        signaling.onDataChannelRelayMessage = { [weak self] message in
            self?.webRTCClient?.sendDataChannelMessage(message)
        }
        
        // 3. Bağlan
        signaling.connect(roomId: roomId, username: username)
    }
    
    /// Bağlantıyı sonlandırır ve tüm kaynakları temizler.
    public func disconnect() {
        signalingManager?.disconnect()
        webRTCClient?.disconnect()
        webRTCClient = nil
        signalingManager = nil
        delegate = nil
    }
    
    /// Ses açma/kapatma.
    public func toggleAudio(_ enable: Bool) {
        webRTCClient?.toggleAudio(enable: enable)
    }
    
    /// Video açma/kapatma.
    public func toggleVideo(_ enable: Bool) {
        webRTCClient?.toggleVideo(enable: enable)
    }
    
    /// Kamerayı ön/arka arasında değiştirir.
    public func switchCamera() {
        webRTCClient?.switchCamera()
    }
    
    /// Yerel video view'ı döndürür.
    public func localVideoView() -> UIView? {
        return webRTCClient?.localVideoView()
    }
    
    /// Remote video view'ı döndürür.
    public func remoteVideoView() -> UIView? {
        return webRTCClient?.remoteVideoView()
    }
    
    /// Yerel video view frame'ini günceller.
    public func setupLocalViewFrame(frame: CGRect) {
        webRTCClient?.setupLocalViewFrame(frame: frame)
    }
    
    /// Remote video view frame'ini günceller.
    public func setupRemoteViewFrame(frame: CGRect) {
        webRTCClient?.setupRemoteViewFrame(frame: frame)
    }
    
    /// DataChannel üzerinden mesaj gönderir.
    public func sendDataChannelMessage(_ message: String) {
        webRTCClient?.sendDataChannelMessage(message)
    }
    
    // MARK: - Host Actions
    
    /// Katılım isteğini onayla/reddet (sadece Host için).
    public func handleJoinRequest(decision: String, requesterId: String, requesterName: String) {
        signalingManager?.emitHandleJoinRequest(
            decision: decision,
            requesterId: requesterId,
            requesterName: requesterName
        )
    }
    
    // MARK: - Signaling Callbacks (App'in ihtiyaç duyabileceği)
    
    /// Katılım isteği geldiğinde çağrılacak closure
    public var onJoinRequest: ((_ requesterId: String, _ requesterName: String) -> Void)? {
        get { signalingManager?.onJoinRequest }
        set { signalingManager?.onJoinRequest = newValue }
    }
    
    /// Katılım reddedildiğinde çağrılacak closure
    public var onJoinRejected: (() -> Void)? {
        get { signalingManager?.onJoinRejected }
        set { signalingManager?.onJoinRejected = newValue }
    }
    
    /// Bekleme ekranı gösterilmesi gerektiğinde çağrılacak closure
    public var onWaitingApproval: (() -> Void)? {
        get { signalingManager?.onWaitingApproval }
        set { signalingManager?.onWaitingApproval = newValue }
    }
}
