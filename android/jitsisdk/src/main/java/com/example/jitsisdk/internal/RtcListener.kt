package com.example.jitsisdk.internal

import org.webrtc.MediaStream
import org.webrtc.VideoTrack

/**
 * SDK içi callback interface'i.
 * NativeVideoCallSDK bu interface'i implemente eder ve
 * olayları dışarıya NativeVideoCallDelegate üzerinden iletir.
 */
internal interface RtcListener {
    fun onStatusChanged(newStatus: String)

    fun onAddLocalStream(localStream: MediaStream)
    fun onRemoveLocalStream(localStream: MediaStream)

    fun onAddRemoteStream(remoteStream: MediaStream)
    fun onAddRemoteVideoTrack(videoTrack: VideoTrack) {}
    fun onRemoveRemoteStream()

    fun onPeersConnectionStatusChange(success: Boolean)
}
