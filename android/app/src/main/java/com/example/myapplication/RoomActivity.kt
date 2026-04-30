package com.example.myapplication

import android.Manifest
import android.animation.ObjectAnimator
import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.graphics.Point
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.Window
import android.view.WindowManager.LayoutParams
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.example.jitsisdk.ConnectionStatus
import com.example.jitsisdk.NativeVideoCallDelegate
import com.example.jitsisdk.NativeVideoCallSDK
import com.example.jitsisdk.SDKConfig
import com.google.android.material.bottomsheet.BottomSheetDialog
import org.webrtc.EglBase
import org.webrtc.MediaStream
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack
import androidx.core.graphics.toColorInt

class RoomActivity : AppCompatActivity(), NativeVideoCallDelegate {
    private var isFlashOn = false
    companion object {
        private val TAG = RoomActivity::class.java.canonicalName
        val RequiredPermissions = arrayOf(
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO
        )

        @JvmStatic
        var mediaProjectionPermissionResultData: Intent? = null
    }
    private lateinit var waitingOverlay: View
    private lateinit var mSocketAddress: String
    private lateinit var roomId: String
    private lateinit var username: String
    private val permissionChecker = PermissionChecker()

    // ✅ SDK kullanımı — eski PeerConnectionClient yerine
    private var sdk: NativeVideoCallSDK? = null
    private lateinit var eglBase: EglBase

    private lateinit var localView: SurfaceViewRenderer
    private lateinit var remoteView: SurfaceViewRenderer

    private var videoEnabled = true
    private var audioEnabled = true
    private var isAppInForeground = true
    private var needsCameraRestart = false
    private var dX = 0f
    private var dY = 0f
    private var lastAction = 0
    private var messageBottomSheet: BottomSheetDialog? = null
    // KRİTİK: Remote video track lifecycle — renegotiation'da eski track'i kaldırmak için
    private var currentRemoteVideoTrack: VideoTrack? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        setContentView(R.layout.activity_call)
        waitingOverlay = findViewById(R.id.waiting_overlay)
        waitingOverlay.visibility = View.VISIBLE
        // Use modern alternatives for deprecated flags
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    or LayoutParams.FLAG_TURN_SCREEN_ON
            )
        }

        window.addFlags(LayoutParams.FLAG_KEEP_SCREEN_ON)

        // Hide the action bar
        supportActionBar?.hide()

        // Set status bar color
        window.apply {
            addFlags(LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                @Suppress("DEPRECATION")
                statusBarColor = "#373f3d".toColorInt()
            }
        }

        mSocketAddress = getString(R.string.serverAddress)

        localView = findViewById(R.id.local_view)
        remoteView = findViewById(R.id.remote_view)

        eglBase = EglBase.create()

        localView.apply {
            init(eglBase.eglBaseContext, null)
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            setMirror(false)
            setZOrderMediaOverlay(true)
            setEnableHardwareScaler(true)
        }

        remoteView.apply {
            init(eglBase.eglBaseContext, null)
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
            setMirror(false)
            setEnableHardwareScaler(true)
        }

        roomId = intent.getStringExtra(HomeActivity.EXTRA_MESSAGE) ?: ""
        username = intent.getStringExtra(HomeActivity.EXTRA_USERNAME) ?: "Android User"

        // Initialize TextViews
        val roomIdText = findViewById<TextView>(R.id.room_id)
        roomIdText.text = "Room: $roomId"

        checkPermissions()
        init()
    }

    private fun checkPermissions() {
        permissionChecker.verifyPermissions(
            this,
            RequiredPermissions,
            object : PermissionChecker.VerifyPermissionsCallback {
                override fun onPermissionAllGranted() {}

                override fun onPermissionDeny(permissions: Array<String>) {
                    Toast.makeText(
                        this@RoomActivity,
                        "Please grant required permissions.",
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        )
    }

    private fun init() {
        // ✅ SDK ile başlat — eski PeerConnectionClient yerine
        val config = SDKConfig(
            serverUrl = mSocketAddress,
            turnUri = BuildConfig.TURN_URI,
            turnUsername = BuildConfig.TURN_USERNAME,
            turnPassword = BuildConfig.TURN_PASSWORD,
            eglBase = eglBase
        )
        sdk = NativeVideoCallSDK(this, config)

        if (PermissionChecker.hasPermissions(this, RequiredPermissions)) {
            sdk?.joinRoom(roomId, username, this)
        }

        val btnFlash = findViewById<ImageButton>(R.id.btn_flash)
        btnFlash.setOnClickListener {
            val isFront = sdk?.useFrontCamera ?: true

            if (isFront) {
                Toast.makeText(this, "Ön kamerada flaş kullanılamaz.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            isFlashOn = !isFlashOn

            val success = sdk?.toggleFlash(isFlashOn) ?: false

            if (success) {
                btnFlash.setImageResource(
                    if (isFlashOn) R.drawable.flash else R.drawable.flash_off
                )
            } else {
                isFlashOn = false
                Toast.makeText(this, "Flaş açılamadı. Arka kamerada olduğunuzdan emin olun.", Toast.LENGTH_SHORT).show()
            }
        }
        // Setup draggable local view
        val localViewContainer = findViewById<FrameLayout>(R.id.local_view_container)

        val initialParams = localViewContainer.layoutParams as FrameLayout.LayoutParams
        initialParams.width = (resources.displayMetrics.density * 112).toInt()
        initialParams.height = (resources.displayMetrics.density * 160).toInt()
        initialParams.rightMargin = (resources.displayMetrics.density * 16).toInt()
        initialParams.topMargin = (resources.displayMetrics.density * 80).toInt()
        initialParams.gravity = Gravity.TOP or Gravity.END
        localViewContainer.layoutParams = initialParams

        setupDraggableView(localViewContainer)

        // Switch camera
        val switchCamera = findViewById<ImageButton>(R.id.switch_camera)
        switchCamera.setOnClickListener {
            val currentRotation = localViewContainer.rotationY
            val targetRotation = currentRotation + 180f

            val flipAnimator = ObjectAnimator.ofFloat(localViewContainer, "rotationY", currentRotation, targetRotation)
            flipAnimator.duration = 600
            flipAnimator.start()

            if (isFlashOn) {
                isFlashOn = false
                btnFlash.setImageResource(R.drawable.flash_off)
                sdk?.toggleFlash(false)
            }
            localView.postDelayed({
                sdk?.switchCamera()
            }, 300)
        }

        // Toggle video
        val btnVideo = findViewById<ImageButton>(R.id.btn_video)
        btnVideo.setOnClickListener {
            sdk?.toggleVideo(!videoEnabled)
            videoEnabled = !videoEnabled
            btnVideo.setImageResource(
                if (videoEnabled) R.drawable.video_fill else R.drawable.video_slash_fill
            )
            localViewContainer.visibility = if (videoEnabled) View.VISIBLE else View.GONE
        }

        // Toggle audio
        val btnMute = findViewById<ImageButton>(R.id.btn_mute)
        val localMuteIndicator = findViewById<ImageView>(R.id.local_mute_indicator)

        btnMute.setOnClickListener {
            sdk?.toggleAudio(!audioEnabled)
            audioEnabled = !audioEnabled
            btnMute.setImageResource(
                if (audioEnabled) R.drawable.mic_fill else R.drawable.mic_slash_fill
            )
            localMuteIndicator.visibility = if (audioEnabled) View.GONE else View.VISIBLE
        }


        val hangUp = findViewById<ImageButton>(R.id.hang_up)
        hangUp.setOnClickListener {
            sdk?.disconnect()
            sdk = null

            messageBottomSheet?.dismiss()

            val intent = Intent(this, HomeActivity::class.java)
            intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(intent)
            finish()
        }

        localView.addFrameListener({ bitmap ->
            Log.d(TAG, "localView size: ${bitmap.width} ${bitmap.height}")

            val newWidth = (resources.displayMetrics.density * 100).toInt()
            val localAspectRatio = bitmap.height.toFloat() / bitmap.width.toFloat()
            val newHeight = (newWidth * localAspectRatio).toInt()

            val lvContainer = findViewById<FrameLayout>(R.id.local_view_container)
            val params = lvContainer.layoutParams as FrameLayout.LayoutParams
            params.width = newWidth
            params.height = newHeight
            params.rightMargin = (resources.displayMetrics.density * 16).toInt()
            params.topMargin = (resources.displayMetrics.density * 80).toInt()
            params.gravity = Gravity.TOP or Gravity.END

            runOnUiThread {
                lvContainer.layoutParams = params
            }
        }, 1F)
    }
    @SuppressLint("ClickableViewAccessibility")
    private fun setupDraggableView(view: FrameLayout) {
        view.setOnTouchListener { v, event ->
            val topBar = findViewById<View>(R.id.top_bar)
            val bottomControls = findViewById<View>(R.id.bottom_controls_container)

            val topBarBottom = topBar.height
            val bottomControlsTop = bottomControls.top

            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    dX = v.x - event.rawX
                    dY = v.y - event.rawY
                    lastAction = MotionEvent.ACTION_DOWN
                }

                MotionEvent.ACTION_MOVE -> {
                    var newX = event.rawX + dX
                    var newY = event.rawY + dY

                    val screenWidth = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        windowManager.currentWindowMetrics.bounds.width()
                    } else {
                        @Suppress("DEPRECATION")
                        val displaySize = Point()
                        @Suppress("DEPRECATION")
                        windowManager.defaultDisplay.getSize(displaySize)
                        displaySize.x
                    }

                    if (newX < 0) newX = 0f
                    if (newX + v.width > screenWidth) newX = (screenWidth - v.width).toFloat()

                    if (newY < topBarBottom) newY = topBarBottom.toFloat()
                    if (newY + v.height > bottomControlsTop) newY = (bottomControlsTop - v.height).toFloat()

                    v.x = newX
                    v.y = newY
                    lastAction = MotionEvent.ACTION_MOVE
                }

                MotionEvent.ACTION_UP -> {
                    if (lastAction == MotionEvent.ACTION_MOVE) {
                        val screenWidth2 = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            windowManager.currentWindowMetrics.bounds.width()
                        } else {
                            @Suppress("DEPRECATION")
                            val displaySize2 = Point()
                            @Suppress("DEPRECATION")
                            windowManager.defaultDisplay.getSize(displaySize2)
                            displaySize2.x
                        }

                        val currentX = v.x
                        val centerX = currentX + v.width / 2f

                        val margin = (16 * resources.displayMetrics.density).toInt()
                        val targetX = if (centerX < screenWidth2 / 2f) {
                            margin.toFloat()
                        } else {
                            (screenWidth2 - v.width - margin).toFloat()
                        }

                        v.animate()
                            .x(targetX)
                            .setDuration(200)
                            .start()
                    }
                    v.performClick()
                }

                else -> return@setOnTouchListener false
            }
            true
        }
    }


    override fun onPause() {
        super.onPause()
        isAppInForeground = false
        Log.d(TAG, "onPause - app going to background")
    }

    override fun onResume() {
        super.onResume()
        isAppInForeground = true
        Log.d(TAG, "onResume - app in foreground")

        if (needsCameraRestart) {
            Log.d(TAG, "Restarting camera after returning to foreground")
            needsCameraRestart = false
            sdk?.restartCamera()
        }
    }

    override fun onDestroy() {
        println("CallActivity onDestroy $sdk")
        sdk?.disconnect()
        sdk = null

        messageBottomSheet?.dismiss()
        messageBottomSheet = null

        localView.release()
        remoteView.release()
        eglBase.release()

        super.onDestroy()
    }

    // ===================== NativeVideoCallDelegate =====================

    override fun onLocalStreamReady(localStream: MediaStream) {
        Log.d(TAG, "onLocalStreamReady")
        val videoTrack = localStream.videoTracks[0]
        videoTrack.setEnabled(true)
        videoTrack.addSink(localView)
    }

    override fun onRemoteVideoTrackReceived(videoTrack: VideoTrack) {
        Log.i(TAG, "📹 [onRemoteVideoTrackReceived] Remote video alındı (ID=${videoTrack.id()}, enabled=${videoTrack.enabled()})")
        videoTrack.setEnabled(true)
        runOnUiThread {
            try {
                val oldTrack = currentRemoteVideoTrack
                if (oldTrack != null && oldTrack != videoTrack) {
                    Log.i(TAG, "🔄 Eski track kaldırılıyor (ID=${oldTrack.id()})")
                    try {
                        oldTrack.removeSink(remoteView)
                    } catch (e: Exception) {
                        Log.w(TAG, "⚠️ Eski track removeSink hatası (normal olabilir)", e)
                    }
                }
                currentRemoteVideoTrack = videoTrack

                waitingOverlay.visibility = View.GONE
                remoteView.visibility = View.VISIBLE
                videoTrack.addSink(remoteView)
                remoteView.requestLayout()
                Log.i(TAG, "✅ Remote video track remoteView'a bağlandı!")
            } catch (e: Exception) {
                Log.e(TAG, "❌ addSink hatası", e)
            }
        }
    }

    override fun onRemoteStreamRemoved() {
        runOnUiThread {
            remoteView.clearImage()
            remoteView.visibility = View.GONE
            Toast.makeText(this, "Görüşme sonlandırıldı.", Toast.LENGTH_LONG).show()
        }
    }

    override fun onConnectionStatusChanged(status: ConnectionStatus) {
        runOnUiThread {
            val roomIdText = findViewById<TextView>(R.id.room_id)

            when (status) {
                ConnectionStatus.CONNECTED -> {
                    roomIdText.text = "Room: $roomId (Bağlandı)"
                    roomIdText.setTextColor(Color.GREEN)
                    waitingOverlay.visibility = View.GONE
                }
                ConnectionStatus.CONNECTING -> {
                    roomIdText.text = "Room: $roomId (Bağlanıyor...)"
                    roomIdText.setTextColor(Color.YELLOW)
                }
                else -> {
                    roomIdText.text = "Room: $roomId ($status)"
                    roomIdText.setTextColor(Color.RED)
                }
            }
        }
    }

    override fun onPeerConnectionStatusChanged(connected: Boolean) {
        Log.d(TAG, "onPeerConnectionStatusChanged: connected=$connected")
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        permissionChecker.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }
}
