import Foundation

/// SDK yapılandırma nesnesi.
///
/// - Parameters:
///   - serverUrl: Socket.IO sunucusunun adresi (ör. "https://xxx.ngrok-free.dev")
///   - turnServers: Opsiyonel TURN/STUN sunucu listesi
public struct SDKConfig {
    public let serverUrl: String
    public let turnServers: [TURNServer]
    
    public init(serverUrl: String, turnServers: [TURNServer] = []) {
        self.serverUrl = serverUrl
        self.turnServers = turnServers
    }
}

/// TURN sunucu yapılandırması
public struct TURNServer {
    public let urls: [String]
    public let username: String
    public let credential: String
    
    public init(urls: [String], username: String = "", credential: String = "") {
        self.urls = urls
        self.username = username
        self.credential = credential
    }
}
