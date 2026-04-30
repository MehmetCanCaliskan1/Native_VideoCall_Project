import Foundation
import SocketIO
import WebRTC

/// Socket.IO ile gateway arasındaki sinyal alışverişini yönetir.
/// CallViewController'daki socket handler'lar buraya taşındı.
class SignalingManager {
    
    private let manager: SocketManager
    private let socket: SocketIOClient
    private let config: SDKConfig
    
    var targetSocketId: String?
    
    // Callbacks — SDK bu closure'ları bağlar
    var onRoomJoined: ((_ isHost: Bool, _ users: [[String: Any]]?) -> Void)?
    var onWaitingApproval: (() -> Void)?
    var onJoinRequest: ((_ requesterId: String, _ requesterName: String) -> Void)?
    var onJoinRejected: (() -> Void)?
    var onUserDisconnected: ((_ username: String) -> Void)?
    var onOfferReceived: ((_ sdp: String, _ from: String, _ isRenegotiation: Bool) -> Void)?
    var onAnswerReceived: ((_ sdp: String) -> Void)?
    var onIceCandidateReceived: ((_ candidate: String, _ sdpMLineIndex: Int32, _ sdpMid: String?) -> Void)?
    var onDataChannelRelayMessage: ((_ message: String) -> Void)?
    
    init(config: SDKConfig) {
        self.config = config
        self.manager = SocketManager(
            socketURL: URL(string: config.serverUrl)!,
            config: [.log(true), .compress]
        )
        self.socket = manager.defaultSocket
    }
    
    func connect(roomId: String, username: String) {
        setupSocketHandlers(roomId: roomId, username: username)
        socket.connect()
    }
    
    func disconnect() {
        socket.disconnect()
    }
    
    var socketId: String? {
        return socket.sid
    }
    
    // MARK: - SDP/ICE Gönderme
    
    func sendSDP(sessionDescription: RTCSessionDescription, to targetId: String) {
        var type = ""
        if sessionDescription.type == .offer {
            type = "offer"
        } else if sessionDescription.type == .answer {
            type = "answer"
        }
        
        let sdpPayload: [String: Any] = [
            "type": type,
            "sdp": sessionDescription.sdp
        ]
        
        let payload: [String: Any] = [
            "to": targetId,
            type: sdpPayload
        ]
        
        print("Sinyal gönderiliyor: \(socket.sid ?? "unknown") -> \(targetId)")
        socket.emit("webrtc-\(type)", payload)
    }
    
    func sendCandidate(iceCandidate: RTCIceCandidate, to targetId: String) {
        let candidate: [String: Any] = [
            "candidate": iceCandidate.sdp,
            "sdpMid": iceCandidate.sdpMid ?? "",
            "sdpMLineIndex": iceCandidate.sdpMLineIndex
        ]
        
        let payload: [String: Any] = [
            "to": targetId,
            "candidate": candidate
        ]
        
        socket.emit("webrtc-ice", payload)
    }
    
    func emitDataChannelOpen() {
        socket.emit("datachannel-open", [String: Any]())
    }
    
    func emitHandleJoinRequest(decision: String, requesterId: String, requesterName: String) {
        socket.emit("handle-join-request", [
            "decision": decision,
            "requesterId": requesterId,
            "requesterName": requesterName
        ])
    }
    
    // MARK: - Socket Handlers
    
    private func setupSocketHandlers(roomId: String, username: String) {
        socket.on(clientEvent: .connect) { [weak self] data, ack in
            guard let self = self else { return }
            print("socket connected")
            
            let payload: [String: Any] = [
                "roomId": roomId,
                "username": username.isEmpty ? "iOS User" : username
            ]
            
            self.socket.emit("join-room", payload)
        }
        
        socket.on(clientEvent: .disconnect) { data, ack in
            print("socket disconnected")
        }
        
        // Host iseniz, odaya girmek isteyen biri olduğunda tetiklenir
        socket.on("join-request") { [weak self] data, _ in
            guard let self = self,
                  let payload = data as? [[String: Any]],
                  let requesterId = payload[0]["socketId"] as? String,
                  let requesterName = payload[0]["username"] as? String else { return }
            
            self.onJoinRequest?(requesterId, requesterName)
        }
        
        socket.on("join-rejected") { [weak self] _, _ in
            self?.onJoinRejected?()
        }
        
        // Backend onaylayınca
        socket.on("room-joined") { [weak self] data, ack in
            guard let self = self,
                  let args = data as? [[String: Any]],
                  let firstArg = args.first else { return }
            
            let isHost = firstArg["isHost"] as? Bool ?? false
            let users = firstArg["users"] as? [[String: Any]]
            
            // Listedeki diğer kullanıcıyı hedef seç (Kendimiz hariç olan)
            if let users = users {
                if let peer = users.first(where: { ($0["socketId"] as? String) != self.socket.sid }) {
                    self.targetSocketId = peer["socketId"] as? String
                }
            }
            
            self.onRoomJoined?(isHost, users)
        }
        
        socket.on("webrtc-offer") { [weak self] data, ack in
            guard let payload = data as? [[String: Any]],
                  let fromId = payload[0]["from"] as? String,
                  let offerData = payload[0]["offer"] as? [String: Any],
                  let sdp = offerData["sdp"] as? String else { return }
            
            let isRenegotiation = payload[0]["isRenegotiation"] as? Bool ?? false
            
            if isRenegotiation {
                print("🔄 Renegotiation Offer alındı (source-add/remove), gönderen: \(fromId)")
            } else {
                print("Offer alındı, gönderen: \(fromId)")
            }
            
            self?.targetSocketId = fromId
            self?.onOfferReceived?(sdp, fromId, isRenegotiation)
        }
        
        socket.on("webrtc-answer") { [weak self] data, ack in
            guard let payload = data as? [[String: Any]],
                  let answerData = payload[0]["answer"] as? [String: Any],
                  let sdp = answerData["sdp"] as? String else { return }
            
            print("Answer alındı")
            self?.onAnswerReceived?(sdp)
        }
        
        socket.on("webrtc-ice") { [weak self] data, ack in
            guard let payload = data as? [[String: Any]],
                  let candidateWrap = payload[0]["candidate"] as? [String: Any],
                  let candidateSdp = candidateWrap["candidate"] as? String,
                  let sdpMLineIndex = candidateWrap["sdpMLineIndex"] as? Int32 else { return }
            
            print("ICE Candidate alındı")
            self?.onIceCandidateReceived?(candidateSdp, sdpMLineIndex, candidateWrap["sdpMid"] as? String)
        }
        
        socket.on("user-disconnected") { [weak self] data, _ in
            var leaverName = "Misafir"
            if let args = data as? [[String: Any]],
               let firstArg = args.first,
               let username = firstArg["username"] as? String {
                leaverName = username
            }
            
            print("\(leaverName) odadan ayrıldı.")
            self?.onUserDisconnected?(leaverName)
        }
        
        socket.on("waiting-approval") { [weak self] _, _ in
            self?.onWaitingApproval?()
        }
        
        // KRİTİK: Gateway'den gelen DataChannel mesajlarını JVB'ye ilet
        socket.on("send-via-datachannel") { [weak self] data, ack in
            guard let self = self else { return }
            if let payload = data as? [[String: Any]],
               let firstArg = payload.first,
               let message = firstArg["message"] as? String {
                print("📡 Gateway'den 'send-via-datachannel' alındı, JVB'ye iletiliyor...")
                self.onDataChannelRelayMessage?(message)
            }
        }
    }
}
