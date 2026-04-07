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

io.on('connection', (socket) => {
    console.log(`Yeni Mobile Client bağlandı: ${socket.id}`);

    // Her mobile client için bağımsız bir Jitsi XMPP bağlantısı 
    let jitsiSession = null;

    // Mobil uygulama odaya girmek istediğinde
    socket.on('join-room', (data) => {
        // Android client 'roomId' ve 'username' yolluyor
        const roomName = data.roomId || data.roomName || 'defaultroom';
        const displayName = data.username || data.displayName || 'Guest';
        const jitsiDomain = data.jitsiDomain || 'meet.jit.si';

        console.log(`${socket.id} adlı kullanıcı, Jitsi'deki ${roomName} odasına katılmak istiyor.`);

        // Eski bir oturum varsa önce kapat (yoksa Jitsi'de çift katılımcı görünür)
        if (jitsiSession) {
            console.log(`Eski Jitsi oturumu temizleniyor: ${socket.id}`);
            try { jitsiSession.disconnect(); } catch(e) {}
            jitsiSession = null;
        }

        // Jitsi XMPP Client'ını Başlat (Gateway Köprüsü)
        jitsiSession = new JitsiClient(socket, roomName, displayName, jitsiDomain || 'meet.jit.si');
        jitsiSession.connect();
    });

    // Mobil uygulamadan Jitsi'ye yollanacak SDP (Answer) formatlama vb
    socket.on('webrtc-answer', (data) => {
        if (jitsiSession) {
            const sdp = (data.answer && data.answer.sdp) ? data.answer.sdp : data.sdp;
            jitsiSession.sendJingleAnswer(sdp);
            console.log(`SDP Answer alındı ve Jitsi Jicofo'ya iletiliyor: ${socket.id}`);
        }
    });

    // Native WebRTC'den çıkan ICE Candidate'leri Jitsi serverlarına (JVB) iletme
    socket.on('webrtc-ice', (data) => {
        if (jitsiSession) {
            const candidate = data.candidate || data;
            jitsiSession.sendIceCandidate(candidate);
            console.log(`ICE Candidate Jitsi'ye yollanıyor: ${socket.id}`);
        }
    });

    socket.on('disconnect', () => {
        console.log(`Mobile Client bağlantısı koptu: ${socket.id}`);
        if (jitsiSession) {
            jitsiSession.disconnect();
        }
    });
});

const PORT = process.env.PORT || 5006;
server.listen(PORT, () => {
    console.log(`Jitsi Gateway YÖNTEM 1 (Aracı Sunucu) ${PORT} portunda çalışıyor.`);
    console.log(`Mobil uygulamanızla bu sunucuya HTTP üzerinden Socket.io ile bağlanın.`);
});
