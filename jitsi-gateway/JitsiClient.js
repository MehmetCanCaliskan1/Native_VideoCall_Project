const { client, xml } = require('@xmpp/client');
const debug = require('@xmpp/debug');
const { v4: uuidv4 } = require('uuid');

class JitsiClient {
    constructor(socket, roomName, displayName, domain = 'meet.jit.si') {
        this.socket = socket;
        this.roomName = roomName.toLowerCase();
        this.displayName = displayName;
        this.domain = domain;
        
        // meet.jit.si üzerinde anonim giriş yapabilmek için "guest.meet.jit.si" domainini kullanmalıyız.
        this.authDomain = this.domain === 'meet.jit.si' ? `guest.${this.domain}` : this.domain;
        
        this.conferenceDomain = `conference.${this.domain}`;
        this.focusDomain = `focus.${this.domain}`;
        this.mucRoomJid = `${this.roomName}@${this.conferenceDomain}`;
        
        // Rastgele bir JID (jabber ID) kullanıcısı yarat
        this.uid = uuidv4().slice(0, 8); 
        this.myJid = `${this.mucRoomJid}/${this.uid}`;
        
        this.xmpp = null;
        this.jingleSessionId = null;
    }

    connect() {
        // Jitsi'nin varsayılan WebSocket XMPP Endpoint'i. Bazen odanın URL parametresi olarak geçilmesi gerekir.
        const serviceUrl = `wss://${this.domain}/xmpp-websocket?room=${this.roomName}`;

        this.xmpp = client({
            service: serviceUrl,
            domain: this.authDomain,
            // Jitsi'ye anonim bağlanmak için authDomain kullanılır.
        });

        // Hata ayıklama logları (XMPP stanzalarını konsolda görmek için)
        debug(this.xmpp, true);

        this.xmpp.on('error', err => {
            console.error('XMPP Bağlantı Hatası ❌', err.toString());
        });

        this.xmpp.on('offline', () => {
            console.log('XMPP çevrimdışı 🔴');
        });

        this.xmpp.on('stanza', async (stanza) => {
            await this.handleXmppStanza(stanza);
        });

        this.xmpp.on('online', address => {
            console.log(`XMPP'ye Bağlanıldı 🟢 Kendim: ${address.toString()}`);
            this.socket.emit('gateway-status', { status: 'XMPP Connected' });

            // Bağlandıktan sonra hemen ilgili odaya (MUC - Multi User Chat) gir
            this.joinMuc();
        });

        this.xmpp.start().catch(console.error);
    }

    joinMuc() {
        console.log(`Odaya Katılınıyor MUC: ${this.mucRoomJid}`);

        // Odaya girerken Jicofo'ya (Jitsi beyin botuna) kendi yeteneklerimizi (RTP, Ekran Paylaşımı vs) söyleriz
        const presenceMsg = xml('presence', { to: this.myJid },
            xml('x', { xmlns: 'http://jabber.org/protocol/muc' }),
            xml('c', { xmlns: 'http://jabber.org/protocol/caps', hash: 'sha-1', node: 'http://jitsi.org/jitsimeet', ver: 'dummy' }),
            xml('nick', { xmlns: 'http://jabber.org/protocol/nick' }, this.displayName)
        );

        this.xmpp.send(presenceMsg);
        
        // YENİ EK: Jicofo'nun (focus sunucusunun) sadece odaya girdiğimizde uyanmadığı senaryolara karşı,
        // spesifik olarak bir konferans odası (allocate) oluşturmasını/bizi dahil etmesini emrediyoruz:
        console.log(`Jicofo'dan Conference Allocate (IQ) talebi ediliyor...`);
        const allocateIq = xml('iq', { to: this.focusDomain, type: 'set', id: 'allocate1' },
            xml('conference', { xmlns: 'http://jitsi.org/protocol/focus', room: this.mucRoomJid })
        );
        this.xmpp.send(allocateIq);
    }

    // Gelen XMPP Paketlerini (Jingle/SDP) Yakala
    async handleXmppStanza(stanza) {
        if (stanza.is('iq')) {
            const type = stanza.attr('type');
            
            // Jicofo bizden yeteneklerimizi (RTP, Jingle vs) öğrenmek istediğinde:
            if (type === 'get') {
                const queryNode = stanza.getChild('query', 'http://jabber.org/protocol/disco#info');
                if (queryNode) {
                    console.log('Jicofo (veya oda) yeteneklerimizi sorguladı, Jingle desteklediğimizi iletiyoruz...');
                    const response = xml('iq', { to: stanza.attr('from'), id: stanza.attr('id'), type: 'result' },
                        xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' },
                            xml('identity', { category: 'client', type: 'web', name: 'NativeApp Gateway' }),
                            xml('feature', { var: 'urn:xmpp:jingle:1' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:1' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:audio' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:video' }),
                            xml('feature', { var: 'urn:xmpp:jingle:transports:ice-udp:1' }),
                            xml('feature', { var: 'urn:ietf:rfc:5761' }) // rtcp-mux
                        )
                    );
                    this.xmpp.send(response);
                    return;
                }
            }

            const jingleNode = stanza.getChild('jingle');

            // Eğer Jicofo bize bir görüşme (Offer) gönderdiyse
            if (jingleNode && jingleNode.attr('action') === 'session-initiate') {
                console.log('Jicofo (Jitsi) size bir OFFER gönderdi! 📹');
                
                this.jingleSessionId = jingleNode.attr('sid');
                const fromJicofoJid = stanza.attr('from'); // Örnek: focus@focus.meet.jit.si..

                // -------------------------------------------------------------
                // BURASI EN ÖNEMLİ KISIM (Jingle'dan WebRTC SDP'sine dönüşüm)
                // 1. Gelen XML 'jingleNode' içinden Content/RTP SSRC'leri, ICE transport bilgilerini çekmelisiniz.
                // 2. Bunu kendi client'ınızın (Android/iOS) anlayacağı Standart string "SDP" ye veya JSON'a çevirmelisiniz.
                // -------------------------------------------------------------
                
                const sdpStringFromJicofo = this.convertJingleOfferToSdp(jingleNode);

                // Bu SDP'yi sizin Android veya iOS cihazınıza yollayın (Socket.IO üzerinden)
                this.socket.emit('jitsi-offer', {
                    sdpId: this.jingleSessionId,
                    type: 'offer',
                    sdp: sdpStringFromJicofo
                });

                // XMPP Kuralları: "Offer'ı aldım" diye ufak bir 'result' dönmek zorundayız
                this.xmpp.send(xml('iq', { type: 'result', to: fromJicofoJid, id: stanza.attr('id') }));
                
            } 
            
            // Eğer yeni bir kullanıcı girdiyse veya JVB yeni ICE adayları yolladıysa
            else if (jingleNode && jingleNode.attr('action') === 'transport-info') {
                console.log('Jitsi Sunucusundan ICE Candidate Alındı 🌐');
                // Sizin Android / iOS client'ınıza atın:
                // this.socket.emit('jitsi-ice-candidate', rawCandidate);
            }
        }
    }

    // Mobil Client'tan (Android/iOS) gelen "Answer"ı Jingle (XMPP) formatına çevirip Server'a yolla
    sendJingleAnswer(standardSdpString) {
        console.log('Mobil uygulamanızdan SDP Answer geldi, Jitsi\'ye XMPP formatında yollanıyor...');
        
        // -------------------------------------------------------------
        // BURASI İKİNCİ ÖNEMLİ KISIM (Android WebRTC SDP'sini Jingle XML'e Çevirme)
        // SdpString'i (SDP Transform paketi vb ile) pars edip, Jitsi Jingle "session-accept" XML formatına
        // uygun şekilde paketlemelisiniz ki VideoBridge (JVB) sizin portlarınızı kabul etsin.
        // -------------------------------------------------------------

        /*
        const sessionAcceptIq = xml('iq', { to: this.mucRoomJid, type: 'set', id: 'answer1' },
            xml('jingle', { xmlns: 'urn:xmpp:jingle:1', action: 'session-accept', sid: this.jingleSessionId }, 
                // ... BURAYA SDP İÇİNDEKİ SSRC VE TRANSPORT NODE'LARI DİNAMİK OLARAK GELECEK ...
            )
        );
        this.xmpp.send(sessionAcceptIq);
        */
        console.log("Jingle Answer gönderildi (Örnek yorum satırı)");
    }

    // Mobil Client'tan (Android) gelen ICE candidate'yi Jitsi'ye yolla
    sendIceCandidate(candidateJson) {
        // XML tipinde XEP-0167 transport-info stanzası oluşturun ve Jicofo'ya yollayın.
         console.log('Mobil ICE candidate XMPP\'ye çevrilip iletiliyor...');
    }

    convertJingleOfferToSdp(jingleXmlNode) {
        // NOT: Bu dönüşüm tam zamanlı bir Jitsi parser'ı (lib-jitsi-meet) tarafından yapılır.
        // Sıfırdan SDP dönüştürmek karmaşık bir dizgi operasyonudur.
        // Jitsi'nin "session-initiate" stanzasındaki <content>, <description> (audio/video rtpmap), <transport> (ICE/DTLS) 
        // öğelerini parse ederek m=audio ... m=video... standart sdp metni olarak hazırlamalısınız.
        return "v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n(Buraya parse edilmiş SDP gelecek)";
    }

    disconnect() {
        if (this.xmpp) {
            console.log('Jitsi\'den çıkılıyor...');
            // Jicofo'ya odadan çıktığımızı presence type='unavailable' ile söyleriz
            this.xmpp.send(xml('presence', { to: this.myJid, type: 'unavailable' }));
            this.xmpp.stop();
        }
    }
}

module.exports = JitsiClient;
