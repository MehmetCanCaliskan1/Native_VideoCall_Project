import Foundation

/// SDK bağlantı durumu.
/// App tarafı bu enum ile kullanıcıya durum bilgisi gösterebilir.
public enum ConnectionStatus: String {
    case connecting = "CONNECTING"
    case connected = "CONNECTED"
    case disconnected = "DISCONNECTED"
    case failed = "FAILED"
    case reconnecting = "RECONNECTING"
}
