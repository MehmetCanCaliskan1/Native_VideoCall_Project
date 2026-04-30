package com.example.jitsisdk

import org.webrtc.MediaStream
import org.webrtc.VideoTrack

/**
 * SDK'nın app katmanına bildirdiği olaylar.
 *
 * App tarafı bu interface'i implemente ederek
 * video track, bağlantı durumu ve hata bilgilerini alır.
 */
interface NativeVideoCallDelegate {

    /**
     * Yerel kamera stream'i hazır olduğunda çağrılır.
     * App bu stream'deki video track'i bir SurfaceViewRenderer'a bağlamalıdır.
     */
    fun onLocalStreamReady(localStream: MediaStream)

    /**
     * Remote video track geldiğinde çağrılır (Unified Plan — onTrack).
     * App bu track'i remoteView'a addSink() ile bağlamalıdır.
     */
    fun onRemoteVideoTrackReceived(videoTrack: VideoTrack)

    /**
     * Remote stream kaldırıldığında çağrılır (karşı taraf çıktı).
     */
    fun onRemoteStreamRemoved()

    /**
     * Bağlantı durumu değiştiğinde çağrılır.
     */
    fun onConnectionStatusChanged(status: ConnectionStatus)

    /**
     * Peer bağlantı durumu değiştiğinde çağrılır.
     */
    fun onPeerConnectionStatusChanged(connected: Boolean)
}
