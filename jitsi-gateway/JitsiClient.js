const { client, xml } = require('@xmpp/client');
const debug = require('@xmpp/debug');
const { v4: uuidv4 } = require('uuid');
const sdpTransform = require('sdp-transform');
const WebSocket = require('ws');

class JitsiClient {
    constructor(socket, roomName, displayName, domain = 'meet.jit.si') {
        this.socket = socket;
        this.roomName = roomName.toLowerCase();
        this.displayName = displayName;
        this.domain = domain;
        this.remoteSources = new Set(); // Modern Jitsi için "Source Name" takibi (örn: endpoint-v0)
        this.remoteEndpoints = new Set(); // Legacy JVB uyumluluğu için endpoint ID takibi


        // meet.jit.si üzerinde anonim giriş yapabilmek için "guest.meet.jit.si".
        this.authDomain = this.domain === 'meet.jit.si' ? `guest.${this.domain}` : this.domain;

        this.conferenceDomain = `conference.${this.domain}`;
        this.focusDomain = `focus.${this.domain}`;
        this.mucRoomJid = `${this.roomName}@${this.conferenceDomain}`;

        // Rastgele bir JID kullanıcısı
        this.uid = uuidv4().replace(/-/g, '').slice(0, 8);
        this.myJid = `${this.mucRoomJid}/${this.uid}`;

        this.xmpp = null;
        this.jingleSessionId = null;
        this.jicofoJid = null;
        this.boundJid = null; // XMPP bind sonucu alınan tam JID
        this.localSSRCs = {}; // { audio: [ssrc1, ...], video: [ssrc1, ...] }
        this.isDisconnecting = false; // disconnect() çağrıldı mı kontrolü
        this.lastJingleOfferNode = null; // Son Jingle offer node'unu sakla (renegotiation için)
        this.sdpSessionVersion = 0; // KRİTİK: SDP Session Version her offer için artmalı
        this.isRenegotiation = false; // Renegotiation durumunu takip et
        // KRİTİK: Jitsi content name ↔ SDP mid eşleme tablosu
        // Jitsi 'audio', 'video' kullanır ama native client '0', '1' kullanır
        this.contentNameToMid = {}; // { 'audio': '0', 'video': '1' }
        this.midToContentName = {}; // { '0': 'audio', '1': 'video' }
        // KRİTİK: Content name → SDP m-line index eşlemesi (ICE candidate sdpMLineIndex için)
        this.contentNameToMLineIndex = {}; // { 'audio': 0, 'video': 1, 'data': 2 }

        // Colibri WebSocket — JVB'ye ReceiverVideoConstraints göndermek için
        this.colibriWsUrl = null;
        this.colibriWs = null;
        this.colibriWsConnected = false;
        this.jingleResponderJid = null; // KRİTİK: Jicofo'nun Offer'ı gönderdiği adresi (to) saklamak için

        this.answerSent = false;
        this.iceQueue = [];
        // KRİTİK: Zaten yanıtlanmış IQ ID'lerini takip et (library auto-error engellemek için)
        this.handledIqIds = new Set();
    }

    connect() {
        // Jitsi'nin varsayılan WebSocket XMPP Endpoint'i.
        const serviceUrl = `wss://${this.domain}/xmpp-websocket?room=${this.roomName}`;

        this.xmpp = client({
            service: serviceUrl,
            domain: this.authDomain,
            // Jitsi'ye anonim bağlanmak için authDomain kullanılır.
        });

        // loglar
        debug(this.xmpp, true);

        // KRİTİK: @xmpp/client kütüphanesi, IQ set/get stanzalarını "işlenmemiş" olarak algılayıp
        // otomatik service-unavailable error yanıtı gönderir. Bu, Jicofo'yu yanıltır.
        // Monkey-patch ile bu auto-error davranışını engelleriz.
        const originalSend = this.xmpp.send.bind(this.xmpp);
        this.xmpp.send = async (stanza) => {
            // Library'nin auto-error yanıtını engelle (zaten result gönderdik)
            if (stanza && typeof stanza.is === 'function' && stanza.is('iq') &&
                stanza.attr('type') === 'error' && stanza.attr('id') &&
                this.handledIqIds.has(stanza.attr('id'))) {
                return; // Bu IQ zaten result ile yanıtlandı, auto-error'ı engelle
            }
            return originalSend(stanza);
        };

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
            if (this.isDisconnecting) {
                console.log(`Disconnect edildi, online event'i yoksayılıyor.`);
                return;
            }

            this.boundJid = address.toString();
            console.log(`XMPP'ye Bağlanıldı 🟢 Kendim: ${this.boundJid}`);
            this.socket.emit('gateway-status', { status: 'XMPP Connected' });

            // KRİTİK: Her bağlantıda odaya tekrar katıl. 
            // Eğer bağlantı kopup (resumption failed) tekrar sağlanırsa bu satır hayati önem taşır.
            this.joinMuc();
        });

        this.xmpp.start().catch(console.error);
    }

    joinMuc() {
        console.log(`Odaya Katılınıyor MUC: ${this.mucRoomJid}`);

        // Başlangıçta kaynak bilgilerini bildiriyoruz (boş SourceInfo host'un kamerasini bloklar)
        const initialSourceInfo = {};
        initialSourceInfo[`${this.uid}-v0`] = { muted: false, videoType: 'camera' };
        initialSourceInfo[`${this.uid}-a0`] = { muted: false };

        // Jitsi'nin güncel sürümleri SourceInfo, codecList ve audiomuted/videomuted bekler
        const presenceMsg = xml('presence', { to: this.myJid },
            xml('x', { xmlns: 'http://jabber.org/protocol/muc' }),
            xml('c', { xmlns: 'http://jabber.org/protocol/caps', hash: 'sha-1', node: 'http://jitsi.org/jitsimeet', ver: 'dummy' }),
            xml('nick', { xmlns: 'http://jabber.org/protocol/nick' }, this.displayName),
            xml('stats-id', { xmlns: 'http://jitsi.org/jitmeet/stats' }, this.uid),
            // Desteklenen codec listesi
            xml('jitsi_participant_codecList', {}, 'vp8,vp9,h264'),
            // Audio/Video mute durumunu bildir (false = açık)
            xml('audiomuted', { xmlns: 'http://jitsi.org/jitmeet/audio' }, 'false'),
            xml('videomuted', { xmlns: 'http://jitsi.org/jitmeet/video' }, 'false'),
            // SourceInfo - başlangıçtan itibaren dolu gönder
            xml('SourceInfo', {}, JSON.stringify(initialSourceInfo))
        );

        this.xmpp.send(presenceMsg);

        // spesifik olarak bir konferans odası oluşturmasını/bizi dahil etmesini emrediyoruz:
        console.log(`Jicofo'dan Conference Allocate (IQ) talebi ediliyor...`);
        const allocateIq = xml('iq', { to: this.focusDomain, type: 'set', id: 'allocate1' },
            xml('conference', { xmlns: 'http://jitsi.org/protocol/focus', room: this.mucRoomJid })
        );
        this.xmpp.send(allocateIq);
    }

    // Session-accept sonrası presence güncelleme - video/audio kaynaklarının muted durumunu bildir
    updatePresenceWithSources() {
        const sourceInfo = {};
        sourceInfo[`${this.uid}-v0`] = { muted: false, videoType: 'camera' };
        sourceInfo[`${this.uid}-a0`] = { muted: false };

        console.log(`Presence güncelleniyor SourceInfo ile: ${JSON.stringify(sourceInfo)}`);

        const presenceUpdate = xml('presence', { to: this.myJid },
            xml('x', { xmlns: 'http://jabber.org/protocol/muc' }),
            xml('c', { xmlns: 'http://jabber.org/protocol/caps', hash: 'sha-1', node: 'http://jitsi.org/jitsimeet', ver: 'dummy' }),
            xml('nick', { xmlns: 'http://jabber.org/protocol/nick' }, this.displayName),
            xml('stats-id', { xmlns: 'http://jitsi.org/jitmeet/stats' }, this.uid), // Bazı Jitsi sürümleri bekler
            xml('jitsi_participant_codecList', {}, 'vp8,vp9,h264'),
            xml('audiomuted', { xmlns: 'http://jitsi.org/jitmeet/audio' }, 'false'),
            xml('videomuted', { xmlns: 'http://jitsi.org/jitmeet/video' }, 'false'),
            xml('SourceInfo', {}, JSON.stringify(sourceInfo))
        );

        this.xmpp.send(presenceUpdate);
    }

    // Gelen XMPP Paketlerini (Jingle/SDP) Yakala
    async handleXmppStanza(stanza) {
        // Presence error handling (conflict durumunda yeni UID ile tekrar dene)
        if (stanza.is('presence') && stanza.attr('type') === 'error') {
            const errorNode = stanza.getChild('error');
            if (errorNode && errorNode.getChild('conflict', 'urn:ietf:params:xml:ns:xmpp-stanzas')) {
                console.log('⚠️ Presence conflict! Yeni UID ile tekrar odaya katılınıyor...');
                this.uid = uuidv4().replace(/-/g, '').slice(0, 8);
                this.myJid = `${this.mucRoomJid}/${this.uid}`;
                setTimeout(() => this.joinMuc(), 500);
                return;
            }
        }

        if (stanza.is('iq')) {
            const type = stanza.attr('type');

            // IQ error'ları logla (detaylı)
            if (type === 'error') {
                const errorNode = stanza.getChild('error');
                const errorStr = errorNode ? errorNode.toString() : 'Bilinmeyen Hata';
                console.log(`⚠️ IQ Error alındı from=${stanza.attr('from')}, id=${stanza.attr('id')}\nHATA DETAYI: ${errorStr}`);
                return;
            }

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
                            xml('feature', { var: 'urn:xmpp:jingle:apps:dtls:0' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:sctp:1' }),
                            xml('feature', { var: 'urn:xmpp:jingle:transports:dtls-sctp:1' }),
                            xml('feature', { var: 'webrtc-datachannel' }),
                            xml('feature', { var: 'http://jitsi.org/protocols/colibri' }),
                            xml('feature', { var: 'http://jitsi.org/protocol/colibri-ws' }),
                            xml('feature', { var: 'http://jitsi.org/receive-multiple-video-streams' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:msid:0' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:rtp:ssma:0' }),
                            xml('feature', { var: 'urn:xmpp:jingle:apps:grouping:0' }),
                            xml('feature', { var: 'urn:ietf:rfc:5761' }), // rtcp-mux
                            xml('feature', { var: 'http://jitsi.org/protocol/audio-mute' }),
                            xml('feature', { var: 'http://jitsi.org/protocol/video-mute' }),
                            xml('feature', { var: 'http://jitsi.org/protocol/source-name' }), // KRİTİK: Modern Jitsi için şart
                            xml('feature', { var: 'http://jitsi.org/tcc' }), // Bandwidth yönetimi için
                            xml('feature', { var: 'urn:ietf:rfc:5888' }) // SDP Grouping (BUNDLE)
                        )
                    );
                    this.xmpp.send(response);
                    return;
                }
            }

            const acknowledgeIq = () => {
                const id = stanza.attr('id');
                const from = stanza.attr('from');
                if (id && from && stanza.attr('type') === 'set' && !this.handledIqIds.has(id)) {
                    this.handledIqIds.add(id);
                    this.xmpp.send(xml('iq', { type: 'result', to: from, id: id }));
                }
            };

            const jingleNode = stanza.getChild('jingle');

            // NOT: Her Jingle aksiyonu kendi handler'ında TEK BİR ACK gönderir.
            // Burada generic ACK YAPILMAZ (duplicate response önleme).

            const jingleStr = jingleNode ? jingleNode.toString() : '';
            if (jingleStr.includes('web-socket')) {
                console.log(`\n\n=== JINGLE W/ WEBSOCKET GELDİ ===\n${jingleStr}\n=================================\n\n`);
            }

            // Eğer Jicofo bize bir görüşme (Offer) gönderdiyse
            if (jingleNode && jingleNode.attr('action') === 'session-initiate') {
                const fromJicofoJid = stanza.attr('from');

                // Jitsi P2P modunu engelleme (JVB'ye zorlamak için)
                if (fromJicofoJid && !fromJicofoJid.includes('focus')) {
                    acknowledgeIq();
                    console.log('⚠️ P2P (Peer-to-Peer) session-initiate alındı! JVB fallback için reddediliyor...');
                    const declineIq = xml('iq', { to: fromJicofoJid, type: 'set', id: `decline${uuidv4().substring(0, 8)}` },
                        xml('jingle', { xmlns: 'urn:xmpp:jingle:1', action: 'session-terminate', sid: jingleNode.attr('sid') },
                            xml('reason', {}, xml('decline'))
                        )
                    );
                    this.xmpp.send(declineIq);
                    return; // P2P teklifini yoksay
                }

                acknowledgeIq();
                console.log(`Jicofo (Jitsi) size bir OFFER gönderdi! 📹 SID: ${jingleNode.attr('sid')}`);

                this.jingleSessionId = jingleNode.attr('sid');
                this.jicofoJid = fromJicofoJid;
                this.jingleResponderJid = stanza.attr('to'); // Jicofo'nun bizi tanıdığı adres
                this.answerSent = false;
                this.iceQueue = [];

                // Jingle offer node'unu sakla (source-add renegotiation için)
                this.lastJingleOfferNode = jingleNode;
                this.isRenegotiation = false;

                // SSRC takibi - İlk Offer'daki kaynakları ekle
                jingleNode.getChildren('content').forEach(c => {
                    const desc = c.getChild('description');
                    if (desc) {
                        desc.getChildren('source').forEach(s => {
                            const sourceName = s.attr('name');
                            if (sourceName && !sourceName.startsWith('jvb-')) {
                                this.remoteSources.add(sourceName);
                                // Endpoint ID'yi source name'den çıkar (format: endpointId-v0 veya endpointId-a0)
                                const epMatch = sourceName.match(/^(.+)-[av]\d+$/);
                                if (epMatch) this.remoteEndpoints.add(epMatch[1]);
                                console.log(`🎯 Initial Remote Source eklendi: ${sourceName}`);
                            } else if (sourceName) {
                                console.log(`⏭️ JVB dahili kaynağı atlanıyor: ${sourceName}`);
                            }
                        });
                    }
                });
                console.log(`📊 Remote Sources toplam: [${Array.from(this.remoteSources).join(', ')}]`);
                console.log(`📊 Remote Endpoints toplam: [${Array.from(this.remoteEndpoints).join(', ')}]`);

                // KRİTİK: Colibri WebSocket URL'ini tüm jingle ağacında ara
                this.colibriWsUrl = this._findWebSocket(jingleNode);

                // Jingle'dan WebRTC SDP'sine dönüşüm
                const sdpStringFromJicofo = this.convertJingleOfferToSdp(jingleNode);

                console.log('=== OLUŞTURULAN SDP OFFER (TAM) ===');
                console.log(sdpStringFromJicofo);
                console.log('=== SDP OFFER SONU ===');

                this.socket.emit('webrtc-offer', {
                    from: 'jitsi-server',
                    offer: {
                        type: 'offer',
                        sdp: sdpStringFromJicofo
                    }
                });
            }

            else if (jingleNode && jingleNode.attr('action') === 'transport-info') {
                acknowledgeIq();
                console.log('Jitsi Sunucusundan ICE Candidate (veya Transport Info) Alındı 🌐');

                // KRİTİK: Bazen JVB WebSocket URL'sini transport-info içinde gönderir!
                const possibleWsUrl = this._findWebSocket(jingleNode);
                if (possibleWsUrl && !this.colibriWsUrl) {
                    this.colibriWsUrl = possibleWsUrl;
                    console.log(`🌐 Colibri WebSocket URL (transport-info XML'den) bulundu: ${this.colibriWsUrl}`);
                    if (!this.colibriWsConnected) {
                        this.connectColibriWebSocket();
                    }
                }

                jingleNode.getChildren('content').forEach(content => {
                    const transport = content.getChild('transport');
                    if (transport) {
                        transport.getChildren('candidate').forEach(c => {
                            // Basit bir candidate string yapısı oluşturuyoruz
                            const protocol = c.attr('protocol') ? c.attr('protocol').toUpperCase() : 'UDP';
                            const rawCandidate = `candidate:${c.attr('foundation')} ${c.attr('component')} ${protocol} ${c.attr('priority')} ${c.attr('ip')} ${c.attr('port')} typ ${c.attr('type')}`;

                            const contentName = content.attr('name');
                            // KRİTİK: sdpMLineIndex, SDP'deki m-line sırasına göre belirlenmeli
                            const mLineIndex = this.contentNameToMLineIndex[contentName];
                            if (mLineIndex === undefined) {
                                console.log(`⚠️ ICE candidate için contentNameToMLineIndex bulunamadı: '${contentName}', atlanıyor`);
                                return;
                            }
                            console.log(`ICE candidate iletiliyor: content='${contentName}' → sdpMid='${contentName}', sdpMLineIndex=${mLineIndex}`);

                            this.socket.emit('webrtc-ice', {
                                from: stanza.attr('from') || 'jitsi-server',
                                candidate: {
                                    candidate: rawCandidate,
                                    sdpMid: contentName,
                                    sdpMLineIndex: mLineIndex
                                }
                            });
                        });
                    }
                });
            }
            else if (jingleNode && (jingleNode.attr('action') === 'source-add' || jingleNode.attr('action') === 'source-remove')) {
                const action = jingleNode.attr('action');
                console.log(`Jitsi Sunucusundan '${action}' aksiyonu alındı! (Yeni kaynak eklendi/çıktı)`);


                // Gelen source bilgilerini detaylı logla
                jingleNode.getChildren('content').forEach(c => {
                    const desc = c.getChild('description');
                    if (desc) {
                        const sources = desc.getChildren('source');
                        const groups = desc.getChildren('ssrc-group');
                        console.log(`  ${action} content='${c.attr('name')}': ${sources.length} source, ${groups.length} ssrc-group`);

                        sources.forEach(s => {
                            const sourceName = s.attr('name');
                            if (sourceName) {
                                // Endpoint ID'yi source name'den çıkar
                                const epMatch = sourceName.match(/^(.+)-[av]\d+$/);
                                const endpointId = epMatch ? epMatch[1] : null;

                                if (action === 'source-add' && !sourceName.startsWith('jvb-')) {
                                    this.remoteSources.add(sourceName);
                                    if (endpointId) this.remoteEndpoints.add(endpointId);
                                    console.log(`    Source: ${sourceName} (Eklendi, endpoint=${endpointId})`);
                                } else if (action === 'source-add') {
                                    console.log(`    Source: ${sourceName} (JVB Kaynağı, Atlanıyor)`);
                                } else if (action === 'source-remove') {
                                    this.remoteSources.delete(sourceName);
                                    // Endpoint'in başka source'u var mı kontrol et
                                    if (endpointId) {
                                        const hasOtherSources = Array.from(this.remoteSources).some(src => src.startsWith(endpointId + '-'));
                                        if (!hasOtherSources) {
                                            this.remoteEndpoints.delete(endpointId);
                                        }
                                    }
                                    console.log(`    Source: ${sourceName} (Silindi)`);
                                }
                            }
                        });
                    }
                });

                console.log(`📊 Source-${action} sonrası Remote Sources: [${Array.from(this.remoteSources).join(', ')}]`);
                console.log(`📊 Source-${action} sonrası Remote Endpoints: [${Array.from(this.remoteEndpoints).join(', ')}]`);

                // XMPP yanıtını hemen gönder (tek seferlik)
                acknowledgeIq();

                // KRİTİK: source-add/remove sonrası ReceiverVideoConstraints TEKRAR gönderilmeli!
                // JVB, yeni katılımcının video'sunu forward etmek için güncellenen constraints'i bilmelidir.
                setTimeout(() => {
                    console.log(`🔄 ${action} sonrası ReceiverVideoConstraints yeniden gönderiliyor...`);
                    this.sendReceiverVideoConstraints();
                }, 500);

                // KRİTİK: source-add/remove geldiğinde mevcut Jingle offer'ı güncelle ve yeni SDP oluştur
                if (this.lastJingleOfferNode) {
                    this.mergeSourceUpdate(jingleNode, action);

                    // Güncellenmiş Jingle offer'dan yeni SDP oluştur
                    const updatedSdp = this.convertJingleOfferToSdp(this.lastJingleOfferNode);
                    this.isRenegotiation = true;

                    console.log(`=== ${action.toUpperCase()} SONRASI YENİ SDP OFFER (TAM) ===`);
                    console.log(updatedSdp);
                    console.log('=== SDP OFFER SONU ===');

                    // Mobile client'a yeni offer gönder (renegotiation)
                    this.socket.emit('webrtc-offer', {
                        from: 'jitsi-server',
                        offer: {
                            type: 'offer',
                            sdp: updatedSdp
                        },
                        isRenegotiation: true
                    });
                } else {
                    console.log('⚠️ lastJingleOfferNode bulunamadı, source-add renegotiation yapılamıyor');
                }
            }
            // Diğer tüm Jingle aksiyonları için (session-info, vb.) hata dönmemesi adına result gönderelim
            else if (jingleNode && jingleNode.attr('action')) {
                console.log(`Jitsi Sunucusundan '${jingleNode.attr('action')}' aksiyonu alındı, kabul ediliyor.`);
                acknowledgeIq();
            }
        }
    }

    // Mobil Client'tan (Android/iOS) gelen "Answer"ı Jingle (XMPP) formatına çevirip Server'a yolla
    sendJingleAnswer(standardSdpString) {
        console.log(`📤 Mobil uygulamadan Answer geldi. Session-Accept gönderiliyor... SID: ${this.jingleSessionId}`);
        try {
            const sdpObj = sdpTransform.parse(standardSdpString);

            console.log('=== GELEN SDP ANSWER (ilk 500 karakter) ===');
            console.log(standardSdpString.substring(0, 500));
            console.log('=== SDP ANSWER SONU ===');

            // session-accept'e initiator ve responder ekle - Jitsi bunları bekler
            const jingleSessionAccept = xml('jingle', {
                xmlns: 'urn:xmpp:jingle:1',
                action: 'session-accept',
                sid: this.jingleSessionId,
                initiator: this.jicofoJid,
                responder: this.jingleResponderJid || this.myJid // Jicofo'nun beklediği tam adres
            });

            console.log(`\n=== MOBILE SDP ANSWER PARSED ===`);
            console.log(JSON.stringify(sdpObj, null, 2).substring(0, 500) + '...');
            console.log(`===============================\n`);

            if (sdpObj.media) {
                sdpObj.media.forEach((m, index) => {
                    let jitsiContentName = this.midToContentName[m.mid] || this.midToContentName[m.type] || m.mid;

                    // JITSI STANDARDI: Content isimleri her zaman audio, video veya data (sctp) olmalı
                    if (m.type === 'audio') jitsiContentName = 'audio';
                    if (m.type === 'video') jitsiContentName = 'video';
                    if (m.type === 'application') jitsiContentName = 'data';

                    console.log(`session-accept content: SDP mid='${m.mid}' → Jitsi name='${jitsiContentName}' (type=${m.type})`);

                    let jingleSenders = 'both';
                    if (m.direction === 'recvonly') jingleSenders = 'initiator';
                    else if (m.direction === 'sendonly') jingleSenders = 'responder';
                    else if (m.direction === 'inactive') jingleSenders = 'none';

                    const content = xml('content', { name: jitsiContentName, creator: 'initiator', senders: jingleSenders });

                    let description;
                    // KRİTİK: DataChannel tespiti - Sadece type='application' yetmeyebilir
                    const isSctp = m.type === 'application' || m.protocol === 'UDP/DTLS/SCTP' || m.protocol === 'DTLS/SCTP' || (m.sctpPort !== undefined);

                    if (isSctp) {
                        // SCTP Description
                        description = xml('description', { xmlns: 'urn:xmpp:jingle:apps:sctp:1' });
                        const sctpmap = xml('sctpmap', {
                            port: (m.sctpPort || 5000).toString(),
                            protocol: 'webrtc-datachannel',
                            streams: '1024',
                            xmlns: 'urn:xmpp:jingle:apps:sctp:1'
                        });
                        description.append(sctpmap);
                        jitsiContentName = jitsiContentName || 'data'; // 'data' fallback
                    } else {
                        description = xml('description', { xmlns: 'urn:xmpp:jingle:apps:rtp:1', media: m.type });
                        if (m.rtp) {
                            m.rtp.forEach(r => {
                                const ptAttrs = { id: r.payload.toString(), name: r.codec, clockrate: (r.rate || 90000).toString() };
                                if (r.encoding) ptAttrs.channels = r.encoding.toString();
                                const payloadNode = xml('payload-type', ptAttrs);

                                if (m.fmtp) {
                                    const fmtp = m.fmtp.find(f => f.payload === r.payload);
                                    if (fmtp && fmtp.config) {
                                        fmtp.config.split(';').forEach(param => {
                                            const parts = param.split('=');
                                            if (parts.length === 2) {
                                                payloadNode.append(xml('parameter', { name: parts[0].trim(), value: parts[1].trim() }));
                                            }
                                        });
                                    }
                                }
                                if (m.rtcpFb) {
                                    m.rtcpFb.filter(fb => fb.payload === r.payload).forEach(fb => {
                                        const attrs = { xmlns: 'urn:xmpp:jingle:apps:rtp:rtcp-fb:0', type: fb.type };
                                        if (fb.subtype) attrs.subtype = fb.subtype;
                                        payloadNode.append(xml('rtcp-fb', attrs));
                                    });
                                }
                                description.append(payloadNode);
                            });
                        }

                        // rtcp-mux - Jitsi bunu bekler
                        if (m.rtcpMux) {
                            description.append(xml('rtcp-mux'));
                        }

                        if (m.ext) {
                            m.ext.forEach(ext => {
                                description.append(xml('rtp-hdrext', { xmlns: 'urn:xmpp:jingle:apps:rtp:rtp-hdrext:0', id: ext.value.toString(), uri: ext.uri }));
                            });
                        }
                    }

                    if (m.type !== 'application') {
                        // SSRC bilgileri - Jitsi source naming convention: {uid}-v0, {uid}-a0
                        const sourceName = `${this.uid}-${m.type === 'video' ? 'v' : 'a'}0`;

                        if (m.ssrcs && m.ssrcs.length > 0) {
                            const ssrcObj = {};
                            m.ssrcs.forEach(s => {
                                if (!ssrcObj[s.id]) ssrcObj[s.id] = [];
                                ssrcObj[s.id].push(s);
                            });

                            // SSRC'leri kaydet (presence güncellemesi için)
                            if (!this.localSSRCs[m.type]) this.localSSRCs[m.type] = [];

                            Object.keys(ssrcObj).forEach(ssrcId => {
                                this.localSSRCs[m.type].push(ssrcId);

                                // Source'a name ve videoType attribute'ları ekle
                                const sourceAttrs = {
                                    xmlns: 'urn:xmpp:jingle:apps:rtp:ssma:0',
                                    ssrc: ssrcId,
                                    name: sourceName
                                };
                                if (m.type === 'video') {
                                    sourceAttrs.videoType = 'camera';
                                }
                                const source = xml('source', sourceAttrs);

                                // ssrc-info ekle (Jitsi'nin kullandığı özel element)
                                source.append(xml('ssrc-info', {
                                    owner: this.uid,
                                    xmlns: 'http://jitsi.org/jitmeet'
                                }));

                                ssrcObj[ssrcId].forEach(attr => {
                                    source.append(xml('parameter', { name: attr.attribute, value: attr.value || '' }));
                                });
                                description.append(source);
                            });

                            console.log(`${m.type} için ${Object.keys(ssrcObj).length} SSRC bulundu, source name: ${sourceName}`);
                        }
                    }
                    if (m.type !== 'application' && m.ssrcGroups && m.ssrcGroups.length > 0) {
                        m.ssrcGroups.forEach(sg => {
                            const group = xml('ssrc-group', { xmlns: 'urn:xmpp:jingle:apps:rtp:ssma:0', semantics: sg.semantics });
                            if (sg.ssrcs) {
                                sg.ssrcs.split(' ').forEach(src => {
                                    group.append(xml('source', { ssrc: src }));
                                });
                            }
                            description.append(group);
                        });
                    }


                    const sessionUfrag = sdpObj.iceUfrag || (sdpObj.media && sdpObj.media[0] && sdpObj.media[0].iceUfrag);
                    const sessionPwd = sdpObj.icePwd || (sdpObj.media && sdpObj.media[0] && sdpObj.media[0].icePwd);

                    const ufrag = m.iceUfrag || sessionUfrag;
                    const pwd = m.icePwd || sessionPwd;

                    if (ufrag) this.localUfrag = ufrag;
                    if (pwd) this.localPwd = pwd;

                    // Jitsi/JVB expects setup='active' in the answer to its 'actpass' offer
                    const transport = xml('transport', {
                        xmlns: 'urn:xmpp:jingle:transports:ice-udp:1',
                        ufrag: ufrag,
                        pwd: pwd
                    });

                    const fp = m.fingerprint || sdpObj.fingerprint || (sdpObj.media && sdpObj.media[0] && sdpObj.media[0].fingerprint);
                    const setup = m.setup || sdpObj.setup || 'active';

                    if (fp) {
                        transport.append(xml('fingerprint', {
                            xmlns: 'urn:xmpp:jingle:apps:dtls:0',
                            hash: fp.type,
                            setup: setup === 'actpass' ? 'active' : setup
                        }, fp.hash));
                    }

                    content.append(description);
                    content.append(transport);
                    jingleSessionAccept.append(content);
                });
            }

            // KRİTİK: BUNDLE grubu - Jitsi'de ses, video ve data aynı port/ice üzerinden akar.
            const groupNode = xml('group', { xmlns: 'urn:xmpp:jingle:apps:grouping:0', semantics: 'BUNDLE' });
            sdpObj.media.forEach(m => {
                const jitsiContentName = this.midToContentName[m.mid] || this.midToContentName[m.type] || m.mid || m.type;
                if (jitsiContentName) {
                    groupNode.append(xml('content', { name: jitsiContentName }));
                }
            });
            jingleSessionAccept.append(groupNode);

            const sessionAcceptIq = xml('iq', { to: this.jicofoJid, type: 'set', id: `answer${uuidv4().substring(0, 8)}` }, jingleSessionAccept);

            console.log("\n===============================================");
            console.log("📤 GİDEN JINGLE [session-accept] XML:");
            console.log(jingleSessionAccept.toString());
            console.log("===============================================\n");

            this.xmpp.send(sessionAcceptIq);
            console.log("Jingle Answer (session-accept) gönderildi.");

            // Jicofo'nun ICE candidate'leri reddetmesini engellemek için, session-accept'den sonra sıraya alınan ICE'leri yolluyoruz.
            this.answerSent = true;
            if (this.iceQueue && this.iceQueue.length > 0) {
                console.log(`Sırada bekleyen ${this.iceQueue.length} ICE candidate şimdi gönderiliyor...`);
                this.iceQueue.forEach(c => this.sendIceCandidate(c));
                this.iceQueue = [];
            }

            // Session-accept gönderdikten sonra presence'ı source bilgileriyle güncelle
            setTimeout(() => {
                this.updatePresenceWithSources();
            }, 500);

            // KRİTİK: Colibri WebSocket'e bağlan ve ReceiverVideoConstraints gönder
            // Bu OLMADAN JVB asla video yönlendirmez!
            setTimeout(() => {
                this.connectColibriWebSocket();
            }, 1000);

        } catch (error) {
            console.error("SDP Answer Jingle dönüştürme hatası: ", error);
        }
    }

    // Mobil Client'tan (Android) gelen ICE candidate'yi Jitsi'ye yolla
    sendIceCandidate(candidateObj) {
        if (!this.answerSent) {
            console.log('ICE Candidate sıraya alındı, session-accept bekleniyor...');
            this.iceQueue.push(candidateObj);
            return;
        }

        console.log('Mobil ICE candidate XMPP\'ye çevrilip iletiliyor...');
        try {
            let candidateStr = candidateObj.candidate || candidateObj;
            if (!candidateStr.includes('candidate:')) return;

            const parsedSdp = sdpTransform.parse(`v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=audio 1 RTP/SAVPF 111\r\na=${candidateStr}`);
            if (parsedSdp.media && parsedSdp.media[0] && parsedSdp.media[0].candidates) {
                const parsedCandidate = parsedSdp.media[0].candidates[0];

                if (parsedCandidate) {
                    const transportOpts = { xmlns: 'urn:xmpp:jingle:transports:ice-udp:1' };

                    // Sadece elimizde varsa ekleyelim (JVB'nin candidate'i reddetmemesi için gerekli)
                    if (this.localUfrag && this.localPwd) {
                        transportOpts.ufrag = this.localUfrag;
                        transportOpts.pwd = this.localPwd;
                    }

                    const transport = xml('transport', transportOpts,
                        xml('candidate', {
                            foundation: parsedCandidate.foundation,
                            component: parsedCandidate.component.toString(),
                            protocol: parsedCandidate.transport.toLowerCase(),
                            priority: parsedCandidate.priority.toString(),
                            ip: parsedCandidate.ip,
                            port: parsedCandidate.port.toString(),
                            type: parsedCandidate.type,
                            generation: '0',
                            network: '1'
                        })
                    );

                    // KRİTİK: ICE candidate'te de Jitsi content name'ini kullan
                    const rawMid = candidateObj.sdpMid || 'audio';
                    const contentName = this.midToContentName[rawMid] || rawMid;
                    console.log(`ICE candidate mid eşleme: '${rawMid}' → '${contentName}'`);
                    const jingle = xml('jingle', {
                        xmlns: 'urn:xmpp:jingle:1',
                        action: 'transport-info',
                        sid: this.jingleSessionId,
                        initiator: this.jicofoJid,
                        responder: this.jingleResponderJid || this.myJid
                    },
                        xml('content', { name: contentName, creator: 'initiator' }, transport)
                    );

                    const iq = xml('iq', { to: this.jicofoJid, type: 'set', id: `ice${uuidv4().substring(0, 8)}` }, jingle);
                    this.xmpp.send(iq);
                }
            }
        } catch (error) {
            console.error("ICE Candidate gönderme hatası: ", error);
        }
    }

    convertJingleOfferToSdp(jingleNode) {
        this.sdpSessionVersion++;
        try {
            const sdpObj = {
                version: 0,
                origin: { username: '-', sessionId: '0', sessionVersion: this.sdpSessionVersion, netType: 'IN', ipVer: 4, address: '0.0.0.0' },
                name: '-',
                timing: { start: 0, stop: 0 },
                groups: [{ type: 'BUNDLE', mids: jingleNode.getChildren('content').map(c => c.attr('name')).join(' ') }],
                msidSemantic: { semantic: 'WMS', token: '*' },
                media: []
            };

            // Content name ↔ media type eşleme tablosunu güncelle
            let midIndex = 0;
            jingleNode.getChildren('content').forEach(content => {
                const desc = content.getChild('description');
                const transport = content.getChild('transport');
                if (!transport) return;

                const jitsiContentName = content.attr('name'); // 'audio' veya 'video' veya 'data'
                const isDataChannel = jitsiContentName === 'data' || (desc && (desc.attr('xmlns') === 'urn:xmpp:jingle:apps:sctp:1' || desc.attr('xmlns') === 'urn:xmpp:jingle:apps:dtls:0'));
                const type = isDataChannel ? 'application' : (desc ? desc.attr('media') : jitsiContentName);

                const nativeMid = String(midIndex);
                this.contentNameToMid[jitsiContentName] = nativeMid;
                this.midToContentName[nativeMid] = jitsiContentName;
                // KRİTİK: Content name → m-line index eşlemesi (ICE candidate iletimi için)
                this.contentNameToMLineIndex[jitsiContentName] = midIndex;
                if (type && type !== 'application') {
                    this.midToContentName[type] = jitsiContentName;
                }
                midIndex++;
                console.log(`Content name eşleme: '${jitsiContentName}' ↔ mid '${nativeMid}' (${type}), mLineIndex=${midIndex - 1}`);

                const media = {
                    type: type,
                    port: 9,
                    protocol: isDataChannel ? 'UDP/DTLS/SCTP' : 'UDP/TLS/RTP/SAVPF',
                    payloads: isDataChannel ? 'webrtc-datachannel' : '',
                    mid: jitsiContentName, // Jitsi content name'i SDP mid olarak kullan
                    rtcpMux: isDataChannel ? undefined : 'rtcp-mux',
                    rtp: [],
                    fmtp: [],
                    ext: [],
                    candidates: [],
                    connection: { version: 4, ip: '0.0.0.0' },
                    direction: 'sendrecv'
                };

                media.iceUfrag = transport.attr('ufrag');
                media.icePwd = transport.attr('pwd');
                media.iceOptions = "trickle";

                const fp = transport.getChild('fingerprint');
                if (fp) {
                    media.fingerprint = { type: fp.attr('hash'), hash: fp.getText() };
                    media.setup = fp.attr('setup') || 'actpass';
                }

                transport.getChildren('candidate').forEach(c => {
                    media.candidates.push({
                        foundation: c.attr('foundation'),
                        component: parseInt(c.attr('component') || '1'),
                        transport: (c.attr('protocol') || 'udp').toUpperCase(),
                        priority: parseInt(c.attr('priority') || '1'),
                        ip: c.attr('ip'),
                        port: parseInt(c.attr('port') || '1'),
                        type: c.attr('type') || 'host'
                    });
                });

                // KRİTİK: DataChannel tespiti RTP işlemeden ÖNCE yapılmalı!
                // Aksi halde, payload-type işleme 'webrtc-datachannel' değerini boş string ile ezer
                // ve DataChannel SDP bozulur → DataChannel açılmaz → ReceiverVideoConstraints gönderilemez
                // → JVB video yönlendirmez → karşı taraf GÖRÜLMEZ!
                if (isDataChannel) {
                    let sctpPort = 5000;
                    if (desc) {
                        const sctpmap = desc.getChild('sctpmap');
                        if (sctpmap && sctpmap.attr('port')) {
                            sctpPort = parseInt(sctpmap.attr('port'));
                        }
                    }
                    media.sctpPort = sctpPort;
                    media.maxMessageSize = 262144;
                    sdpObj.media.push(media);
                    console.log(`DataChannel m-line eklendi: sctpPort=${sctpPort}, mid=${jitsiContentName}`);
                    return; // DataChannel için RTP parsing tamamen atla
                }

                const payloadTypes = desc.getChildren('payload-type');

                // KRİTİK: VP8 Codecini en başa çekerek Android'in onu seçmesini sağlıyoruz (VP9 bazen siyah ekran verir)
                payloadTypes.sort((a, b) => {
                    const nameA = a.attr('name').toLowerCase();
                    const nameB = b.attr('name').toLowerCase();
                    if (nameA === 'vp8') return -1;
                    if (nameB === 'vp8') return 1;
                    return 0;
                });

                media.payloads = payloadTypes.map(p => p.attr('id')).join(' ');

                payloadTypes.forEach(p => {
                    const id = parseInt(p.attr('id'));
                    media.rtp.push({
                        payload: id,
                        codec: p.attr('name'),
                        rate: parseInt(p.attr('clockrate') || '90000'),
                        encoding: p.attr('channels') ? parseInt(p.attr('channels')) : null
                    });

                    let fmtpParams = [];
                    p.getChildren('parameter').forEach(param => {
                        fmtpParams.push(`${param.attr('name')}=${param.attr('value')}`);
                    });
                    if (fmtpParams.length > 0) {
                        media.fmtp.push({
                            payload: id,
                            config: fmtpParams.join(';')
                        });
                    }

                    p.getChildren('rtcp-fb').forEach(rtcp => {
                        const fb = { payload: id, type: rtcp.attr('type') };
                        if (rtcp.attr('subtype')) fb.subtype = rtcp.attr('subtype');
                        media.rtcpFb = media.rtcpFb || [];
                        media.rtcpFb.push(fb);
                    });
                });

                desc.getChildren('rtp-hdrext').forEach(ext => {
                    media.ext.push({
                        value: parseInt(ext.attr('id')),
                        uri: ext.attr('uri')
                    });
                });

                const ssrcs = desc.getChildren('source');
                if (ssrcs.length > 0) {
                    media.ssrcs = [];
                    // Kendi SSRC'lerimizi başlangıç offer'ında da filtrele (Loopback önleme)
                    const mySSRCs = this.localSSRCs[desc.attr('media')] || [];

                    // Unified Plan Uyumlaştırma: Tüm remote katılımcıları TEK BİR track (MSID) gibi gösteriyoruz.
                    // Bu sayede Android WebRTC stack'i track ID değişimi nedeniyle render'ı bozmaz.
                    const templateCname = `cname-${jitsiContentName}-remote`;
                    const templateMsid = `${jitsiContentName}-remote-stream ${jitsiContentName}-remote-track`;

                    ssrcs.forEach(src => {
                        const ssrcVal = src.attr('ssrc');
                        if (mySSRCs.includes(ssrcVal) || mySSRCs.includes(parseInt(ssrcVal))) {
                            return;
                        }

                        // Tüm remote SSRC'leri aynı MSID ve CNAME altına topluyoruz (Unified Plan uyumu)
                        media.ssrcs.push({ id: parseInt(ssrcVal), attribute: 'cname', value: templateCname });
                        media.ssrcs.push({ id: parseInt(ssrcVal), attribute: 'msid', value: templateMsid });

                        const params = src.getChildren('parameter');
                        params.forEach(p => {
                            const name = p.attr('name');
                            if (name !== 'cname' && name !== 'msid' && name !== 'mslabel' && name !== 'label') {
                                media.ssrcs.push({ id: parseInt(ssrcVal), attribute: name, value: p.attr('value') });
                            }
                        });
                    });

                    const ssrcGroups = desc.getChildren('ssrc-group');
                    if (ssrcGroups.length > 0) {
                        media.ssrcGroups = [];
                        ssrcGroups.forEach(sg => {
                            const groupSsrcs = sg.getChildren('source').map(s => s.attr('ssrc'));
                            media.ssrcGroups.push({ semantics: sg.attr('semantics'), ssrcs: groupSsrcs.join(' ') });
                        });
                    }
                    console.log(`📋 ${type} Maskeleme: ${media.ssrcs.length / 2} SSRC, Template: ${templateMsid}`);
                }

                sdpObj.media.push(media);
            });

            let parsedSdpStr = sdpTransform.write(sdpObj);

            // Android WebRTC API, SCTP DataChannel için SDP'de kesinlikle "a=sctp-port:5000" parametresini arar.
            if (parsedSdpStr.includes('m=application') && !parsedSdpStr.includes('a=sctp-port')) {
                parsedSdpStr = parsedSdpStr.replace(/(m=application[^\r\n]*\r\n)/, "$1a=sctp-port:5000\r\n");
            }
            if (parsedSdpStr.includes('m=application') && !parsedSdpStr.includes('a=max-message-size')) {
                parsedSdpStr = parsedSdpStr.replace(/(a=sctp-port:\d+\r\n)/, "$1a=max-message-size:262144\r\n");
            }

            // KRİTİK: Jicofo artık 'data' content göndermiyorsa bile Android'e DataChannel
            // müzakere ettirebilmek için SDP'ye m=application satırı ekliyoruz.
            // Bu OLMADAN JVB, DataChannel üzerinden ReceiverVideoConstraints alamaz ve video yönlendirmez!
            if (!parsedSdpStr.includes('m=application')) {
                // İlk content'in ICE credentials'ını bul (BUNDLE olduğu için tek bir ICE var)
                const firstContent = jingleNode.getChildren('content')[0];
                const firstTransport = firstContent ? firstContent.getChild('transport') : null;
                const ufrag = firstTransport ? firstTransport.attr('ufrag') : '';
                const pwd = firstTransport ? firstTransport.attr('pwd') : '';
                const fpElem = firstTransport ? firstTransport.getChild('fingerprint') : null;
                const fpHash = fpElem ? fpElem.attr('hash') : 'sha-256';
                const fpValue = fpElem ? fpElem.getText().trim() : '';

                // Jitsi content isimleri (audio, video) → SDP mid isimleri
                const existingMids = jingleNode.getChildren('content').map(c => c.attr('name')).join(' ');
                const dataMid = 'data';

                // BUNDLE group'una 'data' ekle
                parsedSdpStr = parsedSdpStr.replace(
                    /a=group:BUNDLE ([^\r\n]+)/,
                    `a=group:BUNDLE $1 ${dataMid}`
                );

                // m=application satırı ekle
                const dataLine = [
                    `m=application 9 UDP/DTLS/SCTP webrtc-datachannel`,
                    `c=IN IP4 0.0.0.0`,
                    `a=ice-ufrag:${ufrag}`,
                    `a=ice-pwd:${pwd}`,
                    `a=ice-options:trickle`,
                    fpValue ? `a=fingerprint:${fpHash} ${fpValue}` : '',
                    `a=setup:actpass`,
                    `a=mid:${dataMid}`,
                    `a=sctp-port:5000`,
                    `a=max-message-size:262144`,
                    ``
                ].filter(Boolean).join('\r\n') + '\r\n';

                parsedSdpStr += dataLine;

                // Internal mapping'e ekle
                this.contentNameToMid[dataMid] = String(Object.keys(this.contentNameToMid).length);
                this.midToContentName[this.contentNameToMid[dataMid]] = dataMid;
                this.contentNameToMLineIndex[dataMid] = sdpObj.media.length;

                console.log(`📡 SDP'ye DataChannel m=application satırı EKLENDİ (mid=${dataMid})`);
            }

            return parsedSdpStr;
        } catch (error) {
            console.error("SDP dönüştürme hatası: ", error);
            return "v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";
        }
    }

    // source-add veya source-remove geldiğinde mevcut Jingle offer node'unu güncelle
    mergeSourceUpdate(sourceJingleNode, action) {
        const contents = sourceJingleNode.getChildren('content');

        contents.forEach(newContent => {
            const mid = newContent.attr('name'); // 'audio' veya 'video'
            const newDesc = newContent.getChild('description');
            if (!newDesc) return;

            // lastJingleOfferNode'da karşılık gelen content'i bul
            const existingContent = this.lastJingleOfferNode.getChildren('content')
                .find(c => c.attr('name') === mid);

            if (!existingContent) {
                console.log(`⚠️ mergeSourceUpdate: '${mid}' content bulunamadı, atlanıyor`);
                return;
            }

            const existingDesc = existingContent.getChild('description');
            if (!existingDesc) return;

            if (action === 'source-add') {
                // Yeni source'ları mevcut description'a ekle (Aynı SSRC varsa tekrar ekleme)
                const existingSsrcs = new Set(existingDesc.getChildren('source').map(s => s.attr('ssrc')));

                newDesc.getChildren('source').forEach(newSource => {
                    const ssrcVal = newSource.attr('ssrc');

                    // Kendi SSRC'lerimizi filtreleyelim
                    const mySSRCs = this.localSSRCs[existingContent.getChild('description').attr('media')] || [];
                    if (mySSRCs.includes(ssrcVal) || mySSRCs.includes(parseInt(ssrcVal))) {
                        console.log(`🚫 Kendi SSRC'miz (${ssrcVal}) uzak kaynak olarak eklenmedi (Filtrelendi)`);
                        return;
                    }

                    if (!existingSsrcs.has(ssrcVal)) {
                        console.log(`✅ source-add: ${mid} için YENİ SSRC ${ssrcVal} EKLENDİ.`);
                        existingDesc.append(newSource);
                    } else {
                        console.log(`ℹ️ source-add: SSRC ${ssrcVal} zaten mevcut, atlanıyor.`);
                    }
                });

                // Yeni ssrc-group'ları da ekle (FID filtrelemesi devam ediyor)
                const existingGroupsStr = existingDesc.getChildren('ssrc-group').map(g => g.toString());
                newDesc.getChildren('ssrc-group').forEach(newGroup => {
                    if (newGroup.attr('semantics') === 'FID') {
                        console.log(`🚫 FID (RTX) grubu Android uyumluluğu için atlandı.`);
                        return;
                    }
                    if (!existingGroupsStr.includes(newGroup.toString())) {
                        existingDesc.append(newGroup);
                    }
                });

                // KRİTİK: source-add sonrası ReceiverVideoConstraints gönder
                setTimeout(() => {
                    this.sendReceiverVideoConstraints();
                }, 500);

            } else if (action === 'source-remove') {
                // Source takibi
                newDesc.getChildren('source').forEach(s => {
                    const sourceName = s.attr('name');
                    if (sourceName && this.remoteSources.has(sourceName)) {
                        this.remoteSources.delete(sourceName);
                        console.log(`🗑️ mergeSourceUpdate: Remote Source silindi: ${sourceName}`);
                    }
                });



                // Kaldırılacak SSRC'leri topla
                const ssrcsToRemove = new Set();
                newDesc.getChildren('source').forEach(s => {
                    ssrcsToRemove.add(s.attr('ssrc'));
                    console.log(`❌ source-remove: ${mid} için SSRC ${s.attr('ssrc')} kaldırılıyor`);
                });

                // existingDesc'ten ilgili source ve ssrc-group'ları kaldır
                const existingSources = existingDesc.getChildren('source');
                existingSources.forEach(src => {
                    if (ssrcsToRemove.has(src.attr('ssrc'))) {
                        existingDesc.remove(src);
                    }
                });

                const existingGroups = existingDesc.getChildren('ssrc-group');
                existingGroups.forEach(group => {
                    const groupSsrcs = group.getChildren('source').map(s => s.attr('ssrc'));
                    if (groupSsrcs.some(s => ssrcsToRemove.has(s))) {
                        existingDesc.remove(group);
                    }
                });
            }
        });

        console.log(`mergeSourceUpdate: ${action} tamamlandı`);
    }

    // Renegotiation sırasında gelen answer'ı işle
    // KRİTİK: Native client'ın yeni SDP'sindeki ICE/DTLS bilgilerini Jitsi'ye transport-info olarak gönder
    // Bu sayede JVB, yeni track'lerin kabul edildiğini bilir ve medya akışını başlatır
    sendJingleAnswerForRenegotiation(standardSdpString) {
        console.log('Renegotiation answer alındı, Jitsi\'ye transport-info gönderiliyor...');
        this.isRenegotiation = false;

        try {
            const sdpObj = sdpTransform.parse(standardSdpString);
            console.log(`Renegotiation SDP: ${sdpObj.media ? sdpObj.media.length : 0} media line`);

            // Her media line için native client'ın ICE credentials'ını JVB'ye bildir
            if (sdpObj.media && this.jicofoJid && this.jingleSessionId) {
                sdpObj.media.forEach((m, index) => {
                    const jitsiContentName = this.midToContentName[m.mid] || this.midToContentName[m.type] || m.mid;

                    const ufrag = m.iceUfrag || sdpObj.iceUfrag;
                    const pwd = m.icePwd || sdpObj.icePwd;

                    if (!ufrag || !pwd) {
                        console.log(`⚠️ Renegotiation: ${jitsiContentName} için ICE credentials bulunamadı, atlanıyor`);
                        return;
                    }

                    const transport = xml('transport', {
                        xmlns: 'urn:xmpp:jingle:transports:ice-udp:1',
                        ufrag: ufrag,
                        pwd: pwd
                    });

                    // DTLS fingerprint ekle
                    const fp = m.fingerprint;
                    const setup = m.setup || 'active';
                    if (fp) {
                        transport.append(xml('fingerprint', {
                            xmlns: 'urn:xmpp:jingle:apps:dtls:0',
                            hash: fp.type,
                            setup: setup
                        }, fp.hash));
                    }

                    const jingle = xml('jingle', {
                        xmlns: 'urn:xmpp:jingle:1',
                        action: 'transport-info',
                        sid: this.jingleSessionId,
                        initiator: this.jicofoJid,
                        responder: this.jingleResponderJid || this.myJid
                    },
                        xml('content', { name: jitsiContentName, creator: 'initiator' }, transport)
                    );

                    const iq = xml('iq', {
                        to: this.jicofoJid,
                        type: 'set',
                        id: `renego-ti-${uuidv4().substring(0, 8)}`
                    }, jingle);

                    this.xmpp.send(iq);
                    console.log(`✅ Renegotiation transport-info gönderildi: ${jitsiContentName} (ufrag=${ufrag})`);
                });
            }
        } catch (error) {
            console.error('Renegotiation answer işleme hatası:', error);
        }
    }

    // Colibri WebSocket bağlantısı — JVB'ye ReceiverVideoConstraints göndermek için
    connectColibriWebSocket() {
        if (!this.colibriWsUrl) {
            console.log('📡 Colibri WebSocket URL bulunamadı, fallback DataChannel.');
            return;
        }

        if (this.colibriWsConnected && this.colibriWs && this.colibriWs.readyState === WebSocket.OPEN) return;

        // Eski bağlantıyı temizle
        if (this.colibriWs) {
            try { this.colibriWs.close(); } catch (e) {}
            this.colibriWs = null;
        }

        console.log(`📡 Colibri WebSocket bağlanılıyor: ${this.colibriWsUrl}`);

        try {
            // KRİTİK: meet.jit.si ve diğer Jitsi instance'ları Origin kontrolü yapar!
            const origin = `https://${this.domain}`;
            
            this.colibriWs = new WebSocket(this.colibriWsUrl, {
                headers: {
                    'Origin': origin,
                    'User-Agent': 'Mozilla/5.0 (NodeJS Gateway)'
                }
            });

            this.colibriWs.on('open', () => {
                console.log(`✅ JVB Colibri WebSocket BAĞLANDI! (Origin: ${origin})`);
                this.colibriWsConnected = true;
                
                // Bağlantı kurulduğunda hemen constraints gönder
                this.sendReceiverVideoConstraints();
            });

            this.colibriWs.on('message', (rawMsg) => {
                try {
                    const data = rawMsg.toString();
                    const msg = JSON.parse(data);
                    const cls = msg.colibriClass || 'unknown';
                    
                    // JVB mesajını mobile ilet (DominantSpeaker, EndpointMessage vb. için)
                    this.socket.emit('colibri-message', { message: data });

                    if (cls === 'ServerHello') {
                        console.log('📡 JVB ServerHello aldı — ReceiverVideoConstraints tekrar gönderiliyor...');
                        setTimeout(() => this.sendReceiverVideoConstraints(), 300);
                    } else if (cls === 'DominantSpeakerEndpointChangeEvent') {
                        console.log(`👑 Baskın Konuşmacı Değişti: ${msg.dominantSpeakerEndpoint}`);
                    } else if (cls === 'EndpointConnectivityStatusChangeEvent') {
                        console.log(`📡 JVB Endpoint ${msg.endpoint}: active=${msg.active}`);
                    } else {
                        // console.log(`📡 JVB Colibri mesajı (${cls}): ${data.substring(0, 100)}`);
                    }
                } catch (e) {
                    // Binary mesaj veya parse edilemeyen
                }
            });

            this.colibriWs.on('close', (code, reason) => {
                console.log(`🔴 JVB Colibri WebSocket KAPANDI. Kod: ${code}, Sebep: ${reason || 'Belirtilmedi'}`);
                this.colibriWsConnected = false;
                
                // Beklenmedik kapanmalarda tekrar dene
                if (!this.isDisconnecting && this.colibriWsUrl) {
                    console.log('🔄 Colibri WebSocket 5 saniye içinde tekrar bağlanmayı deneyecek...');
                    setTimeout(() => this.connectColibriWebSocket(), 5000);
                }
            });

            this.colibriWs.on('error', (err) => {
                console.error('❌ JVB Colibri WebSocket Hata:', err.message);
                this.colibriWsConnected = false;
            });

        } catch (e) {
            console.error('❌ Colibri WebSocket başlatılamadı:', e.message);
        }
    }


    // Mobil client DataChannel açtığında çağrılır
    onMobileDataChannelOpen() {
        console.log('✅ Mobil DataChannel açık bilgisi alındı. ReceiverVideoConstraints gönderiliyor...');
        // Her zaman constraints gönder — hem Colibri WS hem DataChannel relay
        this.sendReceiverVideoConstraints();

        // DataChannel relay yolunu da dene (Colibri WS başarısız olabilir)
        if (!this.colibriWs || !this.colibriWsConnected) {
            console.log('📡 Colibri WS bağlı değil, DataChannel relay kullanılacak.');
        }
    }

    // Mobil'den gelen mesajı JVB'ye Colibri WS üzerinden ilet
    sendToJvb(msg) {
        const msgStr = typeof msg === 'string' ? msg : JSON.stringify(msg);
        if (this.colibriWs && this.colibriWsConnected) {
            this.colibriWs.send(msgStr);
            console.log(`📤 Mobil→JVB (Colibri WS): ${msgStr.substring(0, 100)}`);
        } else {
            console.log(`⚠️ JVB'ye mesaj gönderilemedi (Colibri WS bağlı değil): ${msgStr.substring(0, 100)}`);
        }
    }

    // XMPP üzerinden Colibri video constraint gönderme (son çare)
    sendReceiverVideoConstraintsViaXmpp() {
        if (!this.jicofoJid || !this.jingleSessionId) return;
        console.log('ℹ️ XMPP Colibri2 desteği yok, video görüntüsü sadece DataChannel/WS ile çalışır.');
        // Bilgi: meet.jit.si'de XMPP üzerinden ReceiverVideoConstraints göndermek mümkün değil.
        // JVB her zaman DataChannel veya Colibri WebSocket bekler.
        // Colibri WS 404 veriyorsa ve DataChannel da çalışmıyorsa,
        // SDP'de "sendrecv" olduğu için JVB otomatik olarak video yönlendirmeli.
        // Eğer hala gelmiyorsa sorun ICE bağlantısında veya DTLS'de olabilir.
        console.log('🔍 SDP "sendrecv" ile JVB otomatik video yönlendirmesi bekleniyor...');
        console.log('🔍 Alternatif: Mobil uygulama kendi DataChannel\'ından ReceiverVideoConstraints göndermeli.');
    }

    // JVB'ye ReceiverVideoConstraints gönder — video yönlendirmesi için ZORUNLU
    sendReceiverVideoConstraints(isRetry = false) {
        if (this.isDisconnecting) return;
        const selectedSourceNames = Array.from(this.remoteSources).filter(src => !src.startsWith('jvb-'));
        const selectedEndpointIds = Array.from(this.remoteEndpoints);

        console.log(`📡 ReceiverVideoConstraints gönderiliyor.`);
        console.log(`   Source Names (${selectedSourceNames.length}): [${selectedSourceNames.join(', ')}]`);
        console.log(`   Endpoint IDs (${selectedEndpointIds.length}): [${selectedEndpointIds.join(', ')}]`);

        if (selectedSourceNames.length === 0 && selectedEndpointIds.length === 0) {
            console.log('⚠️ Henüz remote kaynak (source/endpoint) yok! Video gelmez.');
        }

        // KRİTİK: JVB 2.x formatı — "constraints" field kullanılmalı ("sources" DEĞİL)
        // Modern format: selectedSources + constraints (source name bazlı)
        // Legacy format: selectedEndpoints + constraints (endpoint ID bazlı)
        const constraints = {};

        // Modern: Source name bazlı constraints
        selectedSourceNames.forEach(src => {
            constraints[src] = { maxHeight: 720 };
        });

        // Legacy: Endpoint ID bazlı constraints (source name yoksa)
        if (selectedSourceNames.length === 0) {
            selectedEndpointIds.forEach(ep => {
                constraints[ep] = { maxHeight: 720 };
            });
        }

        const msg = JSON.stringify({
            colibriClass: 'ReceiverVideoConstraints',
            lastN: 20,
            // Modern JVB: source name bazlı seçim
            selectedSources: selectedSourceNames,
            onStageSources: selectedSourceNames,
            // Legacy JVB: endpoint ID bazlı seçim (eski versiyon uyumluluğu)
            selectedEndpoints: selectedEndpointIds,
            onStageEndpoints: selectedEndpointIds,
            // KRİTİK: constraints field — JVB bunu bekler ("sources" DEĞİL)
            constraints: constraints,
            defaultConstraints: { maxHeight: 360 }
        });

        // Gönderici için ideal kaliteyi belirten SenderVideoConstraints
        const senderMsg = JSON.stringify({
            colibriClass: 'SenderVideoConstraints',
            videoConstraints: {
                idealHeight: 720
            }
        });

        console.log(`📤 ReceiverVideoConstraints JSON: ${msg}`);

        if (this.colibriWs && this.colibriWsConnected && this.colibriWs.readyState === WebSocket.OPEN) {
            this.colibriWs.send(msg);
            this.colibriWs.send(senderMsg);
            console.log('✅ ReceiverVideoConstraints + SenderVideoConstraints Colibri WS üzerinden GÖNDERİLDİ!');
        } else {
            console.log('⚠️ Colibri WS bağlı değil, mobil DataChannel üzerinden gönderiliyor...');
            
            // Eğer URL varsa ve bağlı değilsek, tekrar bağlanmayı dene
            if (this.colibriWsUrl && !this.isDisconnecting) {
                console.log('🔄 Colibri WS bağlantısı eksik, yeniden bağlanılıyor...');
                this.connectColibriWebSocket();
            }

            this.socket.emit('send-via-datachannel', { message: msg });
            this.socket.emit('send-via-datachannel', { message: senderMsg });
        }

        // KRİTİK: Android için 2 saniye sonra tekrar gönder (İlk mesaj DataChannel tam açılmadan kaybolabilir)
        if (!isRetry) {
            // Var olan eski timeout'u temizle
            if (this.constraintsRetryTimeout) {
                clearTimeout(this.constraintsRetryTimeout);
            }

            this.constraintsRetryTimeout = setTimeout(() => {
                this.constraintsRetryTimeout = null;
                console.log('🔄 ReceiverVideoConstraints (Android Retry) gönderiliyor...');
                // Parametreye true göndererek tekrar timeout kurmasını engelliyoruz!
                this.sendReceiverVideoConstraints(true);
            }, 2000);
        }
    }


    disconnect() {
        this.isDisconnecting = true;
        this.hasMucJoined = false;

        // Colibri WebSocket'i kapat
        if (this.colibriWs) {
            try {
                this.colibriWs.close();
            } catch (e) { }
            this.colibriWs = null;
        }

        if (this.xmpp) {
            console.log('Jitsi\'den çıkılıyor...');
            try {
                // Jicofo'ya odadan çıktığımızı presence type='unavailable' ile söyleriz
                this.xmpp.send(xml('presence', { to: this.myJid, type: 'unavailable' }));
                this.xmpp.stop();
            } catch (e) {
                console.error('Disconnect sırasında hata (normal):', e.message);
            }
            this.xmpp = null;
        }
    }

    // YARDIMCI: Colibri WebSocket URL'ini XML ağacında rekürsif olarak arar
    _findWebSocket(element) {
        if (!element || typeof element.getChildren !== 'function') return null;

        // 1. Doğrudan 'web-socket' elementini kontrol et
        const namespaces = [
            'http://jitsi.org/protocol/colibri-ws',
            'http://jitsi.org/protocols/colibri',
            '' 
        ];

        for (const ns of namespaces) {
            const ws = ns ? element.getChild('web-socket', ns) : element.getChild('web-socket');
            if (ws && ws.attr('url')) return ws.attr('url');
        }

        // 2. Elementin kendisi 'web-socket' ise
        if (element.getName() === 'web-socket' && element.attr('url')) {
            return element.attr('url');
        }

        // 3. Çocuk elementlerde rekürsif ara
        for (const child of element.getChildren()) {
            const wsUrl = this._findWebSocket(child);
            if (wsUrl) return wsUrl;
        }
        return null;
    }
}

module.exports = JitsiClient;
