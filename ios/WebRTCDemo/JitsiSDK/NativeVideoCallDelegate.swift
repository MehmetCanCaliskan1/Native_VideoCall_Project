import Foundation
import WebRTC

/// SDK'nın app katmanına bildirdiği olaylar.
///
/// App tarafı bu protocol'ü implemente ederek
/// video track, bağlantı durumu ve hata bilgilerini alır.
public protocol NativeVideoCallDelegate: AnyObject {
    
    /// Yerel video view hazır olduğunda çağrılır.
    /// App bu view'ı kendi view hierarchy'sine eklemeli.
    func didReceiveLocalVideoView(_ view: UIView)
    
    /// Remote video view hazır olduğunda çağrılır.
    /// App bu view'ı kendi view hierarchy'sine eklemeli.
    func didReceiveRemoteVideoView(_ view: UIView)
    
    /// Remote video track geldiğinde çağrılır (Unified Plan — onTrack).
    func didReceiveRemoteVideoTrack(_ videoTrack: RTCVideoTrack)
    
    /// Remote stream kaldırıldığında çağrılır.
    func didRemoveRemoteStream()
    
    /// Bağlantı durumu değiştiğinde çağrılır.
    func didChangeConnectionStatus(_ status: ConnectionStatus)
    
    /// ICE bağlantı durumu değiştiğinde çağrılır.
    func didChangeIceConnectionState(_ state: RTCIceConnectionState)
    
    /// Peer bağlantı durumu değiştiğinde çağrılır.
    func didChangePeerConnectionStatus(connected: Bool)
    
    /// DataChannel açıldığında çağrılır.
    func didDataChannelOpen()
    
    /// DataChannel mesajı alındığında çağrılır.
    func didReceiveDataChannelMessage(_ message: String)
}

// Opsiyonel callback'ler için varsayılan (boş) implementasyonlar
public extension NativeVideoCallDelegate {
    func didChangeIceConnectionState(_ state: RTCIceConnectionState) {}
    func didChangePeerConnectionStatus(connected: Bool) {}
    func didDataChannelOpen() {}
    func didReceiveDataChannelMessage(_ message: String) {}
}
