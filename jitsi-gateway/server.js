const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const JitsiClient = require('./JitsiClient');
const cors = require('cors');

const app = express();
app.use(cors());

const server = http.createServer(app);

// Socket.IO sunucusu
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    },
    allowEIO3: true
});

const rooms = {};

io.on('connection', (socket) => {
    console.log(`Yeni Mobile Client bağlandı: ${socket.id}`);

    // Mobil uygulama odaya girmek istediğinde
    socket.on('join-room', (data) => {
        const roomId = data.roomId || data.roomName || 'defaultroom';
        const username = data.username || data.displayName || 'Guest';
        const jitsiDomain = data.jitsiDomain || 'meet.jit.si';

        console.log(`${socket.id} (${username}), ${roomId} odasına katılmak istiyor.`);

        // 1. Oda hiç yoksa oluştur, bu kullanıcı HOST olsun
        if (!rooms[roomId] || rooms[roomId].length === 0) {
            rooms[roomId] = [];

            const user = { socketId: socket.id, username, isHost: true };
            rooms[roomId].push(user);
            socket.join(roomId);

            if (socket.jitsiSession) {
                try { socket.jitsiSession.disconnect(); } catch (e) { }
            }

            console.log(`Oda oluşturuldu: ${roomId}, Host: ${username}. Jitsi bağlantısı başlatılıyor...`);
            socket.emit("room-joined", { status: "approved", isHost: true, users: rooms[roomId] });

            socket.jitsiSession = new JitsiClient(socket, roomId, username, jitsiDomain);
            socket.jitsiSession.connect();
            return;
        }

        // 2. Oda var, içeride Host var mı kontrol et.
        const hostUser = rooms[roomId].find(user => user.isHost);
        if (hostUser) {
            // Host'a bildirim gönder: "Bu kişi girmek istiyor"
            io.to(hostUser.socketId).emit("join-request", {
                socketId: socket.id,
                username,
                jitsiDomain
            });

            socket.emit("waiting-approval");
            console.log(`${username} bekleme odasına alındı (Host onayı bekleniyor).`);
        } else {
            const user = { socketId: socket.id, username, isHost: true };
            rooms[roomId].push(user);
            socket.join(roomId);

            if (socket.jitsiSession) {
                try { socket.jitsiSession.disconnect(); } catch (e) { }
            }

            console.log(`Host düştüğü için ${username} yeni Host yapıldı. Jitsi bağlantısı başlatılıyor...`);
            socket.emit("room-joined", { status: "approved", isHost: true, users: rooms[roomId] });

            socket.jitsiSession = new JitsiClient(socket, roomId, username, jitsiDomain);
            socket.jitsiSession.connect();
        }
    });

    // Host join-request uyarısına "approve" veya "reject" derse:
    socket.on('handle-join-request', (data) => {
        const decision = data.decision;
        const requesterId = data.requesterId;
        const requesterName = data.requesterName;
        const jitsiDomain = data.jitsiDomain || 'meet.jit.si';

        const roomEntries = Object.entries(rooms).find(([id, users]) =>
            users.some(u => u.socketId === socket.id && u.isHost)
        );

        if (!roomEntries) {
            console.log("Yetkisiz işlem denemesi veya oda bulunamadı.");
            return;
        }

        const [roomId, users] = roomEntries;

        if (decision === "approve") {
            rooms[roomId].push({
                socketId: requesterId,
                username: requesterName,
                isHost: false
            });

            const requesterSocket = io.sockets.sockets.get(requesterId);
            if (requesterSocket) {
                requesterSocket.join(roomId);

                console.log(`${requesterName} odaya kabul edildi. Jitsi bağlantısı BAŞLATILIYOR...`);
                requesterSocket.emit("room-joined", {
                    status: "approved",
                    isHost: false,
                    users: rooms[roomId]
                });

                if (requesterSocket.jitsiSession) {
                    try { requesterSocket.jitsiSession.disconnect(); } catch (e) { }
                }
                requesterSocket.jitsiSession = new JitsiClient(requesterSocket, roomId, requesterName, jitsiDomain);
                requesterSocket.jitsiSession.connect();
            }

            io.to(roomId).emit("room-users", rooms[roomId]);
        } else {
            const requesterSocket = io.sockets.sockets.get(requesterId);
            if (requesterSocket) {
                requesterSocket.emit("join-rejected");
                console.log(`${requesterName} reddedildi.`);
            }
        }
    });

    socket.on('webrtc-answer', (data) => {
        if (socket.jitsiSession) {
            const sdp = (data.answer && data.answer.sdp) ? data.answer.sdp : data.sdp;
            const username = socket.jitsiSession.displayName;

            if (socket.jitsiSession.isRenegotiation) {
                console.log(`🔄 [${username}] Renegotiation Answer (source-add) Jitsi'ye iletiliyor...`);
                socket.jitsiSession.sendJingleAnswerForRenegotiation(sdp);
            } else {
                console.log(`✅ [${username}] İlk SDP Answer Jitsi'ye iletiliyor.`);
                socket.jitsiSession.sendJingleAnswer(sdp);
            }
        }
    });

    socket.on('webrtc-ice', (data) => {
        if (socket.jitsiSession) {
            const username = socket.jitsiSession.displayName;
            const candidate = data.candidate || data;
            socket.jitsiSession.sendIceCandidate(candidate);
            console.log(`🌐 [${username}] ICE Candidate Jitsi'ye yollanıyor...`);
        }
    });

    socket.on('webrtc-offer', (data) => {
        console.log(`WEBRTC-OFFER intercepts: Native clientından offer geldi ancak Jitsi rejiminde Jicofo gönderen olduğu için bu YOKSAYILDI. (socket: ${socket.id})`);
    });

    socket.on('leave-room', () => {
        handleDisconnect(socket);
    });

    // Mobil client DataChannel açıldığında — JVB'ye ReceiverVideoConstraints gönder
    socket.on('datachannel-open', (data) => {
        console.log(`📡 [DataChannel] Mobil client DataChannel AÇTI.`);
        if (socket.jitsiSession) {
            socket.jitsiSession.onMobileDataChannelOpen();
        }
    });

    // Mobil client'tan gelen DataChannel mesajlarını JVB'ye ilet
    socket.on('datachannel-message', (data) => {
        const msg = data.message || data;
        console.log(`📡 [DataChannel] Mobil'den mesaj alındı, JVB'ye iletiliyor: ${typeof msg === 'string' ? msg.substring(0, 100) : JSON.stringify(msg).substring(0, 100)}`);
        if (socket.jitsiSession) {
            socket.jitsiSession.sendToJvb(msg);
        }
    });

    // JVB'den gelen DataChannel mesajlarını mobil'e ilet 
    // (Bu event JitsiClient.js tarafından emit edilir)
    // socket.on ile değil, JitsiClient içinden socket.emit ile gönderilir

    socket.on('disconnect', () => {
        console.log(`Mobile Client bağlantısı koptu: ${socket.id}`);
        if (socket.jitsiSession) {
            socket.jitsiSession.disconnect();
        }
        handleDisconnect(socket);
    });

    function handleDisconnect(disconnectedSocket) {
        let roomIdToDelete = null;

        for (const roomId in rooms) {
            const userIndex = rooms[roomId].findIndex(user => user.socketId === disconnectedSocket.id);

            if (userIndex !== -1) {
                const leaver = rooms[roomId][userIndex];
                console.log(`${leaver.username} (${disconnectedSocket.id}) odadan ayrıldı.`);

                disconnectedSocket.to(roomId).emit("user-disconnected", {
                    socketId: disconnectedSocket.id,
                    username: leaver.username
                });

                rooms[roomId].splice(userIndex, 1);

                if (rooms[roomId].length === 0) {
                    roomIdToDelete = roomId;
                } else {
                    io.to(roomId).emit("room-users", rooms[roomId]);
                }
                break;
            }
        }

        if (roomIdToDelete) {
            delete rooms[roomIdToDelete];
            console.log(`Oda ${roomIdToDelete} boş olduğu için silindi.`);
        }
    }
});

const PORT = process.env.PORT || 5006;
server.listen(PORT, () => {
    console.log(`Jitsi Gateway YÖNTEM 1 (Aracı Sunucu) ${PORT} portunda çalışıyor.`);
    console.log(`Mobil uygulamanızla bu sunucuya HTTP üzerinden Socket.io ile bağlanın.`);
});
